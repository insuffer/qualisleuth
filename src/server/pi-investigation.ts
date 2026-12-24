/**
 * src/server/pi-investigation.ts
 *
 * Pi Runtime 真实模型接入（Host 侧配置与模型目录生成）：
 * - 通过环境变量指向任意 OpenAI 兼容 / Pi 支持的模型端点（QUALISLEUTH_PI_*），
 *   或复用已有 Pi agent 目录（QUALISLEUTH_PI_AGENT_DIR，含 models.json / settings.json / auth.json）；
 * - 自动生成的 agent 目录只写 baseUrl / provider / model 与 apiKey 的环境变量引用（`$VAR`），
 *   不把密钥明文写入 models.json（若通过 `QUALISLEUTH_PI_API_KEY_ENV` 引用其他环境变量）；
 * - 真正的 Run 仍由 container/agent-runner 的 PiRuntimeBridge 执行：只注册 Host 授权工具，
 *   模型发起的每次工具调用都必须回到 Host Harness ToolProxy 裁决并登记 Evidence。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface PiRuntimeConfig {
  providerId: string;
  modelId: string;
  /** Pi 的 provider API 协议（默认 openai-completions；见 Pi models.json 文档）。 */
  api?: string;
  baseUrl?: string;
  /** 运行时密钥（仅保存在进程内存，不通过 API 返回）。 */
  apiKey?: string;
  /** 写入 models.json 的 apiKey 表达式（如 `$QUALISLEUTH_PI_API_KEY`）；缺省时仅在显式程序化配置里使用明文（测试用）。 */
  apiKeyRef?: string;
  /** Pi agent 目录（models.json / settings.json / auth.json 所在目录）。 */
  agentDir?: string;
  /** true：models.json 与 settings.json 由服务按 baseUrl / modelId 生成；false：沿用已有目录。 */
  generated: boolean;
  cwd?: string;
  /** 单次 Run 最大 Agent 轮数（默认取策略 maxEvidenceRounds）。 */
  maxTurns?: number;
  /** 单次 Run 超时（默认 120000ms），超时调用 bridge.abort。 */
  timeoutMs?: number;
}

export const PI_DEFAULT_PROVIDER = 'qualisleuth';
export const PI_DEFAULT_API = 'openai-completions';
export const PI_DEFAULT_TIMEOUT_MS = 120_000;

function positiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/**
 * 从环境变量解析 Pi Runtime 配置：
 * - `QUALISLEUTH_PI_AGENT_DIR`：复用已有 Pi agent 目录（配置最完整，可直接沿用 models.json / auth.json）；
 * - 否则需要 `QUALISLEUTH_PI_BASE_URL` + `QUALISLEUTH_PI_MODEL` + `QUALISLEUTH_PI_API_KEY`
 *   （或 `QUALISLEUTH_PI_API_KEY_ENV` 指向另一个环境变量名，避免把密钥再复制一份）；
 * - 可选：`QUALISLEUTH_PI_PROVIDER`（默认 qualisleuth）、`QUALISLEUTH_PI_API`（默认 openai-completions）、
 *   `QUALISLEUTH_PI_MAX_TURNS`、`QUALISLEUTH_PI_TIMEOUT_MS`、`QUALISLEUTH_PI_CWD`。
 * 未配置任何 QUALISLEUTH_PI_* 时返回 null（Pi 调查接口返回 503，不影响其它功能）。
 */
