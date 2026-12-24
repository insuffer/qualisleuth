/**
 * shared/quality-contract.ts
 *
 * 质量异常调查 Agent + Harness 的跨边界领域契约（Host / Runner / Web 共用）。
 * - 仅放稳定、可序列化的领域类型与 zod schema；
 * - 不放 UI 组件状态、不直接依赖 Pi SDK、不依赖具体数据源实现；
 * - 变更需提升 SCHEMA_VERSION 并同步 Runner 侧副本（容器构建时复制）。
 *
 * 2026-12-22 评审后 v2：
 * - 结构化 ScopeInfo（批次 / 设备 / 时间窗可机读）+ Principal / RBAC 角色；
 * - Approval 绑定 requestedBy / target(version+contentHash) / 审批角色组 / 签名；
 * - 多签（approval_signed）与四眼原则；
 * - 工作时段审批 TTL、探针策略（炉温规则版本化）、来源新鲜度策略。
 */
import { z } from 'zod';

export const SCHEMA_VERSION = 2 as const;

/* ------------------------------------------------------------------ */
/* Primitive schemas & enums                                           */
/* ------------------------------------------------------------------ */

export const isoDateTimeSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/,
    'Expected ISO-8601 date-time with timezone (e.g. 2026-12-22T03:00:00.000Z)',
  )
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid ISO-8601 date-time');

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase sha256 hex');

export const INVESTIGATION_STAGES = [
  'intake',
  'fact_finding',
  'scope',
  'hypothesis_generation',
  'hypothesis_testing',
  'root_cause_review',
  'actions',
  'reporting',
] as const;
export const investigationStageSchema = z.enum(INVESTIGATION_STAGES);
export type InvestigationStage = z.infer<typeof investigationStageSchema>;

export const CASE_STATUSES = ['active', 'waiting_human', 'unlocated', 'completed', 'cancelled'] as const;
export const caseStatusSchema = z.enum(CASE_STATUSES);
export type CaseStatus = z.infer<typeof caseStatusSchema>;

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export const prioritySchema = z.enum(PRIORITIES);
export type Priority = z.infer<typeof prioritySchema>;

export const EVIDENCE_KINDS = [
  'batch',
  'inspection',
  'process_param',
  'spc',
  'material',
  'ncr',
  'document',
  'human_validation',
] as const;
export const evidenceKindSchema = z.enum(EVIDENCE_KINDS);
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;

export const EVIDENCE_STATUSES = ['observed', 'verified', 'disputed', 'stale', 'unavailable', 'withdrawn'] as const;
export const evidenceStatusSchema = z.enum(EVIDENCE_STATUSES);
export type EvidenceStatus = z.infer<typeof evidenceStatusSchema>;

export const FACT_STATUSES = ['observed', 'verified', 'disputed', 'stale', 'unavailable'] as const;
export const factStatusSchema = z.enum(FACT_STATUSES);
export type FactStatus = z.infer<typeof factStatusSchema>;

export const HYPOTHESIS_STATUSES = ['open', 'supported', 'refuted', 'inconclusive', 'confirmed'] as const;
export const hypothesisStatusSchema = z.enum(HYPOTHESIS_STATUSES);
export type HypothesisStatus = z.infer<typeof hypothesisStatusSchema>;

export const HYPOTHESIS_CATEGORIES = [
  'man',
  'machine',
  'material',
  'method',
  'measurement',
  'environment',
  'change',
  'other',
] as const;
export const hypothesisCategorySchema = z.enum(HYPOTHESIS_CATEGORIES);
export type HypothesisCategory = z.infer<typeof hypothesisCategorySchema>;

export const APPROVAL_KINDS = ['scope', 'root_cause', 'actions', 'report'] as const;
export const approvalKindSchema = z.enum(APPROVAL_KINDS);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

export const APPROVAL_STATUSES = ['pending', 'approved', 'returned', 'rejected', 'expired'] as const;
export const approvalStatusSchema = z.enum(APPROVAL_STATUSES);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const APPROVAL_DECISIONS = ['approved', 'returned', 'rejected'] as const;
export const approvalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const ACTOR_ROLES = ['agent', 'human', 'harness', 'system'] as const;
export const actorRoleSchema = z.enum(ACTOR_ROLES);
export type ActorRole = z.infer<typeof actorRoleSchema>;

