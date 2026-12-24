/**
 * src/server/view-mappers.ts
 *
 * 核心 CaseProjection（v2）→ Web 调查工作台 ViewModel 的映射。
 * Web 视图是只读投影；所有业务规则以 shared/quality-contract + Harness / fold 为准。
 */
import type {
  Approval as CoreApproval,
  CaseProjection,
  Evidence as CoreEvidence,
  Hypothesis as CoreHypothesis,
  RunPolicySnapshot,
  ScopeInfo as CoreScope,
  TraceEvent,
} from '../../shared/quality-contract';
import type {
  Approval as WebApproval,
  CaseFact as WebCaseFact,
  Evidence as WebEvidence,
  Hypothesis as WebHypothesis,
  InvestigationCase,
  ScopeInfo as WebScope,
} from '../../web/src/types';
import type { WorkflowMeta } from './workflow-meta';

export function formatCustomerRisk(risk: CoreScope['customerRisk']): string {
  switch (risk) {
    case 'no_shipment':
      return '已确认：无出货';
    case 'shipped':
      return '已确认：已出货';
    case 'customer_affected':
      return '已确认：客户受影响';
    default:
      return '待确认';
  }
}

function shortDate(iso: string, timezone = 'Asia/Shanghai'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: '2-digit', day: '2-digit' }).formatToParts(date);
    const month = parts.find((part) => part.type === 'month')?.value ?? '01';
    const day = parts.find((part) => part.type === 'day')?.value ?? '01';
    return `${month}/${day}`;
  } catch {
    return `${String(date.getUTCMonth() + 1).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}`;
  }
}

export function toWebScope(scope: CoreScope): WebScope {
  const from = shortDate(scope.timeWindow.from, scope.timeWindow.timezone);
  const to = shortDate(scope.timeWindow.to, scope.timeWindow.timezone);
  return {
    productBatch: `${scope.products.join(' / ')} · ${scope.batches} 批`,
    equipment: scope.equipmentIds.length > 0 ? scope.equipmentIds.join(' · ') : '待确认',
    window: from === to ? from : `${from} – ${to}`,
    customerRisk: formatCustomerRisk(scope.customerRisk),
    batches: scope.batches,
    units: scope.units,
    confirmed: scope.confirmed,
    summary: scope.summary,
    exclusions: scope.exclusions.length > 0 ? scope.exclusions.join('、') : '无',
    structured: {
      factories: [...scope.factories],
      lines: [...scope.lines],
      products: [...scope.products],
      equipmentIds: [...scope.equipmentIds],
      lotIds: [...scope.lotIds],
      timeWindow: { ...scope.timeWindow },
      batches: scope.batches,
      units: scope.units,
      customerRisk: scope.customerRisk,
      confirmed: scope.confirmed,
      exclusions: [...scope.exclusions],
      summary: scope.summary,
    },
  };
}

export function toWebEvidence(evidence: CoreEvidence): WebEvidence {
  return {
    id: evidence.id,
    caseId: evidence.caseId,
    kind: evidence.kind,
    claim: evidence.claim,
    ...(evidence.detail ? { detail: evidence.detail } : {}),
    ...(evidence.payloadPreview ? { payloadPreview: evidence.payloadPreview } : {}),
    provenance: { ...evidence.provenance },
    status: evidence.status,
    limitations: [...evidence.limitations],
    ...(evidence.freshness ? { freshness: evidence.freshness } : {}),
  };
}

export function toWebHypothesis(hypothesis: CoreHypothesis): WebHypothesis {
  return {
    id: hypothesis.id,
    caseId: hypothesis.caseId,
    category: hypothesis.category,
    statement: hypothesis.statement,
    supportingEvidenceIds: [...hypothesis.supportingEvidenceIds],
    refutingEvidenceIds: [...hypothesis.refutingEvidenceIds],
    missingEvidence: [...hypothesis.missingEvidence],
    ...(hypothesis.verificationProbe
      ? { verificationProbe: { ...hypothesis.verificationProbe, toolIds: [...hypothesis.verificationProbe.toolIds] } }
      : {}),
    status: hypothesis.status,
    ...(typeof hypothesis.confidence === 'number' ? { confidence: hypothesis.confidence } : {}),
    ...(hypothesis.note ? { note: hypothesis.note } : {}),
    ...(hypothesis.supersedes ? { supersedes: hypothesis.supersedes } : {}),
  };
}

