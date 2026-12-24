export type InvestigationStage =
  | 'intake'
  | 'fact_finding'
  | 'scope'
  | 'hypothesis_generation'
  | 'hypothesis_testing'
  | 'root_cause_review'
  | 'actions'
  | 'reporting';

export type CaseStatus =
  | 'active'
  | 'waiting_human'
  | 'unlocated'
  | 'completed'
  | 'cancelled';

export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

export type EvidenceStatus =
  | 'observed'
  | 'verified'
  | 'disputed'
  | 'stale'
  | 'unavailable'
  | 'withdrawn';

export type EvidenceKind =
  | 'batch'
  | 'inspection'
  | 'process_param'
  | 'spc'
  | 'material'
  | 'ncr'
  | 'document'
  | 'human_validation';

export type HypothesisStatus =
  | 'open'
  | 'supported'
  | 'refuted'
  | 'inconclusive'
  | 'confirmed';

export type HypothesisCategory =
  | 'man'
  | 'machine'
  | 'material'
  | 'method'
  | 'measurement'
  | 'environment'
  | 'change'
  | 'other';

export interface SourceProvenance {
  system: string;
  sourceId: string;
  queryId: string;
  recordIds: string[];
  observedAt: string;
  asOf?: string;
  units?: string;
  timezone?: string;
  sampleSize?: string;
}

export interface Evidence {
  id: string;
  caseId: string;
  kind: EvidenceKind;
  claim: string;
  detail?: string;
  payloadPreview?: Array<{ field: string; value: string }>;
  provenance: SourceProvenance;
  status: EvidenceStatus;
  limitations: string[];
  freshness?: string;
}

export interface VerificationProbe {
  toolIds: string[];
  description: string;
  humanRequired: boolean;
  status?: 'planned' | 'done';
  resultNote?: string;
}

export interface Hypothesis {
  id: string;
  caseId: string;
  category: HypothesisCategory;
  statement: string;
  supportingEvidenceIds: string[];
  refutingEvidenceIds: string[];
  missingEvidence: string[];
  verificationProbe?: VerificationProbe;
  status: HypothesisStatus;
  confidence?: number;
  note?: string;
  supersedes?: string;
  updatedAtLabel?: string;
}

export interface CaseFact {
  id: string;
  claim: string;
  evidenceIds: string[];
  status: EvidenceStatus;
}

export interface StructuredScope {
  factories: string[];
  lines: string[];
  products: string[];
  equipmentIds: string[];
  lotIds: string[];
  timeWindow: { from: string; to: string; timezone: string };
  batches: number;
  units: number;
  customerRisk: 'unknown' | 'no_shipment' | 'shipped' | 'customer_affected';
  confirmed: boolean;
  exclusions: string[];
  summary: string;
}

export interface ScopeInfo {
  productBatch: string;
  equipment: string;
  window: string;
  customerRisk: string;
  batches: number;
  units: number;
  confirmed: boolean;
  summary: string;
  exclusions: string;
  /** 服务端投影附带的机读结构化范围（用于范围草稿编辑；只读历史种子案件可能缺省）。 */
  structured?: StructuredScope;
}

export type ActionCategory = 'quality' | 'process' | 'equipment' | 'other';

export interface ActionItem {
  id: string;
  category: ActionCategory;
  description: string;
  owner: string;
  dueAt: string;
}

export interface ActionPlan {
  version: string;
  actions: ActionItem[];
}

export type ApprovalKind = 'scope' | 'root_cause' | 'actions' | 'report';
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'returned'
  | 'rejected'
  | 'expired';

export interface ApprovalSignatureView {
  groupIndex: number;
  userId: string;
  name: string;
  roles: string[];
  comment: string;
  signedAt: string;
}

export interface Approval {
  id: string;
  caseId: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  details?: string;
  impact?: string;
  evidenceIds: string[];
  risk?: string;
  requestedAt: string;
  expiresAt: string;
  initialDurationSec: number;
  status: ApprovalStatus;
  comment?: string;
  decidedAt?: string;
  decidedBy?: string;
  /** 重提时指向上一审批单 ID；旧单保留原状态。 */
  resubmits?: string;
  /** P0 服务端投影字段（多签 / 对象绑定 / 工作日历）。 */
  calendarId?: string;
  requestedBy?: { userId: string; name: string };
  target?: {
    type: 'scope' | 'hypothesis' | 'action_plan' | 'report';
    version?: string;
    contentHash?: string;
    hypothesisId?: string;
    actionIds?: string[];
  };
  requiredApproverGroups?: string[][];
  requireSeparateApprover?: boolean;
  signatures?: ApprovalSignatureView[];
  reasonCode?: string;
}

