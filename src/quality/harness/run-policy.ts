/**
 * src/quality/harness/run-policy.ts
 *
 * Run 级策略快照、预算守卫、审批时效（工作时段日历）、审批责任矩阵、探针与新鲜度策略。
 * 所有数值均为试点 / 演示配置（见 docs/07-p0-review.md 已确认的推荐方案），生产由部署配置覆盖。
 */
import {
  approvalPolicySchema,
  businessCalendarSchema,
  freshnessPolicySchema,
  probePolicySchema,
  runBudgetSchema,
  runPolicySnapshotSchema,
  type ApprovalKind,
  type ApprovalPolicy,
  type ApprovalTtlByKindAndPriority,
  type BusinessCalendar,
  type FreshnessPolicy,
  type FreshnessRule,
  type Priority,
  type ProbePolicy,
  type RunBudget,
  type RunPolicySnapshot,
} from '../../../shared/quality-contract';

export type {
  ApprovalKind,
  ApprovalPolicy,
  ApprovalTtlByKindAndPriority,
  BusinessCalendar,
  FreshnessPolicy,
  FreshnessRule,
  Priority,
  ProbePolicy,
  RunBudget,
  RunPolicySnapshot,
} from '../../../shared/quality-contract';

const MS_DAY = 86_400_000;

/**
 * 试点工作日历（固定 UTC+8，无夏令时）：周一至周五 09:00–12:00、13:00–18:00 = 8 工作小时/日。
 * 节假日表由部署配置补充。
 */
export const DEMO_BUSINESS_CALENDAR: BusinessCalendar = businessCalendarSchema.parse({
  id: 'CN-SUZHOU-PILOT-8H',
  timezoneOffsetMinutes: 480,
  workingDays: [1, 2, 3, 4, 5],
  sessions: [
    { startMinute: 540, endMinute: 720 }, // 09:00–12:00
    { startMinute: 780, endMinute: 1080 }, // 13:00–18:00
  ],
  holidays: [],
});

/**
 * 已确认的试点 TTL（业务时段秒数，按优先级分档）：
 * - scope：P0/P1 2h、P2/P3 4h；
 * - root_cause / actions：P0/P1 4h、P2/P3 8h；
 * - report：P0/P1 1 工作日（8h）、P2 2 工作日（16h）、P3 3 工作日（24h）。
 */
export const DEMO_APPROVAL_TTL: ApprovalTtlByKindAndPriority = {
  scope: { P0: 7_200, P1: 7_200, P2: 14_400, P3: 14_400 },
  root_cause: { P0: 14_400, P1: 14_400, P2: 28_800, P3: 28_800 },
  actions: { P0: 14_400, P1: 14_400, P2: 28_800, P3: 28_800 },
  report: { P0: 28_800, P1: 28_800, P2: 57_600, P3: 86_400 },
};

/**
 * 已确认的审批责任矩阵（试点配置，2026-12-23 简化为单人审批）：
 * - scope → QE / 质量主管（1 人，可同人批准）；root_cause → 质量负责人（1 人，四眼：Agent/Harness 发起）；
 * - actions → 质量负责人（1 人即可；`actionCountersignEnabled: false` 关闭按措施类别追加的工艺/设备会签组，
 *   多签引擎能力保留，核心测试用显式开启的配置覆盖）；
 * - report → 质量负责人 / 客户质量（1 人，四眼：Harness 发起）。
 */
export const DEMO_APPROVAL_POLICY: ApprovalPolicy = approvalPolicySchema.parse({
  eligibleRolesByKind: {
    scope: { anyOf: ['qe', 'quality_supervisor'], requireSeparateApprover: false },
    root_cause: { anyOf: ['quality_lead'], requireSeparateApprover: true },
    actions: { anyOf: ['quality_lead'], requireSeparateApprover: true },
    report: { anyOf: ['quality_lead', 'customer_quality'], requireSeparateApprover: true },
  },
  actionCountersignRoles: {
    process: ['process_engineer'],
    equipment: ['equipment_engineer'],
  },
  actionCountersignEnabled: false,
  reasonCodes: [
    'insufficient_evidence',
    'scope_too_wide',
    'scope_missing_exclusion',
    'measures_incomplete',
    'report_needs_revision',
    'other',
  ],
});

