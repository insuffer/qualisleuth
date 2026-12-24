import { describe, expect, it } from 'vitest';
import {
  SCHEMA_VERSION,
  approvalSchema,
  actorFromPrincipal,
  evidenceSchema,
  hypothesisSchema,
  type Approval,
  type ApprovalSignature,
  type Evidence,
  type Hypothesis,
  type TraceEvent,
} from '../shared/quality-contract';
import {
  GENESIS_HASH,
  JsonlFileTraceStorage,
  MemoryTraceStorage,
  TraceIntegrityError,
  TraceStore,
  type TraceAppendInput,
} from '../src/quality/trace/trace-store';
import { foldCase, validateProjectionReferences } from '../src/quality/trace/fold';
import { recoverCaseFromTrace } from '../src/quality/trace/recovery';
import { buildEvidenceRecord, buildWithdrawnEvidence } from '../src/quality/investigation/evidence-service';
import { hypothesisBindingHash, sha256Hex } from '../src/quality/canonical';
import {
  MutableClock,
  T0,
  QE_PRINCIPAL,
  QUALITY_LEAD_PRINCIPAL,
  PROCESS_ENGINEER_PRINCIPAL,
  createCaseProjection,
  sampleEvidenceDraft,
  sampleScope,
  makeActionPlan,
} from './helpers';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CASE_ID = 'QE-2025-0318';
const RUN_ID = 'RUN-0318-03';

describe('recovery checks', () => {
  it('recovers a valid pending case before expiry and fails closed once the pending approval is expired', async () => {
    const clock = new MutableClock(T0);
    const store = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
    const append = await baseCaseEvents(store);
    const scope = sampleScope({ confirmed: false });
    const approval = scopeApprovalOf(scope, { expiresAt: '2026-12-22T03:01:00.000Z', initialDurationSec: 60 });
    await append({ type: 'approval_requested', summary: '提交范围审批', payload: { approval } });

    const events = await store.readAll();
    clock.advance(30_000);
    const ok = recoverCaseFromTrace(events, CASE_ID, { now: clock.now() });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.projection.approvals[approval.id]?.status).toBe('pending');

    clock.advance(31_000);
    const expired = recoverCaseFromTrace(events, CASE_ID, { now: clock.now() });
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.issues[0]).toMatchObject({ code: 'PENDING_APPROVAL_EXPIRED', approvalId: approval.id });
    }
    const allowed = recoverCaseFromTrace(events, CASE_ID, { now: clock.now(), allowExpiredPendingApproval: true });
    expect(allowed.ok).toBe(true);
  });

  it('fails closed on no events / non-monotonic seq and ignores other cases', async () => {
    const empty = recoverCaseFromTrace([], CASE_ID);
    expect(empty).toMatchObject({ ok: false });
    if (!empty.ok) expect(empty.issues[0]?.code).toBe('NO_EVENTS');

    const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
    await baseCaseEvents(store);
    await store.append({ caseId: 'QE-2025-9999', runId: 'RUN-X', type: 'agent_message', actor: HARNESS, summary: 'other case' });
    const caseEvents = await store.readCase(CASE_ID);
    const result = recoverCaseFromTrace([caseEvents[1]!, caseEvents[0]!], CASE_ID);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.some((issue) => issue.code === 'SEQ_NOT_MONOTONIC' || issue.code === 'INVALID_EVENT_ORDER')).toBe(true);

    expect(createCaseProjection().id).toBe(CASE_ID);
  });
});

/** 同步读取已追加事件（仅用于事件已 append 完的同步 fold 断言；生产代码请使用异步 readCase）。 */
function syncEvents(store: TraceStore): TraceEvent[] {
  return [...(store as unknown as { events: TraceEvent[] }).events];
}
const HARNESS = { role: 'harness' as const, name: 'Harness' };
const QE_ACTOR = actorFromPrincipal(QE_PRINCIPAL);
const LEAD_ACTOR = actorFromPrincipal(QUALITY_LEAD_PRINCIPAL);
const PROCESS_ACTOR = actorFromPrincipal(PROCESS_ENGINEER_PRINCIPAL);

function evidenceOf(id: string, caseId = CASE_ID, overrides: Partial<Evidence> = {}): Evidence {
  const record = buildEvidenceRecord(
    caseId,
    id,
    sampleEvidenceDraft({
      claim: `证据 ${id} 的结论`,
      status: (overrides.status as 'verified' | 'observed' | 'stale' | undefined) ?? 'verified',
    }),
  );
  return evidenceSchema.parse({ ...record, ...overrides });
}

function hypothesisOf(id: string, overrides: Partial<Hypothesis> = {}): Hypothesis {
  return hypothesisSchema.parse({
    id,
    caseId: CASE_ID,
    category: 'machine',
    statement: 'RF-03 第 5 温区加热不足',
    supportingEvidenceIds: [],
    refutingEvidenceIds: [],
    missingEvidence: ['热电偶校准记录'],
    status: 'open',
    ...overrides,
  });
}

