import { describe, expect, it } from 'vitest';
import type { Hypothesis, Principal } from '../shared/quality-contract';
import { InvestigationHarness, HarnessError } from '../src/quality/harness/investigation-harness';
import {
  DEMO_APPROVAL_POLICY,
  addBusinessSeconds,
  createDemoPolicy,
  type BusinessCalendar,
  type RunPolicySnapshot,
} from '../src/quality/harness/run-policy';
import { FakeSourceHub, MutableClock, T0, T0_PLUS_60S, makeSampleResult, makeSampleTool, sampleSourceHealth, START_INPUT, SAMPLE_HYPOTHESIS_INPUT, ALL_ROOT_CAUSE_RULES_PASS, makeActionPlan, QE_PRINCIPAL, QE_PEER_PRINCIPAL, QUALITY_SUPERVISOR_PRINCIPAL, QUALITY_LEAD_PRINCIPAL, PROCESS_ENGINEER_PRINCIPAL, EQUIPMENT_ENGINEER_PRINCIPAL, AUDITOR_PRINCIPAL, QUALITY_LEAD_ACTOR, AGENT_ACTOR } from './helpers';
import { MemoryTraceStorage, TraceStore } from '../src/quality/trace/trace-store';
import { ToolProxy, ToolRegistry } from '../src/quality/harness/tool-proxy';

const CASE_ID = START_INPUT.caseId;

interface CoreOptions {
  scopeTtlSec?: number;
  maxToolCalls?: number;
  withToolProxy?: boolean;
  policy?: RunPolicySnapshot;
}

function makeCoreHarness(options: CoreOptions = {}) {
  const clock = new MutableClock(T0);
  const storage = new MemoryTraceStorage();
  const trace = new TraceStore({ storage, now: clock.now });
  const basePolicy = options.policy ?? createDemoPolicy();
  const policy =
    options.scopeTtlSec !== undefined || options.maxToolCalls !== undefined
      ? createDemoPolicy({
          ...(options.scopeTtlSec !== undefined
            ? { approvalTtl: { ...basePolicy.approvalTtl, scope: { ...basePolicy.approvalTtl.scope, P1: options.scopeTtlSec } } }
            : {}),
          ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
          ...(options.policy ? { ...options.policy } : {}),
        })
      : basePolicy;

  let sourceHub: FakeSourceHub | undefined;
  let toolProxy: ToolProxy | undefined;
  if (options.withToolProxy) {
    const registry = new ToolRegistry().register(makeSampleTool());
    sourceHub = new FakeSourceHub().on('mes.query_lots', () => makeSampleResult());
    toolProxy = new ToolProxy({ registry, sourceHub, trace, now: clock.now, sleep: async () => undefined });
  }
  const harness = new InvestigationHarness({ trace, toolProxy, policy, now: clock.now });
  return { clock, storage, trace, harness, policy, sourceHub, toolProxy };
}

/** Start case and walk S0 → S2 using valid guards. */
async function startToScope(options: CoreOptions = {}) {
  const ctx = makeCoreHarness(options);
  await ctx.harness.start(START_INPUT, QE_PRINCIPAL);
  await ctx.harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });
  await ctx.harness.advanceStage(CASE_ID, 'scope', { keyFactsTraceable: true });
  return ctx;
}

/** S2: request + approve scope, advance to S3. Returns approval for assertions. */
async function approveScope(ctx: ReturnType<typeof makeCoreHarness>, approver: Principal = QE_PRINCIPAL) {
  const { approval } = await ctx.harness.requestApproval(CASE_ID, {
    kind: 'scope',
    title: '审批调查范围',
    summary: '纳入 9 个批次 / 1,240 片',
  });
  await ctx.harness.decideApproval(
    CASE_ID,
    { approvalId: approval.id, decision: 'approved', comment: '范围依据充分，同意。' },
    approver,
  );
  await ctx.harness.advanceStage(CASE_ID, 'hypothesis_generation');
  return approval;
}

/** Start with one verified evidence from a tool at S1, walk to S5 with a probe-done H1. */
async function startToRootCauseReview(options: CoreOptions = {}) {
  const ctx = makeCoreHarness({ ...options, withToolProxy: true });
  const { harness } = ctx;
  await harness.start(START_INPUT, QE_PRINCIPAL);
  await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });
  const toolResult = await harness.executeTool(
    CASE_ID,
    { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
    { principal: QE_PRINCIPAL, sourceHealth: sampleSourceHealth() },
  );
  expect(toolResult.evidenceIds).toEqual(['EV-001']);

  await harness.advanceStage(CASE_ID, 'scope', { keyFactsTraceable: true });
  await approveScope(ctx);

  await harness.addHypothesis(
    CASE_ID,
    {
      ...SAMPLE_HYPOTHESIS_INPUT,
      supportingEvidenceIds: ['EV-001'],
      status: 'supported',
      confidence: 0.72,
    },
    AGENT_ACTOR,
  );
  await harness.advanceStage(CASE_ID, 'hypothesis_testing');
  const atS4 = await harness.getCase(CASE_ID);
  const h1 = atS4.hypotheses['H1']!;
  await harness.updateHypothesis(
    CASE_ID,
    {
      ...h1,
      verificationProbe: { ...h1.verificationProbe!, status: 'done', resultNote: '峰值 237.6°C' },
    },
    AGENT_ACTOR,
  );
  await harness.advanceStage(CASE_ID, 'root_cause_review', { allProbesCompleted: true, hasNewEvidence: true });
  return ctx;
}

/** From S5 (probe done, verified EV-001): root approval → human confirm → S6 via structured rule evaluation. */
async function confirmRootCauseAndEnterActions(ctx: ReturnType<typeof makeCoreHarness>, confirmActor = QUALITY_LEAD_ACTOR, approver: Principal = QUALITY_LEAD_PRINCIPAL) {
  const { harness } = ctx;
  const { approval } = await harness.requestApproval(CASE_ID, {
    kind: 'root_cause',
    title: '确认候选根因 H1',
    summary: 'RF-03 第 5 温区加热不足；反证与未知项已记录',
    hypothesisId: 'H1',
    evidenceIds: ['EV-001'],
  });
  await harness.decideApproval(
    CASE_ID,
    { approvalId: approval.id, decision: 'approved', comment: '证据链完整，确认根因' },
    approver,
  );
  const atS5 = await harness.getCase(CASE_ID);
  const confirmed: Hypothesis = { ...atS5.hypotheses['H1']!, status: 'confirmed' };
  await harness.updateHypothesis(CASE_ID, confirmed, confirmActor);
  await harness.advanceStage(CASE_ID, 'actions', { rootCauseEvaluation: ALL_ROOT_CAUSE_RULES_PASS });
  return approval;
}