export const TOOL_RISKS = ['read', 'draft', 'write'] as const;
export const toolRiskSchema = z.enum(TOOL_RISKS);
export type ToolRisk = z.infer<typeof toolRiskSchema>;

export const SOURCE_HEALTH_STATUSES = ['healthy', 'degraded', 'unavailable'] as const;
export const sourceHealthStatusSchema = z.enum(SOURCE_HEALTH_STATUSES);
export type SourceHealthStatus = z.infer<typeof sourceHealthStatusSchema>;

export const PERMISSION_MODES = ['safe', 'ask', 'allow-all'] as const;
export const permissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const CUSTOMER_RISK_LEVELS = ['unknown', 'no_shipment', 'shipped', 'customer_affected'] as const;
export const customerRiskSchema = z.enum(CUSTOMER_RISK_LEVELS);
export type CustomerRisk = z.infer<typeof customerRiskSchema>;

/* ------------------------------------------------------------------ */
/* Identity, roles & data scope                                        */
/* ------------------------------------------------------------------ */

export const ROLE_CODES = [
  'qe',
  'quality_supervisor',
  'quality_lead',
  'process_engineer',
  'equipment_engineer',
  'customer_quality',
  'auditor',
] as const;
export const roleCodeSchema = z.enum(ROLE_CODES);
export type RoleCode = z.infer<typeof roleCodeSchema>;

export const ROLE_LABELS: Record<RoleCode, string> = {
  qe: '质量工程师',
  quality_supervisor: '质量主管',
  quality_lead: '质量负责人',
  process_engineer: '工艺工程师',
  equipment_engineer: '设备工程师',
  customer_quality: '客户质量授权人',
  auditor: '只读审计员',
};

/** 用户/租户数据范围。数组字段代表允许的集合；未提供字段代表该维度不限制，但整体不得为空——
 * 空 dataScope 在 covers 判定中等价全局放行，必须显式 allowAll: true 或至少给出一个非空范围（fail-closed）。 */
export const dataScopeSchema = z
  .object({
    allowAll: z.boolean().optional(),
    factories: z.array(z.string().min(1)).optional(),
    lines: z.array(z.string().min(1)).optional(),
    products: z.array(z.string().min(1)).optional(),
  })
  .refine(
    (data) =>
      data.allowAll === true ||
      [data.factories, data.lines, data.products].some((arr) => Array.isArray(arr) && arr.length > 0),
    {
      error:
        'dataScope 不能为空：空 dataScope 等价全局放行，必须显式设置 allowAll: true，或至少给出 factories / lines / products 之一非空范围。',
    },
  );
export type DataScope = z.infer<typeof dataScopeSchema>;
/** @deprecated 使用 DataScope；保留别名便于工具层渐进迁移。 */
export type UserDataScope = DataScope;

/**
 * 可信主体：必须由认证中间件从 SSO / 会话解析后传入 Harness，
 * 绝不能由 HTTP 请求体或提示词提供。
 */
export const principalSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  roles: z.array(roleCodeSchema).min(1),
  dataScope: dataScopeSchema,
});
export type Principal = z.infer<typeof principalSchema>;

export const requestedBySchema = z.object({
  userId: z.string().min(1),
  name: z.string().min(1),
});

export const actorSchema = z.object({
  role: actorRoleSchema,
  name: z.string().min(1),
  id: z.string().min(1).optional(),
  roles: z.array(roleCodeSchema).optional(),
});
export type Actor = z.infer<typeof actorSchema>;

export function actorFromPrincipal(principal: Principal): Actor {
  return {
    role: 'human',
    name: principal.displayName,
    id: principal.userId,
    roles: [...principal.roles],
  };
}

/* ------------------------------------------------------------------ */
/* Evidence                                                            */
/* ------------------------------------------------------------------ */

export const sourceProvenanceSchema = z.object({
  system: z.string().min(1),
  sourceId: z.string().min(1),
  queryId: z.string().min(1),
  recordIds: z.array(z.string().min(1)).min(1),
  observedAt: isoDateTimeSchema,
  asOf: isoDateTimeSchema.optional(),
  units: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
  sampleSize: z.string().min(1).optional(),
});
export type SourceProvenance = z.infer<typeof sourceProvenanceSchema>;

