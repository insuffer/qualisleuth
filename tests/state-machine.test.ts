import { describe, expect, it } from 'vitest';
import {
  EMPTY_GUARD_CONTEXT,
  ROOT_CAUSE_RULES,
  StageTransitionError,
  assertStageTransition,
  evaluateRootCauseEligibility,
  isLegalStageEdge,
  nextStage,
  stageIndex,
  validateStageTransition,
  type RootCauseRuleInput,
  type StageGuardContext,
} from '../src/quality/investigation/state-machine';
import { INVESTIGATION_STAGES } from '../shared/quality-contract';

const allPassedRootCause: RootCauseRuleInput = {
  mechanismExplained: true,
  traceableSupportingEvidence: true,
  refutingRecorded: true,
  probeCompletedOrExplained: true,
  scopeDefined: true,
  freshnessAcceptable: true,
  assertionsCited: true,
  unknownsExplicit: true,
};

function context(overrides: Partial<StageGuardContext>): StageGuardContext {
  return { ...EMPTY_GUARD_CONTEXT, ...overrides };
}

describe('state-machine legal transitions', () => {
  it('starts at S0 and ends at S7 without skipping', () => {
    expect(INVESTIGATION_STAGES[0]).toBe('intake');
    expect(stageIndex('intake')).toBe(0);
    expect(stageIndex('reporting')).toBe(7);
    expect(nextStage('intake')).toBe('fact_finding');
    expect(nextStage('actions')).toBe('reporting');
    expect(nextStage('reporting')).toBeNull();
  });

  it('allows every adjacent forward edge', () => {
    expect(isLegalStageEdge('intake', 'fact_finding')).toBe(true);
    expect(isLegalStageEdge('fact_finding', 'scope')).toBe(true);
    expect(isLegalStageEdge('scope', 'hypothesis_generation')).toBe(true);
    expect(isLegalStageEdge('hypothesis_generation', 'hypothesis_testing')).toBe(true);
    expect(isLegalStageEdge('hypothesis_testing', 'root_cause_review')).toBe(true);
    expect(isLegalStageEdge('root_cause_review', 'actions')).toBe(true);
    expect(isLegalStageEdge('actions', 'reporting')).toBe(true);
  });

  it('rejects skipping stages, moving backwards, and self transitions', () => {
    expect(validateStageTransition({ from: 'scope', to: 'hypothesis_testing', context: context({}) })).toMatchObject({
      allowed: false,
      code: 'ILLEGAL_STAGE_TRANSITION',
    });
    expect(validateStageTransition({ from: 'actions', to: 'root_cause_review', context: context({}) })).toMatchObject({
      allowed: false,
      code: 'ILLEGAL_STAGE_TRANSITION',
    });
    expect(validateStageTransition({ from: 'scope', to: 'scope', context: context({ scopeConfirmed: true }) })).toMatchObject({
      allowed: false,
      code: 'ILLEGAL_STAGE_TRANSITION',
    });
    expect(() =>
      assertStageTransition({ from: 'intake', to: 'reporting', context: context({}) }),
    ).toThrowError(StageTransitionError);
  });
});

