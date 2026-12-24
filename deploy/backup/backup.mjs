#!/usr/bin/env node
/**
 * QualiSleuth 单机试点备份脚本（在 API 同镜像内用 Node 24 内置 node:sqlite 运行）。
 *
 * 备份内容：
 *   1) SQLite：使用 `VACUUM INTO` 生成一致性快照（包含 WAL 中已提交数据）；
 *   2) Trace：复制 JSONL Trace 文件（追加式日志，备份时校验每行 JSON 与 seq 连续性）；
 *   3) 生成完成会执行 SQLite integrity_check 与 Trace 行级解析校验。
 *
 * 用法：
 *   QUALISLEUTH_DATA_DIR=/data QUALISLEUTH_BACKUP_DIR=/backups \
 *     node deploy/backup/backup.mjs
 *
 * 注意：本脚本只在备份目标生成校验结果；恢复演练须按 deploy/README.md 在独立环境执行。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dataDir = process.env.QUALISLEUTH_DATA_DIR || '/data';
const backupRoot = process.env.QUALISLEUTH_BACKUP_DIR || '/backups';
const keepDays = Number(process.env.QUALISLEUTH_BACKUP_KEEP_DAYS || '14');
const dbPath = join(dataDir, 'qualisleuth.sqlite');
const tracePath = join(dataDir, 'trace.jsonl');

if (!existsSync(dbPath)) {
  console.error(JSON.stringify({ ok: false, error: `SQLite 文件不存在：${dbPath}` }));
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const targetDir = join(backupRoot, `qualisleuth-${stamp}`);
mkdirSync(targetDir, { recursive: true });

const backupDbPath = join(targetDir, 'qualisleuth.sqlite');
const backupTracePath = join(targetDir, 'trace.jsonl');

const sourceDb = new DatabaseSync(dbPath);
try {
  sourceDb.exec('PRAGMA busy_timeout = 5000;');
  const escaped = backupDbPath.replace(/'/g, "''");
  sourceDb.exec(`VACUUM INTO '${escaped}';`);
} finally {
  sourceDb.close();
}

if (existsSync(tracePath)) {
  copyFileSync(tracePath, backupTracePath);
}

// 校验 1：SQLite 备份可打开且 integrity_check = ok
const verifyDb = new DatabaseSync(backupDbPath, { readOnly: true });
let integrity = 'unknown';
let caseCount = 0;
let metaCount = 0;
try {
  const row = verifyDb.prepare('PRAGMA integrity_check').get();
  integrity = row?.integrity_check ?? 'unknown';
  caseCount = Number(verifyDb.prepare('SELECT COUNT(*) AS count FROM cases').get()?.count ?? 0);
  metaCount = Number(verifyDb.prepare('SELECT COUNT(*) AS count FROM workflow_meta').get()?.count ?? 0);
} finally {
  verifyDb.close();
}

// 校验 2：Trace 备份逐行 JSON 可解析且 seq 严格连续
let traceLines = 0;
let lastSeq = 0;
if (existsSync(backupTracePath)) {
  const lines = readFileSync(backupTracePath, 'utf8').split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      console.error(JSON.stringify({ ok: false, error: `Trace 备份第 ${traceLines + 1} 行不是合法 JSON` }));
      process.exit(1);
    }
    if (typeof event.seq !== 'number' || event.seq !== traceLines + 1) {
      console.error(
        JSON.stringify({ ok: false, error: `Trace seq 不连续：期望 ${traceLines + 1}，实际 ${String(event.seq)}` }),
      );
      process.exit(1);
    }
    traceLines += 1;
    lastSeq = event.seq;
  }
}

if (integrity !== 'ok') {
  console.error(JSON.stringify({ ok: false, error: `SQLite 备份 integrity_check 失败：${integrity}` }));
  process.exit(1);
}

// 按保留天数清理旧备份目录（只清理 qualisleuth-* 目录）
let pruned = 0;
if (Number.isFinite(keepDays) && keepDays > 0 && existsSync(backupRoot)) {
  const cutoff = Date.now() - keepDays * 86_400_000;
  for (const name of readdirSync(backupRoot)) {
    if (!name.startsWith('qualisleuth-')) continue;
    const full = join(backupRoot, name);
    try {
      if (statSync(full).isDirectory() && statSync(full).mtimeMs < cutoff) {
        rmSync(full, { recursive: true, force: true });
        pruned += 1;
      }
    } catch {
      // 忽略并发清理失败
    }
  }
}

console.log(
  JSON.stringify({
    ok: true,
    backupDir: targetDir,
    sqlite: { integrity, cases: caseCount, workflowMeta: metaCount },
    trace: { lines: traceLines, lastSeq },
    pruned,
  }),
);