export const payloadPreviewEntrySchema = z.object({
  field: z.string().min(1),
  value: z.string(),
});

export const EVIDENCE_TRUST_LEVELS = ['evidence', 'reference-only'] as const;
export const evidenceTrustLevelSchema = z.enum(EVIDENCE_TRUST_LEVELS);
export type EvidenceTrustLevel = z.infer<typeof evidenceTrustLevelSchema>;

/** Evidence without server-assigned identity — what a tool / human validation produces before registration. */
export const evidenceDraftSchema = z.object({
  kind: evidenceKindSchema,
  claim: z.string().min(1),
  detail: z.string().min(1).optional(),
  payloadPreview: z.array(payloadPreviewEntrySchema).optional(),
  provenance: sourceProvenanceSchema,
  status: z.enum(['observed', 'verified', 'stale']).optional(),
  limitations: z.array(z.string().min(1)),
  freshness: z.string().min(1).optional(),
  trustLevel: evidenceTrustLevelSchema.optional(),
});
export type EvidenceDraft = z.infer<typeof evidenceDraftSchema>;

export const evidenceSchema = evidenceDraftSchema.extend({
  id: z.string().regex(/^EV-\d{3,}$/, 'Evidence ID must look like EV-001'),
  caseId: z.string().min(1),
  status: evidenceStatusSchema,
  limitations: z.array(z.string().min(1)),
  /** 工具证据去重键：sha256(toolId + 规范化参数 + queryId + 证据内容哈希)；同键有效证据可复用。 */
  dedupeKey: z.string().min(1).max(128).optional(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

/* ------------------------------------------------------------------ */
/* Hypothesis & Fact                                                   */
/* ------------------------------------------------------------------ */

export const verificationProbeSchema = z.object({
  toolIds: z.array(z.string().min(1)),
  description: z.string().min(1),
  humanRequired: z.boolean(),
  status: z.enum(['planned', 'done']).optional(),
  resultNote: z.string().min(1).optional(),
});
export type VerificationProbe = z.infer<typeof verificationProbeSchema>;

export const hypothesisSchema = z.object({
  id: z.string().regex(/^H\d+$/, 'Hypothesis ID must look like H1'),
  caseId: z.string().min(1),
  category: hypothesisCategorySchema,
  statement: z.string().min(1),
  supportingEvidenceIds: z.array(z.string().regex(/^EV-\d{3,}$/)),
  refutingEvidenceIds: z.array(z.string().regex(/^EV-\d{3,}$/)),
  missingEvidence: z.array(z.string().min(1)),
  verificationProbe: verificationProbeSchema.optional(),
  status: hypothesisStatusSchema,
  confidence: z.number().min(0).max(1).optional(),
  note: z.string().min(1).optional(),
  supersedes: z.string().regex(/^H\d+$/).optional(),
});
export type Hypothesis = z.infer<typeof hypothesisSchema>;

export const caseFactSchema = z.object({
  id: z.string().regex(/^F-\d+$/, 'Fact ID must look like F-01'),
  claim: z.string().min(1),
  evidenceIds: z.array(z.string().regex(/^EV-\d{3,}$/)),
  status: factStatusSchema,
});
export type CaseFact = z.infer<typeof caseFactSchema>;

/* ------------------------------------------------------------------ */
/* Structured Scope                                                    */
/* ------------------------------------------------------------------ */

export const scopeTimeWindowSchema = z.object({
  from: isoDateTimeSchema,
  to: isoDateTimeSchema,
  timezone: z.string().min(1),
});

export const scopeInfoSchema = z
  .object({
    factories: z.array(z.string().min(1).max(200)).min(1).max(50),
    lines: z.array(z.string().min(1).max(200)).min(1).max(50),
    products: z.array(z.string().min(1).max(200)).min(1).max(50),
    equipmentIds: z.array(z.string().min(1).max(200)).max(200),
    lotIds: z.array(z.string().min(1).max(200)).max(5000),
    timeWindow: scopeTimeWindowSchema,
    batches: z.number().int().nonnegative(),
    units: z.number().int().nonnegative().max(100_000_000),
    customerRisk: customerRiskSchema,
    confirmed: z.boolean(),
    exclusions: z.array(z.string().min(1).max(500)).max(100),
    summary: z.string().min(1).max(2000),
  })
  .superRefine((scope, ctx) => {
    if (scope.batches !== scope.lotIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['batches'],
        message: 'batches must equal lotIds.length（批次数量必须与批次清单一致）',
      });
    }
    if (scope.batches > 0 && scope.units <= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['units'],
        message: 'units must be positive when batches > 0',
      });
    }
    if (Date.parse(scope.timeWindow.from) > Date.parse(scope.timeWindow.to)) {
      ctx.addIssue({
        code: 'custom',
        path: ['timeWindow'],
        message: 'timeWindow.from must not be later than timeWindow.to',
      });
    }
  });
