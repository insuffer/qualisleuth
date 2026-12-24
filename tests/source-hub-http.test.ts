import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { HttpSourceHub, createSourceHubFromEnv } from '../src/server/source-hub-http';
import { ToolProxy, ToolRegistry, type SourceHubToolResult } from '../src/quality/harness/tool-proxy';
import { mesQueryLotsTool } from '../src/quality/harness/read-only-tools';
import { MemoryTraceStorage, TraceStore } from '../src/quality/trace/trace-store';
import { createDemoPolicy, createRunBudget } from '../src/quality/harness/run-policy';
import { MutableClock, T0, createCaseProjection, makeInvocationContext, sampleScope } from './helpers';

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface CapturedRequest {
  url: string;
  authorization?: string;
  requestId?: string;
  body: { toolId?: string; params?: unknown; caseId?: string; runId?: string; requestId?: string };
}

function startGateway(
  handler: (
    captured: CapturedRequest,
    attempt: number,
  ) => { status: number; body?: unknown; delayMs?: number; raw?: string },
): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  return new Promise((resolve) => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: CapturedRequest['body'] = {};
      try {
        body = raw ? (JSON.parse(raw) as CapturedRequest['body']) : {};
      } catch {
        body = {};
      }
      const captured: CapturedRequest = {
        url: req.url ?? '',
        authorization: req.headers.authorization,
        requestId: typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined,
        body,
      };
      requests.push(captured);
      const result = handler(captured, requests.length);
      const respond = () => {
        if (res.destroyed || res.writableEnded) return;
        res.statusCode = result.status;
        res.setHeader('Content-Type', 'application/json');
        res.end(result.raw ?? JSON.stringify(result.body ?? {}));
      };
      if (result.delayMs) setTimeout(respond, result.delayMs);
      else respond();
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve({ url: `http://127.0.0.1:${address.port}`, requests });
      }
    });
  });
}

function gatewayResult(overrides: Partial<SourceHubToolResult> = {}): SourceHubToolResult {
  return {
    sourceSystem: 'MES',
    sourceId: 'gateway.mes.lot_trace',
    queryId: 'QRY-HTTP-001',
    recordIds: ['LOT-1', 'LOT-2'],
    observedAt: T0,
    asOf: T0,
    units: 'lots',
    timezone: 'Asia/Shanghai',
    sampleSize: '2 lots',
    structured: {
      lots: 38,
      scannedUnits: 5120,
      suspectLots: [
        { lotId: 'LOT-1', units: 140 },
        { lotId: 'LOT-2', units: 180 },
      ],
    },
    status: 'ok',
    ...overrides,
  };
}

function makeProxy(sourceHub: HttpSourceHub, policy = createDemoPolicy({ retryBackoffMs: [0, 0, 0] })) {
  const clock = new MutableClock(T0);
  const registry = new ToolRegistry();
  registry.register({ ...mesQueryLotsTool, maxRetries: 2 });
  const trace = new TraceStore({ storage: new MemoryTraceStorage(), now: clock.now });
  const proxy = new ToolProxy({ registry, sourceHub, trace, now: clock.now, sleep: async () => undefined });
  const context = makeInvocationContext({
    policy,
    projection: createCaseProjection({ stage: 'fact_finding', scope: sampleScope({ confirmed: false }) }),
    guide: { enabled: true, guideVersion: 'quality-investigation@1.1', allowedToolIds: ['mes.query_lots'] },
    budget: createRunBudget('RUN-0318-03', T0),
  });
  return { proxy, context, trace };
}

