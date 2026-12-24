/**
 * src/server/trace-writer.ts
 *
 * 多主机 Trace 单写者服务（独立进程 / 独立部署；配合 src/quality/trace/remote-trace-storage.ts）：
 * - `POST /leases` / `DELETE /leases/:leaseId`：按 key 发放短租约（`trace` 保护 Trace 追加；`case:<caseId>` 供 Harness 串行化命令）；
 * - `GET /lines`：读取全部 JSONL 行（Host 的 TraceStore 自行校验整条哈希链）；
 * - `POST /append`：仅接受持有有效 `trace` 租约的请求，串行校验 `seq / prevHash / contentHash` 并落盘；
 * - 可选 Bearer Token（TRACE_WRITER_TOKEN）；数据文件默认 `data/trace-writer.jsonl`（可配置 TRACE_WRITER_DATA_PATH，空值使用内存）。
 *
 * 启动：`npm run trace-writer`（默认 127.0.0.1:8790）。Host 端设置 `TRACE_WRITER_URL`（可选 `TRACE_WRITER_TOKEN`）即可接入。
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { traceEventSchema, type TraceEvent } from '../../shared/quality-contract';
import { computeEventHash, GENESIS_HASH } from '../quality/trace/trace-store';

export interface TraceWriterOptions {
  token?: string;
  /** 持久化 JSONL 路径；省略 / null 时仅内存（测试）。 */
  dataPath?: string | null;
  /** 租约默认 TTL（毫秒，默认 15000，最大 60000）。 */
  defaultLeaseTtlMs?: number;
  nowMs?: () => number;
}

interface LeaseRecord {
  leaseId: string;
  key: string;
  clientId: string;
  expiresAtMs: number;
}

const leaseRequestSchema = z.object({
  key: z.string().trim().min(1).max(120).default('trace'),
  clientId: z.string().trim().min(1).max(120).optional(),
  ttlMs: z.number().int().positive().max(60_000).optional(),
});

const appendRequestSchema = z.object({
  leaseId: z.string().min(1),
  line: z.string().min(1),
});