export type ScopeInfo = z.infer<typeof scopeInfoSchema>;

export const emptyScope = (): ScopeInfo =>
  scopeInfoSchema.parse({
    factories: ['待确认'],
    lines: ['待确认'],
    products: ['待确认'],
    equipmentIds: [],
    lotIds: [],
    timeWindow: {
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-01T00:00:00.000Z',
      timezone: 'Asia/Shanghai',
    },
    batches: 0,
    units: 0,
    customerRisk: 'unknown',
    confirmed: false,
    exclusions: [],
    summary: '待确认',
  });

/* ------------------------------------------------------------------ */
/* Action plan (for actions approval binding & countersign)            */
/* ------------------------------------------------------------------ */

export const ACTION_CATEGORIES = ['quality', 'process', 'equipment', 'other'] as const;
export const actionCategorySchema = z.enum(ACTION_CATEGORIES);
export type ActionCategory = z.infer<typeof actionCategorySchema>;

export const actionItemSchema = z.object({
  id: z.string().min(1),
  category: actionCategorySchema,
  description: z.string().min(1),
  owner: z.string().min(1),
  dueAt: isoDateTimeSchema,
});

export const actionPlanSchema = z.object({
  version: z.string().min(1),
  actions: z.array(actionItemSchema).min(1),
});
export type ActionPlan = z.infer<typeof actionPlanSchema>;

/* ------------------------------------------------------------------ */
/* Approval                                                            */
/* ------------------------------------------------------------------ */

export const approvalTargetSchema = z.object({
  type: z.enum(['scope', 'hypothesis', 'action_plan', 'report']),
  version: z.string().min(1).optional(),
  contentHash: sha256HexSchema.optional(),
  hypothesisId: z.string().regex(/^H\d+$/).optional(),
  actionIds: z.array(z.string().min(1)).optional(),
});
export type ApprovalTarget = z.infer<typeof approvalTargetSchema>;

export const approvalSignatureSchema = z.object({
  groupIndex: z.number().int().nonnegative(),
  userId: z.string().min(1),
  name: z.string().min(1),
  roles: z.array(roleCodeSchema).min(1),
  comment: z.string().min(1),
  signedAt: isoDateTimeSchema,
});
export type ApprovalSignature = z.infer<typeof approvalSignatureSchema>;

