/**
 * src/quality/harness/tool-proxy.ts
 *
 * 唯一允许 Agent → 质量工具 → Source Hub 的路径。每次调用依次通过：
 *   Guide 门禁 → 用户 / 租户范围 → Case / 阶段约束 → 来源激活与健康
 *   → 参数 schema → （参数级数据范围）→ 权限模式 / 风险策略 → 预算
 *   → Source Hub 执行（有限重试 + 超时）→ 结果 schema / 脱敏
 *   → Evidence 草稿（由 Harness 登记）
 * 并追加只增 Trace：tool_requested → tool_decision → tool_result。
 *
 * P0 仅注册只读工具；write / draft 路径默认拒绝或进入 ask，任何 Prompt 文本都无法改变这里的裁决。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  evidenceDraftSchema,
  isoDateTimeSchema,
  sourceHealthSchema,
  type Actor,
  type CaseProjection,
  type DataScope,
  type EvidenceDraft,
  type EvidenceKind,
  type InvestigationStage,
  type PermissionMode,
  type RunBudget,
  type RunPolicySnapshot,
  type ScopeInfo,
  type SourceHealth,
  type ToolOutcome,
  type ToolRisk,
} from '../../../shared/quality-contract';
import { checkRunBudget } from './run-policy';
import type { TraceStore } from '../trace/trace-store';

/* ------------------------------------------------------------------ */
/* Source Hub port & contract                                          */
/* ------------------------------------------------------------------ */

export type SourceHubErrorCode = 'TIMEOUT' | 'NETWORK' | 'UNAVAILABLE' | 'SOURCE_ERROR' | 'VALIDATION';

export class SourceHubExecutionError extends Error {
  readonly code: SourceHubErrorCode;
  readonly retryable: boolean | undefined;

  constructor(code: SourceHubErrorCode, message: string, retryable?: boolean) {
    super(message);
    this.name = 'SourceHubExecutionError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface SourceHubRequestContext {
  caseId: string;
  runId: string;
  requestId: string;
  toolId: string;
  timeoutMs: number;
  actor: Actor;
}

export const sourceHubToolResultSchema = z.object({
  sourceSystem: z.string().min(1),
  sourceId: z.string().min(1),
  queryId: z.string().min(1),
  recordIds: z.array(z.string().min(1)).min(1),
  observedAt: isoDateTimeSchema,
  asOf: isoDateTimeSchema.optional(),
  units: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
  sampleSize: z.string().min(1).optional(),
  structured: z.unknown(),
  status: z.enum(['ok', 'partial', 'error']),
  limitations: z.array(z.string().min(1)).optional(),
  partialReason: z.string().min(1).optional(),
});
export type SourceHubToolResult = z.infer<typeof sourceHubToolResultSchema>;

export interface SourceHubPort {
  execute(
    toolId: string,
    params: unknown,
    context: SourceHubRequestContext,
  ): Promise<SourceHubToolResult> | SourceHubToolResult;
}

/* ------------------------------------------------------------------ */
/* Tool descriptor & registry                                          */
/* ------------------------------------------------------------------ */

export interface ToolScopeSelector {
  factory?: string;
  line?: string;
  product?: string;
}

/** 工具查询参数映射到已确认调查范围的需求（由 ToolProxy 校验必须落在 ScopeInfo 内）。 */
export interface ApprovedScopeRequirement {
  factories?: readonly string[];
  lines?: readonly string[];
  products?: readonly string[];
  equipmentIds?: readonly string[];
  lotIds?: readonly string[];
  timeWindow?: { from?: string; to?: string };
}

export interface ToolEvidenceContext<TInput, TOutput> {
  params: TInput;
  output: TOutput;
  result: SourceHubToolResult;
  health: SourceHealth;
  limitations: string[];
}

export interface ToolDescriptor<TInput = unknown, TOutput = unknown> {
  id: string;
  description: string;
  risk: ToolRisk;
  sourceSystem: string;
  /** 允许执行的阶段；空数组代表任何阶段。 */
  allowedStages: readonly InvestigationStage[];
  requiresScopeConfirmed?: boolean;
  /** 来源 degraded 时是否仍允许执行（结果会降级为 partial 并附带限制说明）。 */
  allowDegraded?: boolean;
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  /** 单次调用超时覆盖；仍受策略 toolTimeoutSec 上限约束。 */
  timeoutMs?: number;
  /** 额外重试次数上限（仅瞬时错误 TIMEOUT / NETWORK 重试）；仍受策略 maxRetriesPerQuery 限制。 */
  maxRetries?: number;
  /** 参数级用户数据范围：例如 line / factory / product；返回的值必须落在用户 DataScope 内。 */
  scopeSelector?: (params: TInput, projection: CaseProjection) => ToolScopeSelector;
  /** 参数级已确认调查范围映射：范围确认后，返回的批次 / 设备 / 时间窗等必须落在已批准 ScopeInfo 内。 */
  dataScopeSelector?: (params: TInput, scope: ScopeInfo) => ApprovedScopeRequirement | null;
  /** 返回给 Runtime 的输出脱敏函数（Trace 不保存原始输出）。 */
  redact?: (output: TOutput) => unknown;
  /** 将经过 schema 校验的结构化输出转换为 Evidence 草稿；provenance 会被代理强制覆盖为 Source Hub 返回值。 */
  toEvidenceDrafts?: (context: ToolEvidenceContext<TInput, TOutput>) => EvidenceDraft[];
}

// 注册表需要擦除不同工具的泛型；每个 descriptor 在进入执行前都会重新做 schema 校验。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RegisteredToolDescriptor = ToolDescriptor<any, any>;

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredToolDescriptor>();