function validateEventLine(
  line: string,
  expectedSeq: number,
  prevHash: string,
): { ok: true; event: TraceEvent } | { ok: false; message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { ok: false, message: `第 ${expectedSeq} 行不是合法 JSON。` };
  }
  const parsed = traceEventSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      message: `Trace 事件不符合契约：${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    };
  }
  const event = parsed.data;
  if (event.seq !== expectedSeq) {
    return { ok: false, message: `seq 不连续：期望 ${expectedSeq}，收到 ${event.seq}。` };
  }
  if (event.prevHash !== prevHash) {
    return { ok: false, message: `哈希链断裂：seq ${event.seq} 的 prevHash 不匹配当前链尾。` };
  }
  const computed = computeEventHash(event);
  if (computed !== event.contentHash) {
    return { ok: false, message: `内容哈希不匹配：seq ${event.seq} 的 contentHash 与事件内容不一致。` };
  }
  return { ok: true, event };
}

function bearerMatches(expected: string, c: Context): boolean {
  const authorization = c.req.header('authorization') ?? '';
  const provided = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : '';
  if (!provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function createTraceWriterApp(options: TraceWriterOptions = {}): Promise<Hono> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const defaultLeaseTtlMs = Math.min(
    Math.max(options.defaultLeaseTtlMs ?? 15_000, 1_000),
    60_000,
  );
  const dataPath = options.dataPath ?? null;
  const lines: string[] = [];
  let lastHash = GENESIS_HASH;

  // 启动时完整校验既有文件（fail closed：损坏 / 断链拒绝启动）。
  if (dataPath) {
    let content = '';
    try {
      content = await readFile(dataPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const existing = content
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    let prevHash = GENESIS_HASH;
    for (let index = 0; index < existing.length; index += 1) {
      const checked = validateEventLine(existing[index]!, index + 1, prevHash);
      if (!checked.ok) {
        throw new Error(`Trace Writer 数据文件校验失败（第 ${index + 1} 行）：${checked.message}`);
      }
      lines.push(existing[index]!);
      prevHash = checked.event.contentHash;
    }
    lastHash = prevHash;
  }

  const leases = new Map<string, LeaseRecord>();
  const leaseIdByKey = new Map<string, string>();
  const pruneExpired = (): void => {
    const now = nowMs();
    for (const [leaseId, lease] of leases) {
      if (lease.expiresAtMs <= now) {
        leases.delete(leaseId);
        if (leaseIdByKey.get(lease.key) === leaseId) leaseIdByKey.delete(lease.key);
      }
    }
  };
  const activeLeaseForKey = (key: string): LeaseRecord | null => {
    pruneExpired();
    const leaseId = leaseIdByKey.get(key);
    return leaseId ? leases.get(leaseId) ?? null : null;
  };

  let appendQueue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = appendQueue.then(task, task);
    appendQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const app = new Hono();

  app.get('/health', (c) => {
    pruneExpired();
    return c.json({
      ok: true,
      service: 'qualisleuth-trace-writer',
      lastSeq: lines.length,
      lastHash,
      activeLeases: leases.size,
      persistence: dataPath ? 'jsonl' : 'memory',
      serverNow: new Date(nowMs()).toISOString(),
    });
  });

  app.use('*', async (c, next) => {
    if (c.req.path === '/health') return next();
    if (options.token && !bearerMatches(options.token, c)) {
      return c.json(
        { error: { code: 'UNAUTHORIZED', message: 'Trace Writer 需要有效的 Authorization: Bearer 令牌。' } },
        401,
      );
    }
    return next();
  });

  app.post('/leases', async (c) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text()) as unknown;
    } catch {
      return c.json({ error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON。' } }, 400);
    }
    const parsed = leaseRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_FAILED',
            message: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; '),
          },
        },
        400,
      );
    }
    const key = parsed.data.key;
    const existing = activeLeaseForKey(key);
    if (existing) {
      return c.json(
        {
          error: {
            code: 'LEASE_HELD',
            message: `租约 ${key} 正被 ${existing.clientId} 持有，到期 ${new Date(existing.expiresAtMs).toISOString()}。`,
          },
          holder: existing.clientId,
          expiresAt: new Date(existing.expiresAtMs).toISOString(),
        },
        409,
      );
    }
    const ttlMs = Math.min(parsed.data.ttlMs ?? defaultLeaseTtlMs, 60_000);
    const lease: LeaseRecord = {
      leaseId: randomUUID(),
      key,
      clientId: parsed.data.clientId ?? 'unknown',
      expiresAtMs: nowMs() + ttlMs,
    };
    leases.set(lease.leaseId, lease);
    leaseIdByKey.set(key, lease.leaseId);
    return c.json(
      { leaseId: lease.leaseId, key, clientId: lease.clientId, expiresAt: new Date(lease.expiresAtMs).toISOString() },
      201,
    );
  });

  app.delete('/leases/:leaseId', (c) => {
    const leaseId = c.req.param('leaseId');
    const lease = leases.get(leaseId);
    if (!lease) return c.json({ ok: true, released: false });
    leases.delete(leaseId);
    if (leaseIdByKey.get(lease.key) === leaseId) leaseIdByKey.delete(lease.key);
    return c.json({ ok: true, released: true });
  });

  app.get('/lines', (c) => c.json({ lines }));

  app.post('/append', async (c) => {
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text()) as unknown;
    } catch {
      return c.json({ error: { code: 'INVALID_JSON', message: '请求体不是合法 JSON。' } }, 400);
    }
    const parsed = appendRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_FAILED', message: '请求体需要 { leaseId, line }。' } }, 400);
    }
    return enqueue(async () => {
      pruneExpired();
      const lease = leases.get(parsed.data.leaseId);
      if (!lease || lease.key !== 'trace') {
        return c.json(
          { error: { code: 'LEASE_INVALID', message: '追加 Trace 需要有效的 trace 租约（leaseId 不存在 / 已过期 / key 不匹配）。' } },
          409,
        );
      }
      const checked = validateEventLine(parsed.data.line, lines.length + 1, lastHash);
      if (!checked.ok) {
        return c.json({ error: { code: 'TRACE_INTEGRITY_FAILED', message: checked.message } }, 409);
      }
      if (dataPath) {
        await mkdir(dirname(dataPath), { recursive: true });
        await appendFile(dataPath, `${parsed.data.line}\n`, 'utf8');
      }
      lines.push(parsed.data.line);
      lastHash = checked.event.contentHash;
      return c.json({ ok: true, seq: checked.event.seq, contentHash: checked.event.contentHash, lastSeq: lines.length });
    });
  });

  app.onError((error, c) => {
    console.error('[trace-writer] 未处理错误：', error);
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Trace Writer 内部错误。' } }, 500);
  });
  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: `接口 ${c.req.method} ${c.req.path} 不存在。` } }, 404),
  );

  return app;
}

async function main(): Promise<void> {
  const port = Number(process.env.TRACE_WRITER_PORT ?? 8790);
  const hostname = process.env.TRACE_WRITER_HOST ?? '127.0.0.1';
  const token = process.env.TRACE_WRITER_TOKEN?.trim() || undefined;
  const dataEnv = process.env.TRACE_WRITER_DATA_PATH;
  const dataPath =
    dataEnv === undefined
      ? resolve(process.cwd(), 'data', 'trace-writer.jsonl')
      : dataEnv.trim() === ''
        ? null
        : resolve(dataEnv);
  const app = await createTraceWriterApp({ token, dataPath });
  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log(
      `[trace-writer] 已启动：http://${hostname}:${info.port}（持久化：${dataPath ?? '内存'}；鉴权：${token ? 'Bearer Token' : '未启用（仅本地联调）'}）`,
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
    console.error('[trace-writer] 启动失败：', error);
    process.exit(1);
  });
}
