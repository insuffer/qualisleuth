/**
 * src/quality/concurrency.ts
 *
 * 单机跨进程互斥锁（基于排他创建 `<lockPath>` 文件）：
 * - 用于 JSONL Trace 追加（全局 seq / 哈希链）与 Harness 同案命令串行化（单机多进程 / 多实例共享数据目录）；
 * - 锁文件内容写入 pid / 时间便于排障；持有者异常退出留下的过期锁（mtime 超过 staleMs）会被回收；
 * - 仅解决同一主机共享文件系统场景；多主机仍需 Trace 单写者服务 / 分布式锁。
 */
import { mkdir, open, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface FileLockOptions {
  /** 锁文件超过该时长视为遗弃并可回收（默认 30s）。 */
  staleMs?: number;
  /** 等待锁的最长时间（默认 15s）。 */
  timeoutMs?: number;
  /** 重试间隔（默认 8ms）。 */
  retryMs?: number;
}

export class FileLockTimeoutError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string, timeoutMs: number) {
    super(`获取跨进程文件锁超时（${timeoutMs}ms）：${lockPath}`);
    this.name = 'FileLockTimeoutError';
    this.lockPath = lockPath;
  }
}

export async function withFileLock<T>(lockPath: string, task: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const staleMs = options.staleMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const retryMs = options.retryMs ?? 8;
  await mkdir(dirname(lockPath), { recursive: true });
  const startedAt = Date.now();
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  for (;;) {
    try {
      handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
      } catch {
        // 写入诊断信息失败不影响持锁
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows 上另一实例刚 unlink 锁文件时，delete-pending 状态会让 open('wx') 瞬时返回 EPERM/EACCES/EBUSY
      // （而非 EEXIST）；按锁竞争同样重试，仍受 timeoutMs 约束。
      const contention =
        code === 'EEXIST' ||
        (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'));
      if (!contention) throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // 锁刚被释放或回收，立即重试
        continue;
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new FileLockTimeoutError(lockPath, timeoutMs);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }

  try {
    return await task();
  } finally {
    try {
      await handle?.close();
    } catch {
      // ignore close errors
    }
    await unlink(lockPath).catch(() => undefined);
  }
}

export function safeLockFileName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}
