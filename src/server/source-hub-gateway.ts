/**
 * src/server/source-hub-gateway.ts
 *
 * 参考 Source Hub 质量数据网关（可独立进程部署，用于 SOURCE_HUB_MODE=http 联调 / 本地验收）：
 * - `POST /tools/:toolId/execute`：校验 Bearer Token（SOURCE_HUB_GATEWAY_TOKEN）、请求体与工具白名单，
 *   调用上游适配器（默认 DemoSourceHub，可注入真实 MES / SPC / 知识库 Adapter），响应前按
 *   `sourceHubToolResultSchema` 校验契约（asOf / observedAt / recordIds / limitations / status 等）；
 * - `GET /tools`：工具目录；`GET /health`：健康检查（无需认证，便于探活）；
 * - 真实部署时将上游适配器替换为质检记录 / SPC / QMS / 知识库系统，本文件示范网关侧鉴权、
 *   错误分类、契约校验与请求追踪（X-Request-Id 透传），不包含任何真实凭据。
 *
 * 启动：`npm run source-hub`（默认 127.0.0.1:9911；环境变量 SOURCE_HUB_GATEWAY_PORT / SOURCE_HUB_GATEWAY_HOST /
 * SOURCE_HUB_GATEWAY_TOKEN）。
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  sourceHubToolResultSchema,
  type SourceHubPort,
  type SourceHubRequestContext,
  type SourceHubToolResult,
} from '../quality/harness/tool-proxy';
import { DemoSourceHub } from './demo-tools';

export const SOURCE_HUB_GATEWAY_TOOL_IDS = [
  'spi.get_thickness',
  'spc.get_profile',
  'knowledge.search_similar',
  'mes.query_lots',
  'xray.inspect_joints',
  'lab.cross_section',
  'equipment.query_logs',
] as const;

const GATEWAY_TOOL_CATALOG: Array<{ id: string; description: string }> = [
  { id: 'spi.get_thickness', description: 'SPI 锡厚测量（按产线 / 时间窗，只读）' },
  { id: 'spc.get_profile', description: 'SPC 炉温曲线峰值与基线（只读）' },
  { id: 'knowledge.search_similar', description: '已审核相似历史案例检索（参考材料）' },
  { id: 'mes.query_lots', description: 'MES 批次与疑似异常批次查询（只读）' },
  { id: 'xray.inspect_joints', description: 'X-Ray 焊点空洞检查（只读，阈值待专家确认）' },
  { id: 'lab.cross_section', description: '切片分析 IMC 与裂纹观察（只读，标准待专家确认）' },
  { id: 'equipment.query_logs', description: '设备日志事件与报警查询（只读）' },
];

const executeBodySchema = z.object({
  toolId: z.string().min(1).optional(),
  params: z.unknown(),
  caseId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});

export interface SourceHubGatewayOptions {
  /** 网关访问令牌（Bearer）；设置后所有 /tools 接口必须携带。 */
  token?: string;
  /** 上游适配器；默认 DemoSourceHub（确定性演示数据）。 */
  upstream?: SourceHubPort;
  now?: () => Date;
  /** 允许的工具白名单；默认 7 个演示 / 只读质量工具。 */
  toolIds?: readonly string[];
  /** 单次 Gateway→上游 / 响应超时预算（ms），仅作为后续真实适配器超时依据。 */
  upstreamTimeoutMs?: number;
}

function unauthorized(c: Context): Response {
  return c.json(
    { error: { code: 'UNAUTHORIZED', message: 'Source Hub Gateway 需要有效的 Authorization: Bearer 令牌。' } },
    { status: 401 },
  );
}

function tokenMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createSourceHubGateway(options: SourceHubGatewayOptions = {}): Hono {
  const upstream = options.upstream ?? new DemoSourceHub(options.now);
  const allowedTools = new Set<string>(options.toolIds ?? SOURCE_HUB_GATEWAY_TOOL_IDS);
  const gateway = new Hono();

  gateway.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'qualisleuth-source-hub-gateway',
      serverNow: (options.now?.() ?? new Date()).toISOString(),
      tools: [...allowedTools],
      authRequired: Boolean(options.token),
    }),
  );

  gateway.use('/tools/*', async (c, next) => {
    if (options.token) {
      const authorization = c.req.header('authorization') ?? '';
      const provided = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
      if (!provided || !tokenMatches(options.token, provided)) return unauthorized(c);
    }
    await next();
  });
  gateway.use('/tools', async (c, next) => {
    if (options.token) {
      const authorization = c.req.header('authorization') ?? '';
      const provided = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
      if (!provided || !tokenMatches(options.token, provided)) return unauthorized(c);
    }
    await next();
  });

  gateway.get('/tools', (c) =>
    c.json({
      data: GATEWAY_TOOL_CATALOG.filter((tool) => allowedTools.has(tool.id)),
    }),
  );

  gateway.post('/tools/:toolId/execute', async (c) => {
    const toolId = c.req.param('toolId');
    const requestId = c.req.header('x-request-id')?.trim() || `REQ-GW-${randomUUID().slice(0, 8)}`;
    if (!allowedTools.has(toolId)) {
      return c.json(
        { error: { code: 'TOOL_NOT_FOUND', message: `Source Hub Gateway 未注册工具 ${toolId}。`, requestId } },
        { status: 404 },
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text()) as unknown;
    } catch {
      return c.json({ error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON。', requestId } }, { status: 400 });
    }
    const parsed = executeBodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_FAILED',
            message: `请求体不合法：${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
            requestId,
          },
        },
        { status: 400 },
      );
    }
    if (parsed.data.toolId && parsed.data.toolId !== toolId) {
      return c.json(
        { error: { code: 'TOOL_ID_MISMATCH', message: '请求体 toolId 与路径参数不一致。', requestId } },
        { status: 400 },
      );
    }
    const effectiveRequestId = parsed.data.requestId ?? requestId;
    const context: SourceHubRequestContext = {
      caseId: parsed.data.caseId ?? 'GATEWAY',
      runId: parsed.data.runId ?? 'GATEWAY',
      requestId: effectiveRequestId,
      toolId,
      timeoutMs: options.upstreamTimeoutMs ?? 15_000,
      actor: { role: 'system', name: 'SourceHubGateway' },
    };
    let upstreamResult: SourceHubToolResult;
    try {
      upstreamResult = await upstream.execute(toolId, parsed.data.params, context);
    } catch (error) {
      return c.json(
        {
          error: {
            code: 'UPSTREAM_FAILED',
            message: `上游适配器执行失败：${error instanceof Error ? error.message : String(error)}`,
            requestId: effectiveRequestId,
          },
        },
        { status: 502 },
      );
    }
    const validated = sourceHubToolResultSchema.safeParse(upstreamResult);
    if (!validated.success) {
      return c.json(
        {
          error: {
            code: 'UPSTREAM_CONTRACT_INVALID',
            message: `上游响应不符合 SourceHubToolResult 契约：${validated.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
            requestId: effectiveRequestId,
          },
        },
        { status: 502 },
      );
    }
    c.header('X-Request-Id', effectiveRequestId);
    return c.json({ data: validated.data });
  });

  gateway.onError((error, c) => {
    console.error('[source-hub-gateway] 未处理错误：', error);
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Source Hub Gateway 内部错误。' } }, { status: 500 });
  });

  gateway.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: `接口 ${c.req.method} ${c.req.path} 不存在。` } }, { status: 404 }),
  );

  return gateway;
}

async function main(): Promise<void> {
  const port = Number(process.env.SOURCE_HUB_GATEWAY_PORT ?? process.env.PORT ?? 9911);
  const hostname = process.env.SOURCE_HUB_GATEWAY_HOST ?? '127.0.0.1';
  const token = process.env.SOURCE_HUB_GATEWAY_TOKEN?.trim() || undefined;
  const app = createSourceHubGateway({ token });
  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log(
      `[source-hub-gateway] 已启动：http://${hostname}:${info.port}（工具：${SOURCE_HUB_GATEWAY_TOOL_IDS.join('、')}；鉴权：${token ? 'Bearer Token' : '未启用（仅本地联调）'}）`,
    );
  });
  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[source-hub-gateway] 启动失败：', error);
    process.exit(1);
  });
}
