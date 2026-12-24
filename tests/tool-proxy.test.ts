import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { approvalSchema, type CaseProjection, type TraceEvent } from '../shared/quality-contract';
import { sha256Hex } from '../src/quality/canonical';
import {
  FakeSourceHub,
  MutableClock,
  T0,
  createCaseProjection,
  createProxyFixture,
  makeGuide,
  makeInvocationContext,
  makeSampleResult,
  makeSampleTool,
  sampleEvidenceDraft,
  sampleScope,
} from './helpers';
import {
  SourceHubExecutionError,
  ToolProxy,
  ToolRegistry,
  type ToolDescriptor,
  type ToolInvocationContext,
  type ToolInvocationOutcome,
} from '../src/quality/harness/tool-proxy';
import { createDemoPolicy } from '../src/quality/harness/run-policy';
import { MemoryTraceStorage, TraceStore } from '../src/quality/trace/trace-store';

const CASE_ID = 'QE-2025-0318';
const VALID_PARAMS = { line: 'SMT 03 线', range: '72h' };

function withPendingApproval(projection: CaseProjection): CaseProjection {
  const approval = approvalSchema.parse({
    id: 'APR-0318-SCP-01',
    caseId: CASE_ID,
    kind: 'scope',
    title: '审批调查范围',
    summary: '纳入 9 个批次',
    evidenceIds: [],
    requestedAt: T0,
    expiresAt: new Date(Date.parse(T0) + 60_000).toISOString(),
    initialDurationSec: 60,
    calendarId: 'CN-SUZHOU-PILOT-8H',
    requestedBy: { userId: 'u-chen-siyuan', name: '陈思远' },
    target: { type: 'scope', version: 'scope-draft', contentHash: sha256Hex(projection.scope) },
    requiredApproverGroups: [['qe', 'quality_supervisor']],
    requireSeparateApprover: false,
    signatures: [],
    status: 'pending',
  });
  return { ...projection, approvals: { [approval.id]: approval } };
}

const WriteInputSchema = z.object({ ncrId: z.string().min(1), status: z.string().min(1) });
const WriteOutputSchema = z.object({ updated: z.boolean() });

function makeWriteTool(risk: 'write' | 'draft' = 'write'): ToolDescriptor<z.infer<typeof WriteInputSchema>, z.infer<typeof WriteOutputSchema>> {
  return {
    id: risk === 'write' ? 'qms.update_ncr' : 'plan.msa_draft',
    description: '写回 / 生成草稿（仅用于权限门禁测试）',
    risk,
    sourceSystem: 'QMS',
    allowedStages: [],
    inputSchema: WriteInputSchema,
    outputSchema: WriteOutputSchema,
    toEvidenceDrafts: () => [],
  };
}

function textOf(events: TraceEvent[]): string {
  return JSON.stringify(events);
}