export function resolvePiRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): PiRuntimeConfig | null {
  const agentDir = env.QUALISLEUTH_PI_AGENT_DIR?.trim() || undefined;
  const baseUrl = env.QUALISLEUTH_PI_BASE_URL?.trim() || undefined;
  const modelId = env.QUALISLEUTH_PI_MODEL?.trim() || undefined;
  const keyEnvName = env.QUALISLEUTH_PI_API_KEY_ENV?.trim() || undefined;
  const directKey = env.QUALISLEUTH_PI_API_KEY?.trim() || undefined;
  const referencedKey = keyEnvName ? env[keyEnvName]?.trim() || undefined : undefined;
  const apiKey = directKey ?? referencedKey;
  const providerId = env.QUALISLEUTH_PI_PROVIDER?.trim() || PI_DEFAULT_PROVIDER;
  const api = env.QUALISLEUTH_PI_API?.trim() || PI_DEFAULT_API;
  const cwd = env.QUALISLEUTH_PI_CWD?.trim() || undefined;
  const maxTurns = positiveInt(env.QUALISLEUTH_PI_MAX_TURNS);
  const timeoutMs = positiveInt(env.QUALISLEUTH_PI_TIMEOUT_MS);

  const configured = Boolean(agentDir || baseUrl || modelId || apiKey || keyEnvName);
  if (!configured) return null;

  if (agentDir) {
    return {
      providerId,
      modelId: modelId ?? 'default',
      api,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(directKey ? { apiKeyRef: '$QUALISLEUTH_PI_API_KEY' } : referencedKey && keyEnvName ? { apiKeyRef: `$${keyEnvName}` } : {}),
      agentDir,
      generated: false,
      ...(cwd ? { cwd } : {}),
      ...(maxTurns ? { maxTurns } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    };
  }

  const missing: string[] = [];
  if (!baseUrl) missing.push('QUALISLEUTH_PI_BASE_URL');
  if (!modelId) missing.push('QUALISLEUTH_PI_MODEL');
  if (!apiKey) missing.push('QUALISLEUTH_PI_API_KEY（或 QUALISLEUTH_PI_API_KEY_ENV）');
  if (missing.length > 0) {
    throw new Error(
      `QUALISLEUTH_PI_* 配置不完整：缺少 ${missing.join('、')}。可改用 QUALISLEUTH_PI_AGENT_DIR 指向已有 Pi agent 目录。`,
    );
  }

  const apiKeyRef = directKey ? '$QUALISLEUTH_PI_API_KEY' : `$${keyEnvName!}`;
  return {
    providerId,
    modelId: modelId!,
    api,
    baseUrl: baseUrl!,
    apiKey: apiKey!,
    apiKeyRef,
    generated: true,
    ...(cwd ? { cwd } : {}),
    ...(maxTurns ? { maxTurns } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

/**
 * 确保生成模式的 agent 目录存在 models.json + settings.json（默认写入 data/pi-agent）。
 * 外部目录模式原样返回；程序化显式配置若未提供 apiKeyRef，则把 apiKey 写入临时目录（仅测试 / 受控环境）。
 */
export async function preparePiRuntimeConfig(
  config: PiRuntimeConfig,
  defaultAgentDir?: string,
): Promise<PiRuntimeConfig> {
  if (!config.generated) return config;
  if (!config.baseUrl || !config.modelId) {
    throw new Error('生成 Pi agent 目录需要 baseUrl 与 modelId。');
  }
  const agentDir = config.agentDir ?? defaultAgentDir;
  if (!agentDir) throw new Error('缺少 Pi agent 目录（请传入 QUALISLEUTH_PI_AGENT_DIR 或默认数据目录）。');
  await mkdir(agentDir, { recursive: true });
  const apiKeyValue = config.apiKeyRef ?? config.apiKey ?? '';
  const models = {
    providers: {
      [config.providerId]: {
        baseUrl: config.baseUrl,
        api: config.api ?? PI_DEFAULT_API,
        apiKey: apiKeyValue,
        models: [{ id: config.modelId, name: config.modelId }],
      },
    },
  };
  const settings = {
    defaultProvider: config.providerId,
    defaultModel: config.modelId,
  };
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(models, null, 2), 'utf8');
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
  return { ...config, agentDir };
}

/** 对外可见的 Pi 运行配置摘要（不含密钥）。 */
export function piRuntimeSummary(config: PiRuntimeConfig | null): {
  configured: boolean;
  mode: 'generated' | 'external' | null;
  provider: string | null;
  model: string | null;
  api: string | null;
  baseUrl: string | null;
} {
  if (!config) {
    return { configured: false, mode: null, provider: null, model: null, api: null, baseUrl: null };
  }
  return {
    configured: true,
    mode: config.generated ? 'generated' : 'external',
    provider: config.providerId,
    model: config.modelId,
    api: config.api ?? null,
    baseUrl: config.baseUrl ?? null,
  };
}