export const approvalSchema = z
  .object({
    id: z.string().min(1),
    caseId: z.string().min(1),
    kind: approvalKindSchema,
    title: z.string().min(1),
    summary: z.string().min(1),
    details: z.string().min(1).optional(),
    impact: z.string().min(1).optional(),
    risk: z.string().min(1).optional(),
    evidenceIds: z.array(z.string().regex(/^EV-\d{3,}$/)),
    requestedAt: isoDateTimeSchema,
    expiresAt: isoDateTimeSchema,
    /** 业务时段 TTL（秒）；工作日历由 calendarId 指向策略快照。 */
    initialDurationSec: z.number().int().positive(),
    calendarId: z.string().min(1).optional(),
    requestedBy: requestedBySchema,
    target: approvalTargetSchema,
    /** 审批角色组：每组为 anyOf；全部组均需至少一名不同的授权人签名。 */
    requiredApproverGroups: z.array(z.array(roleCodeSchema).min(1)).min(1),
    /** 是否强制申请人与审批人分离（四眼原则）。 */
    requireSeparateApprover: z.boolean(),
    signatures: z.array(approvalSignatureSchema),
    status: approvalStatusSchema,
    comment: z.string().min(1).optional(),
    reasonCode: z.string().min(1).max(64).optional(),
    decidedAt: isoDateTimeSchema.optional(),
    decidedBy: z.string().min(1).optional(),
    /** 重提时指向上一审批单 ID；旧单保持原状态，保留审计历史。 */
    resubmits: z.string().min(1).optional(),
  })
  .superRefine((approval, ctx) => {
    if (Date.parse(approval.expiresAt) <= Date.parse(approval.requestedAt)) {
      ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'expiresAt must be later than requestedAt' });
    }
    if (approval.signatures.length > approval.requiredApproverGroups.length) {
      ctx.addIssue({ code: 'custom', path: ['signatures'], message: 'signatures exceed required groups' });
    }
    for (const signature of approval.signatures) {
      const group = approval.requiredApproverGroups[signature.groupIndex];
      if (!group) {
        ctx.addIssue({ code: 'custom', path: ['signatures'], message: 'signature groupIndex out of range' });
        continue;
      }
      if (!signature.roles.some((role) => group.includes(role))) {
        ctx.addIssue({ code: 'custom', path: ['signatures'], message: 'signature roles do not satisfy required group' });
      }
    }
  });
export type Approval = z.infer<typeof approvalSchema>;

export const approvalTtlSchema = z.object({
  scope: z.object({ P0: z.number().int().positive(), P1: z.number().int().positive(), P2: z.number().int().positive(), P3: z.number().int().positive() }),
  root_cause: z.object({ P0: z.number().int().positive(), P1: z.number().int().positive(), P2: z.number().int().positive(), P3: z.number().int().positive() }),
  actions: z.object({ P0: z.number().int().positive(), P1: z.number().int().positive(), P2: z.number().int().positive(), P3: z.number().int().positive() }),
  report: z.object({ P0: z.number().int().positive(), P1: z.number().int().positive(), P2: z.number().int().positive(), P3: z.number().int().positive() }),
});
export type ApprovalTtlByKindAndPriority = z.infer<typeof approvalTtlSchema>;

export const approvalKindPolicySchema = z.object({
  anyOf: z.array(roleCodeSchema).min(1),
  requireSeparateApprover: z.boolean(),
});

export const approvalPolicySchema = z.object({
  eligibleRolesByKind: z.object({
    scope: approvalKindPolicySchema,
    root_cause: approvalKindPolicySchema,
    actions: approvalKindPolicySchema,
    report: approvalKindPolicySchema,
  }),
  /** actions 审批按措施类别追加会签角色组（process / equipment）。 */
  actionCountersignRoles: z.object({
    process: z.array(roleCodeSchema).min(1),
    equipment: z.array(roleCodeSchema).min(1),
  }),
  /**
   * 是否启用 actions 按措施类别追加会签组（默认 true，保留多签引擎能力）。
   * 试点演示策略设为 false：每类审批仅需 1 名合资格审批人（单人审批），不再为每张措施单切换多人。
   */
  actionCountersignEnabled: z.boolean().optional(),
  reasonCodes: z.array(z.string().min(1)).min(1),
});
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;

/* ------------------------------------------------------------------ */
/* Business calendar / Probe policy / Freshness policy                 */
/* ------------------------------------------------------------------ */

export const businessCalendarSchema = z.object({
  id: z.string().min(1),
  timezoneOffsetMinutes: z.number().int().min(-720).max(840),
  /** ISO weekday：1=周一 … 7=周日。 */
  workingDays: z.array(z.number().int().min(1).max(7)).min(1),
  /** 每个工作日的工作时段（本地分钟，从 00:00 起），例如 540–720 = 09:00–12:00。 */
  sessions: z.array(z.object({ startMinute: z.number().int().min(0).max(1440), endMinute: z.number().int().min(0).max(1440) })).min(1),
  /** 节假日（本地日期 YYYY-MM-DD）。 */
  holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
});
export type BusinessCalendar = z.infer<typeof businessCalendarSchema>;