describe('ToolProxy: allow path and trace contract', () => {
  it('executes a read-only tool, returns redacted output, evidence drafts with trusted provenance, and appends 3 trace events', async () => {
    const fixture = createProxyFixture();
    const ctx = makeInvocationContext({
      now: fixture.clock.now(),
      projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: false }) }),
    });

    const outcome = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, ctx);

    expect(outcome).toMatchObject({
      outcome: 'ok',
      decision: 'allow',
      reasonCode: 'ALLOWED_READ_ONLY',
      attempts: 1,
    });
    // 脱敏：原始 contactEmail 不返回给 Runtime，也不进入 Trace / Evidence
    expect(outcome.redactedOutput).toEqual({ lots: 38, suspectCount: 1, contactEmail: '[redacted]' });
    expect(textOf(await fixture.trace.readCase(CASE_ID))).not.toContain('operator@example.com');
    expect(JSON.stringify(outcome.evidenceDrafts)).not.toContain('operator@example.com');

    // Evidence 草稿：provenance 强制使用 Source Hub 返回值（即使 descriptor 试图伪造）
    expect(outcome.evidenceDrafts).toHaveLength(1);
    expect(outcome.evidenceDrafts?.[0]?.provenance).toMatchObject({
      system: 'MES',
      queryId: 'QRY-MES-001',
      recordIds: ['LOT-1', 'LOT-2'],
      observedAt: T0,
    });
    expect(outcome.evidenceDrafts?.[0]?.limitations).toContain('仅覆盖返回窗口');

    const events = await fixture.trace.readCase(CASE_ID);
    expect(events.map((event) => event.type)).toEqual(['tool_requested', 'tool_decision', 'tool_result']);
    expect(events[0]?.actor).toEqual({ role: 'agent', name: 'Pi Runtime' });
    expect(events[1]?.payload).toMatchObject({ toolId: 'mes.query_lots', decision: 'allow', reasonCode: 'ALLOWED_READ_ONLY' });
    expect(events[2]?.payload).toMatchObject({
      toolId: 'mes.query_lots',
      status: 'ok',
      evidenceDraftCount: 1,
      rawPayloadStored: false,
    });
    expect(fixture.sourceHub.calls).toHaveLength(1);
  });

  it('overrides draft provenance with Source Hub provenance', async () => {
    const tool = makeSampleTool({
      toEvidenceDrafts: () => [
        sampleEvidenceDraft({
          claim: '试图伪造来源',
          provenance: {
            system: 'FORGED',
            sourceId: 'forged.source',
            queryId: 'FORGED-QUERY',
            recordIds: ['FORGED-REC'],
            observedAt: '1999-01-01T00:00:00.000Z',
          },
        }),
      ],
    });
    const fixture = createProxyFixture({ descriptors: [tool] });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome.outcome).toBe('ok');
    expect(outcome.evidenceDrafts?.[0]?.provenance.system).toBe('MES');
    expect(outcome.evidenceDrafts?.[0]?.provenance.queryId).toBe('QRY-MES-001');
  });
});

