/**
 * src/quality/trace/remote-trace-storage.ts
 *
 * 多主机 Trace 单写者客户端 + 分布式租约锁：
 * - 所有 Host 的 TraceStore 共享一个 Trace Writer 服务（src/server/trace-writer.ts）：
 *   - `withExclusiveLock` 先获取 `trace` 租约，再在锁内读取 / 校验 / 追加整条哈希链；
 *   - `appendLine` 只允许在持有租约时调用，单写者串行落盘并校验 seq / prevHash / contentHash；
 * - `createRemoteLeaseLocker` 为 Harness 的案件命令提供分布式锁（key = `case:<caseId>`），
 *   与 Trace 租约（key = `trace`）分离，避免死锁；
 * - 仅使用 HTTP + Bearer Token；Writer 地址 / 令牌只来自 Host 环境变量。
 */
import type { TraceStorage } from './trace-store';

export interface RemoteWriterOptions {
  baseUrl: string;
  token?: string;
  clientId?: string;
  /** 租约 TTL（默认 15000ms；单条命令 / 单次追加应短于该值）。 */
  leaseTtlMs?: number;
  /** 获取租约最长等待（默认 15000ms）。 */
  acquireTimeoutMs?: number;
  /** 租约被占用时的重试间隔（默认 25ms）。 */
  retryMs?: number;
  fetchImpl?: typeof fetch;
}

export class RemoteWriterError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'RemoteWriterError';
    this.code = code;
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function normalizeOptions(options: RemoteWriterOptions) {
  if (!options.baseUrl || !/^https?:\/\//i.test(options.baseUrl)) {
    throw new Error('Trace Writer 需要 http(s):// 开头的 baseUrl。');
  }
  return {
    baseUrl: options.baseUrl.replace(/\/+$/, ''),
    token: options.token,
    clientId: options.clientId ?? `host-${process.pid}`,
    leaseTtlMs: options.leaseTtlMs && options.leaseTtlMs > 0 ? Math.min(options.leaseTtlMs, 60_000) : 15_000,
    acquireTimeoutMs:
      options.acquireTimeoutMs && options.acquireTimeoutMs > 0 ? options.acquireTimeoutMs : 15_000,
    retryMs: options.retryMs && options.retryMs > 0 ? options.retryMs : 25,
    fetchImpl: options.fetchImpl ?? fetch,
  };
}

type NormalizedOptions = ReturnType<typeof normalizeOptions>;