function signatureOf(
  groupIndex: number,
  principal: { userId: string; displayName: string; roles: readonly string[] },
  comment: string,
  signedAt: string = T0,
): ApprovalSignature {
  return {
    groupIndex,
    userId: principal.userId,
    name: principal.displayName,
    roles: [...principal.roles] as ApprovalSignature['roles'],
    comment,
    signedAt,
  };
}

function scopeApprovalOf(projectionScope: ReturnType<typeof sampleScope>, overrides: Partial<Approval> = {}): Approval {
  return approvalSchema.parse({
    id: 'APR-0318-SCP-01',
    caseId: CASE_ID,
    kind: 'scope',
    title: '审批调查范围',
    summary: '纳入 SMT-03 线 11/14–11/17 共 9 个批次、1,240 片',
    evidenceIds: [],
    requestedAt: T0,
    expiresAt: new Date(Date.parse(T0) + 7_200_000).toISOString(),
    initialDurationSec: 7_200,
    calendarId: 'CN-SUZHOU-PILOT-8H',
    requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
    target: { type: 'scope', version: 'scope-draft', contentHash: sha256Hex(projectionScope) },
    requiredApproverGroups: [['qe', 'quality_supervisor']],
    requireSeparateApprover: false,
    signatures: [],
    status: 'pending',
    ...overrides,
  });
}

type EventInput = Omit<TraceAppendInput, 'caseId' | 'runId' | 'actor'> & {
  caseId?: string;
  runId?: string;
  actor?: TraceEvent['actor'];
};

function makeAppend(store: TraceStore) {
  return (input: EventInput) =>
    store.append({
      caseId: CASE_ID,
      runId: RUN_ID,
      actor: HARNESS,
      ...input,
    });
}

async function baseCaseEvents(store: TraceStore) {
  const append = makeAppend(store);
  await append({
    type: 'case_created',
    stage: 'intake',
    actor: QE_ACTOR,
    summary: '创建调查案件',
    payload: {
      issueId: 'NCR-2025-0318',
      title: 'ECU-A21 主板 BGA 虚焊率异常升高',
      priority: 'P1',
      owner: '陈思远',
      ownerUserId: QE_PRINCIPAL.userId,
      factory: '苏州二厂',
      line: 'SMT 03 线',
      product: 'ECU-A21',
      defect: '虚焊',
      initialScope: sampleScope({ confirmed: false }),
    },
  });
  await append({ type: 'run_started', stage: 'intake', summary: 'Run 启动', payload: {} });
  return append;
}

async function advanceStages(append: ReturnType<typeof makeAppend>, edges: Array<[string, string]>) {
  for (const [from, to] of edges) {
    await append({ type: 'stage_changed', summary: `${from} → ${to}`, payload: { from, to } });
  }
}

const FULL_STAGE_PATH: Array<[string, string]> = [
  ['intake', 'fact_finding'],
  ['fact_finding', 'scope'],
  ['scope', 'hypothesis_generation'],
  ['hypothesis_generation', 'hypothesis_testing'],
  ['hypothesis_testing', 'root_cause_review'],
  ['root_cause_review', 'actions'],
  ['actions', 'reporting'],
];

