import type {
  ActionCategory,
  ApprovalKind,
  ApprovalStatus,
  CaseStatus,
  EvidenceKind,
  EvidenceStatus,
  HypothesisCategory,
  HypothesisStatus,
  InvestigationStage,
  Priority,
} from '../types';

export const STAGES: Array<{
  key: InvestigationStage;
  code: string;
  num: string;
  label: string;
  product: string;
  exit: string;
}> = [
  {
    key: 'intake',
    code: 'S0',
    num: '0',
    label: '受理',
    product: 'Case、问题描述、缺陷/批次线索、责任 QE',
    exit: '核心识别字段可用，或明确标记缺失并请求补充。',
  },
  {
    key: 'fact_finding',
    code: 'S1',
    num: '1',
    label: '事实取证',
    product: 'Evidence 集、事实清单、数据缺口',
    exit: '关键事实有来源、查询时间与记录 ID。',
  },
  {
    key: 'scope',
    code: 'S2',
    num: '2',
    label: '范围界定',
    product: '影响批次、时段、产品/设备/客户范围草稿',
    exit: '纳入/排除依据明确，且范围经 QE 确认。',
  },
  {
    key: 'hypothesis_generation',
    code: 'S3',
    num: '3',
    label: '假设生成',
    product: '6M1E / 变更 / 测量假设及验证探针',
    exit: '每条假设都可被证据支持、反驳或验证。',
  },
  {
    key: 'hypothesis_testing',
    code: 'S4',
    num: '4',
    label: '假设检验',
    product: '更新后的支持 / 反驳 / 缺失证据',
    exit: '有新增证据，或确认证据饱和 / 预算受限。',
  },
  {
    key: 'root_cause_review',
    code: 'S5',
    num: '5',
    label: '根因确认',
    product: '根因候选 / 未定位报告',
    exit: '满足证据规则，且经质量负责人确认。',
  },
  {
    key: 'actions',
    code: 'S6',
    num: '6',
    label: '措施与验证',
    product: '围堵 / 纠正 / 预防建议与验证计划草稿',
    exit: '人工批准措施、负责人和期限；不自动执行。',
  },
  {
    key: 'reporting',
    code: 'S7',
    num: '7',
    label: '报告沉淀',
    product: '8D D1–D4 草稿、Evidence 引用、结案数据',
    exit: '人工签核；知识写回需另行批准。',
  },
];

export const STAGE_ORDER = STAGES.map((stage) => stage.key);

export function stageIndex(stage: InvestigationStage): number {
  return STAGE_ORDER.indexOf(stage);
}

export function nextStage(stage: InvestigationStage): InvestigationStage | null {
  const idx = stageIndex(stage);
  return idx >= 0 && idx < STAGE_ORDER.length - 1 ? STAGE_ORDER[idx + 1] : null;
}

export const PRIORITY_META: Record<Priority, { label: string; className: string }> = {
  P0: { label: 'P0 紧急', className: 'prio-p0' },
  P1: { label: 'P1 高优先级', className: 'prio-p1' },
  P2: { label: 'P2 中优先级', className: 'prio-p2' },
  P3: { label: 'P3 低优先级', className: 'prio-p3' },
};

export const CASE_STATUS_META: Record<CaseStatus, { label: string; className: string }> = {
  active: { label: '调查中', className: 'status-active' },
  waiting_human: { label: '待人工确认', className: 'status-waiting' },
  unlocated: { label: '未定位', className: 'status-unlocated' },
  completed: { label: '已结案', className: 'status-completed' },
  cancelled: { label: '已取消', className: 'status-cancelled' },
};

export const EVIDENCE_STATUS_META: Record<
  EvidenceStatus,
  { label: string; className: string; dot: string }
> = {
  verified: { label: '已验证', className: 'ev-verified', dot: 'dot-green' },
  observed: { label: '已观测', className: 'ev-observed', dot: 'dot-blue' },
  disputed: { label: '存在争议', className: 'ev-disputed', dot: 'dot-red' },
  stale: { label: '已过期', className: 'ev-stale', dot: 'dot-amber' },
  unavailable: { label: '不可用', className: 'ev-unavailable', dot: 'dot-gray' },
  withdrawn: { label: '已撤回', className: 'ev-withdrawn', dot: 'dot-gray' },
};

