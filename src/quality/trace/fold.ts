/**
 * src/quality/trace/fold.ts
 *
 * 纯函数事件折叠：从只增 Trace 重建 Case 当前投影。
 * 不读取当前时间、不执行 I/O、不写事件；任何不变量破坏都抛出 CaseFoldError（fail closed）。
 *
 * v2（2026-12-22 评审后）：
 * - 授权 / 审批对象绑定 / 多签 / 四眼原则下沉到 fold；
 * - 历史审批可引用已撤回证据快照，但新假设 / 事实 / 新审批不得引用撤回证据；
 * - confirmed 假设需人工写入 + approved root_cause 审批（绑定假设内容哈希）+ 至少一条 verified 支持证据 + 探针完成；
 * - completed 需 report 审批（绑定 reportVersion + reportHash）且 citationCheck=passed。
 */
import { z } from 'zod';
import {
  approvalSchema,
  approvalSignatureSchema,
  caseFactSchema,
  caseProjectionSchema,
  evidenceSchema,
  hypothesisSchema,
  investigationStageSchema,
  prioritySchema,
  scopeInfoSchema,
  sha256HexSchema,
  traceEventSchema,
  type Approval,
  type ApprovalSignature,
  type CaseProjection,
  type Evidence,
  type Hypothesis,
  type TraceEvent,
} from '../../../shared/quality-contract';
import { isLegalStageEdge } from '../investigation/state-machine';
import { hypothesisBindingHash, sha256Hex } from '../canonical';

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type CaseFoldErrorCode =
  | 'MISSING_CASE_CREATED'
  | 'CASE_MISMATCH'
  | 'INVALID_EVENT_ORDER'
  | 'INVALID_PAYLOAD'
  | 'DUPLICATE_ID'
  | 'UNKNOWN_ENTITY'
  | 'INVALID_STATE'
  | 'STAGE_MISMATCH'
  | 'ILLEGAL_STAGE_TRANSITION'
  | 'DANGLING_EVIDENCE_REF'
  | 'WITHDRAWN_EVIDENCE_REF'
  | 'FACT_WITHOUT_EVIDENCE'
  | 'FACT_REQUIRES_VERIFIED_EVIDENCE'
  | 'CONFLICTING_EVIDENCE_RELATION'
  | 'PENDING_APPROVAL_ALREADY_EXISTS'
  | 'APPROVAL_NOT_PENDING'
  | 'APPROVAL_EXPIRED_AT_DECISION'
  | 'APPROVAL_TARGET_INVALID'
  | 'APPROVAL_SIGNATURE_INVALID'
  | 'APPROVAL_NOT_FULLY_SIGNED'
  | 'APPROVER_NOT_ELIGIBLE'
  | 'SEPARATION_OF_DUTIES_VIOLATION'
  | 'APPROVAL_ACTOR_ROLE_INVALID'
  | 'REPORT_HASH_MISMATCH'
  | 'REPORT_CITATION_CHECK_FAILED'
  | 'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL'
  | 'CONFIRMED_HYPOTHESIS_WITHOUT_VERIFIED_SUPPORT'
  | 'CONFIRMED_HYPOTHESIS_PROBE_NOT_DONE'
  | 'HYPOTHESIS_ALREADY_CONFIRMED'
  | 'SCOPE_CONFIRMATION_REQUIRES_APPROVAL'
  | 'SCOPE_ALREADY_CONFIRMED'
  | 'PENDING_APPROVALS_REMAIN';

export class CaseFoldError extends Error {
  readonly code: CaseFoldErrorCode;
  readonly seq?: number;

  constructor(code: CaseFoldErrorCode, message: string, seq?: number) {
    super(message);
    this.name = 'CaseFoldError';
    this.code = code;
    this.seq = seq;
  }
}

/* ------------------------------------------------------------------ */
/* Payload schemas (fold boundary = runtime validation)                */
/* ------------------------------------------------------------------ */

const caseCreatedPayloadSchema = z.object({
  issueId: z.string().min(1).optional(),
  title: z.string().min(1),
  priority: prioritySchema,
  owner: z.string().min(1),
  ownerUserId: z.string().min(1),
  factory: z.string().min(1),
  line: z.string().min(1),
  product: z.string().min(1),
  defect: z.string().min(1),
  initialScope: scopeInfoSchema,
});

const stageChangedPayloadSchema = z.object({
  from: investigationStageSchema,
  to: investigationStageSchema,
  guard: z.string().min(1).optional(),
});

const scopeUpdatedPayloadSchema = z.object({ scope: scopeInfoSchema });
const evidenceRegisteredPayloadSchema = z.object({ evidence: evidenceSchema });

const evidenceWithdrawnPayloadSchema = z.object({
  evidenceId: z.string().min(1),
  reason: z.string().min(1),
});

const factUpdatedPayloadSchema = z.object({ fact: caseFactSchema });
const hypothesisCreatedPayloadSchema = z.object({ hypothesis: hypothesisSchema });
const hypothesisUpdatedPayloadSchema = z.object({ hypothesis: hypothesisSchema });
const approvalRequestedPayloadSchema = z.object({ approval: approvalSchema });

const approvalSignedPayloadSchema = z.object({
  approvalId: z.string().min(1),
  signature: approvalSignatureSchema,
});

