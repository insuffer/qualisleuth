/**
 * src/quality/trace/trace-store.ts
 *
 * 只增 Trace Store：
 * - 追加式 JSONL 文件（或内存）作为权威审计日志；
 * - 全局单调 seq + sha256 哈希链，读取时校验连续性与完整性；
 * - 损坏 / 断链 / schema 不匹配一律 fail closed。
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  SCHEMA_VERSION,
  traceEventSchema,
  type TraceEvent,
} from '../../../shared/quality-contract';
import { withFileLock, type FileLockOptions } from '../concurrency';

export type TraceIntegrityErrorCode =
  | 'MALFORMED_JSON'
  | 'SCHEMA_INVALID'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'SEQ_NOT_STARTING_AT_ONE'
  | 'SEQ_GAP'
  | 'SEQ_CONFLICT'
  | 'HASH_CHAIN_BROKEN';

export class TraceIntegrityError extends Error {
  readonly code: TraceIntegrityErrorCode;
  readonly seq?: number;

  constructor(code: TraceIntegrityErrorCode, message: string, seq?: number) {
    super(message);
    this.name = 'TraceIntegrityError';
    this.code = code;
    this.seq = seq;
  }
}

export const GENESIS_HASH = '0'.repeat(64);

export interface TraceStorage {
  appendLine(line: string): Promise<void> | void;
  readLines(): Promise<string[]> | string[];
  /** 可选：跨进程排他锁。JSONL 文件存储用 `<file>.lock` 串行化多进程追加；内存存储无需。 */
  withExclusiveLock?<T>(task: () => Promise<T>): Promise<T>;
}

export class MemoryTraceStorage implements TraceStorage {
  readonly lines: string[] = [];

  appendLine(line: string): void {
    this.lines.push(line);
  }

  readLines(): string[] {
    return [...this.lines];
  }
}

export class JsonlFileTraceStorage implements TraceStorage {
  constructor(
    readonly filePath: string,
    private readonly lockOptions: FileLockOptions = {},
  ) {}

  withExclusiveLock<T>(task: () => Promise<T>): Promise<T> {
    return withFileLock(`${this.filePath}.lock`, task, this.lockOptions);
  }

