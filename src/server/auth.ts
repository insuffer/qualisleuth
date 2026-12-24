/**
 * src/server/auth.ts
 *
 * Host 认证适配：
 * - demo（默认，本地验收 / 演示）：演示 SSO 目录 + HttpOnly Cookie / X-Demo-User；
 * - sso（生产接入位）：Authorization: Bearer <HS256 JWT>，由 QUALISLEUTH_SSO_SECRET 验签；
 *   不读取 Cookie / X-Demo-User，无默认账号回落，禁用演示登录。
 * 两种模式都只从服务端解析 / 校验 Principal，绝不接受请求体 / 查询参数自报的角色或数据范围。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  importSPKI,
  jwtVerify,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
  type JWTPayload,
} from 'jose';
import { z } from 'zod';
import { dataScopeSchema, principalSchema, roleCodeSchema, type Principal } from '../../shared/quality-contract';

export type AuthMode = 'demo' | 'sso';

/** OIDC 授权码登录配置（QualiRoot SSO 网关 / 任意 OIDC IdP）；不配置时仅支持 Bearer Token API 调用。 */
export interface OidcLoginConfig {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** 回调地址；省略时按请求 Origin 拼接 `/api/auth/sso/callback`（建议生产显式配置）。 */
  redirectUri?: string;
  /** 默认 `openid profile`。 */
  scopes?: string;
  /** 登录成功后的前端跳转路径（默认 `/`，仅允许站内相对路径）。 */
  postLoginRedirect?: string;
  /** 会话 Cookie 有效秒数（默认 28800 = 8h）。 */
  sessionTtlSec?: number;
}

export interface SsoSessionStoreLike {
  create(principal: Principal, ttlSec?: number): string;
  get(id: string): Principal | null;
  delete(id: string): void;
  size?(): number;
}

/** 服务端不透明会话（HttpOnly Cookie）存储；单进程内存，重启失效（仅本地 dev / 测试默认）。 */
export class SsoSessionStore implements SsoSessionStoreLike {
  private readonly sessions = new Map<string, { principal: Principal; expiresAt: number }>();
  private readonly nowMs: () => number;

  constructor(nowMs: () => number = () => Date.now()) {
    this.nowMs = nowMs;
  }

  create(principal: Principal, ttlSec = 28_800): string {
    this.prune();
    const id = randomBytes(32).toString('base64url');
    this.sessions.set(id, { principal, expiresAt: this.nowMs() + ttlSec * 1000 });
    return id;
  }

  get(id: string): Principal | null {
    const entry = this.sessions.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= this.nowMs()) {
      this.sessions.delete(id);
      return null;
    }
    return entry.principal;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  size(): number {
    this.prune();
    return this.sessions.size;
  }

