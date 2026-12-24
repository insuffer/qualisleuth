import { describe, expect, it } from 'vitest';
import {
  addBusinessSeconds,
  approvalTtlFor,
  businessSecondsBetween,
  checkRunBudget,
  computeExpiry,
  createDemoPolicy,
  createRunBudget,
  DEMO_APPROVAL_POLICY,
  DEMO_APPROVAL_TTL,
  DEMO_BUSINESS_CALENDAR,
  DEMO_FRESHNESS_POLICY,
  DEMO_PROBE_POLICY,
} from '../src/quality/harness/run-policy';
import { evaluateOvenRetest, ProbePolicyError } from '../src/quality/investigation/probe-policy';
import { T0 } from './helpers';

describe('pilot policy snapshot (confirmed recommendations)', () => {
  it('pins writeTools=disabled, fail-closed timeout, role matrix, pilot TTLs, probe rules & freshness', () => {
    const policy = createDemoPolicy();
    expect(policy.writeTools).toBe('disabled');
    expect(policy.approvalOnTimeout).toBe('reject');
    expect(policy.approvalPolicy).toEqual(DEMO_APPROVAL_POLICY);
    expect(policy.approvalTtl).toEqual(DEMO_APPROVAL_TTL);
    expect(policy.businessCalendar).toEqual(DEMO_BUSINESS_CALENDAR);
    expect(policy.probePolicy).toEqual(DEMO_PROBE_POLICY);
    expect(policy.freshnessPolicy).toEqual(DEMO_FRESHNESS_POLICY);
    expect(policy.retryBackoffMs).toEqual([250, 1000, 4000]);

    // 审批责任矩阵（已确认）
    expect(DEMO_APPROVAL_POLICY.eligibleRolesByKind.scope).toEqual({
      anyOf: ['qe', 'quality_supervisor'],
      requireSeparateApprover: false,
    });
    expect(DEMO_APPROVAL_POLICY.eligibleRolesByKind.root_cause).toEqual({
      anyOf: ['quality_lead'],
      requireSeparateApprover: true,
    });
    expect(DEMO_APPROVAL_POLICY.eligibleRolesByKind.actions).toEqual({
      anyOf: ['quality_lead'],
      requireSeparateApprover: true,
    });
    expect(DEMO_APPROVAL_POLICY.eligibleRolesByKind.report).toEqual({
      anyOf: ['quality_lead', 'customer_quality'],
      requireSeparateApprover: true,
    });
    expect(DEMO_APPROVAL_POLICY.actionCountersignRoles).toEqual({
      process: ['process_engineer'],
      equipment: ['equipment_engineer'],
    });
    // 试点 V3：关闭按措施类别追加的会签组 → 每类审批仅 1 名合资格审批人
    expect(DEMO_APPROVAL_POLICY.actionCountersignEnabled).toBe(false);
    expect(policy.policyId).toBe('POL-SMT-PILOT-V3');
  });

  it('pilot TTL mapping by kind × priority', () => {
    const policy = createDemoPolicy();
    expect(approvalTtlFor(policy, 'scope', 'P0')).toBe(7200);
    expect(approvalTtlFor(policy, 'scope', 'P1')).toBe(7200);
    expect(approvalTtlFor(policy, 'scope', 'P2')).toBe(14400);
    expect(approvalTtlFor(policy, 'scope', 'P3')).toBe(14400);
    expect(approvalTtlFor(policy, 'root_cause', 'P1')).toBe(14400);
    expect(approvalTtlFor(policy, 'root_cause', 'P3')).toBe(28800);
    expect(approvalTtlFor(policy, 'actions', 'P0')).toBe(14400);
    expect(approvalTtlFor(policy, 'actions', 'P2')).toBe(28800);
    expect(approvalTtlFor(policy, 'report', 'P0')).toBe(28800); // 1 工作日
    expect(approvalTtlFor(policy, 'report', 'P2')).toBe(57600); // 2 工作日
    expect(approvalTtlFor(policy, 'report', 'P3')).toBe(86400); // 3 工作日
  });

  it('overrides merge safely (TTL, freshness, policy id, writeTools remain explicitly configurable)', () => {
    const policy = createDemoPolicy({
      approvalTtl: { scope: { P1: 60 } },
      freshnessPolicy: { SPC: { maxAgeMinutes: 15, maxFutureSkewSec: 60 } },
      policyId: 'POL-TEST',
    });
    expect(policy.policyId).toBe('POL-TEST');
    expect(approvalTtlFor(policy, 'scope', 'P1')).toBe(60);
    expect(approvalTtlFor(policy, 'scope', 'P0')).toBe(7200);
    expect(policy.freshnessPolicy.SPC).toEqual({ maxAgeMinutes: 15, maxFutureSkewSec: 60 });
    expect(policy.freshnessPolicy.MES).toEqual(DEMO_FRESHNESS_POLICY.MES);
  });
});