export type TimelineKind = 'agent' | 'plan' | 'warning' | 'human' | 'approval';

export interface TimelineItem {
  id: string;
  time: string;
  kind: TimelineKind;
  meta: string;
  title: string;
  code?: string;
  result?: string;
  warning?: string;
  evidenceIds?: string[];
  traceSeq?: number;
}

export type NextStepKind = 'spi_thickness' | 'oven_retest' | 'similar_cases' | 'pi_suggested' | 'generic';

export interface ProbeContext {
  line?: string;
  oven?: string;
  zone?: number;
  recipe?: string;
  targetHypothesisId?: string;
  /** 通用模板探针使用：只读工具 ID（如 mes.query_lots）与时间窗。 */
  toolId?: string;
  range?: string;
  /** pi_suggested 探针的工具参数，来自模型建议且已通过 Host 校验（执行时仍走工具拦截）。 */
  params?: Record<string, unknown>;
  /** pi_suggested 探针的建议理由（模型输出，已过注入扫描）。 */
  rationale?: string;
  /** pi_suggested 探针的预期证据（模型输出，已过注入扫描）。 */
  expectedEvidence?: string;
  /** 探针来源：确定性模板或 Pi 结构化建议。 */
  source?: 'template' | 'pi';
}

export interface NextStep {
  id: string;
  kind: NextStepKind;
  title: string;
  mode: 'auto' | 'field';
  gain: number;
  hypothesisId?: string;
  status: 'ready' | 'done';
  actionLabel: string;
  subLabel?: string;
  doneSummary?: string;
  evidenceId?: string;
  icon: 'clipboard' | 'activity' | 'history' | 'search';
  /** 模板探针上下文：线别 / 炉温规则（oven × zone × recipe）/ 目标假设；种子案件由默认回退保持兼容。 */
  probeContext?: ProbeContext;
}

export interface TraceEvent {
  id: string;
  seq: number;
  caseId: string;
  runId: string;
  type: string;
  occurredAt: string;
  actor: { role: 'agent' | 'human' | 'harness' | 'system'; name: string };
  stage?: InvestigationStage;
  summary: string;
  payload?: Record<string, unknown>;
  evidenceIds?: string[];
  hypothesisIds?: string[];
}

export interface Conclusion {
  confidence: '低' | '中' | '高';
  text: string;
  updatedAtLabel: string;
}

export interface RunBudget {
  maxWallClockMin: number;
  maxToolCalls: number;
  toolCallsUsed: number;
  maxTokensK: number;
  tokensUsedK: number;
}

export interface KnowledgeEntry {
  id: string;
  type: '8D 案例' | 'PFMEA' | '控制计划' | '检验规范';
  title: string;
  summary: string;
  applicability: string;
  invalidation: string;
  status: '已审核' | '待审核';
  owner: string;
  reviewedAt: string;
  tags: string[];
  sections?: Array<{ label: string; text: string }>;
}

export interface InvestigationCase {
  id: string;
  issueId: string;
  title: string;
  priority: Priority;
  status: CaseStatus;
  stage: InvestigationStage;
  factory: string;
  line: string;
  product: string;
  defect: string;
  owner: string;
  ownerRole: string;
  updatedAtLabel: string;
  paused: boolean;
  runId: string;
  archived?: boolean;
  conclusion: Conclusion;
  timeline: TimelineItem[];
  hypotheses: Hypothesis[];
  facts: CaseFact[];
  evidence: Evidence[];
  withdrawnEvidence?: Evidence[];
  scope: ScopeInfo;
  nextSteps: NextStep[];
  /** Agent 生成的围堵与纠正措施草稿（S6 起存在；绑定到 actions 审批对象哈希）。 */
  actionPlan?: ActionPlan;
  budget: RunBudget;
}

export interface AppData {
  version: number;
  cases: Record<string, InvestigationCase>;
  caseOrder: string[];
  approvals: Approval[];
  trace: TraceEvent[];
  knowledge: KnowledgeEntry[];
  currentCaseId: string;
  activeNav?: string;
}

export interface ToastMessage {
  id: string;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
}

export interface NewHypothesisInput {
  category: HypothesisCategory;
  statement: string;
  missingEvidence: string[];
  probeDescription: string;
  humanRequired: boolean;
}
