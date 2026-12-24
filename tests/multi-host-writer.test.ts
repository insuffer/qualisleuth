import { afterEach, describe, expect, it } from 'vitest';
import { serve, type ServerType } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app';
import { createTraceWriterApp } from '../src/server/trace-writer';
import {
  RemoteTraceStorage,
  acquireRemoteLease,
  createRemoteLeaseLocker,
  releaseRemoteLease,
  type RemoteWriterOptions,
} from '../src/quality/trace/remote-trace-storage';
import {
  GENESIS_HASH,
  JsonlFileTraceStorage,
  TraceStore,
  computeEventHash,
} from '../src/quality/trace/trace-store';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const TOKEN = 'trace-writer-token-123';
const QE = 'u-chen-siyuan';
const LEAD = 'u-gu-mingyuan';

const servers: ServerType[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startWriter(options: Parameters<typeof createTraceWriterApp>[0] = {}): Promise<string> {
  const app = await createTraceWriterApp(options);
  const started = await new Promise<{ port: number }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve({ port: info.port }));
    servers.push(server);
  });
  return `http://127.0.0.1:${started.port}`;
}

async function httpJson(url: string, init: RequestInit = {}) {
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('C5 多主机 Trace 单写者：租约锁 + 远程 Trace 存储 + 两个 Host 并发命令串行与哈希链一致', () => {
  it('Trace Writer：Bearer 鉴权、按 key 租约、追加校验（lease 必须为 trace / seq·prevHash·contentHash 校验）、JSONL 落盘可被全新 TraceStore 校验', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-writer-'));
    tempDirs.push(dir);
    const dataPath = join(dir, 'central-trace.jsonl');
    const baseUrl = await startWriter({ token: TOKEN, dataPath });

    // 健康检查无需认证；其它路由必须 Bearer
    const health = await httpJson(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, service: 'qualisleuth-trace-writer', lastSeq: 0, persistence: 'jsonl' });
    expect((await httpJson(`${baseUrl}/lines`)).status).toBe(401);
    expect((await httpJson(`${baseUrl}/lines`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await httpJson(`${baseUrl}/lines`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json).toEqual({ lines: [] });

    // 租约互斥：同 key 第二次 409；不同 key 可并行
    const leaseA = await httpJson(`${baseUrl}/leases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'trace', clientId: 'host-a', ttlMs: 5000 }),
    });
    expect(leaseA.status).toBe(201);
    const leaseAId = leaseA.json.leaseId as string;
    expect(leaseA.json.key).toBe('trace');
    const held = await httpJson(`${baseUrl}/leases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'trace', clientId: 'host-b' }),
    });
    expect(held.status).toBe(409);
    expect(held.json.error.code).toBe('LEASE_HELD');
    const caseLease = await acquireRemoteLease({ baseUrl, token: TOKEN, clientId: 'host-a' }, 'case:QE-2025-0318');
    expect(caseLease.key).toBe('case:QE-2025-0318');

    // 非 trace 租约不能追加 Trace；伪造 / 断链事件被拒绝
    const wrongKeyAppend = await httpJson(`${baseUrl}/append`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: caseLease.leaseId, line: '{}' }),
    });
    expect(wrongKeyAppend.status).toBe(409);
    expect(wrongKeyAppend.json.error.code).toBe('LEASE_INVALID');

    const baseEvent = {
      id: 'TR-1',
      seq: 1,
      caseId: 'QE-2025-0001',
      runId: 'RUN-TEST',
      type: 'case_created',
      occurredAt: '2026-12-22T03:00:00.000Z',
      schemaVersion: 2,
      actor: { role: 'human', name: '测试' },
      summary: '创建案件',
      prevHash: GENESIS_HASH,
    };
    const validEvent = { ...baseEvent, contentHash: computeEventHash(baseEvent as never) };
    // 篡改 summary 但不更新 contentHash → contentHash 校验失败
    const tampered = { ...validEvent, summary: '篡改后的摘要' };
    const tamperedAppend = await httpJson(`${baseUrl}/append`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leaseAId, line: JSON.stringify(tampered) }),
    });
    expect(tamperedAppend.status).toBe(409);
    expect(tamperedAppend.json.error.code).toBe('TRACE_INTEGRITY_FAILED');
    // seq 必须从 1 开始且 prevHash 必须是链尾
    const wrongPrev = { ...baseEvent, prevHash: 'f'.repeat(64) };
    const wrongPrevEvent = { ...wrongPrev, contentHash: computeEventHash(wrongPrev as never) };
    const wrongPrevAppend = await httpJson(`${baseUrl}/append`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leaseAId, line: JSON.stringify(wrongPrevEvent) }),
    });
    expect(wrongPrevAppend.status).toBe(409);
    expect(wrongPrevAppend.json.error.code).toBe('TRACE_INTEGRITY_FAILED');
    // 合法事件入链
    const okAppend = await httpJson(`${baseUrl}/append`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leaseAId, line: JSON.stringify(validEvent) }),
    });
    expect(okAppend.status).toBe(200);
    expect(okAppend.json).toMatchObject({ ok: true, seq: 1, lastSeq: 1 });
    await releaseRemoteLease({ baseUrl, token: TOKEN }, leaseAId);
    await releaseRemoteLease({ baseUrl, token: TOKEN }, caseLease.leaseId);

    // RemoteTraceStorage + TraceStore：跨两次 append（每次独立租约）seq / 链连续
    const storage = new RemoteTraceStorage({ baseUrl, token: TOKEN, clientId: 'host-a', retryMs: 10, leaseTtlMs: 5000 });
    const store = new TraceStore({ storage, now: () => new Date('2026-12-22T03:01:00.000Z') });
    const second = await store.append({
      caseId: 'QE-2025-0001',
      runId: 'RUN-TEST',
      type: 'stage_changed',
      actor: { role: 'harness', name: 'Harness' },
      summary: 'S0 → S1',
      payload: { from: 'intake', to: 'fact_finding' },
    });
    expect(second.seq).toBe(2);
    expect(second.prevHash).toBe(validEvent.contentHash);
    expect(await store.getLastSeq()).toBe(2);
    // 追加行落盘，全新 TraceStore 直接读文件校验整条链
    const fromFile = new TraceStore({ storage: new JsonlFileTraceStorage(dataPath) });
    const fileEvents = await fromFile.readAll();
    expect(fileEvents.map((event) => event.seq)).toEqual([1, 2]);
    expect(fileEvents[1]!.prevHash).toBe(fileEvents[0]!.contentHash);
    const healthAfter = await httpJson(`${baseUrl}/health`);
    expect(healthAfter.json).toMatchObject({ lastSeq: 2, activeLeases: 0 });

    // 直接调用 RemoteTraceStorage.appendLine 在租约外 → 拒绝
    await expect(storage.appendLine('{}')).rejects.toMatchObject({ code: 'NO_LEASE' });
  });

  it('RemoteLeaseLocker：同 key 串行（后到者等待先到者释放）；等待超时返回 LEASE_TIMEOUT', async () => {
    const baseUrl = await startWriter({ token: TOKEN });
    const options: RemoteWriterOptions = { baseUrl, token: TOKEN, leaseTtlMs: 3_000, acquireTimeoutMs: 2_000, retryMs: 10 };
    const lockerA = createRemoteLeaseLocker({ ...options, clientId: 'host-a' });
    const lockerB = createRemoteLeaseLocker({ ...options, clientId: 'host-b' });
    const order: string[] = [];
    const first = lockerA.withLock('shared', async () => {
      order.push('a-start');
      await sleep(120);
      order.push('a-end');
      return 'a';
    });
    await sleep(30);
    const second = lockerB.withLock('shared', async () => {
      order.push('b-start');
      order.push('b-end');
      return 'b';
    });
    expect(await Promise.all([first, second])).toEqual(['a', 'b']);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);

    // 先到者持有 250ms，后到者只等 60ms → LEASE_TIMEOUT
    const holder = lockerA.withLock('short-wait', async () => {
      await sleep(250);
      return 'held';
    });
    await sleep(20);
    const impatient = createRemoteLeaseLocker({ ...options, clientId: 'host-c', acquireTimeoutMs: 60, retryMs: 10 });
    await expect(impatient.withLock('short-wait', async () => 'never')).rejects.toMatchObject({ code: 'LEASE_TIMEOUT' });
    expect(await holder).toBe('held');
    // 超时后锁仍可被重新获取（租约已释放）
    expect(await lockerB.withLock('short-wait', async () => 'ok')).toBe('ok');
  });

  it('两个 Host 共享 SQLite + Trace Writer：命令经远程租约串行、refreshExternal 同步、并发审批仅一个成功、中央 Trace 哈希链完整且仅一条 approval_decided', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-multihost-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'shared.sqlite');
    const dataPath = join(dir, 'central-trace.jsonl');
    const baseUrl = await startWriter({ token: TOKEN, dataPath });
    const clock = new MutableClock(T0);

    const makeHost = async (clientId: string) => {
      const remoteOptions: RemoteWriterOptions = {
        baseUrl,
        token: TOKEN,
        clientId,
        leaseTtlMs: 5_000,
        acquireTimeoutMs: 10_000,
        retryMs: 10,
      };
      const traceStorage = new RemoteTraceStorage(remoteOptions);
      const locker = createRemoteLeaseLocker(remoteOptions);
      const service = await QualityWorkflowService.create({
        dbPath,
        tracePath: null,
        traceStorage,
        caseLock: locker.withCaseLock,
        now: clock.now,
      });
      const app = createApp(service);
      return { service, app };
    };

    // Host A 首次启动：在远程 Writer 上以真实 Harness 命令重放种子；Host B 后启动：从 Writer 恢复 Trace 投影
    const hostA = await makeHost('host-a');
    const hostB = await makeHost('host-b');
    const seqA = await hostA.service.trace.getLastSeq();
    // P0-3 起每个种子托管案件追加 1 条 workflow_meta_updated 权威快照（93 + 3 = 96）
    expect(seqA).toBe(96);
    expect(await hostB.service.trace.getLastSeq()).toBe(seqA);
    const bootB = await (await hostB.app.request('/api/quality/bootstrap', { headers: { 'x-demo-user': LEAD } })).json() as any;
    expect(bootB.data.data.caseOrder).toHaveLength(24);
    expect(bootB.data.data.cases['QE-2025-0318'].stage).toBe('scope');

    // Host A 批准 0318 范围审批 → 事件经 Writer 单写者追加；Host B refreshExternal 同步并广播
    const pushedOnB: Array<{ event: string; data: any }> = [];
    const unsubscribe = hostB.service.subscribe({ caseId: null, send: (event, data) => pushedOnB.push({ event, data }) });
    const scopeDecision = await hostA.app.request('/api/quality/approvals/APR-0318-SCP-01/decision', {
      method: 'POST',
      headers: { 'x-demo-user': QE, 'content-type': 'application/json', 'idempotency-key': 'mh-scope' },
      body: JSON.stringify({ decision: 'approved', comment: 'A 主机批准范围（远程 Trace）。' }),
    });
    expect(scopeDecision.status).toBe(200);
    const refreshed = await hostB.service.refreshExternal();
    expect(refreshed.data.synced).toBeGreaterThan(0);
    expect(refreshed.data.cases.some((state: any) => state.case.id === 'QE-2025-0318' && state.case.stage === 'hypothesis_generation')).toBe(true);
    expect(pushedOnB.some((item) => item.event === 'trace')).toBe(true);
    expect((await hostB.service.harness.getCase('QE-2025-0318')).stage).toBe('hypothesis_generation');
    unsubscribe();

    // 并发决定 0312 根因：两主机同时发起，远程案件锁串行 → 仅一个 200，另一个 409
    const seqBeforeRace = await hostA.service.trace.getLastSeq();
    const decide = (app: typeof hostA.app, key: string) =>
      app.request('/api/quality/approvals/APR-0312-RC-01/decision', {
        method: 'POST',
        headers: { 'x-demo-user': LEAD, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ decision: 'approved', comment: '多主机并发批准 0312 根因。' }),
      });
    const [r1, r2] = await Promise.all([decide(hostA.app, 'mh-rc-a'), decide(hostB.app, 'mh-rc-b')]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    const loserJson = (await loser.json()) as any;
    expect(loserJson.error.code).toBe('APPROVAL_ALREADY_DECIDED');
    const winner = r1.status === 200 ? r1 : r2;
    const winnerJson = (await winner.json()) as any;
    expect(winnerJson.data.case.stage).toBe('actions');

    // 两个 Host 从远程 Writer 读取投影一致：H1 已确认，阶段 actions
    const projA = await hostA.service.harness.getCase('QE-2025-0312');
    const projB = await hostB.service.harness.getCase('QE-2025-0312');
    expect(projA.stage).toBe('actions');
    expect(projB.stage).toBe('actions');
    expect(projA.hypotheses.H1?.status).toBe('confirmed');
    expect(projB.hypotheses.H1?.status).toBe('confirmed');

    // 中央 Trace 文件：全新 TraceStore 校验整条哈希链；seq 连续；approval_decided 对 0312 根因仅出现一次
    const freshTrace = new TraceStore({ storage: new JsonlFileTraceStorage(dataPath), now: clock.now });
    const allEvents = await freshTrace.readAll();
    const health = await httpJson(`${baseUrl}/health`);
    expect(allEvents).toHaveLength(health.json.lastSeq);
    expect(health.json.lastSeq).toBeGreaterThan(seqBeforeRace + 1);
    expect(allEvents.every((event, index) => event.seq === index + 1)).toBe(true);
    expect(allEvents[0]!.prevHash).toBe(GENESIS_HASH);
    let prevHash = GENESIS_HASH;
    for (const event of allEvents) {
      expect(event.prevHash).toBe(prevHash);
      expect(computeEventHash(event)).toBe(event.contentHash);
      prevHash = event.contentHash;
    }
    const decided0312 = allEvents.filter(
      (event) =>
        event.type === 'approval_decided' && (event.payload as { approvalId?: string } | undefined)?.approvalId === 'APR-0312-RC-01',
    );
    expect(decided0312).toHaveLength(1);
    expect(await hostA.service.trace.getLastSeq()).toBe(allEvents.length);
    expect(await hostB.service.trace.getLastSeq()).toBe(allEvents.length);

    hostA.service.db.close();
    hostB.service.db.close();
  }, 60_000);
});
