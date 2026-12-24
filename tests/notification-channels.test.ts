import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import {
  ImWebhookNotificationChannel,
  SmtpNotificationChannel,
  WebhookNotificationChannel,
  createNotificationChannelFromEnv,
} from '../src/server/notifications';
import type { NotificationView } from '../src/server/workflow-service';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const httpServers: HttpServer[] = [];
const tcpServers: TcpServer[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  while (tcpServers.length > 0) {
    const server = tcpServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (httpServers.length > 0) {
    const server = httpServers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const NOTIFICATION: NotificationView = {
  id: 'NTF-CHANNEL-01',
  caseId: 'QE-2025-0318',
  caseTitle: 'ECU-A21 主板 BGA 虚焊率异常升高',
  approvalId: 'APR-0318-SCP-01',
  approvalKind: 'scope',
  title: '审批调查范围',
  kind: 'reminder_30m',
  minutesBefore: 30,
  dueAt: '2026-12-22T05:30:00.000Z',
  createdAt: '2026-12-22T05:30:00.000Z',
  expiresAt: '2026-12-22T06:00:00.000Z',
  remainingSeconds: 1740,
  message: '「审批调查范围」将在约 29 分钟后到期（14:00，APR-0318-SCP-01）；超时将按 fail-closed 自动拒绝，请尽快处理或重新提交。',
};

interface SmtpOptions {
  user?: string;
  pass?: string;
  rejectRecipients?: string[];
  dataResponse?: number;
}

interface MockSmtp {
  port: number;
  authEvents: Array<{ user: string; pass: string }>;
  from: string[];
  to: string[];
  rawData: string[];
}

/** 最小 SMTP 服务器（明文、AUTH PLAIN/LOGIN、MAIL/RCPT/DATA/QUIT），用于验证真实 nodemailer 客户端行为。 */
function startMockSmtp(options: SmtpOptions = {}): Promise<MockSmtp> {
  const state: MockSmtp = { port: 0, authEvents: [], from: [], to: [], rawData: [] };
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buffer = '';
    let dataMode = false;
    let dataLines: string[] = [];
    let loginStage: 'user' | 'pass' | null = null;
    let loginUser = '';
    const write = (line: string) => socket.write(`${line}\r\n`);
    write('220 mock.local ESMTP QualiSleuth');

    const checkAuth = (user: string, pass: string): void => {
      state.authEvents.push({ user, pass });
      if (options.user && (user !== options.user || pass !== (options.pass ?? ''))) {
        write('535 5.7.8 Authentication credentials invalid');
      } else {
        write('235 2.7.0 Authentication successful');
      }
    };

    const handleLine = (line: string): void => {
      if (dataMode) {
        if (line === '.') {
          dataMode = false;
          state.rawData.push(dataLines.join('\r\n'));
          dataLines = [];
          const status = options.dataResponse ?? 250;
          write(status === 250 ? '250 2.0.0 OK queued' : `${status} 4.3.0 Temporary local problem`);
        } else {
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
        }
        return;
      }
      if (loginStage === 'user') {
        loginUser = Buffer.from(line.trim(), 'base64').toString('utf8');
        loginStage = 'pass';
        write('334 UGFzc3dvcmQ6');
        return;
      }
      if (loginStage === 'pass') {
        const pass = Buffer.from(line.trim(), 'base64').toString('utf8');
        loginStage = null;
        checkAuth(loginUser, pass);
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        write('250-mock.local');
        write('250-AUTH PLAIN LOGIN');
        write('250-SIZE 10485760');
        write('250 8BITMIME');
      } else if (upper.startsWith('HELO')) {
        write('250 mock.local');
      } else if (upper.startsWith('AUTH PLAIN')) {
        const payload = line.slice('AUTH PLAIN'.length).trim();
        if (payload) {
          const parts = Buffer.from(payload, 'base64').toString('utf8').split('\u0000');
          checkAuth(parts[1] ?? '', parts[2] ?? '');
        } else {
          write('334 ');
          socket.once('data', (chunk: Buffer | string) => {
            const response = String(chunk).trim();
            const parts = Buffer.from(response, 'base64').toString('utf8').split('\u0000');
            checkAuth(parts[1] ?? '', parts[2] ?? '');
          });
        }
      } else if (upper.startsWith('AUTH LOGIN')) {
        loginStage = 'user';
        write('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM:')) {
        state.from.push(/<([^>]*)>/.exec(line)?.[1] ?? '');
        write('250 2.1.0 OK');
      } else if (upper.startsWith('RCPT TO:')) {
        const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if ((options.rejectRecipients ?? []).includes(address)) {
          write('550 5.1.1 User unknown');
        } else {
          state.to.push(address);
          write('250 2.1.5 OK');
        }
      } else if (upper === 'DATA') {
        dataMode = true;
        dataLines = [];
        write('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper === 'QUIT') {
        write('221 2.0.0 Bye');
        socket.end();
      } else if (upper === 'RSET' || upper === 'NOOP') {
        write('250 OK');
      } else {
        write('502 Command not implemented');
      }
    };

    socket.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleLine(line);
        index = buffer.indexOf('\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
  tcpServers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        state.port = address.port;
        resolve(state);
      }
    });
  });
}

