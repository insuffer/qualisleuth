import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import { createApp } from '../src/server/app';
import {
  resolveAuthConfig,
  resolvePrincipalFromHeaders,
  signSsoToken,
  verifyAsymmetricSsoToken,
  verifySsoToken,
} from '../src/server/auth';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const QE = 'u-chen-siyuan';
const ISSUER = 'https://sso.qualisleuth.test';
const AUDIENCE = 'qualisleuth-api';

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface RsaFixture {
  privatePem: string;
  publicPem: string;
  publicJwk: Record<string, unknown>;
}

function createRsaKey(): RsaFixture {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicJwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown>,
  };
}

const QE_CLAIMS = {
  sub: QE,
  name: '陈思远',
  roles: ['qe'],
  dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
};

const LEAD_CLAIMS = {
  sub: 'u-gu-mingyuan',
  name: '顾明远',
  roles: ['quality_lead'],
  dataScope: { allowAll: true },
};

interface SignOptions {
  kid?: string;
  issuer?: string;
  audience?: string;
  /** exp offset relative to now, seconds（默认 +3600；负数表示已过期）。 */
  expOffsetSec?: number;
  alg?: 'RS256' | 'PS256';
}

async function signAsymmetric(
  privatePem: string,
  claims: Record<string, unknown>,
  options: SignOptions = {},
): Promise<string> {
  const alg = options.alg ?? 'RS256';
  const key = await importPKCS8(privatePem, alg);
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg, kid: options.kid ?? 'k1', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + (options.expOffsetSec ?? 3600));
  if ('issuer' in options) {
    if (options.issuer) jwt.setIssuer(options.issuer);
  } else {
    jwt.setIssuer(ISSUER);
  }
  if ('audience' in options) {
    if (options.audience) jwt.setAudience(options.audience);
  } else {
    jwt.setAudience(AUDIENCE);
  }
  return jwt.sign(key);
}

async function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  headers: Record<string, string> = {},
) {
  const response = await app.request(path, { method, headers });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: response.status, json, text };
}

async function setupSso(sso: NonNullable<ReturnType<typeof resolveAuthConfig>['sso']>) {
  const clock = new MutableClock(T0);
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    now: clock.now,
  });
  const app = createApp(service, { auth: { mode: 'sso', sso } });
  return { app, service, clock };
}

function startJwksServer(initialKeys: Array<Record<string, unknown>>) {
  let keys = initialKeys.slice();
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys }));
  });
  servers.push(server);
  return new Promise<{
    url: string;
    setKeys: (next: Array<Record<string, unknown>>) => void;
    requestCount: () => number;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve({
          url: `http://127.0.0.1:${address.port}/.well-known/jwks.json`,
          setKeys: (next) => {
            keys = next.slice();
          },
          requestCount: () => requests,
        });
      }
    });
  });
}