describe('TraceStore append-only + hash chain', () => {
  it('assigns monotonic seq, event ids, occurredAt and a valid hash chain', async () => {
    const clock = new MutableClock(T0);
    const storage = new MemoryTraceStorage();
    const store = new TraceStore({ storage, now: clock.now });
    const append = makeAppend(store);

    const first = await append({ type: 'agent_message', summary: '第一条', payload: { text: 'a' } });
    clock.advance(1000);
    const second = await append({ type: 'agent_message', summary: '第二条', payload: { text: 'b' } });

    expect(first.seq).toBe(1);
    expect(first.id).toBe('TR-1');
    expect(first.prevHash).toBe(GENESIS_HASH);
    expect(first.schemaVersion).toBe(SCHEMA_VERSION);
    expect(first.occurredAt).toBe(T0);
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(first.contentHash);
    expect(second.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(storage.lines).toHaveLength(2);
    expect(await store.getLastSeq()).toBe(2);
    expect(await store.getLastHash()).toBe(second.contentHash);

    const reloaded = new TraceStore({ storage, now: clock.now });
    const events = await reloaded.readAll();
    expect(events).toHaveLength(2);
    expect(events[1]?.contentHash).toBe(second.contentHash);
  });

  it('serializes concurrent appends without duplicate seq', async () => {
    const storage = new MemoryTraceStorage();
    const store = new TraceStore({ storage, now: () => new Date(T0) });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: `消息 ${index + 1}`, payload: { index } }),
      ),
    );
    expect(results.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(storage.lines).toHaveLength(12);
  });

  it('rejects a caller-supplied seq that conflicts with the chain', async () => {
    const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
    await store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: '1' });
    await expect(
      store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: '3', seq: 3 }),
    ).rejects.toMatchObject({ code: 'SEQ_CONFLICT' });
    expect(await store.getLastSeq()).toBe(1);
  });

  it('persists JSONL to disk and reloads it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qualisleuth-trace-'));
    try {
      const file = join(dir, 'trace.jsonl');
      const storage = new JsonlFileTraceStorage(file);
      const store = new TraceStore({ storage, now: () => new Date(T0) });
      await store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: 'one' });
      await store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: 'two' });
      const raw = await readFile(file, 'utf8');
      expect(raw.trim().split('\n')).toHaveLength(2);

      const reloaded = new TraceStore({ storage: new JsonlFileTraceStorage(file), now: () => new Date(T0) });
      const events = await reloaded.readAll();
      expect(events.map((event) => event.summary)).toEqual(['one', 'two']);
      await reloaded.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: '继续追加' });
      expect(await reloaded.getLastSeq()).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on tampered content, removed lines, bad JSON and unsupported schemaVersion', async () => {
    const storage = new MemoryTraceStorage();
    const store = new TraceStore({ storage, now: () => new Date(T0) });
    await store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: 'one' });
    await store.append({ caseId: CASE_ID, runId: RUN_ID, type: 'agent_message', actor: HARNESS, summary: 'two' });

    const tampered = [...storage.lines];
    const parsed = JSON.parse(tampered[0]!) as TraceEvent;
    tampered[0] = JSON.stringify({ ...parsed, summary: '被篡改' });
    const badHashStore = new TraceStore({ storage: { appendLine: () => undefined, readLines: () => tampered } });
    await expect(badHashStore.readAll()).rejects.toMatchObject({ code: 'HASH_CHAIN_BROKEN' });

    const missingMiddle = [storage.lines[0]!, JSON.stringify({ ...(JSON.parse(storage.lines[1]!) as TraceEvent), seq: 3 })];
    const gapStore = new TraceStore({ storage: { appendLine: () => undefined, readLines: () => missingMiddle } });
    await expect(gapStore.readAll()).rejects.toMatchObject({ code: 'SEQ_GAP' });

    const badVersion = JSON.stringify({ ...(JSON.parse(storage.lines[0]!) as TraceEvent), schemaVersion: 99 });
    const versionStore = new TraceStore({ storage: { appendLine: () => undefined, readLines: () => [badVersion] } });
    await expect(versionStore.readAll()).rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA_VERSION' });

    const malformedStore = new TraceStore({ storage: { appendLine: () => undefined, readLines: () => ['{not json'] } });
    await expect(malformedStore.readAll()).rejects.toBeInstanceOf(TraceIntegrityError);
  });
});