describe('business calendar & expiry', () => {
  it('skips lunch break, nights, weekends and holidays', () => {
    // 2026-12-22 11:00 +08:00 + 2 工作小时：11–12（1h）+ 午休 + 13–14（1h） → 14:00
    expect(addBusinessSeconds(new Date(T0), 7200, DEMO_BUSINESS_CALENDAR).toISOString()).toBe('2026-12-22T06:00:00.000Z');
    // 周五 17:30 + 1h → 周一 09:30
    expect(
      addBusinessSeconds(new Date('2026-12-25T09:30:00.000Z'), 3600, DEMO_BUSINESS_CALENDAR).toISOString(),
    ).toBe('2026-12-28T01:30:00.000Z');
    // 节假日顺延
    const holidayCalendar = { ...DEMO_BUSINESS_CALENDAR, holidays: ['2026-12-28'] };
    expect(
      addBusinessSeconds(new Date('2026-12-25T09:30:00.000Z'), 3600, holidayCalendar).toISOString(),
    ).toBe('2026-12-29T01:30:00.000Z');
    // 非工作时段起点：周六 10:00 + 1h → 周一 10:00
    expect(
      addBusinessSeconds(new Date('2026-12-26T02:00:00.000Z'), 3600, DEMO_BUSINESS_CALENDAR).toISOString(),
    ).toBe('2026-12-28T02:00:00.000Z');
  });

  it('computes business seconds between absolute timestamps and expiry consistently', () => {
    const expiry = new Date(computeExpiry(new Date(T0), 7200, DEMO_BUSINESS_CALENDAR));
    expect(businessSecondsBetween(new Date(T0), expiry, DEMO_BUSINESS_CALENDAR)).toBe(7200);
    expect(computeExpiry(new Date(T0), 28800, DEMO_BUSINESS_CALENDAR)).toBe('2026-12-23T03:00:00.000Z');
    expect(
      businessSecondsBetween(new Date(T0), new Date(computeExpiry(new Date(T0), 28800, DEMO_BUSINESS_CALENDAR)), DEMO_BUSINESS_CALENDAR),
    ).toBe(28800);
  });
});

describe('probe policy: oven retest evaluation', () => {
  const policy = createDemoPolicy();
  const base = { oven: 'RF-03', zone: 5, recipe: 'SAC305-DEMO' };

  it('classifies supports / inconclusive / refutes using versioned thresholds', () => {
    const supports = evaluateOvenRetest(policy, { ...base, peakC: 239.9 });
    expect(supports.outcome).toBe('supports');
    expect(supports.policyVersion).toBe('oven-retest-pilot@1.0');
    expect(supports.deltaFromBaselineC).toBe(-4.4);
    expect(supports.rule.calibratedBy).toContain('演示标定');

    // 边界：supportBelowC 本身落入灰区
    expect(evaluateOvenRetest(policy, { ...base, peakC: 240.0 }).outcome).toBe('inconclusive');
    expect(evaluateOvenRetest(policy, { ...base, peakC: 242.49 }).outcome).toBe('inconclusive');
    expect(evaluateOvenRetest(policy, { ...base, peakC: 242.5 }).outcome).toBe('refutes');
    expect(evaluateOvenRetest(policy, { ...base, peakC: 244.3 }).outcome).toBe('refutes');
  });

  it('fails closed when no calibrated rule matches or input is invalid', () => {
    expect(() => evaluateOvenRetest(policy, { ...base, recipe: 'UNKNOWN-RECIPE', peakC: 238 })).toThrowError(
      expect.objectContaining({ code: 'RULE_NOT_FOUND' }),
    );
    expect(() => evaluateOvenRetest(policy, { ...base, oven: 'RF-99', peakC: 238 })).toThrowError(ProbePolicyError);
    expect(() => evaluateOvenRetest(policy, { ...base, peakC: Number.NaN })).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });

  it('supports per-oven / per-recipe calibration overrides via policy snapshot', () => {
    const custom = createDemoPolicy({
      probePolicy: {
        ovenRetest: [
          ...DEMO_PROBE_POLICY.ovenRetest,
          {
            oven: 'RF-04',
            zone: 6,
            recipe: 'SAC305-V2',
            baselineC: 246.0,
            supportBelowC: 242.0,
            refuteAtOrAboveC: 244.0,
            policyVersion: 'oven-retest-rf04@2.0',
            calibratedBy: '工艺工程 王工',
            calibratedAt: '2026-12-10T00:00:00.000Z',
            msaRef: 'MSA-2026-12',
          },
        ],
      },
    });
    const evaluation = evaluateOvenRetest(custom, { oven: 'RF-04', zone: 6, recipe: 'SAC305-V2', peakC: 241.5 });
    expect(evaluation).toMatchObject({ outcome: 'supports', policyVersion: 'oven-retest-rf04@2.0' });
  });
});

describe('budget guard remains explicit', () => {
  it('detects wall-clock / tool-call / token budget exhaustion', () => {
    const policy = createDemoPolicy();
    const base = createRunBudget('RUN-1', T0);
    expect(checkRunBudget(policy, base, new Date(T0))).toMatchObject({ ok: true });
    expect(checkRunBudget(policy, { ...base, toolCallsUsed: policy.maxToolCalls }, new Date(T0))).toMatchObject({
      ok: false,
      reason: 'TOOL_CALL_BUDGET',
    });
    expect(checkRunBudget(policy, { ...base, tokensUsedK: policy.maxTokensK }, new Date(T0))).toMatchObject({
      ok: false,
      reason: 'TOKEN_BUDGET',
    });
    expect(checkRunBudget(policy, base, new Date(Date.parse(T0) + policy.maxWallClockMin * 60_000))).toMatchObject({
      ok: false,
      reason: 'WALL_CLOCK',
    });
  });
});
