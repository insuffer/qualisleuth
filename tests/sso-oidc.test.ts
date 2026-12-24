import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app';
import { resolveAuthConfig, SsoSessionStore, SSO_SESSION_COOKIE, SSO_STATE_COOKIE } from '../src/server/auth';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const ISSUER = 'https://sso.qualisleuth.test';
const CLIENT_ID = 'qualisleuth-web';
const CLIENT_SECRET = 'qualisleuth-client-secret';
const servers: Server[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createKey() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
  };
}

interface TokenRequestRecord {
  grantType: string;
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface PendingCode {
  sub: string;
  name: string;
  roles: string[];
  dataScope: Record<string, unknown>;
  /** 覆盖签发的 aud / iss / 过期等，用于负向用例。 */
  audience?: string;
  issuer?: string;
  expiresInSec?: number;
  failTokenEndpoint?: number;
  tokenEndpointNonJson?: boolean;
  omitIdToken?: boolean;
}

function startMockIdp(key: ReturnType<typeof createKey>) {
  const codes = new Map<string, PendingCode>();
  const tokenRequests: TokenRequestRecord[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [{ ...key.publicJwk, kid: 'idp-k1', use: 'sig', alg: 'RS256' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/token') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const record: TokenRequestRecord = {
        grantType: form.get('grant_type') ?? '',
        code: form.get('code') ?? '',
        clientId: form.get('client_id') ?? '',
        clientSecret: form.get('client_secret') ?? '',
        redirectUri: form.get('redirect_uri') ?? '',
      };
      tokenRequests.push(record);
      const pending = codes.get(record.code);
      if (
        !pending ||
        record.grantType !== 'authorization_code' ||
        record.clientId !== CLIENT_ID ||
        record.clientSecret !== CLIENT_SECRET ||
        !record.redirectUri.endsWith('/api/auth/sso/callback')
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      if (pending.failTokenEndpoint) {
        res.writeHead(pending.failTokenEndpoint, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'server_error', error_description: 'mock IdP failure' }));
        return;
      }
      if (pending.tokenEndpointNonJson) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('not-json');
        return;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const jwt = await new SignJWT({ name: pending.name, roles: pending.roles, dataScope: pending.dataScope })
        .setProtectedHeader({ alg: 'RS256', kid: 'idp-k1', typ: 'JWT' })
        .setSubject(pending.sub)
        .setIssuer(pending.issuer ?? ISSUER)
        .setAudience(pending.audience ?? CLIENT_ID)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + (pending.expiresInSec ?? 3600))
        .sign(await importPKCS8(key.privatePem, 'RS256'));
      codes.delete(record.code);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'mock-access-token',
          token_type: 'Bearer',
          expires_in: 3600,
          ...(pending.omitIdToken ? {} : { id_token: jwt }),
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  servers.push(server);
  let baseUrl = '';
  return new Promise<{
    authorizeUrl: string;
    tokenUrl: string;
    jwksUrl: string;
    issueCode: (code: string, pending: PendingCode) => void;
    tokenRequests: TokenRequestRecord[];
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve({
          authorizeUrl: `${baseUrl}/authorize`,
          tokenUrl: `${baseUrl}/token`,
          jwksUrl: `${baseUrl}/jwks`,
          issueCode: (code, pending) => codes.set(code, pending),
          tokenRequests,
        });
      }
    });
  });
}

function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!;
}

function extractCookie(setCookies: string[], name: string): { pair: string; raw: string } {
  const raw = setCookies.find((item) => item.startsWith(`${name}=`));
  if (!raw) throw new Error(`未找到 Set-Cookie ${name}：${setCookies.join(' | ')}`);
  return { pair: cookiePair(raw), raw };
}