/** 试点探针策略（演示基线；真实阈值须按炉型 / 温区 / 配方由工艺与质量标定后覆盖）。 */
export const DEMO_PROBE_POLICY: ProbePolicy = probePolicySchema.parse({
  ovenRetest: [
    {
      oven: 'RF-03',
      zone: 5,
      recipe: 'SAC305-DEMO',
      baselineC: 244.3,
      supportBelowC: 240.0,
      refuteAtOrAboveC: 242.5,
      policyVersion: 'oven-retest-pilot@1.0',
      calibratedBy: '工艺工程（演示标定，待现场确认）',
      calibratedAt: '2026-12-01T00:00:00.000Z',
      msaRef: 'MSA-TC-DEMO-01',
    },
  ],
  spiCpkMin: 1.33,
});

/** 试点新鲜度策略（分钟）；null = 参考材料不受时间新鲜度限制。 */
export const DEMO_FRESHNESS_POLICY: FreshnessPolicy = freshnessPolicySchema.parse({
  MES: { maxAgeMinutes: 1440, maxFutureSkewSec: 300 },
  SPC: { maxAgeMinutes: 60, maxFutureSkewSec: 300 },
  检验记录: { maxAgeMinutes: 1440, maxFutureSkewSec: 300 },
  QMS: { maxAgeMinutes: 1440, maxFutureSkewSec: 300 },
  WMS: { maxAgeMinutes: 720, maxFutureSkewSec: 300 },
  知识库: { maxAgeMinutes: null, maxFutureSkewSec: 300 },
});

export const DEMO_POLICY_SNAPSHOT: RunPolicySnapshot = runPolicySnapshotSchema.parse({
  policyId: 'POL-SMT-PILOT-V3',
  guideVersion: 'quality-investigation@1.1',
  runtimeVersion: 'pi-agent-runtime@locked',
  writeTools: 'disabled',
  approvalOnTimeout: 'reject',
  maxWallClockMin: 45,
  maxTokensK: 180,
  maxToolCalls: 24,
  toolTimeoutSec: 20,
  maxRetriesPerQuery: 2,
  retryBackoffMs: [250, 1000, 4000],
  maxEvidenceRounds: 6,
  approvalReminderMinutes: [30, 5],
  approvalTtl: DEMO_APPROVAL_TTL,
  businessCalendar: DEMO_BUSINESS_CALENDAR,
  approvalPolicy: DEMO_APPROVAL_POLICY,
  probePolicy: DEMO_PROBE_POLICY,
  freshnessPolicy: DEMO_FRESHNESS_POLICY,
  traceRetentionDays: 180,
});

export interface DemoPolicyOverrides {
  policyId?: string;
  writeTools?: RunPolicySnapshot['writeTools'];
  maxWallClockMin?: number;
  maxTokensK?: number;
  maxToolCalls?: number;
  toolTimeoutSec?: number;
  maxRetriesPerQuery?: number;
  retryBackoffMs?: number[];
  approvalReminderMinutes?: number[];
  approvalTtl?: Partial<Record<ApprovalKind, Partial<Record<Priority, number>>>>;
  businessCalendar?: BusinessCalendar;
  approvalPolicy?: ApprovalPolicy;
  probePolicy?: ProbePolicy;
  freshnessPolicy?: Partial<Record<string, FreshnessRule>>;
}

function mergeTtl(
  base: ApprovalTtlByKindAndPriority,
  override?: Partial<Record<ApprovalKind, Partial<Record<Priority, number>>>>,
): ApprovalTtlByKindAndPriority {
  if (!override) return base;
  return {
    scope: { ...base.scope, ...override.scope },
    root_cause: { ...base.root_cause, ...override.root_cause },
    actions: { ...base.actions, ...override.actions },
    report: { ...base.report, ...override.report },
  };
}

/**
 * 创建策略快照（默认值为已确认的试点配置）。仅供开发 / 测试；生产必须显式注入配置
 * （`assertProductionPolicy` 由部署层负责），不能静默使用演示值。
 */