describe('ToolProxy: gate denials never execute Source Hub', () => {
  async function expectDenied(
    outcome: ToolInvocationOutcome,
    fixture: ReturnType<typeof createProxyFixture>,
    reasonCode: string,
  ) {
    expect(outcome.decision).toBe('deny');
    expect(outcome.outcome).toBe('denied');
    expect(outcome.reasonCode).toBe(reasonCode);
    expect(fixture.sourceHub.calls).toHaveLength(0);
    const events = await fixture.trace.readCase(CASE_ID);
    const lastTwo = events.slice(-2);
    expect(lastTwo.map((event) => event.type)).toEqual(['tool_requested', 'tool_decision']);
    expect(lastTwo[1]?.payload).toMatchObject({ decision: 'deny', reasonCode });
  }

  it('1) guide disabled / tool not in guide / unknown tool', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });

    const disabled = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, guide: makeGuide({ enabled: false }) },
    );
    await expectDenied(disabled, fixture, 'GUIDE_DISABLED');

    const notInGuide = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, guide: makeGuide({ allowedToolIds: ['spc.get_profile'] }) },
    );
    await expectDenied(notInGuide, fixture, 'TOOL_NOT_IN_GUIDE');

    const unknown = await fixture.proxy.invoke(
      { toolId: 'qms.nuke_everything', params: {} },
      { ...base, guide: makeGuide({ enabled: false }) },
    );
    await expectDenied(unknown, fixture, 'TOOL_NOT_FOUND');
  });

  it('2) user / tenant scope on case and params', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });

    const wrongFactory = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, userScope: { factories: ['东莞一厂'] } },
    );
    await expectDenied(wrongFactory, fixture, 'OUT_OF_SCOPE');

    const wrongLineInParams = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 01 线', range: '72h' } },
      { ...base, userScope: { lines: ['SMT 03 线'] } },
    );
    await expectDenied(wrongLineInParams, fixture, 'OUT_OF_SCOPE');

    // allowAll 明文放行（仅用于管理员 / 内部任务）
    const allowedAll = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, userScope: { allowAll: true, factories: ['东莞一厂'] } },
    );
    expect(allowedAll.outcome).toBe('ok');
  });

  it('3) case / stage constraints: stage, scope, paused, pending approval, terminal case', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext();

    const wrongStage = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, projection: createCaseProjection({ stage: 'intake', scope: sampleScope({ confirmed: true }) }) },
    );
    await expectDenied(wrongStage, fixture, 'STAGE_NOT_ALLOWED');

    const paused = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, projection: createCaseProjection({ paused: true, scope: sampleScope({ confirmed: true }) }) },
    );
    await expectDenied(paused, fixture, 'RUN_PAUSED');

    const pending = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, projection: withPendingApproval(createCaseProjection({ scope: sampleScope({ confirmed: true }) })) },
    );
    await expectDenied(pending, fixture, 'APPROVAL_PENDING');

    const completed = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, projection: createCaseProjection({ status: 'completed', scope: sampleScope({ confirmed: true }) }) },
    );
    await expectDenied(completed, fixture, 'CASE_TERMINATED');

    // requiresScopeConfirmed
    const scopedFixture = createProxyFixture({ descriptors: [makeSampleTool({ requiresScopeConfirmed: true })] });
    const unconfirmed = await scopedFixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    await expectDenied(unconfirmed, scopedFixture, 'SCOPE_NOT_CONFIRMED');
  });

  it('4) source health: unavailable denied; degraded denied unless allowDegraded (then partial + limitation)', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });

    const unavailable = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, sourceHealth: { MES: { sourceSystem: 'MES', status: 'unavailable' } } },
    );
    await expectDenied(unavailable, fixture, 'SOURCE_UNAVAILABLE');

    const missingHealth = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, sourceHealth: {} },
    );
    await expectDenied(missingHealth, fixture, 'SOURCE_UNAVAILABLE');

    const degraded = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, sourceHealth: { MES: { sourceSystem: 'MES', status: 'degraded', note: '批次台账延迟' } } },
    );
    await expectDenied(degraded, fixture, 'SOURCE_DEGRADED');

    const degradedFixture = createProxyFixture({ descriptors: [makeSampleTool({ allowDegraded: true })] });
    const partial = await degradedFixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, sourceHealth: { MES: { sourceSystem: 'MES', status: 'degraded', note: '批次台账延迟' } } },
    );
    expect(partial).toMatchObject({ outcome: 'partial', decision: 'allow' });
    expect(partial.evidenceDrafts?.[0]?.limitations.join(' ')).toContain('数据源降级：批次台账延迟');
    expect(partial.evidenceDrafts?.[0]?.limitations.join(' ')).toContain('部分成功');
  });

  it('5) invalid params are denied and never call Source Hub', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });
    const outcome = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: { line: '', range: '72h' } }, base);
    await expectDenied(outcome, fixture, 'INVALID_PARAMS');
  });

  it('7) budget exhaustion: tool calls, tokens, wall clock', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });

    const toolsExhausted = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, budget: { ...base.budget, toolCallsUsed: base.policy.maxToolCalls } },
    );
    await expectDenied(toolsExhausted, fixture, 'BUDGET_EXHAUSTED');

    const tokensExhausted = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, budget: { ...base.budget, tokensUsedK: base.policy.maxTokensK } },
    );
    await expectDenied(tokensExhausted, fixture, 'BUDGET_EXHAUSTED');

    fixture.clock.advance(base.policy.maxWallClockMin * 60_000);
    const wallClockExhausted = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      { ...base, budget: { ...base.budget, startedAt: T0 } },
    );
    await expectDenied(wallClockExhausted, fixture, 'BUDGET_EXHAUSTED');
  });
});

