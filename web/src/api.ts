/**
 * web/src/api.ts
 *
 * 浏览器 → Host API（Hono /api/quality）的类型化客户端。
 * Web 不再在浏览器内运行权威业务规则：所有状态来自 bootstrap 投影 + SSE 事件流，
 * 所有写操作都 POST 到服务端由 Harness 裁决。
 */
import type {
  AppData,
  Approval,
  HypothesisCategory,
  InvestigationCase,
  NextStep,
  ToastMessage,
} from './types';

export type RoleCode =
  | 'qe'
  | 'quality_supervisor'
  | 'quality_lead'
  | 'process_engineer'
  | 'equipment_engineer'
  | 'customer_quality'
  | 'auditor';

export interface Principal {
  userId: string;
  displayName: string;
  roles: RoleCode[];
  dataScope: {
    allowAll?: boolean;
    factories?: string[];
    lines?: string[];
    products?: string[];
  };
}

export interface BusinessCalendarView {
  id: string;
  timezoneOffsetMinutes: number;
  workingDays: number[];
  sessions: Array<{ startMinute: number; endMinute: number }>;
  holidays: string[];
}

export interface PolicyView {
  policyId: string;
  guideVersion: string;
  runtimeVersion: string;
  writeTools: string;
  approvalOnTimeout: string;
  maxWallClockMin: number;
  maxTokensK: number;
  maxToolCalls: number;
  toolTimeoutSec: number;
  maxRetriesPerQuery: number;
  retryBackoffMs: number[];
  maxEvidenceRounds: number;
  traceRetentionDays: number;
  approvalTtl: Record<string, Record<string, number>>;
  businessCalendar: BusinessCalendarView;
  approvalPolicy: {
    eligibleRolesByKind: Record<string, { anyOf: string[]; requireSeparateApprover: boolean }>;
    actionCountersignRoles: { process: string[]; equipment: string[] };
    /** 试点 V3 起默认 false（关闭按措施类别追加的 actions 会签组）；旧策略快照可能缺省（视为开启）。 */
    actionCountersignEnabled?: boolean;
    reasonCodes: string[];
  };
  probePolicy: {
    ovenRetest: Array<{
      oven: string;
      zone: number;
      recipe: string;
      baselineC: number;
      supportBelowC: number;
      refuteAtOrAboveC: number;
      policyVersion: string;
      calibratedBy?: string;
      msaRef?: string;
    }>;
    spiCpkMin?: number;
  };
  freshnessPolicy: Record<string, { maxAgeMinutes: number | null; maxFutureSkewSec: number }>;
}

export interface SourceHealthView {
  sourceSystem: string;
  status: 'healthy' | 'degraded' | 'unavailable';
  latencyMs?: number;
  lastSyncAt?: string;
  note?: string;
}

export interface PiRuntimeView {
  configured: boolean;
  mode: 'generated' | 'external' | null;
  provider: string | null;
  model: string | null;
  api: string | null;
  baseUrl: string | null;
}

export interface BootstrapPayload {
  data: AppData;
  user: Principal;
  users: Principal[];
  policy: PolicyView;
  serverNow: string;
  lastSeq: number;
  sourceHealth: SourceHealthView[];
  managedCaseIds: string[];
  authMode?: 'demo' | 'sso';
  demoMode?: boolean;
  demoResetEnabled?: boolean;
  demoResetAllowed?: boolean;
  deployMode?: 'development' | 'production';
  piRuntime?: PiRuntimeView | null;
}

export interface PiInvestigationToolCall {
  toolCallId: string;
  toolId: string;
  params: string;
  decision: 'allow' | 'deny' | 'ask' | null;
  outcome: string;
  reasonCode: string | null;
  evidenceIds: string[];
  message: string | null;
  durationMs: number;
}

export interface PiInvestigationResult extends CaseStateResponse {
  runId: string;
  status: string;
  errorCode?: string;
  finalMessage: string | null;
  usage: { tokensK: number; turns: number };
  model: string;
  toolCalls: PiInvestigationToolCall[];
  evidenceIds: string[];
}

