/**
 * src/server/deploy-config.ts
 *
 * 部署模式与生产安全守卫（纯函数，可单测）：
 * - development（默认）：本地演示 / 集成测试，允许 demo SSO、演示种子与演示数据重置。
 * - production（QUALISLEUTH_DEPLOY_MODE=production 或 NODE_ENV=production）：
 *   必须使用生产 SSO（QUALISLEUTH_AUTH_MODE=sso）+ JWKS / 静态公钥（RS256 / ES256）；
 *   禁止 demo 免登录回落与 HS256 共享密钥；不自动灌入演示种子；禁用演示数据重置。
 */
import type { AuthConfig } from './auth';

export type DeployMode = 'development' | 'production';

export interface DeployConfig {
  deployMode: DeployMode;
  /** 仅 development 自动重放演示种子；production 默认启动为空库（不污染真实数据）。 */
  seedDemoData: boolean;
  /** `/api/quality/demo/reset` 仅本地 demo 模式可用。 */
  demoResetEnabled: boolean;
  /** JSON 请求体大小上限（字节）。 */
  maxBodyBytes: number;
  /** 是否要求 sso + 非对称密钥（生产为 true）。 */
  requireProductionSso: boolean;
  /** 外部策略快照 JSON 路径；生产必填，开发可选（缺省时使用内置演示策略）。 */
  policyFile: string | null;
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export function resolveDeployMode(env: Record<string, string | undefined> = process.env): DeployMode {
  if (env.QUALISLEUTH_DEPLOY_MODE === 'development') return 'development';
  if (env.QUALISLEUTH_DEPLOY_MODE === 'production') return 'production';
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}

function parseMaxBodyBytes(raw: string | undefined): number {
  if (!raw) return DEFAULT_MAX_BODY_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 16 * 1024 * 1024) {
    throw new Error(
      `QUALISLEUTH_MAX_BODY_BYTES 必须是 1024–16777216 之间的整数（当前值：${raw}）。`,
    );
  }
  return Math.floor(parsed);
}

/**
 * 计算部署配置并执行生产守卫。生产模式配置不安全时直接抛出，拒绝带病启动。
 */
export function resolveDeployConfig(
  env: Record<string, string | undefined>,
  auth: AuthConfig,
): DeployConfig {
  const deployMode = resolveDeployMode(env);
  const maxBodyBytes = parseMaxBodyBytes(env.QUALISLEUTH_MAX_BODY_BYTES?.trim());
  const policyFile = env.QUALISLEUTH_POLICY_FILE?.trim() || null;
  if (deployMode !== 'production') {
    const seedFlag = env.QUALISLEUTH_SEED_DEMO?.trim().toLowerCase();
    const resetFlag = env.QUALISLEUTH_DEMO_RESET?.trim().toLowerCase();
    return {
      deployMode,
      seedDemoData: seedFlag !== '0' && seedFlag !== 'false',
      demoResetEnabled: auth.mode === 'demo' && resetFlag !== '0' && resetFlag !== 'false',
      maxBodyBytes,
      requireProductionSso: false,
      policyFile,
    };
  }

  if (auth.mode !== 'sso') {
    throw new Error(
      '生产模式（NODE_ENV=production / QUALISLEUTH_DEPLOY_MODE=production）禁止 demo 免登录模式：请设置 QUALISLEUTH_AUTH_MODE=sso 并提供 SSO JWKS 或静态公钥。',
    );
  }
  const asymmetric = Boolean(auth.sso?.jwksUrl || auth.sso?.publicKeyPem);
  if (!asymmetric) {
    throw new Error(
      '生产模式仅允许非对称 SSO（QUALISLEUTH_SSO_JWKS_URL 或 QUALISLEUTH_SSO_PUBLIC_KEY，RS256 / ES256）；HS256 共享密钥（QUALISLEUTH_SSO_SECRET）仅用于本地测试。',
    );
  }
  if (!auth.sso?.issuer) {
    throw new Error(
      '生产模式必须配置 QUALISLEUTH_SSO_ISSUER（校验 id_token / Bearer Token 的 iss，禁止接受同 IdP 为其他应用签发的 token）。',
    );
  }
  if (!auth.sso?.audience) {
    throw new Error(
      '生产模式必须配置 QUALISLEUTH_SSO_AUDIENCE（校验 aud；OIDC 时 resolveAuthConfig 已用 clientId 回退，此处仍缺失说明未配置）。',
    );
  }
  if (auth.sso?.oidc) {
    const stateSecret = auth.sso.oidcStateSecret;
    if (!stateSecret || Buffer.byteLength(stateSecret, 'utf8') < 32) {
      throw new Error(
        '生产模式启用 OIDC 授权码登录时必须配置 QUALISLEUTH_SSO_STATE_SECRET（至少 32 字节，用于 state HMAC；禁止硬编码回退密钥）。',
      );
    }
  }
  if (!policyFile) {
    throw new Error(
      '生产模式必须通过 QUALISLEUTH_POLICY_FILE 指定经审核的策略快照 JSON（禁止使用内置演示策略）。',
    );
  }
  if (env.SOURCE_HUB_MODE?.trim().toLowerCase() !== 'http') {
    throw new Error(
      '生产模式必须设置 SOURCE_HUB_MODE=http 接入真实 Source Hub（禁止默认使用 DemoSourceHub 演示数据）。',
    );
  }
  if (!env.SOURCE_HUB_BASE_URL?.trim()) {
    throw new Error('生产模式必须配置 SOURCE_HUB_BASE_URL（真实 Source Hub 网关地址）。');
  }
  return {
    deployMode,
    seedDemoData: false,
    demoResetEnabled: false,
    maxBodyBytes,
    requireProductionSso: true,
    policyFile,
  };
}

/** 服务启动日志的安全摘要（不包含任何密钥）。 */
export function describeDeployConfig(
  config: DeployConfig,
  auth: AuthConfig,
  policyId?: string,
): string {
  return `部署模式：${config.deployMode}；认证：${auth.mode}${auth.sso?.jwksUrl ? '（JWKS RS256/ES256）' : auth.sso?.publicKeyPem ? '（静态公钥 RS256/ES256）' : ''}；策略：${policyId ?? '未加载'}${config.policyFile ? '（外部文件）' : '（开发默认）'}；演示种子：${config.seedDemoData ? '自动重放' : '关闭'}；演示重置：${config.demoResetEnabled ? '可用（仅本地 demo）' : '禁用'}；请求体上限：${config.maxBodyBytes} 字节`;
}