describe('ToolProxy: permission & risk policy for non-read tools', () => {
  function writeFixture(writeTools: 'disabled' | 'ask') {
    const writeTool = makeWriteTool('write');
    const sourceHub = new FakeSourceHub().on('qms.update_ncr', () =>
      makeSampleResult({
        sourceSystem: 'QMS',
        sourceId: 'fake.qms',
        queryId: 'QRY-QMS-WRITE',
        recordIds: ['NCR-1'],
        structured: { updated: true },
        status: 'ok',
      }),
    );
    return createProxyFixture({
      descriptors: [makeSampleTool(), writeTool],
      policy: createDemoPolicy({ writeTools }),
      sourceHub,
    });
  }

  function writeContext(fixture: ReturnType<typeof createProxyFixture>, overrides: Partial<ToolInvocationContext> = {}) {
    return {
      ...makeInvocationContext({
        projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: true }) }),
        policy: fixture.policy,
        guide: makeGuide({ allowedToolIds: ['mes.query_lots', 'qms.update_ncr', 'plan.msa_draft'] }),
        sourceHealth: { MES: { sourceSystem: 'MES', status: 'healthy' }, QMS: { sourceSystem: 'QMS', status: 'healthy' } },
      }),
      ...overrides,
    };
  }

  const writeRequest = { toolId: 'qms.update_ncr', params: { ncrId: 'NCR-1', status: 'closed' } };

  it('denies write tools when writeTools=disabled, even in allow-all mode', async () => {
    const fixture = writeFixture('disabled');
    const outcome = await fixture.proxy.invoke(writeRequest, writeContext(fixture, { permissionMode: 'allow-all' }));
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'WRITE_TOOL_DISABLED' });
    expect(fixture.sourceHub.calls).toHaveLength(0);
  });

  it('denies non-read tools in safe mode even when writeTools=ask', async () => {
    const fixture = writeFixture('ask');
    const outcome = await fixture.proxy.invoke(writeRequest, writeContext(fixture, { permissionMode: 'safe' }));
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'PERMISSION_MODE_SAFE_READONLY' });
    expect(fixture.sourceHub.calls).toHaveLength(0);
  });

  it('returns ask (no execution) when an approved write grant is missing or mismatched', async () => {
    const fixture = writeFixture('ask');
    const noGrant = await fixture.proxy.invoke(writeRequest, writeContext(fixture, { permissionMode: 'ask' }));
    expect(noGrant).toMatchObject({ decision: 'ask', outcome: 'ask', reasonCode: 'APPROVAL_REQUIRED' });

    const wrongTool = await fixture.proxy.invoke(
      writeRequest,
      writeContext(fixture, {
        permissionMode: 'ask',
        writeApproval: { approvalId: 'APR-X', toolId: 'other.tool', caseId: CASE_ID, approved: true },
      }),
    );
    expect(wrongTool).toMatchObject({ decision: 'ask', reasonCode: 'APPROVAL_REQUIRED' });

    const expiredGrant = await fixture.proxy.invoke(
      writeRequest,
      writeContext(fixture, {
        permissionMode: 'ask',
        writeApproval: {
          approvalId: 'APR-X',
          toolId: 'qms.update_ncr',
          caseId: CASE_ID,
          approved: true,
          expiresAt: '2000-01-01T00:00:00.000Z',
        },
      }),
    );
    expect(expiredGrant).toMatchObject({ decision: 'ask', reasonCode: 'APPROVAL_REQUIRED' });
    expect(fixture.sourceHub.calls).toHaveLength(0);
  });

  it('executes a write tool only with writeTools=ask + ask mode + matching approved grant', async () => {
    const fixture = writeFixture('ask');
    const outcome = await fixture.proxy.invoke(
      writeRequest,
      writeContext(fixture, {
        permissionMode: 'ask',
        writeApproval: {
          approvalId: 'APR-0318-ACT-01',
          toolId: 'qms.update_ncr',
          caseId: CASE_ID,
          approved: true,
          targetKey: 'NCR-1',
          expiresAt: new Date(Date.parse(T0) + 60_000).toISOString(),
        },
        targetKey: 'NCR-1',
      }),
    );
    expect(outcome).toMatchObject({ outcome: 'ok', decision: 'allow', reasonCode: 'ALLOWED_APPROVED_NON_READ' });
    expect(fixture.sourceHub.calls).toHaveLength(1);
  });

  it('denies draft-risk tools in safe mode', async () => {
    const draftTool = makeWriteTool('draft');
    const fixture = createProxyFixture({ descriptors: [draftTool] });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'plan.msa_draft', params: { ncrId: 'NCR-1', status: 'draft' } },
      writeContext(fixture, { permissionMode: 'safe' }),
    );
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'PERMISSION_MODE_SAFE_READONLY' });
  });
});