export function createDemoPolicy(overrides: DemoPolicyOverrides = {}): RunPolicySnapshot {
  const base = DEMO_POLICY_SNAPSHOT;
  const { approvalTtl, freshnessPolicy, ...rest } = overrides;
  return runPolicySnapshotSchema.parse({
    ...base,
    ...rest,
    approvalTtl: mergeTtl(base.approvalTtl, approvalTtl),
    approvalPolicy: overrides.approvalPolicy ?? base.approvalPolicy,
    probePolicy: overrides.probePolicy ?? base.probePolicy,
    businessCalendar: overrides.businessCalendar ?? base.businessCalendar,
    freshnessPolicy: { ...base.freshnessPolicy, ...(freshnessPolicy ?? {}) },
  });
}

export function clonePolicySnapshot(policy: RunPolicySnapshot): RunPolicySnapshot {
  return runPolicySnapshotSchema.parse(JSON.parse(JSON.stringify(policy)));
}

export function toolTimeoutMs(policy: RunPolicySnapshot): number {
  return policy.toolTimeoutSec * 1000;
}

export function approvalTtlFor(policy: RunPolicySnapshot, kind: ApprovalKind, priority: Priority): number {
  return policy.approvalTtl[kind][priority];
}

/* ------------------------------------------------------------------ */
/* Business calendar                                                   */
/* ------------------------------------------------------------------ */