export interface CaseStateResponse {
  case: InvestigationCase;
  approvals: Approval[];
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

export interface AutoAdvanceResult extends CaseStateResponse {
  performed: AutoAdvancePerformed[];
  stopReason: AutoAdvanceStopReason;
  message: string;
  pendingFieldStep?: NextStep | null;
}

export interface ExpireDueResponse {
  expired: Array<{ id: string; caseId: string }>;
  cases: CaseStateResponse[];
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw new ApiClientError(0, 'NETWORK_ERROR', '无法连接 QualiSleuth API 服务，请确认服务端已启动（npm run server）。');
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiClientError(
      response.status,
      error?.code ?? 'HTTP_ERROR',
      error?.message ?? `请求失败（HTTP ${response.status}）`,
      error?.details,
    );
  }
  const data = (payload as { data?: T } | null)?.data;
  return (data ?? payload) as T;
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface CreateCaseInput {
  title: string;
  product: string;
  defect: string;
  line: string;
  factory: string;
  priority: 'P1' | 'P2' | 'P3';
}

export interface ReportVersionView {
  version: string;
  status: string;
  contentHash: string;
  citationCheck: string;
  createdAt: string;
  updatedAt: string;
  signedAt: string | null;
  signedApprovalId: string | null;
  contentLength: number;
}

export interface ReportView {
  caseId: string;
  caseTitle: string;
  caseStatus: string;
  stage: string;
  managed: boolean;
  version: string | null;
  content: string | null;
  contentHash: string | null;
  citationCheck: string | null;
  status: string | null;
  versions: ReportVersionView[];
}

export interface UpdateScopeInput {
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

export interface NotificationPayload {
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
}

export interface MeasurementInput {
  stepId: string;
  value: number;
  unit?: string;
  instrument?: string;
  measuredBy?: string;
  measuredAt?: string;
}

export interface EvaluationCaseResult {
  id: string;
  category: 'gold' | 'bad' | 'ambiguous' | 'tool_failure' | 'injection';
  categoryLabel: string;
  kind: 'stage_transition' | 'root_cause_rules' | 'oven_retest' | 'evidence_record';
  title: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
  passed: boolean;
  singleLabel: string;
  modelSecondLabel: string;
  agreement: boolean;
  rationale: string;
  evidenceGrade: 'replacement_evidence';
}

export interface EvaluationCategoryResult {
  category: EvaluationCaseResult['category'];
  label: string;
  total: number;
  passed: number;
  failed: number;
  passPercent: number;
}

export interface EvaluationReport {
  setId: string;
  version: string;
  title: string;
  generatedAt: string;
  evidenceGrade: 'replacement_evidence';
  evidenceGradeLabel: string;
  labeling: {
    primaryAnnotator: string;
    secondLabel: string;
    adjudication: string;
    disclaimer: string;
  };
  upgradePath: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    passPercent: number;
    categories: EvaluationCategoryResult[];
    cases: EvaluationCaseResult[];
  };
}

export interface ObservabilityMetrics {
  scope: 'trace-backed-visible-cases';
  generatedAt: string;
  notes: string[];
  cases: {
    visibleTotal: number;
    traceBacked: number;
    completed: number;
    unlocated: number;
    cancelled: number;
    active: number;
  };
  leadTime: { metric: string; unit: string; count: number; avg: number | null; min: number | null; max: number | null };
  stageDwell: {
    unit: string;
    byStage: Record<string, { samples: number; avg: number | null }>;
  };
  firstHypothesis: { metric: string; unit: string; count: number; avg: number | null };
  toolOutcomes: {
    total: number;
    ok: number;
    partial: number;
    error: number;
    missingDataRate: number | null;
    sourceFailureRate: number | null;
    bySource: Record<string, { total: number; error: number; partial: number }>;
  };
  evidence: { registered: number; reused: number; withdrawn: number; facts: number };
  approvals: {
    requested: number;
    decided: number;
    approved: number;
    returned: number;
    rejected: number;
    expired: number;
    returnedOrRejectedRate: number | null;
  };
  budget: {
    traceBackedCases: number;
    avgToolCallsUsed: number | null;
    avgTokensUsedK: number | null;
    maxToolCallsUsed: number | null;
  };
  outcomes: { completedRate: number | null; unlocatedRate: number | null };
}

export const api = {
  bootstrap: (): Promise<BootstrapPayload> => request<BootstrapPayload>('GET', '/api/quality/bootstrap'),
  evaluation: (): Promise<EvaluationReport> =>
    request<EvaluationReport>('GET', '/api/quality/evaluation'),
  observability: (): Promise<ObservabilityMetrics> =>
    request<ObservabilityMetrics>('GET', '/api/quality/observability'),

  login: (userId: string): Promise<{ user: Principal; users: Principal[] }> =>
    request<{ user: Principal; users: Principal[] }>('POST', '/api/auth/demo-login', { body: { userId } }),

  decideApproval: (
    approvalId: string,
    decision: 'approved' | 'returned' | 'rejected',
    comment: string,
  ): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/approvals/${encodeURIComponent(approvalId)}/decision`, {
      body: { decision, comment },
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  resubmitApproval: (approvalId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/approvals/${encodeURIComponent(approvalId)}/resubmit`),