describe('ToolProxy: execution errors, retries, partial results & invalid outputs', () => {
  it('retries transient network errors only, up to policy limits, then succeeds', async () => {
    const sourceHub = new FakeSourceHub();
    let attempt = 0;
    sourceHub.on('mes.query_lots', () => {
      attempt += 1;
      if (attempt < 3) throw new SourceHubExecutionError('NETWORK', 'connection reset', true);
      return makeSampleResult();
    });
    const fixture = createProxyFixture({ sourceHub });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ outcome: 'ok', attempts: 3 });
    expect(sourceHub.calls).toHaveLength(3);
    const events = await fixture.trace.readCase(CASE_ID);
    // 一次调用只产生一条 tool_result
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1);
  });

  it('stops after maxRetriesPerQuery+1 attempts and records a failed tool_result', async () => {
    const sourceHub = new FakeSourceHub().on('mes.query_lots', () => {
      throw new SourceHubExecutionError('TIMEOUT', 'oracle timeout', true);
    });
    const fixture = createProxyFixture({ sourceHub });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ outcome: 'error', decision: 'allow', errorCode: 'TIMEOUT', attempts: 3 });
    expect(outcome.evidenceDrafts).toBeUndefined();
    const events = await fixture.trace.readCase(CASE_ID);
    expect(events.at(-1)).toMatchObject({ type: 'tool_result' });
    expect(events.at(-1)?.payload).toMatchObject({ status: 'error', errorCode: 'TIMEOUT', attempts: 3 });
  });

  it('does not retry non-transient adapter errors', async () => {
    const sourceHub = new FakeSourceHub().on('mes.query_lots', () => {
      throw new SourceHubExecutionError('VALIDATION', 'adapter rejected query', false);
    });
    const fixture = createProxyFixture({ sourceHub });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ outcome: 'error', errorCode: 'VALIDATION', attempts: 1 });
    expect(sourceHub.calls).toHaveLength(1);
  });

  it('returns partial result as partial, never as clean ok, with gap limitations', async () => {
    const sourceHub = new FakeSourceHub().on('mes.query_lots', () =>
      makeSampleResult({ status: 'partial', partialReason: 'WMS 批次缺失 2 条' }),
    );
    const fixture = createProxyFixture({ sourceHub });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ outcome: 'partial', decision: 'allow' });
    expect(outcome.evidenceDrafts?.[0]?.limitations.join(' ')).toContain('WMS 批次缺失 2 条');
    expect(outcome.evidenceDrafts?.[0]?.limitations.join(' ')).toContain('部分成功');
    expect(textOf(await fixture.trace.readCase(CASE_ID))).toContain('部分成功');
  });

  it('rejects Source Hub error results and schema-invalid outputs without Evidence', async () => {
    const sourceHub = new FakeSourceHub()
      .on('mes.query_lots', () => makeSampleResult({ status: 'error', partialReason: 'source down' }))
      .on('spc.get_thickness', () =>
        makeSampleResult({
          sourceSystem: 'SPC',
          sourceId: 'fake.spc',
          queryId: 'QRY-SPC-1',
          structured: { lots: 'many', suspectLots: [] },
        }),
      );
    const spcTool = makeSampleTool({
      id: 'spc.get_thickness',
      sourceSystem: 'SPC',
      scopeSelector: undefined,
      toEvidenceDrafts: undefined,
    });
    const fixture = createProxyFixture({ descriptors: [makeSampleTool(), spcTool], sourceHub });
    const base = makeInvocationContext({
      projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }),
      guide: makeGuide({ allowedToolIds: ['mes.query_lots', 'spc.get_thickness'] }),
      sourceHealth: {
        MES: { sourceSystem: 'MES', status: 'healthy' },
        SPC: { sourceSystem: 'SPC', status: 'healthy' },
      },
    });

    const returnedError = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, base);
    expect(returnedError).toMatchObject({ outcome: 'error', reasonCode: 'SOURCE_EXECUTION_FAILED', errorCode: 'SOURCE_RETURNED_ERROR' });
    expect(returnedError.evidenceDrafts).toBeUndefined();

    const invalidOutput = await fixture.proxy.invoke({ toolId: 'spc.get_thickness', params: VALID_PARAMS }, base);
    expect(invalidOutput).toMatchObject({ outcome: 'error', reasonCode: 'RESULT_SCHEMA_INVALID', errorCode: 'RESULT_SCHEMA_INVALID' });
    expect(invalidOutput.evidenceDrafts).toBeUndefined();
  });

  it('rejects invalid Evidence drafts from descriptors without leaking broken output', async () => {
    const badDraftTool = makeSampleTool({
      toEvidenceDrafts: () => [
        {
          ...sampleEvidenceDraft(),
          claim: '',
        },
      ],
    });
    const fixture = createProxyFixture({ descriptors: [badDraftTool] });
    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ outcome: 'error', reasonCode: 'EVIDENCE_DRAFT_INVALID', errorCode: 'EVIDENCE_DRAFT_INVALID' });
    expect(outcome.evidenceDrafts).toBeUndefined();
  });
});