function localDateKey(utcMs: number, offsetMinutes: number): string {
  const local = new Date(utcMs + offsetMinutes * 60_000);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}-${String(local.getUTCDate()).padStart(2, '0')}`;
}

function localMidnightUtc(utcMs: number, offsetMinutes: number): number {
  const local = new Date(utcMs + offsetMinutes * 60_000);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 0, 0, 0, 0) - offsetMinutes * 60_000;
}

/**
 * 在指定工作日历上增加业务时长（秒），返回绝对到期时间。
 * 起点若在非工作时段，从下一个工作时段开始计时。
 */
export function addBusinessSeconds(start: Date, businessSeconds: number, calendar: BusinessCalendar): Date {
  if (!Number.isFinite(businessSeconds) || businessSeconds < 0) {
    throw new Error('businessSeconds must be a non-negative finite number.');
  }
  if (businessSeconds === 0) return new Date(start.getTime());

  const offset = calendar.timezoneOffsetMinutes;
  const sessions = [...calendar.sessions].sort((a, b) => a.startMinute - b.startMinute);
  const holidays = new Set(calendar.holidays);
  const workingDays = new Set(calendar.workingDays);
  let remainingMs = businessSeconds * 1000;
  let dayStartUtc = localMidnightUtc(start.getTime(), offset);

  for (let day = 0; day < 3660; day += 1) {
    const local = new Date(dayStartUtc + offset * 60_000);
    const weekday = local.getUTCDay() === 0 ? 7 : local.getUTCDay();
    const key = localDateKey(dayStartUtc, offset);

    if (workingDays.has(weekday) && !holidays.has(key)) {
      for (const session of sessions) {
        if (session.endMinute <= session.startMinute) continue;
        const segmentStart = dayStartUtc + session.startMinute * 60_000;
        const segmentEnd = dayStartUtc + session.endMinute * 60_000;
        const cursor = Math.max(start.getTime(), segmentStart);
        if (cursor >= segmentEnd) continue;
        const available = segmentEnd - cursor;
        if (remainingMs <= available) {
          return new Date(cursor + remainingMs);
        }
        remainingMs -= available;
      }
    }
    dayStartUtc += MS_DAY;
  }
  throw new Error('Business calendar exhausted while computing approval expiry（超过 10 年）。');
}

/** 两个绝对时间之间的业务时长（秒），用于展示 / 审计。 */
export function businessSecondsBetween(from: Date, to: Date, calendar: BusinessCalendar): number {
  if (to.getTime() <= from.getTime()) return 0;
  const offset = calendar.timezoneOffsetMinutes;
  const sessions = [...calendar.sessions].sort((a, b) => a.startMinute - b.startMinute);
  const holidays = new Set(calendar.holidays);
  const workingDays = new Set(calendar.workingDays);
  let totalMs = 0;
  let dayStartUtc = localMidnightUtc(from.getTime(), offset);

  for (let day = 0; day < 3660 && dayStartUtc < to.getTime(); day += 1) {
    const local = new Date(dayStartUtc + offset * 60_000);
    const weekday = local.getUTCDay() === 0 ? 7 : local.getUTCDay();
    const key = localDateKey(dayStartUtc, offset);
    if (workingDays.has(weekday) && !holidays.has(key)) {
      for (const session of sessions) {
        if (session.endMinute <= session.startMinute) continue;
        const segmentStart = dayStartUtc + session.startMinute * 60_000;
        const segmentEnd = dayStartUtc + session.endMinute * 60_000;
        const cursor = Math.max(from.getTime(), segmentStart);
        const end = Math.min(to.getTime(), segmentEnd);
        if (end > cursor) totalMs += end - cursor;
      }
    }
    dayStartUtc += MS_DAY;
  }
  return Math.floor(totalMs / 1000);
}

/* ------------------------------------------------------------------ */
/* Approval expiry                                                     */
/* ------------------------------------------------------------------ */

/** 按工作日历计算审批到期绝对时间；initialDurationSec 为业务时段秒数。 */
export function computeExpiry(now: Date, ttlBusinessSeconds: number, calendar: BusinessCalendar): string {
  return addBusinessSeconds(now, ttlBusinessSeconds, calendar).toISOString();
}

export function isApprovalExpired(approval: { expiresAt: string }, now: Date): boolean {
  return Date.parse(approval.expiresAt) <= now.getTime();
}

export function remainingApprovalSeconds(approval: { expiresAt: string }, now: Date): number {
  return Math.max(0, Math.ceil((Date.parse(approval.expiresAt) - now.getTime()) / 1000));
}

/* ------------------------------------------------------------------ */
/* Budget                                                              */
/* ------------------------------------------------------------------ */

export function createRunBudget(runId: string, startedAt: string): RunBudget {
  return runBudgetSchema.parse({
    runId,
    startedAt,
    toolCallsUsed: 0,
    tokensUsedK: 0,
  });
}

export type BudgetExhaustionReason = 'WALL_CLOCK' | 'TOKEN_BUDGET' | 'TOOL_CALL_BUDGET';

export type BudgetCheck =
  | { ok: true; remainingToolCalls: number; remainingTokensK: number; remainingWallClockMs: number }
  | { ok: false; reason: BudgetExhaustionReason; message: string };

/**
 * 预算检查不抛异常：调用方（Tool Proxy / Harness）用它决定是拒绝工具调用，
 * 还是停止循环并进入“待人工 / 未定位”。
 */
export function checkRunBudget(policy: RunPolicySnapshot, budget: RunBudget, now: Date): BudgetCheck {
  const elapsedMs = now.getTime() - Date.parse(budget.startedAt);
  const maxWallClockMs = policy.maxWallClockMin * 60_000;
  if (elapsedMs >= maxWallClockMs) {
    return {
      ok: false,
      reason: 'WALL_CLOCK',
      message: `墙钟预算已耗尽（${policy.maxWallClockMin} 分钟）。保留证据与假设并暂停，不强行给出根因。`,
    };
  }
  if (budget.toolCallsUsed >= policy.maxToolCalls) {
    return {
      ok: false,
      reason: 'TOOL_CALL_BUDGET',
      message: `质量工具调用预算已耗尽（上限 ${policy.maxToolCalls} 次）。`,
    };
  }
  if (budget.tokensUsedK >= policy.maxTokensK) {
    return {
      ok: false,
      reason: 'TOKEN_BUDGET',
      message: `Token 预算已耗尽（上限 ${policy.maxTokensK}k）。`,
    };
  }
  return {
    ok: true,
    remainingToolCalls: policy.maxToolCalls - budget.toolCallsUsed,
    remainingTokensK: Math.max(0, policy.maxTokensK - budget.tokensUsedK),
    remainingWallClockMs: maxWallClockMs - elapsedMs,
  };
}