async function setupOidc(clock = new MutableClock(T0)) {
  const key = createKey();
  const idp = await startMockIdp(key);
  const env = {
    QUALISLEUTH_AUTH_MODE: 'sso',
    QUALISLEUTH_SSO_JWKS_URL: idp.jwksUrl,
    QUALISLEUTH_SSO_ISSUER: ISSUER,
    QUALISLEUTH_SSO_AUTHORIZE_URL: idp.authorizeUrl,
    QUALISLEUTH_SSO_TOKEN_URL: idp.tokenUrl,
    QUALISLEUTH_SSO_CLIENT_ID: CLIENT_ID,
    QUALISLEUTH_SSO_CLIENT_SECRET: CLIENT_SECRET,
    QUALISLEUTH_SSO_POST_LOGIN_REDIRECT: '/#/cases',
    QUALISLEUTH_SSO_SESSION_TTL_SEC: '3600',
  };
  const auth = resolveAuthConfig(env);
  // 会话过期用可注入时钟验证（state 过期同样走 service.now()）。
  auth.sso!.sessionStore = new SsoSessionStore(() => clock.now().getTime());
  const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, now: clock.now });
  const app = createApp(service, { auth });
  return { app, service, clock, idp, key };
}

const QE_PENDING: PendingCode = {
  sub: 'u-chen-siyuan',
  name: '陈思远',
  roles: ['qe'],
  dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
};

async function startLogin(app: ReturnType<typeof createApp>) {
  const res = await app.request('/api/auth/sso/login');
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  const stateCookie = extractCookie(setCookies(res), SSO_STATE_COOKIE);
  return { res, location, stateCookie };
}

