import { afterEach, describe, expect, it } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import { createSourceHubGateway } from '../src/server/source-hub-gateway';
import { HttpSourceHub } from '../src/server/source-hub-http';
import { DEMO_USERS } from '../src/server/auth';
import { DemoSourceHub } from '../src/server/demo-tools';
import {
  SourceHubExecutionError,
  type SourceHubPort,
  type SourceHubRequestContext,
  type SourceHubToolResult,
} from '../src/quality/harness/tool-proxy';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const QE = 'u-chen-siyuan';
const TOKEN = 'source-hub-gateway-token-123';
const servers: ServerType[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startGateway(options: Parameters<typeof createSourceHubGateway>[0] = {}): Promise<string> {
  const app = createSourceHubGateway(options);
  const started = await new Promise<{ port: number }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve({ port: info.port }));
    servers.push(server);
  });
  return `http://127.0.0.1:${started.port}`;
}

const context = (requestId: string): SourceHubRequestContext => ({
  caseId: 'QE-2025-0318',
  runId: 'RUN-TEST',
  requestId,
  toolId: 'spi.get_thickness',
  timeoutMs: 5_000,
  actor: { role: 'system', name: 'Test' },
});

async function jsonRequest(url: string, init: RequestInit = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: response.status, json, headers: response.headers };
}