describe('InvestigationHarness: start, Principal, recovery', () => {
  it('starts at S0 with case_created → context_assembled → run_started and records ownerUserId', async () => {
    const { harness, trace } = makeCoreHarness();
    const { projection, runId } = await harness.start(START_INPUT, QE_PRINCIPAL);

    expect(runId).toBe(START_INPUT.runId);
    expect(projection).toMatchObject({
      id: CASE_ID,
      stage: 'intake',
      status: 'active',
      paused: false,
      activeRunId: START_INPUT.runId,
      ownerUserId: QE_PRINCIPAL.userId,
      scope: { confirmed: false },
      reportVersion: null,
      reportHash: null,
      reportCitationCheck: null,
      lastSeq: 3,
    });
    const events = await trace.readCase(CASE_ID);
    expect(events.map((event) => event.type)).toEqual(['case_created', 'context_assembled', 'run_started']);
    expect(events[0]?.actor).toMatchObject({ role: 'human', id: QE_PRINCIPAL.userId, roles: ['qe'] });

    await expect(harness.start(START_INPUT, QE_PRINCIPAL)).rejects.toMatchObject({ code: 'CASE_EXISTS' });
    expect(await harness.getCase(CASE_ID)).toEqual(projection);
    expect((await harness.getBudget(CASE_ID, runId)).toolCallsUsed).toBe(0);
  });

  it('rejects non-QE roles, untrusted/forged principals and out-of-scope starts', async () => {
    const { harness } = makeCoreHarness();
    await expect(harness.start(START_INPUT, AUDITOR_PRINCIPAL)).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });
    await expect(harness.start(START_INPUT, PROCESS_ENGINEER_PRINCIPAL)).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });
    await expect(
      harness.start(START_INPUT, { role: 'human', name: '陈思远' } as unknown as Principal),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });
    await expect(
      harness.start(START_INPUT, { ...QE_PRINCIPAL, dataScope: { factories: ['东莞一厂'] } }),
    ).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
    await expect(
      harness.start(START_INPUT, { ...QE_PRINCIPAL, dataScope: { lines: ['SMT 01 线'] } }),
    ).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
    expect(await harness.getCase(CASE_ID).catch((error) => error)).toMatchObject({ code: 'RECOVERY_FAILED' });
  });

  it('enforces structured scope validation and prevents editing scope while a scope approval is pending', async () => {
    const { harness } = await startToScope();
    const badScope = { ...START_INPUT.initialScope, batches: 2 }; // lotIds 仍为 9 条 → 不一致
    await expect(
      harness.updateScope(CASE_ID, badScope as never, QUALITY_SUPERVISOR_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // 范围更新需要 QE / 质量主管 / 质量负责人角色；审计员 / 工艺工程师不可以
    await expect(
      harness.updateScope(CASE_ID, START_INPUT.initialScope, AUDITOR_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });

    // 质量主管的数据范围覆盖苏州二厂即可更新范围
    const updated = await harness.updateScope(
      CASE_ID,
      { ...START_INPUT.initialScope, units: 1300, summary: '纳入 9 个批次 / 1,300 片（更新草稿）' },
      QUALITY_SUPERVISOR_PRINCIPAL,
    );
    expect(updated.scope).toMatchObject({ units: 1300, confirmed: false, batches: 9 });

    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次 / 1,300 片',
    });
    await expect(
      harness.updateScope(CASE_ID, { ...START_INPUT.initialScope, units: 999 }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'PENDING_APPROVAL_EXISTS' });
    expect((await harness.getCase(CASE_ID, { allowExpiredPendingApproval: true })).approvals[approval.id]?.status).toBe('pending');
  });
});