describe('stage exit guards', () => {
  it('requires identified intake fields before S1', () => {
    const denied = validateStageTransition({ from: 'intake', to: 'fact_finding', context: EMPTY_GUARD_CONTEXT });
    expect(denied).toMatchObject({ allowed: false, code: 'GUARD_NOT_SATISFIED', failedGuards: ['intakeIdentified'] });

    expect(
      validateStageTransition({
        from: 'intake',
        to: 'fact_finding',
        context: context({ intakeIdentified: true }),
      }),
    ).toMatchObject({ allowed: true });
  });

  it('requires traceable key facts before scope', () => {
    expect(
      validateStageTransition({ from: 'fact_finding', to: 'scope', context: context({ intakeIdentified: true }) }),
    ).toMatchObject({ allowed: false, failedGuards: ['keyFactsTraceable'] });
    expect(
      validateStageTransition({ from: 'fact_finding', to: 'scope', context: context({ keyFactsTraceable: true }) }),
    ).toMatchObject({ allowed: true });
  });

  it('requires human-confirmed scope before entering hypothesis generation', () => {
    expect(validateStageTransition({ from: 'scope', to: 'hypothesis_generation', context: context({ scopeConfirmed: false }) })).toMatchObject({
      allowed: false,
      failedGuards: ['scopeConfirmed'],
    });
    expect(validateStageTransition({ from: 'scope', to: 'hypothesis_generation', context: context({ scopeConfirmed: true }) })).toMatchObject({
      allowed: true,
    });
  });

  it('requires scope + verifiable hypotheses before testing', () => {
    expect(validateStageTransition({ from: 'hypothesis_generation', to: 'hypothesis_testing', context: context({ scopeConfirmed: true }) })).toMatchObject({
      allowed: false,
      failedGuards: ['hasVerifiableHypotheses'],
    });
    expect(
      validateStageTransition({
        from: 'hypothesis_generation',
        to: 'hypothesis_testing',
        context: context({ scopeConfirmed: true, hasVerifiableHypotheses: true }),
      }),
    ).toMatchObject({ allowed: true });
  });

  it('requires all probes completed and one of new evidence / saturation / budget exhaustion to enter S5', () => {
    expect(
      validateStageTransition({
        from: 'hypothesis_testing',
        to: 'root_cause_review',
        context: context({ allProbesCompleted: true, hasNewEvidence: false }),
      }),
    ).toMatchObject({ allowed: false, failedGuards: ['hasNewEvidence|evidenceSaturated|budgetExhausted'] });

    expect(
      validateStageTransition({
        from: 'hypothesis_testing',
        to: 'root_cause_review',
        context: context({ allProbesCompleted: false, hasNewEvidence: true }),
      }),
    ).toMatchObject({ allowed: false, failedGuards: ['allProbesCompleted'] });

    expect(
      validateStageTransition({
        from: 'hypothesis_testing',
        to: 'root_cause_review',
        context: context({ allProbesCompleted: true, hasNewEvidence: true }),
      }),
    ).toMatchObject({ allowed: true });

    expect(
      validateStageTransition({
        from: 'hypothesis_testing',
        to: 'root_cause_review',
        context: context({ allProbesCompleted: true, evidenceSaturated: true }),
      }),
    ).toMatchObject({ allowed: true });

    expect(
      validateStageTransition({
        from: 'hypothesis_testing',
        to: 'root_cause_review',
        context: context({ allProbesCompleted: true, budgetExhausted: true }),
      }),
    ).toMatchObject({ allowed: true });
  });

  it('requires human root-cause approval AND eligibility before S6', () => {
    expect(
      validateStageTransition({
        from: 'root_cause_review',
        to: 'actions',
        context: context({ rootCauseApproved: true, rootCauseEligible: false }),
      }),
    ).toMatchObject({ allowed: false, failedGuards: ['rootCauseEligible'] });

    expect(
      validateStageTransition({
        from: 'root_cause_review',
        to: 'actions',
        context: context({ rootCauseApproved: false, rootCauseEligible: true }),
      }),
    ).toMatchObject({ allowed: false, failedGuards: ['rootCauseApproved'] });

    expect(
      validateStageTransition({
        from: 'root_cause_review',
        to: 'actions',
        context: context({ rootCauseApproved: true, rootCauseEligible: true }),
      }),
    ).toMatchObject({ allowed: true });
  });

  it('requires approved actions before reporting', () => {
    expect(
      validateStageTransition({ from: 'actions', to: 'reporting', context: context({ actionsApproved: false }) }),
    ).toMatchObject({ allowed: false, failedGuards: ['actionsApproved'] });
    expect(
      validateStageTransition({ from: 'actions', to: 'reporting', context: context({ actionsApproved: true }) }),
    ).toMatchObject({ allowed: true });
  });
});

describe('root-cause admission rules', () => {
  it('exposes all 8 rules and passes only when every rule is satisfied', () => {
    expect(ROOT_CAUSE_RULES).toHaveLength(8);
    const eligible = evaluateRootCauseEligibility(allPassedRootCause);
    expect(eligible.eligible).toBe(true);
    expect(eligible.failedRules).toEqual([]);
    expect(eligible.results.every((rule) => rule.passed)).toBe(true);
  });

  it.each<[keyof RootCauseRuleInput, string]>([
    ['mechanismExplained', 'mechanism'],
    ['traceableSupportingEvidence', 'traceable-support'],
    ['refutingRecorded', 'refuting-recorded'],
    ['probeCompletedOrExplained', 'probe-result'],
    ['scopeDefined', 'scope-defined'],
    ['freshnessAcceptable', 'freshness-acceptable'],
    ['assertionsCited', 'assertions-cited'],
    ['unknownsExplicit', 'unknowns-explicit'],
  ])('rejects when %s is missing', (field, expectedRule) => {
    const result = evaluateRootCauseEligibility({ ...allPassedRootCause, [field]: false });
    expect(result.eligible).toBe(false);
    expect(result.failedRules).toContain(expectedRule);
  });
});