async function writerRequest(
  opts: NormalizedOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; payload: Record<string, unknown> | null; text: string }> {
  let response: Response;
  try {
    response = await opts.fetchImpl(`${opts.baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    throw new RemoteWriterError(
      'WRITER_UNREACHABLE',
      `无法连接 Trace Writer（${opts.baseUrl}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await response.text().catch(() => '');
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
  } catch {
    payload = null;
  }
  return { status: response.status, payload, text };
}

function errorMessageFromWriter(result: { payload: Record<string, unknown> | null; text: string }): string {
  const error = result.payload?.error as { code?: unknown; message?: unknown } | undefined;
  if (error && typeof error.message === 'string') {
    return `${typeof error.code === 'string' ? `${error.code}: ` : ''}${error.message}`;
  }
  return result.text.slice(0, 200);
}

/** 获取一个带 key 的分布式租约；被占用时按 retryMs 轮询直到 acquireTimeoutMs。 */
export async function acquireRemoteLease(
  options: RemoteWriterOptions,
  key: string,
): Promise<{ leaseId: string; key: string; expiresAt: string }> {
  const opts = normalizeOptions(options);
  const deadline = Date.now() + opts.acquireTimeoutMs;
  for (;;) {
    const result = await writerRequest(opts, 'POST', '/leases', {
      key,
      clientId: opts.clientId,
      ttlMs: opts.leaseTtlMs,
    });
    if (result.status === 200 || result.status === 201) {
      const leaseId = result.payload?.leaseId;
      const expiresAt = result.payload?.expiresAt;
      if (typeof leaseId !== 'string' || typeof expiresAt !== 'string') {
        throw new RemoteWriterError('WRITER_PROTOCOL_ERROR', 'Trace Writer /leases 响应缺少 leaseId / expiresAt。');
      }
      return { leaseId, key, expiresAt };
    }
    if (result.status === 409) {
      if (Date.now() >= deadline) {
        throw new RemoteWriterError('LEASE_TIMEOUT', `获取分布式租约 ${key} 超时（${opts.acquireTimeoutMs}ms）。`, 409);
      }
      await sleep(opts.retryMs);
      continue;
    }
    throw new RemoteWriterError(
      'WRITER_HTTP_ERROR',
      `Trace Writer 获取租约失败（HTTP ${result.status}）：${errorMessageFromWriter(result)}`,
      result.status,
    );
  }
}

export async function releaseRemoteLease(options: RemoteWriterOptions, leaseId: string): Promise<void> {
  try {
    const opts = normalizeOptions(options);
    await writerRequest(opts, 'DELETE', `/leases/${encodeURIComponent(leaseId)}`);
  } catch {
    // 释放失败不覆盖业务结果；租约按 TTL 自动过期
  }
}

export interface RemoteLeaseLocker {
  withLock<T>(key: string, task: () => Promise<T>): Promise<T>;
  withCaseLock<T>(caseId: string, task: () => Promise<T>): Promise<T>;
}

/** 为 Harness 案件命令提供分布式租约锁：`case:<caseId>`。 */
export function createRemoteLeaseLocker(options: RemoteWriterOptions): RemoteLeaseLocker {
  const withLock = async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const lease = await acquireRemoteLease(options, key);
    try {
      return await task();
    } finally {
      await releaseRemoteLease(options, lease.leaseId);
    }
  };
  return {
    withLock,
    withCaseLock: (caseId, task) => withLock(`case:${caseId}`, task),
  };
}

/**
 * TraceStore 的远程单写者存储：
 * - 追加 / 读取都在 `trace` 租约内进行，单写者串行校验并落盘；
 * - 每次进入锁先读取 Writer 的完整行列表，由 TraceStore.syncFromStorage 校验 / 重载磁盘链。
 */
export class RemoteTraceStorage implements TraceStorage {
  private readonly options: NormalizedOptions;
  private activeLeaseId: string | null = null;

  constructor(options: RemoteWriterOptions) {
    this.options = normalizeOptions(options);
  }

  async withExclusiveLock<T>(task: () => Promise<T>): Promise<T> {
    const lease = await acquireRemoteLease(this.options, 'trace');
    this.activeLeaseId = lease.leaseId;
    try {
      return await task();
    } finally {
      this.activeLeaseId = null;
      await releaseRemoteLease(this.options, lease.leaseId);
    }
  }

  async readLines(): Promise<string[]> {
    const result = await writerRequest(this.options, 'GET', '/lines');
    if (result.status !== 200) {
      throw new RemoteWriterError(
        'WRITER_HTTP_ERROR',
        `Trace Writer 读取 Trace 失败（HTTP ${result.status}）：${errorMessageFromWriter(result)}`,
        result.status,
      );
    }
    const lines = result.payload?.lines;
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string')) {
      throw new RemoteWriterError('WRITER_PROTOCOL_ERROR', 'Trace Writer /lines 响应格式不合法。');
    }
    return lines as string[];
  }

  async appendLine(line: string): Promise<void> {
    if (!this.activeLeaseId) {
      throw new RemoteWriterError('NO_LEASE', 'RemoteTraceStorage.appendLine 必须在持有 trace 租约的 withExclusiveLock 内调用。');
    }
    const result = await writerRequest(this.options, 'POST', '/append', { leaseId: this.activeLeaseId, line });
    if (result.status !== 200) {
      throw new RemoteWriterError(
        'APPEND_REJECTED',
        `Trace Writer 拒绝追加（HTTP ${result.status}）：${errorMessageFromWriter(result)}`,
        result.status,
      );
    }
  }
}
