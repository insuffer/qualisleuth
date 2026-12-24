/**
 * src/quality/trace/recovery.ts
 *
 * 恢复校验：在 fold 重建投影之前 / 之后执行结构与业务不变量检查。
 * 任何不一致都返回 { ok: false, issues } —— 调用方必须 fail closed 并提示人工。
 */
import {
  caseProjectionSchema,
  traceEventSchema,
  type CaseProjection,
  type TraceEvent,
} from '../../../shared/quality-contract';
import { CaseFoldError, foldCase } from './fold';
import type { TraceStore } from './trace-store';

export interface RecoveryIssue {
  code: string;
  message: string;
  seq?: number;
  approvalId?: string;
}

export type CaseRecoveryResult =
  | { ok: true; projection: CaseProjection; caseEvents: TraceEvent[] }
  | { ok: false; issues: RecoveryIssue[] };

export interface RecoverCaseOptions {
  /** 恢复时的服务端时间，用于校验待审批动作是否已经过期。 */
  now?: Date;
  /**
   * 默认 false：发现待审批已过期时恢复校验失败，必须先由服务端执行超时策略并写入 Trace。
   * 测试 / 离线分析可设为 true 仅跳过该检查。
   */
  allowExpiredPendingApproval?: boolean;
}

export function recoverCaseFromTrace(
  allEvents: TraceEvent[],
  caseId: string,
  options: RecoverCaseOptions = {},
): CaseRecoveryResult {
  const issues: RecoveryIssue[] = [];
  const now = options.now ?? new Date();

  const caseEvents: TraceEvent[] = [];
  let previousSeq = 0;
  for (const raw of allEvents) {
    if (raw.caseId !== caseId) continue;
    const parsed = traceEventSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push({
        code: 'SCHEMA_INVALID',
        message: `Trace 事件不符合契约：${parsed.error.issues[0]?.message ?? 'unknown'}`,
        seq: typeof raw.seq === 'number' ? raw.seq : undefined,
      });
      continue;
    }
    if (parsed.data.seq <= previousSeq) {
      issues.push({
        code: 'SEQ_NOT_MONOTONIC',
        message: `案件 ${caseId} 的事件 seq 不是严格递增：${previousSeq} → ${parsed.data.seq}。`,
        seq: parsed.data.seq,
      });
    }
    previousSeq = parsed.data.seq;
    caseEvents.push(parsed.data);
  }

  if (caseEvents.length === 0) {
    issues.push({ code: 'NO_EVENTS', message: `Trace 中没有案件 ${caseId} 的事件。` });
    return { ok: false, issues };
  }

  caseEvents.sort((a, b) => a.seq - b.seq);

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  let projection: CaseProjection;
  try {
    projection = foldCase(caseEvents, caseId);
  } catch (error) {
    if (error instanceof CaseFoldError) {
      return {
        ok: false,
        issues: [{ code: error.code, message: error.message, ...(error.seq ? { seq: error.seq } : {}) }],
      };
    }
    throw error;
  }

  const strict = caseProjectionSchema.safeParse(projection);
  if (!strict.success) {
    return {
      ok: false,
      issues: [
        {
          code: 'PROJECTION_INVALID',
          message: `折叠得到的案件投影不符合契约：${strict.error.issues[0]?.message ?? 'unknown'}`,
        },
      ],
    };
  }

  // 待审批动作恢复校验：已过期却仍为 pending → fail closed，等待服务端超时策略写 Trace。
  if (!options.allowExpiredPendingApproval) {
    for (const approval of Object.values(projection.approvals)) {
      if (approval.status === 'pending' && Date.parse(approval.expiresAt) <= now.getTime()) {
        issues.push({
          code: 'PENDING_APPROVAL_EXPIRED',
          message: `待审批 ${approval.id}（${approval.title}）已超过有效期 ${approval.expiresAt}，必须先执行超时拒绝策略。`,
          approvalId: approval.id,
        });
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, projection: strict.data, caseEvents };
}

export async function recoverCaseFromStore(
  store: TraceStore,
  caseId: string,
  options: RecoverCaseOptions = {},
): Promise<CaseRecoveryResult> {
  const all = await store.readAll();
  return recoverCaseFromTrace(all, caseId, options);
}