  async appendLine(line: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${line}\n`, 'utf8');
  }

  async readLines(): Promise<string[]> {
    try {
      const content = await readFile(this.filePath, 'utf8');
      return content
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Canonical JSON + hashing                                            */
/* ------------------------------------------------------------------ */

function canonicalJson(value: unknown): string | undefined {
  if (value === null) return 'null';
  if (typeof value === 'undefined') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item) ?? 'null').join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => typeof item !== 'undefined')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item) ?? 'null'}`)
      .join(',')}}`;
  }
  return undefined;
}

export function computeEventHash(event: Omit<TraceEvent, 'contentHash'> & { contentHash?: string }): string {
  const { contentHash: _discarded, ...hashable } = event;
  return createHash('sha256').update(canonicalJson(hashable) ?? '').digest('hex');
}

function verifyParsedEvent(event: TraceEvent, expectedSeq: number, expectedPrevHash: string): void {
  if (event.seq !== expectedSeq) {
    throw new TraceIntegrityError(
      'SEQ_GAP',
      `Trace seq 不连续：期望 ${expectedSeq}，实际 ${event.seq}。`,
      event.seq,
    );
  }
  if (event.prevHash !== expectedPrevHash) {
    throw new TraceIntegrityError(
      'HASH_CHAIN_BROKEN',
      `Trace 哈希链断裂：seq ${event.seq} 的 prevHash 不匹配。`,
      event.seq,
    );
  }
  const computed = computeEventHash(event);
  if (computed !== event.contentHash) {
    throw new TraceIntegrityError(
      'HASH_CHAIN_BROKEN',
      `Trace 内容哈希不匹配：seq ${event.seq} 可能被篡改。`,
      event.seq,
    );
  }
}

/* ------------------------------------------------------------------ */
/* TraceStore                                                          */
/* ------------------------------------------------------------------ */

export type TraceAppendInput = Omit<
  TraceEvent,
  'id' | 'seq' | 'occurredAt' | 'schemaVersion' | 'prevHash' | 'contentHash'
> & {
  id?: string;
  seq?: number;
  occurredAt?: string;
  schemaVersion?: number;
};

export interface TraceStoreOptions {
  storage?: TraceStorage;
  now?: () => Date;
  /** 测试 / 回放时可注入确定性 id 生成器。 */
  idGenerator?: (seq: number, input: TraceAppendInput) => string;
}

export class TraceStore {
  private readonly storage: TraceStorage;
  private readonly now: () => Date;
  private readonly idGenerator: (seq: number, input: TraceAppendInput) => string;
  private readonly events: TraceEvent[] = [];
  private lastHash: string = GENESIS_HASH;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: TraceStoreOptions = {}) {
    this.storage = options.storage ?? new MemoryTraceStorage();
    this.now = options.now ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? ((seq) => `TR-${seq}`);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromStorage();
    }
    await this.loadPromise;
  }

  private parseLines(lines: string[]): { events: TraceEvent[]; lastHash: string } {
    const parsedEvents: TraceEvent[] = [];
    let expectedSeq = 1;
    let prevHash = GENESIS_HASH;
    for (const line of lines) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new TraceIntegrityError('MALFORMED_JSON', `Trace 第 ${expectedSeq} 行不是合法 JSON。`, expectedSeq);
      }
      if (
        raw &&
        typeof raw === 'object' &&
        'schemaVersion' in raw &&
        (raw as { schemaVersion?: unknown }).schemaVersion !== SCHEMA_VERSION
      ) {
        throw new TraceIntegrityError(
          'UNSUPPORTED_SCHEMA_VERSION',
          `Trace seq ${expectedSeq} 的 schemaVersion 不受支持：${String((raw as { schemaVersion?: unknown }).schemaVersion)}。`,
          expectedSeq,
        );
      }
      const parsed = traceEventSchema.safeParse(raw);
      if (!parsed.success) {
        throw new TraceIntegrityError(
          'SCHEMA_INVALID',
          `Trace seq ${expectedSeq} 不符合事件契约：${parsed.error.issues[0]?.message ?? 'unknown'}`,
          expectedSeq,
        );
      }
      verifyParsedEvent(parsed.data, expectedSeq, prevHash);
      parsedEvents.push(parsed.data);
      prevHash = parsed.data.contentHash;
      expectedSeq += 1;
    }
    return { events: parsedEvents, lastHash: prevHash };
  }

  private async loadFromStorage(): Promise<void> {
    const lines = await this.storage.readLines();
    if (this.events.length > 0) {
      throw new Error('TraceStore 只能初始化一次（内存中已有事件）。');
    }
    const parsed = this.parseLines(lines);
    this.events.push(...parsed.events);
    this.lastHash = parsed.lastHash;
    this.loaded = true;
  }

  /**
   * 跨进程同步（仅对带排他锁的文件存储生效）：
   * 其他进程追加后，本进程在读 / 写前重新校验磁盘上的完整哈希链并重载；
   * 磁盘行数少于内存已加载事件数视为文件被截断 / 替换 → fail closed。
   */
  private async syncFromStorage(): Promise<void> {
    if (typeof this.storage.withExclusiveLock !== 'function') return;
    const lines = await this.storage.readLines();
    if (lines.length === this.events.length) return;
    if (lines.length < this.events.length) {
      throw new TraceIntegrityError(
        'SEQ_GAP',
        `Trace 存储行数（${lines.length}）少于内存已加载事件数（${this.events.length}）；文件被截断或替换，拒绝继续读写。`,
        lines.length + 1,
      );
    }
    const parsed = this.parseLines(lines);
    this.events.length = 0;
    this.events.push(...parsed.events);
    this.lastHash = parsed.lastHash;
  }

  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    if (typeof this.storage.withExclusiveLock === 'function') {
      return this.storage.withExclusiveLock(task);
    }
    return task();
  }

  private async appendInternal(input: TraceAppendInput): Promise<TraceEvent> {
    const nextSeq = this.events.length + 1;
    if (typeof input.seq === 'number' && input.seq !== nextSeq) {
      throw new TraceIntegrityError(
        'SEQ_CONFLICT',
        `追加事件的 seq 必须是 ${nextSeq}，收到 ${input.seq}。`,
        input.seq,
      );
    }
    if (typeof input.schemaVersion === 'number' && input.schemaVersion !== SCHEMA_VERSION) {
      throw new TraceIntegrityError(
        'UNSUPPORTED_SCHEMA_VERSION',
        `当前 TraceStore 仅支持 schemaVersion ${SCHEMA_VERSION}，收到 ${input.schemaVersion}。`,
        nextSeq,
      );
    }

    const base = {
      ...input,
      id: input.id ?? this.idGenerator(nextSeq, input),
      seq: nextSeq,
      occurredAt: input.occurredAt ?? this.now().toISOString(),
      schemaVersion: SCHEMA_VERSION,
      prevHash: this.lastHash,
    };
    const contentHash = computeEventHash(base);
    const event = traceEventSchema.parse({ ...base, contentHash });

    // 先追加成功，再更新内存投影 / 链尾。
    await this.storage.appendLine(JSON.stringify(event));
    this.events.push(event);
    this.lastHash = event.contentHash;
    return event;
  }

  /** 追加单个事件；串行化写入（文件存储叠加跨进程排他锁），分配单调 seq 与哈希链。 */
  append(input: TraceAppendInput): Promise<TraceEvent> {
    const task = this.writeQueue.then(async () =>
      this.exclusive(async () => {
        await this.ensureLoaded();
        await this.syncFromStorage();
        return this.appendInternal(input);
      }),
    );
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 在同一个串行区间内追加多个事件；保持传入顺序（整批持有跨进程锁）。 */
  appendMany(inputs: TraceAppendInput[]): Promise<TraceEvent[]> {
    const task = this.writeQueue.then(async () =>
      this.exclusive(async () => {
        await this.ensureLoaded();
        await this.syncFromStorage();
        const appended: TraceEvent[] = [];
        for (const input of inputs) {
          appended.push(await this.appendInternal(input));
        }
        return appended;
      }),
    );
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async readAll(): Promise<TraceEvent[]> {
    await this.writeQueue;
    await this.ensureLoaded();
    return this.exclusive(async () => {
      await this.syncFromStorage();
      return [...this.events];
    });
  }

  async readCase(caseId: string): Promise<TraceEvent[]> {
    const all = await this.readAll();
    return all.filter((event) => event.caseId === caseId);
  }

  async getLastSeq(): Promise<number> {
    return (await this.readAll()).length;
  }

  async getLastHash(): Promise<string> {
    await this.readAll();
    return this.lastHash;
  }
}