describe('ToolProxy: fail-closed Guide, approved scope, freshness & backoff', () => {
  it('Guide allowedToolIds is fail-closed: empty list denies every tool', async () => {
    const fixture = createProxyFixture();
    const base = makeInvocationContext({
      projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }),
      guide: makeGuide({ allowedToolIds: [] }),
    });
    const outcome = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, base);
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'TOOL_NOT_IN_GUIDE' });
    expect(fixture.sourceHub.calls).toHaveLength(0);
  });

  it('enforces confirmed ScopeInfo after scope approval: lotIds / lines outside approved scope are denied', async () => {
    const scopedTool = makeSampleTool({
      dataScopeSelector: (params) => ({ lines: [params.line], ...(params.lotIds ? { lotIds: params.lotIds } : {}) }),
    });
    const fixture = createProxyFixture({ descriptors: [scopedTool] });
    const confirmed = createCaseProjection({ scope: sampleScope({ confirmed: true }) });
    const base = makeInvocationContext({ projection: confirmed });

    const inside = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: { ...VALID_PARAMS, lotIds: ['LOT-241114-02'] } },
      base,
    );
    expect(inside).toMatchObject({ outcome: 'ok', decision: 'allow' });

    const outsideLot = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: { ...VALID_PARAMS, lotIds: ['LOT-NOT-APPROVED'] } },
      base,
    );
    expect(outsideLot).toMatchObject({ outcome: 'denied', reasonCode: 'OUT_OF_SCOPE' });
    expect(outsideLot.message).toContain('已确认调查范围');
    expect(fixture.sourceHub.calls).toHaveLength(1); // 仅 inside 调用了 Source Hub
  });

  it('denies when the source has no freshness policy configured (fail closed)', async () => {
    const unknownSourceTool = makeSampleTool({ id: 'other.query', sourceSystem: 'OTHER', toEvidenceDrafts: undefined });
    const fixture = createProxyFixture({
      descriptors: [unknownSourceTool],
      sourceHub: new FakeSourceHub().on('other.query', () => makeSampleResult({ sourceSystem: 'OTHER' })),
    });
    const base = makeInvocationContext({
      projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }),
      guide: makeGuide({ allowedToolIds: ['other.query'] }),
      sourceHealth: { OTHER: { sourceSystem: 'OTHER', status: 'healthy' } },
    });
    const outcome = await fixture.proxy.invoke({ toolId: 'other.query', params: VALID_PARAMS }, base);
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'SOURCE_FRESHNESS_POLICY_MISSING' });
    expect(fixture.sourceHub.calls).toHaveLength(0);
  });

  it('marks evidence stale when source data age exceeds maxAgeMinutes, and rejects future-dated data', async () => {
    const oldResult = makeSampleResult({
      observedAt: '2026-12-20T03:00:00.000Z',
      asOf: '2026-12-20T03:00:00.000Z', // 距 T0 48h > MES maxAge 1440m (24h)
    });
    const futureResult = makeSampleResult({
      observedAt: '2026-12-22T04:00:00.000Z',
      asOf: '2026-12-22T04:00:00.000Z', // 晚于 T0 1h > 300s 容忍偏差
    });
    let nextResult = oldResult;
    const sourceHub = new FakeSourceHub().on('mes.query_lots', () => nextResult);
    const fixture = createProxyFixture({ sourceHub });
    const base = makeInvocationContext({ projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) });

    const stale = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, base);
    expect(stale).toMatchObject({ outcome: 'partial', decision: 'allow' });
    expect(stale.freshness).toMatchObject({ stale: true, maxAgeMinutes: 1440 });
    expect(stale.evidenceDrafts?.[0]).toMatchObject({ status: 'stale' });
    expect(stale.evidenceDrafts?.[0]?.limitations.join(' ')).toContain('新鲜度阈值');
    const events = await fixture.trace.readCase(CASE_ID);
    expect(events.at(-1)?.payload).toMatchObject({ status: 'partial', freshness: { stale: true } });

    nextResult = futureResult;
    const future = await fixture.proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, base);
    expect(future).toMatchObject({ outcome: 'error', reasonCode: 'RESULT_TIME_INVALID', errorCode: 'RESULT_TIME_INVALID' });
    expect(future.evidenceDrafts).toBeUndefined();
  });

  it('uses retry backoff from policy and caps attempts at maxRetriesPerQuery + 1', async () => {
    const clock = new MutableClock();
    const registry = new ToolRegistry().register(makeSampleTool());
    let calls = 0;
    const sourceHub = new FakeSourceHub().on('mes.query_lots', () => {
      calls += 1;
      if (calls < 3) throw new SourceHubExecutionError('NETWORK', 'flaky', true);
      return makeSampleResult();
    });
    const trace = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
    const sleeps: number[] = [];
    const proxy = new ToolProxy({
      registry,
      sourceHub,
      trace,
      now: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const policy = createDemoPolicy(); // retryBackoffMs = [250, 1000, 4000]
    const context = makeInvocationContext({
      projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }),
      policy,
    });
    const outcome = await proxy.invoke({ toolId: 'mes.query_lots', params: VALID_PARAMS }, context);
    expect(outcome).toMatchObject({ outcome: 'ok', attempts: 3 });
    expect(sleeps).toEqual([250, 1000]);
  });
});

describe('ToolProxy: empty registry & direct construction', () => {
  it('still appends requested + denied decisions on an empty registry', async () => {
    const clock = new MutableClock();
    const trace = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
    const proxy = new ToolProxy({ registry: new ToolRegistry(), sourceHub: new FakeSourceHub(), trace, now: clock.now });
    const outcome = await proxy.invoke(
      { toolId: 'mes.query_lots', params: VALID_PARAMS },
      makeInvocationContext({ now: clock.now(), projection: createCaseProjection({ scope: sampleScope({ confirmed: false }) }) }),
    );
    expect(outcome).toMatchObject({ decision: 'deny', reasonCode: 'TOOL_NOT_FOUND' });
    const events = await trace.readCase(CASE_ID);
    expect(events.map((event) => event.type)).toEqual(['tool_requested', 'tool_decision']);
  });
});