describe('C2 QualiRoot SSO 联调：OIDC 授权码登录 + HttpOnly 会话 Cookie（本地 Mock IdP + RS256/JWKS）', () => {
  it('resolveAuthConfig：OIDC 三项必填需同时配置；补齐后默认 audience=clientId、生成会话存储、保留 JWKS / 算法配置', () => {
    expect(() =>
      resolveAuthConfig({
        QUALISLEUTH_AUTH_MODE: 'sso',
        QUALISLEUTH_SSO_AUTHORIZE_URL: 'https://idp.example.test/authorize',
      }),
    ).toThrow(/同时配置/);
    const auth = resolveAuthConfig({
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_AUTHORIZE_URL: 'https://idp.example.test/authorize',
      QUALISLEUTH_SSO_TOKEN_URL: 'https://idp.example.test/token',
      QUALISLEUTH_SSO_CLIENT_ID: 'qualisleuth-web',
      QUALISLEUTH_SSO_CLIENT_SECRET: 's3cret',
      QUALISLEUTH_SSO_JWKS_URL: 'https://idp.example.test/jwks',
      QUALISLEUTH_SSO_ISSUER: ISSUER,
      QUALISLEUTH_SSO_REDIRECT_URI: 'https://qualisleuth.example.test/api/auth/sso/callback',
      QUALISLEUTH_SSO_SCOPE: 'openid profile email',
      QUALISLEUTH_SSO_SESSION_TTL_SEC: '7200',
    });
    expect(auth.sso?.oidc).toEqual({
      authorizeUrl: 'https://idp.example.test/authorize',
      tokenUrl: 'https://idp.example.test/token',
      clientId: 'qualisleuth-web',
      clientSecret: 's3cret',
      redirectUri: 'https://qualisleuth.example.test/api/auth/sso/callback',
      scopes: 'openid profile email',
      sessionTtlSec: 7200,
    });
    expect(auth.sso?.audience).toBe('qualisleuth-web');
    expect(auth.sso?.algorithms).toEqual(['RS256', 'ES256']);
    expect(auth.sso?.sessionStore).toBeInstanceOf(SsoSessionStore);
  });

  it('授权码登录端到端：/sso/login → IdP 授权 → /sso/callback 换取 id_token 验签 → 会话 Cookie 访问 /me、bootstrap（按 dataScope 过滤）与审批命令 → 退出清除会话', async () => {
    const { app, clock, idp } = await setupOidc();

    // 1) 发起登录：302 到 IdP authorize，附带 state 与 HttpOnly state Cookie
    const { location, stateCookie } = await startLogin(app);
    expect(`${location.origin}${location.pathname}`).toBe(idp.authorizeUrl);
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(location.searchParams.get('scope')).toBe('openid profile');
    expect(location.searchParams.get('redirect_uri')).toBe('http://localhost/api/auth/sso/callback');
    const state = location.searchParams.get('state')!;
    expect(state.split('.')).toHaveLength(3);
    expect(stateCookie.raw).toContain('HttpOnly');
    expect(stateCookie.raw).toContain('SameSite=Lax');
    expect(stateCookie.raw).toContain('Path=/api/auth/sso');
    expect(stateCookie.pair).toBe(`${SSO_STATE_COOKIE}=${state}`);

    // 2) IdP 签发一次性授权码并回调：换 token → 验签 id_token → 签发会话 Cookie
    idp.issueCode('code-qe-001', QE_PENDING);
    const callback = await app.request(
      `/api/auth/sso/callback?code=code-qe-001&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie.pair } },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/#/cases');
    const callbackCookies = setCookies(callback);
    const sessionCookie = extractCookie(callbackCookies, SSO_SESSION_COOKIE);
    expect(sessionCookie.raw).toContain('HttpOnly');
    expect(sessionCookie.raw).toContain('SameSite=Lax');
    expect(sessionCookie.raw).toContain('Path=/');
    expect(sessionCookie.raw).toContain('Max-Age=3600');
    expect(callbackCookies.some((item) => item.startsWith(`${SSO_STATE_COOKIE}=;`) && item.includes('Max-Age=0'))).toBe(true);
    expect(idp.tokenRequests).toEqual([
      {
        grantType: 'authorization_code',
        code: 'code-qe-001',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUri: 'http://localhost/api/auth/sso/callback',
      },
    ]);

    // 3) 仅凭 HttpOnly 会话 Cookie（无 Authorization 头）访问 /me 与 bootstrap
    const cookie = sessionCookie.pair;
    const me = await app.request('/api/auth/me', { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).data).toMatchObject({
      authMode: 'sso',
      users: [],
      defaultUserId: null,
      user: { userId: 'u-chen-siyuan', displayName: '陈思远', roles: ['qe'] },
    });

    const boot = await app.request('/api/quality/bootstrap', { headers: { cookie } });
    expect(boot.status).toBe(200);
    const bootJson = (await boot.json()) as any;
    expect(bootJson.data.user.userId).toBe('u-chen-siyuan');
    expect(bootJson.data.users).toEqual([]);
    expect(bootJson.data.data.caseOrder).toEqual(['QE-2025-0318']);

    // 数据范围外仍 403
    const foreign = await app.request('/api/quality/cases/QE-2025-0312', { headers: { cookie } });
    expect(foreign.status).toBe(403);

    // 会话 Cookie 可执行写命令（身份与角色仍由 Harness 校验）
    const decision = await app.request('/api/quality/approvals/APR-0318-SCP-01/decision', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'idempotency-key': 'oidc-scope-approve' },
      body: JSON.stringify({ decision: 'approved', comment: '通过 SSO 会话批准范围。' }),
    });
    expect(decision.status).toBe(200);
    expect(((await decision.json()) as any).data.case.stage).toBe('hypothesis_generation');

    // 4) 退出：清除 Cookie 并销毁服务端会话 → 旧 Cookie 再访问 401
    const logout = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie } });
    expect(logout.status).toBe(200);
    const cleared = setCookies(logout);
    expect(cleared.some((item) => item.startsWith(`${SSO_SESSION_COOKIE}=;`) && item.includes('Max-Age=0'))).toBe(true);
    expect(cleared.some((item) => item.startsWith(`${SSO_STATE_COOKIE}=;`) && item.includes('Max-Age=0'))).toBe(true);
    const afterLogout = await app.request('/api/auth/me', { headers: { cookie } });
    expect(afterLogout.status).toBe(401);
    void clock;

    // 5) 未认证 health 只返回最小信息（不暴露 authMode 等详情）
    const bearer = await app.request('/api/health');
    expect(bearer.status).toBe(200);
    const bearerJson = (await bearer.json()) as any;
    expect(bearerJson.data.ok).toBe(true);
    expect(bearerJson.data.authMode).toBeUndefined();
  });

  it('负向：demo 模式未启用 OIDC 404；state 缺失 / 不匹配 / 篡改 / 过期 400；IdP 错误 401；token 端点 5xx / 非 JSON 502；id_token 错误 aud / 过期 / 非法 claims 401', async () => {
    // demo 模式
    const demoService = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null });
    const demoApp = createApp(demoService);
    const demoLogin = await demoApp.request('/api/auth/sso/login');
    expect(demoLogin.status).toBe(404);
    expect(((await demoLogin.json()) as any).error.code).toBe('SSO_OIDC_NOT_CONFIGURED');

    const { app, clock, idp } = await setupOidc();
    const { location, stateCookie } = await startLogin(app);
    const state = location.searchParams.get('state')!;

    const callback = (query: string, cookie?: string) =>
      app.request(`/api/auth/sso/callback?${query}`, { headers: cookie ? { cookie } : {} });

    // 缺少 state Cookie / state 不匹配
    idp.issueCode('code-1', QE_PENDING);
    let res = await callback(`code=code-1&state=${encodeURIComponent(state)}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe('SSO_STATE_INVALID');
    res = await callback(`code=code-1&state=${encodeURIComponent(state)}`, `${SSO_STATE_COOKIE}=other`);
    expect(res.status).toBe(400);
    // 篡改签名
    const tampered = `${state.slice(0, -2)}xx`;
    res = await callback(`code=code-1&state=${encodeURIComponent(tampered)}`, `${SSO_STATE_COOKIE}=${tampered}`);
    expect(res.status).toBe(400);
    // 缺 code
    res = await callback(`state=${encodeURIComponent(state)}`, stateCookie.pair);
    expect(res.status).toBe(400);
    // IdP 回调 error
    res = await callback(`error=access_denied&state=${encodeURIComponent(state)}`, stateCookie.pair);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe('SSO_LOGIN_FAILED');
    // state 过期（> 600s）
    clock.advanceSeconds(601);
    res = await callback(`code=code-1&state=${encodeURIComponent(state)}`, stateCookie.pair);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe('SSO_STATE_INVALID');

    // 重新登录获取有效 state
    const fresh = await startLogin(app);
    const freshState = fresh.location.searchParams.get('state')!;
    const runCallback = async (code: string) =>
      callback(`code=${encodeURIComponent(code)}&state=${encodeURIComponent(freshState)}`, fresh.stateCookie.pair);

    // token 端点 500 → 502
    idp.issueCode('code-500', { ...QE_PENDING, failTokenEndpoint: 500 });
    res = await runCallback('code-500');
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe('SSO_TOKEN_EXCHANGE_FAILED');
    // token 端点非 JSON → 502
    idp.issueCode('code-text', { ...QE_PENDING, tokenEndpointNonJson: true });
    res = await runCallback('code-text');
    expect(res.status).toBe(502);
    // 缺 id_token → 502
    idp.issueCode('code-no-id', { ...QE_PENDING, omitIdToken: true });
    res = await runCallback('code-no-id');
    expect(res.status).toBe(502);
    // 未在 IdP 登记的 code → 400 from IdP → 502
    res = await runCallback('code-unknown');
    expect(res.status).toBe(502);
    // 错误 aud
    idp.issueCode('code-aud', { ...QE_PENDING, audience: 'another-client' });
    res = await runCallback('code-aud');
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe('SSO_TOKEN_INVALID');
    // 错误 iss
    idp.issueCode('code-iss', { ...QE_PENDING, issuer: 'https://evil-idp.test' });
    res = await runCallback('code-iss');
    expect(res.status).toBe(401);
    // 过期 id_token
    idp.issueCode('code-exp', { ...QE_PENDING, expiresInSec: -120 });
    res = await runCallback('code-exp');
    expect(res.status).toBe(401);
    // 非法角色 claims → principalSchema fail closed
    idp.issueCode('code-role', { ...QE_PENDING, roles: ['super_admin'] });
    res = await runCallback('code-role');
    expect(res.status).toBe(401);
    // 非法 dataScope
    idp.issueCode('code-scope', { ...QE_PENDING, dataScope: { factories: 123 } });
    res = await runCallback('code-scope');
    expect(res.status).toBe(401);
  });

  it('会话 TTL：会话过期后 Cookie 访问 401；重复回调同一 code 时 IdP 一次性授权码已消费 → 502', async () => {
    const { app, clock, idp } = await setupOidc();
    const { location, stateCookie } = await startLogin(app);
    const state = location.searchParams.get('state')!;
    idp.issueCode('code-ttl', { ...QE_PENDING, expiresInSec: 7200 });
    const callback = await app.request(`/api/auth/sso/callback?code=code-ttl&state=${encodeURIComponent(state)}`, {
      headers: { cookie: stateCookie.pair },
    });
    expect(callback.status).toBe(302);
    const session = extractCookie(setCookies(callback), SSO_SESSION_COOKIE);
    expect((await app.request('/api/auth/me', { headers: { cookie: session.pair } })).status).toBe(200);

    // 重复使用同一 code：IdP 侧已消费（一次性）→ 400 → 网关 502
    const replay = await app.request(`/api/auth/sso/callback?code=code-ttl&state=${encodeURIComponent(state)}`, {
      headers: { cookie: stateCookie.pair },
    });
    expect(replay.status).toBe(502);

    // 会话 TTL 3600s：推进 3601s 后会话失效 → 401
    clock.advanceSeconds(3601);
    const expired = await app.request('/api/auth/me', { headers: { cookie: session.pair } });
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as any).error.code).toBe('UNAUTHENTICATED');
  });

  it('安全：postLoginRedirect 仅允许站内相对路径（//evil 与绝对 URL 回退到 /）；伪造会话 Cookie 401', async () => {
    const key = createKey();
    const idp = await startMockIdp(key);
    const auth = resolveAuthConfig({
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_JWKS_URL: idp.jwksUrl,
      QUALISLEUTH_SSO_ISSUER: ISSUER,
      QUALISLEUTH_SSO_AUTHORIZE_URL: idp.authorizeUrl,
      QUALISLEUTH_SSO_TOKEN_URL: idp.tokenUrl,
      QUALISLEUTH_SSO_CLIENT_ID: CLIENT_ID,
      QUALISLEUTH_SSO_CLIENT_SECRET: CLIENT_SECRET,
      QUALISLEUTH_SSO_POST_LOGIN_REDIRECT: '//evil.example/steal',
    });
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null });
    const app = createApp(service, { auth });
    const { location, stateCookie } = await startLogin(app);
    idp.issueCode('code-redirect', QE_PENDING);
    const callback = await app.request(
      `/api/auth/sso/callback?code=code-redirect&state=${encodeURIComponent(location.searchParams.get('state')!)}`,
      { headers: { cookie: stateCookie.pair } },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/');

    // 任意伪造会话 ID / 无签名 Bearer 均 401
    const forged = await app.request('/api/auth/me', { headers: { cookie: `${SSO_SESSION_COOKIE}=forged-session-id` } });
    expect(forged.status).toBe(401);
    const bearerForged = await app.request('/api/auth/me', { headers: { Authorization: 'Bearer not-a-jwt' } });
    expect(bearerForged.status).toBe(401);
  });
});