const approvalDecidedPayloadSchema = z.object({
  approvalId: z.string().min(1),
  decision: z.enum(['approved', 'returned', 'rejected', 'expired']),
  comment: z.string().optional(),
  reasonCode: z.string().min(1).max(64).optional(),
  decidedBy: z.string().min(1).optional(),
  decidedAt: z.string().min(1).optional(),
  signature: approvalSignatureSchema.optional(),
});

const reportDraftedPayloadSchema = z.object({
  version: z.string().min(1),
  contentHash: sha256HexSchema,
  content: z.string().min(1).optional(),
  sections: z.array(z.string().min(1)).optional(),
  citationCheck: z.enum(['passed', 'failed']),
});

const workflowMetaUpdatedPayloadSchema = z.object({
  meta: z.record(z.string(), z.unknown()),
});

const runCompletedPayloadSchema = z.object({
  status: z.enum(['completed', 'unlocated']),
  reportVersion: z.string().min(1).optional(),
  outcome: z.string().min(1).optional(),
});

const runFailedPayloadSchema = z.object({
  errorCode: z.string().min(1),
  recoverable: z.boolean().optional(),
});

const runStartedPayloadSchema = z.object({
  runId: z.string().min(1).optional(),
  policy: z.record(z.string(), z.unknown()).optional(),
});

const caseClosedPayloadSchema = z.object({ reason: z.string().min(1).optional() });
const loosePayloadSchema = z.record(z.string(), z.unknown());

/* ------------------------------------------------------------------ */
/* Reference & authorization validation                                */
/* ------------------------------------------------------------------ */

export interface ReferenceIssue {
  code: CaseFoldErrorCode;
  message: string;
  entityId: string;
  evidenceId?: string;
}

function findApprovedApproval(
  projection: CaseProjection,
  predicate: (approval: Approval) => boolean,
): Approval | undefined {
  return Object.values(projection.approvals).find(
    (approval) => approval.status === 'approved' && predicate(approval),
  );
}

/** 校验审批对象绑定是否与当前投影一致（用于 approval_requested 与 approval_decided/approved）。 */
function validateApprovalTargetBinding(projection: CaseProjection, approval: Approval, seq?: number): void {
  const target = approval.target;
  const fail = (message: string): never => {
    throw new CaseFoldError('APPROVAL_TARGET_INVALID', message, seq);
  };

  if (approval.kind === 'scope') {
    if (target.type !== 'scope') fail(`scope 审批 ${approval.id} 的 target.type 必须为 scope。`);
    if (!target.contentHash) fail(`scope 审批 ${approval.id} 缺少 target.contentHash。`);
    if (projection.scope.confirmed) fail('调查范围已经确认，不能再发起或批准 scope 审批。');
    if (sha256Hex(projection.scope) !== target.contentHash) {
      fail(`scope 审批 ${approval.id} 的 contentHash 与当前范围草稿不一致（范围在审批期间被修改）。`);
    }
    return;
  }

  if (approval.kind === 'root_cause') {
    if (target.type !== 'hypothesis' || !target.hypothesisId) {
      fail(`root_cause 审批 ${approval.id} 必须绑定 hypothesisId。`);
      return;
    }
    const hypothesis = projection.hypotheses[target.hypothesisId];
    if (!hypothesis) fail(`root_cause 审批 ${approval.id} 绑定的假设 ${target.hypothesisId} 不存在。`);
    if (hypothesis && hypothesis.status === 'confirmed') {
      fail(`假设 ${target.hypothesisId} 已确认，不能再发起/批准 root_cause 审批。`);
    }
    if (hypothesis && hypothesis.status === 'refuted') {
      fail(`假设 ${target.hypothesisId} 已被排除，不能作为根因候选。`);
    }
    if (!target.contentHash) fail(`root_cause 审批 ${approval.id} 缺少 target.contentHash。`);
    if (hypothesis && hypothesisBindingHash(hypothesis) !== target.contentHash) {
      fail(`root_cause 审批 ${approval.id} 的 contentHash 与假设 ${target.hypothesisId} 当前内容不一致。`);
    }
    return;
  }

  if (approval.kind === 'actions') {
    if (target.type !== 'action_plan') fail(`actions 审批 ${approval.id} 的 target.type 必须为 action_plan。`);
    if (!target.version || !target.contentHash) {
      fail(`actions 审批 ${approval.id} 必须绑定 actionPlan.version 与 contentHash。`);
    }
    if (!target.actionIds || target.actionIds.length === 0) {
      fail(`actions 审批 ${approval.id} 必须绑定 actionIds。`);
    }
    return;
  }

  // report
  if (target.type !== 'report') fail(`report 审批 ${approval.id} 的 target.type 必须为 report。`);
  if (!projection.reportVersion || !projection.reportHash) {
    fail(`report 审批 ${approval.id} 需要先装配报告草稿（report_drafted）。`);
    return;
  }
  if (projection.reportCitationCheck !== 'passed') {
    throw new CaseFoldError(
      'REPORT_CITATION_CHECK_FAILED',
      `报告 ${projection.reportVersion} 的引用校验未通过（citationCheck=${String(projection.reportCitationCheck)}），不能发起/批准签核。`,
      seq,
    );
  }
  if (target.version !== projection.reportVersion || target.contentHash !== projection.reportHash) {
    fail(`report 审批 ${approval.id} 绑定的版本/哈希与当前报告（${projection.reportVersion}）不一致。`);
  }
}

