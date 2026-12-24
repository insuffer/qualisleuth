/**
 * src/server/app.ts
 *
 * Hono REST + SSE 路由（docs/04-api-and-data-model.md §4–§6）。
 * 所有写命令都要求可信 Principal（由认证适配解析：demo Cookie / X-Demo-User，或生产 Bearer JWT），
 * 读路径与 SSE 同样按 Principal.dataScope 过滤（allowAll 除外）；绝不接受请求体自报角色或数据范围。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Principal } from '../../shared/quality-contract';
import { DEFAULT_MAX_BODY_BYTES, type DeployMode } from './deploy-config';
import {
  DEMO_COOKIE_NAME,
  DEMO_USERS,
  DEMO_USER_LIST,
  SSO_SESSION_COOKIE,
  SSO_STATE_COOKIE,
  isEnvDefaultSessionStore,
  parseCookieHeader,
  resolvePrincipalFromHeaders,
  sessionCookie,
  verifyAsymmetricSsoToken,
  verifySsoToken,
  type AuthConfig,
} from './auth';
import { SqliteSsoSessionStore } from './session-store';
import { runSyntheticEvaluation } from '../evaluation/evaluator';
import { ApiError, mapError, validation } from './errors';
import {
  SSO_STATE_TTL_SEC,
  buildOidcAuthorizeUrl,
  clearSsoSessionCookie,
  clearSsoStateCookie,
  createOidcState,
  exchangeOidcCode,
  OidcExchangeError,
  safePostLoginRedirect,
  ssoSessionCookie,
  ssoStateCookie,
  verifyOidcState,
} from './sso-oidc';
import { DEMO_DEFAULT_USER_ID, QualityWorkflowService } from './workflow-service';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export interface CreateAppOptions {
  /** 默认 demo（本地验收）；生产传 sso（HS256 或 RS256/JWKS）。 */
  auth?: AuthConfig;
  /** 是否允许 `/api/quality/demo/reset`（默认仅 demo 认证模式可用；sso 模式始终禁用）。 */
  demoReset?: boolean;
  /** 单个 JSON 请求体最大字节数（默认 1 MiB）。 */
  maxBodyBytes?: number;
  /** 已构建 Web 静态目录（`web/dist`）；提供后由 Host API 同源托管页面与 SPA 回退。 */
  staticDir?: string;
  /** 部署模式（仅用于响应元数据与日志，不改变鉴权规则；生产守卫在 deploy-config.ts）。 */
  deployMode?: DeployMode;
}

async function readRequestText(c: Context, maxBytes: number): Promise<string> {
  const contentLength = c.req.header('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `请求体过大（${declared} 字节，上限 ${maxBytes} 字节）。`);
    }
  }
  const body = c.req.raw.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 取消失败不影响错误返回
        }
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `请求体超过上限（最大 ${maxBytes} 字节）。`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已释放
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function readJsonWithLimit(c: Context, maxBytes: number): Promise<unknown> {
  const text = await readRequestText(c, maxBytes);
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw validation('请求体不是合法 JSON。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw validation('请求体必须是 JSON 对象。');
  }
  return parsed;
}