export const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  batch: '批次 / 生产记录',
  inspection: '检验 / 量测记录',
  process_param: '工艺参数',
  spc: 'SPC 统计过程控制',
  material: '原料 / 锡膏批次',
  ncr: 'QMS / NCR',
  document: '文档 / 已审核知识',
  human_validation: '人工验证',
};

export const HYPOTHESIS_STATUS_META: Record<
  HypothesisStatus,
  { label: string; className: string }
> = {
  open: { label: '待验证', className: 'hyp-open' },
  supported: { label: '已支持', className: 'hyp-supported' },
  refuted: { label: '已排除', className: 'hyp-refuted' },
  inconclusive: { label: '证据不足', className: 'hyp-inconclusive' },
  confirmed: { label: '已确认', className: 'hyp-confirmed' },
};

export const CATEGORY_META: Record<
  HypothesisCategory,
  { zh: string; en: string; code: string; tone: string }
> = {
  man: { zh: '人员', en: 'Man', code: 'M1', tone: 'cat-man' },
  machine: { zh: '设备', en: 'Machine', code: 'M2', tone: 'cat-machine' },
  material: { zh: '材料', en: 'Material', code: 'M3', tone: 'cat-material' },
  method: { zh: '方法', en: 'Method', code: 'M4', tone: 'cat-method' },
  measurement: { zh: '测量', en: 'Measurement', code: 'M5', tone: 'cat-measurement' },
  environment: { zh: '环境', en: 'Environment', code: 'E', tone: 'cat-environment' },
  change: { zh: '变更', en: 'Change', code: 'C', tone: 'cat-change' },
  other: { zh: '其他', en: 'Other', code: 'O', tone: 'cat-other' },
};

export const APPROVAL_KIND_LABEL: Record<ApprovalKind, string> = {
  scope: '调查范围',
  root_cause: '根因确认',
  actions: '措施与验证',
  report: '报告签核',
};

export const APPROVAL_KIND_SHORT: Record<ApprovalKind, string> = {
  scope: '范围',
  root_cause: '根因',
  actions: '措施',
  report: '报告',
};

export const ACTION_CATEGORY_LABEL: Record<ActionCategory, string> = {
  quality: '质量',
  process: '工艺',
  equipment: '设备',
  other: '其他',
};

export const ROLE_LABELS: Record<string, string> = {
  qe: 'QE',
  quality_supervisor: '质量主管',
  quality_lead: '质量负责人',
  process_engineer: '工艺工程师',
  equipment_engineer: '设备工程师',
  customer_quality: '客户质量',
  auditor: '审计员',
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export function rolesLabel(roles: readonly string[], separator = ' / '): string {
  return roles.map(roleLabel).join(separator);
}

export const APPROVAL_STATUS_META: Record<
  ApprovalStatus,
  { label: string; className: string }
> = {
  pending: { label: '待审批', className: 'apr-pending' },
  approved: { label: '已批准', className: 'apr-approved' },
  returned: { label: '退回补充', className: 'apr-returned' },
  rejected: { label: '已拒绝', className: 'apr-rejected' },
  expired: { label: '超时自动拒绝', className: 'apr-expired' },
};

export const TRACE_TYPE_LABEL: Record<string, string> = {
  case_created: '案件创建',
  run_started: 'Run 启动',
  run_paused: 'Run 暂停',
  run_resumed: 'Run 恢复',
  run_completed: 'Run 完成',
  run_failed: 'Run 失败',
  stage_changed: '阶段迁移',
  context_assembled: '上下文装配',
  agent_message: 'Agent 消息',
  tool_requested: '工具请求',
  tool_decision: '权限裁决',
  tool_result: '工具结果',
  evidence_registered: '证据登记',
  evidence_withdrawn: '证据撤回',
  evidence_reused: '证据复用',
  fact_updated: '事实更新',
  hypothesis_created: '假设创建',
  hypothesis_updated: '假设更新',
  approval_requested: '审批请求',
  approval_decided: '审批决定',
  report_drafted: '报告草稿',
  workflow_meta_updated: '工作流快照',
  human_note_added: '人工补充',
  case_closed: '案件关闭',
  case_created_demo: '演示案件',
};

export function traceTypeLabel(type: string): string {
  return TRACE_TYPE_LABEL[type] ?? type;
}