describe('foldCase: projection rebuilt from Trace', () => {
  it('rebuilds scope approval, evidence, hypotheses, facts, report metadata', async () => {
    const clock = new MutableClock(T0);
    const store = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
    const append = await baseCaseEvents(store);
    await advanceStages(append, [
      ['intake', 'fact_finding'],
      ['fact_finding', 'scope'],
    ]);

    clock.advance(60_000);
    const scope = sampleScope({ confirmed: false, units: 1300 });
    await append({ type: 'scope_updated', summary: '更新范围草稿', payload: { scope } });
    clock.advance(1000);
    const approval = scopeApprovalOf(scope);
    await append({ type: 'approval_requested', summary: '提交范围审批', payload: { approval } });
    await append({ type: 'run_paused', summary: '等待审批', payload: { approvalId: approval.id } });
    clock.advance(120_000);
    const decidedAt = clock.iso();
    const signature = signatureOf(0, QE_PRINCIPAL, '范围依据充分，同意。', decidedAt);
    await append({
      type: 'approval_decided',
      actor: QE_ACTOR,
      summary: '批准范围审批',
      payload: { approvalId: approval.id, decision: 'approved', comment: '范围依据充分，同意。', decidedAt, signature },
    });
    await append({
      type: 'stage_changed',
      summary: 'S2 → S3',
      payload: { from: 'scope', to: 'hypothesis_generation', guard: 'scopeConfirmed' },
    });

    const ev1 = evidenceOf('EV-001');
    const ev2 = evidenceOf('EV-002', CASE_ID, { status: 'observed' });
    await append({ type: 'evidence_registered', summary: '登记 EV-001', evidenceIds: ['EV-001'], payload: { evidence: ev1 } });
    await append({ type: 'evidence_registered', summary: '登记 EV-002', evidenceIds: ['EV-002'], payload: { evidence: ev2 } });

    const h1 = hypothesisOf('H1', { supportingEvidenceIds: ['EV-001'], refutingEvidenceIds: ['EV-002'], status: 'open' });
    await append({ type: 'hypothesis_created', summary: '创建 H1', hypothesisIds: ['H1'], payload: { hypothesis: h1 } });
    const h1Supported = { ...h1, status: 'supported' as const, confidence: 0.72 };
    await append({ type: 'hypothesis_updated', summary: '更新 H1', hypothesisIds: ['H1'], payload: { hypothesis: h1Supported } });
    await append({
      type: 'fact_updated',
      summary: '新增 F-01',
      evidenceIds: ['EV-001'],
      payload: { fact: { id: 'F-01', claim: 'RF-03 第 5 温区峰值偏低', evidenceIds: ['EV-001'], status: 'verified' } },
    });
    clock.advance(5000);
    const reportHash = sha256Hex('8D draft content v0.9');
    await append({ type: 'report_drafted', summary: '装配 8D 草稿', payload: { version: 'v0.9', contentHash: reportHash, citationCheck: 'passed' } });

    const events = await store.readCase(CASE_ID);
    const projection = foldCase(events, CASE_ID);

    expect(projection.stage).toBe('hypothesis_generation');
    expect(projection.status).toBe('active');
    expect(projection.paused).toBe(false);
    expect(projection.ownerUserId).toBe(QE_PRINCIPAL.userId);
    expect(projection.scope).toMatchObject({ confirmed: true, units: 1300 });
    expect(projection.approvals[approval.id]).toMatchObject({
      status: 'approved',
      comment: '范围依据充分，同意。',
      decidedBy: '陈思远',
      decidedAt,
    });
    expect(projection.approvals[approval.id]?.signatures).toEqual([signature]);
    expect(Object.keys(projection.evidence)).toEqual(['EV-001', 'EV-002']);
    expect(projection.hypotheses['H1']).toMatchObject({ status: 'supported', confidence: 0.72 });
    expect(projection.facts['F-01']?.evidenceIds).toEqual(['EV-001']);
    expect(projection.reportVersion).toBe('v0.9');
    expect(projection.reportHash).toBe(reportHash);
    expect(projection.reportCitationCheck).toBe('passed');
    expect(projection.activeRunId).toBe(RUN_ID);
    expect(projection.createdAt).toBe(T0);
    expect(validateProjectionReferences(projection)).toEqual([]);
  });

  it('keeps historical approvals valid when referenced evidence is withdrawn, but blocks new references to withdrawn evidence', async () => {
    const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
    const append = await baseCaseEvents(store);
    await advanceStages(append, [
      ['intake', 'fact_finding'],
      ['fact_finding', 'scope'],
    ]);
    const scope = sampleScope({ confirmed: false });
    const ev1 = evidenceOf('EV-001');
    await append({ type: 'evidence_registered', summary: '登记 EV-001', payload: { evidence: ev1 } });
    const approval = scopeApprovalOf(scope, { evidenceIds: ['EV-001'] });
    await append({ type: 'approval_requested', summary: '提交范围审批', payload: { approval } });
    await append({ type: 'evidence_withdrawn', summary: '撤回 EV-001', evidenceIds: ['EV-001'], payload: { evidenceId: 'EV-001', reason: '来源口径冲突' } });

    const afterWithdraw = foldCase(await store.readCase(CASE_ID), CASE_ID);
    expect(afterWithdraw.evidence['EV-001']).toBeUndefined();
    expect(afterWithdraw.withdrawnEvidence['EV-001']?.status).toBe('withdrawn');
    expect(afterWithdraw.approvals[approval.id]?.evidenceIds).toEqual(['EV-001']); // 历史审批快照保留

    // 新假设不能引用已撤回证据
    await append({
      type: 'hypothesis_created',
      summary: '引用撤回证据',
      payload: { hypothesis: hypothesisOf('H1', { supportingEvidenceIds: ['EV-001'] }) },
    });
    const events = await store.readCase(CASE_ID);
    expect(() => foldCase(events, CASE_ID)).toThrowError(expect.objectContaining({ code: 'WITHDRAWN_EVIDENCE_REF' }));

    // 撤回证据仍可保留在 withdrawnEvidence 副本中
    expect(buildWithdrawnEvidence(ev1, 'x').status).toBe('withdrawn');
  });

  it('enforces scope confirmation only via signed approval and blocks scope edits while pending', async () => {
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'scope_updated', summary: 'scope', payload: { scope: sampleScope({ confirmed: true }) } });
      const events = await store.readCase(CASE_ID);
      expect(() => foldCase(events, CASE_ID)).toThrowError(expect.objectContaining({ code: 'SCOPE_CONFIRMATION_REQUIRES_APPROVAL' }));
    }
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await advanceStages(append, [
        ['intake', 'fact_finding'],
        ['fact_finding', 'scope'],
      ]);
      const scope = sampleScope({ confirmed: false });
      await append({ type: 'scope_updated', summary: 'scope', payload: { scope } });
      await append({ type: 'approval_requested', summary: '提交范围审批', payload: { approval: scopeApprovalOf(scope) } });
      await append({ type: 'scope_updated', summary: '待审批期间改范围', payload: { scope: { ...scope, units: 999 } } });
      const events = await store.readCase(CASE_ID);
      expect(() => foldCase(events, CASE_ID)).toThrowError(expect.objectContaining({ code: 'PENDING_APPROVAL_ALREADY_EXISTS' }));
    }
  });

  it('enforces approval target binding, signatures, four-eyes and expiry', async () => {
    const scope = sampleScope({ confirmed: false });
    const scopeApr = scopeApprovalOf(scope);
    const scopeSignedPayload = (signature = signatureOf(0, QE_PRINCIPAL, '同意', T0)) => ({
      approvalId: scopeApr.id,
      decision: 'approved' as const,
      comment: '同意',
      decidedAt: T0,
      signature,
    });

    // 1) approval_requested 的 scope target.contentHash 不匹配 → APPROVAL_TARGET_INVALID
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      const bad = scopeApprovalOf(scope, { target: { type: 'scope', version: 'scope-draft', contentHash: sha256Hex({ ...scope, units: 1 }) } });
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: bad } });
      const events = await store.readCase(CASE_ID);
      expect(() => foldCase(events, CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_TARGET_INVALID' }));
    }

    // 2) scope 批准缺签名 → APPROVAL_SIGNATURE_INVALID；正常签名通过
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: scopeApr } });
      await append({
        type: 'approval_decided',
        actor: QE_ACTOR,
        summary: '缺签名',
        payload: { approvalId: scopeApr.id, decision: 'approved', comment: '同意', decidedAt: T0 },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_SIGNATURE_INVALID' }));
    }

    // 3) expired 只能由 system 写入；human 写 expired → APPROVAL_ACTOR_ROLE_INVALID
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: scopeApr } });
      await append({
        type: 'approval_decided',
        actor: QE_ACTOR,
        summary: '人工 expired',
        payload: { approvalId: scopeApr.id, decision: 'expired', comment: '手动过期' },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_ACTOR_ROLE_INVALID' }));
    }

    // 4) 审批过期后签名批准 → APPROVAL_EXPIRED_AT_DECISION
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      const shortLived = scopeApprovalOf(scope, { expiresAt: '2026-12-22T03:01:00.000Z', initialDurationSec: 60 });
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: shortLived } });
      const late = '2026-12-22T03:01:01.000Z';
      await append({
        type: 'approval_decided',
        actor: QE_ACTOR,
        summary: '迟到批准',
        payload: {
          approvalId: shortLived.id,
          decision: 'approved',
          comment: '迟到的批准',
          decidedAt: late,
          signature: signatureOf(0, QE_PRINCIPAL, '迟到的批准', late),
        },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_EXPIRED_AT_DECISION' }));
    }

    // 5) actions 四眼原则 + 多签
    const actionPlan = makeActionPlan(['quality', 'process']);
    const actionsApr = approvalSchema.parse({
      id: 'APR-0318-ACT-01',
      caseId: CASE_ID,
      kind: 'actions',
      title: '审批跨职能措施',
      summary: '质量 + 工艺会签',
      evidenceIds: [],
      requestedAt: T0,
      expiresAt: '2026-12-22T05:00:00.000Z',
      initialDurationSec: 7200,
      calendarId: 'CN-SUZHOU-PILOT-8H',
      requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
      target: { type: 'action_plan', version: actionPlan.version, contentHash: sha256Hex(actionPlan), actionIds: actionPlan.actions.map((a) => a.id) },
      requiredApproverGroups: [['quality_lead'], ['process_engineer']],
      requireSeparateApprover: true,
      signatures: [],
      status: 'pending',
    });

    // 5a) 申请人（即使持有 quality_lead 角色）自批 → SEPARATION_OF_DUTIES_VIOLATION
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: actionsApr } });
      const selfLead = { ...QE_PRINCIPAL, roles: ['qe', 'quality_lead'] as const };
      await append({
        type: 'approval_decided',
        actor: actorFromPrincipal({ ...selfLead, roles: [...selfLead.roles] }),
        summary: '自批',
        payload: {
          approvalId: actionsApr.id,
          decision: 'approved',
          comment: '自批',
          decidedAt: T0,
          signature: signatureOf(0, QE_PRINCIPAL, '自批', T0),
        },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'SEPARATION_OF_DUTIES_VIOLATION' }));
    }

    // 5b) 仅一组签名就写 approved → APPROVAL_NOT_FULLY_SIGNED；先 approval_signed 再 approval_decided 通过
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: actionsApr } });
      await expect(
        append({
          type: 'approval_decided',
          actor: LEAD_ACTOR,
          summary: '仅质量负责人签名',
          payload: {
            approvalId: actionsApr.id,
            decision: 'approved',
            comment: '质量负责人批准',
            decidedAt: T0,
            signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '质量负责人批准', T0),
          },
        }).then(() => foldCase(syncEvents(store), CASE_ID)),
      ).rejects.toMatchObject({ code: 'APPROVAL_NOT_FULLY_SIGNED' });

      // 正常路径（新 store）：工艺工程师先 approval_signed（group 1），质量负责人最后批准（group 0）
      const store2 = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append2 = await baseCaseEvents(store2);
      await append2({ type: 'approval_requested', summary: '提交审批', payload: { approval: actionsApr } });
      await append2({
        type: 'approval_signed',
        actor: PROCESS_ACTOR,
        summary: '工艺会签',
        payload: { approvalId: actionsApr.id, signature: signatureOf(1, PROCESS_ENGINEER_PRINCIPAL, '工艺可行', T0) },
      });
      const mid = foldCase(syncEvents(store2), CASE_ID);
      expect(mid.approvals[actionsApr.id]).toMatchObject({ status: 'pending' });
      expect(mid.approvals[actionsApr.id]?.signatures).toHaveLength(1);
      await append2({
        type: 'approval_decided',
        actor: LEAD_ACTOR,
        summary: '质量负责人批准',
        payload: {
          approvalId: actionsApr.id,
          decision: 'approved',
          comment: '同意措施草稿',
          decidedAt: T0,
          signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '同意措施草稿', T0),
        },
      });
      const finalProjection = foldCase(syncEvents(store2), CASE_ID);
      expect(finalProjection.approvals[actionsApr.id]?.status).toBe('approved');
      expect(finalProjection.approvals[actionsApr.id]?.signatures.map((s) => s.groupIndex).sort()).toEqual([0, 1]);
    }

    // 5c) 同一用户不得重复签名（即使同时持有两个角色）
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: actionsApr } });
      const dual = { ...QUALITY_LEAD_PRINCIPAL, roles: ['quality_lead', 'process_engineer'] as const };
      const dualActor = actorFromPrincipal({ ...dual, roles: [...dual.roles] });
      await append({
        type: 'approval_signed',
        actor: dualActor,
        summary: '第一签',
        payload: { approvalId: actionsApr.id, signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '第一签', T0) },
      });
      await append({
        type: 'approval_signed',
        actor: dualActor,
        summary: '同人第二签',
        payload: { approvalId: actionsApr.id, signature: signatureOf(1, dual, '同人第二签', T0) },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_SIGNATURE_INVALID' }));
    }

    // 6) 正常 scope 审批通过（QE 同人允许）
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: scopeApr } });
      await append({ type: 'approval_decided', actor: QE_ACTOR, summary: '批准', payload: scopeSignedPayload() });
      const projection = foldCase(syncEvents(store), CASE_ID);
      expect(projection.scope.confirmed).toBe(true);
      expect(projection.approvals[scopeApr.id]?.status).toBe('approved');
    }
  });

  it('enforces confirmed-hypothesis authorization, evidence strength and root-cause binding', async () => {
    const makeCaseWithHypothesis = async (status: 'supported' | 'open' = 'supported') => {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await advanceStages(append, FULL_STAGE_PATH.slice(0, 5)); // to root_cause_review
      const ev1 = evidenceOf('EV-001', CASE_ID, { status: 'verified' });
      await append({ type: 'evidence_registered', summary: '登记 EV-001', payload: { evidence: ev1 } });
      const h1 = hypothesisOf('H1', {
        status,
        supportingEvidenceIds: ['EV-001'],
        verificationProbe: { toolIds: ['spc.get_profile'], description: '复测 9 点曲线', humanRequired: true, status: 'done', resultNote: '237.6°C' },
      });
      await append({ type: 'hypothesis_created', summary: '创建 H1', payload: { hypothesis: h1 } });
      const { projection } = { projection: foldCase(syncEvents(store), CASE_ID) };
      return { store, append, h1, projection };
    };

    // 无 root_cause 审批：非人工 actor → APPROVAL_ACTOR_ROLE_INVALID；人工 actor → CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL
    {
      const { store, append, h1 } = await makeCaseWithHypothesis('supported');
      await append({
        type: 'hypothesis_updated',
        actor: { role: 'human', name: '无 ID' },
        summary: '无 ID 确认',
        payload: { hypothesis: { ...h1, status: 'confirmed' } },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'APPROVAL_ACTOR_ROLE_INVALID' }));
    }
    {
      const { store, append, h1 } = await makeCaseWithHypothesis('supported');
      await append({
        type: 'hypothesis_updated',
        actor: QE_ACTOR,
        summary: '无审批确认',
        payload: { hypothesis: { ...h1, status: 'confirmed' } },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL' }));
    }

    // 缺少 verified 支持证据（用 observed 证据）→ 不能创建/确认：在参考字段校验处拦截
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await advanceStages(append, FULL_STAGE_PATH.slice(0, 5));
      const observed = evidenceOf('EV-001', CASE_ID, { status: 'observed' });
      await append({ type: 'evidence_registered', summary: '登记 observed', payload: { evidence: observed } });
      const h1 = hypothesisOf('H1', {
        status: 'supported',
        supportingEvidenceIds: ['EV-001'],
        verificationProbe: { toolIds: [], description: '复测', humanRequired: true, status: 'done' },
      });
      await append({ type: 'hypothesis_created', summary: '创建 H1', payload: { hypothesis: h1 } });
      // 无审批直接确认
      await append({ type: 'hypothesis_updated', actor: QE_ACTOR, summary: '尝试确认', payload: { hypothesis: { ...h1, status: 'confirmed' } } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL' }));
    }

    // 有 root_cause 审批但批准后假设内容被修改 → binding hash 不一致 → 无法确认
    {
      const { store, append, h1 } = await makeCaseWithHypothesis('supported');
      const apr = approvalSchema.parse({
        id: 'APR-0318-RC-01',
        caseId: CASE_ID,
        kind: 'root_cause',
        title: '确认候选根因 H1',
        summary: 'RF-03 第 5 温区加热不足',
        evidenceIds: ['EV-001'],
        requestedAt: T0,
        expiresAt: '2026-12-22T05:00:00.000Z',
        initialDurationSec: 7200,
        calendarId: 'CN-SUZHOU-PILOT-8H',
        requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
        target: { type: 'hypothesis', hypothesisId: 'H1', version: 'H1:supported', contentHash: hypothesisBindingHash(h1) },
        requiredApproverGroups: [['quality_lead']],
        requireSeparateApprover: true,
        signatures: [],
        status: 'pending',
      });
      await append({ type: 'approval_requested', summary: '提交根因审批', payload: { approval: apr } });
      await append({
        type: 'approval_decided',
        actor: LEAD_ACTOR,
        summary: '批准根因',
        payload: {
          approvalId: apr.id,
          decision: 'approved',
          comment: '批准',
          decidedAt: T0,
          signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '批准', T0),
        },
      });
      // 批准后修改假设陈述（binding 字段）— 允许更新，但 binding hash 已变化
      const changed = { ...h1, statement: '被修改后的陈述', status: 'confirmed' as const };
      await append({ type: 'hypothesis_updated', actor: LEAD_ACTOR, summary: '确认修改后的假设', payload: { hypothesis: changed } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'CONFIRMED_HYPOTHESIS_REQUIRES_APPROVAL' }));
    }

    // 正常：先审批，再人工确认；确认后不可再修改
    {
      const { store, append, h1 } = await makeCaseWithHypothesis('supported');
      const apr = approvalSchema.parse({
        id: 'APR-0318-RC-01',
        caseId: CASE_ID,
        kind: 'root_cause',
        title: '确认候选根因 H1',
        summary: 'RF-03 第 5 温区加热不足',
        evidenceIds: ['EV-001'],
        requestedAt: T0,
        expiresAt: '2026-12-22T05:00:00.000Z',
        initialDurationSec: 7200,
        calendarId: 'CN-SUZHOU-PILOT-8H',
        requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
        target: { type: 'hypothesis', hypothesisId: 'H1', version: 'H1:supported', contentHash: hypothesisBindingHash(h1) },
        requiredApproverGroups: [['quality_lead']],
        requireSeparateApprover: true,
        signatures: [],
        status: 'pending',
      });
      await append({ type: 'approval_requested', summary: '提交根因审批', payload: { approval: apr } });
      await append({
        type: 'approval_decided',
        actor: LEAD_ACTOR,
        summary: '批准根因',
        payload: { approvalId: apr.id, decision: 'approved', comment: '批准', decidedAt: T0, signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '批准', T0) },
      });
      await append({ type: 'hypothesis_updated', actor: LEAD_ACTOR, summary: '确认 H1', payload: { hypothesis: { ...h1, status: 'confirmed' } } });
      const confirmed = foldCase(syncEvents(store), CASE_ID);
      expect(confirmed.hypotheses['H1']?.status).toBe('confirmed');

      await append({ type: 'hypothesis_updated', actor: LEAD_ACTOR, summary: '确认后修改', payload: { hypothesis: { ...h1, status: 'confirmed', note: '事后修改' } } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'HYPOTHESIS_ALREADY_CONFIRMED' }));
    }
  });

  it('enforces fact / evidence / stage invariants', async () => {
    // dangling evidence reference in hypothesis
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({
        type: 'hypothesis_created',
        summary: '悬空引用',
        payload: { hypothesis: hypothesisOf('H1', { supportingEvidenceIds: ['EV-999'] }) },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'DANGLING_EVIDENCE_REF' }));
    }

    // fact without evidence
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({
        type: 'fact_updated',
        summary: '无证据事实',
        payload: { fact: { id: 'F-01', claim: '没有证据的断言', evidenceIds: [], status: 'observed' } },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'FACT_WITHOUT_EVIDENCE' }));
    }

    // verified fact needs at least one verified evidence
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'evidence_registered', summary: '登记 observed', payload: { evidence: evidenceOf('EV-001', CASE_ID, { status: 'observed' }) } });
      await append({
        type: 'fact_updated',
        summary: 'observed 证据宣称 verified',
        evidenceIds: ['EV-001'],
        payload: { fact: { id: 'F-01', claim: '证据强度不足', evidenceIds: ['EV-001'], status: 'verified' } },
      });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'FACT_REQUIRES_VERIFIED_EVIDENCE' }));
    }

    // duplicate evidence id
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'evidence_registered', summary: '登记', payload: { evidence: evidenceOf('EV-001') } });
      await append({ type: 'evidence_registered', summary: '重复登记', payload: { evidence: evidenceOf('EV-001') } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'DUPLICATE_ID' }));
    }

    // illegal stage skip
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'stage_changed', summary: '跳阶段', payload: { from: 'intake', to: 'scope' } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'ILLEGAL_STAGE_TRANSITION' }));
    }

    // closing case with pending approval → PENDING_APPROVALS_REMAIN
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await append({ type: 'approval_requested', summary: '提交审批', payload: { approval: scopeApprovalOf(sampleScope({ confirmed: false })) } });
      await append({ type: 'case_closed', actor: QE_ACTOR, summary: '关闭', payload: {} });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'PENDING_APPROVALS_REMAIN' }));
    }

    // duplicate case_created
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      await baseCaseEvents(store);
      const base = await store.readCase(CASE_ID);
      const duplicate = { ...base[0]!, seq: 99 };
      expect(() => foldCase([...base, duplicate], CASE_ID)).toThrowError(expect.objectContaining({ code: 'DUPLICATE_ID' }));
    }
  });

  it('requires report approval bound to the exact report version/hash before completion', async () => {
    const buildReportingCase = async () => {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await advanceStages(append, FULL_STAGE_PATH);
      const reportHash = sha256Hex('8D final content');
      await append({
        type: 'report_drafted',
        summary: '装配 8D 报告',
        payload: { version: 'v1.0', contentHash: reportHash, citationCheck: 'passed' },
      });
      return { store, append, reportHash };
    };

    // 没有 report 审批 → REPORT_HASH_MISMATCH
    {
      const { store, append } = await buildReportingCase();
      await append({ type: 'run_completed', summary: '结案', payload: { status: 'completed' } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'REPORT_HASH_MISMATCH' }));
    }

    // 正常 report 审批绑定后结案
    {
      const { store, append, reportHash } = await buildReportingCase();
      const apr = approvalSchema.parse({
        id: 'APR-0318-RPT-01',
        caseId: CASE_ID,
        kind: 'report',
        title: '签核 8D 草稿',
        summary: 'v1.0',
        evidenceIds: [],
        requestedAt: T0,
        expiresAt: '2026-12-22T07:00:00.000Z',
        initialDurationSec: 28800,
        calendarId: 'CN-SUZHOU-PILOT-8H',
        requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
        target: { type: 'report', version: 'v1.0', contentHash: reportHash },
        requiredApproverGroups: [['quality_lead', 'customer_quality']],
        requireSeparateApprover: true,
        signatures: [],
        status: 'pending',
      });
      await append({ type: 'approval_requested', summary: '提交报告签核', payload: { approval: apr } });
      await append({
        type: 'approval_decided',
        actor: LEAD_ACTOR,
        summary: '批准报告',
        payload: { approvalId: apr.id, decision: 'approved', comment: '同意结案', decidedAt: T0, signature: signatureOf(0, QUALITY_LEAD_PRINCIPAL, '同意结案', T0) },
      });
      await append({ type: 'run_completed', summary: '结案', payload: { status: 'completed' } });
      const projection = foldCase(syncEvents(store), CASE_ID);
      expect(projection.status).toBe('completed');
      expect(projection.reportHash).toBe(reportHash);
      expect(projection.activeRunId).toBeNull();
    }

    // 引用校验未通过 → 不能发起 report 审批
    {
      const store = new TraceStore({ storage: new MemoryTraceStorage(), now: () => new Date(T0) });
      const append = await baseCaseEvents(store);
      await advanceStages(append, FULL_STAGE_PATH);
      const reportHash = sha256Hex('failed content');
      await append({ type: 'report_drafted', summary: '装配报告', payload: { version: 'v1.0', contentHash: reportHash, citationCheck: 'failed' } });
      const apr = approvalSchema.parse({
        id: 'APR-0318-RPT-01',
        caseId: CASE_ID,
        kind: 'report',
        title: '签核 8D 草稿',
        summary: 'v1.0',
        evidenceIds: [],
        requestedAt: T0,
        expiresAt: '2026-12-22T07:00:00.000Z',
        initialDurationSec: 28800,
        calendarId: 'CN-SUZHOU-PILOT-8H',
        requestedBy: { userId: QE_PRINCIPAL.userId, name: QE_PRINCIPAL.displayName },
        target: { type: 'report', version: 'v1.0', contentHash: reportHash },
        requiredApproverGroups: [['quality_lead']],
        requireSeparateApprover: true,
        signatures: [],
        status: 'pending',
      });
      await append({ type: 'approval_requested', summary: '提交报告签核', payload: { approval: apr } });
      expect(() => foldCase(syncEvents(store), CASE_ID)).toThrowError(expect.objectContaining({ code: 'REPORT_CITATION_CHECK_FAILED' }));
    }
  });
});


