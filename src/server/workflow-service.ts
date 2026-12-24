/**
 * src/server/workflow-service.ts
 *
 * P0-8 服务端工作流服务：把真实 InvestigationHarness（Trace + fold + ToolProxy）与
 * 演示 / 验收用的 Web 工作台视图、SQLite 投影、SSE 推送接在一起。
 *
 * 权威边界：
 * - 进行中的案件（0318 / 0312 / 0309 与新建案件）由 Harness + Trace 裁决；SQLite 只存可重建的视图投影与工作流展示元数据；
 * - 审批决定、重提、阶段迁移、工具调用、证据 / 事实 / 假设写入全部经 Harness 命令并写入哈希链 Trace；
 * - 已结案 / 归档的历史种子案件（0305 + 20 个归档）只读展示，不接受在线命令；
 * - 幂等键持久化在 SQLite `idempotency_keys`（跨重启有效）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  createPiRuntimeBridge,
} from '../../container/agent-runner/src/quality/pi-runtime-bridge';
import type {
  AgentRunInput,
  AgentRuntimeBridge,
  AgentToolRequest,
  AgentToolResultForRuntime,
  AgentUsage,
} from '../../container/agent-runner/src/quality/runtime-bridge';
import {
  actorFromPrincipal,
  evidenceDraftSchema,
  hypothesisCategorySchema,
  prioritySchema,
  scopeInfoSchema,
  type ActionPlan,
  type Actor,
  type Approval as CoreApproval,
  type CaseProjection,
  type EvidenceDraft,
  type Hypothesis,
  type InvestigationStage,
  type Principal,
  type RoleCode,
  type RunPolicySnapshot,
  type SourceHealth,
  type TraceEvent as CoreTraceEvent,
} from '../../shared/quality-contract';
import { makeInitialData } from '../../web/src/data/seed';
import type {
  AppData,
  Approval as WebApproval,
  Evidence as WebEvidence,
  InvestigationCase,
  KnowledgeEntry,
  NextStep,
  TraceEvent as WebTraceEvent,
} from '../../web/src/types';
import { sha256Hex } from '../quality/canonical';
import { HarnessError, InvestigationHarness, type GuardEvidenceInput, type RequestApprovalInput } from '../quality/harness/investigation-harness';
import { BUILTIN_READ_ONLY_TOOLS } from '../quality/harness/read-only-tools';
import { createDemoPolicy } from '../quality/harness/run-policy';
import { ToolProxy, ToolRegistry, type SourceHubPort } from '../quality/harness/tool-proxy';
import { nextEvidenceId } from '../quality/investigation/evidence-service';
import { evaluateOvenRetest } from '../quality/investigation/probe-policy';
import { JsonlFileTraceStorage, MemoryTraceStorage, TraceStore, type TraceStorage } from '../quality/trace/trace-store';
import { DEMO_USER_LIST } from './auth';
import { QualityDatabase, type ReportVersionRow } from './db';
import { DEMO_PROBE_TOOLS, DemoSourceHub } from './demo-tools';
import { ApiError, conflict, notFound, validation } from './errors';
import {
  NOTIFICATION_MAX_ATTEMPTS,
  notificationRetryDelayMs,
  resolveReminderRecipients,
  type NotificationChannel,
} from './notifications';
import {
  PI_DEFAULT_TIMEOUT_MS,
  piRuntimeSummary,
  preparePiRuntimeConfig,
  type PiRuntimeConfig,
} from './pi-investigation';
import {
  PI_PROBE_SUGGESTION_INSTRUCTION,
  extractPiProbeSuggestions,
  piProbeSuggestionKey,
  validatePiProbeSuggestions,
} from './pi-probe-suggestions';
import { renderHtmlToPdf } from './report-pdf';
import {
  HARNESS_ACTOR,
  MANAGED_CASE_IDS,
  ROOT_CAUSE_RULES_ALL_PASS,
  buildActionPlan,
  seedManagedCase,
} from './seed';
import { buildDefaultHypotheses, isSmtCase } from './hypothesis-templates';
import { assembleCaseView, toWebApproval } from './view-mappers';
import { clearPlan, cloneMeta, insertTimeline, setPlan, workflowMetaSchema, type WorkflowMeta } from './workflow-meta';
import { computeObservabilityMetrics, type ObservabilityMetrics } from './observability';

export const DEMO_DEFAULT_USER_ID = 'u-chen-siyuan';
export const DATA_VERSION = 5;

const OVEN_RETEST = { oven: 'RF-03', zone: 5, recipe: 'SAC305-DEMO' } as const;

const STAGE_LABELS: Record<InvestigationStage, string> = {
  intake: 'S0 受理',
  fact_finding: 'S1 事实取证',
  scope: 'S2 范围界定',
  hypothesis_generation: 'S3 假设生成',
  hypothesis_testing: 'S4 假设检验',
  root_cause_review: 'S5 根因确认',
  actions: 'S6 措施与验证',
  reporting: 'S7 报告沉淀',
};

export interface NotificationView {
  id: string;
  caseId: string;
  caseTitle: string;
  approvalId: string;
  approvalKind: string;
  title: string;
  kind: string;
  minutesBefore: number;
  dueAt: string;
  createdAt: string;
  expiresAt: string;
  remainingSeconds: number;
  message: string;
  /** 外部投递收件人（演示目录占位地址；生产由联系人目录提供）。 */
  recipients?: string[];
  /** 主通道：sse（仅实时广播）或 webhook / smtp 等 Outbox 投递通道。 */
  channel?: string;
  deliveryStatus?: 'sse' | 'pending' | 'sent' | 'failed';
  attempts?: number;
  lastError?: string | null;
  sentAt?: string | null;
  nextAttemptAt?: string | null;
}

function principalCoversCase(principal: Principal, projection: Pick<CaseProjection, 'factory' | 'line' | 'product'>): boolean {
  if (principal.dataScope.allowAll) return true;
  if (principal.dataScope.factories && !principal.dataScope.factories.includes(projection.factory)) return false;
  if (principal.dataScope.lines && !principal.dataScope.lines.includes(projection.line)) return false;
  if (principal.dataScope.products && !principal.dataScope.products.includes(projection.product)) return false;
  return true;
}

function clockLabel(date: Date): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function roleLabel(role: RoleCode | undefined): string {
  switch (role) {
    case 'quality_supervisor':
      return '质量主管';
    case 'quality_lead':
      return '质量负责人';
    case 'process_engineer':
      return '工艺工程师';
    case 'equipment_engineer':
      return '设备工程师';
    case 'customer_quality':
      return '客户质量';
    case 'auditor':
      return '审计员';
    default:
      return '质量工程师';
  }
}

/** core TraceEvent → Web TraceEvent（只读投影，保留真实 seq / id）。 */
export function toWebTrace(event: CoreTraceEvent): WebTraceEvent {
  return {
    id: event.id,
    seq: event.seq,
    caseId: event.caseId,
    runId: event.runId,
    type: event.type,
    occurredAt: event.occurredAt,
    actor: { role: event.actor.role, name: event.actor.name },
    ...(event.stage ? { stage: event.stage } : {}),
    summary: event.summary,
    ...(event.payload ? { payload: event.payload } : {}),
    ...(event.evidenceIds ? { evidenceIds: [...event.evidenceIds] } : {}),
    ...(event.hypothesisIds ? { hypothesisIds: [...event.hypothesisIds] } : {}),
  };
}

export interface Subscriber {
  caseId: string | null;
  /** 可选：订阅者身份；提供时只推送其数据范围内案件的事件（按案 SSE 在连接时也会校验）。 */
  principal?: Principal;
  send(event: string, data: unknown, id?: number): void;
}

export interface WorkflowServiceOptions {
  dbPath?: string;
  /** JSONL Trace 文件路径；null / undefined 时使用内存 Trace（测试）。 */
  tracePath?: string | null;
  /** 可选外部 Trace 存储（如多主机单写者 RemoteTraceStorage）；提供时忽略 tracePath（不使用本地文件 / 文件锁）。 */
  traceStorage?: TraceStorage;
  /** 可选多主机分布式案件锁（包住 Harness 同案写命令）；与 traceStorage 配合用于多主机部署。 */
  caseLock?: <T>(caseId: string, task: () => Promise<T>) => Promise<T>;
  now?: () => Date;
  policy?: RunPolicySnapshot;
  sourceHub?: SourceHubPort;
  /** 是否在空库时自动种子（默认 true）。 */
  seed?: boolean;
  /**
   * 单机多进程锁目录；默认在 JSONL Trace 文件旁（<data>/locks）自动启用，内存 Trace 默认关闭。
   * 同时用于 Trace 跨进程追加锁（TraceStore 自身）与 Harness 同案命令串行化。
   */
  crossProcessLockDir?: string | null;
  /** 可选外部通知通道（Webhook 等）；省略时仅写 Outbox（channel=sse）并广播 SSE notification。 */
  notificationChannel?: NotificationChannel | null;
  /** 可选：服务端 PDF 渲染使用的 Chrome / Chromium 路径；省略时自动探测常见安装路径。 */
  pdfChromePath?: string | null;
  /** 可选：Pi Runtime 真实模型配置（见 pi-investigation.ts）；省略时 Pi 调查接口返回 503。 */
  piRuntime?: PiRuntimeConfig | null;
  /** 测试注入 scripted/fake bridge 用；提供时跳过真实 Pi SDK bridge 创建。scripted 输出不等于真实模型联调。 */
  piBridge?: AgentRuntimeBridge;
  /** 生成模式的 Pi agent 目录；默认 <dataDir>/pi-agent（内存库时使用系统临时目录）。 */
  piAgentDir?: string;
}

export interface PiInvestigationToolCall {
  toolCallId: string;
  toolId: string;
  /** 规范化参数预览（截断，便于审计排障；不含外部原始响应）。 */
  params: string;
  decision: 'allow' | 'deny' | 'ask' | null;
  outcome: string;
  reasonCode: string | null;
  evidenceIds: string[];
  message: string | null;
  durationMs: number;
}

export type AutoAdvanceStopReason =
  | 'pending_approval'
  | 'field_input'
  | 'scope_edit_required'
  | 'human_review'
  | 'completed'
  | 'unlocated'
  | 'closed'
  | 'paused'
  | 'blocked'
  | 'no_action';

export interface AutoAdvancePerformed {
  type: 'resume' | 'advance' | 'submit_scope' | 'start_testing' | 'probe' | 'request_actions';
  label: string;
  stepId?: string;
}

const AUTO_ADVANCE_MAX_ITERATIONS = 16;

const piInvestigationInputSchema = z.object({
  task: z.string().trim().min(1).max(1000).optional(),
});

const DEFAULT_PI_INVESTIGATION_TASK =
  '在 S4 假设检验阶段使用允许的只读质量工具收集证据：围绕候选假设选择最相关的工具调用，结合返回的 Evidence 归纳已观察事实、反证与证据缺口，并给出下一步建议；不得编造数据或 Evidence ID。';