  register(descriptor: RegisteredToolDescriptor): this {
    if (this.tools.has(descriptor.id)) {
      throw new Error(`工具 ${descriptor.id} 已注册，不能重复注册。`);
    }
    this.tools.set(descriptor.id, descriptor);
    return this;
  }

  get(toolId: string): RegisteredToolDescriptor | undefined {
    return this.tools.get(toolId);
  }

  list(): RegisteredToolDescriptor[] {
    return [...this.tools.values()];
  }

  listReadOnly(): RegisteredToolDescriptor[] {
    return this.list().filter((tool) => tool.risk === 'read');
  }
}

/* ------------------------------------------------------------------ */
/* Invocation contract                                                 */
/* ------------------------------------------------------------------ */

export interface GuideGate {
  enabled: boolean;
  guideVersion?: string;
  /** 必填：Guide 必须显式列出允许的 toolId；空数组代表全部拒绝（fail closed）。 */
  allowedToolIds: readonly string[];
}

/** @deprecated 使用共享契约的 DataScope；该别名保留给调用方兼容。 */
export type UserDataScope = DataScope;

export interface WriteApprovalGrant {
  approvalId: string;
  toolId: string;
  caseId: string;
  approved: boolean;
  targetKey?: string;
  expiresAt?: string;
}

export interface ToolInvocationContext {
  projection: CaseProjection;
  runId: string;
  actor: Actor;
  userScope: DataScope;
  guide: GuideGate;
  permissionMode: PermissionMode;
  policy: RunPolicySnapshot;
  budget: RunBudget;
  sourceHealth: Record<string, SourceHealth>;
  /** 写 / 非只读动作的已批准上下文（P0 只读工具忽略）。 */
  writeApproval?: WriteApprovalGrant | null;
  /** 本次调用的目标对象标识，用于匹配写审批。 */
  targetKey?: string;
  requestId?: string;
}

export type ToolDecisionReason =
  | 'ALLOWED_READ_ONLY'
  | 'ALLOWED_APPROVED_NON_READ'
  | 'TOOL_NOT_FOUND'
  | 'GUIDE_DISABLED'
  | 'TOOL_NOT_IN_GUIDE'
  | 'OUT_OF_SCOPE'
  | 'CASE_TERMINATED'
  | 'RUN_PAUSED'
  | 'APPROVAL_PENDING'
  | 'STAGE_NOT_ALLOWED'
  | 'SCOPE_NOT_CONFIRMED'
  | 'SOURCE_UNAVAILABLE'
  | 'SOURCE_DEGRADED'
  | 'SOURCE_FRESHNESS_POLICY_MISSING'
  | 'INVALID_PARAMS'
  | 'PERMISSION_MODE_SAFE_READONLY'
  | 'WRITE_TOOL_DISABLED'
  | 'APPROVAL_REQUIRED'
  | 'BUDGET_EXHAUSTED';