describe('C3 Source Hub 参考网关（独立 HTTP 服务）+ HttpSourceHub + Host 探针真实 HTTP 联调', () => {
  it('参考网关：Bearer 鉴权、工具目录、/tools/:id/execute 契约校验、X-Request-Id 透传、400/401/404/502 错误分类', async () => {
    const clock = new MutableClock(T0);
    const base = await startGateway({ token: TOKEN, now: clock.now });

    // 健康检查无需认证；工具目录需要 Bearer
    const health = await jsonRequest(`${base}/health`);
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, service: 'qualisleuth-source-hub-gateway', authRequired: true });
    expect(health.json.tools).toEqual([
      'spi.get_thickness',
      'spc.get_profile',
      'knowledge.search_similar',
      'mes.query_lots',
      'xray.inspect_joints',
      'lab.cross_section',
      'equipment.query_logs',
    ]);
    expect((await jsonRequest(`${base}/tools`)).status).toBe(401);
    expect((await jsonRequest(`${base}/tools`, { headers: { Authorization: 'Bearer wrong-token' } })).status).toBe(401);
    const tools = await jsonRequest(`${base}/tools`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(tools.status).toBe(200);
    expect(tools.json.data.map((tool: { id: string }) => tool.id)).toEqual([
      'spi.get_thickness',
      'spc.get_profile',
      'knowledge.search_similar',
      'mes.query_lots',
      'xray.inspect_joints',
      'lab.cross_section',
      'equipment.query_logs',
    ]);

    // 正常执行：契约通过 + X-Request-Id 回显 + 网关上游返回源数据口径
    const ok = await jsonRequest(`${base}/tools/spi.get_thickness/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'X-Request-Id': 'REQ-GW-TEST-1',
      },
      body: JSON.stringify({
        toolId: 'spi.get_thickness',
        params: { line: 'SMT 03 线', range: '11/14-11/17' },
        caseId: 'QE-2025-0318',
        runId: 'RUN-TEST',
      }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-request-id')).toBe('REQ-GW-TEST-1');
    expect(ok.json.data).toMatchObject({
      sourceSystem: '检验记录',
      sourceId: 'demo.lims.spi03',
      queryId: 'QRY-SPI-DEMO-REQ-GW-TEST-1',
      status: 'ok',
      observedAt: clock.iso(),
      asOf: clock.iso(),
    });
    expect(ok.json.data.structured).toMatchObject({ meanUm: 118, cpk: 1.42 });

    // 未授权 / 未知工具 / 非法 JSON / 工具不匹配
    expect(
      (
        await jsonRequest(`${base}/tools/spi.get_thickness/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401);
    const unknown = await jsonRequest(`${base}/tools/bash.exec/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe('TOOL_NOT_FOUND');
    const badJson = await jsonRequest(`${base}/tools/spi.get_thickness/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(badJson.status).toBe(400);
    expect(badJson.json.error.code).toBe('INVALID_JSON');
    const mismatch = await jsonRequest(`${base}/tools/spi.get_thickness/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolId: 'spc.get_profile', params: {} }),
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error.code).toBe('TOOL_ID_MISMATCH');

    // 上游返回契约不符 → 502 UPSTREAM_CONTRACT_INVALID；上游抛错 → 502 UPSTREAM_FAILED
    const invalidUpstream: SourceHubPort = {
      execute: () => ({ sourceSystem: 'MES', status: 'ok' }) as unknown as SourceHubToolResult,
    };
    const baseInvalid = await startGateway({ token: TOKEN, upstream: invalidUpstream });
    const invalid = await jsonRequest(`${baseInvalid}/tools/spi.get_thickness/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { line: 'SMT 03 线', range: '11/14-11/17' } }),
    });
    expect(invalid.status).toBe(502);
    expect(invalid.json.error.code).toBe('UPSTREAM_CONTRACT_INVALID');
    expect(invalid.json.error.message).toContain('SourceHubToolResult 契约');
    expect(invalid.json.error.message).toContain('sourceId');

    const throwingUpstream: SourceHubPort = {
      execute: () => {
        throw new Error('MES adapter down');
      },
    };
    const baseThrowing = await startGateway({ token: TOKEN, upstream: throwingUpstream });
    const failing = await jsonRequest(`${baseThrowing}/tools/spi.get_thickness/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: {} }),
    });
    expect(failing.status).toBe(502);
    expect(failing.json.error.code).toBe('UPSTREAM_FAILED');

    // 不配置 TOKEN：仅本地联调可用（/tools 直接 200）
    const openBase = await startGateway({});
    expect((await jsonRequest(`${openBase}/tools`)).status).toBe(200);
  });

  it('HttpSourceHub → 参考网关：完整工具结果与错误分类（401 / 404 不可重试触发 SOURCE_ERROR）', async () => {
    const clock = new MutableClock(T0);
    const base = await startGateway({ token: TOKEN, now: clock.now });
    const hub = new HttpSourceHub({ baseUrl: base, token: TOKEN, timeoutMs: 5_000 });

    const result = await hub.execute('spi.get_thickness', { line: 'SMT 03 线', range: '11/14-11/17' }, context('REQ-HUB-1'));
    expect(result).toMatchObject({
      sourceSystem: '检验记录',
      queryId: 'QRY-SPI-DEMO-REQ-HUB-1',
      status: 'ok',
    });

    const wrongTokenHub = new HttpSourceHub({ baseUrl: base, token: 'wrong', timeoutMs: 5_000 });
    await expect(
      wrongTokenHub.execute('spi.get_thickness', { line: 'SMT 03 线', range: '11/14-11/17' }, context('REQ-HUB-2')),
    ).rejects.toMatchObject({ name: 'SourceHubExecutionError', code: 'SOURCE_ERROR', retryable: false });

    const missingTool = await hub.execute('nope.tool', {}, context('REQ-HUB-3')).catch((error: unknown) => error);
    expect(missingTool).toBeInstanceOf(SourceHubExecutionError);
    expect(missingTool).toMatchObject({ code: 'SOURCE_ERROR', retryable: false });
    expect(String((missingTool as Error).message)).toContain('404');
  });

  it('Host → ToolProxy → HttpSourceHub → 参考网关：批准范围进入 S4 后执行 SPI 探针，Evidence 经真实 HTTP 网关登记并反驳 H3', async () => {
    const clock = new MutableClock(T0);
    const base = await startGateway({ token: TOKEN, now: clock.now });
    const service = await QualityWorkflowService.create({
      dbPath: ':memory:',
      tracePath: null,
      now: clock.now,
      sourceHub: new HttpSourceHub({ baseUrl: base, token: TOKEN, timeoutMs: 5_000 }),
    });
    const qe = DEMO_USERS[QE]!;
    const caseId = 'QE-2025-0318';
    const scope = await service.decideApproval(
      'APR-0318-SCP-01',
      qe,
      { decision: 'approved', comment: '同意范围（网关联调）。' },
      'gateway-scope',
    );
    expect(scope.data.case.stage).toBe('hypothesis_generation');
    const s4 = await service.continueRun(caseId, qe);
    expect(s4.data.case.stage).toBe('hypothesis_testing');

    const probe = await service.executeProbe(caseId, 'ns-spi', qe);
    expect(probe.data.case.hypotheses.find((item: { id: string }) => item.id === 'H3')?.status).toBe('refuted');
    const spiEvidence = probe.data.case.evidence.find((item: { kind: string; claim: string }) => item.kind === 'inspection' && item.claim.includes('SPI 锡厚均值'));
    if (!spiEvidence) throw new Error('未找到 SPI 探针登记的 Evidence');
    expect(spiEvidence.provenance.system).toBe('检验记录');
    expect(spiEvidence.provenance.queryId).toBe(`QRY-SPI-DEMO-REQ-${caseId}-ns-spi`);
    expect(spiEvidence.provenance.sourceId).toBe('demo.lims.spi03');

    // 核心投影（Trace fold）中已包含经网关登记的证据；工具门禁与证据登记事件可在 Trace 中核查
    const projection = await service.harness.getCase(caseId);
    const trace = await service.trace.readCase(caseId);
    expect(trace.some((event) => event.type === 'tool_decision' && event.payload?.toolId === 'spi.get_thickness')).toBe(true);
    expect(trace.some((event) => event.type === 'evidence_registered' && (event.payload?.evidence as { id?: string } | undefined)?.id === spiEvidence.id)).toBe(true);
    expect(Object.values(projection.evidence).some((event) => event.id === spiEvidence.id)).toBe(true);
  });

  it('默认网关上游为 DemoSourceHub：4 个演示工具均返回合法契约；mes.query_lots 返回疑似批次', async () => {
    const base = await startGateway({ token: TOKEN });
    const hub = new HttpSourceHub({ baseUrl: base, token: TOKEN, timeoutMs: 5_000 });
    const demo = new DemoSourceHub();
    const paramsByTool: Record<string, unknown> = {
      'spi.get_thickness': { line: 'SMT 03 线', range: '11/14-11/17' },
      'spc.get_profile': { oven: 'RF-03', zones: 5 },
      'knowledge.search_similar': { symptom: 'BGA 虚焊', equipment: 'RF-03' },
      'mes.query_lots': { line: 'SMT 03 线', range: '72h' },
    };
    for (const toolId of ['spi.get_thickness', 'spc.get_profile', 'knowledge.search_similar', 'mes.query_lots']) {
      const params = paramsByTool[toolId];
      const ctx = { ...context(`REQ-${toolId}`), toolId };
      const result = await hub.execute(toolId, params, ctx);
      expect(result.status).toBe('ok');
      const expected = await demo.execute(toolId, params, ctx);
      expect(result.sourceId).toBe(expected.sourceId);
      expect(result.queryId).toBe(expected.queryId);
    }
  });
});