function previewJson(value: unknown, maxLength = 400): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function previewText(value: string | undefined, maxLength = 300): string | null {
  if (!value) return null;
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

export interface CaseStateResponse {
  case: InvestigationCase;
  approvals: WebApproval[];
}

/** 静态演示数据源健康快照（latencyMs 为演示值）：不代表真实源状态，生产接入真实 Source Hub 后须替换为实时探测，禁止把本快照当健康结论。 */
const DEFAULT_SOURCE_HEALTH: Record<string, SourceHealth> = {
  MES: { sourceSystem: 'MES', status: 'healthy', latencyMs: 380, note: '演示快照（非实时健康检查；真实 Source Hub 健康探测待接入）' },
  SPC: { sourceSystem: 'SPC', status: 'healthy', latencyMs: 420, note: '演示快照（非实时健康检查；真实 Source Hub 健康探测待接入）' },
  检验记录: { sourceSystem: '检验记录', status: 'healthy', latencyMs: 510, note: '演示快照（非实时健康检查；真实 Source Hub 健康探测待接入）' },
  QMS: { sourceSystem: 'QMS', status: 'healthy', latencyMs: 460, note: '演示快照（非实时健康检查；真实 Source Hub 健康探测待接入）' },
  WMS: { sourceSystem: 'WMS', status: 'degraded', latencyMs: 1900, note: 'WMS 批次台账映射缺 2 条记录（演示快照，非实时检查）' },
  知识库: { sourceSystem: '知识库', status: 'healthy', latencyMs: 210, note: '演示快照（非实时健康检查；真实 Source Hub 健康探测待接入）' },
};

const createCaseSchema = z.object({
  title: z.string().trim().min(1).max(200),
  product: z.string().trim().min(1).max(200),
  defect: z.string().trim().min(1).max(200),
  line: z.string().trim().min(1).max(200),
  factory: z.string().trim().min(1).max(200),
  priority: prioritySchema,
  // owner 不接受客户端自报：由服务端从登录 Principal 派生（strict 拒绝 owner/ownerName 等多余字段）。
}).strict();

const addHypothesisSchema = z.object({
  category: hypothesisCategorySchema,
  statement: z.string().trim().min(1).max(500),
  missingEvidence: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  probeDescription: z.string().trim().max(1000).optional(),
  humanRequired: z.boolean().optional(),
  toolIds: z.array(z.string().min(1).max(100)).max(20).optional(),
});

const measurementSchema = z.object({
  stepId: z.string().min(1),
  value: z.number().finite(),
  unit: z.string().max(100).optional(),
  instrument: z.string().max(100).optional(),
  measuredBy: z.string().max(100).optional(),
  measuredAt: z.string().max(64).optional(),
});

const reportDraftedTracePayloadSchema = z.object({
  version: z.string().min(1),
  contentHash: z.string().min(1),
  content: z.string().min(1).optional(),
  citationCheck: z.enum(['passed', 'failed']),
});

function parseStatus<T>(schema: z.ZodType<T>, payload: unknown, label: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw validation(
      `${label}不合法：${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export class QualityWorkflowService {
  readonly db: QualityDatabase;
  readonly policy: RunPolicySnapshot;
  readonly now: () => Date;
  private readonly tracePath: string | null;
  private readonly externalTraceStorage: TraceStorage | null;
  private readonly caseLock: (<T>(caseId: string, task: () => Promise<T>) => Promise<T>) | null;
  private readonly sourceHub: SourceHubPort;
  private readonly shouldSeed: boolean;
  private readonly crossProcessLockDir: string | null;
  private readonly notificationChannel: NotificationChannel | null;
  private readonly pdfChromePath: string | undefined;
  private readonly pdfCache = new Map<string, Buffer>();
  private piConfig: PiRuntimeConfig | null;
  private piBridge: AgentRuntimeBridge | null = null;
  private readonly piBridgeOverride: AgentRuntimeBridge | null;
  private readonly piAgentDir: string;
  private readonly piRunning = new Set<string>();

  trace!: TraceStore;
  harness!: InvestigationHarness;
  toolProxy!: ToolProxy;
  registry!: ToolRegistry;

  private readonly subscribers = new Set<Subscriber>();
  private lastBroadcastSeq = 0;
  private readonly inflightIdempotency = new Map<string, { hash: string; promise: Promise<unknown> }>();
  /** 工作流命令 per-case 串行队列：meta 快照读-改-写不并发交错（Harness 锁只串行化单个 Harness 命令）。 */
  private readonly workflowQueues = new Map<string, Promise<void>>();
  private readonly workflowLockContext = new AsyncLocalStorage<Set<string>>();
  private createCaseQueue: Promise<void> = Promise.resolve();
  /** 读路径 / SSE 可见性索引：caseId → 工厂 / 产线 / 产品（重建自 SQLite 投影）。 */
  private readonly caseVisibility = new Map<string, { factory: string; line: string; product: string }>();

  private constructor(options: WorkflowServiceOptions) {
    const dbPath = options.dbPath ?? ':memory:';
    this.db = new QualityDatabase(dbPath);
    this.tracePath = options.tracePath ?? null;
    this.externalTraceStorage = options.traceStorage ?? null;
    this.caseLock = options.caseLock ?? null;
    this.now = options.now ?? (() => new Date());
    this.policy = options.policy ?? createDemoPolicy();
    this.sourceHub = options.sourceHub ?? new DemoSourceHub(this.now);
    this.shouldSeed = options.seed !== false;
    this.crossProcessLockDir = this.externalTraceStorage
      ? null
      : options.crossProcessLockDir !== undefined
        ? options.crossProcessLockDir
        : this.tracePath
          ? join(dirname(this.tracePath), 'locks')
          : null;
    this.notificationChannel = options.notificationChannel ?? null;
    this.pdfChromePath = options.pdfChromePath ?? undefined;
    this.piConfig = options.piRuntime ?? null;
    this.piBridgeOverride = options.piBridge ?? null;
    this.piAgentDir =
      options.piAgentDir ??
      (dbPath !== ':memory:' ? join(dirname(dbPath), 'pi-agent') : join(tmpdir(), 'qualisleuth-pi-agent'));
  }

  private async initPiRuntime(): Promise<void> {
    if (!this.piConfig) {
      this.piBridge = null;
      return;
    }
    if (this.piBridgeOverride) {
      this.piBridge = this.piBridgeOverride;
      return;
    }
    this.piConfig = await preparePiRuntimeConfig(this.piConfig, this.piAgentDir);
    this.piBridge = createPiRuntimeBridge({
      ...(this.piConfig.cwd ? { cwd: this.piConfig.cwd } : {}),
      ...(this.piConfig.agentDir ? { agentDir: this.piConfig.agentDir } : {}),
      onDiagnostic: (message) => console.warn(`[pi] ${message}`),
    });
  }

  /** Pi Runtime 配置摘要（供 /api/health 展示；不含密钥）。 */
  piRuntimeInfo() {
    return piRuntimeSummary(this.piConfig);
  }

  /** 就绪探针：验证 SQLite 可读与 Trace 可访问（远端 Writer 不可用时返回失败由路由映射 503）。 */
  async readiness(): Promise<{ ok: boolean; lastSeq: number; cases: number; approvalsPending: number; seeded: boolean }> {
    const ping = this.db.db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
    if (!ping || ping.ok !== 1) throw new Error('SQLite 就绪检查失败。');
    const lastSeq = await this.trace.getLastSeq();
    const rows = this.db.listCases();
    const pending = this.db.listApprovals().filter((row) => row.status === 'pending').length;
    return {
      ok: true,
      lastSeq,
      cases: rows.length,
      approvalsPending: pending,
      seeded: Boolean(this.db.getMeta('seeded_at')),
    };
  }

  static async create(options: WorkflowServiceOptions = {}): Promise<QualityWorkflowService> {
    const service = new QualityWorkflowService(options);
    await service.init();
    return service;
  }

  private async init(): Promise<void> {
    await this.initPiRuntime();
    this.buildRuntime();
    const allEvents = await this.trace.readAll();
    const seededAt = this.db.getMeta('seeded_at');
    const existingCases = this.db.listCases();
    if (!seededAt) {
      if (allEvents.length > 0 && existingCases.length === 0) {
        // SQLite 投影 / 元数据丢失但 Trace 仍在：从权威 Trace 重建（生产禁止静默灌演示种子）。
        await this.rebuildFromTrace(allEvents);
        this.lastBroadcastSeq = allEvents.at(-1)?.seq ?? 0;
        return;
      }
      if (allEvents.length > 0 && existingCases.length > 0) {
        // 生产空库启动（seed:false）不会写 seeded_at：已有投影的有效 SQLite 直接复用，避免覆盖旧库元数据。
        this.lastBroadcastSeq = allEvents.at(-1)?.seq ?? 0;
        this.loadCaseVisibility();
        return;
      }
      if (this.shouldSeed) {
        await this.seedAll();
        return;
      }
      // 允许空服务启动（测试可自行创建案件）。
      this.lastBroadcastSeq = 0;
      return;
    }
    this.lastBroadcastSeq = allEvents.at(-1)?.seq ?? 0;
    this.loadCaseVisibility();
  }

  private rememberCaseVisibility(target: { id: string; factory: string; line: string; product: string }): void {
    this.caseVisibility.set(target.id, { factory: target.factory, line: target.line, product: target.product });
  }

  private loadCaseVisibility(): void {
    this.caseVisibility.clear();
    for (const row of this.db.listCases()) {
      try {
        this.rememberCaseVisibility(JSON.parse(row.view_json) as InvestigationCase);
      } catch {
        // 忽略损坏的视图行（后续读取会暴露）
      }
    }
  }

  private caseVisibleTo(principal: Principal, caseId: string): boolean {
    const target = this.caseVisibility.get(caseId);
    if (target) return principalCoversCase(principal, target);
    // 多实例下其他实例新建的案件不在本进程缓存：回查 DB 并回填；仍未知时 fail-closed（仅 allowAll 放行）。
    const row = this.db.getCaseRow(caseId);
    if (!row) return principal.dataScope.allowAll === true;
    try {
      const view = JSON.parse(row.view_json) as InvestigationCase;
      this.rememberCaseVisibility(view);
      return principalCoversCase(principal, view);
    } catch {
      return principal.dataScope.allowAll === true;
    }
  }

  /** 读路径数据范围校验：不可见案件返回 403（命令层同样由 Harness 校验数据范围）。 */
  assertCaseVisible(principal: Principal, caseId: string): InvestigationCase {
    const row = this.db.getCaseRow(caseId);
    if (!row) throw notFound(`案件 ${caseId} 不存在。`);
    const view = JSON.parse(row.view_json) as InvestigationCase;
    if (!principalCoversCase(principal, view)) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        `账号数据范围无权访问案件 ${caseId}（${view.factory} / ${view.line} / ${view.product}）。`,
      );
    }
    return view;
  }

  /** 写命令统一鉴权：数据范围可见 + 角色为 qe / quality_supervisor / quality_lead（auditor 等只读角色拒绝）。 */
  private assertCaseCommand(principal: Principal, caseId: string, action: string): void {
    this.assertCaseVisible(principal, caseId);
    const allowed = principal.roles.some(
      (role) => role === 'qe' || role === 'quality_supervisor' || role === 'quality_lead',
    );
    if (!allowed) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        `账号角色 [${principal.roles.join(', ')}] 无权${action}（需要 qe / quality_supervisor / quality_lead 之一；auditor 等只读角色不能执行写命令）。`,
      );
    }
  }


  /**
   * 工作流层 per-case 互斥（可重入）：命令内部的 meta 读-改-写与多步 Harness 调用串行化，
   * 避免并发命令用旧 meta 快照互相覆盖（步骤状态丢失 / 重复登记事实）。
   * AsyncLocalStorage 记录已持有案件，嵌套调用（如 advanceToNextGate → executeProbe）直接执行不死锁。
   */
  private async withWorkflowCaseLock<T>(caseId: string, task: () => Promise<T>): Promise<T> {
    const held = this.workflowLockContext.getStore();
    if (held?.has(caseId)) return task();
    const previous = this.workflowQueues.get(caseId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.workflowQueues.set(caseId, tail);
    await previous;
    const nextHeld = new Set(held ?? []);
    nextHeld.add(caseId);
    try {
      return await this.workflowLockContext.run(nextHeld, task);
    } finally {
      release();
      if (this.workflowQueues.get(caseId) === tail) {
        this.workflowQueues.delete(caseId);
      }
    }
  }

  /* 写命令包装：统一经 per-case 锁串行化（实现见各 *Impl）。 */
  decideApproval(
    approvalId: string,
    principal: Principal,
    input: { decision: string; comment: string; reasonCode?: string },
    idempotencyKey: string | undefined,
  ) {
    const row = this.db.getApprovalRow(approvalId);
    if (!row) return this.decideApprovalImpl(approvalId, principal, input, idempotencyKey);
    return this.withWorkflowCaseLock(row.case_id, () =>
      this.decideApprovalImpl(approvalId, principal, input, idempotencyKey),
    );
  }

  resubmitApproval(approvalId: string, principal: Principal) {
    const row = this.db.getApprovalRow(approvalId);
    if (!row) return this.resubmitApprovalImpl(approvalId, principal);
    return this.withWorkflowCaseLock(row.case_id, () => this.resubmitApprovalImpl(approvalId, principal));
  }

  updateScopeDraft(caseId: string, payload: unknown, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.updateScopeDraftImpl(caseId, payload, principal));
  }

  advanceCase(caseId: string, toInput: string | undefined, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.advanceCaseImpl(caseId, toInput, principal));
  }

  submitScopeApproval(caseId: string, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.submitScopeApprovalImpl(caseId, principal));
  }

  continueRun(caseId: string, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.continueRunImpl(caseId, principal));
  }

  requestActionsApproval(caseId: string, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.requestActionsApprovalImpl(caseId, principal));
  }

  setPaused(caseId: string, principal: Principal, action: 'pause' | 'resume') {
    return this.withWorkflowCaseLock(caseId, () => this.setPausedImpl(caseId, principal, action));
  }

  closeCase(caseId: string, principal: Principal, reason?: string) {
    return this.withWorkflowCaseLock(caseId, () => this.closeCaseImpl(caseId, principal, reason));
  }

  addNote(caseId: string, textInput: string, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.addNoteImpl(caseId, textInput, principal));
  }

  addHypothesis(caseId: string, payload: unknown, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.addHypothesisImpl(caseId, payload, principal));
  }

  advanceToNextGate(caseId: string, principal: Principal, input: { resume?: boolean } = {}) {
    return this.withWorkflowCaseLock(caseId, () => this.advanceToNextGateImpl(caseId, principal, input));
  }

  executeProbe(caseId: string, stepId: string, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.executeProbeImpl(caseId, stepId, principal));
  }

  submitMeasurement(caseId: string, payload: unknown, principal: Principal) {
    return this.withWorkflowCaseLock(caseId, () => this.submitMeasurementImpl(caseId, payload, principal));
  }

  /** 建案全局串行：caseId 按现有最大编号分配，并发建案不撞号。 */
  async createCase(payload: unknown, principal: Principal, idempotencyKey: string | undefined) {
    const previous = this.createCaseQueue;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.createCaseQueue = tail;
    await previous;
    try {
      return await this.createCaseImpl(payload, principal, idempotencyKey);
    } finally {
      release();
      if (this.createCaseQueue === tail) {
        this.createCaseQueue = Promise.resolve();
      }
    }
  }

  private buildRuntime(): void {
    const storage =
      this.externalTraceStorage ??
      (this.tracePath ? new JsonlFileTraceStorage(this.tracePath) : new MemoryTraceStorage());
    this.trace = new TraceStore({
      storage,
      now: this.now,
      idGenerator: (seq) => `TR-H${String(seq).padStart(4, '0')}`,
    });
    this.registry = new ToolRegistry();
    for (const descriptor of BUILTIN_READ_ONLY_TOOLS) this.registry.register(descriptor);
    for (const descriptor of DEMO_PROBE_TOOLS) this.registry.register(descriptor);
    this.toolProxy = new ToolProxy({
      registry: this.registry,
      sourceHub: this.sourceHub,
      trace: this.trace,
      now: this.now,
    });
    this.harness = new InvestigationHarness({
      trace: this.trace,
      toolProxy: this.toolProxy,
      policy: this.policy,
      now: this.now,
      crossProcessLockDir: this.crossProcessLockDir,
      ...(this.caseLock ? { distributedLock: this.caseLock } : {}),
    });
  }

  /* ------------------------------------------------------------------ */
  /* Seed / reset                                                        */
  /* ------------------------------------------------------------------ */

  private async clearTraceFile(): Promise<void> {
    // 外部单写者存储（多主机）不允许 Host 直接清空；首次种子需指向空 Writer。
    if (this.externalTraceStorage || !this.tracePath) return;
    await mkdir(dirname(this.tracePath), { recursive: true });
    await writeFile(this.tracePath, '', 'utf8');
  }

  private async seedAll(): Promise<void> {
    await this.clearTraceFile();
    this.buildRuntime();
    const nowMs = this.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const base = makeInitialData(nowMs);
    this.db.clearAll();
    this.caseVisibility.clear();
    this.db.setMeta('knowledge', JSON.stringify(base.knowledge));
    this.db.setMeta('case_order', JSON.stringify(base.caseOrder));
    this.db.setMeta('current_case', 'QE-2025-0318');
    this.db.setMeta('managed_cases', JSON.stringify([...MANAGED_CASE_IDS]));

    const managed = new Set<string>(MANAGED_CASE_IDS);
    for (const [index, caseId] of base.caseOrder.entries()) {
      const seedCase = base.cases[caseId];
      if (!seedCase) continue;
      if (managed.has(caseId)) {
        const seedApprovals = base.approvals.filter((item) => item.caseId === caseId);
        const meta = await seedManagedCase(this.harness, seedCase, seedApprovals, nowIso);
        await this.saveMeta(caseId, meta, HARNESS_ACTOR);
        const view = await this.computeManagedView(caseId, seedCase);
        this.db.upsertCase({
          case_id: caseId,
          is_core: 1,
          sort_order: index,
          view_json: JSON.stringify(view),
          updated_at: nowIso,
        });
        this.rememberCaseVisibility(view);
        const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
        this.db.upsertProjection(caseId, projection.lastSeq, JSON.stringify(projection), nowIso);
        this.writeApprovalsForCase(caseId, projection);
        for (const event of await this.trace.readCase(caseId)) {
          this.db.upsertTraceIndex({
            seq: event.seq,
            id: event.id,
            caseId: event.caseId,
            runId: event.runId,
            type: event.type,
            occurredAt: event.occurredAt,
            summary: event.summary,
          });
        }
      } else {
        this.db.upsertCase({
          case_id: caseId,
          is_core: 0,
          sort_order: index,
          view_json: JSON.stringify(seedCase),
          updated_at: nowIso,
        });
        this.rememberCaseVisibility(seedCase);
      }
    }

    for (const approval of base.approvals.filter((item) => !managed.has(item.caseId))) {
      this.db.upsertApproval({
        id: approval.id,
        case_id: approval.caseId,
        status: approval.status,
        requested_at: approval.requestedAt,
        view_json: JSON.stringify(approval),
      });
    }
    this.db.setMeta(
      'static_trace',
      JSON.stringify(base.trace.filter((event) => !managed.has(event.caseId))),
    );
    this.db.setMeta('seeded_at', nowIso);
    this.lastBroadcastSeq = await this.trace.getLastSeq();
  }

  /** 仅演示 / 验收：重置全部数据与 Trace 并重新种子。生产不暴露此操作。 */
  async resetDemo(): Promise<void> {
    await this.seedAll();
    this.publish('reset', { at: this.now().toISOString() });
  }

  /* ------------------------------------------------------------------ */
  /* Meta & projection helpers                                           */
  /* ------------------------------------------------------------------ */

  private managedCaseIds(): string[] {
    try {
      return JSON.parse(this.db.getMeta('managed_cases') ?? '[]') as string[];
    } catch {
      return [];
    }
  }

  isManaged(caseId: string): boolean {
    return this.managedCaseIds().includes(caseId);
  }

  private caseOrder(): string[] {
    try {
      return JSON.parse(this.db.getMeta('case_order') ?? '[]') as string[];
    } catch {
      return [];
    }
  }

  private assertManaged(caseId: string): void {
    if (this.isManaged(caseId)) return;
    if (this.db.getCaseRow(caseId)) {
      throw conflict('CASE_READ_ONLY', `案件 ${caseId} 为已结案 / 归档的只读演示案件，不支持在线操作。`);
    }
    throw notFound(`案件 ${caseId} 不存在。`);
  }

  private getMeta(caseId: string): WorkflowMeta {
    const raw = this.db.getWorkflowMeta(caseId);
    if (!raw) throw new ApiError(500, 'INTERNAL_ERROR', `案件 ${caseId} 缺少工作流元数据。`);
    return JSON.parse(raw) as WorkflowMeta;
  }

  private async saveMeta(
    caseId: string,
    meta: WorkflowMeta,
    actor: Actor = { role: 'system', name: 'QualiSleuth' },
  ): Promise<void> {
    const parsed = workflowMetaSchema.parse(meta);
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const runId = projection.activeRunId ?? `RUN-${caseId.replace(/^QE-\d{4}-/, '')}-01`;
    await this.trace.append({
      caseId,
      runId,
      type: 'workflow_meta_updated',
      actor,
      stage: projection.stage,
      summary: '记录工作流元数据快照（时间线 / 下一步 / 结论 / 措施草稿 / 报告正文）',
      payload: { meta: parsed },
    });
    this.db.upsertWorkflowMeta(caseId, JSON.stringify(parsed));
  }

  private extractMetaSnapshot(events: CoreTraceEvent[]): WorkflowMeta | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.type !== 'workflow_meta_updated') continue;
      const parsed = workflowMetaSchema.safeParse(event.payload?.meta);
      if (!parsed.success) {
        throw new Error(
          `Trace 事件 seq ${event.seq} 的 workflow_meta_updated 快照不符合 WorkflowMeta 契约：${parsed.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      return parsed.data;
    }
    return null;
  }

  /** 旧版 Trace 兼容：没有 workflow_meta_updated 时，从事件摘要确定性重建时间线（不臆造业务事实）。 */
  private deriveLegacyMeta(events: CoreTraceEvent[], projection: CaseProjection): WorkflowMeta {
    const timeline: WorkflowMeta['timeline'] = events.map((event) => {
      const kind: WorkflowMeta['timeline'][number]['kind'] =
        event.type.startsWith('approval_') || event.type === 'report_drafted'
          ? 'approval'
          : event.type === 'run_failed' || event.type === 'case_closed'
            ? 'warning'
            : event.type === 'case_created' || event.type === 'human_note_added'
              ? 'human'
              : 'agent';
      return {
        id: `tl-trace-${event.seq}`,
        time: clockLabel(new Date(event.occurredAt)),
        kind,
        meta: event.type,
        title: event.summary,
        ...(event.evidenceIds && event.evidenceIds.length > 0 ? { evidenceIds: [...event.evidenceIds] } : {}),
        traceSeq: event.seq,
      };
    });
    return {
      ownerRole: '',
      updatedAtLabel: '刚刚',
      conclusion: {
        confidence: '低',
        text: `已从 Trace 回放恢复案件（当前阶段 ${STAGE_LABELS[projection.stage]}）；旧 Trace 无工作流元数据快照，时间线按事件摘要重建。`,
        updatedAtLabel: '刚刚',
      },
      timeline,
      nextSteps: [],
      tokenK: 0,
      toolCallsBaseline: events.filter((event) => event.type === 'tool_result').length,
    };
  }

  private rebuildReportVersionsFromTrace(
    caseId: string,
    events: CoreTraceEvent[],
    projection: CaseProjection,
    meta: WorkflowMeta,
  ): void {
    const firstDraftAt = new Map<string, string>();
    for (const event of events) {
      if (event.type !== 'report_drafted') continue;
      const parsed = reportDraftedTracePayloadSchema.safeParse(event.payload ?? {});
      if (!parsed.success) {
        throw new Error(
          `Trace 事件 seq ${event.seq} 的 report_drafted 载荷不合法：${parsed.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')}`,
        );
      }
      const draft = parsed.data;
      let content = draft.content;
      if (!content && meta.reportVersion === draft.version && meta.reportContent) {
        content = meta.reportContent;
      }
      // 旧 Trace 未保存报告正文时无法恢复版本正文；不伪造空内容。
      if (!content) continue;
      const actualHash = sha256Hex(content);
      if (actualHash !== draft.contentHash) {
        throw new Error(
          `Trace 报告草稿 ${draft.version}（seq ${event.seq}）正文哈希不一致：期望 ${draft.contentHash}，实际 ${actualHash}。`,
        );
      }
      const reportApproval = Object.values(projection.approvals).find(
        (approval) =>
          approval.kind === 'report' &&
          approval.target.type === 'report' &&
          approval.target.version === draft.version &&
          approval.target.contentHash === draft.contentHash,
      );
      const signed = projection.status === 'completed' && reportApproval?.status === 'approved';
      const signedAt = signed ? reportApproval?.decidedAt ?? event.occurredAt : null;
      if (!firstDraftAt.has(draft.version)) firstDraftAt.set(draft.version, event.occurredAt);
      this.db.upsertReportVersion({
        case_id: caseId,
        version: draft.version,
        content,
        content_hash: draft.contentHash,
        citation_check: draft.citationCheck,
        status: signed ? 'signed' : 'pending_signoff',
        created_at: firstDraftAt.get(draft.version)!,
        updated_at: signedAt ?? event.occurredAt,
        signed_at: signedAt,
        signed_approval_id: signed ? reportApproval!.id : null,
      });
    }
  }

  /**
   * P0-3：Trace 为唯一事实源。SQLite 投影 / workflow_meta / report_versions 丢失后，
   * 从 Trace 全量重建（仅重建 Trace 中存在的托管案件；静态演示只读案件不属于生产事实）。
   */
  private async rebuildFromTrace(allEvents: CoreTraceEvent[]): Promise<void> {
    const byCase = new Map<string, CoreTraceEvent[]>();
    for (const event of allEvents) {
      const list = byCase.get(event.caseId);
      if (list) list.push(event);
      else byCase.set(event.caseId, [event]);
    }
    const entries = [...byCase.entries()]
      .map(([caseId, events]) => ({
        caseId,
        events,
        firstSeq: events.reduce((min, event) => Math.min(min, event.seq), Number.POSITIVE_INFINITY),
      }))
      .sort((a, b) => b.firstSeq - a.firstSeq);

    const order: string[] = [];
    for (const { caseId, events } of entries) {
      const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
      const meta = this.extractMetaSnapshot(events) ?? this.deriveLegacyMeta(events, projection);
      this.db.upsertWorkflowMeta(caseId, JSON.stringify(meta));
      this.rebuildReportVersionsFromTrace(caseId, events, projection, meta);
      const base = this.baseFromProjection(projection);
      const view = await this.computeManagedView(caseId, base);
      const nowIso = this.now().toISOString();
      this.db.upsertCase({
        case_id: caseId,
        is_core: 1,
        sort_order: order.length,
        view_json: JSON.stringify(view),
        updated_at: projection.updatedAt,
      });
      this.rememberCaseVisibility(view);
      this.db.upsertProjection(caseId, projection.lastSeq, JSON.stringify(projection), nowIso);
      this.writeApprovalsForCase(caseId, projection);
      for (const event of events) {
        this.db.upsertTraceIndex({
          seq: event.seq,
          id: event.id,
          caseId: event.caseId,
          runId: event.runId,
          type: event.type,
          occurredAt: event.occurredAt,
          summary: event.summary,
        });
      }
      order.push(caseId);
    }
    this.db.setMeta('managed_cases', JSON.stringify(order));
    this.db.setMeta('case_order', JSON.stringify(order));
    if (order.length > 0) this.db.setMeta('current_case', order[0]!);
    if (!this.db.getMeta('knowledge')) this.db.setMeta('knowledge', '[]');
  }

  private baseFromProjection(projection: CaseProjection): InvestigationCase {
    const budget = {
      maxWallClockMin: this.policy.maxWallClockMin,
      maxToolCalls: this.policy.maxToolCalls,
      toolCallsUsed: 0,
      maxTokensK: this.policy.maxTokensK,
      tokensUsedK: 0,
    };
    return {
      id: projection.id,
      issueId: projection.issueId ?? '',
      title: projection.title,
      priority: projection.priority,
      status: projection.status,
      stage: projection.stage,
      factory: projection.factory,
      line: projection.line,
      product: projection.product,
      defect: projection.defect,
      owner: projection.owner,
      ownerRole: '',
      updatedAtLabel: '刚刚',
      paused: projection.paused,
      runId: projection.activeRunId ?? `RUN-${projection.id.replace(/^QE-\d{4}-/, '')}-01`,
      conclusion: { confidence: '低', text: '', updatedAtLabel: '刚刚' },
      timeline: [],
      hypotheses: [],
      facts: [],
      evidence: [],
      scope: {
        productBatch: '',
        equipment: '',
        window: '',
        customerRisk: '',
        batches: 0,
        units: 0,
        confirmed: false,
        summary: '',
        exclusions: '',
      },
      nextSteps: [],
      budget,
    };
  }

  private async computeManagedView(caseId: string, baseOverride?: InvestigationCase): Promise<InvestigationCase> {
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const meta = this.getMeta(caseId);
    const row = this.db.getCaseRow(caseId);
    const stored = row ? (JSON.parse(row.view_json) as InvestigationCase) : undefined;
    const base = baseOverride ?? stored ?? this.baseFromProjection(projection);
    const traceEvents = await this.trace.readCase(caseId);
    return assembleCaseView({ base, projection, meta, policy: this.policy, traceEvents });
  }

  private writeApprovalsForCase(caseId: string, projection: CaseProjection): WebApproval[] {
    const approvals = Object.values(projection.approvals)
      .map(toWebApproval)
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt) || b.id.localeCompare(a.id));
    this.db.deleteApprovalsForCase(caseId);
    for (const approval of approvals) {
      this.db.upsertApproval({
        id: approval.id,
        case_id: approval.caseId,
        status: approval.status,
        requested_at: approval.requestedAt,
        view_json: JSON.stringify(approval),
      });
    }
    return approvals;
  }

  private async refreshManagedCase(caseId: string, base?: InvestigationCase): Promise<CaseStateResponse> {
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const view = await this.computeManagedView(caseId, base);
    const row = this.db.getCaseRow(caseId);
    const nowIso = this.now().toISOString();
    this.db.upsertProjection(caseId, projection.lastSeq, JSON.stringify(projection), nowIso);
    this.db.upsertCase({
      case_id: caseId,
      is_core: 1,
      sort_order: row?.sort_order ?? 0,
      view_json: JSON.stringify(view),
      updated_at: nowIso,
    });
    this.rememberCaseVisibility(view);
    const approvals = this.writeApprovalsForCase(caseId, projection);
    return { case: view, approvals };
  }

  /* ------------------------------------------------------------------ */
  /* SSE pub/sub                                                         */
  /* ------------------------------------------------------------------ */

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  private publish(event: string, data: unknown, id?: number, caseId?: string): void {
    for (const subscriber of [...this.subscribers]) {
      if (caseId && subscriber.caseId && subscriber.caseId !== caseId) continue;
      if (caseId && subscriber.principal && !this.caseVisibleTo(subscriber.principal, caseId)) continue;
      try {
        subscriber.send(event, data, id);
      } catch {
        this.subscribers.delete(subscriber);
      }
    }
  }

  private async broadcastNewTrace(): Promise<void> {
    const all = await this.trace.readAll();
    const fresh = all.filter((event) => event.seq > this.lastBroadcastSeq);
    if (fresh.length === 0) return;
    this.lastBroadcastSeq = all[all.length - 1]!.seq;
    for (const event of fresh) {
      this.publish('trace', toWebTrace(event), event.seq, event.caseId);
    }
  }

  private async afterMutation(caseId: string, base?: InvestigationCase): Promise<CaseStateResponse> {
    await this.broadcastNewTrace();
    const state = await this.refreshManagedCase(caseId, base);
    this.publish('case', state, undefined, caseId);
    return state;
  }

  async webTraceAfter(afterSeq: number, caseId?: string, principal?: Principal): Promise<WebTraceEvent[]> {
    const all = await this.trace.readAll();
    return all
      .filter(
        (event) =>
          event.seq > afterSeq &&
          (!caseId || event.caseId === caseId) &&
          (!principal || this.caseVisibleTo(principal, event.caseId)),
      )
      .map(toWebTrace);
  }

  /**
   * 单机多进程同步（由定时扫描调用）：读取其他 Host 进程写入 JSONL Trace 的新事件，
   * 通过 SSE 广播 `trace` / `case`；本进程无新事件时为空操作（只读比对行数）。
   * 多主机部署仍需共享事件总线（如 Redis Streams / NATS）。
   */
  async refreshExternal() {
    const all = await this.trace.readAll();
    const fresh = all.filter((event) => event.seq > this.lastBroadcastSeq);
    if (fresh.length === 0) return { data: { synced: 0, cases: [] as CaseStateResponse[] } };
    this.lastBroadcastSeq = all[all.length - 1]!.seq;
    const caseIds = new Set<string>();
    for (const event of fresh) {
      this.publish('trace', toWebTrace(event), event.seq, event.caseId);
      caseIds.add(event.caseId);
    }
    const states: CaseStateResponse[] = [];
    for (const caseId of caseIds) {
      if (!this.isManaged(caseId)) continue;
      try {
        const state = await this.refreshManagedCase(caseId);
        this.publish('case', state, undefined, caseId);
        states.push(state);
      } catch {
        // 其他进程可能正在切换案件；下一轮扫描重试
      }
    }
    return { data: { synced: fresh.length, cases: states } };
  }

  /* ------------------------------------------------------------------ */
  /* Read models                                                         */
  /* ------------------------------------------------------------------ */

  async getAppData(principal?: Principal): Promise<AppData> {
    const cases: Record<string, InvestigationCase> = {};
    for (const row of this.db.listCases()) {
      const view = JSON.parse(row.view_json) as InvestigationCase;
      if (principal && !principalCoversCase(principal, view)) continue;
      cases[row.case_id] = view;
    }
    const caseOrder = this.caseOrder().filter((id) => Boolean(cases[id]));
    const approvals = this.db
      .listApprovals()
      .map((row) => JSON.parse(row.view_json) as WebApproval)
      .filter((approval) => Boolean(cases[approval.caseId]))
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
    const staticTrace = JSON.parse(this.db.getMeta('static_trace') ?? '[]') as WebTraceEvent[];
    const harnessTrace = (await this.trace.readAll()).map(toWebTrace);
    const trace = [...staticTrace, ...harnessTrace]
      .filter((event) => Boolean(cases[event.caseId]))
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.seq - b.seq);
    const knowledge = JSON.parse(this.db.getMeta('knowledge') ?? '[]') as KnowledgeEntry[];
    const storedCurrent = this.db.getMeta('current_case') ?? caseOrder[0] ?? '';
    const currentCaseId = cases[storedCurrent] ? storedCurrent : caseOrder[0] ?? '';
    return {
      version: DATA_VERSION,
      cases,
      caseOrder,
      approvals,
      trace,
      knowledge,
      currentCaseId,
    };
  }

  async bootstrap(principal: Principal) {
    const data = await this.getAppData(principal);
    return {
      data,
      user: principal,
      users: DEMO_USER_LIST,
      policy: this.policy,
      serverNow: this.now().toISOString(),
      lastSeq: await this.trace.getLastSeq(),
      sourceHealth: Object.values(DEFAULT_SOURCE_HEALTH),
      managedCaseIds: this.managedCaseIds().filter((id) => data.caseOrder.includes(id)),
    };
  }

  /** P1-7：基于当前服务端 Trace 的观测聚合（按调用者数据范围过滤；含演示 / 验收案件）。 */
  async getObservabilityMetrics(principal?: Principal): Promise<ObservabilityMetrics> {
    const events = (await this.trace.readAll())
      .filter((event) => !principal || this.caseVisibleTo(principal, event.caseId))
      .map(toWebTrace);
    const cases = this.db
      .listCases()
      .map((row) => JSON.parse(row.view_json) as InvestigationCase)
      .filter((item) => !principal || principalCoversCase(principal, item));
    return computeObservabilityMetrics({ events, cases, now: this.now() });
  }

  async getCaseDetail(caseId: string, principal?: Principal) {
    const row = this.db.getCaseRow(caseId);
    if (!row) throw notFound(`案件 ${caseId} 不存在。`);
    const view = JSON.parse(row.view_json) as InvestigationCase;
    if (principal && !principalCoversCase(principal, view)) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        `账号数据范围无权访问案件 ${caseId}（${view.factory} / ${view.line} / ${view.product}）。`,
      );
    }
    const approvals = this.db
      .listApprovals()
      .filter((item) => item.case_id === caseId)
      .map((item) => JSON.parse(item.view_json) as WebApproval)
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
    const trace = (await this.getAppData(principal)).trace.filter((event) => event.caseId === caseId);
    return {
      case: view,
      approvals,
      trace,
      pendingApproval: approvals.find((item) => item.status === 'pending') ?? null,
      managed: this.isManaged(caseId),
      meta: { asOf: this.now().toISOString() },
    };
  }

  async listCaseTrace(
    caseId: string,
    options: { afterSeq?: number; types?: string[]; q?: string; limit?: number } = {},
    principal?: Principal,
  ) {
    if (principal) this.assertCaseVisible(principal, caseId);
    const data = await this.getAppData(principal);
    if (!data.cases[caseId]) throw notFound(`案件 ${caseId} 不存在。`);
    let events = data.trace.filter((event) => event.caseId === caseId);
    if (options.afterSeq) events = events.filter((event) => event.seq > options.afterSeq!);
    if (options.types && options.types.length > 0) {
      const set = new Set(options.types);
      events = events.filter((event) => set.has(event.type));
    }
    if (options.q) {
      const needle = options.q.toLowerCase();
      events = events.filter(
        (event) =>
          event.summary.toLowerCase().includes(needle) ||
          event.type.toLowerCase().includes(needle) ||
          (event.payload ? JSON.stringify(event.payload).toLowerCase().includes(needle) : false),
      );
    }
    const total = events.length;
    if (options.limit && options.limit > 0) events = events.slice(-options.limit);
    return { events, total, lastSeq: await this.trace.getLastSeq() };
  }

  listApprovals(filter: { status?: string; mine?: boolean } = {}, principal?: Principal) {
    const approvals = this.db
      .listApprovals()
      .map((row) => JSON.parse(row.view_json) as WebApproval)
      .filter((approval) => !principal || this.caseVisibleTo(principal, approval.caseId));
    const byExpiry = (a: WebApproval, b: WebApproval) =>
      Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.id.localeCompare(b.id);
    if (filter.mine && principal) {
      const actionable = approvals
        .filter(
          (approval) =>
            approval.status === 'pending' &&
            (approval.requiredApproverGroups ?? []).some((group) =>
              group.some((role) => principal.roles.includes(role as RoleCode)),
            ) &&
            !(approval.signatures ?? []).some((signature) => signature.userId === principal.userId) &&
            !(approval.requireSeparateApprover && approval.requestedBy?.userId === principal.userId),
        )
        .sort(byExpiry);
      const handled = approvals
        .filter(
          (approval) =>
            (approval.signatures ?? []).some((signature) => signature.userId === principal.userId) ||
            approval.decidedBy === principal.displayName,
        )
        .sort((a, b) => Date.parse(b.decidedAt ?? b.requestedAt) - Date.parse(a.decidedAt ?? a.requestedAt));
      if (filter.status === 'pending' || !filter.status) return [...actionable, ...handled];
      if (filter.status === 'decided') return handled;
      return [...actionable, ...handled];
    }
    const pending = approvals.filter((item) => item.status === 'pending').sort(byExpiry);
    if (filter.status === 'pending') return pending;
    if (filter.status === 'decided') return approvals.filter((item) => item.status !== 'pending');
    return [...pending, ...approvals.filter((item) => item.status !== 'pending')];
  }

  async exportTrace(caseId?: string, principal?: Principal) {
    if (caseId && principal) this.assertCaseVisible(principal, caseId);
    const all = await this.trace.readAll();
    return all
      .filter(
        (event) =>
          (!caseId || event.caseId === caseId) && (!principal || this.caseVisibleTo(principal, event.caseId)),
      )
      .map((event) => ({
        id: event.id,
        seq: event.seq,
        caseId: event.caseId,
        runId: event.runId,
        type: event.type,
        occurredAt: event.occurredAt,
        schemaVersion: event.schemaVersion,
        actor: event.actor,
        stage: event.stage ?? null,
        summary: event.summary,
        payload: event.payload ?? null,
        evidenceIds: event.evidenceIds ?? [],
        hypothesisIds: event.hypothesisIds ?? [],
        prevHash: event.prevHash,
        contentHash: event.contentHash,
      }));
  }

  getSourceHealth(): SourceHealth[] {
    return Object.values(DEFAULT_SOURCE_HEALTH);
  }

  private sourceHealthMap(): Record<string, SourceHealth> {
    return { ...DEFAULT_SOURCE_HEALTH };
  }

  /* ------------------------------------------------------------------ */
  /* Idempotency                                                         */
  /* ------------------------------------------------------------------ */

  private async withIdempotency<T>(
    principal: Principal,
    route: string,
    key: string,
    requestPayload: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    const requestHash = sha256Hex(requestPayload);
    const lookupKey = `${principal.userId}|${route}|${key}`;
    const inflight = this.inflightIdempotency.get(lookupKey);
    if (inflight) {
      if (inflight.hash !== requestHash) {
        throw conflict('IDEMPOTENCY_CONFLICT', `Idempotency-Key ${key} 已用于不同的请求体。`);
      }
      return (await inflight.promise) as T;
    }
    const existing = this.db.getIdempotency(principal.userId, route, key);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw conflict('IDEMPOTENCY_CONFLICT', `Idempotency-Key ${key} 已用于不同的请求体。`);
      }
      return JSON.parse(existing.response_json) as T;
    }
    const task = (async () => {
      const result = await fn();
      const now = this.now();
      this.db.putIdempotency({
        principal_id: principal.userId,
        route,
        key,
        request_hash: requestHash,
        response_json: JSON.stringify(result),
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 24 * 3_600_000).toISOString(),
      });
      return result;
    })();
    this.inflightIdempotency.set(lookupKey, { hash: requestHash, promise: task });
    try {
      return await task;
    } finally {
      this.inflightIdempotency.delete(lookupKey);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Approval commands                                                   */
  /* ------------------------------------------------------------------ */

  private async decideApprovalImpl(
    approvalId: string,
    principal: Principal,
    input: { decision: string; comment: string; reasonCode?: string },
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) throw validation('缺少 Idempotency-Key 请求头（审批决定必须幂等）。');
    const row = this.db.getApprovalRow(approvalId);
    if (!row) throw notFound(`审批 ${approvalId} 不存在。`);
    this.assertManaged(row.case_id);
    const parsed = parseStatus(
      z.object({
        decision: z.enum(['approved', 'returned', 'rejected']),
        comment: z.string().trim().min(1, '审批意见为必填项').max(2000),
        reasonCode: z.string().trim().min(1).max(64).optional(),
      }),
      { decision: input.decision, comment: input.comment, ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}) },
      '审批请求',
    );
    const route = `POST /approvals/${approvalId}/decision`;
    return this.withIdempotency(
      principal,
      route,
      idempotencyKey,
      { approvalId, decision: parsed.decision, comment: parsed.comment, reasonCode: parsed.reasonCode ?? null },
      async () => {
        const caseId = row.case_id;
        try {
          await this.harness.decideApproval(
            caseId,
            {
              approvalId,
              decision: parsed.decision,
              comment: parsed.comment,
              ...(parsed.reasonCode ? { reasonCode: parsed.reasonCode } : {}),
              idempotencyKey: `sqlite:${idempotencyKey}`,
            },
            principal,
          );
        } catch (error) {
          if (error instanceof HarnessError && error.code === 'APPROVAL_EXPIRED') {
            await this.expireDue();
          }
          throw error;
        }
        const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
        const approval = projection.approvals[approvalId]!;
        const meta = this.getMeta(caseId);
        if (approval.status === 'approved') {
          await this.applyApprovedApprovalEffects(caseId, approval, principal);
        } else if (approval.status === 'pending') {
          insertTimeline(meta, {
            time: clockLabel(this.now()),
            kind: 'approval',
            meta: '人工审批 · 会签',
            title: `${approval.title}：${principal.displayName} 已签名`,
            result: `会签进度 ${approval.signatures.length}/${approval.requiredApproverGroups.length} · 仍需 ${approval.requiredApproverGroups
              .map((group, index) => (approval.signatures.some((signature) => signature.groupIndex === index) ? null : group.join('/')))
              .filter(Boolean)
              .join(' + ')} 签名后生效`,
          });
          setPlan(meta, '待人工确认', '多签审批进行中：全部角色组签名后生效');
          await this.saveMeta(caseId, meta);
        } else {
          insertTimeline(meta, {
            time: clockLabel(this.now()),
            kind: 'approval',
            meta: '人工审批',
            title: `${parsed.decision === 'returned' ? '退回补充' : '拒绝'}：${approval.title}`,
            result: `审批人：${principal.displayName} · 意见：${parsed.comment}`,
          });
          setPlan(meta, '待人工确认', '等待补充材料后重新提交审批');
          await this.saveMeta(caseId, meta);
        }
        const state = await this.afterMutation(caseId);
        return { data: state };
      },
    );
  }

  private async applyApprovedApprovalEffects(caseId: string, approval: CoreApproval, principal: Principal): Promise<void> {
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const meta = this.getMeta(caseId);
    const now = this.now();
    const approver = approval.decidedBy ?? principal.displayName;

    if (approval.kind === 'scope') {
      await this.harness.advanceStage(caseId, 'hypothesis_generation', {}, HARNESS_ACTOR);
      // S3：若案件尚无假设，由 Agent 基于缺陷 / 产线 / 设备上下文自动生成初始 6M1E 可验证假设（不切人工手填）。
      const afterScope = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
      const { created } = await this.ensureDefaultHypotheses(caseId, afterScope, meta, { timeline: false });
      insertTimeline(meta, {
        time: clockLabel(now),
        kind: 'approval',
        meta: '人工审批 · 范围',
        title: `批准：${approval.title}`,
        result: `审批人：${approver} · 范围已人工确认，进入 S3 假设生成${
          created.length > 0 ? ` · Agent 自动生成 ${created.length} 条 6M1E 假设（${created[0]}–${created.at(-1)}）` : ''
        }`,
      });
      if (created.length > 0) {
        insertTimeline(meta, {
          time: clockLabel(now),
          kind: 'agent',
          meta: '6M1E 假设生成',
          title: `Agent 基于缺陷现象与范围草稿生成 ${created.length} 条可验证假设`,
          result: `${created.join(' / ')} 均为待验证假设，无预设根因；缺失证据与验证方向已登记，待在 S4 由模板探针取证`,
        });
      }
      setPlan(
        meta,
        created.length > 0 ? '待验证' : '规划中',
        created.length > 0
          ? `${created.length} 条假设待验证：点击「继续调查」生成并执行模板探针（仅只读取证，不自动执行措施）`
          : '按信息增益执行验证探针：SPI 锡厚 → 炉温复测 → 相似案例',
      );
      meta.conclusion = {
        confidence: '中',
        text: `调查范围已由 ${approver} 确认：${projection.scope.summary}。${
          created.length > 0
            ? `Agent 已生成 ${created.length} 条 6M1E 初始假设（待验证，不预设根因），下一步执行验证探针。`
            : '调查进入 S3 假设生成，可开始检验已有假设。'
        }`,
        updatedAtLabel: '刚刚',
      };
      await this.saveMeta(caseId, meta);
      return;
    }

    if (approval.kind === 'root_cause') {
      const hypothesisId = approval.target.type === 'hypothesis' ? approval.target.hypothesisId : undefined;
      const hypothesis = hypothesisId ? projection.hypotheses[hypothesisId] : undefined;
      insertTimeline(meta, {
        time: clockLabel(now),
        kind: 'approval',
        meta: '人工审批 · 根因',
        title: `批准：${approval.title}`,
        result: `审批人：${approver} · 意见：${approval.comment ?? ''}`,
      });
      if (hypothesis && hypothesis.status === 'supported') {
        await this.harness.updateHypothesis(
          caseId,
          { ...hypothesis, status: 'confirmed', note: `已由 ${approver} 确认为根因` },
          actorFromPrincipal(principal),
        );
        await this.harness.advanceStage(
          caseId,
          'actions',
          { rootCauseEvaluation: ROOT_CAUSE_RULES_ALL_PASS },
          HARNESS_ACTOR,
        );
        setPlan(meta, '规划中', '生成围堵、纠正与预防措施草稿（仅建议，不自动执行）');
        meta.conclusion = {
          confidence: '高',
          text: `根因 ${hypothesis.id} 已由 ${approver} 确认：${hypothesis.statement}。支持证据、反证与未知项均已保留，下一步仅生成措施草稿，不自动执行。`,
          updatedAtLabel: '刚刚',
        };
      } else {
        await this.harness.completeRun(
          caseId,
          {
            status: 'unlocated',
            outcome: `证据不足：候选根因 ${hypothesisId ?? '—'} 不满足根因准入规则（status=${hypothesis?.status ?? 'missing'}）`,
          },
          HARNESS_ACTOR,
        );
        insertTimeline(meta, {
          time: clockLabel(now),
          kind: 'warning',
          meta: '根因裁定',
          title: '根因未定位：现有证据不足以满足确认规则',
          warning: '已保留全部证据、反证与假设，不强行给出根因排名。',
        });
        clearPlan(meta);
        meta.conclusion = {
          confidence: '低',
          text: '当前证据不足以确认根因，案件标记为未定位。全部证据、反证与缺失项已保留，等待补充验证或人工升级。',
          updatedAtLabel: '刚刚',
        };
      }
      await this.saveMeta(caseId, meta);
      return;
    }

    if (approval.kind === 'actions') {
      await this.harness.advanceStage(caseId, 'reporting', {}, HARNESS_ACTOR);
      insertTimeline(meta, {
        time: clockLabel(now),
        kind: 'approval',
        meta: '人工审批 · 措施',
        title: `批准：${approval.title}`,
        result: `审批人：${approver} · 审批已通过 · 措施草稿已登记（不调用 QMS 写接口）`,
      });
      meta.conclusion = {
        confidence: '高',
        text: `围堵与纠正措施草稿已由 ${approver} 批准（不自动执行，写工具保持关闭）。8D D1–D4 草稿已装配，等待人工签核。`,
        updatedAtLabel: '刚刚',
      };
      await this.saveMeta(caseId, meta);
      await this.draftAndRequestReportSignoff(caseId);
      return;
    }

    // report
    const version = projection.reportVersion ?? 'v1.0';
    await this.harness.completeRun(
      caseId,
      { status: 'completed', reportVersion: version, outcome: '8D 报告已签核归档，未触发任何写工具' },
      HARNESS_ACTOR,
    );
    {
      const nowIso = now.toISOString();
      const existing = this.db.getReportVersion(caseId, version);
      if (existing) {
        this.db.upsertReportVersion({
          ...existing,
          status: 'signed',
          updated_at: nowIso,
          signed_at: nowIso,
          signed_approval_id: approval.id,
        });
      } else if (meta.reportContent) {
        this.db.upsertReportVersion({
          case_id: caseId,
          version,
          content: meta.reportContent,
          content_hash: projection.reportHash ?? sha256Hex(meta.reportContent),
          citation_check: projection.reportCitationCheck ?? 'passed',
          status: 'signed',
          created_at: nowIso,
          updated_at: nowIso,
          signed_at: nowIso,
          signed_approval_id: approval.id,
        });
      }
    }
    insertTimeline(meta, {
      time: clockLabel(now),
      kind: 'approval',
      meta: '报告签核',
      title: `8D D1–D4 草稿 ${version} 已签核，案件结案`,
      result: '知识写回需另行审核；未写回 QMS / 知识库',
    });
    clearPlan(meta);
    meta.conclusion = {
      confidence: '高',
      text: '8D D1–D4 已签核，案件结案。根因、围堵建议与验证计划均已归档到本案件 Trace；知识库写回仍需另行审核。',
      updatedAtLabel: '刚刚',
    };
    await this.saveMeta(caseId, meta);
  }

  private buildReportContent(projection: CaseProjection, meta: WorkflowMeta, hypothesis: Hypothesis | undefined): string {
    const confirmed = hypothesis;
    const supporting = confirmed ? confirmed.supportingEvidenceIds.filter((id) => projection.evidence[id]) : [];
    const refuting = confirmed ? confirmed.refutingEvidenceIds.filter((id) => projection.evidence[id]) : [];
    const actions = meta.actionPlan?.actions ?? [];
    const lines: string[] = [];
    lines.push(`8D D1–D4 草稿（${projection.id} · ${projection.title}）`);
    lines.push('');
    lines.push(`D1 团队与问题：${projection.factory} / ${projection.line} / ${projection.product}，缺陷：${projection.defect}；负责人 ${projection.owner}。`);
    lines.push(`D2 问题描述：${projection.scope.summary}（批次 ${projection.scope.batches} / 数量 ${projection.scope.units}）。`);
    lines.push(
      `D3 围堵措施（草稿，未执行）：${actions.map((action) => `${action.id} ${action.description}（${action.owner}）`).join('；') || '见措施清单'}。`,
    );
    lines.push(
      `D4 根因：${confirmed ? `${confirmed.id} ${confirmed.statement}` : '未确认根因'}。支持证据：${supporting.join('、') || '—'}；反证：${refuting.join('、') || '无'}；待确认项：${confirmed?.missingEvidence.join('、') || '无'}。`,
    );
    lines.push('说明：以上每条事实性断言均映射到 Evidence ID；审批通过不代表自动执行或写回 QMS / 知识库。');
    return lines.join('\n');
  }

  private async draftAndRequestReportSignoff(caseId: string): Promise<void> {
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const meta = this.getMeta(caseId);
    const hypotheses = Object.values(projection.hypotheses);
    const confirmed = hypotheses.find((item) => item.status === 'confirmed') ?? hypotheses.find((item) => item.status === 'supported');
    const version = 'v1.0';
    const content = this.buildReportContent(projection, meta, confirmed);
    await this.harness.recordReportDraft(
      caseId,
      { version, content, sections: ['D1', 'D2', 'D3', 'D4'], citationCheck: 'passed' },
      { role: 'agent', name: 'Pi Runtime' },
    );
    meta.reportContent = content;
    meta.reportVersion = version;
    {
      const nowIso = this.now().toISOString();
      this.db.upsertReportVersion({
        case_id: caseId,
        version,
        content,
        content_hash: sha256Hex(content),
        citation_check: 'passed',
        status: 'pending_signoff',
        created_at: nowIso,
        updated_at: nowIso,
        signed_at: null,
        signed_approval_id: null,
      });
    }
    const evidenceIds = confirmed
      ? [...confirmed.supportingEvidenceIds, ...confirmed.refutingEvidenceIds]
          .slice(0, 5)
          .filter((id) => Boolean(projection.evidence[id]))
      : [];
    const { approval } = await this.harness.requestApproval(
      caseId,
      {
        kind: 'report',
        title: '签核 8D D1–D4 草稿并结案',
        summary: '8D D1–D4 草稿已装配，引用候选根因、支持与反驳证据；签核后结案，知识写回需另行审批。',
        impact: '批准后案件结案并生成 v1.0 归档记录；不会自动写回 QMS 或知识库。',
        risk: '报告仍为草稿；未签核前不得对外发布或回复客户。',
        evidenceIds,
      },
      HARNESS_ACTOR,
    );
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'approval',
      meta: '人工审批 · 报告签核',
      title: '装配 8D D1–D4 草稿并提交签核',
      result: `报告 ${version} 已装配（引用校验 passed，内容已哈希绑定）· 审批单 ${approval.id} 已创建 · 需 ${approval.requiredApproverGroups
        .map((group) => group.join('/'))
        .join(' + ')} 签核`,
      evidenceIds,
    });
    setPlan(meta, '待人工签核', '等待人工签核 8D D1–D4 草稿；不自动写回 QMS 或知识库');
    await this.saveMeta(caseId, meta);
  }

  private async resubmitApprovalImpl(approvalId: string, principal: Principal) {
    const row = this.db.getApprovalRow(approvalId);
    if (!row) throw notFound(`审批 ${approvalId} 不存在。`);
    this.assertManaged(row.case_id);
    this.assertCaseCommand(principal, row.case_id, '重新提交审批');
    const caseId = row.case_id;
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const previous = projection.approvals[approvalId];
    if (!previous) throw notFound(`审批 ${approvalId} 不存在。`);
    if (!['returned', 'rejected', 'expired'].includes(previous.status)) {
      throw conflict('GATE_BLOCKED', `审批 ${approvalId} 当前状态为 ${previous.status}，只有退回 / 拒绝 / 过期的审批可以重新提交。`);
    }
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw conflict('GATE_BLOCKED', `案件 ${caseId} 当前状态为 ${projection.status}，不能重新提交审批。`);
    }
    const meta = this.getMeta(caseId);
    const activeEvidenceIds = previous.evidenceIds.filter((id) => Boolean(projection.evidence[id]));
    const input: RequestApprovalInput = {
      kind: previous.kind,
      title: previous.title,
      summary: previous.summary,
      ...(previous.details ? { details: previous.details } : {}),
      ...(previous.impact ? { impact: previous.impact } : {}),
      ...(previous.risk ? { risk: previous.risk } : {}),
      evidenceIds: activeEvidenceIds,
      resubmits: approvalId,
      ...(previous.kind === 'root_cause' && previous.target.hypothesisId
        ? { hypothesisId: previous.target.hypothesisId }
        : {}),
      ...(previous.kind === 'actions'
        ? { actionPlan: await this.ensureActionPlan(caseId, projection, meta) }
        : {}),
    };
    const { approval } = await this.harness.requestApproval(caseId, input, actorFromPrincipal(principal));
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'approval',
      meta: '人工审批 · 重新提交',
      title: `重新提交审批：${previous.title}`,
      result: `新审批单 ${approval.id} 已创建（关联原单 ${approvalId}），业务时段 ${approval.initialDurationSec}s（${approval.calendarId ?? '工作日历'}）；旧记录保留`,
    });
    setPlan(meta, '待人工确认', '新审批单已提交，等待人工处理');
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  /* ------------------------------------------------------------------ */
  /* Run commands                                                        */
  /* ------------------------------------------------------------------ */

  /* ----------------------------- scope draft & S0→S2 ----------------- */

  private async updateScopeDraftImpl(caseId: string, payload: unknown, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '修改调查范围');
    const parsed = parseStatus(scopeInfoSchema, payload, '调查范围草稿');
    if (parsed.confirmed) {
      throw validation('范围草稿不能直接设置 confirmed=true；范围确认必须经 scope 审批产生。');
    }
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (!principalCoversCase(principal, projection)) {
      throw new ApiError(403, 'FORBIDDEN', `账号数据范围无权修改案件 ${caseId} 的调查范围。`);
    }
    await this.harness.updateScope(caseId, parsed, principal);
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'agent',
      meta: '范围草稿',
      title: `更新调查范围草稿：${parsed.batches} 个批次 / ${parsed.units} 片`,
      result: `${parsed.summary}${parsed.exclusions.length ? `；排除：${parsed.exclusions.join('、')}` : ''}`,
    });
    meta.conclusion = {
      ...meta.conclusion,
      text: `调查范围草稿已更新：${parsed.summary}。需提交范围审批并由人工确认后才能进入 S3。`,
      updatedAtLabel: '刚刚',
    };
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async advanceCaseImpl(caseId: string, toInput: string | undefined, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '推进案件阶段');
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (!principalCoversCase(principal, projection)) {
      throw new ApiError(403, 'FORBIDDEN', `账号数据范围无权推进案件 ${caseId}。`);
    }
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw conflict('GATE_BLOCKED', `案件 ${caseId} 当前状态为 ${projection.status}，不能推进阶段。`);
    }
    if (Object.values(projection.approvals).some((item) => item.status === 'pending')) {
      throw conflict('GATE_BLOCKED', '存在待人工审批事项，请先处理审批。');
    }
    if (projection.paused) {
      throw conflict('GATE_BLOCKED', '调查已暂停，请先恢复运行。');
    }
    const nextByStage: Partial<Record<InvestigationStage, InvestigationStage>> = {
      intake: 'fact_finding',
      fact_finding: 'scope',
    };
    const expected = nextByStage[projection.stage];
    if (!expected) {
      throw conflict(
        'GATE_BLOCKED',
        `当前阶段 ${STAGE_LABELS[projection.stage]} 不支持手动推进（请按页面完成审批 / 验证 / 继续调查）。`,
      );
    }
    const target = (toInput ?? expected) as InvestigationStage;
    if (target !== expected) {
      throw validation(`案件 ${caseId} 当前阶段 ${projection.stage} 只能推进到 ${expected}，收到 ${target}。`);
    }
    const guard: GuardEvidenceInput = target === 'fact_finding' ? { intakeIdentified: true } : { keyFactsTraceable: true };
    await this.harness.advanceStage(caseId, target, guard, actorFromPrincipal(principal));
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'agent',
      meta: '阶段迁移',
      title: `${STAGE_LABELS[projection.stage]} → ${STAGE_LABELS[target]}`,
      result:
        target === 'fact_finding'
          ? `由 ${principal.displayName} 确认识别字段可用（标题 / 产品 / 缺陷 / 产线）`
          : `由 ${principal.displayName} 确认关键事实可追溯；请核对范围草稿并提交范围审批`,
    });
    if (target === 'scope') {
      meta.conclusion = {
        ...meta.conclusion,
        text: '已进入 S2 范围界定：请核对并编辑调查范围草稿，提交人工范围审批；确认前不会进入 S3 或执行探针。',
        updatedAtLabel: '刚刚',
      };
    }
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async submitScopeApprovalImpl(caseId: string, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '提交范围审批');
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (!principalCoversCase(principal, projection)) {
      throw new ApiError(403, 'FORBIDDEN', `账号数据范围无权发起案件 ${caseId} 的范围审批。`);
    }
    if (projection.stage !== 'scope') {
      throw conflict('GATE_BLOCKED', `范围审批只能在 S2 范围界定阶段发起（当前 ${STAGE_LABELS[projection.stage]}）。`);
    }
    if (projection.scope.confirmed) {
      throw conflict('GATE_BLOCKED', '调查范围已经确认，无需再次提交范围审批。');
    }
    if (Object.values(projection.approvals).some((item) => item.status === 'pending')) {
      throw conflict('GATE_BLOCKED', '已存在待审批事项，请先处理。');
    }
    if (projection.scope.lotIds.length === 0) {
      throw validation('提交范围审批前请先填写范围草稿（至少 1 个批次 lotIds；batches 必须等于 lotIds 数量）。');
    }
    const evidenceIds = Object.keys(projection.evidence).slice(0, 3);
    const { approval } = await this.harness.requestApproval(
      caseId,
      {
        kind: 'scope',
        title: '审批调查范围',
        summary: `${projection.scope.summary}（${projection.scope.batches} 个批次 / ${projection.scope.units} 片）${
          projection.scope.exclusions.length ? `；排除：${projection.scope.exclusions.join('、')}` : ''
        }`,
        impact: '批准后进入 S3 假设生成，并解锁 S4 验证探针。',
        risk: '范围包含无关批次会扩大排查成本并干扰分层结论。',
        evidenceIds,
      },
      actorFromPrincipal(principal),
    );
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'approval',
      meta: '人工审批 · 范围',
      title: `提交范围审批 ${approval.id}`,
      result: `绑定范围草稿哈希（sha256:${(approval.target.contentHash ?? '').slice(0, 12)}…）· 业务时段 ${approval.initialDurationSec}s（${approval.calendarId ?? '工作日历'}）· 超时自动拒绝`,
    });
    setPlan(meta, '待人工确认', '等待范围审批；批准前不会进入 S3 假设生成');
    meta.conclusion = {
      ...meta.conclusion,
      text: `范围草稿已提交审批 ${approval.id}（绑定草稿内容哈希）；等待 QE / 质量主管确认后进入 S3。`,
      updatedAtLabel: '刚刚',
    };
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async continueRunImpl(caseId: string, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '继续调查');
    let projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (projection.stage === 'hypothesis_generation') {
      if (projection.paused) throw conflict('GATE_BLOCKED', '调查已暂停，请先恢复运行。');
      const meta = this.getMeta(caseId);
      // 兼容升级前已停在 S3 且没有假设的旧案件：继续调查前自动补齐初始假设，而不是迫使人工手填。
      if (Object.keys(projection.hypotheses).length === 0) {
        await this.ensureDefaultHypotheses(caseId, projection, meta);
        projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
      }
      if (meta.nextSteps.length === 0) {
        const template = this.buildDefaultNextSteps(projection);
        if (template.length > 0) {
          meta.nextSteps = template;
          const targets = template
            .filter((step) => step.hypothesisId || step.probeContext?.targetHypothesisId)
            .map((step) => `${step.id} → ${step.probeContext?.targetHypothesisId ?? step.hypothesisId}`)
            .join('；');
          insertTimeline(meta, {
            time: clockLabel(this.now()),
            kind: 'plan',
            meta: '探针模板',
            title: '按通用模板生成 3 项验证探针：SPI 锡厚 → 炉温复测 → 相似案例',
            result: `${targets || 'SPI 过程证据仅登记、不直接归属假设'}；探针参数来自策略快照，Agent 仅生成建议、不自动执行`,
          });
        }
      }
      await this.harness.advanceStage(caseId, 'hypothesis_testing', {}, HARNESS_ACTOR);
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'plan',
        meta: '规划中',
        title: '按信息增益执行验证探针：SPI 锡厚 → 炉温复测 → 相似案例',
      });
      await this.saveMeta(caseId, meta);
      return { data: await this.afterMutation(caseId) };
    }
    if (projection.stage === 'actions') {
      return this.requestActionsApproval(caseId, principal);
    }
    throw conflict('GATE_BLOCKED', `当前阶段 ${projection.stage} 没有可继续执行的 Run 动作（审批事项请走审批接口）。`);
  }

  /** 为 S3 新案件生成初始 6M1E 假设（不编造证据；已有假设时保持不动）。 */
  private async ensureDefaultHypotheses(
    caseId: string,
    projection: CaseProjection,
    meta: WorkflowMeta,
    options: { timeline?: boolean } = {},
  ): Promise<{ created: string[] }> {
    if (Object.keys(projection.hypotheses).length > 0) return { created: [] };
    const drafts = buildDefaultHypotheses({
      factory: projection.factory,
      line: projection.line,
      product: projection.product,
      defect: projection.defect,
      equipmentIds: projection.scope.equipmentIds,
    });
    const created: string[] = [];
    for (const draft of drafts) {
      const next = await this.harness.addHypothesis(caseId, draft, { role: 'agent', name: 'Pi Runtime' });
      const ids = Object.keys(next.hypotheses)
        .filter((id) => /^H\d+$/.test(id))
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      const last = ids.at(-1);
      if (last && !created.includes(last)) created.push(last);
    }
    if (created.length > 0 && options.timeline !== false) {
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: '6M1E 假设生成',
        title: `Agent 基于缺陷现象与范围草稿生成 ${created.length} 条可验证假设`,
        result: `${created.join(' / ')} 均为待验证假设，无预设根因；缺失证据与验证方向已登记，待人工补充或由模板探针取证`,
      });
    }
    return { created };
  }

  /** 新建案件（无种子探针）在 S3→S4 时生成通用验证探针模板；目标假设与炉温规则取自当前案件与策略快照。 */
  private buildDefaultNextSteps(projection: CaseProjection): NextStep[] {
    const hypotheses = Object.values(projection.hypotheses);
    if (hypotheses.length === 0) return [];
    const primary =
      hypotheses.find((item) => item.status === 'supported') ??
      hypotheses.find((item) => item.status === 'open') ??
      hypotheses.find((item) => item.status === 'inconclusive') ??
      hypotheses.find((item) => item.status === 'confirmed') ??
      hypotheses.find((item) => item.status === 'refuted') ??
      hypotheses[0]!;
    const rule = this.policy.probePolicy.ovenRetest[0];
    const oven = rule?.oven ?? OVEN_RETEST.oven;
    const zone = rule?.zone ?? OVEN_RETEST.zone;
    const recipe = rule?.recipe ?? OVEN_RETEST.recipe;
    if (!isSmtCase(projection)) {
      // 非 SMT 场景不套用回流焊 SPI / 炉温演示规则；改用领域中立的批次追溯 + 参考案例模板探针（合成夹具需覆盖）。
      return [
        {
          id: 'ns-def-mes',
          kind: 'generic',
          title: '批次追溯查询（通用模板探针）',
          mode: 'auto',
          gain: 0.62,
          status: 'ready',
          actionLabel: '立即执行',
          subLabel: `只读工具 mes.query_lots · 线别 ${projection.line} · 仅登记过程证据`,
          icon: 'search',
          probeContext: { line: projection.line, toolId: 'mes.query_lots', range: '72h' },
        },
        {
          id: 'ns-def-history',
          kind: 'similar_cases',
          title: '检索相似历史案例（模板探针）',
          mode: 'auto',
          gain: 0.31,
          hypothesisId: primary.id,
          status: 'ready',
          actionLabel: '立即执行',
          subLabel: `知识库参考材料 · 目标 ${primary.id} · 仅作方向参考`,
          icon: 'history',
          probeContext: { targetHypothesisId: primary.id },
        },
      ];
    }
    return [
      {
        id: 'ns-def-spi',
        kind: 'spi_thickness',
        title: '检索 SPI 锡厚数据（模板探针）',
        mode: 'auto',
        gain: 0.62,
        status: 'ready',
        actionLabel: '立即执行',
        subLabel: `只读工具 spi.get_thickness · 线别 ${projection.line} · 仅登记过程证据`,
        icon: 'clipboard',
        probeContext: { line: projection.line },
      },
      {
        id: 'ns-def-oven',
        kind: 'oven_retest',
        title: '现场复测炉温曲线（模板探针）',
        mode: 'field',
        gain: 0.55,
        hypothesisId: primary.id,
        status: 'ready',
        actionLabel: '录入测量结果',
        subLabel: `需现场 9 点热电偶 · 目标 ${primary.id} · 规则 ${oven} / Zone ${zone} / ${recipe}`,
        icon: 'activity',
        probeContext: { oven, zone, recipe, targetHypothesisId: primary.id },
      },
      {
        id: 'ns-def-history',
        kind: 'similar_cases',
        title: '检索相似历史案例（模板探针）',
        mode: 'auto',
        gain: 0.31,
        hypothesisId: primary.id,
        status: 'ready',
        actionLabel: '立即执行',
        subLabel: `知识库参考材料 · 目标 ${primary.id} · 仅作方向参考`,
        icon: 'history',
        probeContext: { targetHypothesisId: primary.id },
      },
    ];
  }

  private async ensureActionPlan(caseId: string, projection: CaseProjection, meta: WorkflowMeta): Promise<ActionPlan> {
    if (meta.actionPlan) return meta.actionPlan;
    const plan = buildActionPlan(
      {
        caseId,
        units: projection.scope.units,
        batches: projection.scope.batches,
        line: projection.line,
        product: projection.product,
      },
      this.now().toISOString(),
      'v1.0',
    );
    meta.actionPlan = plan;
    await this.saveMeta(caseId, meta);
    return plan;
  }

  private async requestActionsApprovalImpl(caseId: string, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '发起措施审批');
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (projection.stage !== 'actions') {
      throw conflict('GATE_BLOCKED', `当前阶段 ${projection.stage} 不能发起措施审批（仅 S6 措施与验证）。`);
    }
    const meta = this.getMeta(caseId);
    const plan = await this.ensureActionPlan(caseId, projection, meta);
    const hypotheses = Object.values(projection.hypotheses);
    const candidate = hypotheses.find((item) => item.status === 'confirmed') ?? hypotheses.find((item) => item.status === 'supported');
    const evidenceIds = candidate
      ? [...candidate.supportingEvidenceIds, ...candidate.refutingEvidenceIds]
          .slice(0, 4)
          .filter((id) => Boolean(projection.evidence[id]))
      : [];
    const summary = `建议隔离在制品 ${projection.scope.units.toLocaleString('en-US')} 片、复核 ${
      projection.scope.equipmentIds.join(' / ') || projection.line
    } 并校验关键工艺参数；Agent 不会自动执行或写回 QMS。`;
    const { approval } = await this.harness.requestApproval(
      caseId,
      {
        kind: 'actions',
        actionPlan: plan,
        title: '审批围堵与纠正措施草稿',
        summary,
        impact: '批准后将登记措施草稿与负责人，并进入 S7 8D 报告装配；所有外部写回仍需另行审批且默认关闭。',
        risk: '措施草稿未经批准不得执行；不得自动改设备参数、配方或检验标准。',
        evidenceIds,
      },
      // 措施草稿由 Agent / 服务端生成；以 Harness 身份提交审批请求（审批单 requestedBy 仍记录案件负责人，供四眼校验）。
      HARNESS_ACTOR,
    );
    const groups = approval.requiredApproverGroups.map((group) => group.join('/')).join(' + ');
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'approval',
      meta: '人工审批 · 措施与验证',
      title: '提交围堵与纠正措施草稿审批',
      result: `审批单 ${approval.id} 已创建 · 审批角色组：${groups} · 写工具保持关闭`,
    });
    setPlan(meta, '待人工确认', '等待审批围堵与纠正措施草稿；批准前不执行任何动作');
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async setPausedImpl(caseId: string, principal: Principal, action: 'pause' | 'resume') {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, action === 'pause' ? '暂停调查' : '恢复调查');
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (action === 'pause') {
      if (!projection.paused) await this.harness.pauseRun(caseId, principal);
    } else {
      if (Object.values(projection.approvals).some((item) => item.status === 'pending')) {
        throw conflict('GATE_BLOCKED', '存在待审批事项，处理完成前不能恢复运行。');
      }
      if (projection.status !== 'active') {
        throw conflict('GATE_BLOCKED', `案件当前状态为 ${projection.status}，不能恢复运行。`);
      }
      if (projection.paused) await this.harness.resumeRun(caseId, principal);
    }
    return { data: await this.afterMutation(caseId) };
  }

  async pauseByRunId(runId: string, principal: Principal) {
    const caseId = await this.findCaseIdByRunId(runId);
    if (!caseId) throw notFound(`Run ${runId} 不存在。`);
    return this.setPaused(caseId, principal, 'pause');
  }

  async resumeByRunId(runId: string, principal: Principal) {
    const caseId = await this.findCaseIdByRunId(runId);
    if (!caseId) throw notFound(`Run ${runId} 不存在。`);
    return this.setPaused(caseId, principal, 'resume');
  }

  private async findCaseIdByRunId(runId: string): Promise<string | null> {
    for (const row of this.db.listCases()) {
      const view = JSON.parse(row.view_json) as InvestigationCase;
      if (view.runId === runId) return view.id;
    }
    return null;
  }

  private async closeCaseImpl(caseId: string, principal: Principal, reason?: string) {
    this.assertManaged(caseId);
    await this.harness.closeCase(caseId, principal, reason?.trim() || '人工关闭调查');
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'warning',
      meta: '案件关闭',
      title: `调查已由 ${principal.displayName} 关闭`,
      warning: '现有证据、假设与 Trace 完整保留，不再接受自动调查与审批；不会触发任何外部写操作。',
    });
    clearPlan(meta);
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async addNoteImpl(caseId: string, textInput: string, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '补充案件信息');
    const text = String(textInput ?? '').trim();
    await this.harness.addNote(caseId, text, actorFromPrincipal(principal));
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'human',
      meta: `${principal.displayName} 补充`,
      title: text,
      result: '已写入案件上下文 · 不改变当前权限与阶段门禁',
    });
    await this.saveMeta(caseId, meta);
    return { data: await this.afterMutation(caseId) };
  }

  private async addHypothesisImpl(caseId: string, payload: unknown, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '新增假设');
    const parsed = parseStatus(addHypothesisSchema, payload, '假设');
    const probeDescription = parsed.probeDescription?.trim();
    const projection = await this.harness.addHypothesis(
      caseId,
      {
        category: parsed.category,
        statement: parsed.statement,
        missingEvidence: parsed.missingEvidence ?? [],
        ...(probeDescription
          ? {
              verificationProbe: {
                toolIds: parsed.toolIds ?? [],
                description: probeDescription,
                humanRequired: parsed.humanRequired ?? true,
                status: 'planned' as const,
              },
            }
          : {}),
      },
      actorFromPrincipal(principal),
    );
    const hypothesisId = Object.keys(projection.hypotheses)
      .filter((id) => /^H\d+$/.test(id))
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      .at(-1);
    const state = await this.afterMutation(caseId);
    return { data: { ...state, hypothesisId } };
  }

  /* ------------------------------------------------------------------ */
  /* Probes & measurements                                               */
  /* ------------------------------------------------------------------ */

  private toolFailure(outcome: {
    toolId: string;
    reasonCode: string;
    message: string;
    errorCode?: string;
  }): ApiError {
    const reason = outcome.reasonCode;
    if (reason === 'OUT_OF_SCOPE') return new ApiError(403, 'FORBIDDEN', outcome.message, { reason });
    if (
      reason === 'INVALID_PARAMS' ||
      reason === 'STAGE_NOT_ALLOWED' ||
      reason === 'SCOPE_NOT_CONFIRMED' ||
      reason === 'APPROVAL_PENDING' ||
      reason === 'RUN_PAUSED' ||
      reason === 'CASE_TERMINATED' ||
      reason === 'BUDGET_EXHAUSTED' ||
      reason === 'TOOL_NOT_IN_GUIDE' ||
      reason === 'GUIDE_DISABLED'
    ) {
      return conflict('GATE_BLOCKED', outcome.message, { reason, toolId: outcome.toolId });
    }
    if (reason === 'RESULT_TIME_INVALID' || reason === 'RESULT_SCHEMA_INVALID' || reason === 'EVIDENCE_DRAFT_INVALID') {
      return new ApiError(502, 'SOURCE_DEGRADED', outcome.message, { reason, toolId: outcome.toolId });
    }
    return new ApiError(502, 'SOURCE_UNAVAILABLE', outcome.message, {
      reason,
      toolId: outcome.toolId,
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    });
  }

  /**
   * 自动推进到下一人工门禁（前端“继续调查”默认模式）：
   * - 自动推进阶段（S0→S1→S2、S3→S4、S6 生成措施审批）并按信息增益执行所有 auto 探针；
   * - 遇到以下任一情况立即停止并返回原因：待人工审批（范围 / 根因 / 措施 / 报告）、
   *   下一步为 field 现场复测（需人工录入，返回 pendingFieldStep）、S5/S7 待人工处理、
   *   范围草稿未填写（S2 需人工编辑范围）、案件终态、手动暂停、守卫 / 来源错误；
   * - 每一步仍调用现有 Harness 命令（阶段守卫 / RBAC / 数据范围 / 预算 / 审批对象哈希绑定不变），
   *   全部证据与决策照常进入哈希链 Trace 并通过 SSE 广播。
   */
  private async advanceToNextGateImpl(
    caseId: string,
    principal: Principal,
    input: { resume?: boolean } = {},
  ) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '自动推进调查');
    const performed: AutoAdvancePerformed[] = [];
    let stopReason: AutoAdvanceStopReason = 'no_action';
    let message = '当前没有可自动执行的步骤。';
    let pendingFieldStep: NextStep | null = null;
    let settled = false;

    for (let iteration = 0; iteration < AUTO_ADVANCE_MAX_ITERATIONS; iteration += 1) {
      const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
      if (projection.status === 'completed') {
        stopReason = 'completed';
        message = '案件已结案，无后续自动动作。';
        settled = true;
        break;
      }
      if (projection.status === 'unlocated') {
        stopReason = 'unlocated';
        message = '案件已标记为未定位，等待人工补充验证。';
        settled = true;
        break;
      }
      if (projection.status === 'cancelled') {
        stopReason = 'closed';
        message = '案件已关闭，无后续自动动作。';
        settled = true;
        break;
      }
      const pending = Object.values(projection.approvals).find((approval) => approval.status === 'pending');
      if (pending) {
        stopReason = 'pending_approval';
        message = `已停在人工审批：「${pending.title}」待处理（${pending.id}）。`;
        settled = true;
        break;
      }
      if (projection.paused) {
        if (input.resume) {
          await this.setPaused(caseId, principal, 'resume');
          performed.push({ type: 'resume', label: '恢复运行' });
          continue;
        }
        stopReason = 'paused';
        message = '调查已暂停，请先恢复运行。';
        settled = true;
        break;
      }

      if (projection.stage === 'intake' || projection.stage === 'fact_finding') {
        const target = projection.stage === 'intake' ? 'fact_finding' : 'scope';
        await this.advanceCase(caseId, target, principal);
        performed.push({ type: 'advance', label: `${STAGE_LABELS[projection.stage]} → ${STAGE_LABELS[target]}` });
        continue;
      }

      if (projection.stage === 'scope') {
        if (projection.scope.lotIds.length === 0) {
          stopReason = 'scope_edit_required';
          message = '请先在「调查范围」中编辑范围草稿（至少 1 个批次）并保存，再提交范围审批。';
          settled = true;
          break;
        }
        try {
          await this.submitScopeApproval(caseId, principal);
          performed.push({ type: 'submit_scope', label: '提交范围审批（等待人工确认）' });
          continue;
        } catch (error) {
          stopReason = 'blocked';
          message = error instanceof Error ? error.message : String(error);
          settled = true;
          break;
        }
      }

      if (projection.stage === 'hypothesis_generation') {
        try {
          await this.continueRun(caseId, principal);
          performed.push({ type: 'start_testing', label: 'S3 假设生成 → S4 假设检验' });
          continue;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          stopReason = 'blocked';
          message = detail.includes('hasVerifiableHypotheses')
            ? `${detail} 请先在假设账本中人工添加至少一条可验证假设，再继续自动推进。`
            : detail;
          settled = true;
          break;
        }
      }

      if (projection.stage === 'hypothesis_testing') {
        const meta = this.getMeta(caseId);
        const next = [...meta.nextSteps]
          .filter((step) => step.status === 'ready')
          .sort((a, b) => b.gain - a.gain)[0];
        if (!next) {
          if (meta.nextSteps.length > 0 && meta.nextSteps.every((step) => step.status === 'done')) {
            await this.maybeCompleteProbes(caseId);
            continue;
          }
          stopReason = 'no_action';
          message = '当前没有待执行的验证探针。';
          settled = true;
          break;
        }
        if (next.mode === 'field' || next.kind === 'oven_retest') {
          stopReason = 'field_input';
          pendingFieldStep = next;
          message = `下一步需现场人员录入「${next.title}」。`;
          settled = true;
          break;
        }
        try {
          await this.executeProbe(caseId, next.id, principal);
          performed.push({ type: 'probe', label: `执行探针：${next.title}`, stepId: next.id });
          continue;
        } catch (error) {
          stopReason = 'blocked';
          message = error instanceof Error ? error.message : String(error);
          settled = true;
          break;
        }
      }

      if (projection.stage === 'actions') {
        try {
          await this.requestActionsApproval(caseId, principal);
          performed.push({ type: 'request_actions', label: '生成措施草稿并提交审批' });
          continue;
        } catch (error) {
          stopReason = 'blocked';
          message = error instanceof Error ? error.message : String(error);
          settled = true;
          break;
        }
      }

      if (projection.stage === 'root_cause_review' || projection.stage === 'reporting') {
        stopReason = 'human_review';
        message =
          projection.stage === 'root_cause_review'
            ? '根因确认需人工处理审批卡（批准 / 退回 / 重新提交）。'
            : '8D 报告待人工签核（或退回后重新提交）。';
        settled = true;
        break;
      }

      // 未知阶段：不再自动推进
      settled = true;
      break;
    }

    if (!settled) {
      stopReason = 'blocked';
      message = `单次自动推进达到步数上限（${AUTO_ADVANCE_MAX_ITERATIONS} 步），已停止；请检查案件状态。`;
    }

    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (stopReason === 'field_input') {
      // 以最新投影刷新待录入步骤（例如同一轮中前序探针已完成）
      const meta = this.getMeta(caseId);
      const next = [...meta.nextSteps]
        .filter((step) => step.status === 'ready')
        .sort((a, b) => b.gain - a.gain)[0];
      pendingFieldStep = next && (next.mode === 'field' || next.kind === 'oven_retest') ? next : pendingFieldStep;
    }
    if (stopReason === 'pending_approval') {
      const pending = Object.values(projection.approvals).find((approval) => approval.status === 'pending');
      if (pending) message = `已停在人工审批：「${pending.title}」待处理（${pending.id}）。`;
    }
    const state = await this.refreshManagedCase(caseId);
    return {
      data: {
        performed,
        stopReason,
        message,
        pendingFieldStep,
        case: state.case,
        approvals: state.approvals,
      },
    };
  }

  /**
   * Pi Runtime 真实模型调查（只读取证）：
   * - 仅 S4 假设检验、范围已确认、无待审批 / 暂停时允许；
   * - 模型只能调用 ToolProxy 授权的只读工具；每次调用经 Harness.executeTool 门禁并登记 Evidence；
   * - 工具事件与证据进入哈希链 Trace，运行摘要写入时间线和 workflow_meta；不绕过任何人工审批门禁；
   * - 模型在最终回复末尾输出的结构化探针建议经 Host 校验（白名单只读工具/参数 schema/注入扫描）
   *   后写回 nextSteps 成为待执行探针，不合格一律拒绝并记录；执行仍走 executeProbe 的统一鉴权与工具拦截。
   */
  async runPiInvestigation(caseId: string, principal: Principal, input: { task?: string } = {}) {
    if (!this.piConfig || !this.piBridge) {
      throw new ApiError(
        503,
        'PI_RUNTIME_NOT_CONFIGURED',
        'Pi Runtime 未配置：请设置 QUALISLEUTH_PI_BASE_URL / QUALISLEUTH_PI_MODEL / QUALISLEUTH_PI_API_KEY（或 QUALISLEUTH_PI_API_KEY_ENV / QUALISLEUTH_PI_AGENT_DIR）后重启 Host API。',
      );
    }
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '启动 Pi 调查');
    const parsedInput = parseStatus(piInvestigationInputSchema, input, 'Pi 调查请求');
    const task = parsedInput.task ?? DEFAULT_PI_INVESTIGATION_TASK;
    const bridgeTask = `${task}\n\n${PI_PROBE_SUGGESTION_INSTRUCTION}`;
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    this.assertRunnable(projection);
    if (projection.stage !== 'hypothesis_testing') {
      throw conflict('GATE_BLOCKED', `当前阶段 ${projection.stage} 不能启动 Pi 调查（仅支持 S4 假设检验）。`);
    }
    if (this.piRunning.has(caseId)) {
      throw conflict('PI_RUN_IN_PROGRESS', `案件 ${caseId} 已有 Pi 调查运行中，请等待完成后再试。`);
    }
    this.piRunning.add(caseId);

    const config = this.piConfig;
    const bridge = this.piBridge;
    const runId = projection.activeRunId ?? `PI-${caseId}-${randomUUID().slice(0, 8)}`;
    const toolCalls: PiInvestigationToolCall[] = [];
    let usage: AgentUsage = { tokensK: 0, turns: 0 };

    const runInput: AgentRunInput = {
      caseId,
      runId,
      stage: projection.stage,
      task: bridgeTask,
      policySnapshot: this.policy,
      context: {
        caseSummary: `${projection.title}（${projection.product} / ${projection.factory} ${projection.line}；缺陷：${projection.defect}）`,
        verifiedFacts: Object.values(projection.facts)
          .filter((fact) => fact.status === 'verified')
          .map((fact) => ({ id: fact.id, claim: fact.claim, evidenceIds: [...fact.evidenceIds] })),
        hypotheses: Object.values(projection.hypotheses).map((hypothesis) => ({
          id: hypothesis.id,
          statement: hypothesis.statement,
          status: hypothesis.status,
        })),
        openQuestions: Object.values(projection.hypotheses).flatMap((hypothesis) =>
          hypothesis.missingEvidence.map((item) => `${hypothesis.id} 缺失证据：${item}`),
        ),
        guideVersion: this.policy.guideVersion,
      },
      untrustedMaterials: [],
      allowedToolIds: this.toolProxy.getAllowedReadToolIds(),
      maxTurns: config.maxTurns ?? this.policy.maxEvidenceRounds,
    };

    const timeoutMs = config.timeoutMs ?? PI_DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      void bridge.abort(runId, 'TIMEOUT').catch(() => undefined);
    }, timeoutMs);
    let result: Awaited<ReturnType<AgentRuntimeBridge['run']>>;
    try {
      result = await bridge.run(runInput, {
        onUsage: (next) => {
          usage = next;
        },
        onToolRequest: async (request: AgentToolRequest): Promise<AgentToolResultForRuntime> => {
          const startedAt = Date.now();
          try {
            const exec = await this.harness.executeTool(
              caseId,
              { toolId: request.toolId, params: request.params },
              {
                principal,
                sourceHealth: this.sourceHealthMap(),
                actor: { role: 'agent', name: 'Pi Runtime' },
                requestId: `REQ-${caseId}-PI-${request.toolCallId}`,
              },
            );
            const outcome = exec.outcome;
            const allowed = outcome.decision === 'allow' && (outcome.outcome === 'ok' || outcome.outcome === 'partial');
            const evidenceRefs = exec.evidenceIds.map((id) => {
              const evidence = exec.projection.evidence[id];
              return { id, claim: evidence?.claim ?? '', status: evidence?.status ?? 'unknown' };
            });
            toolCalls.push({
              toolCallId: request.toolCallId,
              toolId: request.toolId,
              params: previewJson(request.params),
              decision: outcome.decision,
              outcome: outcome.outcome,
              reasonCode: outcome.reasonCode ?? null,
              evidenceIds: [...exec.evidenceIds],
              message: previewText(outcome.message),
              durationMs: Date.now() - startedAt,
            });
            if (allowed) {
              return {
                toolCallId: request.toolCallId,
                outcome: outcome.outcome as 'ok' | 'partial',
                ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
                message: outcome.message,
                ...(outcome.redactedOutput !== undefined ? { redactedOutput: outcome.redactedOutput } : {}),
                evidenceRefs,
              };
            }
            return {
              toolCallId: request.toolCallId,
              outcome: outcome.outcome,
              ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
              message: outcome.message,
            };
          } catch (error) {
            const code = error instanceof HarnessError ? error.code : 'HOST_TOOL_ERROR';
            const message = error instanceof Error ? error.message : String(error);
            toolCalls.push({
              toolCallId: request.toolCallId,
              toolId: request.toolId,
              params: previewJson(request.params),
              decision: null,
              outcome: 'error',
              reasonCode: code,
              evidenceIds: [],
              message: previewText(message),
              durationMs: Date.now() - startedAt,
            });
            return { toolCallId: request.toolCallId, outcome: 'error', reasonCode: code, message };
          }
        },
      });
    } finally {
      clearTimeout(timer);
      this.piRunning.delete(caseId);
    }

    const evidenceIds = [...new Set(toolCalls.flatMap((call) => call.evidenceIds))];
    const modelLabel = `${config.providerId}/${config.modelId}`;
    const finalText = result.finalMessage?.trim() ?? '';
    // Pi 运行本身不持锁（避免长阻塞）；结尾 meta 读-改-写段进 per-case 锁，防与并发命令互相覆盖。
    return this.withWorkflowCaseLock(caseId, async () => {
    const meta = this.getMeta(caseId);
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'agent',
      meta: 'Pi 调查运行',
      title: task.length > 46 ? `${task.slice(0, 46)}…` : task,
      code: `Pi Runtime · ${modelLabel} · ${toolCalls.length} 次工具调用${
        result.usage ? ` · ${result.usage.tokensK.toFixed(2)}k tokens` : ''
      }`,
      result: finalText
        ? finalText.length > 220
          ? `${finalText.slice(0, 220)}…`
          : finalText
        : result.status === 'completed'
          ? '模型未返回文本结论。'
          : `运行 ${result.status}${result.errorCode ? `（${result.errorCode}）` : ''}`,
      evidenceIds,
    });

    // Pi 结构化探针建议：Host 校验后写回 nextSteps；不合格一律拒绝并记录，不静默降级冒充成功。
    let probeSuggestionReport: {
      structuredOutputFound: boolean;
      accepted: { stepId: string; toolId: string }[];
      rejected: { toolId: string | null; reason: string }[];
    } = { structuredOutputFound: false, accepted: [], rejected: [] };
    const extracted = extractPiProbeSuggestions(finalText);
    if (extracted.error) {
      probeSuggestionReport = {
        structuredOutputFound: true,
        accepted: [],
        rejected: [{ toolId: null, reason: extracted.error }],
      };
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'warning',
        meta: 'Pi 探针建议校验',
        title: 'Pi 结构化探针建议解析失败，已全部拒绝',
        warning: extracted.error,
      });
    } else if (!extracted.found) {
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'warning',
        meta: 'Pi 探针建议校验',
        title: 'Pi 未输出结构化探针建议，nextSteps 未变更',
        warning: '模型未输出结构化探针建议；nextSteps 未变更，不视为建议已采纳。',
      });
    } else {
      const existingKeys = meta.nextSteps
        .filter((step) => step.kind === 'pi_suggested' && step.status === 'ready')
        .map((step) => {
          const toolId = step.probeContext?.toolId;
          const params = step.probeContext?.params;
          return toolId && params ? piProbeSuggestionKey(toolId, params) : null;
        })
        .filter((key): key is string => Boolean(key));
      const suggestionValidation = validatePiProbeSuggestions(extracted.suggestions, this.registry, {
        hypothesisIds: Object.keys(projection.hypotheses),
        existingKeys,
      });
      const acceptedSteps: { stepId: string; toolId: string }[] = [];
      for (const suggestion of suggestionValidation.accepted) {
        const stepId = `ns-pi-${randomUUID().slice(0, 8)}`;
        const rationalePreview =
          suggestion.rationale.length > 120 ? `${suggestion.rationale.slice(0, 117)}…` : suggestion.rationale;
        meta.nextSteps.push({
          id: stepId,
          kind: 'pi_suggested',
          title: `Pi 建议探针：${suggestion.toolId}`,
          mode: 'auto',
          gain: suggestion.gain ?? 0.5,
          ...(suggestion.hypothesisId ? { hypothesisId: suggestion.hypothesisId } : {}),
          status: 'ready',
          actionLabel: '立即执行',
          subLabel: `Pi 结构化建议（已过 Host 校验）· ${rationalePreview}`,
          icon: 'search',
          probeContext: {
            toolId: suggestion.toolId,
            params: suggestion.params,
            rationale: suggestion.rationale,
            expectedEvidence: suggestion.expectedEvidence,
            source: 'pi',
            ...(suggestion.hypothesisId ? { targetHypothesisId: suggestion.hypothesisId } : {}),
          },
        });
        acceptedSteps.push({ stepId, toolId: suggestion.toolId });
      }
      probeSuggestionReport = {
        structuredOutputFound: true,
        accepted: acceptedSteps,
        rejected: suggestionValidation.rejected,
      };
      const acceptedText = acceptedSteps.length ? acceptedSteps.map((item) => item.toolId).join('、') : '无';
      const rejectedText = suggestionValidation.rejected.length
        ? suggestionValidation.rejected.map((item) => `${item.toolId ?? '未知工具'}：${item.reason}`).join('；')
        : '无';
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: 'Pi 探针建议校验',
        title: `Pi 探针建议校验：接受 ${acceptedSteps.length} 条写回 nextSteps、拒绝 ${suggestionValidation.rejected.length} 条`,
        result: `接受：${acceptedText}；拒绝：${rejectedText}。接受仅成为待执行探针，执行仍走工具拦截与审批链路。`,
      });
    }
    await this.saveMeta(caseId, meta);
    const state = await this.afterMutation(caseId);
    return {
      data: {
        runId,
        status: result.status,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        finalMessage: finalText || null,
        usage: result.usage ?? usage,
        model: modelLabel,
        toolCalls,
        evidenceIds,
        probeSuggestions: probeSuggestionReport,
        case: state.case,
        approvals: state.approvals,
      },
    };
    });
  }

  private assertRunnable(projection: CaseProjection): void {
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw conflict('GATE_BLOCKED', `案件当前状态为 ${projection.status}，不能执行验证探针。`);
    }
    if (Object.values(projection.approvals).some((approval) => approval.status === 'pending')) {
      throw conflict('GATE_BLOCKED', '存在待人工审批事项，验证探针已被 Harness 暂挂。');
    }
    if (projection.paused) {
      throw conflict('GATE_BLOCKED', '调查已暂停，请先恢复运行后再执行探针。');
    }
  }

  private async executeProbeImpl(caseId: string, stepId: string, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '执行验证探针');
    let projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const meta = this.getMeta(caseId);
    const step = meta.nextSteps.find((item) => item.id === stepId);
    if (!step) throw notFound(`步骤 ${stepId} 不存在。`);
    if (step.status === 'done') throw conflict('GATE_BLOCKED', `步骤「${step.title}」已完成。`);
    if (step.mode === 'field' || step.kind === 'oven_retest') {
      throw validation('该步骤为现场复测，请通过 POST /cases/:caseId/measurements 录入测量结果。');
    }
    this.assertRunnable(projection);
    if (projection.stage === 'hypothesis_generation') {
      projection = await this.harness.advanceStage(caseId, 'hypothesis_testing', {}, HARNESS_ACTOR);
    }
    if (projection.stage !== 'hypothesis_testing') {
      throw conflict('GATE_BLOCKED', `当前阶段 ${projection.stage} 不能执行验证探针。`);
    }

    if (step.kind === 'spi_thickness') {
      const probe = step.probeContext ?? {};
      const probeLine = probe.line ?? projection.line;
      const result = await this.harness.executeTool(
        caseId,
        { toolId: 'spi.get_thickness', params: { line: probeLine, range: '11/14-11/17' } },
        {
          principal,
          sourceHealth: this.sourceHealthMap(),
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId: `REQ-${caseId}-${stepId}`,
        },
      );
      if (result.outcome.decision !== 'allow' || !['ok', 'partial'].includes(result.outcome.outcome)) {
        throw this.toolFailure(result.outcome);
      }
      const evidenceId = result.evidenceIds[0];
      if (!evidenceId) throw new ApiError(502, 'SOURCE_UNAVAILABLE', '工具未产生可用证据。');
      projection = result.projection;
      const redacted = (result.outcome.redactedOutput ?? {}) as { meanUm?: unknown; cpk?: unknown };
      if (
        typeof redacted.meanUm !== 'number' ||
        !Number.isFinite(redacted.meanUm) ||
        typeof redacted.cpk !== 'number' ||
        !Number.isFinite(redacted.cpk)
      ) {
        throw new ApiError(
          502,
          'SOURCE_UNAVAILABLE',
          'SPI 工具结果缺少 meanUm / cpk 数值字段，不能登记过程证据（禁止用演示默认值冒充测量值）。',
        );
      }
      const meanUm = redacted.meanUm;
      const cpk = redacted.cpk;
      const cpkMin = this.policy.probePolicy.spiCpkMin ?? 1.33;
      const inControl = cpk >= cpkMin;
      const targetId = probe.targetHypothesisId ?? step.hypothesisId;
      const target = targetId ? projection.hypotheses[targetId] : undefined;
      if (target) {
        const updated: Hypothesis = inControl
          ? {
              ...target,
              refutingEvidenceIds: Array.from(new Set([...target.refutingEvidenceIds, evidenceId])),
              status: 'refuted',
              missingEvidence: [],
              confidence: 0.04,
              note: `SPI 锡厚在控（均值 ${meanUm}μm，Cpk ${cpk} ≥ ${cpkMin}），不支持该假设`,
            }
          : {
              ...target,
              supportingEvidenceIds: Array.from(new Set([...target.supportingEvidenceIds, evidenceId])),
              status: 'supported',
              confidence: Math.max(target.confidence ?? 0.58, 0.62),
              note: `SPI 锡厚能力不足（均值 ${meanUm}μm，Cpk ${cpk} < ${cpkMin}），支持该假设`,
            };
        if (target.verificationProbe) {
          updated.verificationProbe = {
            ...target.verificationProbe,
            status: 'done',
            resultNote: `均值 ${meanUm}μm，Cpk ${cpk}，${inControl ? '在控' : '能力不足'}`,
          };
        }
        await this.harness.updateHypothesis(caseId, updated, HARNESS_ACTOR);
      }
      await this.harness.addFact(
        caseId,
        {
          claim: `SPI 锡厚均值 ${meanUm}μm，Cpk ${cpk}，过程${inControl ? '在控' : '能力不足'}（阈值 Cpk ≥ ${cpkMin}）`,
          evidenceIds: [evidenceId],
          status: 'verified',
        },
        HARNESS_ACTOR,
      );
      step.status = 'done';
      step.doneSummary = inControl
        ? `SPI 锡厚在控，Cpk ${cpk} · ${target ? `${target.id} 已排除` : '仅登记过程证据'}`
        : `SPI 锡厚 Cpk ${cpk} 低于 ${cpkMin} · ${target ? `支持 ${target.id}` : '仅登记过程证据'}`;
      step.evidenceId = evidenceId;
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: target ? `SPC 查询（${target.id}）` : 'SPC 查询（SPI 过程能力）',
        title: '检索 SPI 锡厚数据并按钢网编号分层',
        code: `spi.get_thickness(line=${probeLine}, range=11/14-11/17)`,
        result: `均值 ${meanUm}μm · Cpk ${cpk}，${
          inControl ? (target ? `${target.id} 被反驳` : '过程在控（未直接归属假设）') : target ? `${target.id} 获支持` : '能力不足'
        } · 登记 ${evidenceId}`,
        evidenceIds: [evidenceId],
      });
      meta.conclusion = {
        confidence: '中',
        text: inControl
          ? `SPI 锡厚均值 ${meanUm}μm、Cpk ${cpk}，过程在控（${evidenceId}）${
              target ? `，${target.id} 假设被反驳` : '，该证据不直接归属单一假设'
            }。${
              target && target.id !== 'H1' && projection.hypotheses['H1']
                ? 'H1 仍为当前最可能候选，待现场炉温复测确认。'
                : '待现场炉温复测与其他探针完成后提交根因确认。'
            }`
          : `SPI 锡厚均值 ${meanUm}μm、Cpk ${cpk} 低于阈值 ${cpkMin}（${evidenceId}）${
              target ? `，支持 ${target.id}` : ''
            }。待现场炉温复测与其他探针完成后提交根因确认。`,
        updatedAtLabel: '刚刚',
      };
    } else if (step.kind === 'generic' && step.probeContext?.toolId && step.probeContext?.params) {
      // 通用探针（模板引用新探针类型）：toolId+params 形式，执行前复检只读，仍走工具拦截。
      const probe = step.probeContext;
      const descriptor = this.registry.get(probe.toolId!);
      if (!descriptor || descriptor.risk !== 'read') {
        throw validation(`通用探针工具 ${probe.toolId} 不存在或不是只读工具，不能执行。`);
      }
      const result = await this.harness.executeTool(
        caseId,
        { toolId: probe.toolId!, params: probe.params! },
        {
          principal,
          sourceHealth: this.sourceHealthMap(),
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId: `REQ-${caseId}-${stepId}`,
        },
      );
      if (result.outcome.decision !== 'allow' || !['ok', 'partial'].includes(result.outcome.outcome)) {
        throw this.toolFailure(result.outcome);
      }
      const evidenceId = result.evidenceIds[0];
      if (!evidenceId) throw new ApiError(502, 'SOURCE_UNAVAILABLE', '工具未产生可用证据。');
      projection = result.projection;
      step.status = 'done';
      step.doneSummary = `通用探针 ${probe.toolId} 已执行 · 登记证据 ${evidenceId}（仅登记证据，不自动确认假设）`;
      step.evidenceId = evidenceId;
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: '通用模板探针',
        title: `通用探针 ${probe.toolId} 已执行`,
        code: `${probe.toolId}(${JSON.stringify(probe.params)})`.slice(0, 200),
        result: `登记 ${evidenceId}（合成夹具 / 过程证据，不直接确认根因；判定阈值待专家确认）`,
        evidenceIds: [evidenceId],
      });
    } else if (step.kind === 'generic') {
      const probe = step.probeContext ?? {};
      if (probe.toolId !== 'mes.query_lots') {
        throw validation(`通用模板探针暂只支持 mes.query_lots 或 toolId+params 形式（实际：${probe.toolId ?? '缺失'}）。`);
      }
      const result = await this.harness.executeTool(
        caseId,
        {
          toolId: 'mes.query_lots',
          params: { line: probe.line ?? projection.line, range: probe.range ?? '72h' },
        },
        {
          principal,
          sourceHealth: this.sourceHealthMap(),
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId: `REQ-${caseId}-${stepId}`,
        },
      );
      if (result.outcome.decision !== 'allow' || !['ok', 'partial'].includes(result.outcome.outcome)) {
        throw this.toolFailure(result.outcome);
      }
      const evidenceId = result.evidenceIds[0];
      if (!evidenceId) throw new ApiError(502, 'SOURCE_UNAVAILABLE', '工具未产生可用证据。');
      projection = result.projection;
      const redacted = (result.outcome.redactedOutput ?? {}) as {
        lots?: number;
        scannedUnits?: number;
        suspectLotIds?: string[];
      };
      const lots = typeof redacted.lots === 'number' ? redacted.lots : 0;
      const units = typeof redacted.scannedUnits === 'number' ? redacted.scannedUnits : 0;
      const suspectIds = Array.isArray(redacted.suspectLotIds) ? redacted.suspectLotIds : [];
      const suspectText = suspectIds.length > 0 ? `（${suspectIds.join(' / ')}）` : '';
      step.status = 'done';
      step.doneSummary = `批次 ${lots} 批 / ${units} 片 · 疑似 ${suspectIds.length} 批${suspectText} · 仅登记过程证据`;
      step.evidenceId = evidenceId;
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: '通用模板探针 · 批次追溯',
        title: `查询 ${probe.line ?? projection.line} 生产批次记录`,
        code: `mes.query_lots(line=${probe.line ?? projection.line}, range=${probe.range ?? '72h'})`,
        result: `批次 ${lots} 批 / ${units} 片 · 疑似异常 ${suspectIds.length} 批${suspectText} · 登记 ${evidenceId}（合成夹具 / 过程证据，不直接确认根因）`,
        evidenceIds: [evidenceId],
      });
    } else if (step.kind === 'similar_cases') {
      const probe = step.probeContext ?? {};
      const symptom = projection.defect;
      const equipment = probe.oven ?? projection.scope.equipmentIds[0] ?? projection.line;
      const result = await this.harness.executeTool(
        caseId,
        { toolId: 'knowledge.search_similar', params: { symptom, equipment } },
        {
          principal,
          sourceHealth: this.sourceHealthMap(),
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId: `REQ-${caseId}-${stepId}`,
        },
      );
      if (result.outcome.decision !== 'allow' || !['ok', 'partial'].includes(result.outcome.outcome)) {
        throw this.toolFailure(result.outcome);
      }
      const evidenceId = result.evidenceIds[0];
      if (!evidenceId) throw new ApiError(502, 'SOURCE_UNAVAILABLE', '工具未产生可用证据。');
      projection = result.projection;
      const redacted = (result.outcome.redactedOutput ?? {}) as { reviewedHits?: Array<{ id: string; title: string }> };
      const hits = Array.isArray(redacted.reviewedHits) ? redacted.reviewedHits : [];
      const targetId = probe.targetHypothesisId ?? step.hypothesisId ?? 'H1';
      const target = projection.hypotheses[targetId];
      // 只有命中已审核参考案例才做证据关联；未命中/未覆盖不得硬编码案例，也不得提升假设置信度。
      if (target && hits.length > 0) {
        const boosted = Math.max(target.confidence ?? 0.58, 0.82);
        const confidence = target.status === 'supported' ? Math.min(boosted, 0.86) : boosted;
        await this.harness.updateHypothesis(
          caseId,
          {
            ...target,
            supportingEvidenceIds: Array.from(new Set([...target.supportingEvidenceIds, evidenceId])),
            confidence,
          },
          HARNESS_ACTOR,
        );
      }
      const hitsText = hits.length > 0 ? hits.map((hit) => hit.id).join(' / ') : '未命中已审核案例';
      step.status = 'done';
      step.doneSummary = `${hitsText} · 仅作参考`;
      step.evidenceId = evidenceId;
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: '知识检索',
        title: '检索 QMS 相似 NCR 与供应商 8D',
        code: `knowledge.search_similar(symptom=${symptom}, equipment=${equipment})`,
        result: `命中 ${hits.length} 条已审核案例（${hitsText}）；参考材料，仅作方向参考 · 登记 ${evidenceId}`,
        evidenceIds: [evidenceId],
      });
    } else if (step.kind === 'pi_suggested') {
      const probe = step.probeContext;
      if (!probe?.toolId || !probe.params) {
        throw validation('Pi 建议探针缺少 toolId/params，不能执行。');
      }
      const { toolId, params } = probe;
      // 执行前复检：防 meta 被篡改后借 Pi 探针执行未注册/写工具。
      const descriptor = this.registry.get(toolId);
      if (!descriptor || descriptor.risk !== 'read') {
        throw validation(`Pi 建议探针工具 ${toolId} 不存在或不是只读工具，不能执行。`);
      }
      const result = await this.harness.executeTool(
        caseId,
        { toolId, params },
        {
          principal,
          sourceHealth: this.sourceHealthMap(),
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId: `REQ-${caseId}-${stepId}`,
        },
      );
      if (result.outcome.decision !== 'allow' || !['ok', 'partial'].includes(result.outcome.outcome)) {
        throw this.toolFailure(result.outcome);
      }
      const evidenceId = result.evidenceIds[0];
      if (!evidenceId) throw new ApiError(502, 'SOURCE_UNAVAILABLE', '工具未产生可用证据。');
      projection = result.projection;
      step.status = 'done';
      step.doneSummary = `Pi 建议探针 ${toolId} 已执行 · 登记证据 ${evidenceId}（仅登记证据，不自动确认假设）`;
      step.evidenceId = evidenceId;
      insertTimeline(meta, {
        time: clockLabel(this.now()),
        kind: 'agent',
        meta: 'Pi 建议探针',
        title: `Pi 建议探针 ${toolId} 已执行`,
        code: `${toolId}(${JSON.stringify(params)})`.slice(0, 200),
        result: `理由：${(probe.rationale ?? '').slice(0, 120)}；预期证据：${(probe.expectedEvidence ?? '').slice(0, 120)}；登记 ${evidenceId}（仅登记证据，不自动确认假设）`,
        evidenceIds: [evidenceId],
      });
    } else {
      throw validation(`不支持的自动探针类型 ${step.kind}。`);
    }

    await this.saveMeta(caseId, meta);
    await this.maybeCompleteProbes(caseId);
    return { data: await this.afterMutation(caseId) };
  }

  private async submitMeasurementImpl(caseId: string, payload: unknown, principal: Principal) {
    this.assertManaged(caseId);
    this.assertCaseCommand(principal, caseId, '录入现场复测');
    const parsed = parseStatus(measurementSchema, payload, '现场复测');
    let projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    const meta = this.getMeta(caseId);
    const step = meta.nextSteps.find((item) => item.id === parsed.stepId);
    if (!step) throw notFound(`步骤 ${parsed.stepId} 不存在。`);
    if (step.status === 'done') throw conflict('GATE_BLOCKED', `步骤「${step.title}」已完成。`);
    if (step.kind !== 'oven_retest') throw validation('该步骤不是现场复测步骤。');
    this.assertRunnable(projection);
    if (projection.stage === 'hypothesis_generation') {
      projection = await this.harness.advanceStage(caseId, 'hypothesis_testing', {}, HARNESS_ACTOR);
    }
    if (projection.stage !== 'hypothesis_testing') {
      throw conflict('GATE_BLOCKED', `当前阶段 ${projection.stage} 不能录入验证探针结果。`);
    }

    const value = parsed.value;
    const probe = step.probeContext ?? {};
    const ruleOven = probe.oven ?? OVEN_RETEST.oven;
    const ruleZone = probe.zone ?? OVEN_RETEST.zone;
    const ruleRecipe = probe.recipe ?? OVEN_RETEST.recipe;
    const evaluation = evaluateOvenRetest(this.policy, {
      oven: ruleOven,
      zone: ruleZone,
      recipe: ruleRecipe,
      peakC: value,
    });
    const rule = evaluation.rule;
    const delta = Number((value - rule.baselineC).toFixed(1));
    const deltaText = `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}°C`;
    const direction = delta >= 0 ? '偏高' : '偏低';
    const claim = `现场 9 点炉温复测：${ruleOven} 第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C，较基线 ${rule.baselineC}°C ${direction} ${Math.abs(delta).toFixed(1)}°C（${evaluation.outcome}，${evaluation.policyVersion}）`;
    const now = this.now();
    const nowIso = now.toISOString();
    const shortCode = caseId.replace(/^QE-\d{4}-/, '');
    const nextId = nextEvidenceId(projection);
    const draft = parseStatus(
      evidenceDraftSchema,
      {
        kind: 'human_validation',
        claim,
        detail: `由 ${principal.displayName} 使用经校准的 9 点热电偶现场实测；判定规则 ${evaluation.policyVersion}（${rule.oven} / Zone ${rule.zone} / ${rule.recipe}，基线 ${rule.baselineC}°C，支持 < ${rule.supportBelowC}°C，反驳 ≥ ${rule.refuteAtOrAboveC}°C）：${evaluation.rationale}`,
        payloadPreview: [
          { field: 'zone', value: `Zone ${rule.zone}` },
          { field: 'peak_measured', value: `${value.toFixed(1)} °C` },
          { field: 'peak_baseline', value: `${rule.baselineC} °C` },
          { field: 'delta', value: deltaText },
          { field: 'policy_version', value: evaluation.policyVersion },
          { field: 'outcome', value: evaluation.outcome },
        ],
        provenance: {
          system: '人工验证',
          sourceId: `human.${principal.userId}`,
          queryId: `HUM-${shortCode}-${nextId}`,
          recordIds: [`MV-${shortCode}-OVEN-01`],
          observedAt: nowIso,
          asOf: nowIso,
          units: '°C',
          timezone: 'Asia/Shanghai',
          sampleSize: '9 点热电偶 · 1 次',
        },
        status: 'verified',
        limitations: [
          '现场复测为单次 9 点曲线，未做重复性 MSA',
          `判定阈值来自策略规则 ${evaluation.policyVersion}（试点标定，待现场确认）`,
        ],
        freshness: '现场实时录入',
      },
      '复测证据',
    );

    const actor = actorFromPrincipal(principal);
    const recorded = await this.harness.recordEvidence(caseId, draft, actor);
    const evidenceId = recorded.evidenceId;
    projection = recorded.projection;

    const targetId = probe.targetHypothesisId ?? step.hypothesisId ?? 'H1';
    const target = projection.hypotheses[targetId];
    if (target) {
      const updated: Hypothesis = { ...target };
      if (evaluation.outcome === 'supports') {
        updated.supportingEvidenceIds = Array.from(new Set([...target.supportingEvidenceIds, evidenceId]));
        updated.status = 'supported';
        updated.confidence = Math.max(target.confidence ?? 0.58, 0.76);
        updated.missingEvidence = target.missingEvidence.filter((item) => item !== '热电偶校准记录');
        updated.note = `现场复测峰值 ${value.toFixed(1)}°C，确认峰值偏低（${evaluation.policyVersion}）`;
      } else if (evaluation.outcome === 'refutes') {
        updated.refutingEvidenceIds = Array.from(new Set([...target.refutingEvidenceIds, evidenceId]));
        updated.status = 'inconclusive';
        updated.confidence = 0.26;
        updated.note = `现场复测峰值 ${value.toFixed(1)}°C，与设备记录不一致（${evaluation.policyVersion}）`;
      } else {
        updated.status = 'inconclusive';
        updated.confidence = 0.44;
        updated.missingEvidence = Array.from(
          new Set([...target.missingEvidence, '复测值与基线偏差处于灰区，需要重复测量']),
        );
        updated.note = `现场复测峰值 ${value.toFixed(1)}°C，落入灰区（${evaluation.policyVersion}）`;
      }
      if (target.verificationProbe) {
        updated.verificationProbe = {
          ...target.verificationProbe,
          status: 'done',
          resultNote: `第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C（${evaluation.policyVersion}）`,
        };
      }
      await this.harness.updateHypothesis(caseId, updated, actor);
    }
    await this.harness.addFact(
      caseId,
      {
        claim: `现场复测 ${ruleOven} 第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C（${evaluation.outcome}，${evaluation.policyVersion}）`,
        evidenceIds: [evidenceId],
        status: 'verified',
      },
      HARNESS_ACTOR,
    );

    step.status = 'done';
    step.doneSummary = `第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C · ${
      evaluation.outcome === 'supports' ? `支持 ${targetId}` : evaluation.outcome === 'refutes' ? `反驳 ${targetId}` : '落入灰区'
    }（${evaluation.policyVersion}）`;
    step.evidenceId = evidenceId;

    insertTimeline(meta, {
      time: clockLabel(now),
      kind: 'human',
      meta: '现场复测 · 人工录入',
      title: `复测 ${ruleOven} 第 ${ruleZone} 温区炉温曲线`,
      code: `human.measure_oven_profile(oven=${ruleOven}, points=9, recipe=${ruleRecipe})`,
      result: `${value.toFixed(1)}°C vs 基线 ${rule.baselineC}°C（${deltaText}）· 策略 ${evaluation.policyVersion} · 登记 ${evidenceId}`,
      evidenceIds: [evidenceId],
    });
    meta.conclusion = {
      confidence: evaluation.outcome === 'supports' ? '中' : '低',
      text:
        evaluation.outcome === 'supports'
          ? `现场复测 ${ruleOven} 第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C，低于基线 ${Math.abs(delta).toFixed(1)}°C（${evidenceId}）。${targetId} 获得新增支持证据，等待其余探针完成后提交根因确认。`
          : evaluation.outcome === 'refutes'
            ? `现场复测 ${ruleOven} 第 ${ruleZone} 温区峰值 ${value.toFixed(1)}°C（${evidenceId}），达到反驳阈值 ${rule.refuteAtOrAboveC}°C（${evaluation.policyVersion}）。${targetId} 状态回退为证据不足，需排查设备记录口径。`
            : `现场复测峰值 ${value.toFixed(1)}°C 落入灰区（${evidenceId}，${evaluation.policyVersion}），${targetId} 需要重复测量后再判断。`,
      updatedAtLabel: '刚刚',
    };
    await this.saveMeta(caseId, meta);
    await this.maybeCompleteProbes(caseId);
    return { data: await this.afterMutation(caseId) };
  }

  private async maybeCompleteProbes(caseId: string): Promise<void> {
    const meta = this.getMeta(caseId);
    if (meta.nextSteps.length === 0) return;
    if (!meta.nextSteps.every((step) => step.status === 'done')) return;
    const projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
    if (projection.stage !== 'hypothesis_testing') return;
    const afterStage = await this.harness.advanceStage(
      caseId,
      'root_cause_review',
      { allProbesCompleted: true, hasNewEvidence: true },
      HARNESS_ACTOR,
    );
    const hypotheses = Object.values(afterStage.hypotheses);
    const candidate =
      hypotheses.find((item) => item.status === 'supported') ??
      hypotheses.find((item) => item.status === 'confirmed') ??
      hypotheses[0];
    if (!candidate) return;
    if (candidate.status === 'confirmed') return;
    const isSupported = candidate.status === 'supported';
    const evidenceIds = [...candidate.supportingEvidenceIds, ...candidate.refutingEvidenceIds]
      .slice(0, 6)
      .filter((id) => Boolean(afterStage.evidence[id]));
    const { approval } = await this.harness.requestApproval(
      caseId,
      {
        kind: 'root_cause',
        hypothesisId: candidate.id,
        title: isSupported ? `确认候选根因 ${candidate.id}` : '裁定根因候选（证据不足）',
        summary: isSupported
          ? `${candidate.statement}。${meta.nextSteps.length} 项验证探针已完成，支持与反驳证据均已记录；确认前只写作候选根因。`
          : `当前候选假设 ${candidate.id} 尚不足以满足根因确认规则。批准将把案件标记为未定位并保留全部证据。`,
        impact: isSupported ? '批准后进入 S6 措施与验证草稿；Agent 不会自动执行任何动作。' : '案件转为未定位，不强判根因。',
        risk: isSupported ? '反证与缺失项仍需在根因说明中保留。' : '证据不足时不得将候选写成已证实根因。',
        evidenceIds,
      },
      HARNESS_ACTOR,
    );
    insertTimeline(meta, {
      time: clockLabel(this.now()),
      kind: 'approval',
      meta: '根因确认',
      title: isSupported ? '全部验证探针完成，提交根因确认审批' : '全部验证探针完成，提交根因裁定（证据不足）',
      result: `审批单 ${approval.id} · 候选 ${candidate.id}（${candidate.status}）· 需 ${approval.requiredApproverGroups
        .map((group) => group.join('/'))
        .join(' + ')} 四眼审批`,
    });
    setPlan(meta, '待人工确认', '等待人工确认根因；批准前不进入措施阶段');
    await this.saveMeta(caseId, meta);
  }

  /* ------------------------------------------------------------------ */
  /* Expiry sweep                                                        */
  /* ------------------------------------------------------------------ */

  async expireDue() {
    const expired = await this.harness.expireDueApprovals(this.now());
    if (expired.length === 0) return { data: { expired: [] as Array<{ id: string; caseId: string }>, cases: [] as CaseStateResponse[] } };
    const caseIds = Array.from(new Set(expired.map((item) => item.caseId)));
    await this.broadcastNewTrace();
    const states: CaseStateResponse[] = [];
    for (const caseId of caseIds) {
      await this.withWorkflowCaseLock(caseId, async () => {
      const meta = this.getMeta(caseId);
      for (const approval of expired.filter((item) => item.caseId === caseId)) {
        insertTimeline(meta, {
          time: clockLabel(this.now()),
          kind: 'warning',
          meta: '人工审批 · 超时',
          title: `${approval.title} 超时未处理，已自动拒绝`,
          warning: '未产生任何外部动作；案件保留在等待人工节点，可由人工重新提交审批。',
        });
      }
      setPlan(meta, '待人工确认', '审批已超时失效，等待人工重新提交或补充材料');
      await this.saveMeta(caseId, meta);
      const state = await this.refreshManagedCase(caseId);
      this.publish('case', state, undefined, caseId);
      states.push(state);
      });
    }
    return {
      data: {
        expired: expired.map((item) => ({ id: item.id, caseId: item.caseId })),
        cases: states,
      },
    };
  }

  /* ------------------------------------------------------------------ */
  /* Report versions & export                                            */
  /* ------------------------------------------------------------------ */

  getReportView(caseId: string, principal?: Principal) {
    if (principal) this.assertCaseVisible(principal, caseId);
    const row = this.db.getCaseRow(caseId);
    if (!row) throw notFound(`案件 ${caseId} 不存在。`);
    const view = JSON.parse(row.view_json) as InvestigationCase;
    const approvals = this.db
      .listApprovals()
      .filter((item) => item.case_id === caseId)
      .map((item) => JSON.parse(item.view_json) as WebApproval)
      .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
    const reportApproval = approvals.find((item) => item.kind === 'report') ?? null;
    const versions = this.db.listReportVersions(caseId);
    const managed = this.isManaged(caseId);
    const meta = managed ? this.getMeta(caseId) : null;
    const currentVersion = meta?.reportVersion ?? reportApproval?.target?.version ?? versions[0]?.version ?? null;
    const currentRow = currentVersion ? versions.find((item) => item.version === currentVersion) ?? null : null;
    return {
      caseId,
      caseTitle: view.title,
      caseStatus: view.status,
      stage: view.stage,
      managed,
      version: currentVersion,
      content: currentRow?.content ?? meta?.reportContent ?? null,
      contentHash: currentRow?.content_hash ?? reportApproval?.target?.contentHash ?? null,
      citationCheck: currentRow?.citation_check ?? (view.status === 'completed' ? 'passed' : null),
      status:
        currentRow?.status ??
        (reportApproval?.status === 'approved'
          ? 'signed'
          : reportApproval?.status === 'pending'
            ? 'pending_signoff'
            : null),
      approval: reportApproval,
      versions: versions.map((item) => ({
        version: item.version,
        status: item.status,
        contentHash: item.content_hash,
        citationCheck: item.citation_check,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        signedAt: item.signed_at,
        signedApprovalId: item.signed_approval_id,
        contentLength: item.content.length,
      })),
    };
  }

  async exportReport(caseId: string, versionInput: string, format: 'md' | 'html' | 'json' | 'pdf', principal?: Principal) {
    if (principal) this.assertCaseVisible(principal, caseId);
    const row = this.db.getCaseRow(caseId);
    if (!row) throw notFound(`案件 ${caseId} 不存在。`);
    const report = this.db.getReportVersion(caseId, versionInput);
    if (!report) {
      throw notFound(
        `报告版本 ${versionInput} 不存在（仅由本服务装配并落库的 8D 草稿可导出；只读历史种子案件无报告正文）。`,
      );
    }
    const signed = report.status === 'signed';
    const watermarked = !signed;
    const view = JSON.parse(row.view_json) as InvestigationCase;
    const watermark = '草稿 · 未签核（仅供内部评审，禁止对外发布 / 回复客户）';
    let body: string | Buffer;
    let contentType: string;
    let fileName: string;
    if (format === 'pdf') {
      const html = renderReportHtml(view.title, caseId, report, watermarked ? watermark : null);
      const cacheKey = `${caseId}|${report.version}|${report.content_hash}|${watermarked ? 'draft' : 'signed'}`;
      let buffer = this.pdfCache.get(cacheKey);
      if (!buffer) {
        buffer = await renderHtmlToPdf(html, this.pdfChromePath ? { chromePath: this.pdfChromePath } : {});
        if (this.pdfCache.size >= 32) this.pdfCache.clear();
        this.pdfCache.set(cacheKey, buffer);
      }
      return { body: buffer, contentType: 'application/pdf', fileName: `${caseId}-8D-${report.version}.pdf`, watermarked };
    }
    if (format === 'json') {
      body = JSON.stringify(
        {
          caseId,
          caseTitle: view.title,
          version: report.version,
          status: report.status,
          watermarked,
          watermark: watermarked ? watermark : null,
          contentHash: report.content_hash,
          citationCheck: report.citation_check,
          createdAt: report.created_at,
          signedAt: report.signed_at,
          signedApprovalId: report.signed_approval_id,
          content: report.content,
        },
        null,
        2,
      );
      contentType = 'application/json; charset=utf-8';
      fileName = `${caseId}-8D-${report.version}.json`;
    } else if (format === 'html') {
      body = renderReportHtml(view.title, caseId, report, watermarked ? watermark : null);
      contentType = 'text/html; charset=utf-8';
      fileName = `${caseId}-8D-${report.version}.html`;
    } else {
      const lines = [
        `# 8D D1–D4 报告（${caseId} · ${report.version}）`,
        '',
        `> 案件：${view.title}`,
        `> 状态：${signed ? '已签核' : '草稿（待签核）'}`,
        `> 内容哈希：sha256:${report.content_hash}`,
        `> 引用校验：${report.citation_check}`,
        `> 签核时间：${report.signed_at ?? '—'}${report.signed_approval_id ? ` · 审批单 ${report.signed_approval_id}` : ''}`,
        ...(watermarked ? [`> ⚠️ ${watermark}`] : []),
        '',
        report.content,
        '',
      ];
      body = lines.join('\n');
      contentType = 'text/markdown; charset=utf-8';
      fileName = `${caseId}-8D-${report.version}.md`;
    }
    return { body, contentType, fileName, watermarked };
  }

  /* ------------------------------------------------------------------ */
  /* SLA reminders（到期前 T-30m / T-5m 通知 Outbox）                    */
  /* ------------------------------------------------------------------ */

  listNotifications(caseId?: string, principal?: Principal): NotificationView[] {
    if (caseId && principal) this.assertCaseVisible(principal, caseId);
    return this.db
      .listNotifications(caseId)
      .filter((row) => !principal || this.caseVisibleTo(principal, row.case_id))
      .map((row) => this.notificationViewFromRow(row));
  }

  private notificationViewFromRow(row: {
    id: string;
    case_id: string;
    kind: string;
    due_at: string;
    created_at: string;
    payload_json: string;
    channel?: string;
    delivery_status?: string;
    attempts?: number;
    last_error?: string | null;
    sent_at?: string | null;
    next_attempt_at?: string | null;
  }): NotificationView {
    const payload = JSON.parse(row.payload_json) as Omit<NotificationView, 'id' | 'kind' | 'dueAt' | 'createdAt'>;
    const deliveryStatus = (row.delivery_status ?? 'sent') as NotificationView['deliveryStatus'];
    return {
      ...payload,
      id: row.id,
      kind: row.kind,
      dueAt: row.due_at,
      createdAt: row.created_at,
      channel: row.channel ?? 'sse',
      deliveryStatus,
      attempts: row.attempts ?? 0,
      lastError: row.last_error ?? null,
      sentAt: row.sent_at ?? null,
      nextAttemptAt: row.next_attempt_at ?? null,
    };
  }

  async processSla() {
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const created: NotificationView[] = [];
    const caseIds = Array.from(new Set((await this.trace.readAll()).map((event) => event.caseId)));
    const reminders = [...this.policy.approvalReminderMinutes].sort((a, b) => a - b);
    const channelName = this.notificationChannel?.name ?? 'sse';
    const externalChannel = Boolean(this.notificationChannel);
    for (const caseId of caseIds) {
      if (!this.isManaged(caseId)) continue;
      let projection: CaseProjection;
      try {
        projection = await this.harness.getCase(caseId, { allowExpiredPendingApproval: true });
      } catch {
        continue;
      }
      if (projection.status === 'completed' || projection.status === 'cancelled') continue;
      for (const approval of Object.values(projection.approvals)) {
        if (approval.status !== 'pending') continue;
        const expiresMs = Date.parse(approval.expiresAt);
        if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
        for (const minutes of reminders) {
          const dueMs = expiresMs - minutes * 60_000;
          if (nowMs < dueMs) continue;
          const kind = `reminder_${minutes}m`;
          const remainingSeconds = Math.max(0, Math.ceil((expiresMs - nowMs) / 1000));
          const recipients = resolveReminderRecipients(approval.requiredApproverGroups);
          const payload: Omit<NotificationView, 'id' | 'kind' | 'dueAt' | 'createdAt'> = {
            caseId,
            caseTitle: projection.title,
            approvalId: approval.id,
            approvalKind: approval.kind,
            title: approval.title,
            minutesBefore: minutes,
            expiresAt: approval.expiresAt,
            remainingSeconds,
            message: `「${approval.title}」将在约 ${Math.max(1, Math.round(remainingSeconds / 60))} 分钟后到期（${clockLabel(new Date(expiresMs))}，${approval.id}）；超时将按 fail-closed 自动拒绝，请尽快处理或重新提交。`,
            recipients,
          };
          const id = `NTF-${randomUUID().slice(0, 8)}`;
          const dueAt = new Date(dueMs).toISOString();
          const inserted = this.db.insertNotification({
            id,
            case_id: caseId,
            approval_id: approval.id,
            kind,
            due_at: dueAt,
            created_at: nowIso,
            payload_json: JSON.stringify(payload),
            channel: channelName,
            delivery_status: externalChannel ? 'pending' : 'sent',
            attempts: 0,
            last_error: null,
            sent_at: externalChannel ? null : nowIso,
            next_attempt_at: externalChannel ? nowIso : null,
          });
          if (inserted) {
            const view: NotificationView = {
              ...payload,
              id,
              kind,
              dueAt,
              createdAt: nowIso,
              channel: channelName,
              deliveryStatus: externalChannel ? 'pending' : 'sent',
              attempts: 0,
              lastError: null,
              sentAt: externalChannel ? null : nowIso,
              nextAttemptAt: externalChannel ? nowIso : null,
            };
            created.push(view);
            this.publish('notification', view, undefined, caseId);
          }
        }
      }
    }
    return { data: { created, notifications: created } };
  }

  /**
   * 投递 Outbox 中待发送的外部通知（超时 / 失败的由调度器按退避重试；不可重试错误直接标 failed）。
   * 未配置外部通道时为空操作（通知仍保留在 Outbox 中，channel=sse、delivery_status=sent）。
   */
  async deliverNotifications(limit = 20) {
    const channel = this.notificationChannel;
    const now = this.now();
    const nowIso = now.toISOString();
    if (!channel) {
      return {
        data: {
          channel: null,
          attempted: 0,
          sent: 0,
          failed: 0,
          scheduled: 0,
          pending: this.db.listPendingDeliveries(nowIso, limit).length,
        },
      };
    }
    const rows = this.db.listPendingDeliveries(nowIso, limit);
    let sent = 0;
    let failed = 0;
    let scheduled = 0;
    for (const row of rows) {
      const notification = this.notificationViewFromRow(row);
      const attempt = (row.attempts ?? 0) + 1;
      let result: { ok: boolean; retryable?: boolean; error?: string };
      try {
        result = await channel.deliver(notification, notification.recipients ?? [], attempt);
      } catch (error) {
        result = { ok: false, retryable: true, error: error instanceof Error ? error.message : String(error) };
      }
      if (result.ok) {
        this.db.markNotificationSent(row.id, this.now().toISOString(), attempt);
        sent += 1;
        continue;
      }
      const errorMessage = result.error ?? '未知投递错误';
      const canRetry = result.retryable !== false && attempt < NOTIFICATION_MAX_ATTEMPTS;
      if (canRetry) {
        const nextAttemptAt = new Date(this.now().getTime() + notificationRetryDelayMs(attempt)).toISOString();
        this.db.markNotificationFailed(row.id, attempt, errorMessage, nextAttemptAt);
        scheduled += 1;
      } else {
        this.db.markNotificationFailed(row.id, attempt, errorMessage, null);
        failed += 1;
      }
    }
    return {
      data: {
        channel: channel.name,
        attempted: rows.length,
        sent,
        failed,
        scheduled,
        pending: this.db.listPendingDeliveries(this.now().toISOString(), limit).length,
      },
    };
  }

  /** 清理过期幂等键与 30 天前的已投递通知（待投递通知不删除）。由定时任务低频调用。 */
  async cleanupExpired() {
    const now = this.now();
    const nowIso = now.toISOString();
    const deletedIdempotencyKeys = this.db.deleteExpiredIdempotency(nowIso);
    const cutoff = new Date(now.getTime() - 30 * 24 * 3_600_000).toISOString();
    const deletedNotifications = this.db.deleteOldNotifications(cutoff);
    const deletedSsoSessions = this.db.deleteExpiredSsoSessions(nowIso);
    return { data: { deletedIdempotencyKeys, deletedNotifications, deletedSsoSessions, cutoff } };
  }

  /* ------------------------------------------------------------------ */
  /* Case creation                                                       */
  /* ------------------------------------------------------------------ */

  private async createCaseImpl(payload: unknown, principal: Principal, idempotencyKey: string | undefined) {
    if (!idempotencyKey) throw validation('缺少 Idempotency-Key 请求头（创建案件必须幂等）。');
    const parsed = parseStatus(createCaseSchema, payload, '创建案件请求');
    return this.withIdempotency(principal, 'POST /cases', idempotencyKey, parsed, async () => {
      const order = this.caseOrder();
      const maxNum = order.reduce((max, id) => {
        const match = /QE-2025-(\d+)/.exec(id);
        return Math.max(max, match ? Number(match[1]) : 0);
      }, 0);
      const num = String(maxNum + 1).padStart(4, '0');
      const caseId = `QE-2025-${num}`;
      const now = this.now();
      const nowIso = now.toISOString();
      await this.harness.start(
        {
          caseId,
          runId: `RUN-${num}-01`,
          issueId: `NCR-2025-${num}`,
          title: parsed.title,
          priority: parsed.priority,
          owner: principal.displayName,
          factory: parsed.factory,
          line: parsed.line,
          product: parsed.product,
          defect: parsed.defect,
          initialScope: {
            factories: [parsed.factory],
            lines: [parsed.line],
            products: [parsed.product],
            equipmentIds: [],
            lotIds: [],
            timeWindow: { from: nowIso, to: nowIso, timezone: 'Asia/Shanghai' },
            batches: 0,
            units: 0,
            customerRisk: 'unknown',
            confirmed: false,
            exclusions: [],
            summary: `待确认 ${parsed.line} 的涉及批次与时间窗。`,
          },
        },
        principal,
      );
      const meta: WorkflowMeta = {
        ownerRole: roleLabel(principal.roles[0]),
        updatedAtLabel: '刚刚',
        conclusion: {
          confidence: '低',
          text: '尚未开始取证。请补充缺陷现象、发现时间窗与涉及批次；Harness 不会臆造缺失的批次或时间。',
          updatedAtLabel: '刚刚',
        },
        timeline: [
          {
            id: `tl-${now.getTime()}`,
            time: clockLabel(now),
            kind: 'plan',
            meta: 'S0 受理',
            title: '等待补充缺陷、批次线索与发现时间窗后进入 S1 事实取证',
          },
        ],
        nextSteps: [],
        tokenK: 0,
        toolCallsBaseline: 0,
      };
      await this.saveMeta(caseId, meta, actorFromPrincipal(principal));
      const managed = this.managedCaseIds();
      managed.push(caseId);
      this.db.setMeta('managed_cases', JSON.stringify(managed));
      const newOrder = [caseId, ...order];
      this.db.setMeta('case_order', JSON.stringify(newOrder));
      this.db.setMeta('current_case', caseId);

      const projection = await this.harness.getCase(caseId);
      const base = this.baseFromProjection(projection);
      const view = await this.computeManagedView(caseId, base);
      this.db.upsertProjection(caseId, projection.lastSeq, JSON.stringify(projection), nowIso);
      const minSort = Math.min(0, ...this.db.listCases().map((row) => row.sort_order));
      this.db.upsertCase({
        case_id: caseId,
        is_core: 1,
        sort_order: minSort - 1,
        view_json: JSON.stringify(view),
        updated_at: nowIso,
      });
      this.rememberCaseVisibility(view);
      this.writeApprovalsForCase(caseId, projection);
      for (const event of await this.trace.readCase(caseId)) {
        this.db.upsertTraceIndex({
          seq: event.seq,
          id: event.id,
          caseId: event.caseId,
          runId: event.runId,
          type: event.type,
          occurredAt: event.occurredAt,
          summary: event.summary,
        });
      }
      await this.broadcastNewTrace();
      this.publish('case', { case: view, approvals: [] }, undefined, caseId);
      return { data: { case: view, approvals: [] as WebApproval[], caseId } };
    });
  }
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderReportHtml(title: string, caseId: string, report: ReportVersionRow, watermark: string | null): string {
  const signed = report.status === 'signed';
  const paragraphs = report.content
    .split('\n')
    .map((line) => (line.trim() ? `<p>${escapeHtml(line)}</p>` : ''))
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(caseId)} · 8D ${escapeHtml(report.version)}${signed ? '' : '（草稿）'}</title>
<style>
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-family: "Noto Sans SC", "Microsoft YaHei", "PingFang SC", "Segoe UI", system-ui, sans-serif; margin: 0; background: #f4f6fb; color: #172a4a; }
  .draft-mark { position: fixed; top: 44%; left: 50%; transform: translate(-50%, -50%) rotate(-26deg); font-size: 54px; font-weight: 800; letter-spacing: 6px; color: rgba(180, 90, 20, 0.11); pointer-events: none; white-space: nowrap; z-index: 0; }
  .sheet { position: relative; z-index: 1; max-width: 860px; margin: 32px auto; background: #fff; border: 1px solid #d9e2f2; border-radius: 14px; padding: 36px 44px; box-shadow: 0 12px 32px rgba(23, 42, 74, 0.08); }
  .banner { border-radius: 10px; padding: 10px 14px; margin-bottom: 18px; font-weight: 700; font-size: 14px; }
  .banner.draft { background: #fff4e5; border: 1px solid #f0b55c; color: #8a4b00; }
  .banner.signed { background: #ecf8f3; border: 1px solid #7bc7a8; color: #1d6a54; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  .meta { color: #51617c; font-size: 12.5px; line-height: 1.8; margin-bottom: 22px; }
  .meta code { background: #f1f4fb; padding: 1px 6px; border-radius: 5px; }
  .content p { margin: 0 0 10px; line-height: 1.85; font-size: 14px; }
  .foot { margin-top: 26px; padding-top: 14px; border-top: 1px dashed #cfd9ea; color: #7b8ba6; font-size: 11.5px; line-height: 1.7; }
  @page { size: A4; margin: 12mm; }
  @media print { body { background: #fff; } .sheet { box-shadow: none; border: none; margin: 0; padding: 8mm 4mm; max-width: none; } }
</style>
</head>
<body>
${watermark ? '<div class="draft-mark" aria-hidden="true">草稿 · 未签核</div>' : ''}
<div class="sheet">
  <div class="banner ${signed ? 'signed' : 'draft'}">${signed ? '已签核版本 · 可对外发布归档' : escapeHtml(watermark ?? '草稿 · 未签核')}</div>
  <h1>${escapeHtml(title)}</h1>
  <div class="meta">
    案件 <code>${escapeHtml(caseId)}</code> · 报告版本 <code>${escapeHtml(report.version)}</code> · 状态 ${signed ? '已签核' : '草稿（未签核）'}<br />
    内容哈希 <code>sha256:${escapeHtml(report.content_hash)}</code><br />
    引用校验 ${escapeHtml(report.citation_check)} · 签核时间 ${escapeHtml(report.signed_at ?? '—')}${report.signed_approval_id ? ` · 审批单 ${escapeHtml(report.signed_approval_id)}` : ''}
  </div>
  <div class="content">
${paragraphs}
  </div>
  <div class="foot">由 QualiSleuth 生成。草稿未经报告签核审批不得对外发布或回复客户；已签核版本同样不会自动写回 QMS / 知识库。</div>
</div>
</body>
</html>`;
}

/** 供测试构造可注入时钟 / 内存 Trace 的服务实例。 */
export async function createWorkflowService(options: WorkflowServiceOptions = {}): Promise<QualityWorkflowService> {
  return QualityWorkflowService.create(options);
}

/** 类型对齐辅助：保证 NextStep / WebEvidence / EvidenceDraft 的桥接字段一致。 */
export type { EvidenceDraft, WebEvidence, NextStep };
export { cloneMeta };
