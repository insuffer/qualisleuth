/**
 * src/evaluation/trace-evaluator.ts
 *
 * P1-5 Trace 级评测执行器：
 * - 对固定 Trace 事件流做哈希链校验 + 逐案 fold / recover 回放；
 * - 输出可比较的工具轨迹计数、阶段门禁、证据 / 审批 / 报告闭环摘要；
 * - 不依赖模型或外部服务，适合作为 CI 可复现回归基线（合成 / 验收 Trace，不代表真实生产准确率）。
 */
import type { TraceEvent } from '../../shared/quality-contract';
import { recoverCaseFromTrace } from '../quality/trace/recovery';
import { computeEventHash, GENESIS_HASH } from '../quality/trace/trace-store';

export interface TraceCaseEvaluation {
  caseId: string;
  ok: boolean;
  stage: string | null;
  status: string | null;
  lastSeq: number | null;
  evidenceCount: number;
  hypothesisCount: number;
  approvalCount: number;
  reportVersion: string | null;
  errors: string[];
}

export interface TraceEvaluationReport {
  scope: 'trace-replay';
  generatedAt: string;
  totalEvents: number;
  totalCases: number;
  hashChainValid: boolean;
  hashChainErrors: string[];
  recoveredCases: number;
  failedCases: number;
  eventCounts: Record<string, number>;
  toolMetrics: {
    requested: number;
    decided: number;
    results: number;
    ok: number;
    partial: number;
    error: number;
    missingDataRate: number | null;
    sourceFailureRate: number | null;
  };
  cases: TraceCaseEvaluation[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round2(numerator / denominator) : null;
}

export function evaluateTraceEvents(
  inputEvents: TraceEvent[],
  options: { now?: Date } = {},
): TraceEvaluationReport {
  const now = options.now ?? new Date();
  const events = [...inputEvents].sort((a, b) => a.seq - b.seq);
  const hashChainErrors: string[] = [];
  let previousHash = GENESIS_HASH;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.seq !== index + 1) {
      hashChainErrors.push(`seq 不连续：位置 ${index + 1} 实际 seq=${event.seq}`);
    }
    if (event.prevHash !== previousHash) {
      hashChainErrors.push(`seq ${event.seq} prevHash 与前一事件 contentHash 不一致`);
    }
    let expectedHash = '';
    try {
      expectedHash = computeEventHash(event);
    } catch (error) {
      hashChainErrors.push(`seq ${event.seq} 计算 contentHash 失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (expectedHash && expectedHash !== event.contentHash) {
      hashChainErrors.push(`seq ${event.seq} contentHash 与事件内容不一致`);
    }
    previousHash = event.contentHash;
  }

  const eventCounts: Record<string, number> = {};
  const caseIds = new Set<string>();
  let toolRequested = 0;
  let toolDecided = 0;
  let toolResults = 0;
  let toolOk = 0;
  let toolPartial = 0;
  let toolError = 0;
  for (const event of events) {
    caseIds.add(event.caseId);
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;
    if (event.type === 'tool_requested') toolRequested += 1;
    else if (event.type === 'tool_decision') toolDecided += 1;
    else if (event.type === 'tool_result') {
      toolResults += 1;
      const status = (event.payload as { status?: unknown } | undefined)?.status;
      if (status === 'partial') toolPartial += 1;
      else if (status === 'error') toolError += 1;
      else if (status === 'ok') toolOk += 1;
    }
  }

  const cases: TraceCaseEvaluation[] = [...caseIds]
    .sort()
    .map((caseId) => {
      const result = recoverCaseFromTrace(events, caseId, {
        now,
        allowExpiredPendingApproval: true,
      });
      if (!result.ok) {
        const caseEvents = events.filter((event) => event.caseId === caseId);
        return {
          caseId,
          ok: false,
          stage: null,
          status: null,
          lastSeq: caseEvents.at(-1)?.seq ?? null,
          evidenceCount: 0,
          hypothesisCount: 0,
          approvalCount: 0,
          reportVersion: null,
          errors: result.issues.map((issue) => `${issue.code}: ${issue.message}`),
        };
      }
      const projection = result.projection;
      return {
        caseId,
        ok: true,
        stage: projection.stage,
        status: projection.status,
        lastSeq: projection.lastSeq,
        evidenceCount: Object.keys(projection.evidence).length,
        hypothesisCount: Object.keys(projection.hypotheses).length,
        approvalCount: Object.keys(projection.approvals).length,
        reportVersion: projection.reportVersion,
        errors: [],
      };
    });

  const recoveredCases = cases.filter((item) => item.ok).length;
  return {
    scope: 'trace-replay',
    generatedAt: now.toISOString(),
    totalEvents: events.length,
    totalCases: cases.length,
    hashChainValid: hashChainErrors.length === 0,
    hashChainErrors,
    recoveredCases,
    failedCases: cases.length - recoveredCases,
    eventCounts,
    toolMetrics: {
      requested: toolRequested,
      decided: toolDecided,
      results: toolResults,
      ok: toolOk,
      partial: toolPartial,
      error: toolError,
      missingDataRate: rate(toolPartial, toolResults),
      sourceFailureRate: rate(toolError, toolResults),
    },
    cases,
  };
}