describe('InvestigationHarness: approval responsibility matrix, scope approval & TTL', () => {
  it('allows QE or quality supervisor to approve scope (same-person allowed), rejects other roles and non-human principals', async () => {
    const { harness, clock } = await startToScope();
    const { approval, projection: pendingProjection } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 SMT-03 线 9 个批次、1,240 片',
    });

    // 默认试点 TTL：P1 scope = 2 工作小时；T0=11:00 本地 → 跳过 12:00–13:00 午休 → 14:00 本地（06:00Z）
    expect(approval).toMatchObject({
      id: 'APR-0318-SCP-01',
      kind: 'scope',
      status: 'pending',
      initialDurationSec: 7200,
      calendarId: 'CN-SUZHOU-PILOT-8H',
      requestedBy: { userId: QE_PRINCIPAL.userId, name: '陈思远' },
      requireSeparateApprover: false,
      requiredApproverGroups: [['qe', 'quality_supervisor']],
      signatures: [],
      target: { type: 'scope', version: 'scope-draft' },
    });
    expect(approval.expiresAt).toBe('2026-12-22T06:00:00.000Z');
    expect(approval.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(pendingProjection.paused).toBe(true);
    expect(pendingProjection.status).toBe('active');

    // 角色矩阵：工艺工程师 / 设备工程师 / 审计员 / 质量负责人均不在 scope 审批组
    for (const principal of [PROCESS_ENGINEER_PRINCIPAL, EQUIPMENT_ENGINEER_PRINCIPAL, AUDITOR_PRINCIPAL, QUALITY_LEAD_PRINCIPAL]) {
      await expect(
        harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '同意' }, principal),
      ).rejects.toMatchObject({ code: 'APPROVER_NOT_ELIGIBLE' });
    }
    // 数据范围不覆盖案件的 QE 不能审批（即使角色符合）
    await expect(
      harness.decideApproval(
        CASE_ID,
        { approvalId: approval.id, decision: 'approved', comment: '同意' },
        { ...QE_PEER_PRINCIPAL, dataScope: { factories: ['东莞一厂'] } },
      ),
    ).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
    // 伪造的 actor / 空意见
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '同意' }, { role: 'human', name: '顾明远' } as unknown as Principal),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '   ' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    // 未知 reasonCode
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '同意', reasonCode: 'made_up' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // 质量主管（数据范围覆盖苏州二厂）批准 scope；scope 允许同人，所以 QE 自己也可（另用例验证）
    clock.advanceSeconds(10);
    const decided = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '范围依据充分，同意。', reasonCode: 'other', idempotencyKey: 'idem-scope-1' },
      QUALITY_SUPERVISOR_PRINCIPAL,
    );
    expect(decided.scope.confirmed).toBe(true);
    expect(decided.paused).toBe(false);
    expect(decided.status).toBe('active');
    expect(decided.approvals[approval.id]).toMatchObject({
      status: 'approved',
      comment: '范围依据充分，同意。',
      reasonCode: 'other',
      decidedBy: '王主管',
    });
    expect(decided.approvals[approval.id]?.signatures).toHaveLength(1);
    expect(decided.approvals[approval.id]?.signatures[0]).toMatchObject({
      groupIndex: 0,
      userId: QUALITY_SUPERVISOR_PRINCIPAL.userId,
      roles: ['quality_supervisor'],
    });

    // 同幂等键重放不重复写事件；不同请求体冲突
    const seqAfter = decided.lastSeq;
    const replay = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '范围依据充分，同意。', reasonCode: 'other', idempotencyKey: 'idem-scope-1' },
      QUALITY_SUPERVISOR_PRINCIPAL,
    );
    expect(replay.lastSeq).toBe(seqAfter);
    await expect(
      harness.decideApproval(
        CASE_ID,
        { approvalId: approval.id, decision: 'returned', comment: '改了主意', idempotencyKey: 'idem-scope-1' },
        QUALITY_SUPERVISOR_PRINCIPAL,
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    await expect(harness.advanceStage(CASE_ID, 'hypothesis_generation')).resolves.toMatchObject({ stage: 'hypothesis_generation' });
  });

  it('allows the responsible QE to approve their own scope request (scope does not require separation)', async () => {
    const { harness } = await startToScope();
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次 / 1,240 片',
    });
    const decided = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: 'QE 确认自己提出的范围草稿' },
      QE_PRINCIPAL,
    );
    expect(decided.scope.confirmed).toBe(true);
    expect(decided.approvals[approval.id]?.status).toBe('approved');
  });

  it('computes business-calendar TTL across nights / weekends (default pilot TTLs)', async () => {
    const ctx = makeCoreHarness();
    const calendar: BusinessCalendar = ctx.policy.businessCalendar;
    // T0 = 2026-12-22 11:00 Asia/Shanghai (Tuesday). P1 scope 2h → 14:00 local (skip lunch 12–13).
    expect(addBusinessSeconds(new Date(T0), 7200, calendar).toISOString()).toBe('2026-12-22T06:00:00.000Z');
    // Friday 17:30 local + 1h → Monday 09:30 local（2026-12-25 是周五）
    const friday1730 = '2026-12-25T09:30:00.000Z'; // 17:30 +08:00
    expect(addBusinessSeconds(new Date(friday1730), 3600, calendar).toISOString()).toBe('2026-12-28T01:30:00.000Z');
    // 节假日不工作
    const holidayCalendar: BusinessCalendar = { ...calendar, holidays: ['2026-12-28'] };
    expect(addBusinessSeconds(new Date(friday1730), 3600, holidayCalendar).toISOString()).toBe('2026-12-29T01:30:00.000Z');

    // 不同优先级映射：report P1 = 1 工作日(8h)，P3 = 3 工作日(24h)
    const { harness } = await startToScope();
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: 'TTL 校验',
    });
    expect(approval.initialDurationSec).toBe(7200);
    expect(approval.expiresAt).toBe('2026-12-22T06:00:00.000Z');
  });

  it('returns / rejects keep waiting_human; resubmission creates a NEW approval linked via resubmits', async () => {
    const { harness, trace } = await startToScope();
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次',
    });

    const returned = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'returned', comment: '请补充排除 SMT-01 线的依据。', reasonCode: 'scope_missing_exclusion' },
      QE_PRINCIPAL,
    );
    expect(returned).toMatchObject({ status: 'waiting_human', paused: true });
    expect(returned.scope.confirmed).toBe(false);
    expect(returned.approvals[approval.id]).toMatchObject({ status: 'returned', reasonCode: 'scope_missing_exclusion' });

    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '同意' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'APPROVAL_NOT_PENDING' });

    const resubmitted = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围（重新提交）',
      summary: '已补充排除依据',
    });
    expect(resubmitted.approval.id).toBe('APR-0318-SCP-02');
    expect(resubmitted.approval.resubmits).toBe(approval.id);
    expect(resubmitted.projection.approvals[approval.id]?.status).toBe('returned'); // 旧单保持原状态
    expect(resubmitted.approval.signatures).toEqual([]);

    const rejected = await harness.decideApproval(
      CASE_ID,
      { approvalId: resubmitted.approval.id, decision: 'rejected', comment: '范围仍然过大。', reasonCode: 'scope_too_wide' },
      QUALITY_SUPERVISOR_PRINCIPAL,
    );
    expect(rejected.status).toBe('waiting_human');
    expect(rejected.scope.confirmed).toBe(false);
    expect(rejected.approvals[resubmitted.approval.id]?.status).toBe('rejected');

    // 第三次重提自动关联最近一张未通过的同类型审批单
    const third = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围（第二次重提）',
      summary: '按主管意见缩小到 9 个批次',
    });
    expect(third.approval.id).toBe('APR-0318-SCP-03');
    expect(third.approval.resubmits).toBe('APR-0318-SCP-02');
    const events = await trace.readCase(CASE_ID);
    expect(events.filter((event) => event.type === 'approval_requested')).toHaveLength(3);
  });

  it('fails closed on expired pending approval: recovery fails, late decision rejected, timeout marks expired', async () => {
    const { clock, harness, trace } = await startToScope({ scopeTtlSec: 60 });
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次',
    });
    expect(approval.expiresAt).toBe(T0_PLUS_60S);

    // 未来时间来自系统时钟：推进到过期前 1 秒仍恢复成功；跨过到期时间即 fail closed
    clock.advanceSeconds(59);
    await expect(harness.getCase(CASE_ID)).resolves.toMatchObject({ paused: true });
    clock.advanceSeconds(2);

    let recoveryError: unknown;
    try {
      await harness.getCase(CASE_ID);
    } catch (error) {
      recoveryError = error;
    }
    expect(recoveryError).toBeInstanceOf(HarnessError);
    expect(recoveryError).toMatchObject({ code: 'RECOVERY_FAILED' });
    expect(
      (recoveryError as HarnessError).details as Array<{ code: string; approvalId?: string }>,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'PENDING_APPROVAL_EXPIRED', approvalId: approval.id })]));

    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '迟到的批准' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });

    const expired = await harness.expireDueApprovals(clock.now());
    expect(expired.map((item) => item.id)).toEqual([approval.id]);

    const after = await harness.getCase(CASE_ID);
    expect(after.approvals[approval.id]).toMatchObject({
      status: 'expired',
      decidedBy: '超时策略',
      comment: '审批超时，已按 fail-closed 策略自动拒绝。',
    });
    expect(after.status).toBe('waiting_human');
    expect(after.paused).toBe(true);
    expect(after.scope.confirmed).toBe(false);

    const decisionEvents = (await trace.readCase(CASE_ID)).filter((event) => event.type === 'approval_decided');
    expect(decisionEvents).toHaveLength(1);
    expect(decisionEvents[0]?.payload).toMatchObject({ approvalId: approval.id, decision: 'expired' });
    expect(await harness.expireDueApprovals(clock.now())).toEqual([]);

    // 超时后重提：新单 SCP-02，resubmits 指向已超时的 SCP-01
    const resubmitted = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围（超时后重提）',
      summary: '重新提交',
    });
    expect(resubmitted.approval).toMatchObject({ id: 'APR-0318-SCP-02', resubmits: approval.id, status: 'pending' });
    expect(resubmitted.projection.approvals[approval.id]?.status).toBe('expired');
  });
});

