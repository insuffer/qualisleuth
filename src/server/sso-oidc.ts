/**
 * src/server/sso-oidc.ts
 *
 * OIDC 授权码登录（QualiRoot SSO 网关 / 标准 OIDC IdP）辅助：
 * - state：无状态 HMAC 签名 + 过期时间 + 双提交 Cookie（多实例可共享 clientSecret 校验，不依赖内存状态）；
 * - 授权跳转 URL 构造、Token 端点授权码交换（client_secret_post）；
 * - 不透明会话 Cookie（ql_sso_session）与 state Cookie 的 HttpOnly 属性由调用方设置。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { SSO_SESSION_COOKIE, SSO_STATE_COOKIE, type OidcLoginConfig } from './auth';

export const SSO_STATE_TTL_SEC = 600;
export const OIDC_DEFAULT_SCOPES = 'openid profile';

export class OidcExchangeError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'OidcExchangeError';
    this.httpStatus = httpStatus;
  }
}

function signStatePayload(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** 生成无状态 state：`<nonce>.<expMs>.<hmac>`；配合 HttpOnly 双提交 Cookie 防 CSRF。 */
export function createOidcState(secret: string, nowMs: number, ttlSec = SSO_STATE_TTL_SEC): string {
  const nonce = randomBytes(16).toString('base64url');
  const exp = nowMs + Math.max(30, ttlSec) * 1000;
  const payload = `${nonce}.${exp}`;
  return `${payload}.${signStatePayload(payload, secret)}`;
}

export function verifyOidcState(state: string, secret: string, nowMs: number): boolean {
  const parts = state.split('.');
  if (parts.length !== 3) return false;
  const [nonce, expRaw, signature] = parts;
  if (!nonce || !expRaw || !signature) return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= nowMs) return false;
  const expected = signStatePayload(`${nonce}.${expRaw}`, secret);
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer);
}

export function buildOidcAuthorizeUrl(oidc: OidcLoginConfig, redirectUri: string, state: string): string {
  const url = new URL(oidc.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', oidc.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', oidc.scopes ?? OIDC_DEFAULT_SCOPES);
  url.searchParams.set('state', state);
  return url.toString();
}

export interface OidcTokenResponse {
  idToken: string;
  accessToken?: string;
  tokenType?: string;
  expiresIn?: number;
}

export async function exchangeOidcCode(
  oidc: OidcLoginConfig,
  code: string,
  redirectUri: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<OidcTokenResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: oidc.clientId,
    ...(oidc.clientSecret ? { client_secret: oidc.clientSecret } : {}),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(oidc.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    throw new OidcExchangeError(
      aborted
        ? `SSO Token 端点请求超时（${timeoutMs}ms）。`
        : `SSO Token 端点请求失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw new OidcExchangeError(
      `SSO Token 端点返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      response.status,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OidcExchangeError('SSO Token 端点返回非法 JSON。');
  }
  if (!body || typeof body !== 'object') {
    throw new OidcExchangeError('SSO Token 端点响应为空。');
  }
  const record = body as Record<string, unknown>;
  if (typeof record.id_token !== 'string' || record.id_token.trim().length === 0) {
    throw new OidcExchangeError('SSO Token 端点响应缺少 id_token（fail closed）。');
  }
  return {
    idToken: record.id_token,
    ...(typeof record.access_token === 'string' ? { accessToken: record.access_token } : {}),
    ...(typeof record.token_type === 'string' ? { tokenType: record.token_type } : {}),
    ...(typeof record.expires_in === 'number' && Number.isFinite(record.expires_in)
      ? { expiresIn: record.expires_in }
      : {}),
  };
}

/** 仅允许站内相对路径，防止登录后开放重定向。 */
export function safePostLoginRedirect(value: string | undefined): string {
  if (!value) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  return value;
}

export function ssoSessionCookie(sessionId: string, ttlSec: number, secure = false): string {
  const maxAge = Math.max(0, Math.floor(ttlSec));
  return `${SSO_SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearSsoSessionCookie(secure = false): string {
  return `${SSO_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function ssoStateCookie(state: string, ttlSec: number, secure = false): string {
  const maxAge = Math.max(0, Math.floor(ttlSec));
  return `${SSO_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearSsoStateCookie(secure = false): string {
  return `${SSO_STATE_COOKIE}=; Path=/api/auth/sso; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}