export const ovenRetestRuleSchema = z
  .object({
    oven: z.string().min(1),
    zone: z.number().int().min(1),
    recipe: z.string().min(1),
    baselineC: z.number(),
    supportBelowC: z.number(),
    refuteAtOrAboveC: z.number(),
    policyVersion: z.string().min(1),
    calibratedBy: z.string().min(1),
    calibratedAt: isoDateTimeSchema,
    msaRef: z.string().min(1).optional(),
  })
  .refine((rule) => rule.supportBelowC < rule.refuteAtOrAboveC, {
    message: 'supportBelowC must be lower than refuteAtOrAboveC',
  });
export type OvenRetestRule = z.infer<typeof ovenRetestRuleSchema>;

export const probePolicySchema = z.object({
  ovenRetest: z.array(ovenRetestRuleSchema),
  spiCpkMin: z.number().positive().optional(),
});
export type ProbePolicy = z.infer<typeof probePolicySchema>;

export const freshnessRuleSchema = z.object({
  /** 证据最大可接受年龄（分钟）；null 代表参考材料不受时间新鲜度限制。 */
  maxAgeMinutes: z.number().int().positive().nullable(),
  maxFutureSkewSec: z.number().int().nonnegative(),
});
export type FreshnessRule = z.infer<typeof freshnessRuleSchema>;

export const freshnessPolicySchema = z.record(z.string().min(1), freshnessRuleSchema);
export type FreshnessPolicy = z.infer<typeof freshnessPolicySchema>;

export const writeToolsModeSchema = z.enum(['disabled', 'ask']);
export type WriteToolsMode = z.infer<typeof writeToolsModeSchema>;

export const runPolicySnapshotSchema = z.object({
  policyId: z.string().min(1),
  guideVersion: z.string().min(1),
  runtimeVersion: z.string().min(1),
  /** MVP 固定 disabled；开启写工具需单独安全验收。 */
  writeTools: writeToolsModeSchema,
  /** 审批超时始终 fail closed。 */
  approvalOnTimeout: z.literal('reject'),
  maxWallClockMin: z.number().int().positive(),
  maxTokensK: z.number().int().positive(),
  maxToolCalls: z.number().int().positive(),
  /** 单次工具调用总时限（含重试与退避），不是每次尝试的时限。 */
  toolTimeoutSec: z.number().int().positive(),
  maxRetriesPerQuery: z.number().int().nonnegative(),
  retryBackoffMs: z.array(z.number().int().nonnegative()).min(1),
  maxEvidenceRounds: z.number().int().positive(),
  /** 审批到期前提醒（提前分钟数）；默认 T-30m / T-5m，由 Host SLA 扫描写入通知 Outbox。 */
  approvalReminderMinutes: z.array(z.number().int().positive()).default([30, 5]),
  approvalTtl: approvalTtlSchema,
  businessCalendar: businessCalendarSchema,
  approvalPolicy: approvalPolicySchema,
  probePolicy: probePolicySchema,
  freshnessPolicy: freshnessPolicySchema,
  traceRetentionDays: z.number().int().positive(),
});
export type RunPolicySnapshot = z.infer<typeof runPolicySnapshotSchema>;

export const runBudgetSchema = z.object({
  runId: z.string().min(1),
  startedAt: isoDateTimeSchema,
  toolCallsUsed: z.number().int().nonnegative(),
  tokensUsedK: z.number().min(0),
});
export type RunBudget = z.infer<typeof runBudgetSchema>;

/* ------------------------------------------------------------------ */
/* Trace events & case projection                                      */
/* ------------------------------------------------------------------ */

export const TRACE_EVENT_TYPES = [
  'case_created',
  'context_assembled',
  'run_started',
  'run_paused',
  'run_resumed',
  'run_completed',
  'run_failed',
  'stage_changed',
  'scope_updated',
  'agent_message',
  'human_note_added',
  'tool_requested',
  'tool_decision',
  'tool_result',
  'evidence_registered',
  'evidence_withdrawn',
  'evidence_reused',
  'fact_updated',
  'hypothesis_created',
  'hypothesis_updated',
  'approval_requested',
  'approval_signed',
  'approval_decided',
  'report_drafted',
  'workflow_meta_updated',
  'case_closed',
] as const;
export const traceEventTypeSchema = z.enum(TRACE_EVENT_TYPES);
export type TraceEventType = z.infer<typeof traceEventTypeSchema>;

