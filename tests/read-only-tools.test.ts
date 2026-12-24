import { describe, expect, it } from 'vitest';
import {
  BUILTIN_READ_ONLY_TOOLS,
  knowledgeSearchSimilarTool,
  mesQueryLotsInputSchema,
  registerBuiltinReadOnlyTools,
  spcGetProfileTool,
} from '../src/quality/harness/read-only-tools';
import { ToolProxy, ToolRegistry } from '../src/quality/harness/tool-proxy';
import { buildEvidenceRecord, normalizeEvidenceDraft } from '../src/quality/investigation/evidence-service';
import { FakeSourceHub, MutableClock, T0, createCaseProjection, makeGuide, makeInvocationContext, makeSampleResult, sampleScope } from './helpers';
import { MemoryTraceStorage, TraceStore } from '../src/quality/trace/trace-store';

function createBuiltinFixture() {
  const clock = new MutableClock();
  const registry = registerBuiltinReadOnlyTools(new ToolRegistry());
  const sourceHub = new FakeSourceHub()
    .on('mes.query_lots', () =>
      makeSampleResult({
        structured: {
          lots: 38,
          scannedUnits: 5120,
          suspectLots: [
            { lotId: 'LOT-1', units: 120 },
            { lotId: 'LOT-2', units: 80 },
          ],
          internalContact: 'should-be-stripped@example.com',
        },
      }),
    )
    .on('spc.get_profile', () =>
      makeSampleResult({
        sourceSystem: 'SPC',
        sourceId: 'fake.spc.rf03',
        queryId: 'QRY-SPC-PROFILE-01',
        recordIds: ['PROF-1'],
        units: '°C',
        structured: { zone: 5, peakC: 238.1, baselineC: 244.3, deltaC: -6.2, rawSecret: 'hidden' },
      }),
    )
    .on('knowledge.search_similar', () =>
      makeSampleResult({
        sourceSystem: '知识库',
        sourceId: 'fake.knowledge',
        queryId: 'QRY-KB-01',
        recordIds: ['KB-0142', 'KB-0207'],
        structured: {
          hits: [
            { id: 'KB-0142', title: '回流焊第 5 温区加热丝接触不良导致 BGA 虚焊', reviewed: true },
            { id: 'KB-0207', title: '峰值温度相关性分析', reviewed: true },
            { id: 'KB-9999', title: '未审核草稿', reviewed: false },
          ],
        },
      }),
    );
  const trace = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
  const proxy = new ToolProxy({ registry, sourceHub, trace, now: clock.now });
  return { clock, registry, sourceHub, trace, proxy };
}