function startCaptureServer(
  handler: (req: { headers: Record<string, string | string[] | undefined>; rawBody: string; body: any; url: string }) => {
    status: number;
    body: unknown;
  },
): Promise<{ url: string; requests: Array<{ headers: Record<string, string | string[] | undefined>; rawBody: string; body: any; url: string }> }> {
  const requests: Array<{ headers: Record<string, string | string[] | undefined>; rawBody: string; body: any; url: string }> = [];
  return new Promise((resolve) => {
    const server = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = null;
      }
      const captured = { headers: req.headers, rawBody, body, url: req.url ?? '' };
      requests.push(captured);
      const result = handler(captured);
      res.statusCode = result.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body ?? {}));
    });
    httpServers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve({ url: `http://127.0.0.1:${address.port}/hook`, requests });
    });
  });
}

describe('C4 通知通道扩展：SMTP 邮件（nodemailer）+ 企业 IM 群机器人（企微 / 钉钉加签 / 飞书加签）+ 工厂配置', () => {
  it('SmtpNotificationChannel：真实 SMTP 协议投递成功（AUTH、信封、收件人域名映射、主题 / X-Notification-Id）；4xx 临时失败可重试、5xx / 认证失败不可重试', async () => {
    const mail = await startMockSmtp({ user: 'mailer', pass: 's3cret' });
    const channel = new SmtpNotificationChannel({
      host: '127.0.0.1',
      port: mail.port,
      secure: false,
      user: 'mailer',
      pass: 's3cret',
      from: 'qualisleuth@corp.example',
      recipientDomain: 'corp.example',
    });
    const result = await channel.deliver(
      NOTIFICATION,
      ['u-chen-siyuan@qualisleuth.example', 'u-supervisor@qualisleuth.example'],
      1,
    );
    expect(result).toEqual({ ok: true });
    expect(mail.authEvents).toContainEqual({ user: 'mailer', pass: 's3cret' });
    expect(mail.from).toEqual(['qualisleuth@corp.example']);
    expect(mail.to).toEqual(['u-chen-siyuan@corp.example', 'u-supervisor@corp.example']);
    expect(mail.rawData).toHaveLength(1);
    const raw = mail.rawData[0]!.toLowerCase();
    expect(raw).toContain('x-notification-id: ntf-channel-01');
    expect(raw).toContain('x-notification-kind: reminder_30m');
    expect(raw).toContain('to: u-chen-siyuan@corp.example, u-supervisor@corp.example');

    // 认证失败（535）→ 不可重试
    const badAuth = await new SmtpNotificationChannel({
      host: '127.0.0.1',
      port: mail.port,
      secure: false,
      user: 'mailer',
      pass: 'wrong-password',
      from: 'qualisleuth@corp.example',
    }).deliver(NOTIFICATION, ['u-chen-siyuan@qualisleuth.example'], 1);
    expect(badAuth.ok).toBe(false);
    expect(badAuth.retryable).toBe(false);
    expect(badAuth.error).toContain('535');

    // 收件人被拒（550）→ 不可重试
    const rejecting = await startMockSmtp({ user: 'mailer', pass: 's3cret', rejectRecipients: ['blocked@corp.example'] });
    const rejected = await new SmtpNotificationChannel({
      host: '127.0.0.1',
      port: rejecting.port,
      secure: false,
      user: 'mailer',
      pass: 's3cret',
      recipientDomain: 'corp.example',
    }).deliver(NOTIFICATION, ['blocked@qualisleuth.example'], 1);
    expect(rejected.ok).toBe(false);
    expect(rejected.retryable).toBe(false);
    expect(rejected.error).toContain('550');

    // DATA 阶段 451 临时失败 → 可重试
    const flaky = await startMockSmtp({ user: 'mailer', pass: 's3cret', dataResponse: 451 });
    const transient = await new SmtpNotificationChannel({
      host: '127.0.0.1',
      port: flaky.port,
      secure: false,
      user: 'mailer',
      pass: 's3cret',
    }).deliver(NOTIFICATION, ['u-chen-siyuan@qualisleuth.example'], 1);
    expect(transient.ok).toBe(false);
    expect(transient.retryable).toBe(true);
    expect(transient.error).toContain('451');

    // 无收件人 / 连接拒绝
    const noRecipients = await channel.deliver(NOTIFICATION, [], 1);
    expect(noRecipients).toMatchObject({ ok: false, retryable: false });
    const refused = await new SmtpNotificationChannel({ host: '127.0.0.1', port: 1, timeoutMs: 800 }).deliver(
      NOTIFICATION,
      ['u-chen-siyuan@qualisleuth.example'],
      1,
    );
    expect(refused.ok).toBe(false);
    expect(refused.retryable).toBe(true);
  }, 30_000);

  it('SmtpNotificationChannel 接入 Outbox 状态机：SLA 提醒 → pending → deliverNotifications 经 SMTP 投递 → sent（attempts=1）', async () => {
    const mail = await startMockSmtp({ user: 'mailer', pass: 's3cret' });
    const clock = new MutableClock(T0);
    const service = await QualityWorkflowService.create({
      dbPath: ':memory:',
      tracePath: null,
      now: clock.now,
      notificationChannel: new SmtpNotificationChannel({
        host: '127.0.0.1',
        port: mail.port,
        secure: false,
        user: 'mailer',
        pass: 's3cret',
        from: 'qualisleuth@corp.example',
        recipientDomain: 'corp.example',
      }),
    });
    // T0 = 03:00Z；0318 范围审批 06:00Z 到期；推进到 05:31Z 进入 T-30m 窗口
    clock.advanceSeconds(2 * 3600 + 31 * 60);
    const sla = await service.processSla();
    expect(sla.data.created).toHaveLength(1);
    expect(sla.data.created[0]).toMatchObject({ channel: 'smtp', deliveryStatus: 'pending', attempts: 0 });
    const dispatch = await service.deliverNotifications();
    expect(dispatch.data).toMatchObject({ channel: 'smtp', attempted: 1, sent: 1, failed: 0, scheduled: 0 });
    const row = service.listNotifications('QE-2025-0318')[0]!;
    expect(row).toMatchObject({ channel: 'smtp', deliveryStatus: 'sent', attempts: 1, sentAt: clock.iso(), lastError: null });
    expect(mail.to).toEqual([
      'u-chen-siyuan@corp.example',
      'u-lin-hao@corp.example',
      'u-supervisor@corp.example',
      'u-zhou-lan@corp.example',
    ]);
    expect(mail.rawData[0]!.toLowerCase()).toContain('x-notification-id:');
  }, 30_000);

  it('ImWebhookNotificationChannel：企微 markdown、钉钉加签 URL + markdown、飞书加签 text；业务 errcode / HTTP 5xx / 400 / 非 JSON 分类', async () => {
    const fixedNowMs = 1_800_000_000_000;
    const fixedSec = Math.floor(fixedNowMs / 1000);

    // 企业微信
    const wecom = await startCaptureServer(() => ({ status: 200, body: { errcode: 0, errmsg: 'ok' } }));
    const wecomChannel = new ImWebhookNotificationChannel({ provider: 'wecom', url: wecom.url, nowMs: () => fixedNowMs });
    expect(wecomChannel.name).toBe('wecom');
    expect(await wecomChannel.deliver(NOTIFICATION, ['u-chen-siyuan@qualisleuth.example'], 1)).toEqual({ ok: true });
    expect(wecom.requests).toHaveLength(1);
    expect(wecom.requests[0]!.body.msgtype).toBe('markdown');
    expect(wecom.requests[0]!.body.markdown.content).toContain('审批调查范围');
    expect(wecom.requests[0]!.body.markdown.content).toContain('APR-0318-SCP-01');
    expect(wecom.requests[0]!.body.markdown.content).toContain('u-chen-siyuan@qualisleuth.example');
    expect(wecom.requests[0]!.body.markdown.content).toContain('约 29 分钟');

    // 企业微信业务错误（errcode≠0）
    const wecomBad = await startCaptureServer(() => ({ status: 200, body: { errcode: 93000, errmsg: 'invalid webhook url' } }));
    const badBiz = await new ImWebhookNotificationChannel({ provider: 'wecom', url: wecomBad.url }).deliver(NOTIFICATION, ['a'], 1);
    expect(badBiz.ok).toBe(false);
    expect(badBiz.retryable).toBe(false);
    expect(badBiz.error).toContain('93000');

    // 钉钉加签（timestamp 毫秒 + HMAC-SHA256(secret, `${ts}\n${secret}`) → base64 → URL encode）
    const ding = await startCaptureServer(() => ({ status: 200, body: { errcode: 0, errmsg: 'ok' } }));
    const dingSecret = 'SECdingtalk-secret';
    const dingChannel = new ImWebhookNotificationChannel({
      provider: 'dingtalk',
      url: `${ding.url}?access_token=abc`,
      secret: dingSecret,
      nowMs: () => fixedNowMs,
    });
    expect(await dingChannel.deliver(NOTIFICATION, ['u-chen-siyuan@qualisleuth.example'], 2)).toEqual({ ok: true });
    const dingUrl = new URL(ding.requests[0]!.url, 'http://localhost');
    expect(ding.requests[0]!.url).toContain('/hook?access_token=abc&');
    expect(dingUrl.searchParams.get('timestamp')).toBe(String(fixedNowMs));
    const expectedDingSign = createHmac('sha256', dingSecret)
      .update(`${fixedNowMs}\n${dingSecret}`)
      .digest('base64');
    expect(dingUrl.searchParams.get('sign')).toBe(expectedDingSign);
    expect(ding.requests[0]!.body).toMatchObject({
      msgtype: 'markdown',
      markdown: { title: 'QualiSleuth 审批到期提醒：审批调查范围' },
    });
    expect(ding.requests[0]!.body.markdown.text).toContain('第 2 次投递');

    // 钉钉业务错误
    const dingBad = await startCaptureServer(() => ({ status: 200, body: { errcode: 310000, errmsg: 'sign not match' } }));
    const dingFail = await new ImWebhookNotificationChannel({ provider: 'dingtalk', url: dingBad.url, secret: 'x' }).deliver(NOTIFICATION, ['a'], 1);
    expect(dingFail).toMatchObject({ ok: false, retryable: false });
    expect(dingFail.error).toContain('310000');

    // 飞书加签（timestamp 秒 + HMAC-SHA256(key=`${ts}\n${secret}`, msg='') → base64）
    const feishu = await startCaptureServer(() => ({ status: 200, body: { code: 0, msg: 'success' } }));
    const feishuSecret = 'feishu-secret';
    const feishuChannel = new ImWebhookNotificationChannel({
      provider: 'feishu',
      url: feishu.url,
      secret: feishuSecret,
      nowMs: () => fixedNowMs,
    });
    expect(await feishuChannel.deliver(NOTIFICATION, ['u-chen-siyuan@qualisleuth.example'], 1)).toEqual({ ok: true });
    expect(feishu.requests[0]!.body).toMatchObject({
      msg_type: 'text',
      timestamp: String(fixedSec),
    });
    const expectedFeishuSign = createHmac('sha256', `${fixedSec}\n${feishuSecret}`).update('').digest('base64');
    expect(feishu.requests[0]!.body.sign).toBe(expectedFeishuSign);
    expect(feishu.requests[0]!.body.content.text).toContain('审批调查范围');
    expect(feishu.requests[0]!.body.content.text).toContain('u-chen-siyuan@qualisleuth.example');

    // 飞书旧版 StatusCode 兼容 & 业务错误
    const feishuLegacy = await startCaptureServer(() => ({ status: 200, body: { StatusCode: 0, StatusMessage: 'success' } }));
    expect(await new ImWebhookNotificationChannel({ provider: 'feishu', url: feishuLegacy.url }).deliver(NOTIFICATION, ['a'], 1)).toEqual({ ok: true });
    const feishuBad = await startCaptureServer(() => ({ status: 200, body: { code: 19001, msg: 'sign match fail' } }));
    const feishuFail = await new ImWebhookNotificationChannel({ provider: 'feishu', url: feishuBad.url, secret: 'x' }).deliver(NOTIFICATION, ['a'], 1);
    expect(feishuFail).toMatchObject({ ok: false, retryable: false });
    expect(feishuFail.error).toContain('19001');

    // HTTP 5xx / 400 / 非 JSON 200
    const serverError = await startCaptureServer(() => ({ status: 503, body: { error: 'busy' } }));
    const retry = await new ImWebhookNotificationChannel({ provider: 'wecom', url: serverError.url }).deliver(NOTIFICATION, ['a'], 1);
    expect(retry).toMatchObject({ ok: false, retryable: true });
    const badRequest = await startCaptureServer(() => ({ status: 400, body: { error: 'bad' } }));
    expect(await new ImWebhookNotificationChannel({ provider: 'wecom', url: badRequest.url }).deliver(NOTIFICATION, ['a'], 1)).toMatchObject({
      ok: false,
      retryable: false,
    });
    const nonJson = await startCaptureServer(() => ({ status: 200, body: 'ok-plain-text' }));
    expect(await new ImWebhookNotificationChannel({ provider: 'wecom', url: nonJson.url }).deliver(NOTIFICATION, ['a'], 1)).toMatchObject({
      ok: false,
      retryable: false,
    });

    // 构造参数校验
    expect(() => new ImWebhookNotificationChannel({ provider: 'wecom', url: 'ftp://bad' })).toThrow(/http/);
    expect(() => new SmtpNotificationChannel({ host: '' })).toThrow(/SMTP host/);
  });

  it('createNotificationChannelFromEnv：通道选择（webhook / smtp / wecom / dingtalk / feishu / none）与配置校验', () => {
    expect(createNotificationChannelFromEnv({})).toBeNull();
    expect(createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'none' })).toBeNull();
    expect(createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'sse' })).toBeNull();
    expect(() => createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'pigeon' })).toThrow(/未知 NOTIFY_CHANNEL/);

    // 兼容旧行为：仅 NOTIFY_WEBHOOK_URL → Webhook
    const hook = createNotificationChannelFromEnv({ NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/notify', NOTIFY_WEBHOOK_TOKEN: 't' });
    expect(hook).toBeInstanceOf(WebhookNotificationChannel);
    expect(hook?.name).toBe('webhook');
    expect(() => createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'webhook' })).toThrow(/NOTIFY_WEBHOOK_URL/);

    // SMTP：显式与推断（NOTIFY_SMTP_HOST / SMTP_HOST），端口与 secure 默认值
    expect(() => createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'smtp' })).toThrow(/NOTIFY_SMTP_HOST/);
    const smtp = createNotificationChannelFromEnv({
      NOTIFY_CHANNEL: 'smtp',
      NOTIFY_SMTP_HOST: 'smtp.corp.example',
      NOTIFY_SMTP_PORT: '465',
      NOTIFY_SMTP_USER: 'bot',
      NOTIFY_SMTP_PASS: 'p',
      NOTIFY_SMTP_FROM: 'quality-bot@corp.example',
      NOTIFY_SMTP_RECIPIENT_DOMAIN: 'corp.example',
    });
    expect(smtp).toBeInstanceOf(SmtpNotificationChannel);
    expect(smtp?.name).toBe('smtp');
    const smtpInferred = createNotificationChannelFromEnv({ SMTP_HOST: 'relay.corp.example', SMTP_PORT: '2525' });
    expect(smtpInferred).toBeInstanceOf(SmtpNotificationChannel);

    // IM：显式通道、推断与缺配置报错
    const wecom = createNotificationChannelFromEnv({
      NOTIFY_CHANNEL: 'wecom',
      NOTIFY_WECOM_WEBHOOK_URL: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k',
    });
    expect(wecom).toBeInstanceOf(ImWebhookNotificationChannel);
    expect(wecom?.name).toBe('wecom');
    const ding = createNotificationChannelFromEnv({
      NOTIFY_CHANNEL: 'dingtalk',
      NOTIFY_IM_WEBHOOK_URL: 'https://oapi.dingtalk.com/robot/send?access_token=t',
      NOTIFY_IM_SECRET: 'SECxyz',
    });
    expect(ding?.name).toBe('dingtalk');
    const feishuInferred = createNotificationChannelFromEnv({
      NOTIFY_IM_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
      NOTIFY_IM_PROVIDER: 'feishu',
    });
    expect(feishuInferred?.name).toBe('feishu');
    expect(() => createNotificationChannelFromEnv({ NOTIFY_CHANNEL: 'dingtalk' })).toThrow(/NOTIFY_IM_WEBHOOK_URL/);
    expect(() =>
      createNotificationChannelFromEnv({ NOTIFY_IM_WEBHOOK_URL: 'https://open.feishu.cn/hook/abc' }),
    ).toThrow(/无法确定通知通道/);
  });
});
