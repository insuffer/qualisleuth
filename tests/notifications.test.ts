import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import {
  NOTIFICATION_MAX_ATTEMPTS,
  WebhookNotificationChannel,
  createNotificationChannelFromEnv,
  notificationRetryDelayMs,
  resolveReminderRecipients,
  type NotificationChannel,
} from '../src/server/notifications';
import { QualityDatabase } from '../src/server/db';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const QE = 'u-chen-siyuan';
const LEAD = 'u-gu-mingyuan';

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface CapturedWebhook {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: {
    event?: string;
    attempt?: number;
    recipients?: string[];
    notification?: { id: string; kind: string; message: string; approvalId: string };
  };
}

function startWebhookServer(
  handler: (captured: CapturedWebhook, attempt: number) => { status: number; body?: unknown },
): Promise<{ url: string; requests: CapturedWebhook[] }> {
  const requests: CapturedWebhook[] = [];
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: CapturedWebhook['body'] = {};
      try {
        body = rawBody ? (JSON.parse(rawBody) as CapturedWebhook['body']) : {};
      } catch {
        body = {};
      }
      const captured: CapturedWebhook = { headers: req.headers, rawBody, body };
      requests.push(captured);
      const result = handler(captured, requests.length);
      res.statusCode = result.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result.body ?? {}));
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve({ url: `http://127.0.0.1:${address.port}`, requests });
    });
  });
}

async function call(
  app: Hono,
  method: string,
  path: string,
  options: { user?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (options.user) headers['x-demo-user'] = options.user;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.request(path, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: response.status, json: json as any, text };
}

async function createService(clock: MutableClock, notificationChannel?: NotificationChannel | null) {
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    now: clock.now,
    ...(notificationChannel !== undefined ? { notificationChannel } : {}),
  });
  const app = createApp(service);
  return { service, app };
}

/** 03:00Z + 2h31m = 05:31Z：0318 范围审批（06:00Z 到期）进入 T-30m 窗口。 */
function advanceToReminderWindow(clock: MutableClock): void {
  clock.advanceSeconds(2 * 3600 + 31 * 60);
}

