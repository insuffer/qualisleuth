// 深挖 bug 回归测试：并发串行化、幂等键语义、畸形 body 校验、边界上限与终态命令拒绝。
// 全部基于合成种子数据（案件 QE-2025-0318、待审批 APR-0318-SCP-01、nextSteps: ns-spi/ns-oven/ns-history），不依赖任何真实数据。
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

async function newApp() {
  const clock = new MutableClock(T0);
  const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, now: clock.now });
  return createApp(service);
}

type App = Awaited<ReturnType<typeof newApp>>;

const QE = 'u-chen-siyuan';
const CASE = 'QE-2025-0318';
const CASE_PATH = `/api/quality/cases/${CASE}`;
const APPROVAL_PATH = '/api/quality/approvals/APR-0318-SCP-01/decision';

interface CallOpts {
  user?: string;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
}

interface CallResult {
  status: number;
  json: any;
}

async function call(app: App, method: string, path: string, opts: CallOpts = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.user !== undefined) {
    headers['x-demo-user'] = opts.user;
  } else if (!('x-demo-user' in headers)) {
    headers['x-demo-user'] = QE;
  }

  let body: string | undefined;
  if (opts.raw !== undefined) {
    body = opts.raw;
    headers['content-type'] = 'application/json';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }

  const res = await app.request(path, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, json };
}

async function approveScope(app: App) {
  const res = await call(app, 'POST', APPROVAL_PATH, {
    body: { decision: 'approved', comment: '同意范围' },
    headers: { 'idempotency-key': 'k-scope' },
  });
  expect(res.status).toBe(200);
  return res;
}

async function enterS4(app: App) {
  await approveScope(app);
  const res = await call(app, 'POST', `${CASE_PATH}/runs`, { body: {} });
  expect(res.status).toBe(200);
  return res;
}

function makeCaseBody(title: string, overrides: Record<string, unknown> = {}) {
  return {
    title,
    product: 'ECU-A21',
    defect: '虚焊',
    line: 'SMT 03 线',
    factory: '苏州二厂',
    priority: 'P1',
    ...overrides,
  };
}

function factText(f: unknown): string {
  if (typeof f === 'string') return f;
  if (f && typeof f === 'object') {
    const obj = f as Record<string, unknown>;
    const parts = [obj.claim, obj.text, obj.statement, obj.summary, obj.value].filter(
      (v): v is string => typeof v === 'string',
    );
    if (parts.length > 0) return parts.join(' ');
    return JSON.stringify(obj);
  }
  return String(f);
}

function getFacts(detail: any): unknown[] {
  const facts = detail?.data?.case?.facts;
  return Array.isArray(facts) ? facts : [];
}

function getNextSteps(detail: any): any[] {
  const steps = detail?.data?.case?.nextSteps;
  return Array.isArray(steps) ? steps : [];
}

function findStep(detail: any, id: string): any | undefined {
  return getNextSteps(detail).find(
    (s: any) => s && (s.id === id || s.stepId === id || s.key === id || s.code === id),
  );
}

function sortedStatuses(results: CallResult[]): number[] {
  return results.map((r) => r.status).sort((a, b) => a - b);
}

async function getDetail(app: App) {
  const res = await call(app, 'GET', CASE_PATH);
  expect(res.status).toBe(200);
  return res.json;
}