describe('P0-7 生产接入位：HttpSourceHub（Source Hub 质量数据网关）', () => {
  it('把只读工具请求转发到网关（带 Bearer Token 与 X-Request-Id），校验响应契约并生成 Evidence 草稿', async () => {
    const gateway = await startGateway(() => ({ status: 200, body: { data: gatewayResult() } }));
    const hub = new HttpSourceHub({ baseUrl: `${gateway.url}/`, token: 'gateway-secret-token' });
    const { proxy, context } = makeProxy(hub);

    const outcome = await proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      { ...context, requestId: 'REQ-HTTP-1' },
    );
    expect(outcome).toMatchObject({ outcome: 'ok', decision: 'allow', toolId: 'mes.query_lots' });
    expect(outcome.evidenceDrafts).toHaveLength(1);
    expect(outcome.evidenceDrafts?.[0]).toMatchObject({
      status: 'verified',
      provenance: {
        system: 'MES',
        sourceId: 'gateway.mes.lot_trace',
        queryId: 'QRY-HTTP-001',
        recordIds: ['LOT-1', 'LOT-2'],
      },
    });
    expect(outcome.evidenceDrafts?.[0]?.claim).toContain('共 38 个批次、5120 片');

    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]).toMatchObject({
      url: '/tools/mes.query_lots/execute',
      authorization: 'Bearer gateway-secret-token',
      requestId: 'REQ-HTTP-1',
      body: {
        toolId: 'mes.query_lots',
        params: { line: 'SMT 03 线', range: '72h' },
        caseId: 'QE-2025-0318',
        runId: 'RUN-0318-03',
        requestId: 'REQ-HTTP-1',
      },
    });
  });

  it('网关 503 / 429 归类为可重试并由 ToolProxy 在总 deadline 内退避重试；耗尽后返回 SOURCE_EXECUTION_FAILED', async () => {
    const flaky = await startGateway((_request, attempt) =>
      attempt < 3
        ? { status: 503, body: { error: 'gateway overloaded' } }
        : { status: 200, body: gatewayResult({ queryId: 'QRY-HTTP-RETRY' }) },
    );
    const flakyHub = new HttpSourceHub({ baseUrl: flaky.url, token: 't' });
    const recovery = makeProxy(flakyHub);
    const recovered = await recovery.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      recovery.context,
    );
    expect(recovered).toMatchObject({ outcome: 'ok', decision: 'allow', attempts: 3 });
    expect(recovered.evidenceDrafts?.[0]?.provenance.queryId).toBe('QRY-HTTP-RETRY');
    expect(flaky.requests).toHaveLength(3);

    const broken = await startGateway(() => ({ status: 503, body: { error: 'down' } }));
    const brokenHub = new HttpSourceHub({ baseUrl: broken.url });
    const failing = makeProxy(brokenHub);
    const failed = await failing.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      failing.context,
    );
    expect(failed).toMatchObject({
      outcome: 'error',
      decision: 'allow',
      reasonCode: 'SOURCE_EXECUTION_FAILED',
      errorCode: 'UNAVAILABLE',
      attempts: 3,
    });
    expect(failed.evidenceDrafts ?? []).toHaveLength(0);
    expect(broken.requests).toHaveLength(3);
    const events = await failing.trace.readAll();
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1);
  });

  it('404 / 非 JSON / 契约不符属于不可重试错误；超时映射为 TIMEOUT', async () => {
    const notFound = await startGateway(() => ({ status: 404, body: { error: 'no such tool' } }));
    const nf = makeProxy(new HttpSourceHub({ baseUrl: notFound.url }));
    const nfOutcome = await nf.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      nf.context,
    );
    expect(nfOutcome).toMatchObject({ outcome: 'error', errorCode: 'SOURCE_ERROR', attempts: 1 });
    expect(notFound.requests).toHaveLength(1);

    const malformed = await startGateway(() => ({ status: 200, raw: '<html>oops</html>' }));
    const malformedProxy = makeProxy(new HttpSourceHub({ baseUrl: malformed.url }));
    const malformedOutcome = await malformedProxy.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      malformedProxy.context,
    );
    expect(malformedOutcome).toMatchObject({ outcome: 'error', errorCode: 'SOURCE_ERROR', attempts: 1 });

    const invalidContract = await startGateway(() => ({ status: 200, body: { data: { sourceSystem: 'MES' } } }));
    const contractProxy = makeProxy(new HttpSourceHub({ baseUrl: invalidContract.url }));
    const contractOutcome = await contractProxy.proxy.invoke(
      { toolId: 'mes.query_lots', params: { line: 'SMT 03 线', range: '72h' } },
      contractProxy.context,
    );
    expect(contractOutcome).toMatchObject({ outcome: 'error', errorCode: 'VALIDATION', attempts: 1 });

    const slow = await startGateway(() => ({ status: 200, body: gatewayResult(), delayMs: 400 }));
    const slowHub = new HttpSourceHub({ baseUrl: slow.url, timeoutMs: 40 });
    await expect(
      slowHub.execute('mes.query_lots', { line: 'SMT 03 线', range: '72h' }, {
        caseId: 'QE-2025-0318',
        runId: 'RUN-0318-03',
        requestId: 'REQ-SLOW',
        toolId: 'mes.query_lots',
        timeoutMs: 40,
        actor: { role: 'agent', name: 'Pi Runtime' },
      }),
    ).rejects.toMatchObject({ name: 'SourceHubExecutionError', code: 'TIMEOUT', retryable: true });
  });

  it('按环境选择 Source Hub：默认 Demo；SOURCE_HUB_MODE=http 时强制要求 SOURCE_HUB_BASE_URL', () => {
    expect(createSourceHubFromEnv({})).toMatchObject({ mode: 'demo' });
    expect(() => createSourceHubFromEnv({ SOURCE_HUB_MODE: 'http' })).toThrow(/SOURCE_HUB_BASE_URL/);
    expect(() => new HttpSourceHub({ baseUrl: 'ftp://bad' })).toThrow(/http/);
    const selection = createSourceHubFromEnv({
      SOURCE_HUB_MODE: 'http',
      SOURCE_HUB_BASE_URL: 'http://127.0.0.1:9911',
      SOURCE_HUB_TOKEN: 'token-1',
    });
    expect(selection.mode).toBe('http');
    expect(selection.sourceHub).toBeInstanceOf(HttpSourceHub);
    expect(selection.baseUrl).toBe('http://127.0.0.1:9911');
  });
});