  private prune(): void {
    const now = this.nowMs();
    for (const [id, entry] of this.sessions) {
      if (entry.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

const ENV_DEFAULT_SESSION_STORES = new WeakSet<SsoSessionStore>();

function createEnvDefaultSessionStore(): SsoSessionStore {
  const store = new SsoSessionStore();
  ENV_DEFAULT_SESSION_STORES.add(store);
  return store;
}

/** 仅供 createApp：识别 resolveAuthConfig 创建的临时内存默认 store，以便替换为 SQLite 共享会话存储。 */
export function isEnvDefaultSessionStore(store: unknown): boolean {
  return store instanceof SsoSessionStore && ENV_DEFAULT_SESSION_STORES.has(store);
}

export const SSO_SESSION_COOKIE = 'ql_sso_session';
export const SSO_STATE_COOKIE = 'ql_sso_state';

export interface SsoJwksConfig {
  jwksUrl?: string;
  /** PEM 编码公钥（与 jwksUrl 二选一；适合无 JWKS 端点的静态公钥）。 */
  publicKeyPem?: string;
  issuer?: string;
  audience?: string;
  /** 允许的签名算法（默认 ['RS256','ES256']；HS256 共享密钥仅作本地测试兼容）。 */
  algorithms?: string[];
  clockToleranceSec?: number;
  /** 可选：OIDC 授权码登录（/api/auth/sso/login → IdP → /api/auth/sso/callback）。 */
  oidc?: OidcLoginConfig;
  /** OIDC state HMAC 签名密钥（QUALISLEUTH_SSO_STATE_SECRET，缺省回退显式 clientSecret；禁止硬编码回退）。 */
  oidcStateSecret?: string;
  /** 会话 Cookie 存储；resolveAuthConfig / createApp 默认创建（SQLite 共享存储）。 */
  sessionStore?: SsoSessionStoreLike;
}

export interface AuthConfig {
  mode: AuthMode;
  /** 本地集成测试兼容的 HS256 共享密钥（≥16 字节）。 */
  ssoSecret?: string;
  /** 生产 SSO：RS256/ES256 + JWKS 或静态公钥。 */
  sso?: SsoJwksConfig;
}

export function resolveAuthConfig(env: Record<string, string | undefined> = process.env): AuthConfig {
  const mode: AuthMode = env.QUALISLEUTH_AUTH_MODE === 'sso' ? 'sso' : 'demo';
  const ssoSecret = env.QUALISLEUTH_SSO_SECRET;
  const jwksUrl = env.QUALISLEUTH_SSO_JWKS_URL?.trim() || undefined;
  const publicKeyRaw = env.QUALISLEUTH_SSO_PUBLIC_KEY?.trim();
  const publicKeyPem = publicKeyRaw ? publicKeyRaw.replace(/\\n/g, '\n') : undefined;
  const issuer = env.QUALISLEUTH_SSO_ISSUER?.trim() || undefined;
  const audience = env.QUALISLEUTH_SSO_AUDIENCE?.trim() || undefined;
  const algorithms = env.QUALISLEUTH_SSO_ALGORITHMS
    ? env.QUALISLEUTH_SSO_ALGORITHMS.split(',').map((item) => item.trim()).filter(Boolean)
    : ['RS256', 'ES256'];

  // 可选 OIDC 授权码登录（QualiRoot SSO 网关）：三个必填项必须同时给出。
  const oidcAuthorizeUrl = env.QUALISLEUTH_SSO_AUTHORIZE_URL?.trim() || undefined;
  const oidcTokenUrl = env.QUALISLEUTH_SSO_TOKEN_URL?.trim() || undefined;
  const oidcClientId = env.QUALISLEUTH_SSO_CLIENT_ID?.trim() || undefined;
  const oidcClientSecret = env.QUALISLEUTH_SSO_CLIENT_SECRET?.trim() || undefined;
  const oidcStateSecret = env.QUALISLEUTH_SSO_STATE_SECRET?.trim() || oidcClientSecret;
  const oidcRedirectUri = env.QUALISLEUTH_SSO_REDIRECT_URI?.trim() || undefined;
  const oidcScopes = env.QUALISLEUTH_SSO_SCOPE?.trim() || undefined;
  const oidcPostLoginRedirect = env.QUALISLEUTH_SSO_POST_LOGIN_REDIRECT?.trim() || undefined;
  const oidcSessionTtlRaw = env.QUALISLEUTH_SSO_SESSION_TTL_SEC?.trim();
  const oidcSessionTtlSec = oidcSessionTtlRaw ? Number(oidcSessionTtlRaw) : undefined;
  const anyOidc = Boolean(oidcAuthorizeUrl || oidcTokenUrl || oidcClientId);
  if (anyOidc && !(oidcAuthorizeUrl && oidcTokenUrl && oidcClientId)) {
    throw new Error(
      'OIDC 登录配置不完整：QUALISLEUTH_SSO_AUTHORIZE_URL、QUALISLEUTH_SSO_TOKEN_URL、QUALISLEUTH_SSO_CLIENT_ID 必须同时配置。',
    );
  }
  if (anyOidc && !oidcStateSecret) {
    throw new Error(
      'OIDC 登录必须配置 QUALISLEUTH_SSO_STATE_SECRET（state HMAC 签名密钥，生产至少 32 字节）或显式 client_secret；禁止使用内置回退密钥。',
    );
  }
  const oidc: OidcLoginConfig | undefined = anyOidc
    ? {
        authorizeUrl: oidcAuthorizeUrl!,
        tokenUrl: oidcTokenUrl!,
        clientId: oidcClientId!,
        ...(oidcClientSecret ? { clientSecret: oidcClientSecret } : {}),
        ...(oidcRedirectUri ? { redirectUri: oidcRedirectUri } : {}),
        ...(oidcScopes ? { scopes: oidcScopes } : {}),
        ...(oidcPostLoginRedirect ? { postLoginRedirect: oidcPostLoginRedirect } : {}),
        ...(oidcSessionTtlSec && Number.isFinite(oidcSessionTtlSec) && oidcSessionTtlSec > 0
          ? { sessionTtlSec: Math.floor(oidcSessionTtlSec) }
          : {}),
      }
    : undefined;
  // OIDC 的 id_token 默认 aud = client_id；若显式配置了 audience 则以其为准。
  const effectiveAudience = audience ?? oidc?.clientId;

  if (mode === 'demo') return { mode };

  if (jwksUrl || publicKeyPem) {
    return {
      mode,
      sso: {
        ...(jwksUrl ? { jwksUrl } : {}),
        ...(publicKeyPem ? { publicKeyPem } : {}),
        ...(issuer ? { issuer } : {}),
        ...(effectiveAudience ? { audience: effectiveAudience } : {}),
        algorithms,
        ...(oidc ? { oidc } : {}),
        ...(oidcStateSecret ? { oidcStateSecret } : {}),
        sessionStore: createEnvDefaultSessionStore(),
      },
    };
  }
  if (ssoSecret && ssoSecret.length >= 16) {
    return {
      mode,
      ssoSecret,
      ...(issuer || effectiveAudience || oidc
        ? {
            sso: {
              ...(issuer ? { issuer } : {}),
              ...(effectiveAudience ? { audience: effectiveAudience } : {}),
              algorithms: ['HS256'],
              ...(oidc ? { oidc } : {}),
              ...(oidcStateSecret ? { oidcStateSecret } : {}),
              sessionStore: createEnvDefaultSessionStore(),
            },
          }
        : {}),
    };
  }
  throw new Error(
    'QUALISLEUTH_AUTH_MODE=sso 需要 QUALISLEUTH_SSO_JWKS_URL 或 QUALISLEUTH_SSO_PUBLIC_KEY（推荐 RS256/ES256），或本地测试用 ≥16 字节的 QUALISLEUTH_SSO_SECRET。',
  );
}

/* ------------------------------------------------------------------ */
/* SSO Bearer Token（HS256 JWT）                                       */
/* ------------------------------------------------------------------ */

const ssoClaimsSchema = z.object({
  sub: z.string().min(1),
  name: z.string().min(1),
  roles: z.array(roleCodeSchema).min(1),
  dataScope: dataScopeSchema,
  exp: z.number().int().positive(),
  iat: z.number().int().positive().optional(),
  iss: z.string().min(1).optional(),
});

export type SsoClaims = z.infer<typeof ssoClaimsSchema>;

export interface SsoTokenInput {
  userId: string;
  displayName: string;
  roles: Principal['roles'];
  dataScope: Principal['dataScope'];
  ttlSeconds?: number;
  issuer?: string;
  nowSeconds?: number;
}

function signSegment(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

/** 签发 HS256 JWT（供 QualiRoot SSO 网关 / 本地集成测试使用）。 */
export function signSsoToken(input: SsoTokenInput, secret: string): string {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload: SsoClaims = {
    sub: input.userId,
    name: input.displayName,
    roles: input.roles,
    dataScope: input.dataScope,
    iat: now,
    exp: now + (input.ttlSeconds ?? 3600),
    ...(input.issuer ? { iss: input.issuer } : {}),
  };
  const head = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = signSegment(`${head}.${body}`, secret);
  return `${head}.${body}.${signature}`;
}

/** 校验 HS256 JWT 并映射为 Principal；任何失败（算法、签名、过期、claims、issuer/audience）返回 null（fail closed）。 */
export function verifySsoToken(
  token: string,
  secret: string,
  nowSeconds?: number,
  expected?: { issuer?: string; audience?: string },
): Principal | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, signature] = parts;
  if (!head || !body || !signature) return null;
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || typeof header !== 'object' || (header as { alg?: unknown }).alg !== 'HS256') return null;
  const expectedSignature = signSegment(`${head}.${body}`, secret);
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (providedBuffer.length !== expectedBuffer.length || !timingSafeEqual(providedBuffer, expectedBuffer)) {
    return null;
  }
  let rawClaims: unknown;
  try {
    rawClaims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = ssoClaimsSchema.safeParse(rawClaims);
  if (!parsed.success) return null;
  const raw = rawClaims as Record<string, unknown>;
  if (expected?.issuer && raw.iss !== expected.issuer) return null;
  if (expected?.audience) {
    const aud = raw.aud;
    const audienceOk = typeof aud === 'string' ? aud === expected.audience : Array.isArray(aud) && aud.includes(expected.audience);
    if (!audienceOk) return null;
  }
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (parsed.data.exp <= now) return null;
  if (parsed.data.iat !== undefined && parsed.data.iat > now + 300) return null;
  const principal = principalSchema.safeParse({
    userId: parsed.data.sub,
    displayName: parsed.data.name,
    roles: parsed.data.roles,
    dataScope: parsed.data.dataScope,
  });
  return principal.success ? principal.data : null;
}

/* ------------------------------------------------------------------ */
/* 生产 SSO：RS256 / ES256（JWKS 或静态 PEM 公钥）                      */
/* ------------------------------------------------------------------ */

type ResolvedPublicKey = Awaited<ReturnType<typeof importSPKI>>;

const jwksResolvers = new WeakMap<SsoJwksConfig, JWTVerifyGetKey>();
const staticPublicKeys = new WeakMap<SsoJwksConfig, Map<string, Promise<ResolvedPublicKey>>>();

function resolveJwksResolver(config: SsoJwksConfig): JWTVerifyGetKey {
  if (!config.jwksUrl) throw new Error('SSO 配置缺少 jwksUrl。');
  let resolver = jwksResolvers.get(config);
  if (!resolver) {
    // cooldownDuration: 0 → 遇到未知 kid 立即刷新 JWKS（支持 IdP 密钥轮换）；cacheMaxAge 10 分钟。
    resolver = createRemoteJWKSet(new URL(config.jwksUrl), {
      cooldownDuration: 0,
      cacheMaxAge: 600_000,
      timeoutDuration: 5_000,
    });
    jwksResolvers.set(config, resolver);
  }
  return resolver;
}

function resolveStaticPublicKey(config: SsoJwksConfig, algorithm: string): Promise<ResolvedPublicKey> {
  let keys = staticPublicKeys.get(config);
  if (!keys) {
    keys = new Map();
    staticPublicKeys.set(config, keys);
  }
  let key = keys.get(algorithm);
  if (!key) {
    key = importSPKI(config.publicKeyPem ?? '', algorithm);
    keys.set(algorithm, key);
  }
  return key;
}

function principalFromJwtPayload(payload: JWTPayload): Principal | null {
  const raw = payload as Record<string, unknown>;
  const parsed = principalSchema.safeParse({
    userId: raw.sub,
    displayName: raw.name ?? raw.preferred_username ?? raw.email,
    roles: raw.roles,
    dataScope: raw.dataScope ?? raw.data_scope,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * 校验非对称签名 JWT（RS256 / ES256 / PS256，JWKS 自动轮换或静态 PEM 公钥）：
 * - 显式 algorithms 白名单（拒绝 HS256 / none 算法混淆）；
 * - issuer / audience / exp / 时钟偏差由 jose 校验；claims 经 principalSchema 严格校验；
 * - 任何失败返回 null（调用方返回 401 fail closed）。
 */
export async function verifyAsymmetricSsoToken(token: string, config: SsoJwksConfig): Promise<Principal | null> {
  const allowed = (config.algorithms && config.algorithms.length > 0 ? config.algorithms : ['RS256', 'ES256']).filter(
    (alg): alg is 'RS256' | 'ES256' | 'PS256' => alg === 'RS256' || alg === 'ES256' || alg === 'PS256',
  );
  if (allowed.length === 0) return null;
  if (!config.jwksUrl && !config.publicKeyPem) return null;
  try {
    const headerAlg = decodeProtectedHeader(token).alg;
    if (typeof headerAlg !== 'string' || !(allowed as string[]).includes(headerAlg)) return null;
    const options: JWTVerifyOptions = {
      algorithms: allowed,
      clockTolerance: config.clockToleranceSec ?? 5,
    };
    if (config.issuer) options.issuer = config.issuer;
    if (config.audience) options.audience = config.audience;
    const result = config.jwksUrl
      ? await jwtVerify(token, resolveJwksResolver(config), options)
      : await jwtVerify(token, await resolveStaticPublicKey(config, headerAlg), options);
    return principalFromJwtPayload(result.payload);
  } catch {
    return null;
  }
}

export const DEMO_COOKIE_NAME = 'ql_demo_user';

export const DEMO_USERS: Record<string, Principal> = {
  'u-chen-siyuan': {
    userId: 'u-chen-siyuan',
    displayName: '陈思远',
    roles: ['qe'],
    dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] },
  },
  'u-zhou-lan': {
    userId: 'u-zhou-lan',
    displayName: '周岚',
    roles: ['qe'],
    dataScope: { factories: ['苏州二厂'], lines: ['机加 02 线'], products: ['电机壳体 M-220'] },
  },
  'u-lin-hao': {
    userId: 'u-lin-hao',
    displayName: '林浩',
    roles: ['qe'],
    dataScope: { factories: ['东莞一厂'], lines: ['组装 01 线'], products: ['FPC 连接器 C-08'] },
  },
  'u-supervisor': {
    userId: 'u-supervisor',
    displayName: '王主管',
    roles: ['quality_supervisor'],
    dataScope: { factories: ['苏州二厂'] },
  },
  'u-gu-mingyuan': {
    userId: 'u-gu-mingyuan',
    displayName: '顾明远',
    roles: ['quality_lead'],
    dataScope: { allowAll: true },
  },
  'u-process-wang': {
    userId: 'u-process-wang',
    displayName: '王工',
    roles: ['process_engineer'],
    dataScope: { allowAll: true },
  },
  'u-equipment-li': {
    userId: 'u-equipment-li',
    displayName: '李工',
    roles: ['equipment_engineer'],
    dataScope: { allowAll: true },
  },
  'u-customer-zhao': {
    userId: 'u-customer-zhao',
    displayName: '赵敏',
    roles: ['customer_quality'],
    dataScope: { allowAll: true },
  },
  'u-auditor-li': {
    userId: 'u-auditor-li',
    displayName: '李静',
    roles: ['auditor'],
    dataScope: { allowAll: true },
  },
};

export const DEMO_USER_LIST = Object.values(DEMO_USERS);

export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const output: Record<string, string> = {};
  if (!header) return output;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) {
      try {
        output[key] = decodeURIComponent(value);
      } catch {
        // 畸形 % 编码回退原值，不能让 Cookie 解析抛 500。
        output[key] = value;
      }
    }
  }
  return output;
}

export async function resolvePrincipalFromHeaders(
  headers: {
    cookie?: string | null;
    demoUser?: string | null;
    authorization?: string | null;
  },
  auth: AuthConfig = { mode: 'demo' },
  nowSeconds?: number,
): Promise<Principal | null> {
  if (auth.mode === 'sso') {
    const authorization = headers.authorization?.trim();
    if (authorization?.startsWith('Bearer ')) {
      const token = authorization.slice('Bearer '.length).trim();
      if (!token) return null;
      if (auth.sso?.jwksUrl || auth.sso?.publicKeyPem) {
        return verifyAsymmetricSsoToken(token, auth.sso);
      }
      if (auth.ssoSecret) {
        const expected =
          auth.sso?.issuer || auth.sso?.audience
            ? {
                ...(auth.sso.issuer ? { issuer: auth.sso.issuer } : {}),
                ...(auth.sso.audience ? { audience: auth.sso.audience } : {}),
              }
            : undefined;
        return verifySsoToken(token, auth.ssoSecret, nowSeconds, expected);
      }
      return null;
    }
    // 浏览器 OIDC 授权码登录后签发的不透明会话 Cookie（HttpOnly）；与 Bearer Token 二选一。
    if (auth.sso?.sessionStore) {
      const cookies = parseCookieHeader(headers.cookie);
      const sid = cookies[SSO_SESSION_COOKIE];
      if (sid) return auth.sso.sessionStore.get(sid);
    }
    return null;
  }
  const fromHeader = headers.demoUser?.trim();
  if (fromHeader && DEMO_USERS[fromHeader]) return DEMO_USERS[fromHeader]!;
  const cookies = parseCookieHeader(headers.cookie);
  const fromCookie = cookies[DEMO_COOKIE_NAME];
  if (fromCookie && DEMO_USERS[fromCookie]) return DEMO_USERS[fromCookie]!;
  return null;
}

export function sessionCookie(userId: string): string {
  return `${DEMO_COOKIE_NAME}=${encodeURIComponent(userId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;
}
