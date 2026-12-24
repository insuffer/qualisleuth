import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { JsonlFileTraceStorage, TraceStore } from '../src/quality/trace/trace-store';
import { MutableClock, T0 } from './helpers';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function call(
  app: Hono,
  method: string,
  path: string,
  options: { user?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.user) headers['x-demo-user'] = options.user;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.request(path, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: response.status, json, text };
}

const QE = 'u-chen-siyuan';
const LEAD = 'u-gu-mingyuan';

describe('P0-8 后续：单机多进程共享数据目录（文件锁 + Trace 同步 + refreshExternal）', () => {
  it('两个 Host 实例共享 SQLite + JSONL：跨进程命令串行、seq / 哈希链连续、并发审批仅一个成功、refreshExternal 广播对方事件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-mp-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'qualisleuth.sqlite');
    const tracePath = join(dir, 'trace.jsonl');
    const clock = new MutableClock(T0);
    const a = await QualityWorkflowService.create({ dbPath, tracePath, now: clock.now });
    const b = await QualityWorkflowService.create({ dbPath, tracePath, now: clock.now });
    const appA = createApp(a);
    const appB = createApp(b);

    // A 批准 0318 范围；B 的命令在读投影前从磁盘同步到最新 Trace
    const scope = await call(appA, 'POST', '/api/quality/approvals/APR-0318-SCP-01/decision', {
      user: QE,
      headers: { 'Idempotency-Key': 'mp-scope' },
      body: { decision: 'approved', comment: 'A 实例批准范围' },
    });
    expect(scope.status).toBe(200);
    const seqAfterA = await a.trace.getLastSeq();
    expect(await b.trace.getLastSeq()).toBe(seqAfterA);

    // B 接着执行「开始验证」：追加事件接续 A 的 seq 且哈希链不断
    const started = await call(appB, 'POST', '/api/quality/cases/QE-2025-0318/runs', {
      user: QE,
      body: { mode: 'continue' },
    });
    expect(started.status).toBe(200);
    expect(started.json.data.case.stage).toBe('hypothesis_testing');
    const seqAfterB = await b.trace.getLastSeq();
    expect(seqAfterB).toBeGreaterThan(seqAfterA);
    expect(await a.trace.getLastSeq()).toBe(seqAfterB);

    // 并发决定 0312 根因审批：跨进程 case 文件锁使两个命令串行，仅一个成功，另一个按最新投影 409
    const [r1, r2] = await Promise.all([
      call(appA, 'POST', '/api/quality/approvals/APR-0312-RC-01/decision', {
        user: LEAD,
        headers: { 'Idempotency-Key': 'mp-rc-a' },
        body: { decision: 'approved', comment: 'A 并发批准 0312 根因' },
      }),
      call(appB, 'POST', '/api/quality/approvals/APR-0312-RC-01/decision', {
        user: LEAD,
        headers: { 'Idempotency-Key': 'mp-rc-b' },
        body: { decision: 'approved', comment: 'B 并发批准 0312 根因' },
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    expect(loser.json.error.code).toBe('APPROVAL_ALREADY_DECIDED');
    const winner = r1.status === 200 ? r1 : r2;
    expect(winner.json.data.case.stage).toBe('actions');
    expect(winner.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('confirmed');

    // 双方从 Trace 重新 fold 得到一致投影；用全新 TraceStore 校验整条哈希链
    expect((await a.harness.getCase('QE-2025-0312')).stage).toBe('actions');
    expect((await b.harness.getCase('QE-2025-0312')).hypotheses.H1?.status).toBe('confirmed');
    const freshTrace = new TraceStore({ storage: new JsonlFileTraceStorage(tracePath), now: clock.now });
    const allEvents = await freshTrace.readAll();
    const finalSeq = await a.trace.getLastSeq();
    expect(allEvents).toHaveLength(finalSeq);
    expect(allEvents.every((event, index) => event.seq === index + 1)).toBe(true);

    // refreshExternal：B 订阅 SSE；A 执行 SPI 探针后 B 通过轮询同步广播 trace + case（含 EV-023 与 H3 refuted）
    const eventsB: Array<{ event: string; data: any }> = [];
    const unsubscribe = b.subscribe({
      caseId: null,
      send: (event, data) => eventsB.push({ event, data }),
    });
    const spi = await call(appA, 'POST', '/api/quality/cases/QE-2025-0318/probes/ns-spi/execute', { user: QE });
    expect(spi.status).toBe(200);
    expect(eventsB).toHaveLength(0);
    const refreshed = await b.refreshExternal();
    expect(refreshed.data.synced).toBeGreaterThan(0);
    expect(eventsB.some((item) => item.event === 'trace')).toBe(true);
    const caseEvent = eventsB.find((item) => item.event === 'case' && item.data.case.id === 'QE-2025-0318');
    expect(caseEvent).toBeTruthy();
    expect(caseEvent?.data.case.evidence.some((item: { id: string }) => item.id === 'EV-023')).toBe(true);
    expect(caseEvent?.data.case.hypotheses.find((item: { id: string }) => item.id === 'H3').status).toBe('refuted');
    expect(caseEvent?.data.case.nextSteps.find((item: { id: string }) => item.id === 'ns-spi').status).toBe('done');
    unsubscribe();

    // 无新事件时 refreshExternal 为空操作
    expect((await b.refreshExternal()).data.synced).toBe(0);

    // B 再执行复测（人工验证）也能继续接续链
    const measurement = await call(appB, 'POST', '/api/quality/cases/QE-2025-0318/measurements', {
      user: QE,
      body: { stepId: 'ns-oven', value: 237.6 },
    });
    expect(measurement.status).toBe(201);
    expect(measurement.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('supported');
    expect((await a.harness.getCase('QE-2025-0318')).evidence['EV-024']).toBeTruthy();

    a.db.close();
    b.db.close();
  }, 60_000);
});