function idempotencyKey(c: Context): string | undefined {
  const value = c.req.header('idempotency-key')?.trim();
  if (value && value.length > 200) {
    throw validation('Idempotency-Key 过长（上限 200 字符）。');
  }
  return value && value.length > 0 ? value : undefined;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

export function createApp(service: QualityWorkflowService, options: CreateAppOptions = {}): Hono {
  const auth: AuthConfig = options.auth ?? { mode: 'demo' };
  const demoResetEnabled = auth.mode === 'demo' && options.demoReset !== false;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const deployMode: DeployMode = options.deployMode ?? 'development';
  // SSO 会话存储：显式注入的自定义 store（含测试）保持不动；默认解析结果 / 未注入时切换到 SQLite 共享存储，
  // 使多实例与重启后会话可共享（P0-4）；内存 SsoSessionStore 仅用于显式测试注入。
  if (
    auth.mode === 'sso' &&
    auth.sso &&
    (!auth.sso.sessionStore || isEnvDefaultSessionStore(auth.sso.sessionStore))
  ) {
    auth.sso.sessionStore = new SqliteSsoSessionStore(service.db, () => service.now().getTime());
  }
  const app = new Hono();
  const readJson = (c: Context): Promise<unknown> => readJsonWithLimit(c, maxBodyBytes);

  const isSecureRequest = (c: Context): boolean => {
    if (c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() === 'https') return true;
    try {
      return new URL(c.req.url).protocol === 'https:';
    } catch {
      return false;
    }
  };
  const oidcStateSecret = (): string => {
    const secret = auth.sso?.oidcStateSecret || auth.sso?.oidc?.clientSecret;
    if (!secret) {
      throw new ApiError(
        503,
        'SSO_OIDC_STATE_SECRET_MISSING',
        'OIDC state 签名密钥未配置：请设置 QUALISLEUTH_SSO_STATE_SECRET（生产至少 32 字节）或显式 client_secret，禁止使用内置回退密钥。',
      );
    }
    return secret;
  };
  const oidcRedirectUri = (c: Context): string =>
    auth.sso?.oidc?.redirectUri ?? `${new URL(c.req.url).origin}/api/auth/sso/callback`;

  const resolveUser = async (c: Context): Promise<Principal> => {
    const fromCredentials = await resolvePrincipalFromHeaders(
      {
        cookie: c.req.header('cookie'),
        demoUser: c.req.header('x-demo-user'),
        authorization: c.req.header('authorization'),
      },
      auth,
    );
    if (fromCredentials) return fromCredentials;
    if (auth.mode === 'sso') {
      throw new ApiError(401, 'UNAUTHENTICATED', '缺少有效的 SSO Bearer Token（Authorization: Bearer <JWT>）。');
    }
    // 仅 demo 模式：未登录时回落到默认演示账号；sso 模式绝不回落。
    return DEMO_USERS[DEMO_DEFAULT_USER_ID]!;
  };

  /** 维护类操作（过期扫描 / SLA / 通知投递 / 清理）只允许质量角色触发，只读角色（auditor 等）拒绝。 */
  const requireMaintenanceRole = (principal: Principal): void => {
    const allowed = principal.roles.some(
      (role) => role === 'qe' || role === 'quality_supervisor' || role === 'quality_lead',
    );
    if (!allowed) {
      throw new ApiError(
        403,
        'FORBIDDEN',
        `账号角色 [${principal.roles.join(', ')}] 无权执行维护操作（需要 qe / quality_supervisor / quality_lead 之一；只读角色不能触发）。`,
      );
    }
  };

  app.use('/api/*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    c.header('Cache-Control', 'no-store');
    if (isSecureRequest(c)) {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    await next();
  });

  // 同源托管已构建 Web（`web/dist`）：先尝试静态文件；非 API 的 SPA 路径在末尾回退到 index.html。
  const staticIndexPath = options.staticDir ? join(options.staticDir, 'index.html') : null;
  const staticEnabled = Boolean(staticIndexPath && existsSync(staticIndexPath));
  if (staticEnabled && options.staticDir) {
    const assetServer = serveStatic({ root: options.staticDir });
    app.use('*', async (c, next) => {
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
      if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return next();
      return assetServer(c, next);
    });
  }

  app.onError((error, c) => {
    const api = mapError(error);
    if (api.status >= 500) {
      console.error('[api] 未处理错误：', error);
    }
    const body: ErrorBody = {
      error: {
        code: api.code,
        message: api.message,
        ...(api.details !== undefined ? { details: api.details } : {}),
      },
    };
    return c.json(body, api.status as ContentfulStatusCode);
  });

  app.notFound((c) => {
    const body: ErrorBody = { error: { code: 'NOT_FOUND', message: `接口 ${c.req.method} ${c.req.path} 不存在。` } };
    return c.json(body, 404);
  });

  /* ----------------------------- health & auth ---------------------- */

  app.get('/api/health', async (c) => {
    // 未认证只给最小健康信息（探活足够）；policyId / Pi 摘要等详情需带凭据才返回。
    // 注意不能用 resolveUser 判断认证：demo 模式未登录会回落默认演示账号。
    const principal = await resolvePrincipalFromHeaders(
      {
        cookie: c.req.header('cookie'),
        demoUser: c.req.header('x-demo-user'),
        authorization: c.req.header('authorization'),
      },
      auth,
    );
    if (!principal) {
      return c.json({
        data: {
          ok: true,
          status: 'ok',
          serverNow: service.now().toISOString(),
        },
      });
    }
    return c.json({
      data: {
        ok: true,
        serverNow: service.now().toISOString(),
        policyId: service.policy.policyId,
        authMode: auth.mode,
        deployMode,
        demoResetEnabled,
        uptimeSec: Math.floor(process.uptime()),
        piRuntime: service.piRuntimeInfo(),
      },
    });
  });

  app.get('/api/ready', async (c) => {
    try {
      const ready = await service.readiness();
      return c.json({
        data: {
          ...ready,
          serverNow: service.now().toISOString(),
          policyId: service.policy.policyId,
          deployMode,
        },
      });
    } catch (error) {
      console.error('[api] 就绪检查失败：', error);
      return c.json(
        { error: { code: 'NOT_READY', message: '服务尚未就绪：数据库或 Trace 存储不可用。' } },
        503 as ContentfulStatusCode,
      );
    }
  });

  app.get('/api/auth/me', async (c) => {
    const user = await resolveUser(c);
    return c.json({
      data: {
        user,
        users: auth.mode === 'demo' ? DEMO_USER_LIST : [],
        defaultUserId: auth.mode === 'demo' ? DEMO_DEFAULT_USER_ID : null,
        authMode: auth.mode,
      },
    });
  });

  app.post('/api/auth/demo-login', async (c) => {
    if (auth.mode !== 'demo') {
      throw new ApiError(404, 'NOT_FOUND', 'SSO 模式下已禁用演示登录（请由 QualiRoot SSO 签发 Bearer Token）。');
    }
    const body = (await readJson(c)) as { userId?: unknown };
    const userId = typeof body.userId === 'string' ? body.userId : '';
    const user = DEMO_USERS[userId];
    if (!user) throw validation('未知的演示账号。');
    c.header('Set-Cookie', sessionCookie(userId));
    return c.json({ data: { user, users: DEMO_USER_LIST, defaultUserId: DEMO_DEFAULT_USER_ID } });
  });

  /* ----------------------------- OIDC 授权码登录（QualiRoot SSO 网关） ----------------------------- */

  app.get('/api/auth/sso/login', (c) => {
    const oidc = auth.sso?.oidc;
    if (auth.mode !== 'sso' || !oidc) {
      throw new ApiError(
        404,
        'SSO_OIDC_NOT_CONFIGURED',
        '未启用 OIDC 授权码登录（需 QUALISLEUTH_SSO_AUTHORIZE_URL / TOKEN_URL / CLIENT_ID）。',
      );
    }
    const state = createOidcState(oidcStateSecret(), service.now().getTime(), SSO_STATE_TTL_SEC);
    c.header('Set-Cookie', ssoStateCookie(state, SSO_STATE_TTL_SEC, isSecureRequest(c)));
    return c.redirect(buildOidcAuthorizeUrl(oidc, oidcRedirectUri(c), state), 302);
  });

  app.get('/api/auth/sso/callback', async (c) => {
    const oidc = auth.sso?.oidc;
    if (auth.mode !== 'sso' || !oidc) {
      throw new ApiError(404, 'SSO_OIDC_NOT_CONFIGURED', '未启用 OIDC 授权码登录。');
    }
    const secure = isSecureRequest(c);
    c.header('Set-Cookie', clearSsoStateCookie(secure), { append: true });
    const idpError = c.req.query('error');
    if (idpError) {
      throw new ApiError(401, 'SSO_LOGIN_FAILED', `IdP 返回错误：${idpError.slice(0, 120)}`);
    }
    const code = c.req.query('code');
    const stateParam = c.req.query('state');
    const cookies = parseCookieHeader(c.req.header('cookie'));
    const cookieState = cookies[SSO_STATE_COOKIE];
    if (
      !code ||
      !stateParam ||
      !cookieState ||
      stateParam !== cookieState ||
      !verifyOidcState(stateParam, oidcStateSecret(), service.now().getTime())
    ) {
      throw new ApiError(400, 'SSO_STATE_INVALID', 'SSO 登录 state 缺失、过期或不匹配，请重新从 /api/auth/sso/login 发起登录。');
    }
    let exchanged: Awaited<ReturnType<typeof exchangeOidcCode>>;
    try {
      exchanged = await exchangeOidcCode(oidc, code, oidcRedirectUri(c));
    } catch (error) {
      if (error instanceof OidcExchangeError) {
        throw new ApiError(502, 'SSO_TOKEN_EXCHANGE_FAILED', error.message);
      }
      throw error;
    }
    const verifyConfig = { ...auth.sso!, audience: auth.sso?.audience ?? oidc.clientId };
    let principal = null;
    if (verifyConfig.jwksUrl || verifyConfig.publicKeyPem) {
      principal = await verifyAsymmetricSsoToken(exchanged.idToken, verifyConfig);
    } else if (auth.ssoSecret) {
      principal = verifySsoToken(
        exchanged.idToken,
        auth.ssoSecret,
        Math.floor(service.now().getTime() / 1000),
        {
          ...(verifyConfig.issuer ? { issuer: verifyConfig.issuer } : {}),
          ...(verifyConfig.audience ? { audience: verifyConfig.audience } : {}),
        },
      );
    }
    if (!principal) {
      throw new ApiError(
        401,
        'SSO_TOKEN_INVALID',
        'IdP 返回的 id_token 验签或 claims 校验失败（iss / aud / 过期 / 角色与数据范围）。',
      );
    }
    const ttlSec = oidc.sessionTtlSec ?? 28_800;
    const sid = auth.sso!.sessionStore!.create(principal, ttlSec);
    c.header('Set-Cookie', ssoSessionCookie(sid, ttlSec, secure), { append: true });
    return c.redirect(safePostLoginRedirect(oidc.postLoginRedirect), 302);
  });

  app.post('/api/auth/logout', (c) => {
    if (auth.mode !== 'demo') {
      const cookies = parseCookieHeader(c.req.header('cookie'));
      const sid = cookies[SSO_SESSION_COOKIE];
      if (sid) auth.sso?.sessionStore?.delete(sid);
      c.header('Set-Cookie', clearSsoSessionCookie(isSecureRequest(c)), { append: true });
      c.header('Set-Cookie', clearSsoStateCookie(isSecureRequest(c)), { append: true });
      return c.json({ data: { ok: true, authMode: auth.mode } });
    }
    c.header('Set-Cookie', `${DEMO_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return c.json({ data: { user: DEMO_USERS[DEMO_DEFAULT_USER_ID] } });
  });

  /* ----------------------------- bootstrap --------------------------- */

  app.get('/api/quality/bootstrap', async (c) => {
    const principal = await resolveUser(c);
    const boot = await service.bootstrap(principal);
    // SSO 模式不暴露演示账号目录（切换身份 UI 仅本地 demo 验收可用）。
    const payload = {
      ...boot,
      users: auth.mode === 'demo' ? boot.users : [],
      authMode: auth.mode,
      demoMode: auth.mode === 'demo',
      demoResetEnabled,
      demoResetAllowed: demoResetEnabled && principal.roles.includes('quality_lead'),
      deployMode,
      piRuntime: service.piRuntimeInfo(),
    };
    return c.json({ data: payload, meta: { serverNow: boot.serverNow, lastSeq: boot.lastSeq } });
  });

  /* ----------------------------- cases ------------------------------- */

  app.get('/api/quality/cases', async (c) => {
    const principal = await resolveUser(c);
    const data = await service.getAppData(principal);
    const q = c.req.query('q')?.trim().toLowerCase();
    const status = c.req.query('status')?.trim();
    let cases = data.caseOrder
      .map((id) => data.cases[id])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (status) cases = cases.filter((item) => item.status === status);
    if (q) {
      cases = cases.filter(
        (item) =>
          item.id.toLowerCase().includes(q) ||
          item.title.toLowerCase().includes(q) ||
          item.line.toLowerCase().includes(q) ||
          item.product.toLowerCase().includes(q) ||
          item.owner.toLowerCase().includes(q),
      );
    }
    return c.json({ data: cases, meta: { total: cases.length, serverNow: service.now().toISOString() } });
  });

  app.post('/api/quality/cases', async (c) => {
    const result = await service.createCase(await readJson(c), await resolveUser(c), idempotencyKey(c));
    return c.json(result, 201 as ContentfulStatusCode);
  });

  app.get('/api/quality/cases/:caseId', async (c) => {
    const detail = await service.getCaseDetail(c.req.param('caseId'), await resolveUser(c));
    return c.json({ data: detail, meta: { asOf: service.now().toISOString() } });
  });

  app.get('/api/quality/cases/:caseId/trace', async (c) => {
    const types = c.req.query('types')?.split(',').map((item) => item.trim()).filter(Boolean);
    const result = await service.listCaseTrace(
      c.req.param('caseId'),
      {
        afterSeq: parsePositiveInt(c.req.query('afterSeq')),
        types: types && types.length > 0 ? types : undefined,
        q: c.req.query('q')?.trim() || undefined,
        limit: parsePositiveInt(c.req.query('limit')),
      },
      await resolveUser(c),
    );
    return c.json({ data: result.events, meta: { total: result.total, lastSeq: result.lastSeq } });
  });

  app.post('/api/quality/cases/:caseId/notes', async (c) => {
    const body = (await readJson(c)) as { text?: unknown };
    const result = await service.addNote(c.req.param('caseId'), String(body.text ?? ''), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/hypotheses', async (c) => {
    const result = await service.addHypothesis(c.req.param('caseId'), await readJson(c), await resolveUser(c));
    return c.json(result, 201 as ContentfulStatusCode);
  });

  app.post('/api/quality/cases/:caseId/close', async (c) => {
    const body = (await readJson(c)) as { reason?: unknown };
    const result = await service.closeCase(
      c.req.param('caseId'),
      await resolveUser(c),
      typeof body.reason === 'string' ? body.reason : undefined,
    );
    return c.json(result);
  });

  app.patch('/api/quality/cases/:caseId/scope', async (c) => {
    const result = await service.updateScopeDraft(c.req.param('caseId'), await readJson(c), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/advance', async (c) => {
    const body = (await readJson(c)) as { to?: unknown };
    const result = await service.advanceCase(
      c.req.param('caseId'),
      typeof body.to === 'string' ? body.to : undefined,
      await resolveUser(c),
    );
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/scope/submit', async (c) => {
    const result = await service.submitScopeApproval(c.req.param('caseId'), await resolveUser(c));
    return c.json(result, 201 as ContentfulStatusCode);
  });

  app.post('/api/quality/cases/:caseId/runs', async (c) => {
    const result = await service.continueRun(c.req.param('caseId'), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/pause', async (c) => {
    const result = await service.setPaused(c.req.param('caseId'), await resolveUser(c), 'pause');
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/resume', async (c) => {
    const result = await service.setPaused(c.req.param('caseId'), await resolveUser(c), 'resume');
    return c.json(result);
  });

  app.post('/api/quality/runs/:runId/pause', async (c) => {
    const result = await service.pauseByRunId(c.req.param('runId'), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/runs/:runId/resume', async (c) => {
    const result = await service.resumeByRunId(c.req.param('runId'), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/probes/:stepId/execute', async (c) => {
    const result = await service.executeProbe(c.req.param('caseId'), c.req.param('stepId'), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/measurements', async (c) => {
    const result = await service.submitMeasurement(c.req.param('caseId'), await readJson(c), await resolveUser(c));
    return c.json(result, 201 as ContentfulStatusCode);
  });

  app.post('/api/quality/cases/:caseId/recompute', async (c) => {
    const result = await service.getCaseDetail(c.req.param('caseId'), await resolveUser(c));
    return c.json({ data: { case: result.case, approvals: result.approvals } });
  });

  app.post('/api/quality/cases/:caseId/advance-to-gate', async (c) => {
    const body = (await readJson(c)) as { resume?: unknown };
    const result = await service.advanceToNextGate(c.req.param('caseId'), await resolveUser(c), {
      resume: body.resume === true,
    });
    return c.json(result);
  });

  app.post('/api/quality/cases/:caseId/pi/investigate', async (c) => {
    const body = (await readJson(c)) as { task?: unknown };
    const result = await service.runPiInvestigation(c.req.param('caseId'), await resolveUser(c), {
      ...(typeof body.task === 'string' ? { task: body.task } : {}),
    });
    return c.json(result);
  });

  /* ----------------------------- approvals --------------------------- */

  app.get('/api/quality/approvals', async (c) => {
    const principal = await resolveUser(c);
    const status = c.req.query('status');
    const mineRaw = c.req.query('mine');
    const mine = mineRaw === '1' || mineRaw === 'true';
    return c.json({
      data: service.listApprovals(
        { ...(status ? { status } : {}), ...(mine ? { mine: true } : {}) },
        principal,
      ),
      meta: { serverNow: service.now().toISOString() },
    });
  });

  app.post('/api/quality/approvals/:approvalId/decision', async (c) => {
    const body = (await readJson(c)) as { decision?: unknown; comment?: unknown; reasonCode?: unknown };
    const result = await service.decideApproval(
      c.req.param('approvalId'),
      await resolveUser(c),
      {
        decision: String(body.decision ?? ''),
        comment: String(body.comment ?? ''),
        ...(typeof body.reasonCode === 'string' && body.reasonCode.trim() ? { reasonCode: body.reasonCode.trim() } : {}),
      },
      idempotencyKey(c),
    );
    return c.json(result);
  });

  app.post('/api/quality/approvals/:approvalId/resubmit', async (c) => {
    const result = await service.resubmitApproval(c.req.param('approvalId'), await resolveUser(c));
    return c.json(result);
  });

  app.post('/api/quality/expire-due', async (c) => {
    requireMaintenanceRole(await resolveUser(c));
    const result = await service.expireDue();
    return c.json(result);
  });

  /* ----------------------------- SLA reminders & notifications ------ */

  app.get('/api/quality/notifications', async (c) => {
    const principal = await resolveUser(c);
    const caseId = c.req.query('caseId')?.trim() || undefined;
    return c.json({
      data: service.listNotifications(caseId, principal),
      meta: { serverNow: service.now().toISOString() },
    });
  });

  app.post('/api/quality/sla/run', async (c) => {
    requireMaintenanceRole(await resolveUser(c));
    const result = await service.processSla();
    return c.json(result);
  });

  app.post('/api/quality/notifications/dispatch', async (c) => {
    requireMaintenanceRole(await resolveUser(c));
    const result = await service.deliverNotifications();
    return c.json(result);
  });

  app.post('/api/quality/maintenance/cleanup', async (c) => {
    requireMaintenanceRole(await resolveUser(c));
    const result = await service.cleanupExpired();
    return c.json(result);
  });

  /* ----------------------------- reports / sources / trace ---------- */

  app.get('/api/quality/cases/:caseId/report', async (c) => {
    return c.json({ data: service.getReportView(c.req.param('caseId'), await resolveUser(c)) });
  });

  app.get('/api/quality/cases/:caseId/reports/:version/export', async (c) => {
    const formatRaw = (c.req.query('format') ?? 'md').toLowerCase();
    const format =
      formatRaw === 'html' || formatRaw === 'json' || formatRaw === 'pdf' ? formatRaw : 'md';
    const exported = await service.exportReport(
      c.req.param('caseId'),
      decodeURIComponent(c.req.param('version')),
      format,
      await resolveUser(c),
    );
    c.header('Content-Type', exported.contentType);
    c.header('Content-Disposition', `inline; filename="${exported.fileName}"`);
    c.header('X-Report-Watermark', exported.watermarked ? 'draft' : 'none');
    if (exported.contentType.startsWith('text/html')) {
      c.header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
    }
    return c.body(typeof exported.body === 'string' ? exported.body : new Uint8Array(exported.body));
  });

  app.get('/api/quality/sources/health', async (c) => {
    await resolveUser(c);
    return c.json({
      data: service.getSourceHealth(),
      meta: { serverNow: service.now().toISOString(), policyId: service.policy.policyId },
    });
  });

  app.get('/api/quality/evaluation', async (c) => {
    await resolveUser(c);
    return c.json({
      data: runSyntheticEvaluation(service.now),
      meta: { serverNow: service.now().toISOString() },
    });
  });

  app.get('/api/quality/observability', async (c) => {
    const principal = await resolveUser(c);
    return c.json({
      data: await service.getObservabilityMetrics(principal),
      meta: { serverNow: service.now().toISOString() },
    });
  });

  app.get('/api/quality/trace/export', async (c) => {
    const principal = await resolveUser(c);
    const caseId = c.req.query('caseId')?.trim() || undefined;
    const events = await service.exportTrace(caseId, principal);
    return c.json({ data: events, meta: { count: events.length, exportedAt: service.now().toISOString() } });
  });

  app.post('/api/quality/demo/reset', async (c) => {
    if (!demoResetEnabled) {
      throw new ApiError(
        404,
        'DEMO_RESET_DISABLED',
        '演示数据重置仅在本地 demo 认证模式下可用；生产 / SSO 部署已禁用。',
      );
    }
    const principal = await resolveUser(c);
    if (!principal.roles.includes('quality_lead')) {
      throw new ApiError(403, 'FORBIDDEN', '演示数据重置仅限质量负责人（quality_lead）触发。');
    }
    await service.resetDemo();
    return c.json({ data: { ok: true, serverNow: service.now().toISOString() } });
  });

  /* ----------------------------- SSE --------------------------------- */

  const sseStream = (caseId: string | null) => async (c: Context) => {
    const principal = await resolveUser(c);
    if (caseId) service.assertCaseVisible(principal, caseId);
    const headerId = c.req.header('last-event-id');
    const afterRaw = Number(headerId ?? c.req.query('afterSeq') ?? 0);
    const after = Number.isFinite(afterRaw) && afterRaw > 0 ? afterRaw : 0;
    return streamSSE(c, async (stream) => {
      let closed = false;
      // 重连语义：先订阅再回放，回放期间的实时事件先缓冲；回放后只 flush seq 大于回放最大值的
      // trace 事件，避免同一 seq 因“回放 + 实时”双通道重复下发（不丢、不重）。
      let replayCompleted = false;
      let lastSentTraceSeq = after;
      const pending: { event: string; data: unknown; id?: number }[] = [];
      const writeNow = (event: string, data: unknown, id?: number) => {
        if (closed) return;
        if (event === 'trace' && id !== undefined) {
          if (id <= lastSentTraceSeq) return;
          lastSentTraceSeq = id;
        }
        void stream
          .writeSSE({
            ...(id !== undefined ? { id: String(id) } : {}),
            event,
            data: JSON.stringify(data),
          })
          .catch(() => {
            closed = true;
          });
      };
      const subscriber = {
        caseId,
        principal,
        send: (event: string, data: unknown, id?: number) => {
          if (closed) return;
          if (!replayCompleted) {
            pending.push({ event, data, id });
            return;
          }
          writeNow(event, data, id);
        },
      };
      const unsubscribe = service.subscribe(subscriber);
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      await stream.writeSSE({
        event: 'hello',
        data: JSON.stringify({
          serverNow: service.now().toISOString(),
          lastSeq: await service.trace.getLastSeq(),
          afterSeq: after,
          caseId,
        }),
      });
      const replay = await service.webTraceAfter(after, caseId ?? undefined, principal);
      for (const event of replay) {
        if (closed) break;
        lastSentTraceSeq = Math.max(lastSentTraceSeq, event.seq);
        await stream.writeSSE({ id: String(event.seq), event: 'trace', data: JSON.stringify(event) });
      }
      // 同步 drain：期间不会有新的 send 插队；先置 replayCompleted，后续实时事件直接 writeNow。
      replayCompleted = true;
      for (const item of pending.splice(0)) {
        if (closed) break;
        writeNow(item.event, item.data, item.id);
      }
      while (!closed) {
        await stream.sleep(10_000);
        if (closed) break;
        try {
          await stream.writeSSE({ event: 'ping', data: '{}' });
        } catch {
          break;
        }
      }
      unsubscribe();
    });
  };

  app.get('/api/quality/stream', sseStream(null));
  app.get('/api/quality/cases/:caseId/events', (c) => {
    const caseId = c.req.param('caseId');
    return sseStream(caseId)(c);
  });

  if (staticEnabled && staticIndexPath) {
    const indexServer = serveStatic({ path: staticIndexPath });
    app.get('*', async (c, next) => {
      if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return next();
      // 带扩展名的缺失静态资源按 404 处理，避免把 HTML 当作 JS/CSS 返回
      if (/\.[a-zA-Z0-9]{1,8}$/.test(c.req.path)) return next();
      return indexServer(c, next);
    });
  }

  return app;
}
