/**
 * src/server/session-store.ts
 *
 * P0-4：SSO 会话共享存储（SQLite `sso_sessions` 表）。
 * 多实例共享同一数据库时，任意实例签发的 HttpOnly 会话 Cookie 均可被其他实例读取与注销；
 * 过期会话在 create/get/size 与 cleanupExpired 中清理；读取时重新校验 Principal schema（fail closed）。
 */
import { randomBytes } from 'node:crypto';
import { principalSchema, type Principal } from '../../shared/quality-contract';
import type { SsoSessionStoreLike } from './auth';
import type { QualityDatabase } from './db';

export class SqliteSsoSessionStore implements SsoSessionStoreLike {
  constructor(
    private readonly db: QualityDatabase,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  create(principal: Principal, ttlSec = 28_800): string {
    const now = this.nowMs();
    const parsed = principalSchema.parse(principal);
    const id = randomBytes(32).toString('base64url');
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ttlSec * 1000).toISOString();
    this.db.deleteExpiredSsoSessions(createdAt);
    this.db.insertSsoSession(id, JSON.stringify(parsed), createdAt, expiresAt);
    return id;
  }

  get(id: string): Principal | null {
    const row = this.db.getSsoSession(id);
    if (!row) return null;
    if (Date.parse(row.expires_at) <= this.nowMs()) {
      this.db.deleteSsoSession(id);
      return null;
    }
    try {
      const parsed = principalSchema.safeParse(JSON.parse(row.principal_json));
      if (!parsed.success) {
        this.db.deleteSsoSession(id);
        return null;
      }
      return parsed.data;
    } catch {
      this.db.deleteSsoSession(id);
      return null;
    }
  }

  delete(id: string): void {
    this.db.deleteSsoSession(id);
  }

  size(): number {
    this.db.deleteExpiredSsoSessions(new Date(this.nowMs()).toISOString());
    return this.db.countSsoSessions();
  }
}
