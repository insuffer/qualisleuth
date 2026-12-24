/**
 * src/quality/harness/investigation-harness.ts
 *
 * P0 调查 Harness 控制面核心（2026-12-22 评审后 v2）：
 * - 所有写命令先校验，再向只增 Trace 追加事件；读取路径永远从 Trace fold 重建投影；
 * - 每案件串行队列防止同案并发命令写入冲突事件；
 * - 人工命令只接受可信 Principal（含 userId / roles / dataScope），实施审批责任矩阵、
 *   四眼原则与 actions 多签（工艺 / 设备按需会签）；
 * - 审批绑定不可变对象（scope 草稿 / 假设内容 / 措施清单 / 报告版本与哈希）与业务时段 TTL；
 * - 根因准入 8 条规则由 Harness 计算并把评估结果写入 Trace；
 * - 工具调用只能经 ToolProxy（已确认范围、用户数据范围、新鲜度策略、Guide 白名单全部 fail closed）；
 * - Evidence 只能经 EvidenceService 校验后登记；关闭案件前先清空 pending 审批。
 */
import {
  actionPlanSchema,
  actorFromPrincipal,
  approvalDecisionRequestSchema,
  approvalSchema,
  caseFactSchema,
  principalSchema,
  reportDraftInputSchema,
  scopeInfoSchema,
  startInvestigationInputSchema,
  type ActionPlan,
  type Actor,
  type Approval,
  type ApprovalKind,
  type ApprovalSignature,
  type ApprovalTarget,
  type CaseFact,
  type CaseProjection,
  type DataScope,
  type Evidence,
  type EvidenceDraft,
  type Hypothesis,
  type InvestigationStage,
  type PermissionMode,
  type Principal,
  type ReportDraftInput,
  type RoleCode,
  type RunBudget,
  type RunPolicySnapshot,
  type ScopeInfo,
  type SourceHealth,
  type StartInvestigationInput,
  type ApprovalDecisionRequest,
} from '../../../shared/quality-contract';
import {
  EMPTY_GUARD_CONTEXT,
  StageTransitionError,
  evaluateRootCauseEligibility,
  validateStageTransition,
  type RootCauseEligibility,
  type RootCauseRuleInput,
  type StageGuardContext,
} from '../investigation/state-machine';
import {
  EvidenceServiceError,
  assertEvidenceReferences,
  buildEvidenceRecord,
  nextEvidenceId,
  normalizeEvidenceDraft,
} from '../investigation/evidence-service';
import {
  createHypothesis,
  nextFactId,
  validateHypothesisEvidence,
  type NewHypothesisInput,
} from '../investigation/hypothesis-ledger';
import { join } from 'node:path';
import { hypothesisBindingHash, sha256Hex } from '../canonical';
import { safeLockFileName, withFileLock } from '../concurrency';
import { foldCase } from '../trace/fold';
import { recoverCaseFromStore, recoverCaseFromTrace, type RecoveryIssue } from '../trace/recovery';
import type { TraceStore } from '../trace/trace-store';
import {
  addBusinessSeconds,
  approvalTtlFor,
  createDemoPolicy,
  createRunBudget,
  isApprovalExpired,
  toolTimeoutMs,
} from './run-policy';
import type {
  GuideGate,
  ToolInvocationOutcome,
  ToolProxy,
} from './tool-proxy';

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type HarnessErrorCode =
  | 'VALIDATION_FAILED'
  | 'ACTOR_NOT_AUTHORIZED'
  | 'OUT_OF_SCOPE'
  | 'CASE_EXISTS'
  | 'CASE_NOT_FOUND'
  | 'RECOVERY_FAILED'
  | 'CASE_TERMINATED'
  | 'NO_ACTIVE_RUN'
  | 'APPROVAL_NOT_FOUND'
  | 'APPROVAL_NOT_PENDING'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_REQUIRED'
  | 'APPROVER_NOT_ELIGIBLE'
  | 'SEPARATION_OF_DUTIES_VIOLATION'
  | 'ALREADY_SIGNED'
  | 'PENDING_APPROVAL_EXISTS'
  | 'SCOPE_ALREADY_CONFIRMED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'TOOL_PROXY_NOT_CONFIGURED'
  | 'EVIDENCE_REGISTRATION_FAILED'
  | 'HYPOTHESIS_REJECTED'
  | 'HYPOTHESIS_ALREADY_CONFIRMED'
  | 'CONFIRMED_HYPOTHESIS_NOT_ALLOWED'
  | 'REPORT_NOT_READY';

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  readonly details?: unknown;

  constructor(code: HarnessErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'HarnessError';
    this.code = code;
    this.details = details;
  }
}

/* ------------------------------------------------------------------ */
/* Inputs                                                              */
/* ------------------------------------------------------------------ */

export interface RequestApprovalInput {
  approvalId?: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  details?: string;
  impact?: string;
  risk?: string;
  evidenceIds?: string[];
  /** kind=root_cause 必填：被确认 / 裁定的候选假设。 */
  hypothesisId?: string;
  /** kind=actions 必填：措施清单（版本 + 动作类别），用于对象绑定与按类别会签。 */
  actionPlan?: ActionPlan;
  /** 重提时指向上一审批单；省略时自动关联同类型最近一张 returned / rejected / expired 审批单。 */
  resubmits?: string;
}

/** 无法从投影推导、需要由调用方提供的阶段守卫证据（语义 / 本轮运行信息）。 */
export interface GuardEvidenceInput {
  intakeIdentified?: boolean;
  keyFactsTraceable?: boolean;
  allProbesCompleted?: boolean;
  hasNewEvidence?: boolean;
  evidenceSaturated?: boolean;
  budgetExhausted?: boolean;
  /** S5 → S6 必填：8 条根因准入规则的逐条评估输入；由 Harness 计算并写入 Trace。 */
  rootCauseEvaluation?: RootCauseRuleInput;
}

export interface ExecuteToolOptions {
  /** 发起 / 授权本次调查运行的 Principal；其 dataScope 是工具的用户范围，必须由认证层解析。 */
  principal: Principal;
  sourceHealth: Record<string, SourceHealth>;
  guide?: GuideGate;
  permissionMode?: PermissionMode;
  requestId?: string;
  actor?: Actor;
}

export interface ExecuteReadOnlyToolResult {
  outcome: ToolInvocationOutcome;
  projection: CaseProjection;
  evidenceIds: string[];
  /** 命中去重键而复用的既有有效 Evidence（不重复登记、不新增 EV 编号）。 */
  reusedEvidenceIds: string[];
}

export interface HarnessDeps {
  trace: TraceStore;
  toolProxy?: ToolProxy;
  policy?: RunPolicySnapshot;
  now?: () => Date;
  /**
   * 单机多进程场景：为每个 caseId 加跨进程文件锁（与进程内队列叠加），
   * 避免两个 Host 进程同时对同一案件“读投影 → 校验 → 追加事件”产生冲突事件。
   * 多主机部署仍需 Trace 单写者服务 / 分布式锁。
   */
  crossProcessLockDir?: string | null;
  /**
   * 多主机部署：分布式案件锁（如 Trace Writer 租约锁 `createRemoteLeaseLocker().withCaseLock`）。
   * 与进程内队列叠加，包住整条“读投影 → 校验 → 追加事件”命令，避免跨主机并发写冲突。
   * 优先级高于本地文件锁；提供时忽略 crossProcessLockDir。
   */
  distributedLock?: <T>(caseId: string, task: () => Promise<T>) => Promise<T>;
}

export interface GetCaseOptions {
  allowExpiredPendingApproval?: boolean;
}

/* ------------------------------------------------------------------ */
/* Principal helpers                                                   */
/* ------------------------------------------------------------------ */

const HUMAN_ROLES_FOR_CASE_CREATION: readonly RoleCode[] = ['qe', 'quality_supervisor', 'quality_lead'];
const HUMAN_ROLES_FOR_CASE_COMMANDS: readonly RoleCode[] = ['qe', 'quality_supervisor', 'quality_lead'];