describe('B6 SSO 升级：RS256 / ES256 + JWKS / 静态公钥（jose）+ HS256 兼容', () => {
  it('resolveAuthConfig：demo 默认；sso 缺配置抛错；JWKS / 静态公钥 / HS256 兼容配置解析', () => {
    expect(resolveAuthConfig({})).toEqual({ mode: 'demo' });
    expect(() => resolveAuthConfig({ QUALISLEUTH_AUTH_MODE: 'sso' })).toThrow();
    expect(() =>
      resolveAuthConfig({ QUALISLEUTH_AUTH_MODE: 'sso', QUALISLEUTH_SSO_SECRET: 'short' }),
    ).toThrow();

    const jwks = resolveAuthConfig({
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_JWKS_URL: 'https://idp.example.test/jwks',
      QUALISLEUTH_SSO_ISSUER: ISSUER,
      QUALISLEUTH_SSO_AUDIENCE: AUDIENCE,
    });
    expect(jwks.mode).toBe('sso');
    expect(jwks.sso).toMatchObject({
      jwksUrl: 'https://idp.example.test/jwks',
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['RS256', 'ES256'],
    });
    expect(jwks.ssoSecret).toBeUndefined();

    const pem = '-----BEGIN PUBLIC KEY-----\\nABC\\n-----END PUBLIC KEY-----';
    const staticKey = resolveAuthConfig({
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_PUBLIC_KEY: pem,
      QUALISLEUTH_SSO_ALGORITHMS: 'ES256, RS256',
    });
    expect(staticKey.sso?.publicKeyPem).toBe(pem.replace(/\\n/g, '\n'));
    expect(staticKey.sso?.algorithms).toEqual(['ES256', 'RS256']);

    const hs = resolveAuthConfig({
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_SECRET: 'pilot-sso-secret-0123456789abcdef',
      QUALISLEUTH_SSO_ISSUER: ISSUER,
    });
    expect(hs.ssoSecret).toBe('pilot-sso-secret-0123456789abcdef');
    expect(hs.sso).toMatchObject({ issuer: ISSUER, algorithms: ['HS256'] });
  });

  it('RS256 + 本地 JWKS：正常 Token 映射 Principal 并按 dataScope 过滤；demo 头/Cookie 无效；me / 审批 RBAC 生效', async () => {
    const key = createRsaKey();
    const jwks = await startJwksServer([{ ...key.publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }]);
    const { app } = await setupSso({
      jwksUrl: jwks.url,
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['RS256'],
    });

    // 无 Token / 仅演示头 / 仅 Cookie / 伪造 Bearer → 401（sso 不回落默认账号）
    expect((await call(app, 'GET', '/api/quality/bootstrap')).status).toBe(401);
    const demoHeader = await call(app, 'GET', '/api/quality/bootstrap', { 'x-demo-user': QE });
    expect(demoHeader.status).toBe(401);
    expect(demoHeader.json.error.code).toBe('UNAUTHENTICATED');
    const fake = await call(app, 'GET', '/api/quality/bootstrap', { Authorization: 'Bearer not-a-jwt' });
    expect(fake.status).toBe(401);
    expect((await call(app, 'POST', '/api/auth/demo-login', {})).status).toBe(404);

    // 合法 RS256 Token：陈思远范围只看到 0318
    const qeToken = await signAsymmetric(key.privatePem, QE_CLAIMS);
    const boot = await call(app, 'GET', '/api/quality/bootstrap', { Authorization: `Bearer ${qeToken}` });
    expect(boot.status).toBe(200);
    expect(boot.json.data.user).toMatchObject({ userId: QE, displayName: '陈思远', roles: ['qe'] });
    expect(boot.json.data.data.caseOrder).toEqual(['QE-2025-0318']);
    expect(boot.json.data.data.approvals.map((a: { id: string }) => a.id)).toEqual(['APR-0318-SCP-01']);
    expect(boot.json.data.users).toEqual([]);
    expect(boot.json.data.managedCaseIds).toEqual(['QE-2025-0318']);

    const me = await call(app, 'GET', '/api/auth/me', { Authorization: `Bearer ${qeToken}` });
    expect(me.status).toBe(200);
    expect(me.json.data).toMatchObject({ authMode: 'sso', defaultUserId: null, users: [] });
    expect(me.json.data.user.userId).toBe(QE);

    // 跨范围详情 403
    const foreign = await call(app, 'GET', '/api/quality/cases/QE-2025-0312', {
      Authorization: `Bearer ${qeToken}`,
    });
    expect(foreign.status).toBe(403);

    // claims 决定角色：顾明远（quality_lead，allowAll）可读全量并批准 0312 根因会签
    const leadToken = await signAsymmetric(key.privatePem, LEAD_CLAIMS);
    const leadBoot = await call(app, 'GET', '/api/quality/bootstrap', { Authorization: `Bearer ${leadToken}` });
    expect(leadBoot.status).toBe(200);
    expect(leadBoot.json.data.data.caseOrder).toHaveLength(24);
    expect(leadBoot.json.data.managedCaseIds).toHaveLength(3);

    const decision = await app.request('/api/quality/approvals/APR-0312-RC-01/decision', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${leadToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'sso-rs256-rc-approve',
      },
      body: JSON.stringify({ decision: 'approved', comment: 'SSO RS256 根因会签：证据与 citation 校验通过。' }),
    });
    expect(decision.status).toBe(200);
    expect((await decision.json() as any).data.case.stage).toBe('actions');

    // QE 身份审批 0309 改善措施（数据范围外 / 角色不满足）→ 403
    const qeDecision = await app.request('/api/quality/approvals/APR-0309-ACT-01/decision', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${qeToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'sso-qe-act',
      },
      body: JSON.stringify({ decision: 'approved', comment: 'QE 越权审批 0309 措施' }),
    });
    expect(qeDecision.status).toBe(403);
  });

  it('拒绝过期、iss / aud 不匹配、未知 kid、错误密钥、HS256 算法混淆与 unsigned 算法、无角色 / 范围非法 claims', async () => {
    const key = createRsaKey();
    const otherKey = createRsaKey();
    const jwks = await startJwksServer([{ ...key.publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }]);
    const config = { jwksUrl: jwks.url, issuer: ISSUER, audience: AUDIENCE, algorithms: ['RS256'] };
    const { app } = await setupSso(config);
    const authorization = (token: string) => ({ Authorization: `Bearer ${token}` });

    // 过期（exp 在 60s 前；超出 5s clockTolerance 与 jose 默认处理）
    const expired = await signAsymmetric(key.privatePem, QE_CLAIMS, { expOffsetSec: -60 });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(expired))).status).toBe(401);
    // 正确签名但 iss 不匹配
    const badIss = await signAsymmetric(key.privatePem, QE_CLAIMS, { issuer: 'https://evil-idp.test' });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(badIss))).status).toBe(401);
    // 正确签名但 aud 不匹配
    const badAud = await signAsymmetric(key.privatePem, QE_CLAIMS, { audience: 'another-api' });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(badAud))).status).toBe(401);
    // 未知 kid（JWKS 只有 k1）
    const unknownKid = await signAsymmetric(key.privatePem, QE_CLAIMS, { kid: 'k-unknown' });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(unknownKid))).status).toBe(401);
    // 同 kid 但用另一把私钥签（签名校验失败）
    const wrongKey = await signAsymmetric(otherKey.privatePem, QE_CLAIMS, { kid: 'k1' });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(wrongKey))).status).toBe(401);

    // 算法混淆：用公钥 PEM 作为 HS256 共享密钥签名 → 必须拒绝
    const confusion = await new SignJWT(QE_CLAIMS)
      .setProtectedHeader({ alg: 'HS256', kid: 'k1', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(key.publicPem));
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(confusion))).status).toBe(401);

    // alg=none 未签名 Token → 拒绝
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ ...QE_CLAIMS, iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url');
    const unsigned = `${header}.${payload}.`;
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(unsigned))).status).toBe(401);

    // 合法签名但 claims 非法（角色未知 / dataScope 结构非法 / 缺 name）→ 401（principalSchema fail closed）
    const badRole = await signAsymmetric(key.privatePem, { ...QE_CLAIMS, roles: ['super_admin'] });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(badRole))).status).toBe(401);
    const badScope = await signAsymmetric(key.privatePem, { ...QE_CLAIMS, dataScope: { factories: 123 } });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(badScope))).status).toBe(401);
    const noName = await signAsymmetric(key.privatePem, { sub: QE, roles: ['qe'], dataScope: { allowAll: true } });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(noName))).status).toBe(401);
    // 未认证的默认权限不允许：不带 sub 的 token
    const noSub = await signAsymmetric(key.privatePem, { name: 'X', roles: ['quality_lead'], dataScope: { allowAll: true } });
    expect((await call(app, 'GET', '/api/quality/bootstrap', authorization(noSub))).status).toBe(401);
  });

  it('JWKS 密钥轮换：未知 kid 立即触发重新拉取（cooldown=0）并接受新密钥；旧密钥 Token 仍可校验', async () => {
    const k1 = createRsaKey();
    const k2 = createRsaKey();
    const jwks = await startJwksServer([{ ...k1.publicJwk, kid: 'k1', use: 'sig', alg: 'RS256' }]);
    const config = { jwksUrl: jwks.url, issuer: ISSUER, audience: AUDIENCE, algorithms: ['RS256'] };

    const t1 = await signAsymmetric(k1.privatePem, QE_CLAIMS, { kid: 'k1' });
    expect(await verifyAsymmetricSsoToken(t1, config)).toMatchObject({ userId: QE });
    const requestsAfterFirst = jwks.requestCount();
    expect(requestsAfterFirst).toBe(1);

    // IdP 轮换：JWKS 换成只含 k2
    jwks.setKeys([{ ...k2.publicJwk, kid: 'k2', use: 'sig', alg: 'RS256' }]);
    const t2 = await signAsymmetric(k2.privatePem, LEAD_CLAIMS, { kid: 'k2' });
    expect(await verifyAsymmetricSsoToken(t2, config)).toMatchObject({ userId: 'u-gu-mingyuan' });
    expect(jwks.requestCount()).toBe(requestsAfterFirst + 1);

    // 已下线的 k1 签名 Token 重新校验失败（缓存已刷新）
    await expect(verifyAsymmetricSsoToken(t1, config)).resolves.toBeNull();
  });

  it('静态 PEM 公钥模式（无 JWKS）：RS256 验签成功；错误密钥 / 不匹配 claims 失败；算法白名单只允许声明算法', async () => {
    const key = createRsaKey();
    const other = createRsaKey();
    const config = {
      publicKeyPem: key.publicPem,
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['RS256'],
    };
    const token = await signAsymmetric(key.privatePem, QE_CLAIMS);
    expect(await verifyAsymmetricSsoToken(token, config)).toMatchObject({
      userId: QE,
      dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
    });

    const otherToken = await signAsymmetric(other.privatePem, QE_CLAIMS);
    expect(await verifyAsymmetricSsoToken(otherToken, config)).toBeNull();

    // 算法不在白名单（配置只允许 ES256，Token 为 RS256）→ 拒绝
    expect(await verifyAsymmetricSsoToken(token, { ...config, algorithms: ['ES256'] })).toBeNull();
    // 空算法白名单 → 拒绝
    expect(await verifyAsymmetricSsoToken(token, { ...config, algorithms: ['HS256'] })).toBeNull();

    // 经 resolvePrincipalFromHeaders 的端到端静态公钥模式
    const principal = await resolvePrincipalFromHeaders(
      { authorization: `Bearer ${token}` },
      { mode: 'sso', sso: config },
    );
    expect(principal?.userId).toBe(QE);
    expect(
      await resolvePrincipalFromHeaders(
        { authorization: `Bearer ${otherToken}` },
        { mode: 'sso', sso: config },
      ),
    ).toBeNull();
  });

  it('HS256 兼容模式保留：signSsoToken / verifySsoToken 可选校验 iss / aud；resolvePrincipalFromHeaders 为异步接口', async () => {
    const secret = 'pilot-sso-secret-0123456789abcdef';
    const token = signSsoToken(
      {
        userId: QE,
        displayName: '陈思远',
        roles: ['qe'],
        dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
        issuer: ISSUER,
        nowSeconds: 1_800_000_000,
      },
      secret,
    );
    expect(verifySsoToken(token, secret, 1_800_000_100)?.userId).toBe(QE);
    expect(verifySsoToken(token, secret, 1_800_000_100, { issuer: ISSUER })).not.toBeNull();
    expect(verifySsoToken(token, secret, 1_800_000_100, { issuer: 'https://other' })).toBeNull();
    expect(verifySsoToken(token, secret, 1_800_000_100, { audience: AUDIENCE })).toBeNull();
    expect(verifySsoToken(token, `${secret}-wrong`, 1_800_000_100)).toBeNull();
    expect(verifySsoToken(token, secret, 1_800_004_000)).toBeNull();

    const wrongAlg = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.x.y`;
    expect(verifySsoToken(wrongAlg, secret, 1_800_000_100)).toBeNull();

    const resolved = resolvePrincipalFromHeaders(
      { authorization: `Bearer ${token}` },
      { mode: 'sso', ssoSecret: secret, sso: { issuer: ISSUER, algorithms: ['HS256'] } },
      1_800_000_100,
    );
    expect(resolved).toBeInstanceOf(Promise);
    expect((await resolved)?.userId).toBe(QE);
    expect(
      await resolvePrincipalFromHeaders(
        { authorization: `Bearer ${token}` },
        { mode: 'sso', ssoSecret: secret },
        1_800_000_100,
      ),
    ).toMatchObject({ userId: QE, roles: ['qe'] });
  });
});