describe('InvestigationHarness: run controls & close case', () => {
  it('pauses / resumes a run; pending approval blocks resume; closing voids pending approvals first', async () => {
    const { harness, trace } = makeCoreHarness();
    await harness.start(START_INPUT, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });

    expect((await harness.pauseRun(CASE_ID, QE_PRINCIPAL)).paused).toBe(true);
    expect((await harness.resumeRun(CASE_ID, QE_PRINCIPAL)).paused).toBe(false);
    await expect(harness.pauseRun(CASE_ID, AUDITOR_PRINCIPAL)).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });

    await harness.advanceStage(CASE_ID, 'scope', { keyFactsTraceable: true });
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次',
    });
    await expect(harness.resumeRun(CASE_ID, QE_PRINCIPAL)).rejects.toMatchObject({ code: 'PENDING_APPROVAL_EXISTS' });

    const closed = await harness.closeCase(CASE_ID, QE_PRINCIPAL, '误报，关闭调查');
    expect(closed).toMatchObject({ status: 'cancelled', paused: true, activeRunId: null });
    expect(closed.approvals[approval.id]?.status).toBe('expired');

    const events = await trace.readCase(CASE_ID);
    expect(events.slice(-2).map((event) => event.type)).toEqual(['approval_decided', 'case_closed']);
    expect(events.at(-2)?.payload).toMatchObject({ approvalId: approval.id, decision: 'expired' });
    expect(events.at(-1)?.actor).toMatchObject({ role: 'human', id: QE_PRINCIPAL.userId });

    await expect(harness.closeCase(CASE_ID, QE_PRINCIPAL)).rejects.toMatchObject({ code: 'CASE_TERMINATED' });
    await expect(harness.getCase(CASE_ID)).resolves.toMatchObject({ status: 'cancelled' });
  });
});

