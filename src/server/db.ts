/**
 * src/server/db.ts
 *
 * SQLite 投影与持久化幂等键（使用 Node 内置 node:sqlite，无需原生扩展）。
 * 事实源仍是 JSONL Trace；SQLite 保存：
 * - cases / approvals / case_projections / workflow_meta：可重建的读模型与工作流展示元数据；
 * - idempotency_keys：审批决定等写接口的幂等记录（跨重启、多实例共享）。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface CaseRow {
  case_id: string;
  is_core: number;
  sort_order: number;
  view_json: string;
  updated_at: string;
}

export interface ApprovalRow {
  id: string;
  case_id: string;
  status: string;
  requested_at: string;
  view_json: string;
}

export interface IdempotencyRow {
  principal_id: string;
  route: string;
  key: string;
  request_hash: string;
  response_json: string;
  created_at: string;
  expires_at: string;
}

/* ------------------------------------------------------------------ */
/* SLA 提醒通知 / 报告版本（P0-8 后续完善）                             */
/* ------------------------------------------------------------------ */

export interface NotificationRow {
  id: string;
  case_id: string;
  approval_id: string;
  kind: string;
  due_at: string;
  created_at: string;
  payload_json: string;
  channel?: string;
  delivery_status?: string;
  attempts?: number;
  last_error?: string | null;
  sent_at?: string | null;
  next_attempt_at?: string | null;
}

export interface ReportVersionRow {
  case_id: string;
  version: string;
  content: string;
  content_hash: string;
  citation_check: string;
  status: string;
  created_at: string;
  updated_at: string;
  signed_at: string | null;
  signed_approval_id: string | null;
}

