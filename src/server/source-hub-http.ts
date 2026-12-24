/**
 * src/server/source-hub-http.ts
 *
 * 生产 Source Hub HTTP 适配器（P0-7 接入位）：
 * - 把 ToolProxy 的工具调用转发到既有 Source Hub / 质量数据网关：POST {baseUrl}/tools/{toolId}/execute；
 * - 凭据仅保存在 Host 侧环境变量（SOURCE_HUB_TOKEN），绝不回传 Runner / Trace；
 * - 响应必须满足 `sourceHubToolResultSchema`（asOf / observedAt / recordIds / limitations 等口径由网关负责）；
 * - HTTP 超时 / 网络错误 / 429 / 5xx 归类为可重试（由 ToolProxy 在总 deadline 内按 retryBackoffMs 退避）；
 * - 未配置 SOURCE_HUB_MODE=http 时继续使用 DemoSourceHub（本地演示确定性数据）。
 */
import {
  SourceHubExecutionError,
  sourceHubToolResultSchema,
  type SourceHubPort,
  type SourceHubRequestContext,
  type SourceHubToolResult,
} from '../quality/harness/tool-proxy';
import { DemoSourceHub } from './demo-tools';

export interface HttpSourceHubOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export class HttpSourceHub implements SourceHubPort {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpSourceHubOptions) {
    if (!options.baseUrl || !/^https?:\/\//i.test(options.baseUrl)) {
      throw new Error('HttpSourceHub 需要 http(s):// 开头的 baseUrl。');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15_000;
    this.extraHeaders = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async execute(toolId: string, params: unknown, context: SourceHubRequestContext): Promise<SourceHubToolResult> {
    const budgetMs = Math.max(1, context.timeoutMs && context.timeoutMs > 0 ? context.timeoutMs : this.timeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/tools/${encodeURIComponent(toolId)}/execute`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
            ...(context.requestId ? { 'X-Request-Id': context.requestId } : {}),
            ...this.extraHeaders,
          },
          body: JSON.stringify({
            toolId,
            params,
            caseId: context.caseId,
            runId: context.runId,
            requestId: context.requestId,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new SourceHubExecutionError('TIMEOUT', `Source Hub 网关调用 ${toolId} 超时（${budgetMs}ms）。`, true);
        }
        throw new SourceHubExecutionError(
          'NETWORK',
          `无法连接 Source Hub 网关：${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }

      if (response.status === 429 || response.status >= 500) {
        throw new SourceHubExecutionError(
          'UNAVAILABLE',
          `Source Hub 网关暂时不可用（HTTP ${response.status}）。`,
          true,
        );
      }
      if (response.status === 404) {
        throw new SourceHubExecutionError('SOURCE_ERROR', `Source Hub 网关未注册工具 ${toolId}（HTTP 404）。`, false);
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new SourceHubExecutionError(
          'SOURCE_ERROR',
          `Source Hub 网关拒绝请求（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
          false,
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new SourceHubExecutionError('SOURCE_ERROR', 'Source Hub 网关返回了非 JSON 响应。', false);
      }
      const candidate =
        payload && typeof payload === 'object' && 'data' in payload
          ? (payload as { data: unknown }).data
          : payload;
      const parsed = sourceHubToolResultSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new SourceHubExecutionError(
          'VALIDATION',
          `Source Hub 网关响应不符合契约：${parsed.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ')}`,
          false,
        );
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface SourceHubSelection {
  sourceHub: SourceHubPort;
  mode: 'demo' | 'http';
  baseUrl?: string;
}

/** 按部署环境选择 Source Hub：默认 demo；SOURCE_HUB_MODE=http 时强制要求 SOURCE_HUB_BASE_URL。 */
export function createSourceHubFromEnv(
  env: Record<string, string | undefined> = process.env,
  now: () => Date = () => new Date(),
): SourceHubSelection {
  const mode = env.SOURCE_HUB_MODE?.trim().toLowerCase() === 'http' ? 'http' : 'demo';
  if (mode === 'http') {
    const baseUrl = env.SOURCE_HUB_BASE_URL?.trim();
    if (!baseUrl) {
      throw new Error('SOURCE_HUB_MODE=http 需要配置 SOURCE_HUB_BASE_URL（Source Hub 质量数据网关地址）。');
    }
    const timeoutMs = Number(env.SOURCE_HUB_TIMEOUT_MS ?? 15_000);
    return {
      sourceHub: new HttpSourceHub({
        baseUrl,
        token: env.SOURCE_HUB_TOKEN?.trim() || undefined,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000,
      }),
      mode,
      baseUrl,
    };
  }
  return { sourceHub: new DemoSourceHub(now), mode };
}
