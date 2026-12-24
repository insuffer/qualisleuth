/**
 * src/quality/investigation/state-machine.ts
 *
 * S0–S7 业务调查状态机：只允许相邻向前迁移，并显式校验每个出口守卫。
 * 状态机的输入是纯数据；它不调用模型、不访问数据库、不执行生产动作。
 */
import {
  INVESTIGATION_STAGES,
  type InvestigationStage,
} from '../../../shared/quality-contract';

export const STAGE_LABELS: Record<InvestigationStage, string> = {
  intake: 'S0 受理',
  fact_finding: 'S1 事实取证',
  scope: 'S2 范围界定',
  hypothesis_generation: 'S3 假设生成',
  hypothesis_testing: 'S4 假设检验',
  root_cause_review: 'S5 根因确认',
  actions: 'S6 措施与验证',
  reporting: 'S7 报告沉淀',
};

/** 法定的相邻迁移边。阶段不能跳过，也不能通过反向迁移“撤回”。 */
export const LEGAL_STAGE_EDGES: ReadonlyArray<readonly [InvestigationStage, InvestigationStage]> = [
  ['intake', 'fact_finding'],
  ['fact_finding', 'scope'],
  ['scope', 'hypothesis_generation'],
  ['hypothesis_generation', 'hypothesis_testing'],
  ['hypothesis_testing', 'root_cause_review'],
  ['root_cause_review', 'actions'],
  ['actions', 'reporting'],
];

export function stageIndex(stage: InvestigationStage): number {
  return INVESTIGATION_STAGES.indexOf(stage);
}

export function nextStage(stage: InvestigationStage): InvestigationStage | null {
  const index = stageIndex(stage);
  return index >= 0 && index < INVESTIGATION_STAGES.length - 1
    ? (INVESTIGATION_STAGES[index + 1] ?? null)
    : null;
}

export function isLegalStageEdge(from: InvestigationStage, to: InvestigationStage): boolean {
  return LEGAL_STAGE_EDGES.some(([a, b]) => a === from && b === to);
}

/* ------------------------------------------------------------------ */
/* Exit guards                                                         */
/* ------------------------------------------------------------------ */

export interface StageGuardContext {
  /** S0 → S1：核心识别字段可用，或已显式标记缺失。 */
  intakeIdentified: boolean;
  /** S1 → S2：关键事实有来源、查询时间、记录 ID，缺口已登记。 */
  keyFactsTraceable: boolean;
  /** S2 → S3：范围已由人工确认。 */
  scopeConfirmed: boolean;
  /** S3 → S4：存在可被支持 / 反驳 / 验证的假设。 */
  hasVerifiableHypotheses: boolean;
  /** S4 → S5：探针全部完成（或明确无法执行）。 */
  allProbesCompleted: boolean;
  /** S4 → S5：本轮有新增证据。 */
  hasNewEvidence: boolean;
  /** S4 → S5：已确认证据饱和。 */
  evidenceSaturated: boolean;
  /** S4 → S5：预算受限，无法继续检验。 */
  budgetExhausted: boolean;
  /** S5 → S6：根因已由授权人确认。 */
  rootCauseApproved: boolean;
  /** S5 → S6：候选根因满足证据准入规则。 */
  rootCauseEligible: boolean;
  /** S6 → S7：措施与验证草稿已由人工批准。 */
  actionsApproved: boolean;
}

export const EMPTY_GUARD_CONTEXT: StageGuardContext = {
  intakeIdentified: false,
  keyFactsTraceable: false,
  scopeConfirmed: false,
  hasVerifiableHypotheses: false,
  allProbesCompleted: false,
  hasNewEvidence: false,
  evidenceSaturated: false,
  budgetExhausted: false,
  rootCauseApproved: false,
  rootCauseEligible: false,
  actionsApproved: false,
};

export type StageTransitionErrorCode = 'ILLEGAL_STAGE_TRANSITION' | 'GUARD_NOT_SATISFIED';

export type TransitionValidation =
  | { allowed: true; from: InvestigationStage; to: InvestigationStage }
  | {
      allowed: false;
      code: StageTransitionErrorCode;
      message: string;
      failedGuards: string[];
    };

export class StageTransitionError extends Error {
  readonly code: StageTransitionErrorCode;
  readonly from: InvestigationStage;
  readonly to: InvestigationStage;
  readonly failedGuards: string[];

  constructor(
    code: StageTransitionErrorCode,
    from: InvestigationStage,
    to: InvestigationStage,
    message: string,
    failedGuards: string[] = [],
  ) {
    super(message);
    this.name = 'StageTransitionError';
    this.code = code;
    this.from = from;
    this.to = to;
    this.failedGuards = failedGuards;
  }
}