describe('bug hunt：回归深挖（并发/幂等/畸形 body/边界/终态）', () => {
  it('非对象 JSON body 在所有写接口统一返回 400 VALIDATION_FAILED（绝不为 500）', async () => {
    const app = await newApp();
    const endpoints = [
      { path: `${CASE_PATH}/notes`, withKey: false },
      { path: '/api/auth/demo-login', withKey: false },
      { path: APPROVAL_PATH, withKey: true },
      { path: `${CASE_PATH}/advance`, withKey: false },
      { path: `${CASE_PATH}/close`, withKey: false },
      { path: `${CASE_PATH}/advance-to-gate`, withKey: false },
    ];
    const raws = ['null', '[]', '"x"'];

    for (let ri = 0; ri < raws.length; ri++) {
      for (let ei = 0; ei < endpoints.length; ei++) {
        const ep = endpoints[ei]!;
        const headers: Record<string, string> = {};
        if (ep.withKey) headers['idempotency-key'] = `k-bad-${ri}-${ei}`;
        const res = await call(app, 'POST', ep.path, { raw: raws[ri], headers });
        expect(res.status, `${ep.path} with raw ${raws[ri]}`).toBe(400);
        expect(res.json?.error?.code, `${ep.path} with raw ${raws[ri]}`).toBe('VALIDATION_FAILED');
      }
    }
  });

  it('并发执行同一步骤 executeProbe：只有一个成功，事实不重复', async () => {
    const app = await newApp();
    await enterS4(app);

    const results = await Promise.all([
      call(app, 'POST', `${CASE_PATH}/probes/ns-spi/execute`, { body: {} }),
      call(app, 'POST', `${CASE_PATH}/probes/ns-spi/execute`, { body: {} }),
    ]);

    expect(sortedStatuses(results)).toEqual([200, 409]);

    const detail = await getDetail(app);
    const spiFacts = getFacts(detail).filter((f) => factText(f).includes('SPI'));
    expect(spiFacts).toHaveLength(1);
  });

  it('并发执行不同步骤：均成功，步骤状态与 meta 互不覆盖', async () => {
    const app = await newApp();
    await enterS4(app);

    const results = await Promise.all([
      call(app, 'POST', `${CASE_PATH}/probes/ns-spi/execute`, { body: {} }),
      call(app, 'POST', `${CASE_PATH}/probes/ns-history/execute`, { body: {} }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);

    const detail = await getDetail(app);
    const spi = findStep(detail, 'ns-spi');
    const history = findStep(detail, 'ns-history');
    expect(spi).toBeTruthy();
    expect(history).toBeTruthy();
    expect(spi.status).toBe('done');
    expect(history.status).toBe('done');
  });

  it('并发建案（不同幂等键）：两个都成功且案件 ID 不同', async () => {
    const app = await newApp();

    const results = await Promise.all([
      call(app, 'POST', '/api/quality/cases', {
        body: makeCaseBody('case-C'),
        headers: { 'idempotency-key': 'k-c' },
      }),
      call(app, 'POST', '/api/quality/cases', {
        body: makeCaseBody('case-D'),
        headers: { 'idempotency-key': 'k-d' },
      }),
    ]);

    expect(results[0].status).toBe(201);
    expect(results[1].status).toBe(201);
    expect(results[0].json.data.caseId).not.toBe(results[1].json.data.caseId);
  });

  it('并发建案（同幂等键不同请求体）：一个 201 一个 409 IDEMPOTENCY_CONFLICT', async () => {
    const app = await newApp();

    const results = await Promise.all([
      call(app, 'POST', '/api/quality/cases', {
        body: makeCaseBody('case-E'),
        headers: { 'idempotency-key': 'same' },
      }),
      call(app, 'POST', '/api/quality/cases', {
        body: makeCaseBody('case-F'),
        headers: { 'idempotency-key': 'same' },
      }),
    ]);

    expect(sortedStatuses(results)).toEqual([201, 409]);
    const conflict = results.find((r) => r.status === 409);
    expect(conflict).toBeTruthy();
    expect(conflict!.json?.error?.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('并发审批（同幂等键不同决定）：一个 200 一个 409', async () => {
    const app = await newApp();

    const results = await Promise.all([
      call(app, 'POST', APPROVAL_PATH, {
        body: { decision: 'approved', comment: '同意范围' },
        headers: { 'idempotency-key': 'dk' },
      }),
      call(app, 'POST', APPROVAL_PATH, {
        body: { decision: 'returned', comment: '退回补充' },
        headers: { 'idempotency-key': 'dk' },
      }),
    ]);

    expect(sortedStatuses(results)).toEqual([200, 409]);
  });

  it('边界上限：missingEvidence/toolIds/product/idempotency-key 超限均返回 400', async () => {
    const app = await newApp();

    const missingEvidence = Array.from({ length: 51 }, (_, i) => `ev-${i}`);
    const rMissing = await call(app, 'POST', `${CASE_PATH}/hypotheses`, {
      body: { text: '回流焊温度曲线异常', toolIds: ['t-1'], missingEvidence },
    });
    expect(rMissing.status).toBe(400);

    const toolIds = Array.from({ length: 21 }, (_, i) => `tool-${i}`);
    const rTools = await call(app, 'POST', `${CASE_PATH}/hypotheses`, {
      body: { text: '回流焊温度曲线异常', toolIds, missingEvidence: [] },
    });
    expect(rTools.status).toBe(400);

    const rLongProduct = await call(app, 'POST', '/api/quality/cases', {
      body: makeCaseBody('case-long-product', { product: 'P'.repeat(201) }),
      headers: { 'idempotency-key': 'k-long-product' },
    });
    expect(rLongProduct.status).toBe(400);

    const rLongKey = await call(app, 'POST', '/api/quality/cases', {
      body: makeCaseBody('case-long-key'),
      headers: { 'idempotency-key': 'k'.repeat(201) },
    });
    expect(rLongKey.status).toBe(400);
  });

  it('终态（closed）后所有写命令均被拒绝为 409', async () => {
    const app = await newApp();

    const closeRes = await call(app, 'POST', `${CASE_PATH}/close`, {
      body: { comment: '验证完成，关闭案件', reason: '验证完成，关闭案件' },
    });
    expect(closeRes.status).toBe(200);

    const attempts: CallResult[] = [
      await call(app, 'POST', `${CASE_PATH}/notes`, {
        body: { text: '终态备注', content: '终态备注' },
      }),
      await call(app, 'POST', `${CASE_PATH}/hypotheses`, {
        body: { category: 'machine', statement: '终态假设陈述', toolIds: [], missingEvidence: [] },
      }),
      await call(app, 'POST', `${CASE_PATH}/advance`, { body: {} }),
      await call(app, 'POST', `${CASE_PATH}/runs`, { body: {} }),
      await call(app, 'POST', `${CASE_PATH}/probes/ns-spi/execute`, { body: {} }),
      await call(app, 'POST', `${CASE_PATH}/measurements`, {
        body: { stepId: 'ns-oven', value: 245, values: [245], unit: '°C', note: '炉温' },
      }),
      await call(app, 'POST', `${CASE_PATH}/close`, {
        body: { comment: '再次关闭', reason: '再次关闭' },
      }),
    ];

    for (const r of attempts) {
      expect(r.status).toBe(409);
    }
  });
});