export type ToolDecisionEffect = 'allow' | 'deny' | 'ask';

export interface ToolInvocationOutcome {
  toolId: string;
  outcome: ToolOutcome; // ok | partial | error | denied | ask
  decision: ToolDecisionEffect;
  reasonCode:
    | ToolDecisionReason
    | 'SOURCE_EXECUTION_FAILED'
    | 'RESULT_SCHEMA_INVALID'
    | 'EVIDENCE_DRAFT_INVALID'
    | 'RESULT_TIME_INVALID';
  message: string;
  requestId: string;
  redactedOutput?: unknown;
  evidenceDrafts?: EvidenceDraft[];
  latencyMs?: number;
  attempts?: number;
  errorCode?: string;
  traceEventIds?: string[];
  freshness?: { dataTime: string; ageSeconds: number; maxAgeMinutes: number | null; stale: boolean };
}

export interface ToolProxyDeps {
  registry: ToolRegistry;
  sourceHub: SourceHubPort;
  trace: TraceStore;
  now?: () => Date;
  /** 测试可注入 no-op sleep；生产使用真实退避。 */
  sleep?: (ms: number) => Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|token|authorization|cookie|credential|apikey|api_key)/i;

function sanitizeForTrace(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (value === null) return null;
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeForTrace(item, depth + 1));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      output[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[redacted]' : sanitizeForTrace(item, depth + 1);
    }
    return output;
  }
  return undefined;
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isSubset(required: readonly string[] | undefined, allowed: readonly string[]): boolean {
  if (!required || required.length === 0) return true;
  return required.every((item) => allowed.includes(item));
}

function withinApprovedScope(scope: ScopeInfo, requirement: ApprovedScopeRequirement): boolean {
  if (!isSubset(requirement.factories, scope.factories)) return false;
  if (!isSubset(requirement.lines, scope.lines)) return false;
  if (!isSubset(requirement.products, scope.products)) return false;
  if (!isSubset(requirement.equipmentIds, scope.equipmentIds)) return false;
  if (!isSubset(requirement.lotIds, scope.lotIds)) return false;
  if (requirement.timeWindow) {
    if (requirement.timeWindow.from && Date.parse(requirement.timeWindow.from) < Date.parse(scope.timeWindow.from)) {
      return false;
    }
    if (requirement.timeWindow.to && Date.parse(requirement.timeWindow.to) > Date.parse(scope.timeWindow.to)) {
      return false;
    }
  }
  return true;
}

function provenanceFromResult(result: SourceHubToolResult) {
  return {
    system: result.sourceSystem,
    sourceId: result.sourceId,
    queryId: result.queryId,
    recordIds: [...result.recordIds],
    observedAt: result.observedAt,
    ...(result.asOf ? { asOf: result.asOf } : {}),
    ...(result.units ? { units: result.units } : {}),
    ...(result.timezone ? { timezone: result.timezone } : {}),
    ...(result.sampleSize ? { sampleSize: result.sampleSize } : {}),
  };
}

interface NormalizedExecutionError {
  code: string;
  message: string;
  retryable: boolean;
}

function normalizeExecutionError(error: unknown): NormalizedExecutionError {
  if (error instanceof SourceHubExecutionError) {
    const retryable = error.retryable ?? (error.code === 'TIMEOUT' || error.code === 'NETWORK');
    return { code: error.code, message: error.message, retryable };
  }
  if (error instanceof Error) {
    return { code: 'SOURCE_ERROR', message: error.message, retryable: false };
  }
  return { code: 'SOURCE_ERROR', message: String(error), retryable: false };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, toolId: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new SourceHubExecutionError('TIMEOUT', `工具 ${toolId} 执行超时（${timeoutMs}ms）。`, true));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* ToolProxy                                                           */
/* ------------------------------------------------------------------ */