function evaluateGuard(
  to: InvestigationStage,
  context: StageGuardContext,
): { ok: boolean; failedGuards: string[] } {
  const failedGuards: string[] = [];
  const require = (name: string, condition: boolean): void => {
    if (!condition) failedGuards.push(name);
  };

  switch (to) {
    case 'fact_finding':
      require('intakeIdentified', context.intakeIdentified);
      break;
    case 'scope':
      require('keyFactsTraceable', context.keyFactsTraceable);
      break;
    case 'hypothesis_generation':
      require('scopeConfirmed', context.scopeConfirmed);
      break;
    case 'hypothesis_testing':
      require('scopeConfirmed', context.scopeConfirmed);
      require('hasVerifiableHypotheses', context.hasVerifiableHypotheses);
      break;
    case 'root_cause_review':
      require('allProbesCompleted', context.allProbesCompleted);
      if (!context.hasNewEvidence && !context.evidenceSaturated && !context.budgetExhausted) {
        failedGuards.push('hasNewEvidence|evidenceSaturated|budgetExhausted');
      }
      break;
    case 'actions':
      require('rootCauseApproved', context.rootCauseApproved);
      require('rootCauseEligible', context.rootCauseEligible);
      break;
    case 'reporting':
      require('actionsApproved', context.actionsApproved);
      break;
    case 'intake':
      // S0 是初始阶段，不存在迁移进入的合法边。
      break;
  }

  return { ok: failedGuards.length === 0, failedGuards };
}

export function validateStageTransition(input: {
  from: InvestigationStage;
  to: InvestigationStage;
  context: StageGuardContext;
}): TransitionValidation {
  const { from, to, context } = input;
  if (!isLegalStageEdge(from, to)) {
    return {
      allowed: false,
      code: 'ILLEGAL_STAGE_TRANSITION',
      message: `不允许的阶段迁移：${STAGE_LABELS[from]} → ${STAGE_LABELS[to]}。`,
      failedGuards: [],
    };
  }

  const guard = evaluateGuard(to, context);
  if (!guard.ok) {
    return {
      allowed: false,
      code: 'GUARD_NOT_SATISFIED',
      message: `阶段 ${STAGE_LABELS[to]} 的出口守卫未满足：${guard.failedGuards.join(', ')}。`,
      failedGuards: guard.failedGuards,
    };
  }

  return { allowed: true, from, to };
}

export function assertStageTransition(input: {
  from: InvestigationStage;
  to: InvestigationStage;
  context: StageGuardContext;
}): void {
  const result = validateStageTransition(input);
  if (!result.allowed) {
    throw new StageTransitionError(
      result.code,
      input.from,
      input.to,
      result.message,
      result.failedGuards,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Root-cause admission rules                                          */
/* ------------------------------------------------------------------ */

export interface RootCauseRuleInput {
  /** 规则 1：机制 / 因果链解释与观测一致，而非只有相关性。 */
  mechanismExplained: boolean;
  /** 规则 2a：关键支持证据来自可核查来源。 */
  traceableSupportingEvidence: boolean;
  /** 规则 2b：反证已记录（允许为“未发现”，但必须显式记录）。 */
  refutingRecorded: boolean;
  /** 规则 3：至少一个关键验证探针有结果，或明确注明无法执行及原因。 */
  probeCompletedOrExplained: boolean;
  /** 规则 4a：批次 / 时间窗 / 产品 / 设备范围明确。 */
  scopeDefined: boolean;
  /** 规则 4b：证据新鲜度与口径可接受。 */
  freshnessAcceptable: boolean;
  /** 规则 5a：每条事实性断言都映射到 Evidence ID。 */
  assertionsCited: boolean;
  /** 规则 5b：未知项显式保留。 */
  unknownsExplicit: boolean;
}

export const ROOT_CAUSE_RULES = [
  { id: 'mechanism', label: '机制 / 因果链解释与观测一致，而非只有相关性' },
  { id: 'traceable-support', label: '关键支持证据来自可核查来源' },
  { id: 'refuting-recorded', label: '反证已记录（包括“未发现反证”的显式说明）' },
  { id: 'probe-result', label: '至少一个关键验证探针有结果，或说明无法执行的原因' },
  { id: 'scope-defined', label: '批次、时间窗、产品 / 设备范围明确' },
  { id: 'freshness-acceptable', label: '证据新鲜度与口径可接受' },
  { id: 'assertions-cited', label: '事实性断言均映射到 Evidence ID' },
  { id: 'unknowns-explicit', label: '未知项显式保留' },
] as const;

export type RootCauseRuleId = (typeof ROOT_CAUSE_RULES)[number]['id'];

export interface RootCauseEligibility {
  eligible: boolean;
  failedRules: RootCauseRuleId[];
  results: Array<{ id: RootCauseRuleId; passed: boolean; label: string }>;
}

export function evaluateRootCauseEligibility(input: RootCauseRuleInput): RootCauseEligibility {
  const checks: Record<RootCauseRuleId, boolean> = {
    mechanism: input.mechanismExplained,
    'traceable-support': input.traceableSupportingEvidence,
    'refuting-recorded': input.refutingRecorded,
    'probe-result': input.probeCompletedOrExplained,
    'scope-defined': input.scopeDefined,
    'freshness-acceptable': input.freshnessAcceptable,
    'assertions-cited': input.assertionsCited,
    'unknowns-explicit': input.unknownsExplicit,
  };
  const results = ROOT_CAUSE_RULES.map((rule) => ({
    id: rule.id,
    label: rule.label,
    passed: checks[rule.id],
  }));
  const failedRules = results.filter((rule) => !rule.passed).map((rule) => rule.id);
  return { eligible: failedRules.length === 0, failedRules, results };
}
