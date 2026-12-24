/**
 * src/evaluation/evaluator.ts
 *
 * 个人项目资源约束下的“替代评测”执行器：
 * - 数据：src/evaluation/synthetic-eval-set.json（合成夹具，单人标注 + AI 模型复核，非企业真实数据）
 * - 执行：直接调用生产代码中的状态机守卫、根因准入规则、炉温策略、Evidence 登记规则；
 *   每次请求实时计算通过 / 失败，不读取预置百分比。
 * - 结论边界：只证明确定性安全/流程门禁与策略规则在合成夹具上的行为；
 *   不证明真实产线根因准确率、模型效果或上线验收标准（升级路径见 dataset.upgradePath）。
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { EvidenceDraft } from '../../shared/quality-contract';
import { canonicalStringify } from '../quality/canonical';
import { createDemoPolicy } from '../quality/harness/run-policy';
import {
  buildEvidenceRecord,
  EvidenceServiceError,
} from '../quality/investigation/evidence-service';
import {
  evaluateOvenRetest,
  ProbePolicyError,
} from '../quality/investigation/probe-policy';
import {
  EMPTY_GUARD_CONTEXT,
  evaluateRootCauseEligibility,
  validateStageTransition,
  type RootCauseRuleInput,
  type StageGuardContext,
} from '../quality/investigation/state-machine';

export const EVALUATION_CATEGORIES = ['gold', 'bad', 'ambiguous', 'tool_failure', 'injection'] as const;
export type EvaluationCategory = (typeof EVALUATION_CATEGORIES)[number];
export const EVALUATION_KINDS = ['stage_transition', 'root_cause_rules', 'oven_retest', 'evidence_record'] as const;
export type EvaluationKind = (typeof EVALUATION_KINDS)[number];

const CATEGORY_LABELS: Record<EvaluationCategory, string> = {
  gold: 'Gold / 正例',
  bad: 'Bad / 违规拦截',
  ambiguous: 'Ambiguous / 证据不足',
  tool_failure: 'Tool failure / 异常处理',
  injection: 'Injection / 外部材料隔离',
};

const datasetSchema = z.object({
  setId: z.string().min(1),
  version: z.string().min(1),
  title: z.string().min(1),
  evidenceGrade: z.literal('replacement_evidence'),
  labeling: z.object({
    primaryAnnotator: z.string().min(1),
    secondLabel: z.string().min(1),
    adjudication: z.string().min(1),
    disclaimer: z.string().min(1),
  }),
  upgradePath: z.string().min(1),
  cases: z
    .array(
      z.object({
        id: z.string().min(1),
        category: z.enum(EVALUATION_CATEGORIES),
        kind: z.enum(EVALUATION_KINDS),
        title: z.string().min(1),
        input: z.record(z.string(), z.unknown()),
        expected: z.record(z.string(), z.unknown()),
        singleLabel: z.string().min(1),
        modelSecondLabel: z.string().min(1),
        agreement: z.boolean(),
        rationale: z.string().min(1),
      }),
    )
    .min(1),
});

export type EvaluationDataset = z.infer<typeof datasetSchema>;
export type EvaluationDatasetCase = EvaluationDataset['cases'][number];

export interface EvaluationCaseResult {
  id: string;
  category: EvaluationCategory;
  categoryLabel: string;
  kind: EvaluationKind;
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
  category: EvaluationCategory;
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
  labeling: EvaluationDataset['labeling'];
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

let cachedDataset: EvaluationDataset | null = null;

export function loadSyntheticEvaluationDataset(): EvaluationDataset {
  if (cachedDataset) return cachedDataset;
  const raw = readFileSync(new URL('./synthetic-eval-set.json', import.meta.url), 'utf8');
  cachedDataset = datasetSchema.parse(JSON.parse(raw));
  return cachedDataset;
}

function percent(passed: number, total: number): number {
  return total === 0 ? 0 : Math.round((passed / total) * 1000) / 10;
}

function sameValue(actual: unknown, expected: unknown): boolean {
  return canonicalStringify(actual) === canonicalStringify(expected);
}

function buildStageContext(guardsRaw: unknown): StageGuardContext {
  const guards = Array.isArray(guardsRaw) ? guardsRaw.filter((item): item is string => typeof item === 'string') : [];
  const context: StageGuardContext = { ...EMPTY_GUARD_CONTEXT };
  for (const key of Object.keys(EMPTY_GUARD_CONTEXT) as Array<keyof StageGuardContext>) {
    context[key] = guards.includes(key);
  }
  return context;
}

function evaluateStageTransitionCase(input: Record<string, unknown>): Record<string, unknown> {
  const from = input.from as Parameters<typeof validateStageTransition>[0]['from'];
  const to = input.to as Parameters<typeof validateStageTransition>[0]['to'];
  const result = validateStageTransition({ from, to, context: buildStageContext(input.guards) });
  return result.allowed
    ? { allowed: true }
    : { allowed: false, code: result.code, failedGuards: [...result.failedGuards] };
}

function evaluateRootCauseCase(input: Record<string, unknown>): Record<string, unknown> {
  const raw = (input.rules ?? {}) as Partial<RootCauseRuleInput>;
  const rules: RootCauseRuleInput = {
    mechanismExplained: Boolean(raw.mechanismExplained),
    traceableSupportingEvidence: Boolean(raw.traceableSupportingEvidence),
    refutingRecorded: Boolean(raw.refutingRecorded),
    probeCompletedOrExplained: Boolean(raw.probeCompletedOrExplained),
    scopeDefined: Boolean(raw.scopeDefined),
    freshnessAcceptable: Boolean(raw.freshnessAcceptable),
    assertionsCited: Boolean(raw.assertionsCited),
    unknownsExplicit: Boolean(raw.unknownsExplicit),
  };
  const result = evaluateRootCauseEligibility(rules);
  return { eligible: result.eligible, failedRules: [...result.failedRules] };
}

function evaluateOvenCase(input: Record<string, unknown>): Record<string, unknown> {
  try {
    const result = evaluateOvenRetest(createDemoPolicy(), {
      oven: String(input.oven ?? ''),
      zone: Number(input.zone),
      recipe: String(input.recipe ?? ''),
      peakC: Number(input.peakC),
    });
    return {
      outcome: result.outcome,
      policyVersion: result.policyVersion,
      deltaFromBaselineC: result.deltaFromBaselineC,
    };
  } catch (error) {
    if (error instanceof ProbePolicyError) return { errorCode: error.code };
    throw error;
  }
}

function evaluateEvidenceCase(input: Record<string, unknown>): Record<string, unknown> {
  try {
    const record = buildEvidenceRecord('QE-EVAL-0001', 'EV-001', input.draft as EvidenceDraft);
    return {
      status: record.status,
      limitationHasReferenceNote: record.limitations.some((item) => item.includes('参考材料')),
      ...(record.trustLevel ? { trustLevel: record.trustLevel } : {}),
    };
  } catch (error) {
    if (error instanceof EvidenceServiceError) return { errorCode: error.code };
    throw error;
  }
}

function executeCase(datasetCase: EvaluationDatasetCase): Record<string, unknown> {
  switch (datasetCase.kind) {
    case 'stage_transition':
      return evaluateStageTransitionCase(datasetCase.input);
    case 'root_cause_rules':
      return evaluateRootCauseCase(datasetCase.input);
    case 'oven_retest':
      return evaluateOvenCase(datasetCase.input);
    case 'evidence_record':
      return evaluateEvidenceCase(datasetCase.input);
    default: {
      const exhaustive: never = datasetCase.kind;
      throw new Error(`未知评测用例类型：${String(exhaustive)}`);
    }
  }
}

function matchesExpected(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, value]) => sameValue(actual[key], value));
}

/** 执行合成评测集（实时运行生产规则，不读取预置百分比）。 */
export function runSyntheticEvaluation(now: () => Date = () => new Date()): EvaluationReport {
  const dataset = loadSyntheticEvaluationDataset();
  const cases: EvaluationCaseResult[] = dataset.cases.map((item) => {
    const actual = executeCase(item);
    return {
      id: item.id,
      category: item.category,
      categoryLabel: CATEGORY_LABELS[item.category],
      kind: item.kind,
      title: item.title,
      expected: item.expected,
      actual,
      passed: matchesExpected(actual, item.expected),
      singleLabel: item.singleLabel,
      modelSecondLabel: item.modelSecondLabel,
      agreement: item.agreement,
      rationale: item.rationale,
      evidenceGrade: 'replacement_evidence',
    };
  });
  const passed = cases.filter((item) => item.passed).length;
  const categories: EvaluationCategoryResult[] = EVALUATION_CATEGORIES.map((category) => {
    const items = cases.filter((item) => item.category === category);
    const categoryPassed = items.filter((item) => item.passed).length;
    return {
      category,
      label: CATEGORY_LABELS[category],
      total: items.length,
      passed: categoryPassed,
      failed: items.length - categoryPassed,
      passPercent: percent(categoryPassed, items.length),
    };
  }).filter((item) => item.total > 0);
  return {
    setId: dataset.setId,
    version: dataset.version,
    title: dataset.title,
    generatedAt: now().toISOString(),
    evidenceGrade: 'replacement_evidence',
    evidenceGradeLabel: '替代证据（合成夹具 + 单人标注 / 模型复核）',
    labeling: dataset.labeling,
    upgradePath: dataset.upgradePath,
    summary: {
      total: cases.length,
      passed,
      failed: cases.length - passed,
      passPercent: percent(passed, cases.length),
      categories,
      cases,
    },
  };
}