export class ToolProxy {
  private readonly registry: ToolRegistry;
  private readonly sourceHub: SourceHubPort;
  private readonly trace: TraceStore;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: ToolProxyDeps) {
    this.registry = deps.registry;
    this.sourceHub = deps.sourceHub;
    this.trace = deps.trace;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? realSleep;
  }

  /** Harness 用来生成默认 Guide 白名单（只接受已注册的只读工具）。 */
  getAllowedReadToolIds(): string[] {
    return this.registry.listReadOnly().map((tool) => tool.id);
  }

  private async appendTrace(
    context: ToolInvocationContext,
    input: {
      type: 'tool_requested' | 'tool_decision' | 'tool_result';
      actor: Actor;
      summary: string;
      payload: Record<string, unknown>;
    },
  ): Promise<string> {
    const event = await this.trace.append({
      caseId: context.projection.id,
      runId: context.runId,
      type: input.type,
      actor: input.actor,
      stage: context.projection.stage,
      summary: input.summary,
      payload: input.payload,
    });
    return event.id;
  }

  private async rejectDecision(
    request: { toolId: string; params: unknown },
    context: ToolInvocationContext,
    requestId: string,
    traceEventIds: string[],
    effect: 'deny' | 'ask',
    reasonCode: ToolDecisionReason,
    message: string,
  ): Promise<ToolInvocationOutcome> {
    const decisionId = await this.appendTrace(context, {
      type: 'tool_decision',
      actor: { role: 'harness', name: 'Harness' },
      summary: `${effect === 'deny' ? 'deny' : 'ask'} · ${request.toolId} · ${reasonCode}`,
      payload: {
        toolId: request.toolId,
        decision: effect,
        reasonCode,
        message,
        requestId,
      },
    });
    traceEventIds.push(decisionId);
    return {
      toolId: request.toolId,
      outcome: effect === 'deny' ? 'denied' : 'ask',
      decision: effect,
      reasonCode,
      message,
      requestId,
      traceEventIds,
    };
  }

  async invoke(
    request: { toolId: string; params: unknown },
    context: ToolInvocationContext,
  ): Promise<ToolInvocationOutcome> {
    const startedAt = this.now();
    const requestId = context.requestId ?? `REQ-${randomUUID()}`;
    const traceEventIds: string[] = [];

    // 0. 记录 tool_requested（参数先做脱敏摘要，敏感字段绝不进入 Trace）。
    const requestedId = await this.appendTrace(context, {
      type: 'tool_requested',
      actor: context.actor,
      summary: `请求工具 ${request.toolId}`,
      payload: {
        toolId: request.toolId,
        params: sanitizeForTrace(request.params),
        requestId,
      },
    });
    traceEventIds.push(requestedId);

    const { projection } = context;

    // 1. Guide 门禁 / 工具注册表
    const descriptor = this.registry.get(request.toolId);
    if (!descriptor) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'TOOL_NOT_FOUND', `工具 ${request.toolId} 未注册。`);
    }
    if (!context.guide.enabled) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'GUIDE_DISABLED', '当前 Run 未启用调查 Guide，工具调用被拒绝。');
    }
    if (context.guide.allowedToolIds && !context.guide.allowedToolIds.includes(request.toolId)) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'TOOL_NOT_IN_GUIDE', `当前 Guide 未授权工具 ${request.toolId}。`);
    }

    // 2. 用户 / 租户数据范围（案件级）
    if (!this.isWithinUserScope(context.userScope, {
      factory: projection.factory,
      line: projection.line,
      product: projection.product,
    })) {
      return this.rejectDecision(
        request,
        context,
        requestId,
        traceEventIds,
        'deny',
        'OUT_OF_SCOPE',
        `用户无权访问案件数据范围（${projection.factory} / ${projection.line} / ${projection.product}）。`,
      );
    }

    // 3. Case / 阶段约束
    if (projection.status === 'completed' || projection.status === 'cancelled') {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'CASE_TERMINATED', `案件已处于终态 ${projection.status}，不能执行工具。`);
    }
    if (projection.status === 'unlocated') {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'CASE_TERMINATED', '案件已标记为未定位，等待人工补充验证后另开 Run。');
    }
    if (
      Object.values(projection.approvals).some((approval) => approval.status === 'pending')
    ) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'APPROVAL_PENDING', '存在待人工审批事项，Run 已暂停，工具调用被暂挂。');
    }
    if (projection.paused) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'RUN_PAUSED', 'Run 已暂停，请恢复运行后再执行工具。');
    }
    if (descriptor.allowedStages.length > 0 && !descriptor.allowedStages.includes(projection.stage)) {
      return this.rejectDecision(
        request,
        context,
        requestId,
        traceEventIds,
        'deny',
        'STAGE_NOT_ALLOWED',
        `工具 ${descriptor.id} 不允许在阶段 ${projection.stage} 执行。`,
      );
    }
    if (descriptor.requiresScopeConfirmed && !projection.scope.confirmed) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'SCOPE_NOT_CONFIRMED', '调查范围尚未经人工确认，不能执行该工具。');
    }

    // 4. 来源激活与健康
    const rawHealth = context.sourceHealth[descriptor.sourceSystem];
    const parsedHealth = sourceHealthSchema.safeParse(rawHealth);
    if (!parsedHealth.success || parsedHealth.data.status === 'unavailable') {
      return this.rejectDecision(
        request,
        context,
        requestId,
        traceEventIds,
        'deny',
        'SOURCE_UNAVAILABLE',
        `数据源 ${descriptor.sourceSystem} 不可用或未激活。`,
      );
    }
    const health = parsedHealth.data;
    if (health.status === 'degraded' && !descriptor.allowDegraded) {
      return this.rejectDecision(
        request,
        context,
        requestId,
        traceEventIds,
        'deny',
        'SOURCE_DEGRADED',
        `数据源 ${descriptor.sourceSystem} 处于降级状态，当前工具未允许使用降级数据。`,
      );
    }

    // 4b. 新鲜度策略必须已为该来源配置（未配置 = fail closed，不能默认放行）
    const freshnessRule = context.policy.freshnessPolicy[descriptor.sourceSystem];
    if (!freshnessRule) {
      return this.rejectDecision(
        request,
        context,
        requestId,
        traceEventIds,
        'deny',
        'SOURCE_FRESHNESS_POLICY_MISSING',
        `来源 ${descriptor.sourceSystem} 未配置新鲜度策略，工具调用被拒绝。`,
      );
    }

    // 5. 参数 schema（参数错误绝不重试）
    const parsedParams = descriptor.inputSchema.safeParse(request.params);
    if (!parsedParams.success) {
      const detail = parsedParams.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'INVALID_PARAMS', `工具参数不合法：${detail}`);
    }

    // 5b. 参数级数据范围（如查询其他产线 / 工厂）
    if (descriptor.scopeSelector) {
      const selector = descriptor.scopeSelector(parsedParams.data, projection);
      if (!this.isWithinUserScope(context.userScope, selector)) {
        return this.rejectDecision(
          request,
          context,
          requestId,
          traceEventIds,
          'deny',
          'OUT_OF_SCOPE',
          `工具参数超出用户数据范围（${JSON.stringify(selector)}）。`,
        );
      }
    }

    // 5c. 已确认调查范围约束：范围确认后，查询参数映射的批次 / 设备 / 时间窗必须落在已批准 ScopeInfo 内
    if (projection.scope.confirmed && descriptor.dataScopeSelector) {
      const requirement = descriptor.dataScopeSelector(parsedParams.data, projection.scope);
      if (requirement && !withinApprovedScope(projection.scope, requirement)) {
        return this.rejectDecision(
          request,
          context,
          requestId,
          traceEventIds,
          'deny',
          'OUT_OF_SCOPE',
          `工具参数超出已确认调查范围（${JSON.stringify(requirement)} 不在已批准批次 / 设备 / 时间窗内）。`,
        );
      }
    }

    // 6. 权限模式 / 风险策略
    let allowedReason: ToolDecisionReason = 'ALLOWED_READ_ONLY';
    if (descriptor.risk !== 'read') {
      if (descriptor.risk === 'write' && context.policy.writeTools === 'disabled') {
        return this.rejectDecision(
          request,
          context,
          requestId,
          traceEventIds,
          'deny',
          'WRITE_TOOL_DISABLED',
          `写工具 ${descriptor.id} 已被策略禁用（writeTools=disabled）。`,
        );
      }
      if (context.permissionMode === 'safe') {
        return this.rejectDecision(
          request,
          context,
          requestId,
          traceEventIds,
          'deny',
          'PERMISSION_MODE_SAFE_READONLY',
          `当前权限模式 safe 只允许只读工具；${descriptor.id} 风险等级为 ${descriptor.risk}。`,
        );
      }
      const grant = context.writeApproval;
      const grantValid =
        Boolean(grant) &&
        grant?.approved === true &&
        grant.toolId === descriptor.id &&
        grant.caseId === projection.id &&
        (grant.targetKey === undefined ||
          context.targetKey === undefined ||
          grant.targetKey === context.targetKey) &&
        (grant.expiresAt === undefined || Date.parse(grant.expiresAt) > startedAt.getTime());
      if (!grantValid) {
        return this.rejectDecision(
          request,
          context,
          requestId,
          traceEventIds,
          'ask',
          'APPROVAL_REQUIRED',
          `工具 ${descriptor.id} 风险等级为 ${descriptor.risk}，需要人工批准后才能执行。`,
        );
      }
      allowedReason = 'ALLOWED_APPROVED_NON_READ';
    }

    // 7. 预算 / 频率守卫
    const budgetCheck = checkRunBudget(context.policy, context.budget, startedAt);
    if (!budgetCheck.ok) {
      return this.rejectDecision(request, context, requestId, traceEventIds, 'deny', 'BUDGET_EXHAUSTED', budgetCheck.message);
    }

    const allowDecisionId = await this.appendTrace(context, {
      type: 'tool_decision',
      actor: { role: 'harness', name: 'Harness' },
      summary: `allow · ${request.toolId} · ${allowedReason}`,
      payload: {
        toolId: request.toolId,
        decision: 'allow',
        reasonCode: allowedReason,
        risk: descriptor.risk,
        policyId: context.policy.policyId,
        requestId,
      },
    });
    traceEventIds.push(allowDecisionId);

    // 8. Source Hub 执行（总时限 deadline + 指数退避；仅 TIMEOUT / NETWORK 有限重试）
    const timeoutMs = Math.min(descriptor.timeoutMs ?? context.policy.toolTimeoutSec * 1000, context.policy.toolTimeoutSec * 1000);
    const deadlineMs = startedAt.getTime() + timeoutMs;
    const maxAttempts = 1 + Math.min(descriptor.maxRetries ?? 0, context.policy.maxRetriesPerQuery);
    let attempts = 0;
    let rawResult: SourceHubToolResult | null = null;
    let lastError: NormalizedExecutionError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingMs = deadlineMs - this.now().getTime();
      if (remainingMs <= 0) {
        lastError = {
          code: 'TIMEOUT',
          message: `工具 ${request.toolId} 超过总时限 ${timeoutMs}ms。`,
          retryable: false,
        };
        break;
      }
      attempts = attempt;
      try {
        const candidate = await withTimeout(
          Promise.resolve(
            this.sourceHub.execute(request.toolId, parsedParams.data, {
              caseId: projection.id,
              runId: context.runId,
              requestId,
              toolId: request.toolId,
              timeoutMs: remainingMs,
              actor: context.actor,
            }),
          ),
          remainingMs,
          request.toolId,
        );
        const parsedResult = sourceHubToolResultSchema.safeParse(candidate);
        if (!parsedResult.success) {
          throw new SourceHubExecutionError(
            'VALIDATION',
            `Source Hub 返回结果不符合契约：${parsedResult.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
            false,
          );
        }
        rawResult = parsedResult.data;
        break;
      } catch (error) {
        lastError = normalizeExecutionError(error);
        if (!lastError.retryable || attempt >= maxAttempts) break;
        const backoffMs =
          context.policy.retryBackoffMs[Math.min(attempt - 1, context.policy.retryBackoffMs.length - 1)] ?? 0;
        if (backoffMs > 0) await this.sleep(backoffMs);
      }
    }

    const latencyMs = Math.max(0, this.now().getTime() - startedAt.getTime());

    if (!rawResult) {
      const failure = lastError ?? { code: 'SOURCE_ERROR', message: '未知的数据源执行错误。', retryable: false };
      const resultDecisionId = await this.appendTrace(context, {
        type: 'tool_result',
        actor: { role: 'system', name: 'Source Hub' },
        summary: `${request.toolId} 执行失败：${failure.code}（尝试 ${attempts} 次）`,
        payload: {
          toolId: request.toolId,
          status: 'error',
          errorCode: failure.code,
          errorMessage: failure.message,
          attempts,
          latencyMs,
          requestId,
        },
      });
      traceEventIds.push(resultDecisionId);
      return {
        toolId: request.toolId,
        outcome: 'error',
        decision: 'allow',
        reasonCode: 'SOURCE_EXECUTION_FAILED',
        message: failure.message,
        requestId,
        errorCode: failure.code,
        attempts,
        latencyMs,
        traceEventIds,
      };
    }

    const finishWithResultError = async (
      reasonCode: 'SOURCE_EXECUTION_FAILED' | 'RESULT_SCHEMA_INVALID' | 'EVIDENCE_DRAFT_INVALID' | 'RESULT_TIME_INVALID',
      errorCode: string,
      message: string,
      extra: { partialReason?: string; status?: 'error' | 'partial' } = {},
    ): Promise<ToolInvocationOutcome> => {
      const eventId = await this.appendTrace(context, {
        type: 'tool_result',
        actor: { role: 'system', name: 'Source Hub' },
        summary: `${request.toolId} 未产生可用证据：${errorCode}`,
        payload: {
          toolId: request.toolId,
          status: extra.status ?? 'error',
          errorCode,
          errorMessage: message,
          ...(extra.partialReason ? { partialReason: extra.partialReason } : {}),
          attempts,
          latencyMs,
          requestId,
          evidenceDraftCount: 0,
        },
      });
      traceEventIds.push(eventId);
      return {
        toolId: request.toolId,
        outcome: 'error',
        decision: 'allow',
        reasonCode,
        message,
        requestId,
        errorCode,
        attempts,
        latencyMs,
        traceEventIds,
      };
    };

    if (rawResult.status === 'error') {
      return finishWithResultError(
        'SOURCE_EXECUTION_FAILED',
        'SOURCE_RETURNED_ERROR',
        rawResult.partialReason ?? `数据源 ${rawResult.sourceSystem} 返回错误结果。`,
      );
    }

    // 8b. 新鲜度：数据时间不得来自未来（超出容忍偏差）；超过 maxAge 时证据降级为 stale
    const dataTimeIso = rawResult.asOf ?? rawResult.observedAt;
    const dataTimeMs = Date.parse(dataTimeIso);
    const nowMs = this.now().getTime();
    if (dataTimeMs - nowMs > freshnessRule.maxFutureSkewSec * 1000) {
      return finishWithResultError(
        'RESULT_TIME_INVALID',
        'RESULT_TIME_INVALID',
        `数据时间 ${dataTimeIso} 晚于当前时间超过允许偏差 ${freshnessRule.maxFutureSkewSec}s。`,
      );
    }
    const ageSeconds = Math.max(0, Math.floor((nowMs - dataTimeMs) / 1000));
    const stale = freshnessRule.maxAgeMinutes !== null && ageSeconds > freshnessRule.maxAgeMinutes * 60;
    const freshness = {
      dataTime: dataTimeIso,
      ageSeconds,
      maxAgeMinutes: freshnessRule.maxAgeMinutes,
      stale,
    };

    // 9. 结果 schema + 脱敏
    const parsedOutput = descriptor.outputSchema.safeParse(rawResult.structured);
    if (!parsedOutput.success) {
      return finishWithResultError(
        'RESULT_SCHEMA_INVALID',
        'RESULT_SCHEMA_INVALID',
        `工具结果不符合输出契约：${parsedOutput.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
      );
    }

    const sourceStatus: 'ok' | 'partial' =
      rawResult.status === 'partial' || health.status === 'degraded' ? 'partial' : 'ok';
    const reportedStatus: 'ok' | 'partial' = sourceStatus === 'ok' && stale ? 'partial' : sourceStatus;
    const limitationNotes: string[] = [...(rawResult.limitations ?? [])];
    if (health.status === 'degraded') {
      limitationNotes.push(`数据源降级：${health.note ?? `${descriptor.sourceSystem} 处于 degraded 状态`}`);
    }
    if (sourceStatus === 'partial') {
      limitationNotes.push(`部分成功：${rawResult.partialReason ?? '数据源仅返回部分记录，缺失部分不得推断为无异常'}`);
    }
    if (stale) {
      limitationNotes.push(
        `数据已超过新鲜度阈值（${descriptor.sourceSystem} 最大允许 ${freshnessRule.maxAgeMinutes} 分钟，实际约 ${Math.floor(ageSeconds / 60)} 分钟），判定为 stale`,
      );
    }

    let redactedOutput: unknown;
    try {
      redactedOutput = descriptor.redact ? descriptor.redact(parsedOutput.data) : parsedOutput.data;
    } catch (error) {
      return finishWithResultError(
        'RESULT_SCHEMA_INVALID',
        'RESULT_REDACTION_FAILED',
        `工具结果脱敏失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // 10. Evidence 草稿统一注入可信 provenance、新鲜度状态与限制说明
    let evidenceDrafts: EvidenceDraft[] = [];
    if (reportedStatus === 'ok' || reportedStatus === 'partial') {
      const rawDrafts = descriptor.toEvidenceDrafts
        ? descriptor.toEvidenceDrafts({
            params: parsedParams.data,
            output: parsedOutput.data,
            result: rawResult,
            health,
            limitations: limitationNotes,
          })
        : [];
      const trustedProvenance = provenanceFromResult(rawResult);
      const validatedDrafts: EvidenceDraft[] = [];
      for (const draft of rawDrafts) {
        const candidate = {
          ...draft,
          ...(stale ? { status: 'stale' as const } : {}),
          provenance: trustedProvenance,
          limitations: uniqueStrings([...(draft.limitations ?? []), ...limitationNotes]),
        };
        const parsedDraft = evidenceDraftSchema.safeParse(candidate);
        if (!parsedDraft.success) {
          return finishWithResultError(
            'EVIDENCE_DRAFT_INVALID',
            'EVIDENCE_DRAFT_INVALID',
            `Evidence 草稿不符合契约：${parsedDraft.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
            { status: reportedStatus === 'partial' ? 'partial' : 'error' },
          );
        }
        validatedDrafts.push(parsedDraft.data);
      }
      evidenceDrafts = validatedDrafts;
    }

    // 11. 记录 tool_result（不保存原始输出，只保存状态、耗时与证据草稿数量）
    const resultEventId = await this.appendTrace(context, {
      type: 'tool_result',
      actor: { role: 'system', name: 'Source Hub' },
      summary:
        reportedStatus === 'ok'
          ? `${request.toolId} 成功返回，耗时 ${latencyMs}ms`
          : stale
            ? `${request.toolId} 数据已过期（stale），耗 ${latencyMs}ms；已限制证据状态`
            : `${request.toolId} 部分成功，已登记缺口说明（${rawResult.partialReason ?? 'partial'}）`,
      payload: {
        toolId: request.toolId,
        status: reportedStatus,
        sourceSystem: rawResult.sourceSystem,
        queryId: rawResult.queryId,
        recordCount: rawResult.recordIds.length,
        evidenceDraftCount: evidenceDrafts.length,
        attempts,
        latencyMs,
        requestId,
        rawPayloadStored: false,
        freshness,
        ...(sourceStatus === 'partial' && rawResult.partialReason
          ? { partialReason: rawResult.partialReason }
          : {}),
      },
    });
    traceEventIds.push(resultEventId);

    return {
      toolId: request.toolId,
      outcome: reportedStatus,
      decision: 'allow',
      reasonCode: allowedReason,
      message:
        reportedStatus === 'ok'
          ? '执行成功。'
          : stale
            ? '数据超过新鲜度阈值：Evidence 判定为 stale，已写入限制与 Trace。'
            : '部分成功：缺口已写入 Evidence 限制与 Trace。',
      requestId,
      redactedOutput,
      evidenceDrafts,
      latencyMs,
      attempts,
      traceEventIds,
      freshness,
    };
  }

  private isWithinUserScope(userScope: DataScope, selector: ToolScopeSelector): boolean {
    if (userScope.allowAll) return true;
    if (userScope.factories && selector.factory !== undefined && !userScope.factories.includes(selector.factory)) {
      return false;
    }
    if (userScope.lines && selector.line !== undefined && !userScope.lines.includes(selector.line)) {
      return false;
    }
    if (userScope.products && selector.product !== undefined && !userScope.products.includes(selector.product)) {
      return false;
    }
    return true;
  }
}

/** 描述符常用 evidence kind 重新导出，避免调用方到处 import shared。 */
export type { EvidenceKind };