  updateScope: (caseId: string, scope: UpdateScopeInput): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('PATCH', `/api/quality/cases/${encodeURIComponent(caseId)}/scope`, {
      body: scope,
    }),

  advanceCase: (caseId: string, to?: 'fact_finding' | 'scope'): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/advance`, {
      body: to ? { to } : {},
    }),

  submitScopeApproval: (caseId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/scope/submit`),

  advanceToNextGate: (caseId: string, options: { resume?: boolean } = {}): Promise<AutoAdvanceResult> =>
    request<AutoAdvanceResult>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/advance-to-gate`, {
      body: { resume: Boolean(options.resume) },
    }),

  getReport: (caseId: string): Promise<ReportView> =>
    request<ReportView>('GET', `/api/quality/cases/${encodeURIComponent(caseId)}/report`),

  continueRun: (caseId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/runs`, {
      body: { mode: 'continue' },
    }),

  executeProbe: (caseId: string, stepId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>(
      'POST',
      `/api/quality/cases/${encodeURIComponent(caseId)}/probes/${encodeURIComponent(stepId)}/execute`,
    ),

  submitMeasurement: (caseId: string, input: MeasurementInput): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/measurements`, {
      body: input,
    }),

  addHypothesis: (
    caseId: string,
    input: {
      category: HypothesisCategory;
      statement: string;
      missingEvidence: string[];
      probeDescription: string;
      humanRequired: boolean;
    },
  ): Promise<CaseStateResponse & { hypothesisId?: string }> =>
    request<CaseStateResponse & { hypothesisId?: string }>(
      'POST',
      `/api/quality/cases/${encodeURIComponent(caseId)}/hypotheses`,
      { body: input },
    ),

  addNote: (caseId: string, text: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/notes`, {
      body: { text },
    }),

  pauseCase: (caseId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/pause`),

  resumeCase: (caseId: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/resume`),

  closeCase: (caseId: string, reason?: string): Promise<CaseStateResponse> =>
    request<CaseStateResponse>('POST', `/api/quality/cases/${encodeURIComponent(caseId)}/close`, {
      body: reason ? { reason } : {},
    }),

  createCase: (input: CreateCaseInput): Promise<CaseStateResponse & { caseId: string }> =>
    request<CaseStateResponse & { caseId: string }>('POST', '/api/quality/cases', {
      body: input,
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  expireDue: (): Promise<ExpireDueResponse> => request<ExpireDueResponse>('POST', '/api/quality/expire-due'),

  runPiInvestigation: (caseId: string, task?: string): Promise<PiInvestigationResult> =>
    request<PiInvestigationResult>(
      'POST',
      `/api/quality/cases/${encodeURIComponent(caseId)}/pi/investigate`,
      { body: task?.trim() ? { task: task.trim() } : {} },
    ),

  resetDemo: (): Promise<{ ok: boolean }> => request<{ ok: boolean }>('POST', '/api/quality/demo/reset'),
};

export type ToastTone = ToastMessage['tone'];