export const traceEventSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().positive(),
  caseId: z.string().min(1),
  runId: z.string().min(1),
  type: traceEventTypeSchema,
  occurredAt: isoDateTimeSchema,
  schemaVersion: z.number().int().positive(),
  actor: actorSchema,
  stage: investigationStageSchema.optional(),
  summary: z.string().min(1).max(2000),
  payload: z.record(z.string(), z.unknown()).optional(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  hypothesisIds: z.array(z.string().min(1)).optional(),
  prevHash: sha256HexSchema,
  contentHash: sha256HexSchema,
});
export type TraceEvent = z.infer<typeof traceEventSchema>;

export const caseProjectionSchema = z.object({
  id: z.string().min(1),
  issueId: z.string().min(1).optional(),
  title: z.string().min(1),
  priority: prioritySchema,
  stage: investigationStageSchema,
  status: caseStatusSchema,
  owner: z.string().min(1),
  ownerUserId: z.string().min(1),
  factory: z.string().min(1),
  line: z.string().min(1),
  product: z.string().min(1),
  defect: z.string().min(1),
  paused: z.boolean(),
  activeRunId: z.string().min(1).nullable(),
  lastSeq: z.number().int().nonnegative(),
  scope: scopeInfoSchema,
  evidence: z.record(z.string(), evidenceSchema),
  withdrawnEvidence: z.record(z.string(), evidenceSchema),
  hypotheses: z.record(z.string(), hypothesisSchema),
  facts: z.record(z.string(), caseFactSchema),
  approvals: z.record(z.string(), approvalSchema),
  reportVersion: z.string().min(1).nullable(),
  reportHash: sha256HexSchema.nullable(),
  reportCitationCheck: z.enum(['passed', 'failed']).nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type CaseProjection = z.infer<typeof caseProjectionSchema>;

/* ------------------------------------------------------------------ */
/* Tool result / source health (serializable parts)                    */
/* ------------------------------------------------------------------ */

export const sourceHealthSchema = z.object({
  sourceSystem: z.string().min(1),
  status: sourceHealthStatusSchema,
  latencyMs: z.number().int().nonnegative().optional(),
  lastSyncAt: isoDateTimeSchema.optional(),
  note: z.string().min(1).optional(),
});
export type SourceHealth = z.infer<typeof sourceHealthSchema>;

export const toolOutcomeSchema = z.enum(['ok', 'partial', 'error', 'denied', 'ask']);
export type ToolOutcome = z.infer<typeof toolOutcomeSchema>;

/* ------------------------------------------------------------------ */
/* Common request schemas                                              */
/* ------------------------------------------------------------------ */

export const startInvestigationInputSchema = z.object({
  caseId: z.string().min(1),
  runId: z.string().min(1),
  issueId: z.string().min(1).optional(),
  title: z.string().min(1).max(200),
  priority: prioritySchema,
  owner: z.string().min(1),
  factory: z.string().min(1),
  line: z.string().min(1),
  product: z.string().min(1),
  defect: z.string().min(1),
  initialScope: scopeInfoSchema,
});
export type StartInvestigationInput = z.infer<typeof startInvestigationInputSchema>;

export const approvalDecisionRequestSchema = z.object({
  approvalId: z.string().min(1),
  decision: approvalDecisionSchema,
  comment: z.string().trim().min(1, '审批意见为必填项').max(2000),
  reasonCode: z.string().trim().min(1).max(64).optional(),
  idempotencyKey: z.string().min(1).optional(),
});
export type ApprovalDecisionRequest = z.infer<typeof approvalDecisionRequestSchema>;

export const reportDraftInputSchema = z.object({
  version: z.string().min(1),
  content: z.string().min(1).max(500_000),
  sections: z.array(z.string().min(1)).optional(),
  citationCheck: z.enum(['passed', 'failed']),
});
export type ReportDraftInput = z.infer<typeof reportDraftInputSchema>;
