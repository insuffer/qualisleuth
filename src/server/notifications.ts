/**
 * src/server/notifications.ts
 *
 * SLA 提醒的外部投递通道（Outbox 模式）：
 * - SSE 实时提醒始终由 WorkflowService 广播；本文件提供可选的外部通道：
 *   - generic Webhook（Bearer Token / HMAC-SHA256 签名）→ 企业通知网关；
 *   - SMTP 邮件（nodemailer，可接企业邮件中继；收件人来自审批角色组解析快照）；
 *   - 企业 IM 群机器人：企微（wecom）/ 钉钉（dingtalk，加签）/ 飞书（feishu，加签）；
 * - 投递失败按次数退避重试，最终失败保留 last_error 供审计（状态机在 WorkflowService）；
 * - 通道地址、令牌、SMTP 密码只来自 Host 环境变量，绝不进入 Trace / 响应。
 */
import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type { Principal, RoleCode } from '../../shared/quality-contract';
import { DEMO_USER_LIST } from './auth';
import type { NotificationView } from './workflow-service';

export const NOTIFICATION_MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;

export function notificationRetryDelayMs(attempt: number): number {
  const index = Math.min(Math.max(attempt - 1, 0), RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[index]!;
}

export interface NotificationDeliveryResult {
  ok: boolean;
  retryable?: boolean;
  error?: string;
}

export interface NotificationChannel {
  readonly name: string;
  deliver(notification: NotificationView, recipients: string[], attempt: number): Promise<NotificationDeliveryResult>;
}

export interface WebhookChannelOptions {
  url: string;
  token?: string;
  hmacSecret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class WebhookNotificationChannel implements NotificationChannel {
  readonly name = 'webhook';
  private readonly url: string;
  private readonly token: string | undefined;
  private readonly hmacSecret: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WebhookChannelOptions) {
    if (!/^https?:\/\//i.test(options.url)) {
      throw new Error('WebhookNotificationChannel 需要 http(s):// 开头的 URL。');
    }
    this.url = options.url;
    this.token = options.token;
    this.hmacSecret = options.hmacSecret;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async deliver(notification: NotificationView, recipients: string[], attempt: number): Promise<NotificationDeliveryResult> {
    const body = JSON.stringify({
      event: 'approval_reminder',
      attempt,
      recipients,
      notification,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Notification-Id': notification.id,
      'X-Notification-Kind': notification.kind,
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.hmacSecret) {
      headers['X-Signature'] = `sha256=${createHmac('sha256', this.hmacSecret).update(body).digest('hex')}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      if (response.ok) return { ok: true };
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      const retryable = response.status === 429 || response.status >= 500;
      return {
        ok: false,
        retryable,
        error: `HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      };
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        retryable: true,
        error: aborted
          ? `Webhook 超时（${this.timeoutMs}ms）`
          : `Webhook 网络错误：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ------------------------------------------------------------------ */
/* SMTP 邮件通道（nodemailer）                                          */
/* ------------------------------------------------------------------ */

export interface SmtpChannelOptions {
  host: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from?: string;
  /** 覆盖收件人域名（如 `corp.example.com`）；省略时使用收件人快照地址（演示目录为 `@qualisleuth.example`）。 */
  recipientDomain?: string;
  timeoutMs?: number;
}

export class SmtpNotificationChannel implements NotificationChannel {
  readonly name = 'smtp';
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly user: string | undefined;
  private readonly pass: string | undefined;
  private readonly from: string;
  private readonly recipientDomain: string | undefined;
  private readonly timeoutMs: number;
  private transporter: Transporter | null = null;

  constructor(options: SmtpChannelOptions) {
    if (!options.host || !options.host.trim()) {
      throw new Error('SmtpNotificationChannel 需要 SMTP host。');
    }
    this.host = options.host.trim();
    this.port = options.port && options.port > 0 ? options.port : 587;
    this.secure = options.secure ?? this.port === 465;
    this.user = options.user;
    this.pass = options.pass;
    this.from = options.from?.trim() || this.user || 'qualisleuth@localhost';
    this.recipientDomain = options.recipientDomain?.trim() || undefined;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
  }

  private getTransporter(): Transporter {
    if (!this.transporter) {
      this.transporter = nodemailer.createTransport({
        host: this.host,
        port: this.port,
        secure: this.secure,
        ...(this.user ? { auth: { user: this.user, pass: this.pass ?? '' } } : {}),
        connectionTimeout: this.timeoutMs,
        greetingTimeout: this.timeoutMs,
        socketTimeout: this.timeoutMs,
      });
    }
    return this.transporter;
  }

  private mapRecipient(recipient: string): string {
    if (!this.recipientDomain) return recipient;
    const local = recipient.includes('@') ? recipient.slice(0, recipient.indexOf('@')) : recipient;
    return `${local}@${this.recipientDomain}`;
  }

  async deliver(notification: NotificationView, recipients: string[], attempt: number): Promise<NotificationDeliveryResult> {
    if (recipients.length === 0) {
      return { ok: false, retryable: false, error: 'SMTP 提醒未解析到收件人地址。' };
    }
    const to = recipients.map((recipient) => this.mapRecipient(recipient));
    const minutes = Math.max(1, Math.round(notification.remainingSeconds / 60));
    const text = [
      'QualiSleuth 审批到期提醒',
      '',
      `审批：${notification.title}（${notification.approvalId}）`,
      `案件：${notification.caseId} · ${notification.caseTitle}`,
      `类型：${notification.approvalKind} · 提醒阈值 T-${notification.minutesBefore}m（第 ${attempt} 次投递）`,
      `到期：${notification.expiresAt}（剩余约 ${minutes} 分钟）`,
      '',
      notification.message,
      '',
      '超时将按 fail-closed 自动拒绝；请登录 QualiSleuth 处理或重新提交审批。',
      `通知编号：${notification.id}`,
    ].join('\n');
    try {
      const info = await this.getTransporter().sendMail({
        from: this.from,
        to: to.join(', '),
        subject: `[QualiSleuth] 审批到期提醒 T-${notification.minutesBefore}m：${notification.title}`,
        text,
        headers: {
          'X-Notification-Id': notification.id,
          'X-Notification-Kind': notification.kind,
          'X-Auto-Response-Suppress': 'OOF',
        },
      });
      const rejected = Array.isArray(info.rejected) ? info.rejected : [];
      if (rejected.length > 0) {
        return { ok: false, retryable: false, error: `SMTP 部分收件人被拒绝：${rejected.join(', ')}` };
      }
      return { ok: true };
    } catch (error) {
      const mailError = error as { code?: string; responseCode?: number; message?: string };
      const status = typeof mailError.responseCode === 'number' ? mailError.responseCode : undefined;
      // SMTP 4xx 为临时失败（可重试）；5xx 与认证 / 信封错误为永久失败。
      const retryable =
        status !== undefined
          ? status >= 400 && status < 500
          : !['EAUTH', 'EENVELOPE'].includes(mailError.code ?? '');
      const message = mailError.message ?? String(error);
      return {
        ok: false,
        retryable,
        error: `SMTP 投递失败${status ? `（${status}）` : mailError.code ? `（${mailError.code}）` : ''}：${message}`.slice(0, 300),
      };
    }
  }
}

/* ------------------------------------------------------------------ */
/* 企业 IM 群机器人通道（企微 / 钉钉 / 飞书）                            */
/* ------------------------------------------------------------------ */

export type ImProvider = 'wecom' | 'dingtalk' | 'feishu';

export interface ImWebhookChannelOptions {
  provider: ImProvider;
  url: string;
  secret?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

function reminderMarkdownLines(notification: NotificationView, attempt: number): string[] {
  const minutes = Math.max(1, Math.round(notification.remainingSeconds / 60));
  return [
    `**QualiSleuth 审批到期提醒**（T-${notification.minutesBefore}m · 第 ${attempt} 次投递）`,
    `> 审批：${notification.title}（${notification.approvalId}）`,
    `> 案件：${notification.caseId} · ${notification.caseTitle}`,
    `> 到期：${notification.expiresAt}（剩余约 ${minutes} 分钟）`,
    `> ${notification.message}`,
  ];
}

export class ImWebhookNotificationChannel implements NotificationChannel {
  readonly name: ImProvider;
  private readonly provider: ImProvider;
  private readonly url: string;
  private readonly secret: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(options: ImWebhookChannelOptions) {
    if (!/^https?:\/\//i.test(options.url)) {
      throw new Error('ImWebhookNotificationChannel 需要 http(s):// 开头的 Webhook URL。');
    }
    this.provider = options.provider;
    this.name = options.provider;
    this.url = options.url;
    this.secret = options.secret;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private buildRequest(notification: NotificationView, recipients: string[], attempt: number): { url: string; body: unknown } {
    const nowMs = this.nowMs();
    const lines = reminderMarkdownLines(notification, attempt);
    const recipientText = recipients.length > 0 ? `\n> 接收人：${recipients.join('、')}` : '';
    if (this.provider === 'wecom') {
      return {
        url: this.url,
        body: { msgtype: 'markdown', markdown: { content: [...lines, recipientText.trim()].filter(Boolean).join('\n') } },
      };
    }
    if (this.provider === 'dingtalk') {
      let targetUrl = this.url;
      if (this.secret) {
        const timestamp = String(nowMs);
        const sign = encodeURIComponent(
          createHmac('sha256', this.secret).update(`${timestamp}\n${this.secret}`).digest('base64'),
        );
        targetUrl += `${targetUrl.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${sign}`;
      }
      return {
        url: targetUrl,
        body: {
          msgtype: 'markdown',
          markdown: {
            title: `QualiSleuth 审批到期提醒：${notification.title}`,
            text: [...lines, recipientText.trim()].filter(Boolean).join('\n'),
          },
        },
      };
    }
    // feishu：自定义机器人加签（timestamp 秒 + stringToSign 作 HMAC key，消息为空串）
    const timestampSec = Math.floor(nowMs / 1000);
    const sign = this.secret
      ? createHmac('sha256', `${timestampSec}\n${this.secret}`).update('').digest('base64')
      : undefined;
    return {
      url: this.url,
      body: {
        msg_type: 'text',
        content: {
          text: [
            `QualiSleuth 审批到期提醒（T-${notification.minutesBefore}m）`,
            `审批：${notification.title}（${notification.approvalId}）`,
            `案件：${notification.caseId} · ${notification.caseTitle}`,
            `到期：${notification.expiresAt}（剩余约 ${Math.max(1, Math.round(notification.remainingSeconds / 60))} 分钟）`,
            notification.message,
            ...(recipients.length > 0 ? [`接收人：${recipients.join('、')}`] : []),
          ].join('\n'),
        },
        ...(sign ? { timestamp: String(timestampSec), sign } : {}),
      },
    };
  }

  async deliver(notification: NotificationView, recipients: string[], attempt: number): Promise<NotificationDeliveryResult> {
    const request = this.buildRequest(notification, recipients, attempt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
        body: JSON.stringify(request.body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        return {
          ok: false,
          retryable: response.status === 429 || response.status >= 500,
          error: `${this.provider} HTTP ${response.status}${detail ? `：${detail}` : ''}`,
        };
      }
      let payload: Record<string, unknown>;
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        return { ok: false, retryable: false, error: `${this.provider} Webhook 返回非 JSON 响应。` };
      }
      const errCode =
        typeof payload.errcode === 'number'
          ? payload.errcode
          : typeof payload.code === 'number'
            ? payload.code
            : typeof payload.StatusCode === 'number'
              ? payload.StatusCode
              : 0;
      if (errCode !== 0) {
        const detail = String(payload.errmsg ?? payload.msg ?? payload.StatusMessage ?? '').slice(0, 160);
        return {
          ok: false,
          retryable: false,
          error: `${this.provider} 业务错误 errcode=${errCode}${detail ? `：${detail}` : ''}`,
        };
      }
      return { ok: true };
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        retryable: true,
        error: aborted
          ? `${this.provider} 超时（${this.timeoutMs}ms）`
          : `${this.provider} 网络错误：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 环境变量工厂                                                         */
/* ------------------------------------------------------------------ */

const KNOWN_CHANNELS = new Set(['webhook', 'smtp', 'wecom', 'dingtalk', 'feishu', 'sse', 'none']);

function booleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 按环境变量创建外部投递通道（单通道；未配置返回 null → 仅 SSE + Outbox 审计）：
 * - `NOTIFY_CHANNEL=webhook` 或仅配置 `NOTIFY_WEBHOOK_URL`：通用 Webhook（Bearer Token / HMAC-SHA256）；
 * - `NOTIFY_CHANNEL=smtp` 或仅配置 `NOTIFY_SMTP_HOST` / `SMTP_HOST`：SMTP 邮件；
 *   `NOTIFY_SMTP_PORT`（默认 587）、`NOTIFY_SMTP_SECURE`（默认端口 465 为 true）、`NOTIFY_SMTP_USER` / `NOTIFY_SMTP_PASS`、
 *   `NOTIFY_SMTP_FROM`、`NOTIFY_SMTP_RECIPIENT_DOMAIN`（演示目录地址 `@qualisleuth.example` 可重写为企业域）；
 * - `NOTIFY_CHANNEL=wecom|dingtalk|feishu`（或 `NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER`）：IM 群机器人，
 *   URL 取 `NOTIFY_IM_WEBHOOK_URL` 或 `NOTIFY_<CHANNEL>_WEBHOOK_URL`，签名密钥取 `NOTIFY_IM_SECRET` 或 `NOTIFY_<CHANNEL>_SECRET`；
 * - `NOTIFY_CHANNEL=sse|none`：强制不启用外部通道（仅 SSE）。
 */
export function createNotificationChannelFromEnv(
  env: Record<string, string | undefined> = process.env,
): NotificationChannel | null {
  const explicit = env.NOTIFY_CHANNEL?.trim().toLowerCase();
  if (explicit && !KNOWN_CHANNELS.has(explicit)) {
    throw new Error(
      `未知 NOTIFY_CHANNEL=${explicit}；可选 webhook / smtp / wecom / dingtalk / feishu / sse / none。`,
    );
  }
  if (explicit === 'sse' || explicit === 'none') return null;

  let channel = explicit;
  if (!channel) {
    if (env.NOTIFY_WEBHOOK_URL?.trim()) channel = 'webhook';
    else if (env.NOTIFY_SMTP_HOST?.trim() || env.SMTP_HOST?.trim()) channel = 'smtp';
    else if (env.NOTIFY_IM_WEBHOOK_URL?.trim()) {
      channel = env.NOTIFY_IM_PROVIDER?.trim().toLowerCase();
      if (!channel) {
        throw new Error(
          '无法确定通知通道：已配置 NOTIFY_IM_WEBHOOK_URL 但缺少 NOTIFY_IM_PROVIDER（wecom / dingtalk / feishu），或请显式设置 NOTIFY_CHANNEL。',
        );
      }
    }
  }
  if (!channel) return null;

  if (channel === 'webhook') {
    const url = env.NOTIFY_WEBHOOK_URL?.trim();
    if (!url) throw new Error('NOTIFY_CHANNEL=webhook 需要配置 NOTIFY_WEBHOOK_URL。');
    return new WebhookNotificationChannel({
      url,
      token: env.NOTIFY_WEBHOOK_TOKEN?.trim() || undefined,
      hmacSecret: env.NOTIFY_WEBHOOK_SECRET?.trim() || undefined,
      timeoutMs: positiveNumber(env.NOTIFY_WEBHOOK_TIMEOUT_MS, 5_000),
    });
  }

  if (channel === 'smtp') {
    const host = (env.NOTIFY_SMTP_HOST ?? env.SMTP_HOST)?.trim();
    if (!host) throw new Error('NOTIFY_CHANNEL=smtp 需要配置 NOTIFY_SMTP_HOST（或 SMTP_HOST）。');
    const port = Math.floor(positiveNumber(env.NOTIFY_SMTP_PORT ?? env.SMTP_PORT, 587));
    const secureRaw = booleanEnv(env.NOTIFY_SMTP_SECURE ?? env.SMTP_SECURE);
    const user = (env.NOTIFY_SMTP_USER ?? env.SMTP_USER)?.trim() || undefined;
    const pass = env.NOTIFY_SMTP_PASS ?? env.SMTP_PASS;
    return new SmtpNotificationChannel({
      host,
      port,
      secure: secureRaw ?? port === 465,
      ...(user ? { user } : {}),
      ...(pass ? { pass } : {}),
      from: env.NOTIFY_SMTP_FROM?.trim() || user || 'qualisleuth@localhost',
      recipientDomain: env.NOTIFY_SMTP_RECIPIENT_DOMAIN?.trim() || undefined,
      timeoutMs: positiveNumber(env.NOTIFY_SMTP_TIMEOUT_MS, 10_000),
    });
  }

  if (channel === 'wecom' || channel === 'dingtalk' || channel === 'feishu') {
    const prefix = `NOTIFY_${channel.toUpperCase()}`;
    const url = env.NOTIFY_IM_WEBHOOK_URL?.trim() || env[`${prefix}_WEBHOOK_URL`]?.trim();
    if (!url) {
      throw new Error(`NOTIFY_CHANNEL=${channel} 需要配置 NOTIFY_IM_WEBHOOK_URL 或 ${prefix}_WEBHOOK_URL。`);
    }
    const secret = env.NOTIFY_IM_SECRET?.trim() || env[`${prefix}_SECRET`]?.trim() || undefined;
    return new ImWebhookNotificationChannel({
      provider: channel,
      url,
      ...(secret ? { secret } : {}),
      timeoutMs: positiveNumber(env.NOTIFY_IM_TIMEOUT_MS, 5_000),
    });
  }

  throw new Error(
    `无法确定通知通道（NOTIFY_CHANNEL=${channel}）；请显式设置 NOTIFY_CHANNEL 为 webhook / smtp / wecom / dingtalk / feishu。`,
  );
}

/**
 * 解析提醒收件人：审批责任矩阵中的角色组 → 目录中匹配角色的用户。
 * 演示环境使用 DEMO_USER_LIST 的 `<userId>@qualisleuth.example` 占位地址；生产替换为 IdP / 联系人目录。
 */
export function resolveReminderRecipients(
  requiredApproverGroups: ReadonlyArray<ReadonlyArray<RoleCode>>,
  users: ReadonlyArray<Principal> = DEMO_USER_LIST,
): string[] {
  const ids = new Set<string>();
  for (const group of requiredApproverGroups) {
    for (const user of users) {
      if (user.roles.some((role) => group.includes(role))) ids.add(user.userId);
    }
  }
  return [...ids].sort().map((userId) => `${userId}@qualisleuth.example`);
}