export function toWebApproval(approval: CoreApproval): WebApproval {
  return {
    id: approval.id,
    caseId: approval.caseId,
    kind: approval.kind,
    title: approval.title,
    summary: approval.summary,
    ...(approval.details ? { details: approval.details } : {}),
    ...(approval.impact ? { impact: approval.impact } : {}),
    ...(approval.risk ? { risk: approval.risk } : {}),
    evidenceIds: [...approval.evidenceIds],
    requestedAt: approval.requestedAt,
    expiresAt: approval.expiresAt,
    initialDurationSec: approval.initialDurationSec,
    status: approval.status,
    ...(approval.comment ? { comment: approval.comment } : {}),
    ...(approval.decidedAt ? { decidedAt: approval.decidedAt } : {}),
    ...(approval.decidedBy ? { decidedBy: approval.decidedBy } : {}),
    ...(approval.resubmits ? { resubmits: approval.resubmits } : {}),
    ...(approval.calendarId ? { calendarId: approval.calendarId } : {}),
    requestedBy: { ...approval.requestedBy },
    target: {
      ...approval.target,
      ...(approval.target.actionIds ? { actionIds: [...approval.target.actionIds] } : {}),
    },
    requiredApproverGroups: approval.requiredApproverGroups.map((group) => [...group]),
    requireSeparateApprover: approval.requireSeparateApprover,
    signatures: approval.signatures.map((signature) => ({ ...signature, roles: [...signature.roles] })),
    ...(approval.reasonCode ? { reasonCode: approval.reasonCode } : {}),
  };
}

export function assembleCaseView(input: {
  base: InvestigationCase;
  projection: CaseProjection;
  meta: WorkflowMeta;
  policy: RunPolicySnapshot;
  traceEvents: TraceEvent[];
}): InvestigationCase {
  const { base, projection, meta, policy, traceEvents } = input;
  const hypotheses = Object.values(projection.hypotheses)
    .map(toWebHypothesis)
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const evidence = Object.values(projection.evidence).map(toWebEvidence);
  const withdrawnEvidence = Object.values(projection.withdrawnEvidence).map(toWebEvidence);
  const facts: WebCaseFact[] = Object.values(projection.facts)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((fact) => ({
      id: fact.id,
      claim: fact.claim,
      evidenceIds: [...fact.evidenceIds],
      status: fact.status,
    }));
  const runToolResults = traceEvents.filter(
    (event) => event.caseId === projection.id && event.type === 'tool_result',
  ).length;
  const toolCallsUsed = Math.max(meta.toolCallsBaseline ?? 0, runToolResults);

  return {
    id: projection.id,
    issueId: projection.issueId ?? base.issueId,
    title: projection.title,
    priority: projection.priority,
    status: projection.status,
    stage: projection.stage,
    factory: projection.factory,
    line: projection.line,
    product: projection.product,
    defect: projection.defect,
    owner: projection.owner,
    ownerRole: meta.ownerRole,
    updatedAtLabel: meta.updatedAtLabel,
    paused: projection.paused,
    runId: base.runId,
    ...(base.archived ? { archived: true } : {}),
    conclusion: structuredClone(meta.conclusion),
    timeline: structuredClone(meta.timeline),
    hypotheses,
    facts,
    evidence,
    ...(withdrawnEvidence.length > 0 ? { withdrawnEvidence } : {}),
    scope: toWebScope(projection.scope),
    nextSteps: structuredClone(meta.nextSteps),
    ...(meta.actionPlan ? { actionPlan: structuredClone(meta.actionPlan) } : {}),
    budget: {
      maxWallClockMin: policy.maxWallClockMin,
      maxToolCalls: policy.maxToolCalls,
      toolCallsUsed,
      maxTokensK: policy.maxTokensK,
      tokensUsedK: meta.tokenK ?? base.budget.tokensUsedK,
    },
  };
}

/** 空范围的展示（新建案件 S0）。 */
export function initialEmptyConclusion(): InvestigationCase['conclusion'] {
  return {
    confidence: '低',
    text: '尚未开始取证。请补充缺陷现象、发现时间窗与涉及批次；Harness 不会臆造缺失的批次或时间。',
    updatedAtLabel: '刚刚',
  };
}