describe('后续完善：通知投递通道（Webhook）+ Outbox 状态机 + 清理', () => {
  it('配置 Webhook 时 SLA 提醒写入 pending Outbox 并经 SSE 广播；dispatch 投递（Bearer + HMAC 签名 + 收件人）后标 sent；重复扫描 / 投递幂等', async () => {
    const webhook = await startWebhookServer(() => ({ status: 200, body: { ok: true } }));
    const channel = new WebhookNotificationChannel({
      url: webhook.url,
      token: 'hook-token',
      hmacSecret: 'hook-secret',
    });
    const clock = new MutableClock(T0);
    const { service, app } = await createService(clock, channel);
    const pushed: Array<{ event: string; data: any }> = [];
    const unsubscribe = service.subscribe({ caseId: 'QE-2025-0318', send: (event, data) => pushed.push({ event, data }) });

    advanceToReminderWindow(clock);
    const sla = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(sla.status).toBe(200);
    expect(sla.json.data.created).toHaveLength(1);
    const created = sla.json.data.created[0];
    expect(created).toMatchObject({
      caseId: 'QE-2025-0318',
      approvalId: 'APR-0318-SCP-01',
      kind: 'reminder_30m',
      channel: 'webhook',
      deliveryStatus: 'pending',
      attempts: 0,
    });
    expect(created.recipients).toEqual(
      expect.arrayContaining(['u-chen-siyuan@qualisleuth.example', 'u-supervisor@qualisleuth.example']),
    );
    expect(pushed.some((item) => item.event === 'notification' && item.data.id === created.id)).toBe(true);

    const listed = await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE });
    expect(listed.json.data).toHaveLength(1);
    expect(listed.json.data[0]).toMatchObject({
      id: created.id,
      channel: 'webhook',
      deliveryStatus: 'pending',
      attempts: 0,
      sentAt: null,
      nextAttemptAt: clock.iso(),
    });

    const dispatch = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(dispatch.status).toBe(200);
    expect(dispatch.json.data).toMatchObject({ channel: 'webhook', attempted: 1, sent: 1, failed: 0, scheduled: 0, pending: 0 });
    expect(webhook.requests).toHaveLength(1);
    const request = webhook.requests[0]!;
    expect(request.headers.authorization).toBe('Bearer hook-token');
    expect(request.headers['x-notification-id']).toBe(created.id);
    expect(request.headers['x-notification-kind']).toBe('reminder_30m');
    const expectedSignature = `sha256=${createHmac('sha256', 'hook-secret').update(request.rawBody).digest('hex')}`;
    expect(request.headers['x-signature']).toBe(expectedSignature);
    expect(request.body.event).toBe('approval_reminder');
    expect(request.body.attempt).toBe(1);
    expect(request.body.notification?.id).toBe(created.id);
    expect(request.body.notification?.message).toContain('将在约 29 分钟后到期');
    expect(request.body.recipients).toEqual(created.recipients);

    const afterDispatch = await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE });
    expect(afterDispatch.json.data[0]).toMatchObject({
      deliveryStatus: 'sent',
      attempts: 1,
      sentAt: clock.iso(),
      nextAttemptAt: null,
      lastError: null,
    });

    // 再次 dispatch 无待投递；再次 SLA 扫描不重复创建
    const secondDispatch = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(secondDispatch.json.data.attempted).toBe(0);
    const secondSla = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(secondSla.json.data.created).toEqual([]);
    expect(webhook.requests).toHaveLength(1);
    unsubscribe();
  });

  it('Webhook 失败退避重试：503 三次尝试（30s / 120s 退避）后成功；400 不可重试立即 failed', async () => {
    expect(NOTIFICATION_MAX_ATTEMPTS).toBe(3);
    expect(notificationRetryDelayMs(1)).toBe(30_000);
    expect(notificationRetryDelayMs(2)).toBe(120_000);

    const flaky = await startWebhookServer((_request, attempt) =>
      attempt < 3 ? { status: 503, body: { error: 'gateway down' } } : { status: 200, body: { ok: true } },
    );
    const clock = new MutableClock(T0);
    const { app } = await createService(clock, new WebhookNotificationChannel({ url: flaky.url }));
    advanceToReminderWindow(clock);
    await call(app, 'POST', '/api/quality/sla/run', { user: QE });

    // 第 1 次尝试：503 → pending，30s 后再试
    const first = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(first.json.data).toMatchObject({ attempted: 1, sent: 0, failed: 0, scheduled: 1, pending: 0 });
    let row = (await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE })).json.data[0];
    expect(row).toMatchObject({ deliveryStatus: 'pending', attempts: 1, lastError: expect.stringContaining('503') });
    expect(row.nextAttemptAt).toBe(new Date(clock.now().getTime() + 30_000).toISOString());

    // 未到退避时间：不投递
    const early = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(early.json.data.attempted).toBe(0);
    expect(flaky.requests).toHaveLength(1);

    // 31s 后第 2 次：仍 503 → 120s 后再试
    clock.advanceSeconds(31);
    const second = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(second.json.data).toMatchObject({ attempted: 1, scheduled: 1, failed: 0 });
    row = (await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE })).json.data[0];
    expect(row).toMatchObject({ deliveryStatus: 'pending', attempts: 2 });
    expect(row.nextAttemptAt).toBe(new Date(clock.now().getTime() + 120_000).toISOString());

    // 121s 后第 3 次：成功 → sent
    clock.advanceSeconds(121);
    const third = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(third.json.data).toMatchObject({ attempted: 1, sent: 1, failed: 0, scheduled: 0, pending: 0 });
    row = (await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE })).json.data[0];
    expect(row).toMatchObject({ deliveryStatus: 'sent', attempts: 3, lastError: null });
    expect(flaky.requests).toHaveLength(3);
    expect(flaky.requests.map((item) => item.body.attempt)).toEqual([1, 2, 3]);

    // 400 不可重试：立即 failed，不再退避
    const rejecting = await startWebhookServer(() => ({ status: 400, body: { error: 'bad payload' } }));
    const clock2 = new MutableClock(T0);
    const secondSetup = await createService(clock2, new WebhookNotificationChannel({ url: rejecting.url }));
    advanceToReminderWindow(clock2);
    await call(secondSetup.app, 'POST', '/api/quality/sla/run', { user: QE });
    const rejected = await call(secondSetup.app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(rejected.json.data).toMatchObject({ attempted: 1, sent: 0, scheduled: 0, failed: 1, pending: 0 });
    const failedRow = (await call(secondSetup.app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE })).json.data[0];
    expect(failedRow).toMatchObject({ deliveryStatus: 'failed', attempts: 1, lastError: expect.stringContaining('400') });
    expect(failedRow.nextAttemptAt).toBeNull();
    clock2.advanceSeconds(600);
    const retryAfterFailure = await call(secondSetup.app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(retryAfterFailure.json.data.attempted).toBe(0);
    expect(rejecting.requests).toHaveLength(1);
  });

  it('未配置外部通道时仅 Outbox(sse) + SSE 广播；收件人解析与通道工厂按环境变量选择', async () => {
    expect(createNotificationChannelFromEnv({})).toBeNull();
    const fromEnv = createNotificationChannelFromEnv({
      NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/notify',
      NOTIFY_WEBHOOK_TOKEN: 't',
    });
    expect(fromEnv).toBeInstanceOf(WebhookNotificationChannel);
    expect(fromEnv?.name).toBe('webhook');
    expect(() => new WebhookNotificationChannel({ url: 'ftp://bad' })).toThrow(/http/);

    const recipients = resolveReminderRecipients([['quality_lead'], ['process_engineer'], ['equipment_engineer']]);
    expect(recipients).toEqual([
      'u-equipment-li@qualisleuth.example',
      'u-gu-mingyuan@qualisleuth.example',
      'u-process-wang@qualisleuth.example',
    ]);
    const scopeRecipients = resolveReminderRecipients([['qe', 'quality_supervisor']]);
    expect(scopeRecipients).toEqual([
      'u-chen-siyuan@qualisleuth.example',
      'u-lin-hao@qualisleuth.example',
      'u-supervisor@qualisleuth.example',
      'u-zhou-lan@qualisleuth.example',
    ]);

    const clock = new MutableClock(T0);
    const { app } = await createService(clock);
    advanceToReminderWindow(clock);
    const sla = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(sla.json.data.created[0]).toMatchObject({
      channel: 'sse',
      deliveryStatus: 'sent',
      attempts: 0,
      nextAttemptAt: null,
    });
    expect(sla.json.data.created[0].sentAt).toBe(clock.iso());
    const dispatch = await call(app, 'POST', '/api/quality/notifications/dispatch', { user: QE });
    expect(dispatch.json.data).toMatchObject({ channel: null, attempted: 0, sent: 0, pending: 0 });
    const listed = await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE });
    expect(listed.json.data[0]).toMatchObject({ channel: 'sse', deliveryStatus: 'sent', sentAt: clock.iso() });
  });

  it('清理任务：删除过期幂等键与 30 天前已投递通知（待投递通知保留）；旧库 notifications 表自动迁移补列', async () => {
    const clock = new MutableClock(T0);
    const { service, app } = await createService(clock);
    const nowMs = clock.now().getTime();
    // 过期与未过期幂等键
    service.db.putIdempotency({
      principal_id: QE,
      route: 'POST /x',
      key: 'expired-key',
      request_hash: 'h1',
      response_json: '{}',
      created_at: new Date(nowMs - 48 * 3600_000).toISOString(),
      expires_at: new Date(nowMs - 3600_000).toISOString(),
    });
    service.db.putIdempotency({
      principal_id: QE,
      route: 'POST /x',
      key: 'fresh-key',
      request_hash: 'h2',
      response_json: '{}',
      created_at: clock.iso(),
      expires_at: new Date(nowMs + 3600_000).toISOString(),
    });
    // 旧通知（已投递 / 待投递 / 新通知）
    const oldIso = new Date(nowMs - 40 * 24 * 3600_000).toISOString();
    service.db.insertNotification({
      id: 'NTF-OLD-SENT',
      case_id: 'QE-2025-0318',
      approval_id: 'APR-OLD-1',
      kind: 'reminder_30m',
      due_at: oldIso,
      created_at: oldIso,
      payload_json: '{}',
      channel: 'sse',
      delivery_status: 'sent',
    });
    service.db.insertNotification({
      id: 'NTF-OLD-PENDING',
      case_id: 'QE-2025-0318',
      approval_id: 'APR-OLD-2',
      kind: 'reminder_30m',
      due_at: oldIso,
      created_at: oldIso,
      payload_json: '{}',
      channel: 'webhook',
      delivery_status: 'pending',
    });
    service.db.insertNotification({
      id: 'NTF-RECENT',
      case_id: 'QE-2025-0318',
      approval_id: 'APR-NEW-1',
      kind: 'reminder_5m',
      due_at: clock.iso(),
      created_at: clock.iso(),
      payload_json: '{}',
      channel: 'sse',
      delivery_status: 'sent',
    });

    const cleanup = await call(app, 'POST', '/api/quality/maintenance/cleanup', { user: LEAD });
    expect(cleanup.status).toBe(200);
    expect(cleanup.json.data).toMatchObject({ deletedIdempotencyKeys: 1, deletedNotifications: 1 });
    expect(service.db.getIdempotency(QE, 'POST /x', 'expired-key')).toBeUndefined();
    expect(service.db.getIdempotency(QE, 'POST /x', 'fresh-key')).toBeTruthy();
    const remainingIds = service.db.listNotifications().map((row) => row.id).sort();
    expect(remainingIds).toEqual(['NTF-OLD-PENDING', 'NTF-RECENT']);

    // 旧库迁移：模拟升级前只有旧列结构的 notifications 表
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-mig-'));
    tempDirs.push(dir);
    const legacyPath = join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        due_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE (approval_id, kind)
      );
      INSERT INTO notifications (id, case_id, approval_id, kind, due_at, created_at, payload_json)
      VALUES ('NTF-LEGACY', 'QE-2025-0318', 'APR-1', 'reminder_30m', '${T0}', '${T0}', '{}');
    `);
    legacy.close();
    const migrated = new QualityDatabase(legacyPath);
    const legacyRows = migrated.listNotifications();
    expect(legacyRows).toHaveLength(1);
    expect(legacyRows[0]).toMatchObject({ id: 'NTF-LEGACY', channel: 'sse', delivery_status: 'sent', attempts: 0 });
    expect(migrated.listPendingDeliveries('9999-12-31T00:00:00.000Z')).toEqual([]);
    migrated.close();
  });
});
