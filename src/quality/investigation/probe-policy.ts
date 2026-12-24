/**
 * src/quality/investigation/probe-policy.ts
 *
 * 探针判定规则：阈值来自 Run 策略快照中的 probePolicy（按炉型 × 温区 × 配方），
 * 判定结果必须携带使用的规则与版本，随人工验证 Evidence / Trace 固化。
 */
import type { OvenRetestRule, RunPolicySnapshot } from '../../../shared/quality-contract';

export type OvenRetestOutcome = 'supports' | 'inconclusive' | 'refutes';

export interface OvenRetestInput {
  oven: string;
  zone: number;
  recipe: string;
  peakC: number;
}

export interface OvenRetestEvaluation {
  outcome: OvenRetestOutcome;
  rule: OvenRetestRule;
  policyVersion: string;
  deltaFromBaselineC: number;
  rationale: string;
}

export type ProbePolicyErrorCode = 'RULE_NOT_FOUND' | 'INVALID_INPUT';

export class ProbePolicyError extends Error {
  readonly code: ProbePolicyErrorCode;

  constructor(code: ProbePolicyErrorCode, message: string) {
    super(message);
    this.name = 'ProbePolicyError';
    this.code = code;
  }
}

export function evaluateOvenRetest(policy: RunPolicySnapshot, input: OvenRetestInput): OvenRetestEvaluation {
  if (!Number.isFinite(input.peakC) || input.peakC <= 0 || input.peakC >= 1000) {
    throw new ProbePolicyError('INVALID_INPUT', `炉温复测峰值不合法：${String(input.peakC)}°C。`);
  }
  const rule = policy.probePolicy.ovenRetest.find(
    (candidate) =>
      candidate.oven === input.oven && candidate.zone === input.zone && candidate.recipe === input.recipe,
  );
  if (!rule) {
    throw new ProbePolicyError(
      'RULE_NOT_FOUND',
      `未找到匹配的炉温探针规则（oven=${input.oven}, zone=${input.zone}, recipe=${input.recipe}）。未标定的阈值不得用于判定。`,
    );
  }

  const deltaFromBaselineC = Number((input.peakC - rule.baselineC).toFixed(2));
  let outcome: OvenRetestOutcome;
  if (input.peakC < rule.supportBelowC) outcome = 'supports';
  else if (input.peakC >= rule.refuteAtOrAboveC) outcome = 'refutes';
  else outcome = 'inconclusive';

  const rationale =
    outcome === 'supports'
      ? `峰值 ${input.peakC}°C 低于支持阈值 ${rule.supportBelowC}°C（基线 ${rule.baselineC}°C，Δ${deltaFromBaselineC}°C），支持“加热不足 / 峰值偏低”假设。`
      : outcome === 'refutes'
        ? `峰值 ${input.peakC}°C 达到反驳阈值 ${rule.refuteAtOrAboveC}°C（基线 ${rule.baselineC}°C，Δ${deltaFromBaselineC}°C），未复现峰值偏低，不支持该假设。`
        : `峰值 ${input.peakC}°C 位于灰区 [${rule.supportBelowC}, ${rule.refuteAtOrAboveC})°C（基线 ${rule.baselineC}°C，Δ${deltaFromBaselineC}°C），证据不足，需重复测量。`;

  return {
    outcome,
    rule,
    policyVersion: rule.policyVersion,
    deltaFromBaselineC,
    rationale,
  };
}