describe('P0-4 共享 SSO 会话：SQLite sso_sessions + 强制 state 密钥', () => {
  it('实例 A OIDC 登录后 B / 新实例 C 均可读取同一 Cookie；注销共享；过期清理；state 缺密钥 fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-sso-session-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'shared.sqlite');
    const clock = new MutableClock(T0);
    const key = createKey();
    const idp = await startMockIdp(key);
    const env = {
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_JWKS_URL: idp.jwksUrl,
      QUALISLEUTH_SSO_ISSUER: ISSUER,
      QUALISLEUTH_SSO_AUTHORIZE_URL: idp.authorizeUrl,
      QUALISLEUTH_SSO_TOKEN_URL: idp.tokenUrl,
      QUALISLEUTH_SSO_CLIENT_ID: CLIENT_ID,
      QUALISLEUTH_SSO_CLIENT_SECRET: CLIENT_SECRET,
      QUALISLEUTH_SSO_SESSION_TTL_SEC: '60',
      QUALISLEUTH_SSO_STATE_SECRET: 'state-secret-0123456789abcdef0123456789abcdef',
    };
    const serviceA = await QualityWorkflowService.create({
      dbPath,
      tracePath: join(dir, 'trace-a.jsonl'),
      seed: false,
      now: clock.now,
    });
    const serviceB = await QualityWorkflowService.create({
      dbPath,
      tracePath: join(dir, 'trace-b.jsonl'),
      seed: false,
      now: clock.now,
    });
    const appA = createApp(serviceA, { auth: resolveAuthConfig(env) });
    const appB = createApp(serviceB, { auth: resolveAuthConfig(env) });
    let serviceC: QualityWorkflowService | undefined;
    try {
      // 实例 A 走完整 OIDC 登录，签发会话 Cookie
      const first = await startLogin(appA);
      const state1 = first.location.searchParams.get('state')!;
      idp.issueCode('code-shared-1', QE_PENDING);
      const cb1 = await appA.request(
        `/api/auth/sso/callback?code=code-shared-1&state=${encodeURIComponent(state1)}`,
        { headers: { cookie: first.stateCookie.pair } },
      );
      expect(cb1.status).toBe(302);
      const session1 = extractCookie(setCookies(cb1), SSO_SESSION_COOKIE);
      const meA = await appA.request('/api/auth/me', { headers: { cookie: session1.pair } });
      expect(meA.status).toBe(200);
      const meB = await appB.request('/api/auth/me', { headers: { cookie: session1.pair } });
      expect(meB.status).toBe(200);
      expect(((await meB.json()) as any).data.user).toMatchObject({
        userId: 'u-chen-siyuan',
        displayName: '陈思远',
        roles: ['qe'],
      });

      // 新服务实例 C 重新打开同一 SQLite：会话跨重启 / 跨实例可用
      serviceC = await QualityWorkflowService.create({
        dbPath,
        tracePath: join(dir, 'trace-c.jsonl'),
        seed: false,
        now: clock.now,
      });
      const appC = createApp(serviceC, { auth: resolveAuthConfig(env) });
      const meC = await appC.request('/api/auth/me', { headers: { cookie: session1.pair } });
      expect(meC.status).toBe(200);

      // 任一实例注销后其他实例立即失效（共享删除）
      const logout = await appC.request('/api/auth/logout', {
        method: 'POST',
        headers: { cookie: session1.pair },
      });
      expect(logout.status).toBe(200);
      expect((await appB.request('/api/auth/me', { headers: { cookie: session1.pair } })).status).toBe(401);

      // 重新登录后推进时钟超过 60s TTL：cleanupExpired 清理过期会话，Cookie 不再可用
      const second = await startLogin(appA);
      const state2 = second.location.searchParams.get('state')!;
      idp.issueCode('code-shared-2', QE_PENDING);
      const cb2 = await appA.request(
        `/api/auth/sso/callback?code=code-shared-2&state=${encodeURIComponent(state2)}`,
        { headers: { cookie: second.stateCookie.pair } },
      );
      expect(cb2.status).toBe(302);
      const session2 = extractCookie(setCookies(cb2), SSO_SESSION_COOKIE);
      clock.advanceSeconds(61);
      const cleaned = await serviceA.cleanupExpired();
      expect(cleaned.data.deletedSsoSessions).toBeGreaterThanOrEqual(1);
      expect((await appB.request('/api/auth/me', { headers: { cookie: session2.pair } })).status).toBe(401);

      // state 签名缺少任何密钥时 resolveAuthConfig fail-closed（禁止硬编码回退）
      expect(() =>
        resolveAuthConfig({
          QUALISLEUTH_AUTH_MODE: 'sso',
          QUALISLEUTH_SSO_JWKS_URL: idp.jwksUrl,
          QUALISLEUTH_SSO_AUTHORIZE_URL: idp.authorizeUrl,
          QUALISLEUTH_SSO_TOKEN_URL: idp.tokenUrl,
          QUALISLEUTH_SSO_CLIENT_ID: CLIENT_ID,
        }),
      ).toThrow(/QUALISLEUTH_SSO_STATE_SECRET/);
    } finally {
      serviceC?.db.close();
      serviceA.db.close();
      serviceB.db.close();
    }
  });
});