describe('InvestigationHarness: read-only tools → Evidence → projection', () => {
  it('executes tools via ToolProxy using Principal dataScope, registers Evidence, updates budget, blocks over budget', async () => {
    const { harness, trace, sourceHub, clock } = makeCoreHarness({ withToolProxy: true, maxToolCalls: 1 });
    await harness.start(START_INPUT, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });
    const options = { principal: QE_PRINCIPAL, sourceHealth: sampleSourceHealth() };

    const first = await harness.executeTool(
      CASE_ID,
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      options,
    );
    expect(first.outcome).toMatchObject({ outcome: 'ok', decision: 'allow', reasonCode: 'ALLOWED_READ_ONLY' });
    expect(first.evidenceIds).toEqual(['EV-001']);
    expect(first.projection.evidence['EV-001']).toMatchObject({
      id: 'EV-001',
      caseId: CASE_ID,
      status: 'verified',
      claim: '按批次查询 38 个批次，疑似 1 批',
    });
    expect(first.outcome.freshness).toMatchObject({ stale: false });
    expect(sourceHub?.calls).toHaveLength(1);
    expect(await harness.getBudget(CASE_ID, START_INPUT.runId)).toMatchObject({ toolCallsUsed: 1 });
    const events = await trace.readCase(CASE_ID);
    expect(events.slice(-4).map((event) => event.type)).toEqual([
      'tool_requested',
      'tool_decision',
      'tool_result',
      'evidence_registered',
    ]);

    clock.advanceSeconds(1);
    const second = await harness.executeTool(
      CASE_ID,
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      options,
    );
    expect(second.outcome).toMatchObject({ outcome: 'denied', decision: 'deny', reasonCode: 'BUDGET_EXHAUSTED' });
    expect(second.evidenceIds).toEqual([]);
    expect(Object.keys(second.projection.evidence)).toEqual(['EV-001']);
    expect(sourceHub?.calls).toHaveLength(1);
  });

  it('blocks tools when principal dataScope is out of scope / approval pending, and refuses after close', async () => {
    const { harness, sourceHub } = makeCoreHarness({ withToolProxy: true });
    await harness.start(START_INPUT, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });
    await expect(
      harness.executeTool(
        CASE_ID,
        { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
        { principal: AUDITOR_PRINCIPAL, sourceHealth: sampleSourceHealth() },
      ),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });

    const outOfScope = await harness.executeTool(
      CASE_ID,
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      {
        principal: { ...QE_PRINCIPAL, dataScope: { factories: ['东莞一厂'] } },
        sourceHealth: sampleSourceHealth(),
      },
    );
    expect(outOfScope.outcome).toMatchObject({ outcome: 'denied', reasonCode: 'OUT_OF_SCOPE' });
    expect(sourceHub?.calls).toHaveLength(0);

    await harness.advanceStage(CASE_ID, 'scope', { keyFactsTraceable: true });
    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'scope',
      title: '审批调查范围',
      summary: '纳入 9 个批次',
    });
    const blockedByApproval = await harness.executeTool(
      CASE_ID,
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      { principal: QE_PRINCIPAL, sourceHealth: sampleSourceHealth() },
    );
    expect(blockedByApproval.outcome).toMatchObject({ outcome: 'denied', reasonCode: 'APPROVAL_PENDING' });
    expect(sourceHub?.calls).toHaveLength(0);

    await harness.closeCase(CASE_ID, QE_PRINCIPAL, '关闭');
    const afterClose = await harness.getCase(CASE_ID);
    expect(afterClose.approvals[approval.id]?.status).toBe('expired');
    await expect(
      harness.executeTool(
        CASE_ID,
        { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
        { principal: QE_PRINCIPAL, sourceHealth: sampleSourceHealth() },
      ),
    ).rejects.toMatchObject({ code: 'CASE_TERMINATED' });
  });

  it('validates Evidence references & hypothesis confirmation preconditions before appending any event', async () => {
    const { harness, trace } = makeCoreHarness();
    await harness.start(START_INPUT, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });

    await expect(
      harness.addHypothesis(
        CASE_ID,
        { category: 'machine', statement: '引用不存在证据', supportingEvidenceIds: ['EV-999'] },
        AGENT_ACTOR,
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REGISTRATION_FAILED' });
    await expect(
      harness.requestApproval(CASE_ID, {
        kind: 'scope',
        title: '范围审批',
        summary: '引用不存在证据',
        evidenceIds: ['EV-999'],
      }),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REGISTRATION_FAILED' });
    await expect(
      harness.requestApproval(CASE_ID, { kind: 'scope', title: '范围审批', summary: '阶段不匹配' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    // 未审批 / 非人工 / 无 verified 支持证据时，不允许把假设升级为 confirmed，且不能污染 Trace
    const seqBefore = (await trace.readCase(CASE_ID)).length;
    await expect(
      harness.addHypothesis(CASE_ID, { ...SAMPLE_HYPOTHESIS_INPUT, status: 'confirmed' }, AGENT_ACTOR),
    ).rejects.toMatchObject({ code: 'CONFIRMED_HYPOTHESIS_NOT_ALLOWED' });
    expect((await trace.readCase(CASE_ID)).length).toBe(seqBefore);
  });
});

describe('InvestigationHarness: root cause matrix, four-eyes, multi-sign actions & report binding', () => {
  it('enforces root-cause role matrix, four-eyes, structured rule evaluation and evidence preconditions', async () => {
    const ctx = await startToRootCauseReview();
    const { harness, clock, trace } = ctx;
    const h1 = (await harness.getCase(CASE_ID)).hypotheses['H1']!;

    // 请求 root_cause 审批必须指定 hypothesisId
    await expect(
      harness.requestApproval(CASE_ID, { kind: 'root_cause', title: '缺假设', summary: '缺假设' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'root_cause',
      title: '确认候选根因 H1',
      summary: 'RF-03 第 5 温区加热不足',
      hypothesisId: 'H1',
      evidenceIds: ['EV-001'],
    });
    expect(approval).toMatchObject({
      requiredApproverGroups: [['quality_lead']],
      requireSeparateApprover: true,
      target: { type: 'hypothesis', hypothesisId: 'H1' },
      requestedBy: { userId: QE_PRINCIPAL.userId },
    });
    expect(approval.target.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // 非质量负责人（QE 自己也因角色不符被拒）不能批准 root_cause
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: 'QE 尝试自批' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'APPROVER_NOT_ELIGIBLE' });
    // 若同一用户同时持有 qe + quality_lead，也必须因四眼原则被拒绝
    await expect(
      harness.decideApproval(
        CASE_ID,
        { approvalId: approval.id, decision: 'approved', comment: '同人自批' },
        { ...QE_PRINCIPAL, roles: ['qe', 'quality_lead'] },
      ),
    ).rejects.toMatchObject({ code: 'SEPARATION_OF_DUTIES_VIOLATION' });

    clock.advanceSeconds(20);
    const approved = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '证据链完整，确认根因' },
      QUALITY_LEAD_PRINCIPAL,
    );
    expect(approved.approvals[approval.id]?.status).toBe('approved');
    expect(approved.approvals[approval.id]?.signatures[0]).toMatchObject({
      groupIndex: 0,
      userId: QUALITY_LEAD_PRINCIPAL.userId,
      roles: ['quality_lead'],
    });

    // 人工确认必须带 userId 且在 S5；agent 不行；同人用 quality_lead 身份可以（审批已由不同人完成）
    await expect(harness.updateHypothesis(CASE_ID, { ...h1, status: 'confirmed' }, AGENT_ACTOR)).rejects.toMatchObject({
      code: 'ACTOR_NOT_AUTHORIZED',
    });
    await expect(
      harness.updateHypothesis(CASE_ID, { ...h1, status: 'confirmed' }, { role: 'human', name: '无 ID 用户' }),
    ).rejects.toMatchObject({ code: 'ACTOR_NOT_AUTHORIZED' });

    // 审批通过后修改假设的证据关系 → 绑定哈希失效，不能再确认（需重新审批）
    const tampered: Hypothesis = { ...h1, statement: '修改后的假设陈述（与已批准内容不一致）', status: 'confirmed' };
    await expect(harness.updateHypothesis(CASE_ID, tampered, QUALITY_LEAD_ACTOR)).rejects.toMatchObject({
      code: 'CONFIRMED_HYPOTHESIS_NOT_ALLOWED',
    });

    // 正常确认
    const confirmed = await harness.updateHypothesis(CASE_ID, { ...h1, status: 'confirmed' }, QUALITY_LEAD_ACTOR);
    expect(confirmed.hypotheses['H1']?.status).toBe('confirmed');

    // 确认后的假设不可再修改（即使人工也不行）
    await expect(
      harness.updateHypothesis(CASE_ID, { ...confirmed.hypotheses['H1']!, note: '事后补充' }, QUALITY_LEAD_ACTOR),
    ).rejects.toMatchObject({ code: 'HYPOTHESIS_ALREADY_CONFIRMED' });

    // S5→S6 必须提供结构化根因评估；未满足规则时拒绝
    await expect(harness.advanceStage(CASE_ID, 'actions')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      harness.advanceStage(CASE_ID, 'actions', {
        rootCauseEvaluation: { ...ALL_ROOT_CAUSE_RULES_PASS, refutingRecorded: false },
      }),
    ).rejects.toMatchObject({ code: 'GUARD_NOT_SATISFIED' });

    const atActions = await harness.advanceStage(CASE_ID, 'actions', {
      rootCauseEvaluation: ALL_ROOT_CAUSE_RULES_PASS,
    });
    expect(atActions.stage).toBe('actions');
    const stageEvent = (await trace.readCase(CASE_ID)).filter((event) => event.type === 'stage_changed').at(-1);
    expect(stageEvent?.payload).toMatchObject({
      to: 'actions',
      guardEvidence: {
        rootCauseEvaluation: { eligible: true, failedRules: [] },
      },
    });
  });

  it('walks S0 → S7 with all four approvals, report binding and final completion', async () => {
    const ctx = await startToRootCauseReview();
    const { harness, clock, trace } = ctx;
    await confirmRootCauseAndEnterActions(ctx);

    // actions：quality 单组 → 质量负责人批准即可
    const actionsApproval = await harness.requestApproval(CASE_ID, {
      kind: 'actions',
      title: '审批围堵与纠正措施草稿',
      summary: '隔离 1,240 片并校验加热回路；不自动执行',
      actionPlan: makeActionPlan(['quality']),
    });
    expect(actionsApproval.approval.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(actionsApproval.projection.stage).toBe('actions');
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: actionsApproval.approval.id, decision: 'approved', comment: '同意登记草稿' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'APPROVER_NOT_ELIGIBLE' });
    await harness.decideApproval(
      CASE_ID,
      { approvalId: actionsApproval.approval.id, decision: 'approved', comment: '同意登记草稿，不自动执行' },
      QUALITY_LEAD_PRINCIPAL,
    );
    const atReporting = await harness.advanceStage(CASE_ID, 'reporting');
    expect(atReporting.stage).toBe('reporting');

    // 引用校验未通过不能发起报告签核
    const failedDraft = await harness.recordReportDraft(
      CASE_ID,
      { version: 'v0.9', content: '8D DEMO CONTENT final', citationCheck: 'failed' },
      AGENT_ACTOR,
    );
    expect(failedDraft.reportCitationCheck).toBe('failed');
    await expect(
      harness.requestApproval(CASE_ID, { kind: 'report', title: '签核 8D 草稿', summary: 'x' }),
    ).rejects.toMatchObject({ code: 'REPORT_NOT_READY' });

    const draft = await harness.recordReportDraft(
      CASE_ID,
      { version: 'v1.0', content: '8D DEMO CONTENT final', citationCheck: 'passed', sections: ['D1', 'D2', 'D3', 'D4'] },
      AGENT_ACTOR,
    );
    expect(draft.reportVersion).toBe('v1.0');
    expect(draft.reportHash).toMatch(/^[a-f0-9]{64}$/);
    expect(draft.reportCitationCheck).toBe('passed');

    const reportApproval = await harness.requestApproval(CASE_ID, {
      kind: 'report',
      title: '签核 8D D1–D4 草稿并结案',
      summary: '8D 草稿已装配，等待人工签核',
      evidenceIds: ['EV-001'],
    });
    expect(reportApproval.approval).toMatchObject({
      requiredApproverGroups: [['quality_lead', 'customer_quality']],
      requireSeparateApprover: true,
      target: { type: 'report', version: 'v1.0', contentHash: draft.reportHash },
    });

    // 待审批期间不能替换报告草稿
    await expect(
      harness.recordReportDraft(CASE_ID, { version: 'v1.1', content: 'changed', citationCheck: 'passed' }, AGENT_ACTOR),
    ).rejects.toMatchObject({ code: 'PENDING_APPROVAL_EXISTS' });
    // 版本不一致不能结案
    await expect(harness.completeRun(CASE_ID, { status: 'completed' })).rejects.toMatchObject({ code: 'PENDING_APPROVAL_EXISTS' });

    clock.advanceSeconds(30);
    await harness.decideApproval(
      CASE_ID,
      { approvalId: reportApproval.approval.id, decision: 'approved', comment: '同意签核结案' },
      QUALITY_LEAD_PRINCIPAL,
    );

    // 伪造版本号应被拒绝；正确版本可结案
    await expect(harness.completeRun(CASE_ID, { status: 'completed', reportVersion: 'v2.0' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    const completed = await harness.completeRun(CASE_ID, { status: 'completed', reportVersion: 'v1.0' });
    expect(completed).toMatchObject({
      stage: 'reporting',
      status: 'completed',
      paused: false,
      activeRunId: null,
      reportVersion: 'v1.0',
      reportHash: draft.reportHash,
      reportCitationCheck: 'passed',
    });
    expect(completed.hypotheses['H1']?.status).toBe('confirmed');
    expect(Object.values(completed.approvals).map((approval) => approval.status)).toEqual([
      'approved',
      'approved',
      'approved',
      'approved',
    ]);
    expect(Object.values(completed.approvals).every((approval) => approval.signatures.length >= 1)).toBe(true);
    expect(await harness.getCase(CASE_ID)).toEqual(completed);

    const eventTypes = (await trace.readCase(CASE_ID)).map((event) => event.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'case_created',
        'run_started',
        'stage_changed',
        'approval_requested',
        'approval_decided',
        'hypothesis_created',
        'hypothesis_updated',
        'report_drafted',
        'run_completed',
      ]),
    );
    expect(eventTypes.indexOf('approval_requested')).toBeLessThan(eventTypes.indexOf('approval_decided'));
  });

  it('requires quality_lead + process/equipment countersigns for actions when countersign is enabled (multi-sign, one user one signature)', async () => {
    const ctx = await startToRootCauseReview({
      policy: createDemoPolicy({
        approvalPolicy: { ...DEMO_APPROVAL_POLICY, actionCountersignEnabled: true },
      }),
    });
    const { harness, trace } = ctx;
    await confirmRootCauseAndEnterActions(ctx);

    const { approval } = await harness.requestApproval(CASE_ID, {
      kind: 'actions',
      title: '审批跨职能措施草稿',
      summary: '包含质量、工艺、设备三类措施',
      actionPlan: makeActionPlan(['quality', 'process', 'equipment']),
    });
    expect(approval.requiredApproverGroups).toEqual([
      ['quality_lead'],
      ['process_engineer'],
      ['equipment_engineer'],
    ]);
    expect(approval.signatures).toEqual([]);

    // 工艺工程师先签：不完整 → approval_signed，状态仍为 pending，案件仍暂停
    const afterProcess = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '工艺参数调整可行' },
      PROCESS_ENGINEER_PRINCIPAL,
    );
    expect(afterProcess.approvals[approval.id]).toMatchObject({ status: 'pending' });
    expect(afterProcess.approvals[approval.id]?.signatures).toHaveLength(1);
    expect(afterProcess.approvals[approval.id]?.signatures[0]).toMatchObject({
      groupIndex: 1,
      userId: PROCESS_ENGINEER_PRINCIPAL.userId,
    });
    expect(afterProcess.paused).toBe(true);

    // 同一用户不能重复签名（先于角色组检查返回 ALREADY_SIGNED）
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '再签一次' }, PROCESS_ENGINEER_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'ALREADY_SIGNED' });

    // 设备工程师会签：2/3 仍 pending
    const afterEquipment = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '设备点检计划可行' },
      EQUIPMENT_ENGINEER_PRINCIPAL,
    );
    expect(afterEquipment.approvals[approval.id]?.status).toBe('pending');
    expect(afterEquipment.approvals[approval.id]?.signatures).toHaveLength(2);
    expect(afterEquipment.paused).toBe(true);
    // 审批仍 pending：不能推进阶段
    await expect(harness.advanceStage(CASE_ID, 'reporting')).rejects.toMatchObject({ code: 'PENDING_APPROVAL_EXISTS' });

    // 质量负责人最后签：3/3 → approved，可以推进到 S7
    const completed = await harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '同意跨职能措施草稿' },
      QUALITY_LEAD_PRINCIPAL,
    );
    expect(completed.approvals[approval.id]?.status).toBe('approved');
    expect(completed.approvals[approval.id]?.signatures.map((signature) => signature.groupIndex).sort()).toEqual([0, 1, 2]);
    expect(completed.paused).toBe(false);
    expect(completed.stage).toBe('actions');

    const events = await trace.readCase(CASE_ID);
    expect(events.filter((event) => event.type === 'approval_signed')).toHaveLength(2);
    expect(events.filter((event) => event.type === 'approval_decided' && event.actor.role === 'human' && (event.payload as { approvalId?: string }).approvalId === approval.id)).toHaveLength(1);
    await expect(harness.advanceStage(CASE_ID, 'reporting')).resolves.toMatchObject({ stage: 'reporting' });
  });

  it('demo policy (actionCountersignEnabled=false): quality/process/equipment action plan needs one quality_lead signature; process_engineer not eligible', async () => {
    const ctx = await startToRootCauseReview();
    await confirmRootCauseAndEnterActions(ctx);
    const { approval } = await ctx.harness.requestApproval(CASE_ID, {
      kind: 'actions',
      title: '审批跨职能措施草稿（单人审批）',
      summary: '包含质量、工艺、设备三类措施',
      actionPlan: makeActionPlan(['quality', 'process', 'equipment']),
    });
    expect(approval.requiredApproverGroups).toEqual([['quality_lead']]);
    await expect(
      ctx.harness.decideApproval(
        CASE_ID,
        { approvalId: approval.id, decision: 'approved', comment: '工艺会签' },
        PROCESS_ENGINEER_PRINCIPAL,
      ),
    ).rejects.toMatchObject({ code: 'APPROVER_NOT_ELIGIBLE' });
    const done = await ctx.harness.decideApproval(
      CASE_ID,
      { approvalId: approval.id, decision: 'approved', comment: '质量负责人同意' },
      QUALITY_LEAD_PRINCIPAL,
    );
    expect(done.approvals[approval.id]?.status).toBe('approved');
    expect(done.approvals[approval.id]?.signatures).toHaveLength(1);
    expect(done.approvals[approval.id]?.signatures[0]).toMatchObject({ groupIndex: 0, userId: QUALITY_LEAD_PRINCIPAL.userId });
    const events = await ctx.trace.readCase(CASE_ID);
    expect(
      events.filter(
        (event) => event.type === 'approval_signed' && (event.payload as { approvalId?: string }).approvalId === approval.id,
      ),
    ).toHaveLength(0);
  });

  it('marks a case unlocated when root cause cannot be confirmed (no forced root cause, no S6)', async () => {
    const { harness } = await startToScope();
    const scopeApproval = await harness.requestApproval(CASE_ID, { kind: 'scope', title: '审批调查范围', summary: 'x' });
    await harness.decideApproval(CASE_ID, { approvalId: scopeApproval.approval.id, decision: 'approved', comment: '同意' }, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'hypothesis_generation');
    await harness.addHypothesis(CASE_ID, SAMPLE_HYPOTHESIS_INPUT, AGENT_ACTOR);
    await harness.advanceStage(CASE_ID, 'hypothesis_testing');
    await harness.advanceStage(CASE_ID, 'root_cause_review', { allProbesCompleted: true, hasNewEvidence: true });

    const rootApproval = await harness.requestApproval(CASE_ID, {
      kind: 'root_cause',
      title: '裁定根因候选（证据不足）',
      summary: '当前候选不足以满足根因确认规则；批准将标记为未定位',
      hypothesisId: 'H1',
    });
    await expect(
      harness.decideApproval(CASE_ID, { approvalId: rootApproval.approval.id, decision: 'approved', comment: 'QE 自批' }, QE_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'APPROVER_NOT_ELIGIBLE' });
    await harness.decideApproval(
      CASE_ID,
      { approvalId: rootApproval.approval.id, decision: 'approved', comment: '证据不足，同意标记未定位' },
      QUALITY_LEAD_PRINCIPAL,
    );

    // 没有 confirmed 假设 → 不能进入 S6
    await expect(
      harness.advanceStage(CASE_ID, 'actions', { rootCauseEvaluation: ALL_ROOT_CAUSE_RULES_PASS }),
    ).rejects.toMatchObject({ code: 'GUARD_NOT_SATISFIED' });

    const unlocated = await harness.completeRun(CASE_ID, { status: 'unlocated', outcome: 'insufficient_evidence' });
    expect(unlocated).toMatchObject({
      stage: 'root_cause_review',
      status: 'unlocated',
      paused: false,
      activeRunId: null,
    });
    expect(unlocated.hypotheses['H1']?.status).toBe('open');
    expect(await harness.getCase(CASE_ID)).toEqual(unlocated);
  });
});