describe('built-in read-only tool descriptors', () => {
  it('registers three read-only tools with explicit contracts', () => {
    expect(BUILTIN_READ_ONLY_TOOLS.map((tool) => tool.id)).toEqual([
      'mes.query_lots',
      'spc.get_profile',
      'knowledge.search_similar',
    ]);
    expect(BUILTIN_READ_ONLY_TOOLS.every((tool) => tool.risk === 'read')).toBe(true);
    expect(spcGetProfileTool.requiresScopeConfirmed).toBe(true);
    expect(spcGetProfileTool.allowedStages).toEqual(['hypothesis_testing']);
    expect(mesQueryLotsInputSchema.safeParse({ line: 'SMT 03 线', range: '30d' }).success).toBe(false);
  });

  it('mes.query_lots builds a batch Evidence draft, strips extra fields, and enforces line scope', async () => {
    const fixture = createBuiltinFixture();
    const base = makeInvocationContext({
      projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: false }) }),
      sourceHealth: { MES: { sourceSystem: 'MES', status: 'healthy' } },
    });

    const outcome = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      base,
    );
    expect(outcome).toMatchObject({ outcome: 'ok', decision: 'allow', reasonCode: 'ALLOWED_READ_ONLY' });
    expect(outcome.redactedOutput).toEqual({
      lots: 38,
      scannedUnits: 5120,
      suspectLotIds: ['LOT-1', 'LOT-2'],
    });
    expect(outcome.evidenceDrafts?.[0]).toMatchObject({
      kind: 'batch',
      status: 'verified',
      provenance: { system: 'MES', queryId: 'QRY-MES-001' },
    });
    expect(outcome.evidenceDrafts?.[0]?.claim).toContain('共 38 个批次、5120 片，疑似异常 2 批');
    expect(JSON.stringify(outcome)).not.toContain('should-be-stripped@example.com');

    const outOfScope = await fixture.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 01 线', range: '72h' } },
      base,
    );
    expect(outOfScope).toMatchObject({ outcome: 'denied', reasonCode: 'OUT_OF_SCOPE' });
  });

  it('spc.get_profile requires confirmed scope and hypothesis_testing stage', async () => {
    const fixture = createBuiltinFixture();
    const params = { oven: 'RF-03', zones: 5, recipe: 'SAC305-DEMO' };
    const sourceHealth = { SPC: { sourceSystem: 'SPC', status: 'healthy' as const } };
    const guide = makeGuide({ allowedToolIds: ['spc.get_profile'] });

    const unconfirmed = await fixture.proxy.invoke(
      { toolId: 'spc.get_profile', params },
      makeInvocationContext({
        projection: createCaseProjection({ stage: 'hypothesis_testing', scope: sampleScope({ confirmed: false }) }),
        sourceHealth,
        guide,
      }),
    );
    expect(unconfirmed).toMatchObject({ outcome: 'denied', reasonCode: 'SCOPE_NOT_CONFIRMED' });

    const wrongStage = await fixture.proxy.invoke(
      { toolId: 'spc.get_profile', params },
      makeInvocationContext({
        projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: true }) }),
        sourceHealth,
        guide,
      }),
    );
    expect(wrongStage).toMatchObject({ outcome: 'denied', reasonCode: 'STAGE_NOT_ALLOWED' });

    const ok = await fixture.proxy.invoke(
      { toolId: 'spc.get_profile', params },
      makeInvocationContext({
        projection: createCaseProjection({ stage: 'hypothesis_testing', scope: sampleScope({ confirmed: true }) }),
        sourceHealth,
        guide,
      }),
    );
    expect(ok).toMatchObject({ outcome: 'ok', decision: 'allow' });
    expect(ok.redactedOutput).toEqual({ zone: 5, peakC: 238.1, baselineC: 244.3, deltaC: -6.2 });
    expect(ok.evidenceDrafts?.[0]).toMatchObject({
      kind: 'spc',
      provenance: { system: 'SPC', queryId: 'QRY-SPC-PROFILE-01', units: '°C' },
    });
    expect(ok.evidenceDrafts?.[0]?.claim).toContain('第 5 温区峰值 238.1°C，基线 244.3°C，偏差 -6.2°C');
    expect(JSON.stringify(ok)).not.toContain('rawSecret');
  });

  it('knowledge.search_similar returns reference-only material and never verified root-cause evidence', async () => {
    const fixture = createBuiltinFixture();
    const outcome = await fixture.proxy.invoke(
      { toolId: 'knowledge.search_similar', params: { symptom: 'BGA 虚焊', equipment: 'RF-03' } },
      makeInvocationContext({
        projection: createCaseProjection({ stage: 'hypothesis_testing', scope: sampleScope({ confirmed: true }) }),
        sourceHealth: { 知识库: { sourceSystem: '知识库', status: 'healthy' } },
        guide: makeGuide({ allowedToolIds: ['knowledge.search_similar'] }),
      }),
    );
    expect(outcome).toMatchObject({ outcome: 'ok', decision: 'allow' });
    expect(outcome.redactedOutput).toEqual({
      reviewedHits: [
        { id: 'KB-0142', title: '回流焊第 5 温区加热丝接触不良导致 BGA 虚焊' },
        { id: 'KB-0207', title: '峰值温度相关性分析' },
      ],
    });
    expect(outcome.evidenceDrafts?.[0]).toMatchObject({
      kind: 'document',
      status: 'observed',
      trustLevel: 'reference-only',
    });
    expect(outcome.evidenceDrafts?.[0]?.claim).toContain('命中 2 条已审核案例（KB-0142 / KB-0207）');

    // 登记成 Evidence 时再次强制 observed 并追加参考材料限制
    const record = buildEvidenceRecord(
      'QE-2025-0318',
      'EV-001',
      normalizeEvidenceDraft(outcome.evidenceDrafts![0]!),
    );
    expect(record.status).toBe('observed');
    expect(record.limitations.join(' ')).toContain('不作为当前案件的直接根因证据');
    expect(knowledgeSearchSimilarTool.risk).toBe('read');
    expect(T0).toBe('2026-12-22T03:00:00.000Z');
  });
});