function validateSignatureForGroup(
  approval: Approval,
  signature: ApprovalSignature,
  seq?: number,
): void {
  const group = approval.requiredApproverGroups[signature.groupIndex];
  if (!group) {
    throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `签名分组索引 ${signature.groupIndex} 越界。`, seq);
  }
  if (approval.requireSeparateApprover && signature.userId === approval.requestedBy.userId) {
    throw new CaseFoldError(
      'SEPARATION_OF_DUTIES_VIOLATION',
      `审批 ${approval.id} 要求申请人与审批人分离：${signature.userId} 是申请人，不能批准。`,
      seq,
    );
  }
  if (!signature.roles.some((role) => group.includes(role))) {
    throw new CaseFoldError(
      'APPROVER_NOT_ELIGIBLE',
      `签名角色 [${signature.roles.join(', ')}] 不满足审批 ${approval.id} 第 ${signature.groupIndex + 1} 组要求 [${group.join(', ')}]。`,
      seq,
    );
  }
  if (Date.parse(signature.signedAt) > Date.parse(approval.expiresAt)) {
    throw new CaseFoldError('APPROVAL_EXPIRED_AT_DECISION', `签名时间晚于审批 ${approval.id} 的到期时间。`, seq);
  }
  if (approval.signatures.some((existing) => existing.groupIndex === signature.groupIndex)) {
    throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `审批 ${approval.id} 的第 ${signature.groupIndex + 1} 组已有签名。`, seq);
  }
  if (approval.signatures.some((existing) => existing.userId === signature.userId)) {
    throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `审批 ${approval.id} 不允许同一用户（${signature.userId}）重复签名。`, seq);
  }
}

function allGroupsSatisfied(approval: Approval, signatures: ApprovalSignature[]): boolean {
  if (signatures.length !== approval.requiredApproverGroups.length) return false;
  const covered = new Set(signatures.map((signature) => signature.groupIndex));
  return approval.requiredApproverGroups.every((_, index) => covered.has(index));
}

export function validateProjectionReferences(projection: CaseProjection): ReferenceIssue[] {
  const issues: ReferenceIssue[] = [];

  const activeEvidence = (id: string): Evidence | undefined => projection.evidence[id];
  const withdrawn = (id: string): boolean =>
    Object.prototype.hasOwnProperty.call(projection.withdrawnEvidence, id);

  const checkActiveEvidenceRef = (entityId: string, evidenceId: string): Evidence | undefined => {
    const active = activeEvidence(evidenceId);
    if (active) return active;
    issues.push({
      code: withdrawn(evidenceId) ? 'WITHDRAWN_EVIDENCE_REF' : 'DANGLING_EVIDENCE_REF',
      message: withdrawn(evidenceId)
        ? `${entityId} 引用了已撤回证据 ${evidenceId}，撤回证据不得用于当前推断。`
        : `${entityId} 引用了不存在的证据 ${evidenceId}。`,
      entityId,
      evidenceId,
    });
    return undefined;
  };

  for (const hypothesis of Object.values(projection.hypotheses)) {
    const supporting: Evidence[] = [];
    for (const evidenceId of hypothesis.supportingEvidenceIds) {
      const evidence = checkActiveEvidenceRef(hypothesis.id, evidenceId);
      if (evidence) supporting.push(evidence);
    }
    for (const evidenceId of hypothesis.refutingEvidenceIds) {
      checkActiveEvidenceRef(hypothesis.id, evidenceId);
    }
    const supportSet = new Set(hypothesis.supportingEvidenceIds);
    for (const evidenceId of hypothesis.refutingEvidenceIds) {
      if (supportSet.has(evidenceId)) {
        issues.push({
          code: 'CONFLICTING_EVIDENCE_RELATION',
          message: `${hypothesis.id} 同时把 ${evidenceId} 列为支持与反驳证据。`,
          entityId: hypothesis.id,
          evidenceId,
        });
      }
    }
    if (hypothesis.supersedes) {
      if (hypothesis.supersedes === hypothesis.id) {
        issues.push({
          code: 'CONFLICTING_EVIDENCE_RELATION',
          message: `${hypothesis.id} 不能 supersedes 自身。`,
          entityId: hypothesis.id,
        });
      } else if (!Object.prototype.hasOwnProperty.call(projection.hypotheses, hypothesis.supersedes)) {
        issues.push({
          code: 'CONFLICTING_EVIDENCE_RELATION',
          message: `${hypothesis.id} supersedes 了不存在的假设 ${hypothesis.supersedes}。`,
          entityId: hypothesis.id,
        });
      }
    }
    if (hypothesis.status === 'confirmed') {
      if (!supporting.some((evidence) => evidence.status === 'verified')) {
        issues.push({
          code: 'CONFIRMED_HYPOTHESIS_WITHOUT_VERIFIED_SUPPORT',
          message: `已确认假设 ${hypothesis.id} 必须至少有一条 verified 支持证据。`,
          entityId: hypothesis.id,
        });
      }
      if (hypothesis.verificationProbe && hypothesis.verificationProbe.status !== 'done') {
        issues.push({
          code: 'CONFIRMED_HYPOTHESIS_PROBE_NOT_DONE',
          message: `已确认假设 ${hypothesis.id} 的已定义验证探针必须为 done。`,
          entityId: hypothesis.id,
        });
      }
      const approval = findApprovedApproval(
        projection,
        (item) =>
          item.kind === 'root_cause' &&
          item.target.type === 'hypothesis' &&
          item.target.hypothesisId === hypothesis.id &&
          item.target.contentHash === hypothesisBindingHash(hypothesis),
      );
      if (!approval) {
        issues.push({
          code: 'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL',
          message: `已确认假设 ${hypothesis.id} 缺少匹配的 approved root_cause 审批（绑定内容哈希）。`,
          entityId: hypothesis.id,
        });
      }
    }
  }

  for (const fact of Object.values(projection.facts)) {
    if (fact.evidenceIds.length === 0) {
      issues.push({
        code: 'FACT_WITHOUT_EVIDENCE',
        message: `事实 ${fact.id} 没有任何 Evidence 引用；未取证陈述不能进入事实清单。`,
        entityId: fact.id,
      });
    }
    const evidence = fact.evidenceIds
      .map((evidenceId) => checkActiveEvidenceRef(fact.id, evidenceId))
      .filter((item): item is Evidence => Boolean(item));
    if (fact.status === 'verified' && !evidence.some((item) => item.status === 'verified')) {
      issues.push({
        code: 'FACT_REQUIRES_VERIFIED_EVIDENCE',
        message: `事实 ${fact.id} 标记为 verified，但没有任何 verified 证据支撑。`,
        entityId: fact.id,
      });
    }
  }

  // 历史审批允许引用随后被撤回的证据（审批快照保留），但引用必须曾经存在。
  for (const approval of Object.values(projection.approvals)) {
    for (const evidenceId of approval.evidenceIds) {
      if (!activeEvidence(evidenceId) && !withdrawn(evidenceId)) {
        issues.push({
          code: 'DANGLING_EVIDENCE_REF',
          message: `审批 ${approval.id} 引用了不存在的证据 ${evidenceId}。`,
          entityId: approval.id,
          evidenceId,
        });
      }
    }
  }

  return issues;
}