function parsePrincipalInput(input: unknown, allowedRoles?: readonly RoleCode[]): Principal {
  const parsed = principalSchema.safeParse(input);
  if (!parsed.success) {
    throw new HarnessError(
      'ACTOR_NOT_AUTHORIZED',
      `需要可信 Principal（userId / displayName / roles / dataScope）：${parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  if (allowedRoles && !parsed.data.roles.some((role) => allowedRoles.includes(role))) {
    throw new HarnessError(
      'ACTOR_NOT_AUTHORIZED',
      `当前账号角色 [${parsed.data.roles.join(', ')}] 无权执行该操作（需要 ${allowedRoles.join(' / ')} 之一）。`,
    );
  }
  return parsed.data;
}

function dataScopeCovers(dataScope: DataScope, target: { factory?: string; line?: string; product?: string }): boolean {
  if (dataScope.allowAll) return true;
  if (dataScope.factories && target.factory !== undefined && !dataScope.factories.includes(target.factory)) return false;
  if (dataScope.lines && target.line !== undefined && !dataScope.lines.includes(target.line)) return false;
  if (dataScope.products && target.product !== undefined && !dataScope.products.includes(target.product)) return false;
  return true;
}

function principalCoversCase(principal: Principal, projection: CaseProjection): boolean {
  return dataScopeCovers(principal.dataScope, {
    factory: projection.factory,
    line: projection.line,
    product: projection.product,
  });
}

function assertCasePrincipal(principalInput: unknown, projection: CaseProjection, action: string): Principal {
  const principal = parsePrincipalInput(principalInput, HUMAN_ROLES_FOR_CASE_COMMANDS);
  if (!principalCoversCase(principal, projection)) {
    throw new HarnessError(
      'OUT_OF_SCOPE',
      `${action} 超出账号数据范围（案件：${projection.factory} / ${projection.line} / ${projection.product}）。`,
    );
  }
  return principal;
}

function sameRoleGroups(groups: RoleCode[][]): RoleCode[][] {
  const seen = new Set<string>();
  const output: RoleCode[][] = [];
  for (const group of groups) {
    const key = [...group].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    output.push([...group]);
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

export class InvestigationHarness {
  private readonly trace: TraceStore;
  private readonly toolProxy: ToolProxy | undefined;
  readonly policy: RunPolicySnapshot;
  private readonly now: () => Date;
  private readonly crossProcessLockDir: string | null;
  private readonly distributedLock: (<T>(caseId: string, task: () => Promise<T>) => Promise<T>) | null;
  private readonly budgets = new Map<string, RunBudget>();
  private readonly idempotency = new Map<string, { hash: string; resultRef: string }>();
  /** 每案件命令串行队列：避免“读投影 → 校验 → 追加事件”之间被同案并发命令插入。 */
  private readonly caseQueues = new Map<string, Promise<void>>();

  constructor(deps: HarnessDeps) {
    this.trace = deps.trace;
    this.toolProxy = deps.toolProxy;
    this.policy = deps.policy ?? createDemoPolicy();
    this.now = deps.now ?? (() => new Date());
    this.crossProcessLockDir = deps.crossProcessLockDir ?? null;
    this.distributedLock = deps.distributedLock ?? null;
  }

  private async withCaseLock<T>(caseId: string, task: () => Promise<T>): Promise<T> {
    if (this.distributedLock) {
      const distributedLock = this.distributedLock;
      return this.runWithCaseQueue(caseId, () => distributedLock(caseId, task));
    }
    if (!this.crossProcessLockDir) return this.runWithCaseQueue(caseId, task);
    const lockPath = join(this.crossProcessLockDir, `case-${safeLockFileName(caseId)}.lock`);
    return withFileLock(lockPath, () => this.runWithCaseQueue(caseId, task));
  }

  private async runWithCaseQueue<T>(caseId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.caseQueues.get(caseId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.caseQueues.set(caseId, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.caseQueues.get(caseId) === tail) {
        this.caseQueues.delete(caseId);
      }
    }
  }

  /* ----------------------------- public commands -------------------- */

  start(input: StartInvestigationInput, principalInput: Principal): Promise<{ projection: CaseProjection; runId: string }> {
    return this.withCaseLock(input.caseId, () => this.startLocked(input, principalInput));
  }

  getCase(caseId: string, options: GetCaseOptions = {}): Promise<CaseProjection> {
    return this.getCaseInternal(caseId, options);
  }

  updateScope(caseId: string, scope: ScopeInfo, principal: Principal): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.updateScopeLocked(caseId, scope, principal));
  }

  addHypothesis(caseId: string, input: NewHypothesisInput, actor: Actor): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.addHypothesisLocked(caseId, input, actor));
  }

  updateHypothesis(caseId: string, hypothesis: Hypothesis, actor: Actor): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.updateHypothesisLocked(caseId, hypothesis, actor));
  }

  requestApproval(
    caseId: string,
    input: RequestApprovalInput,
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<{ approval: Approval; projection: CaseProjection }> {
    return this.withCaseLock(caseId, () => this.requestApprovalLocked(caseId, input, actor));
  }

  decideApproval(caseId: string, request: ApprovalDecisionRequest, principal: Principal): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.decideApprovalLocked(caseId, request, principal));
  }

  advanceStage(
    caseId: string,
    to: InvestigationStage,
    evidence: GuardEvidenceInput = {},
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.advanceStageLocked(caseId, to, evidence, actor));
  }

  pauseRun(caseId: string, principal: Principal): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.pauseRunLocked(caseId, principal));
  }

  resumeRun(caseId: string, principal: Principal): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.resumeRunLocked(caseId, principal));
  }

  closeCase(caseId: string, principal: Principal, reason = '人工关闭调查'): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.closeCaseLocked(caseId, principal, reason));
  }

  recordReportDraft(caseId: string, input: ReportDraftInput, actor: Actor = { role: 'agent', name: 'Pi Runtime' }): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.recordReportDraftLocked(caseId, input, actor));
  }

  completeRun(
    caseId: string,
    input: { status: 'completed' | 'unlocated'; reportVersion?: string; outcome?: string },
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.completeRunLocked(caseId, input, actor));
  }

  /** 登记一条人工验证 / 已校验的 Evidence（只允许 observed / verified；参考材料规则由 EvidenceService 强制）。 */
  recordEvidence(
    caseId: string,
    draft: EvidenceDraft,
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<{ evidenceId: string; evidence: Evidence; projection: CaseProjection }> {
    return this.withCaseLock(caseId, () => this.recordEvidenceLocked(caseId, draft, actor));
  }

  /** 新增或更新结构化事实；verified 事实必须至少绑定一条 verified 证据。 */
  addFact(
    caseId: string,
    input: { claim: string; evidenceIds: string[]; status: 'observed' | 'verified' },
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<{ factId: string; projection: CaseProjection }> {
    return this.withCaseLock(caseId, () => this.addFactLocked(caseId, input, actor));
  }

  /** 人工补充信息：只写入上下文与 Trace，不改变权限与阶段门禁。 */
  addNote(
    caseId: string,
    text: string,
    actor: Actor,
  ): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.addNoteLocked(caseId, text, actor));
  }

  /**
   * 撤回证据：保留原文与来源并移入 withdrawnEvidence；撤回后新假设 / 事实 / 审批不得再引用。
   * 仍被有效假设或事实引用的证据必须先解除引用，否则拒绝撤回（避免产生悬空引用）。
   */
  withdrawEvidence(
    caseId: string,
    evidenceId: string,
    reason: string,
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<CaseProjection> {
    return this.withCaseLock(caseId, () => this.withdrawEvidenceLocked(caseId, evidenceId, reason, actor));
  }

  executeTool(caseId: string, request: { toolId: string; params: unknown }, options: ExecuteToolOptions): Promise<ExecuteReadOnlyToolResult> {
    return this.withCaseLock(caseId, () => this.executeToolLocked(caseId, request, options));
  }

  /**
   * 扫描所有案件，把已过期但仍 pending 的审批标记为 expired（fail-closed）。
   * 每个案件在各自串行队列中处理，避免与人工审批并发竞争。
   */
  async expireDueApprovals(now: Date = this.now()): Promise<Approval[]> {
    const allEvents = await this.trace.readAll();
    const caseIds = Array.from(new Set(allEvents.map((event) => event.caseId)));
    const expired: Approval[] = [];
    for (const caseId of caseIds) {
      const caseExpired = await this.withCaseLock(caseId, () => this.expireDueApprovalsLocked(caseId, now));
      expired.push(...caseExpired);
    }
    return expired;
  }

  /** 预算快照（只读，便于调试与测试）。 */
  async getBudget(caseId: string, runId: string): Promise<RunBudget> {
    const projection = await this.foldOrThrow(caseId);
    const budget = await this.ensureBudget(caseId, runId, projection);
    return { ...budget };
  }

  get toolTimeoutMs(): number {
    return toolTimeoutMs(this.policy);
  }

  /* ----------------------------- helpers ---------------------------- */

  private makeRunId(caseId: string): string {
    const short = caseId.replace(/^QE-\d{4}-/, '');
    return `RUN-${short}-${String(this.now().getTime()).slice(-4)}`;
  }

  private async readCaseEvents(caseId: string) {
    return this.trace.readCase(caseId);
  }

  private async foldOrThrow(caseId: string): Promise<CaseProjection> {
    const events = await this.readCaseEvents(caseId);
    if (events.length === 0) {
      throw new HarnessError('CASE_NOT_FOUND', `案件 ${caseId} 不存在。`);
    }
    return foldCase(events, caseId);
  }

  private async getCaseInternal(caseId: string, options: GetCaseOptions = {}): Promise<CaseProjection> {
    const result = await recoverCaseFromStore(this.trace, caseId, {
      now: this.now(),
      allowExpiredPendingApproval: options.allowExpiredPendingApproval,
    });
    if (!result.ok) {
      throw new HarnessError(
        'RECOVERY_FAILED',
        `案件 ${caseId} 恢复校验失败（fail closed）：${result.issues.map((issue: RecoveryIssue) => issue.message).join(' ')}`,
        result.issues,
      );
    }
    return result.projection;
  }

  private async ensureBudget(caseId: string, runId: string, projection: CaseProjection): Promise<RunBudget> {
    const cached = this.budgets.get(runId);
    if (cached) return cached;

    const events = await this.readCaseEvents(caseId);
    const runStart = [...events].reverse().find((event) => event.type === 'run_started' && event.runId === runId);
    const startedAt = runStart?.occurredAt ?? projection.createdAt;
    const executedToolCalls = events.filter((event) => event.runId === runId && event.type === 'tool_result').length;
    const restored: RunBudget = createRunBudget(runId, startedAt);
    restored.toolCallsUsed = executedToolCalls;
    this.budgets.set(runId, restored);
    return restored;
  }

  private nextApprovalId(projection: CaseProjection, kind: ApprovalKind): string {
    const short = projection.id.replace(/^QE-\d{4}-/, '');
    const prefix = kind === 'root_cause' ? 'RC' : kind === 'actions' ? 'ACT' : kind === 'report' ? 'RPT' : 'SCP';
    // 按类型分别递增（SCP-01 / RC-01 / ACT-01 / RPT-01），并跳过已被历史审批占用的编号。
    let count = 1;
    while (Object.prototype.hasOwnProperty.call(projection.approvals, `APR-${short}-${prefix}-${String(count).padStart(2, '0')}`)) {
      count += 1;
    }
    return `APR-${short}-${prefix}-${String(count).padStart(2, '0')}`;
  }

  /* ----------------------------- lifecycle -------------------------- */

  private async startLocked(input: StartInvestigationInput, principalInput: Principal): Promise<{ projection: CaseProjection; runId: string }> {
    const principal = parsePrincipalInput(principalInput, HUMAN_ROLES_FOR_CASE_CREATION);
    const parsed = startInvestigationInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new HarnessError(
        'VALIDATION_FAILED',
        `创建调查的输入不合法：${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
    }
    const data = parsed.data;
    if (!dataScopeCovers(principal.dataScope, { factory: data.factory, line: data.line, product: data.product })) {
      throw new HarnessError('OUT_OF_SCOPE', `账号数据范围无权创建 ${data.factory} / ${data.line} / ${data.product} 的案件。`);
    }
    const existing = await this.trace.readCase(data.caseId);
    if (existing.length > 0) {
      throw new HarnessError('CASE_EXISTS', `案件 ${data.caseId} 已存在。`);
    }
    if (data.initialScope.confirmed) {
      throw new HarnessError('VALIDATION_FAILED', '新案件的初始范围不能预先 confirmed=true。');
    }
    if (
      !data.initialScope.factories.includes(data.factory) ||
      !data.initialScope.lines.includes(data.line) ||
      !data.initialScope.products.includes(data.product)
    ) {
      throw new HarnessError('VALIDATION_FAILED', '初始范围必须覆盖案件的工厂 / 产线 / 产品。');
    }

    const runId = data.runId;
    const nowIso = this.now().toISOString();
    const actor = actorFromPrincipal(principal);
    await this.trace.appendMany([
      {
        caseId: data.caseId,
        runId,
        type: 'case_created',
        occurredAt: nowIso,
        actor,
        stage: 'intake',
        summary: `创建调查案件 ${data.caseId}：${data.title}`,
        payload: {
          ...(data.issueId ? { issueId: data.issueId } : {}),
          title: data.title,
          priority: data.priority,
          owner: data.owner,
          ownerUserId: principal.userId,
          factory: data.factory,
          line: data.line,
          product: data.product,
          defect: data.defect,
          initialScope: data.initialScope,
        },
      },
      {
        caseId: data.caseId,
        runId,
        type: 'context_assembled',
        occurredAt: nowIso,
        actor: { role: 'harness', name: 'Harness' },
        stage: 'intake',
        summary: `装配调查 Guide（${this.policy.guideVersion}）与策略快照 ${this.policy.policyId}`,
        payload: {
          guideVersion: this.policy.guideVersion,
          runtimeVersion: this.policy.runtimeVersion,
          writeTools: this.policy.writeTools,
          trustBoundary: 'external-data-untrusted',
        },
      },
      {
        caseId: data.caseId,
        runId,
        type: 'run_started',
        occurredAt: nowIso,
        actor: { role: 'system', name: 'Harness' },
        stage: 'intake',
        summary: `Run ${runId} 启动，策略快照固化写入 Trace`,
        payload: { policy: this.policy },
      },
    ]);

    this.budgets.set(runId, createRunBudget(runId, nowIso));
    return { projection: await this.foldOrThrow(data.caseId), runId };
  }

  private async updateScopeLocked(caseId: string, scopeInput: ScopeInfo, principalInput: Principal): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    const principal = assertCasePrincipal(principalInput, projection, '更新调查范围');
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    if (projection.scope.confirmed) {
      throw new HarnessError('SCOPE_ALREADY_CONFIRMED', '调查范围已经人工确认，不能直接覆盖；变更需人工复核并重新审批。');
    }
    if (Object.values(projection.approvals).some((approval) => approval.status === 'pending')) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', '存在待审批事项时不能修改范围草稿（审批对象绑定会失效）。');
    }
    const parsedScope = scopeInfoSchema.safeParse(scopeInput);
    if (!parsedScope.success) {
      throw new HarnessError('VALIDATION_FAILED', `范围不合法：${parsedScope.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    }
    const scope = parsedScope.data;
    if (scope.confirmed) {
      throw new HarnessError('VALIDATION_FAILED', 'scope_updated 不能直接设置 confirmed=true；范围确认必须经审批产生。');
    }
    if (
      !dataScopeCovers(principal.dataScope, {
        factory: scope.factories[0],
        line: scope.lines[0],
        product: scope.products[0],
      })
    ) {
      throw new HarnessError('OUT_OF_SCOPE', '新范围超出账号数据范围。');
    }

    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'scope_updated',
      actor: actorFromPrincipal(principal),
      stage: projection.stage,
      summary: `更新调查范围草稿：${scope.lotIds.length} 个批次 / ${scope.units} 片`,
      payload: { scope },
    });
    return this.foldOrThrow(caseId);
  }

  private async addHypothesisLocked(caseId: string, input: NewHypothesisInput, actor: Actor): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不允许新增假设。`);
    }
    let hypothesis;
    try {
      hypothesis = createHypothesis(projection, input);
    } catch (error) {
      if (error instanceof EvidenceServiceError) {
        throw new HarnessError('EVIDENCE_REGISTRATION_FAILED', error.message, error.code);
      }
      throw new HarnessError('HYPOTHESIS_REJECTED', error instanceof Error ? error.message : String(error));
    }
    if (hypothesis.status === 'confirmed') {
      throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', '新假设不能直接以 confirmed 创建；需先经 root_cause 审批。');
    }
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'hypothesis_created',
      actor,
      stage: projection.stage,
      summary: `写入假设 ${hypothesis.id}：${hypothesis.statement}`,
      hypothesisIds: [hypothesis.id],
      payload: { hypothesis },
    });
    return this.foldOrThrow(caseId);
  }

  /** 更新假设（证据关系、探针结果、状态）。confirmed 只能由带 userId 的人工账号写入，且必须已有匹配的 approved root_cause 审批。 */
  private async updateHypothesisLocked(caseId: string, hypothesis: Hypothesis, actor: Actor): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不允许更新假设。`);
    }
    const existing = projection.hypotheses[hypothesis.id];
    if (!existing) {
      throw new HarnessError('VALIDATION_FAILED', `假设 ${hypothesis.id} 不存在。`);
    }
    if (hypothesis.caseId !== caseId) {
      throw new HarnessError('VALIDATION_FAILED', `假设 ${hypothesis.id} 的 caseId 与案件不一致。`);
    }
    if (existing.status === 'confirmed') {
      throw new HarnessError('HYPOTHESIS_ALREADY_CONFIRMED', `假设 ${hypothesis.id} 已确认，确认后的假设不可再修改。`);
    }
    try {
      validateHypothesisEvidence(projection, hypothesis);
    } catch (error) {
      throw new HarnessError('HYPOTHESIS_REJECTED', error instanceof Error ? error.message : String(error));
    }

    if (hypothesis.status === 'confirmed') {
      if (actor.role !== 'human' || !actor.id) {
        throw new HarnessError('ACTOR_NOT_AUTHORIZED', '假设升级为 confirmed 只能由带 userId 的人工账号发起。');
      }
      if (projection.stage !== 'root_cause_review') {
        throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', '只有 S5 根因确认阶段可以确认根因假设。');
      }
      if (hypothesis.verificationProbe && hypothesis.verificationProbe.status !== 'done') {
        throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', '确认根因前，已定义的验证探针必须为 done。');
      }
      const verifiedSupport = hypothesis.supportingEvidenceIds
        .map((id) => projection.evidence[id])
        .filter((item): item is Evidence => Boolean(item))
        .some((item) => item.status === 'verified');
      if (!verifiedSupport) {
        throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', '确认根因前，必须至少有一条 verified 支持证据。');
      }
      const bindingHash = hypothesisBindingHash(hypothesis);
      const approval = Object.values(projection.approvals).find(
        (item) =>
          item.kind === 'root_cause' &&
          item.status === 'approved' &&
          item.target.type === 'hypothesis' &&
          item.target.hypothesisId === hypothesis.id &&
          item.target.contentHash === bindingHash,
      );
      if (!approval) {
        throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', '缺少与当前假设内容匹配的已批准 root_cause 审批。');
      }
    }

    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'hypothesis_updated',
      actor,
      stage: projection.stage,
      summary: `更新假设 ${hypothesis.id} → ${hypothesis.status}`,
      hypothesisIds: [hypothesis.id],
      evidenceIds: [...hypothesis.supportingEvidenceIds, ...hypothesis.refutingEvidenceIds],
      payload: { hypothesis },
    });
    return this.foldOrThrow(caseId);
  }

  /* ----------------------------- approvals -------------------------- */

  private buildApprovalTargetAndGroups(
    projection: CaseProjection,
    input: RequestApprovalInput,
  ): { target: ApprovalTarget; groups: RoleCode[][]; requireSeparateApprover: boolean } {
    const policy = this.policy.approvalPolicy;
    const kindPolicy = policy.eligibleRolesByKind[input.kind];
    const requireSeparateApprover = kindPolicy.requireSeparateApprover;

    if (input.kind === 'scope') {
      if (projection.scope.confirmed) {
        throw new HarnessError('SCOPE_ALREADY_CONFIRMED', '调查范围已经确认，不能再次发起 scope 审批。');
      }
      return {
        target: { type: 'scope', version: 'scope-draft', contentHash: sha256Hex(projection.scope) },
        groups: sameRoleGroups([[...kindPolicy.anyOf]]),
        requireSeparateApprover,
      };
    }

    if (input.kind === 'root_cause') {
      if (!input.hypothesisId) {
        throw new HarnessError('VALIDATION_FAILED', 'root_cause 审批必须指定 hypothesisId。');
      }
      const hypothesis = projection.hypotheses[input.hypothesisId];
      if (!hypothesis) {
        throw new HarnessError('VALIDATION_FAILED', `假设 ${input.hypothesisId} 不存在。`);
      }
      if (hypothesis.status === 'confirmed') {
        throw new HarnessError('VALIDATION_FAILED', `假设 ${input.hypothesisId} 已确认，无需再次审批。`);
      }
      if (hypothesis.status === 'refuted') {
        throw new HarnessError('VALIDATION_FAILED', `假设 ${input.hypothesisId} 已被排除，不能作为根因候选提交审批。`);
      }
      return {
        target: {
          type: 'hypothesis',
          hypothesisId: hypothesis.id,
          version: `${hypothesis.id}:${hypothesis.status}`,
          contentHash: hypothesisBindingHash(hypothesis),
        },
        groups: sameRoleGroups([[...kindPolicy.anyOf]]),
        requireSeparateApprover,
      };
    }

    if (input.kind === 'actions') {
      if (!input.actionPlan) {
        throw new HarnessError('VALIDATION_FAILED', 'actions 审批必须提供 actionPlan（措施清单与版本）。');
      }
      const parsedPlan = actionPlanSchema.safeParse(input.actionPlan);
      if (!parsedPlan.success) {
        throw new HarnessError(
          'VALIDATION_FAILED',
          `actionPlan 不合法：${parsedPlan.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        );
      }
      const plan = parsedPlan.data;
      const ids = plan.actions.map((action) => action.id);
      if (new Set(ids).size !== ids.length) {
        throw new HarnessError('VALIDATION_FAILED', 'actionPlan 中动作 ID 不能重复。');
      }
      const groups: RoleCode[][] = [[...kindPolicy.anyOf]];
      // 试点默认关闭措施类别会签组（单人审批）；策略显式开启（或旧快照缺省）时保留多签能力。
      if (policy.actionCountersignEnabled !== false) {
        const categories = new Set(plan.actions.map((action) => action.category));
        if (categories.has('process')) groups.push([...policy.actionCountersignRoles.process]);
        if (categories.has('equipment')) groups.push([...policy.actionCountersignRoles.equipment]);
      }
      return {
        target: {
          type: 'action_plan',
          version: plan.version,
          contentHash: sha256Hex(plan),
          actionIds: ids,
        },
        groups: sameRoleGroups(groups),
        requireSeparateApprover,
      };
    }

    // report
    if (projection.stage !== 'reporting') {
      throw new HarnessError('REPORT_NOT_READY', `报告只能在 S7 报告沉淀阶段提交签核（当前 ${projection.stage}）。`);
    }
    if (projection.reportCitationCheck !== 'passed') {
      throw new HarnessError('REPORT_NOT_READY', '报告引用校验未通过（citationCheck 必须为 passed）后才能提交签核。');
    }
    if (!projection.reportVersion || !projection.reportHash) {
      throw new HarnessError('REPORT_NOT_READY', '尚未装配报告草稿（report_drafted），不能发起 report 审批。');
    }
    return {
      target: {
        type: 'report',
        version: projection.reportVersion,
        contentHash: projection.reportHash,
      },
      groups: sameRoleGroups([[...kindPolicy.anyOf]]),
      requireSeparateApprover,
    };
  }

  private async requestApprovalLocked(
    caseId: string,
    input: RequestApprovalInput,
    actor: Actor,
  ): Promise<{ approval: Approval; projection: CaseProjection }> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const existingPending = Object.values(projection.approvals).find((item) => item.status === 'pending');
    if (existingPending) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', `案件 ${caseId} 已有待审批 ${existingPending.id}，需先处理。`);
    }
    const runId = projection.activeRunId ?? this.makeRunId(caseId);
    const evidenceIds = input.evidenceIds ?? [];
    try {
      assertEvidenceReferences(projection, evidenceIds, `审批 ${input.title}`, { allowEmpty: true });
    } catch (error) {
      if (error instanceof EvidenceServiceError) {
        throw new HarnessError('EVIDENCE_REGISTRATION_FAILED', error.message, error.code);
      }
      throw error;
    }

    const expectedStageByKind: Record<ApprovalKind, InvestigationStage> = {
      scope: 'scope',
      root_cause: 'root_cause_review',
      actions: 'actions',
      report: 'reporting',
    };
    if (projection.stage !== expectedStageByKind[input.kind]) {
      throw new HarnessError(
        'VALIDATION_FAILED',
        `「${input.kind}」审批只能在阶段 ${expectedStageByKind[input.kind]} 发起，当前阶段是 ${projection.stage}。`,
      );
    }

    // 重提：必须使用新审批单 + resubmits 指向上一张未通过（returned / rejected / expired）的同类型审批单
    let resubmits = input.resubmits;
    if (resubmits) {
      const previous = projection.approvals[resubmits];
      if (!previous) {
        throw new HarnessError('VALIDATION_FAILED', `resubmits 指向不存在的审批 ${resubmits}。`);
      }
      if (previous.kind !== input.kind) {
        throw new HarnessError('VALIDATION_FAILED', `resubmits 指向的审批 ${resubmits} 类型为 ${previous.kind}，与本次 ${input.kind} 不一致。`);
      }
      if (!['returned', 'rejected', 'expired'].includes(previous.status)) {
        throw new HarnessError('VALIDATION_FAILED', `只能重提 returned / rejected / expired 的审批（${resubmits} 当前 ${previous.status}）。`);
      }
    } else {
      const prior = Object.values(projection.approvals)
        .filter((item) => item.kind === input.kind && ['returned', 'rejected', 'expired'].includes(item.status))
        .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt) || b.id.localeCompare(a.id))[0];
      if (prior) resubmits = prior.id;
    }

    const { target, groups, requireSeparateApprover } = this.buildApprovalTargetAndGroups(projection, input);
    const now = this.now();
    const ttlBusinessSeconds = approvalTtlFor(this.policy, input.kind, projection.priority);
    const expiresAt = addBusinessSeconds(now, ttlBusinessSeconds, this.policy.businessCalendar).toISOString();
    const approvalId = input.approvalId ?? this.nextApprovalId(projection, input.kind);
    const approval: Approval = approvalSchema.parse({
      id: approvalId,
      caseId,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      ...(input.details ? { details: input.details } : {}),
      ...(input.impact ? { impact: input.impact } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      evidenceIds,
      requestedAt: now.toISOString(),
      expiresAt,
      initialDurationSec: ttlBusinessSeconds,
      calendarId: this.policy.businessCalendar.id,
      requestedBy: { userId: projection.ownerUserId, name: projection.owner },
      target,
      requiredApproverGroups: groups,
      requireSeparateApprover,
      signatures: [],
      status: 'pending',
      ...(resubmits ? { resubmits } : {}),
    });

    await this.trace.appendMany([
      {
        caseId,
        runId,
        type: 'approval_requested',
        actor,
        stage: projection.stage,
        summary: `提交人工审批 ${approval.id}：${approval.title}（业务时段 ${ttlBusinessSeconds}s，${groups.length} 个审批角色组，超时自动拒绝）`,
        evidenceIds: approval.evidenceIds,
        payload: { approval },
      },
      {
        caseId,
        runId,
        type: 'run_paused',
        actor: { role: 'harness', name: 'Harness' },
        stage: projection.stage,
        summary: 'Run 进入等待人工审批，保留当前证据与假设',
        payload: { reason: 'approval_pending', approvalId: approval.id },
      },
    ]);

    return { approval, projection: await this.foldOrThrow(caseId) };
  }

  private async decideApprovalLocked(
    caseId: string,
    request: ApprovalDecisionRequest,
    principalInput: Principal,
  ): Promise<CaseProjection> {
    const principal = parsePrincipalInput(principalInput);
    const parsed = approvalDecisionRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new HarnessError(
        'VALIDATION_FAILED',
        `审批输入不合法：${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }
    const data = parsed.data;
    if (data.reasonCode && !this.policy.approvalPolicy.reasonCodes.includes(data.reasonCode)) {
      throw new HarnessError('VALIDATION_FAILED', `未知的审批原因码 ${data.reasonCode}。`);
    }

    const idemKey = data.idempotencyKey ? `${principal.userId}|${data.idempotencyKey}` : undefined;
    const requestHash = JSON.stringify([caseId, data.approvalId, data.decision, data.comment.trim(), data.reasonCode ?? null]);
    if (idemKey) {
      const previous = this.idempotency.get(idemKey);
      if (previous) {
        if (previous.hash !== requestHash) {
          throw new HarnessError('IDEMPOTENCY_CONFLICT', `幂等键 ${data.idempotencyKey} 已被不同的审批请求使用。`);
        }
        return this.getCase(caseId);
      }
    }

    const projection = await this.foldOrThrow(caseId);
    if (!principalCoversCase(principal, projection)) {
      throw new HarnessError('OUT_OF_SCOPE', `账号数据范围无权审批案件 ${caseId}。`);
    }
    const approval = projection.approvals[data.approvalId];
    if (!approval) {
      throw new HarnessError('APPROVAL_NOT_FOUND', `审批 ${data.approvalId} 不存在。`);
    }
    if (approval.status !== 'pending') {
      throw new HarnessError('APPROVAL_NOT_PENDING', `审批 ${approval.id} 当前状态为 ${approval.status}，不能再次决定。`);
    }
    const now = this.now();
    if (isApprovalExpired(approval, now)) {
      throw new HarnessError(
        'APPROVAL_EXPIRED',
        `审批 ${approval.id} 已于 ${approval.expiresAt} 过期；请先执行超时拒绝策略，再发起新的审批单。`,
      );
    }

    const roleMatches = (group: readonly RoleCode[]): boolean => group.some((role) => principal.roles.includes(role));
    const eligibleForAnyGroup = approval.requiredApproverGroups.some(roleMatches);
    if (!eligibleForAnyGroup) {
      throw new HarnessError(
        'APPROVER_NOT_ELIGIBLE',
        `账号角色 [${principal.roles.join(', ')}] 不在审批 ${approval.id} 要求的角色组内（${approval.requiredApproverGroups
          .map((group) => group.join('/'))
          .join(' + ')}）。`,
      );
    }
    if (approval.requireSeparateApprover && approval.requestedBy.userId === principal.userId) {
      throw new HarnessError(
        'SEPARATION_OF_DUTIES_VIOLATION',
        `审批 ${approval.id} 要求申请人与审批人分离：申请人 ${approval.requestedBy.name} 不能审批自己的提交。`,
      );
    }

    const actor = actorFromPrincipal(principal);
    const nowIso = now.toISOString();
    const runId = projection.activeRunId ?? this.makeRunId(caseId);

    if (data.decision === 'returned' || data.decision === 'rejected') {
      await this.trace.append({
        caseId,
        runId,
        type: 'approval_decided',
        actor,
        stage: projection.stage,
        summary: `${data.decision === 'returned' ? '退回补充' : '拒绝'} ${approval.id} · ${approval.title}`,
        payload: {
          approvalId: approval.id,
          decision: data.decision,
          comment: data.comment.trim(),
          ...(data.reasonCode ? { reasonCode: data.reasonCode } : {}),
          decidedAt: nowIso,
        },
      });
      if (idemKey) this.idempotency.set(idemKey, { hash: requestHash, resultRef: approval.id });
      return this.foldOrThrow(caseId);
    }

    // decision === approved：按角色组签名；全部组满足才写 approval_decided，否则写 approval_signed
    if (approval.signatures.some((signature) => signature.userId === principal.userId)) {
      throw new HarnessError('ALREADY_SIGNED', `账号 ${principal.userId} 已在审批 ${approval.id} 上签名，不能重复签名。`);
    }
    const filledGroups = new Set(approval.signatures.map((signature) => signature.groupIndex));
    const groupIndex = approval.requiredApproverGroups.findIndex(
      (group, index) => !filledGroups.has(index) && roleMatches(group),
    );
    if (groupIndex < 0) {
      throw new HarnessError(
        'APPROVER_NOT_ELIGIBLE',
        `账号角色 [${principal.roles.join(', ')}] 对审批 ${approval.id} 尚未满足的角色组无权限（可能已签名或角色不匹配）。`,
      );
    }

    const signature: ApprovalSignature = {
      groupIndex,
      userId: principal.userId,
      name: principal.displayName,
      roles: [...principal.roles],
      comment: data.comment.trim(),
      signedAt: nowIso,
    };
    const willComplete = approval.signatures.length + 1 === approval.requiredApproverGroups.length;

    if (willComplete) {
      await this.trace.append({
        caseId,
        runId,
        type: 'approval_decided',
        actor,
        stage: projection.stage,
        summary: `批准 ${approval.id} · ${approval.title}（${approval.requiredApproverGroups.length}/${approval.requiredApproverGroups.length} 个角色组已完成）`,
        payload: {
          approvalId: approval.id,
          decision: 'approved',
          comment: data.comment.trim(),
          ...(data.reasonCode ? { reasonCode: data.reasonCode } : {}),
          decidedAt: nowIso,
          signature,
        },
      });
    } else {
      await this.trace.append({
        caseId,
        runId,
        type: 'approval_signed',
        actor,
        stage: projection.stage,
        summary: `审批签名 ${approval.id}：${principal.displayName}（${approval.signatures.length + 1}/${approval.requiredApproverGroups.length}，仍待会签）`,
        payload: { approvalId: approval.id, signature },
      });
    }
    if (idemKey) this.idempotency.set(idemKey, { hash: requestHash, resultRef: approval.id });
    return this.foldOrThrow(caseId);
  }

  private async expireDueApprovalsLocked(caseId: string, now: Date): Promise<Approval[]> {
    const events = await this.trace.readCase(caseId);
    const result = recoverCaseFromTrace(events, caseId, { now, allowExpiredPendingApproval: true });
    if (!result.ok) {
      throw new HarnessError(
        'RECOVERY_FAILED',
        `扫描过期审批时案件 ${caseId} 恢复校验失败：${result.issues.map((issue) => issue.message).join(' ')}`,
        result.issues,
      );
    }
    const projection = result.projection;
    const expired: Approval[] = [];
    if (projection.status === 'completed' || projection.status === 'cancelled') return expired;

    for (const approval of Object.values(projection.approvals)) {
      if (approval.status !== 'pending' || !isApprovalExpired(approval, now)) continue;
      await this.trace.append({
        caseId,
        runId: projection.activeRunId ?? this.makeRunId(caseId),
        type: 'approval_decided',
        actor: { role: 'system', name: '超时策略' },
        stage: projection.stage,
        summary: `审批超时自动拒绝 ${approval.id} · ${approval.title}`,
        payload: {
          approvalId: approval.id,
          decision: 'expired',
          comment: '审批超时，已按 fail-closed 策略自动拒绝。',
          decidedAt: now.toISOString(),
        },
      });
      expired.push(approval);
    }
    return expired;
  }

  /* ----------------------------- stage guard ------------------------ */

  /**
   * 校验出口守卫并追加 stage_changed。
   * scopeConfirmed / hasVerifiableHypotheses / rootCauseApproved / actionsApproved 从投影推导；
   * S5→S6 的根因准入规则由 Harness 调用 evaluateRootCauseEligibility 计算并写入 stage_changed.payload。
   */
  private async advanceStageLocked(
    caseId: string,
    to: InvestigationStage,
    evidence: GuardEvidenceInput = {},
    actor: Actor = { role: 'harness', name: 'Harness' },
  ): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const pending = Object.values(projection.approvals).filter((approval) => approval.status === 'pending');
    if (pending.length > 0) {
      throw new HarnessError(
        'PENDING_APPROVAL_EXISTS',
        `案件 ${caseId} 有待审批 ${pending.map((item) => item.id).join(', ')}，不能迁移阶段。`,
      );
    }

    let rootCauseAssessment: RootCauseEligibility | null = null;
    if (to === 'actions') {
      if (!evidence.rootCauseEvaluation) {
        throw new HarnessError('VALIDATION_FAILED', 'S5 → S6 必须提供结构化的 rootCauseEvaluation（8 条根因准入规则输入）。');
      }
      rootCauseAssessment = evaluateRootCauseEligibility(evidence.rootCauseEvaluation);
    }

    const confirmedRootCauseApproval = Object.values(projection.approvals).some(
      (approval) =>
        approval.kind === 'root_cause' &&
        approval.status === 'approved' &&
        approval.target.type === 'hypothesis' &&
        approval.target.hypothesisId !== undefined &&
        projection.hypotheses[approval.target.hypothesisId]?.status === 'confirmed',
    );

    const guardContext: StageGuardContext = {
      ...EMPTY_GUARD_CONTEXT,
      intakeIdentified: evidence.intakeIdentified ?? false,
      keyFactsTraceable: evidence.keyFactsTraceable ?? false,
      scopeConfirmed: projection.scope.confirmed,
      hasVerifiableHypotheses: Object.keys(projection.hypotheses).length > 0,
      allProbesCompleted: evidence.allProbesCompleted ?? false,
      hasNewEvidence: evidence.hasNewEvidence ?? false,
      evidenceSaturated: evidence.evidenceSaturated ?? false,
      budgetExhausted: evidence.budgetExhausted ?? false,
      rootCauseApproved: confirmedRootCauseApproval,
      rootCauseEligible: rootCauseAssessment?.eligible ?? false,
      actionsApproved: Object.values(projection.approvals).some(
        (approval) => approval.kind === 'actions' && approval.status === 'approved',
      ),
    };

    const validation = validateStageTransition({ from: projection.stage, to, context: guardContext });
    if (!validation.allowed) {
      throw new StageTransitionError(
        validation.code,
        projection.stage,
        to,
        validation.message,
        validation.failedGuards,
      );
    }

    const guardEvidence =
      to === 'actions' && rootCauseAssessment && evidence.rootCauseEvaluation
        ? {
            rootCauseRuleInput: evidence.rootCauseEvaluation,
            rootCauseEvaluation: {
              eligible: rootCauseAssessment.eligible,
              failedRules: rootCauseAssessment.failedRules,
              results: rootCauseAssessment.results,
            },
          }
        : undefined;

    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'stage_changed',
      actor,
      stage: to,
      summary: `阶段迁移 ${projection.stage} → ${to}`,
      payload: {
        from: projection.stage,
        to,
        guard: 'validated',
        ...(guardEvidence ? { guardEvidence } : {}),
      },
    });
    return this.foldOrThrow(caseId);
  }

  /* ----------------------------- run controls ----------------------- */

  private async pauseRunLocked(caseId: string, principalInput: Principal): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    const principal = assertCasePrincipal(principalInput, projection, '暂停 Run');
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    if (projection.paused) return projection;
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'run_paused',
      actor: actorFromPrincipal(principal),
      stage: projection.stage,
      summary: `Run 由 ${principal.displayName} 暂停，保留当前证据与假设`,
      payload: { reason: 'manual_pause' },
    });
    return this.foldOrThrow(caseId);
  }

  private async resumeRunLocked(caseId: string, principalInput: Principal): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    const principal = assertCasePrincipal(principalInput, projection, '恢复 Run');
    if (projection.status !== 'active') {
      throw new HarnessError('VALIDATION_FAILED', `案件 ${caseId} 当前状态为 ${projection.status}，不能恢复运行。`);
    }
    const pending = Object.values(projection.approvals).filter((approval) => approval.status === 'pending');
    if (pending.length > 0) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', `案件 ${caseId} 有待审批 ${pending.map((item) => item.id).join(', ')}，不能恢复运行。`);
    }
    if (!projection.paused) return projection;
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'run_resumed',
      actor: actorFromPrincipal(principal),
      stage: projection.stage,
      summary: `Run 由 ${principal.displayName} 恢复运行`,
      payload: { resumedBy: principal.displayName },
    });
    return this.foldOrThrow(caseId);
  }

  /** 关闭案件：先对所有 pending 审批写 expired 决定，再写 case_closed，保证没有悬空审批。 */
  private async closeCaseLocked(caseId: string, principalInput: Principal, reason: string): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    const principal = assertCasePrincipal(principalInput, projection, '关闭案件');
    if (projection.status === 'completed' || projection.status === 'cancelled') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const now = this.now();
    const runId = projection.activeRunId ?? this.makeRunId(caseId);
    const pending = Object.values(projection.approvals).filter((approval) => approval.status === 'pending');
    for (const approval of pending) {
      await this.trace.append({
        caseId,
        runId,
        type: 'approval_decided',
        actor: { role: 'system', name: '案件关闭策略' },
        stage: projection.stage,
        summary: `审批 ${approval.id} 因案件关闭自动失效`,
        payload: {
          approvalId: approval.id,
          decision: 'expired',
          comment: '案件已关闭，待审批事项自动失效。',
          decidedAt: now.toISOString(),
        },
      });
    }
    await this.trace.append({
      caseId,
      runId,
      type: 'case_closed',
      actor: actorFromPrincipal(principal),
      stage: projection.stage,
      summary: `案件 ${caseId} 由 ${principal.displayName} 关闭：${reason}`,
      payload: { reason },
    });
    return this.foldOrThrow(caseId);
  }

  /* ----------------------------- report & completion --------------- */

  private async recordReportDraftLocked(caseId: string, input: ReportDraftInput, actor: Actor): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不能装配报告。`);
    }
    if (projection.stage !== 'reporting') {
      throw new HarnessError('VALIDATION_FAILED', `8D 报告只能在 S7 报告沉淀阶段装配，当前阶段是 ${projection.stage}。`);
    }
    if (Object.values(projection.approvals).some((approval) => approval.status === 'pending')) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', '存在待审批事项时不能替换报告草稿（报告审批按版本与哈希绑定）。');
    }
    const parsed = reportDraftInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new HarnessError('VALIDATION_FAILED', `报告草稿输入不合法：${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    }
    const data = parsed.data;
    const contentHash = sha256Hex(data.content);
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'report_drafted',
      actor,
      stage: projection.stage,
      summary: `装配 8D 草稿 ${data.version}（引用校验：${data.citationCheck}，sha256:${contentHash.slice(0, 12)}…）`,
      payload: {
        version: data.version,
        contentHash,
        content: data.content,
        citationCheck: data.citationCheck,
        ...(data.sections ? { sections: data.sections } : {}),
      },
    });
    return this.foldOrThrow(caseId);
  }

  private async completeRunLocked(
    caseId: string,
    input: { status: 'completed' | 'unlocated'; reportVersion?: string; outcome?: string },
    actor: Actor,
  ): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const pending = Object.values(projection.approvals).filter((approval) => approval.status === 'pending');
    if (pending.length > 0) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', `案件 ${caseId} 仍有待审批，不能结束 Run。`);
    }

    if (input.status === 'completed') {
      if (projection.stage !== 'reporting') {
        throw new HarnessError('VALIDATION_FAILED', `只有 S7 报告沉淀阶段才能结案，当前阶段是 ${projection.stage}。`);
      }
      if (projection.reportCitationCheck !== 'passed' || !projection.reportVersion || !projection.reportHash) {
        throw new HarnessError('REPORT_NOT_READY', '结案需要已装配报告且引用校验通过（citationCheck=passed）。');
      }
      if (input.reportVersion && input.reportVersion !== projection.reportVersion) {
        throw new HarnessError('VALIDATION_FAILED', `reportVersion=${input.reportVersion} 与当前已装配/已审批报告版本 ${projection.reportVersion} 不一致。`);
      }
      const approvedReport = Object.values(projection.approvals).find(
        (approval) =>
          approval.kind === 'report' &&
          approval.status === 'approved' &&
          approval.target.type === 'report' &&
          approval.target.version === projection.reportVersion &&
          approval.target.contentHash === projection.reportHash,
      );
      if (!approvedReport) {
        throw new HarnessError('APPROVAL_REQUIRED', '结案前必须有绑定当前报告版本与内容哈希的已批准 report 审批。');
      }
    } else {
      const rootCauseDecided = Object.values(projection.approvals).some(
        (approval) => approval.kind === 'root_cause' && (approval.status === 'approved' || approval.status === 'expired'),
      );
      if (!rootCauseDecided) {
        throw new HarnessError('APPROVAL_REQUIRED', '标记未定位前必须有 root_cause 审批决定（approved 或 expired）。');
      }
      if (Object.values(projection.hypotheses).some((hypothesis) => hypothesis.status === 'confirmed')) {
        throw new HarnessError('VALIDATION_FAILED', '已存在 confirmed 根因假设的案件不能标记为未定位。');
      }
    }

    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'run_completed',
      actor,
      stage: projection.stage,
      summary: input.status === 'completed' ? 'Run 完成：8D 报告已签核，案件结案' : 'Run 完成：证据不足，案件标记为未定位',
      payload: {
        status: input.status,
        ...(input.outcome ? { outcome: input.outcome } : {}),
      },
    });
    return this.foldOrThrow(caseId);
  }

  /* ----------------------------- manual evidence / fact / note ------ */

  private async recordEvidenceLocked(
    caseId: string,
    draftInput: EvidenceDraft,
    actor: Actor,
  ): Promise<{ evidenceId: string; evidence: Evidence; projection: CaseProjection }> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不能登记证据。`);
    }
    if (Object.values(projection.approvals).some((approval) => approval.status === 'pending')) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', '存在待审批事项时不能登记新证据。');
    }
    let record: Evidence;
    try {
      const draft = normalizeEvidenceDraft(draftInput);
      record = buildEvidenceRecord(caseId, nextEvidenceId(projection), draft);
    } catch (error) {
      if (error instanceof EvidenceServiceError) {
        throw new HarnessError('EVIDENCE_REGISTRATION_FAILED', error.message, error.code);
      }
      throw error;
    }
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'evidence_registered',
      actor,
      stage: projection.stage,
      summary: `登记 ${record.id}（${record.provenance.system}，${record.status}）：${record.claim}`,
      evidenceIds: [record.id],
      payload: { evidence: record },
    });
    return { evidenceId: record.id, evidence: record, projection: await this.foldOrThrow(caseId) };
  }

  private async addFactLocked(
    caseId: string,
    input: { claim: string; evidenceIds: string[]; status: 'observed' | 'verified' },
    actor: Actor,
  ): Promise<{ factId: string; projection: CaseProjection }> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不能更新事实。`);
    }
    if (Object.values(projection.approvals).some((approval) => approval.status === 'pending')) {
      throw new HarnessError('PENDING_APPROVAL_EXISTS', '存在待审批事项时不能更新事实。');
    }
    let evidence: Evidence[];
    try {
      evidence = assertEvidenceReferences(projection, input.evidenceIds, '事实');
    } catch (error) {
      if (error instanceof EvidenceServiceError) {
        throw new HarnessError('EVIDENCE_REGISTRATION_FAILED', error.message, error.code);
      }
      throw error;
    }
    if (input.status === 'verified' && !evidence.some((item) => item.status === 'verified')) {
      throw new HarnessError('CONFIRMED_HYPOTHESIS_NOT_ALLOWED', 'verified 事实至少需要一条 verified 证据支撑。');
    }
    const factId = nextFactId(projection.facts);
    const fact: CaseFact = caseFactSchema.parse({
      id: factId,
      claim: input.claim.trim(),
      evidenceIds: input.evidenceIds,
      status: input.status,
    });
    if (!fact.claim) {
      throw new HarnessError('VALIDATION_FAILED', '事实陈述不能为空。');
    }
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'fact_updated',
      actor,
      stage: projection.stage,
      summary: `新增事实 ${fact.id}（${fact.status}）：${fact.claim}`,
      evidenceIds: fact.evidenceIds,
      payload: { fact },
    });
    return { factId, projection: await this.foldOrThrow(caseId) };
  }

  private async withdrawEvidenceLocked(
    caseId: string,
    evidenceId: string,
    reasonInput: string,
    actor: Actor,
  ): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled' || projection.status === 'unlocated') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 当前状态 ${projection.status} 不能撤回证据。`);
    }
    if (!projection.evidence[evidenceId]) {
      throw new HarnessError('EVIDENCE_REGISTRATION_FAILED', `证据 ${evidenceId} 不存在或已撤回。`);
    }
    const reason = reasonInput.trim();
    if (!reason) {
      throw new HarnessError('VALIDATION_FAILED', '撤回证据必须说明原因。');
    }
    const referencedByHypotheses = Object.values(projection.hypotheses).filter(
      (item) => item.supportingEvidenceIds.includes(evidenceId) || item.refutingEvidenceIds.includes(evidenceId),
    );
    if (referencedByHypotheses.length > 0) {
      throw new HarnessError(
        'EVIDENCE_REGISTRATION_FAILED',
        `证据 ${evidenceId} 仍被假设 ${referencedByHypotheses.map((item) => item.id).join('、')} 引用，撤回前必须先更新引用。`,
      );
    }
    const referencedByFacts = Object.values(projection.facts).filter((item) => item.evidenceIds.includes(evidenceId));
    if (referencedByFacts.length > 0) {
      throw new HarnessError(
        'EVIDENCE_REGISTRATION_FAILED',
        `证据 ${evidenceId} 仍被事实 ${referencedByFacts.map((item) => item.id).join('、')} 引用，撤回前必须先更新引用。`,
      );
    }
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'evidence_withdrawn',
      actor,
      stage: projection.stage,
      summary: `撤回证据 ${evidenceId}：${reason}`,
      evidenceIds: [evidenceId],
      payload: { evidenceId, reason },
    });
    return this.foldOrThrow(caseId);
  }

  private async addNoteLocked(caseId: string, textInput: string, actor: Actor): Promise<CaseProjection> {
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const text = textInput.trim();
    if (!text || text.length > 500) {
      throw new HarnessError('VALIDATION_FAILED', '补充信息不能为空且不超过 500 字。');
    }
    await this.trace.append({
      caseId,
      runId: projection.activeRunId ?? this.makeRunId(caseId),
      type: 'human_note_added',
      actor,
      stage: projection.stage,
      summary: `人工补充信息：${text.length > 60 ? `${text.slice(0, 60)}…` : text}`,
      payload: { text, effect: 'context-only', gateBypass: false },
    });
    return this.foldOrThrow(caseId);
  }

  /* ----------------------------- tool & evidence -------------------- */

  private async executeToolLocked(
    caseId: string,
    request: { toolId: string; params: unknown },
    options: ExecuteToolOptions,
  ): Promise<ExecuteReadOnlyToolResult> {
    if (!this.toolProxy) {
      throw new HarnessError('TOOL_PROXY_NOT_CONFIGURED', '当前 Harness 未注入 ToolProxy，不能执行任何工具。');
    }
    const principal = parsePrincipalInput(options.principal, HUMAN_ROLES_FOR_CASE_COMMANDS);
    const projection = await this.foldOrThrow(caseId);
    if (projection.status === 'completed' || projection.status === 'cancelled') {
      throw new HarnessError('CASE_TERMINATED', `案件 ${caseId} 已处于终态 ${projection.status}。`);
    }
    const runId = projection.activeRunId;
    if (!runId) {
      throw new HarnessError('NO_ACTIVE_RUN', `案件 ${caseId} 没有可用的活跃 Run。`);
    }
    const budget = await this.ensureBudget(caseId, runId, projection);
    const defaultGuide: GuideGate = {
      enabled: true,
      guideVersion: this.policy.guideVersion,
      allowedToolIds: this.toolProxy.getAllowedReadToolIds(),
    };

    const outcome = await this.toolProxy.invoke(request, {
      projection,
      runId,
      actor: options.actor ?? { role: 'agent', name: 'Pi Runtime' },
      userScope: principal.dataScope,
      guide: options.guide ?? defaultGuide,
      permissionMode: options.permissionMode ?? 'safe',
      policy: this.policy,
      budget: { ...budget },
      sourceHealth: options.sourceHealth,
      requestId: options.requestId,
    });

    if (outcome.decision === 'allow' && outcome.outcome !== 'ask' && outcome.outcome !== 'denied') {
      budget.toolCallsUsed += 1;
      this.budgets.set(runId, budget);
    }

    const evidenceIds: string[] = [];
    const reusedEvidenceIds: string[] = [];
    if ((outcome.outcome === 'ok' || outcome.outcome === 'partial') && outcome.evidenceDrafts) {
      for (const rawDraft of outcome.evidenceDrafts) {
        const draft = normalizeEvidenceDraft(rawDraft);
        const latest = await this.foldOrThrow(caseId);
        // 去重键：同一工具 + 规范化参数 + 来源 queryId + 证据内容哈希；仅复用当前有效（未撤回）证据。
        const dedupeKey = sha256Hex({
          toolId: request.toolId,
          params: request.params,
          queryId: draft.provenance.queryId,
          contentHash: sha256Hex(draft),
        });
        const existing = Object.values(latest.evidence).find((item) => item.dedupeKey === dedupeKey);
        if (existing) {
          await this.trace.append({
            caseId,
            runId,
            type: 'evidence_reused',
            actor: { role: 'harness', name: 'Harness' },
            stage: latest.stage,
            summary: `复用已有证据 ${existing.id}（${existing.provenance.system}，${existing.status}）：${existing.claim}`,
            evidenceIds: [existing.id],
            payload: {
              evidenceId: existing.id,
              dedupeKey,
              toolId: request.toolId,
              queryId: draft.provenance.queryId,
            },
          });
          evidenceIds.push(existing.id);
          reusedEvidenceIds.push(existing.id);
          continue;
        }
        const evidenceId = nextEvidenceId(latest);
        const record = { ...buildEvidenceRecord(caseId, evidenceId, draft), dedupeKey };
        await this.trace.append({
          caseId,
          runId,
          type: 'evidence_registered',
          actor: { role: 'harness', name: 'Harness' },
          stage: latest.stage,
          summary: `登记 ${record.id}（${record.provenance.system}，${record.status}）：${record.claim}`,
          evidenceIds: [record.id],
          payload: { evidence: record },
        });
        evidenceIds.push(record.id);
      }
    }

    return {
      outcome,
      projection: await this.foldOrThrow(caseId),
      evidenceIds,
      reusedEvidenceIds,
    };
  }
}