describe('InvestigationHarness: concurrency', () => {
  it('serializes concurrent conflicting commands on the same case in-process', async () => {
    {
      const { harness, trace } = await startToScope();
      const { approval } = await harness.requestApproval(CASE_ID, {
        kind: 'scope',
        title: '审批调查范围',
        summary: '纳入 9 个批次',
      });
      const results = await Promise.allSettled([
        harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'approved', comment: '同意 A' }, QE_PRINCIPAL),
        harness.decideApproval(CASE_ID, { approvalId: approval.id, decision: 'rejected', comment: '拒绝 B' }, QE_PRINCIPAL),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      const events = await trace.readCase(CASE_ID);
      expect(events.filter((event) => event.type === 'approval_decided')).toHaveLength(1);
      const projection = await harness.getCase(CASE_ID);
      expect(['approved', 'rejected']).toContain(projection.approvals[approval.id]?.status);
    }

    {
      const { harness, trace } = await startToScope();
      const { approval } = await harness.requestApproval(CASE_ID, {
        kind: 'scope',
        title: '审批调查范围',
        summary: '纳入 9 个批次',
      });
      const payload = {
        approvalId: approval.id,
        decision: 'approved' as const,
        comment: '同意',
        idempotencyKey: 'same-key',
      };
      const results = await Promise.allSettled([
        harness.decideApproval(CASE_ID, payload, QE_PRINCIPAL),
        harness.decideApproval(CASE_ID, payload, QE_PRINCIPAL),
      ]);
      expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
      const events = await trace.readCase(CASE_ID);
      expect(events.filter((event) => event.type === 'approval_decided')).toHaveLength(1);
      await expect(harness.getCase(CASE_ID)).resolves.toMatchObject({ status: 'active' });
    }

    {
      const { harness, trace } = await startToScope();
      const results = await Promise.allSettled([
        harness.requestApproval(CASE_ID, { kind: 'scope', title: '范围审批 A', summary: 'A' }),
        harness.requestApproval(CASE_ID, { kind: 'scope', title: '范围审批 B', summary: 'B' }),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')[0]).toMatchObject({
        reason: expect.objectContaining({ code: 'PENDING_APPROVAL_EXISTS' }),
      });
      const events = await trace.readCase(CASE_ID);
      expect(events.filter((event) => event.type === 'approval_requested')).toHaveLength(1);
      await expect(harness.getCase(CASE_ID)).resolves.toMatchObject({ paused: true });
    }
  });

  it('撤回证据：保留快照到 withdrawnEvidence；仍被事实引用时拒绝撤回；撤回后的证据不可再被新事实 / 新假设引用', async () => {
    const { harness, trace } = await startToScope();
    const first = await harness.recordEvidence(CASE_ID, {
      kind: 'batch',
      claim: '按批次查询返回 38 个批次',
      status: 'verified',
      provenance: {
        system: 'MES',
        sourceId: 'mes.lot_trace',
        queryId: 'QRY-MES-001',
        recordIds: ['LOT-1'],
        observedAt: T0,
      },
      limitations: ['仅覆盖返回窗口'],
    });
    const second = await harness.recordEvidence(CASE_ID, {
      kind: 'material',
      claim: '锡膏批次温湿度记录缺 2 条',
      status: 'observed',
      provenance: {
        system: 'WMS',
        sourceId: 'wms.env_log',
        queryId: 'QRY-WMS-002',
        recordIds: ['WMS-ENV-1'],
        observedAt: T0,
      },
      limitations: ['批次映射待核对'],
    });
    expect(first.evidenceId).toBe('EV-001');
    expect(second.evidenceId).toBe('EV-002');
    await harness.addFact(CASE_ID, { claim: '共 38 个批次', evidenceIds: ['EV-001'], status: 'verified' });
    await harness.addHypothesis(
      CASE_ID,
      {
        category: 'material',
        statement: '锡膏受潮导致活性下降',
        supportingEvidenceIds: ['EV-002'],
        missingEvidence: [],
      },
      { role: 'harness', name: 'Harness' },
    );

    // 被事实 / 假设引用的证据不能直接撤回
    await expect(harness.withdrawEvidence(CASE_ID, 'EV-001', '口径冲突')).rejects.toMatchObject({
      code: 'EVIDENCE_REGISTRATION_FAILED',
    });
    await expect(harness.withdrawEvidence(CASE_ID, 'EV-002', '口径冲突')).rejects.toMatchObject({
      code: 'EVIDENCE_REGISTRATION_FAILED',
    });
    await expect(harness.withdrawEvidence(CASE_ID, 'EV-001', '   ')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(harness.withdrawEvidence(CASE_ID, 'EV-999', '不存在')).rejects.toMatchObject({
      code: 'EVIDENCE_REGISTRATION_FAILED',
    });

    // 解除引用后撤回第三条证据：快照保留在 withdrawnEvidence，不再出现在有效证据中
    const third = await harness.recordEvidence(CASE_ID, {
      kind: 'document',
      claim: '来源口径存在冲突的参考记录',
      status: 'observed',
      provenance: {
        system: '知识库',
        sourceId: 'knowledge.unverified',
        queryId: 'QRY-KB-003',
        recordIds: ['KB-OLD-1'],
        observedAt: T0,
      },
      limitations: ['未审核'],
    });
    const withdrawn = await harness.withdrawEvidence(CASE_ID, third.evidenceId, '来源口径冲突');
    expect(withdrawn.evidence[third.evidenceId]).toBeUndefined();
    expect(withdrawn.withdrawnEvidence[third.evidenceId]).toMatchObject({
      id: third.evidenceId,
      status: 'withdrawn',
    });
    expect(withdrawn.withdrawnEvidence[third.evidenceId]?.limitations.some((item) => item.includes('已撤回：来源口径冲突'))).toBe(true);

    // 新事实 / 新假设 / 新审批不能引用已撤回证据
    await expect(
      harness.addFact(CASE_ID, { claim: '引用已撤回证据', evidenceIds: [third.evidenceId], status: 'observed' }),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REGISTRATION_FAILED' });
    await expect(
      harness.addHypothesis(
        CASE_ID,
        {
          category: 'other',
          statement: '引用已撤回证据的假设',
          supportingEvidenceIds: [third.evidenceId],
        },
        { role: 'harness', name: 'Harness' },
      ),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REGISTRATION_FAILED' });
    await expect(
      harness.requestApproval(CASE_ID, {
        kind: 'scope',
        title: '审批调查范围',
        summary: '引用已撤回证据的审批',
        evidenceIds: [third.evidenceId],
      }),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REGISTRATION_FAILED' });

    // 已撤回证据不可再次撤回；Trace 中存在 evidence_withdrawn 事件
    await expect(harness.withdrawEvidence(CASE_ID, third.evidenceId, '重复撤回')).rejects.toMatchObject({
      code: 'EVIDENCE_REGISTRATION_FAILED',
    });
    const events = await trace.readCase(CASE_ID);
    expect(events.filter((event) => event.type === 'evidence_withdrawn')).toHaveLength(1);
    await expect(harness.getCase(CASE_ID)).resolves.toMatchObject({ status: 'active' });
  });

  it('工具证据去重键：相同工具 + 参数 + queryId + 内容哈希复用既有 Evidence 并写 evidence_reused；参数不同或已撤回则登记新证据', async () => {
    const { harness, trace } = makeCoreHarness({ withToolProxy: true });
    await harness.start(START_INPUT, QE_PRINCIPAL);
    await harness.advanceStage(CASE_ID, 'fact_finding', { intakeIdentified: true });
    const options = { principal: QE_PRINCIPAL, sourceHealth: sampleSourceHealth() };
    const params = { line: 'SMT 03 线', range: '72h' };

    const first = await harness.executeTool(CASE_ID, { toolId: 'mes.query_lots', params }, options);
    expect(first.evidenceIds).toEqual(['EV-001']);
    expect(first.reusedEvidenceIds).toEqual([]);
    const record = first.projection.evidence['EV-001'];
    expect(record?.dedupeKey).toMatch(/^[a-f0-9]{64}$/);

    const second = await harness.executeTool(CASE_ID, { toolId: 'mes.query_lots', params: { ...params } }, options);
    expect(second.evidenceIds).toEqual(['EV-001']);
    expect(second.reusedEvidenceIds).toEqual(['EV-001']);
    expect(Object.keys(second.projection.evidence)).toEqual(['EV-001']);
    const eventsAfterReuse = await trace.readCase(CASE_ID);
    expect(eventsAfterReuse.filter((event) => event.type === 'evidence_registered')).toHaveLength(1);
    expect(eventsAfterReuse.filter((event) => event.type === 'evidence_reused')).toHaveLength(1);
    expect(eventsAfterReuse.find((event) => event.type === 'evidence_reused')?.payload).toMatchObject({
      evidenceId: 'EV-001',
      toolId: 'mes.query_lots',
      queryId: 'QRY-MES-001',
    });

    const third = await harness.executeTool(
      CASE_ID,
      { toolId: 'mes.query_lots', params: { ...params, range: '24h' } },
      options,
    );
    expect(third.evidenceIds).toEqual(['EV-002']);
    expect(third.reusedEvidenceIds).toEqual([]);
    expect(third.projection.evidence['EV-002']?.dedupeKey).not.toBe(record?.dedupeKey);

    // 撤回后的证据不再用于去重复用
    await harness.withdrawEvidence(CASE_ID, 'EV-001', '来源口径冲突');
    const fourth = await harness.executeTool(CASE_ID, { toolId: 'mes.query_lots', params }, options);
    expect(fourth.reusedEvidenceIds).toEqual([]);
    expect(fourth.evidenceIds).toEqual(['EV-003']);
    expect(fourth.projection.withdrawnEvidence['EV-001']).toBeTruthy();
  });
});