function assertNoIssues(projection: CaseProjection, event: TraceEvent): void {
  const issues = validateProjectionReferences(projection);
  if (issues.length > 0) {
    const first = issues[0];
    throw new CaseFoldError(first?.code ?? 'DANGLING_EVIDENCE_REF', issues.map((issue) => issue.message).join(' '), event.seq);
  }
}

/* ------------------------------------------------------------------ */
/* Fold                                                                */
/* ------------------------------------------------------------------ */

function parsePayload<T>(schema: z.ZodType<T>, event: TraceEvent): T {
  const parsed = schema.safeParse(event.payload ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new CaseFoldError(
      'INVALID_PAYLOAD',
      `事件 seq ${event.seq} (${event.type}) 的 payload 不合法：${detail}`,
      event.seq,
    );
  }
  return parsed.data;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function touch(projection: CaseProjection, event: TraceEvent): void {
  projection.lastSeq = event.seq;
  projection.updatedAt = event.occurredAt;
}

const TERMINAL_STATUSES = new Set(['completed', 'cancelled']);

export function foldCase(inputEvents: TraceEvent[], caseId: string): CaseProjection {
  const events = inputEvents
    .filter((event) => event.caseId === caseId)
    .map((event) => traceEventSchema.parse(event))
    .sort((a, b) => a.seq - b.seq);

  if (events.length === 0) {
    throw new CaseFoldError('MISSING_CASE_CREATED', `Trace 中不存在案件 ${caseId} 的事件。`);
  }

  let projection: CaseProjection | null = null;
  let previousSeq = 0;

  for (const event of events) {
    if (event.seq <= previousSeq) {
      throw new CaseFoldError(
        'INVALID_EVENT_ORDER',
        `案件 ${caseId} 的事件 seq 不是严格递增：${previousSeq} → ${event.seq}。`,
        event.seq,
      );
    }
    previousSeq = event.seq;

    if (!projection) {
      if (event.type !== 'case_created') {
        throw new CaseFoldError(
          'MISSING_CASE_CREATED',
          `案件 ${caseId} 的首个事件必须是 case_created，实际是 ${event.type}。`,
          event.seq,
        );
      }
      const payload = parsePayload(caseCreatedPayloadSchema, event);
      projection = {
        id: caseId,
        ...(payload.issueId ? { issueId: payload.issueId } : {}),
        title: payload.title,
        priority: payload.priority,
        stage: 'intake',
        status: 'active',
        owner: payload.owner,
        ownerUserId: payload.ownerUserId,
        factory: payload.factory,
        line: payload.line,
        product: payload.product,
        defect: payload.defect,
        paused: false,
        activeRunId: null,
        lastSeq: event.seq,
        scope: clone(payload.initialScope),
        evidence: {},
        withdrawnEvidence: {},
        hypotheses: {},
        facts: {},
        approvals: {},
        reportVersion: null,
        reportHash: null,
        reportCitationCheck: null,
        createdAt: event.occurredAt,
        updatedAt: event.occurredAt,
      };
      continue;
    }

    const current: CaseProjection = projection;

    switch (event.type) {
      case 'case_created':
        throw new CaseFoldError('DUPLICATE_ID', `案件 ${caseId} 存在重复的 case_created 事件。`, event.seq);

      case 'run_started': {
        parsePayload(runStartedPayloadSchema, event);
        if (TERMINAL_STATUSES.has(current.status)) {
          throw new CaseFoldError('INVALID_STATE', `终态案件 ${caseId} 不能启动新的 Run。`, event.seq);
        }
        const pending = Object.values(current.approvals).filter((item) => item.status === 'pending');
        if (pending.length > 0) {
          throw new CaseFoldError(
            'PENDING_APPROVALS_REMAIN',
            `案件 ${caseId} 存在待审批 ${pending.map((a) => a.id).join(', ')}，不能启动 Run。`,
            event.seq,
          );
        }
        current.activeRunId = event.runId;
        current.paused = false;
        current.status = 'active';
        break;
      }

      case 'run_paused': {
        parsePayload(loosePayloadSchema, event);
        if (TERMINAL_STATUSES.has(current.status)) {
          throw new CaseFoldError('INVALID_STATE', `终态案件 ${caseId} 不能暂停 Run。`, event.seq);
        }
        current.paused = true;
        break;
      }

      case 'run_resumed': {
        parsePayload(loosePayloadSchema, event);
        if (current.status !== 'active') {
          throw new CaseFoldError('INVALID_STATE', `只有 active 案件可以恢复 Run（当前 ${current.status}）。`, event.seq);
        }
        current.paused = false;
        break;
      }

      case 'stage_changed': {
        const payload = parsePayload(stageChangedPayloadSchema, event);
        if (payload.from !== current.stage) {
          throw new CaseFoldError(
            'STAGE_MISMATCH',
            `seq ${event.seq}: 事件声明的 from=${payload.from} 与当前阶段 ${current.stage} 不一致。`,
            event.seq,
          );
        }
        if (!isLegalStageEdge(payload.from, payload.to)) {
          throw new CaseFoldError('ILLEGAL_STAGE_TRANSITION', `seq ${event.seq}: 非法阶段迁移 ${payload.from} → ${payload.to}。`, event.seq);
        }
        current.stage = payload.to;
        break;
      }

      case 'scope_updated': {
        const payload = parsePayload(scopeUpdatedPayloadSchema, event);
        if (current.scope.confirmed) {
          throw new CaseFoldError(
            'SCOPE_ALREADY_CONFIRMED',
            '调查范围已经人工确认，Agent 不能通过 scope_updated 自行扩大或缩小范围。',
            event.seq,
          );
        }
        if (payload.scope.confirmed) {
          throw new CaseFoldError(
            'SCOPE_CONFIRMATION_REQUIRES_APPROVAL',
            'scope_updated 不能直接设置 confirmed=true；范围确认必须由 approval_decided 产生。',
            event.seq,
          );
        }
        const pendingScope = Object.values(current.approvals).find(
          (approval) => approval.kind === 'scope' && approval.status === 'pending',
        );
        if (pendingScope) {
          throw new CaseFoldError(
            'PENDING_APPROVAL_ALREADY_EXISTS',
            `scope 审批 ${pendingScope.id} 待处理期间不能修改范围草稿，否则审批对象绑定失效。`,
            event.seq,
          );
        }
        current.scope = clone(payload.scope);
        break;
      }

      case 'evidence_registered': {
        const payload = parsePayload(evidenceRegisteredPayloadSchema, event);
        const evidence = clone(payload.evidence);
        if (evidence.caseId !== caseId) {
          throw new CaseFoldError('CASE_MISMATCH', `证据 ${evidence.id} 属于案件 ${evidence.caseId}，不是 ${caseId}。`, event.seq);
        }
        if (evidence.status === 'withdrawn') {
          throw new CaseFoldError('INVALID_STATE', `新登记证据 ${evidence.id} 不能直接是 withdrawn 状态。`, event.seq);
        }
        if (
          Object.prototype.hasOwnProperty.call(current.evidence, evidence.id) ||
          Object.prototype.hasOwnProperty.call(current.withdrawnEvidence, evidence.id)
        ) {
          throw new CaseFoldError('DUPLICATE_ID', `证据 ID ${evidence.id} 已存在；旧证据不覆盖。`, event.seq);
        }
        current.evidence[evidence.id] = evidence;
        break;
      }

      case 'evidence_withdrawn': {
        const payload = parsePayload(evidenceWithdrawnPayloadSchema, event);
        const existing = current.evidence[payload.evidenceId];
        if (!existing) {
          throw new CaseFoldError('UNKNOWN_ENTITY', `要撤回的证据 ${payload.evidenceId} 不存在或已撤回。`, event.seq);
        }
        delete current.evidence[payload.evidenceId];
        const withdrawn = clone(existing);
        withdrawn.status = 'withdrawn';
        withdrawn.limitations = [...withdrawn.limitations, `已撤回：${payload.reason}`];
        current.withdrawnEvidence[payload.evidenceId] = withdrawn;
        assertNoIssues(current, event);
        break;
      }

      case 'fact_updated': {
        const payload = parsePayload(factUpdatedPayloadSchema, event);
        current.facts[payload.fact.id] = clone(payload.fact);
        assertNoIssues(current, event);
        break;
      }

      case 'hypothesis_created': {
        const payload = parsePayload(hypothesisCreatedPayloadSchema, event);
        const hypothesis = clone(payload.hypothesis);
        if (hypothesis.caseId !== caseId) {
          throw new CaseFoldError('CASE_MISMATCH', `假设 ${hypothesis.id} 属于案件 ${hypothesis.caseId}，不是 ${caseId}。`, event.seq);
        }
        if (Object.prototype.hasOwnProperty.call(current.hypotheses, hypothesis.id)) {
          throw new CaseFoldError('DUPLICATE_ID', `假设 ID ${hypothesis.id} 已存在；修订应使用新版本 + supersedes。`, event.seq);
        }
        if (hypothesis.status === 'confirmed') {
          throw new CaseFoldError('CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL', `新假设 ${hypothesis.id} 不能直接以 confirmed 创建；需先经 root_cause 审批。`, event.seq);
        }
        current.hypotheses[hypothesis.id] = hypothesis;
        assertNoIssues(current, event);
        break;
      }

      case 'hypothesis_updated': {
        const payload = parsePayload(hypothesisUpdatedPayloadSchema, event);
        const hypothesis = clone(payload.hypothesis);
        const existing = current.hypotheses[hypothesis.id];
        if (!existing) {
          throw new CaseFoldError('UNKNOWN_ENTITY', `要更新的假设 ${hypothesis.id} 不存在。`, event.seq);
        }
        if (existing.status === 'confirmed') {
          throw new CaseFoldError('HYPOTHESIS_ALREADY_CONFIRMED', `假设 ${hypothesis.id} 已确认，确认后的假设不可再修改。`, event.seq);
        }
        if (hypothesis.status === 'confirmed') {
          if (event.actor.role !== 'human' || !event.actor.id) {
            throw new CaseFoldError('APPROVAL_ACTOR_ROLE_INVALID', `假设 ${hypothesis.id} 升级为 confirmed 必须由带 userId 的人工账号写入。`, event.seq);
          }
          if (!Object.prototype.hasOwnProperty.call(current.hypotheses, hypothesis.id)) {
            throw new CaseFoldError('UNKNOWN_ENTITY', `假设 ${hypothesis.id} 不存在。`, event.seq);
          }
          const approval = findApprovedApproval(
            current,
            (item) =>
              item.kind === 'root_cause' &&
              item.target.type === 'hypothesis' &&
              item.target.hypothesisId === hypothesis.id &&
              item.target.contentHash === hypothesisBindingHash(hypothesis),
          );
          if (!approval) {
            throw new CaseFoldError(
              'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL',
              `假设 ${hypothesis.id} 缺少匹配的 approved root_cause 审批（contentHash 必须与假设内容一致）。`,
              event.seq,
            );
          }
        }
        current.hypotheses[hypothesis.id] = hypothesis;
        assertNoIssues(current, event);
        break;
      }

      case 'approval_requested': {
        const payload = parsePayload(approvalRequestedPayloadSchema, event);
        const approval = clone(payload.approval);
        if (approval.caseId !== caseId) {
          throw new CaseFoldError('CASE_MISMATCH', `审批 ${approval.id} 属于案件 ${approval.caseId}，不是 ${caseId}。`, event.seq);
        }
        if (approval.status !== 'pending') {
          throw new CaseFoldError('INVALID_STATE', `approval_requested 中的审批 ${approval.id} 必须为 pending。`, event.seq);
        }
        if (approval.signatures.length > 0) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `新提交的审批 ${approval.id} 不应自带签名。`, event.seq);
        }
        const existingPending = Object.values(current.approvals).find((item) => item.status === 'pending');
        if (existingPending) {
          throw new CaseFoldError(
            'PENDING_APPROVAL_ALREADY_EXISTS',
            `案件 ${caseId} 已有待审批 ${existingPending.id}，不能同时创建 ${approval.id}。`,
            event.seq,
          );
        }
        const existing = current.approvals[approval.id];
        if (existing) {
          throw new CaseFoldError('DUPLICATE_ID', `审批 ID ${approval.id} 已存在；重提必须使用新审批单并设置 resubmits。`, event.seq);
        }
        if (approval.resubmits) {
          const previous = current.approvals[approval.resubmits];
          if (!previous) {
            throw new CaseFoldError('UNKNOWN_ENTITY', `审批 ${approval.id} 的 resubmits 指向不存在的审批 ${approval.resubmits}。`, event.seq);
          }
          if (!['returned', 'rejected', 'expired'].includes(previous.status)) {
            throw new CaseFoldError('INVALID_STATE', `审批 ${approval.id} 只能重提 returned / rejected / expired 的审批（${previous.id} 为 ${previous.status}）。`, event.seq);
          }
        }
        // 新审批引用的证据必须当前有效（未撤回）
        for (const evidenceId of approval.evidenceIds) {
          if (!current.evidence[evidenceId]) {
            const wasWithdrawn = Object.prototype.hasOwnProperty.call(current.withdrawnEvidence, evidenceId);
            throw new CaseFoldError(
              wasWithdrawn ? 'WITHDRAWN_EVIDENCE_REF' : 'DANGLING_EVIDENCE_REF',
              `审批 ${approval.id} 引用的证据 ${evidenceId} 当前不可用。`,
              event.seq,
            );
          }
        }
        validateApprovalTargetBinding(current, approval, event.seq);
        current.approvals[approval.id] = approval;
        break;
      }

      case 'approval_signed': {
        const payload = parsePayload(approvalSignedPayloadSchema, event);
        const approval = current.approvals[payload.approvalId];
        if (!approval) {
          throw new CaseFoldError('UNKNOWN_ENTITY', `审批 ${payload.approvalId} 不存在。`, event.seq);
        }
        if (approval.status !== 'pending') {
          throw new CaseFoldError('APPROVAL_NOT_PENDING', `审批 ${approval.id} 当前状态为 ${approval.status}，不能签名。`, event.seq);
        }
        if (event.actor.role !== 'human' || !event.actor.id) {
          throw new CaseFoldError('APPROVAL_ACTOR_ROLE_INVALID', '审批签名只能由带 userId 的人工账号写入。', event.seq);
        }
        const signature = clone(payload.signature);
        if (signature.userId !== event.actor.id) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', '签名 userId 必须与事件 actor.id 一致。', event.seq);
        }
        if (!signature.roles.every((role) => (event.actor.roles ?? []).includes(role))) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', '签名 roles 必须是 actor.roles 的子集。', event.seq);
        }
        validateSignatureForGroup(approval, signature, event.seq);
        const after = [...approval.signatures, signature];
        if (allGroupsSatisfied(approval, after)) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `审批 ${approval.id} 的全部角色组已满足，应写入 approval_decided(approved) 而不是 approval_signed。`, event.seq);
        }
        approval.signatures = after;
        break;
      }

      case 'approval_decided': {
        const payload = parsePayload(approvalDecidedPayloadSchema, event);
        const approval = current.approvals[payload.approvalId];
        if (!approval) {
          throw new CaseFoldError('UNKNOWN_ENTITY', `审批 ${payload.approvalId} 不存在。`, event.seq);
        }
        if (approval.status !== 'pending') {
          throw new CaseFoldError('APPROVAL_NOT_PENDING', `审批 ${approval.id} 当前状态为 ${approval.status}，不能再次决定。`, event.seq);
        }
        const decidedAt = payload.decidedAt ?? event.occurredAt;
        const comment = payload.comment?.trim();

        if (payload.decision === 'expired') {
          if (event.actor.role !== 'system') {
            throw new CaseFoldError('APPROVAL_ACTOR_ROLE_INVALID', '审批超时失效只能由系统策略写入（actor.role=system）。', event.seq);
          }
          approval.status = 'expired';
          if (comment) approval.comment = comment;
          approval.decidedAt = decidedAt;
          approval.decidedBy = event.actor.name;
          if (!TERMINAL_STATUSES.has(current.status)) {
            current.status = 'waiting_human';
            current.paused = true;
          }
          break;
        }

        if (event.actor.role !== 'human' || !event.actor.id) {
          throw new CaseFoldError('APPROVAL_ACTOR_ROLE_INVALID', '审批决定必须由带 userId 的人工账号写入。', event.seq);
        }
        if (!comment) {
          throw new CaseFoldError('INVALID_PAYLOAD', `审批 ${approval.id} 的 ${payload.decision} 决定必须填写审批意见。`, event.seq);
        }
        if (Date.parse(decidedAt) > Date.parse(approval.expiresAt)) {
          throw new CaseFoldError(
            'APPROVAL_EXPIRED_AT_DECISION',
            `审批 ${approval.id} 已于 ${approval.expiresAt} 过期，不能再产生 ${payload.decision} 决定（fail closed）。`,
            event.seq,
          );
        }
        if (approval.requireSeparateApprover && event.actor.id === approval.requestedBy.userId) {
          throw new CaseFoldError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            `审批 ${approval.id} 要求申请人与审批人分离：${event.actor.id} 是申请人，不能审批。`,
            event.seq,
          );
        }
        const actorRoles = event.actor.roles ?? [];

        if (payload.decision === 'returned' || payload.decision === 'rejected') {
          const eligibleForAnyGroup = approval.requiredApproverGroups.some((group) =>
            actorRoles.some((role) => group.includes(role)),
          );
          if (!eligibleForAnyGroup) {
            throw new CaseFoldError('APPROVER_NOT_ELIGIBLE', `审批人角色 [${actorRoles.join(', ') || '无'}] 无权处理审批 ${approval.id}。`, event.seq);
          }
          approval.status = payload.decision;
          approval.comment = comment;
          if (payload.reasonCode) approval.reasonCode = payload.reasonCode;
          approval.decidedAt = decidedAt;
          approval.decidedBy = event.actor.name;
          if (!TERMINAL_STATUSES.has(current.status)) {
            current.status = 'waiting_human';
            current.paused = true;
          }
          break;
        }

        // decision === 'approved'：处理签名 / 多签完成
        if (!payload.signature) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', `批准审批 ${approval.id} 必须携带签名。`, event.seq);
        }
        const signature = clone(payload.signature);
        if (signature.userId !== event.actor.id) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', '签名 userId 必须与事件 actor.id 一致。', event.seq);
        }
        if (!signature.roles.every((role) => actorRoles.includes(role))) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', '签名 roles 必须是 actor.roles 的子集。', event.seq);
        }
        if (signature.signedAt !== decidedAt) {
          throw new CaseFoldError('APPROVAL_SIGNATURE_INVALID', '签名 signedAt 必须与 decidedAt 一致。', event.seq);
        }
        validateSignatureForGroup(approval, signature, event.seq);
        const after = [...approval.signatures, signature];
        if (!allGroupsSatisfied(approval, after)) {
          throw new CaseFoldError(
            'APPROVAL_NOT_FULLY_SIGNED',
            `审批 ${approval.id} 需要 ${approval.requiredApproverGroups.length} 个角色组签名，当前仅 ${after.length} 个；未满足前应使用 approval_signed。`,
            event.seq,
          );
        }
        validateApprovalTargetBinding(current, approval, event.seq);

        // 对象绑定校验通过后再更新状态
        approval.signatures = after;
        approval.status = 'approved';
        approval.comment = comment;
        if (payload.reasonCode) approval.reasonCode = payload.reasonCode;
        approval.decidedAt = decidedAt;
        approval.decidedBy = event.actor.name;
        if (approval.kind === 'scope') {
          current.scope.confirmed = true;
        }
        if (!TERMINAL_STATUSES.has(current.status)) {
          current.status = 'active';
          current.paused = false;
        }
        break;
      }

      case 'workflow_meta_updated': {
        parsePayload(workflowMetaUpdatedPayloadSchema, event);
        break;
      }

      case 'report_drafted': {
        const payload = parsePayload(reportDraftedPayloadSchema, event);
        current.reportVersion = payload.version;
        current.reportHash = payload.contentHash;
        current.reportCitationCheck = payload.citationCheck;
        break;
      }

      case 'run_completed': {
        const payload = parsePayload(runCompletedPayloadSchema, event);
        if (TERMINAL_STATUSES.has(current.status)) {
          throw new CaseFoldError('INVALID_STATE', `终态案件 ${caseId} 不能再次 run_completed。`, event.seq);
        }
        const pending = Object.values(current.approvals).filter((item) => item.status === 'pending');
        if (pending.length > 0) {
          throw new CaseFoldError(
            'PENDING_APPROVALS_REMAIN',
            `案件 ${caseId} 仍有待审批 ${pending.map((a) => a.id).join(', ')}，不能完成 Run。`,
            event.seq,
          );
        }
        if (payload.status === 'completed') {
          if (current.stage !== 'reporting') {
            throw new CaseFoldError('INVALID_STATE', `只有 S7 报告沉淀阶段才能完成结案（当前 ${current.stage}）。`, event.seq);
          }
          if (current.reportCitationCheck !== 'passed') {
            throw new CaseFoldError('REPORT_CITATION_CHECK_FAILED', '报告引用校验未通过，不能结案。', event.seq);
          }
          if (!current.reportVersion || !current.reportHash) {
            throw new CaseFoldError('REPORT_HASH_MISMATCH', '结案前必须存在 report_drafted 事件（含 contentHash）。', event.seq);
          }
          if (payload.reportVersion && payload.reportVersion !== current.reportVersion) {
            throw new CaseFoldError('REPORT_HASH_MISMATCH', `run_completed.reportVersion=${payload.reportVersion} 与已装配报告 ${current.reportVersion} 不一致。`, event.seq);
          }
          const reportApproval = findApprovedApproval(
            current,
            (item) =>
              item.kind === 'report' &&
              item.target.type === 'report' &&
              item.target.version === current.reportVersion &&
              item.target.contentHash === current.reportHash,
          );
          if (!reportApproval) {
            throw new CaseFoldError('REPORT_HASH_MISMATCH', '结案需要绑定当前报告版本与内容哈希的已批准 report 审批。', event.seq);
          }
        } else {
          // unlocated
          const rootCauseDecided = Object.values(current.approvals).some(
            (item) => item.kind === 'root_cause' && (item.status === 'approved' || item.status === 'expired'),
          );
          if (!rootCauseDecided) {
            throw new CaseFoldError('INVALID_STATE', '标记未定位前必须有 root_cause 审批决定（approved 或 expired）。', event.seq);
          }
          if (Object.values(current.hypotheses).some((hypothesis) => hypothesis.status === 'confirmed')) {
            throw new CaseFoldError('INVALID_STATE', '已存在 confirmed 根因假设的案件不能标记为未定位。', event.seq);
          }
        }
        current.status = payload.status;
        current.paused = false;
        current.activeRunId = null;
        break;
      }

      case 'run_failed': {
        parsePayload(runFailedPayloadSchema, event);
        if (!TERMINAL_STATUSES.has(current.status)) current.paused = true;
        break;
      }

      case 'case_closed': {
        parsePayload(caseClosedPayloadSchema, event);
        if (TERMINAL_STATUSES.has(current.status)) {
          throw new CaseFoldError('INVALID_STATE', `案件 ${caseId} 已处于终态 ${current.status}。`, event.seq);
        }
        const pending = Object.values(current.approvals).filter((item) => item.status === 'pending');
        if (pending.length > 0) {
          throw new CaseFoldError(
            'PENDING_APPROVALS_REMAIN',
            `关闭案件前必须先处理待审批 ${pending.map((a) => a.id).join(', ')}（fail closed）。`,
            event.seq,
          );
        }
        current.status = 'cancelled';
        current.paused = true;
        current.activeRunId = null;
        break;
      }

      // 这些事件只影响审计 / 时间线，不改变 Case 投影字段（但仍更新 lastSeq / updatedAt）。
      case 'evidence_reused':
      case 'context_assembled':
      case 'agent_message':
      case 'human_note_added':
      case 'tool_requested':
      case 'tool_decision':
      case 'tool_result':
        parsePayload(loosePayloadSchema, event);
        break;
    }

    touch(current, event);
  }

  const result = projection as CaseProjection | null;
  if (!result) {
    throw new CaseFoldError('MISSING_CASE_CREATED', `Trace 中不存在案件 ${caseId} 的事件。`);
  }
  const issues = validateProjectionReferences(result);
  if (issues.length > 0) {
    const first = issues[0];
    throw new CaseFoldError(first?.code ?? 'DANGLING_EVIDENCE_REF', issues.map((issue) => issue.message).join(' '));
  }
  return caseProjectionSchema.parse(result);
}

/** 判断某个阶段迁移是否合法（便于外部快速检查）。 */
export function canAdvanceStage(from: Parameters<typeof isLegalStageEdge>[0], to: Parameters<typeof isLegalStageEdge>[1]): boolean {
  return isLegalStageEdge(from, to);
}

export type { Hypothesis };