export class QualityDatabase {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cases (
        case_id TEXT PRIMARY KEY,
        is_core INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        view_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        view_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_case ON approvals(case_id);
      CREATE TABLE IF NOT EXISTS sso_sessions (
        id TEXT PRIMARY KEY,
        principal_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sso_sessions_expires ON sso_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS case_projections (
        case_id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        projection_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_meta (
        case_id TEXT PRIMARY KEY,
        meta_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trace_index (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        summary TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_case ON trace_index(case_id, seq);
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        principal_id TEXT NOT NULL,
        route TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (principal_id, route, key)
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL,
        approval_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        due_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'sse',
        delivery_status TEXT NOT NULL DEFAULT 'sent',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        sent_at TEXT,
        next_attempt_at TEXT,
        UNIQUE (approval_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_case ON notifications(case_id, created_at);
      CREATE TABLE IF NOT EXISTS report_versions (
        case_id TEXT NOT NULL,
        version TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        citation_check TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        signed_at TEXT,
        signed_approval_id TEXT,
        PRIMARY KEY (case_id, version)
      );
    `);
    this.migrateSchema();
  }

  /** 轻量迁移：为旧库补上后续版本新增的列（SQLite ALTER TABLE ADD COLUMN，幂等）。 */
  private migrateSchema(): void {
    const notificationColumns = new Set(
      (this.db.prepare('PRAGMA table_info(notifications)').all() as unknown as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    const additions: Array<[string, string]> = [
      ['channel', "TEXT NOT NULL DEFAULT 'sse'"],
      ['delivery_status', "TEXT NOT NULL DEFAULT 'sent'"],
      ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_error', 'TEXT'],
      ['sent_at', 'TEXT'],
      ['next_attempt_at', 'TEXT'],
    ];
    for (const [name, ddl] of additions) {
      if (!notificationColumns.has(name)) {
        this.db.exec(`ALTER TABLE notifications ADD COLUMN ${name} ${ddl};`);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  clearAll(): void {
    this.transaction(() => {
      for (const table of [
        'cases',
        'approvals',
        'case_projections',
        'workflow_meta',
        'trace_index',
        'idempotency_keys',
        'notifications',
        'report_versions',
        'sso_sessions',
      ]) {
        this.db.exec(`DELETE FROM ${table};`);
      }
    });
  }

  /* ----------------------------- meta ------------------------------- */

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /* ----------------------------- SSO sessions ----------------------- */

  insertSsoSession(id: string, principalJson: string, createdAt: string, expiresAt: string): void {
    this.db
      .prepare('INSERT INTO sso_sessions (id, principal_json, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, principalJson, createdAt, expiresAt);
  }

  getSsoSession(id: string): { id: string; principal_json: string; created_at: string; expires_at: string } | undefined {
    return this.db
      .prepare('SELECT id, principal_json, created_at, expires_at FROM sso_sessions WHERE id = ?')
      .get(id) as { id: string; principal_json: string; created_at: string; expires_at: string } | undefined;
  }

  deleteSsoSession(id: string): void {
    this.db.prepare('DELETE FROM sso_sessions WHERE id = ?').run(id);
  }

  deleteExpiredSsoSessions(nowIso: string): number {
    const result = this.db.prepare('DELETE FROM sso_sessions WHERE expires_at <= ?').run(nowIso);
    return Number(result.changes);
  }

  countSsoSessions(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM sso_sessions').get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /* ----------------------------- cases ------------------------------ */

  upsertCase(row: CaseRow): void {
    this.db
      .prepare(
        `INSERT INTO cases (case_id, is_core, sort_order, view_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(case_id) DO UPDATE SET
           is_core = excluded.is_core,
           sort_order = excluded.sort_order,
           view_json = excluded.view_json,
           updated_at = excluded.updated_at`,
      )
      .run(row.case_id, row.is_core, row.sort_order, row.view_json, row.updated_at);
  }

  listCases(): CaseRow[] {
    return this.db.prepare('SELECT * FROM cases ORDER BY sort_order ASC, case_id ASC').all() as unknown as CaseRow[];
  }

  getCaseRow(caseId: string): CaseRow | undefined {
    return this.db.prepare('SELECT * FROM cases WHERE case_id = ?').get(caseId) as unknown as CaseRow | undefined;
  }

  /* ----------------------------- approvals -------------------------- */

  deleteApprovalsForCase(caseId: string): void {
    this.db.prepare('DELETE FROM approvals WHERE case_id = ?').run(caseId);
  }

  upsertApproval(row: ApprovalRow): void {
    this.db
      .prepare(
        `INSERT INTO approvals (id, case_id, status, requested_at, view_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           case_id = excluded.case_id,
           status = excluded.status,
           requested_at = excluded.requested_at,
           view_json = excluded.view_json`,
      )
      .run(row.id, row.case_id, row.status, row.requested_at, row.view_json);
  }

  listApprovals(): ApprovalRow[] {
    return this.db
      .prepare('SELECT * FROM approvals ORDER BY requested_at DESC, id DESC')
      .all() as unknown as ApprovalRow[];
  }

  getApprovalRow(id: string): ApprovalRow | undefined {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as unknown as ApprovalRow | undefined;
  }

  /* ----------------------------- projections / meta ----------------- */

  upsertProjection(caseId: string, lastSeq: number, projectionJson: string, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO case_projections (case_id, last_seq, projection_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(case_id) DO UPDATE SET
           last_seq = excluded.last_seq,
           projection_json = excluded.projection_json,
           updated_at = excluded.updated_at`,
      )
      .run(caseId, lastSeq, projectionJson, updatedAt);
  }

  upsertWorkflowMeta(caseId: string, metaJson: string): void {
    this.db
      .prepare(
        `INSERT INTO workflow_meta (case_id, meta_json) VALUES (?, ?)
         ON CONFLICT(case_id) DO UPDATE SET meta_json = excluded.meta_json`,
      )
      .run(caseId, metaJson);
  }

  getWorkflowMeta(caseId: string): string | null {
    const row = this.db.prepare('SELECT meta_json FROM workflow_meta WHERE case_id = ?').get(caseId) as
      | { meta_json?: string }
      | undefined;
    return row?.meta_json ?? null;
  }

  /* ----------------------------- trace index ------------------------ */

  upsertTraceIndex(event: {
    seq: number;
    id: string;
    caseId: string;
    runId: string;
    type: string;
    occurredAt: string;
    summary: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO trace_index (seq, event_id, case_id, run_id, type, occurred_at, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(seq) DO UPDATE SET
           event_id = excluded.event_id,
           case_id = excluded.case_id,
           run_id = excluded.run_id,
           type = excluded.type,
           occurred_at = excluded.occurred_at,
           summary = excluded.summary`,
      )
      .run(event.seq, event.id, event.caseId, event.runId, event.type, event.occurredAt, event.summary);
  }

  listTraceIndex(caseId?: string, afterSeq = 0): Array<{
    seq: number;
    event_id: string;
    case_id: string;
    type: string;
    occurred_at: string;
    summary: string;
  }> {
    if (caseId) {
      return this.db
        .prepare('SELECT seq, event_id, case_id, type, occurred_at, summary FROM trace_index WHERE case_id = ? AND seq > ? ORDER BY seq ASC')
        .all(caseId, afterSeq) as never;
    }
    return this.db
      .prepare('SELECT seq, event_id, case_id, type, occurred_at, summary FROM trace_index WHERE seq > ? ORDER BY seq ASC')
      .all(afterSeq) as never;
  }

  /* ----------------------------- idempotency ------------------------ */

  getIdempotency(principalId: string, route: string, key: string): IdempotencyRow | undefined {
    return this.db
      .prepare('SELECT * FROM idempotency_keys WHERE principal_id = ? AND route = ? AND key = ?')
      .get(principalId, route, key) as unknown as IdempotencyRow | undefined;
  }

  putIdempotency(row: IdempotencyRow): void {
    this.db
      .prepare(
        `INSERT INTO idempotency_keys (principal_id, route, key, request_hash, response_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(principal_id, route, key) DO UPDATE SET
           request_hash = excluded.request_hash,
           response_json = excluded.response_json,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        row.principal_id,
        row.route,
        row.key,
        row.request_hash,
        row.response_json,
        row.created_at,
        row.expires_at,
      );
  }

  /* ----------------------------- notifications ---------------------- */

  insertNotification(row: NotificationRow): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO notifications
           (id, case_id, approval_id, kind, due_at, created_at, payload_json, channel, delivery_status, attempts, last_error, sent_at, next_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.case_id,
        row.approval_id,
        row.kind,
        row.due_at,
        row.created_at,
        row.payload_json,
        row.channel ?? 'sse',
        row.delivery_status ?? 'sent',
        row.attempts ?? 0,
        row.last_error ?? null,
        row.sent_at ?? null,
        row.next_attempt_at ?? null,
      );
    return Number(result.changes) > 0;
  }

  listNotifications(caseId?: string): NotificationRow[] {
    if (caseId) {
      return this.db
        .prepare('SELECT * FROM notifications WHERE case_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200')
        .all(caseId) as unknown as NotificationRow[];
    }
    return this.db
      .prepare('SELECT * FROM notifications ORDER BY created_at DESC, rowid DESC LIMIT 200')
      .all() as unknown as NotificationRow[];
  }

  listPendingDeliveries(nowIso: string, limit = 20): NotificationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM notifications
         WHERE delivery_status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as NotificationRow[];
  }

  markNotificationSent(id: string, sentAt: string, attempts: number): void {
    this.db
      .prepare(
        `UPDATE notifications
         SET delivery_status = 'sent', attempts = ?, sent_at = ?, last_error = NULL, next_attempt_at = NULL
         WHERE id = ?`,
      )
      .run(attempts, sentAt, id);
  }

  markNotificationFailed(id: string, attempts: number, error: string, nextAttemptAt: string | null): void {
    this.db
      .prepare(
        `UPDATE notifications
         SET attempts = ?, last_error = ?, next_attempt_at = ?, delivery_status = ?
         WHERE id = ?`,
      )
      .run(attempts, error, nextAttemptAt, nextAttemptAt ? 'pending' : 'failed', id);
  }

  deleteExpiredIdempotency(nowIso: string): number {
    const result = this.db.prepare('DELETE FROM idempotency_keys WHERE expires_at < ?').run(nowIso);
    return Number(result.changes);
  }

  deleteOldNotifications(cutoffIso: string): number {
    const result = this.db
      .prepare("DELETE FROM notifications WHERE created_at < ? AND delivery_status != 'pending'")
      .run(cutoffIso);
    return Number(result.changes);
  }

  /* ----------------------------- report versions -------------------- */

  upsertReportVersion(row: ReportVersionRow): void {
    this.db
      .prepare(
        `INSERT INTO report_versions (case_id, version, content, content_hash, citation_check, status, created_at, updated_at, signed_at, signed_approval_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(case_id, version) DO UPDATE SET
           content = excluded.content,
           content_hash = excluded.content_hash,
           citation_check = excluded.citation_check,
           status = excluded.status,
           updated_at = excluded.updated_at,
           signed_at = excluded.signed_at,
           signed_approval_id = excluded.signed_approval_id`,
      )
      .run(
        row.case_id,
        row.version,
        row.content,
        row.content_hash,
        row.citation_check,
        row.status,
        row.created_at,
        row.updated_at,
        row.signed_at,
        row.signed_approval_id,
      );
  }

  getReportVersion(caseId: string, version: string): ReportVersionRow | undefined {
    return this.db
      .prepare('SELECT * FROM report_versions WHERE case_id = ? AND version = ?')
      .get(caseId, version) as unknown as ReportVersionRow | undefined;
  }

  listReportVersions(caseId: string): ReportVersionRow[] {
    return this.db
      .prepare('SELECT * FROM report_versions WHERE case_id = ? ORDER BY created_at DESC, version DESC')
      .all(caseId) as unknown as ReportVersionRow[];
  }
}
