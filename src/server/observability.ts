/**
 * src/server/observability.ts
 *
 * P1-7 线上观测埋点（基于当前服务端 Trace 的确定性聚合）：
 * - 不依赖外部埋点后端，直接从 JSONL Trace 事件 + 投影视图计算指标；
 * - 指标口径只覆盖当前服务端 Trace 中有事件的案件（演示 / 验收 / 测试案件会混入，页面必须标注）；
 * - 无真实生产流量时，指标是工程观测与回归基线，不是线上业务效果验收。
 */
import type { InvestigationCase, TraceEvent } from '../../web/src/types';

export type ObservabilityStageKey =
  | 'intake'
  | 'fact_finding'
  | 'scope'
  | 'hypothesis_generation'
  | 'hypothesis_testing'
  | 'root_cause_review'
  | 'actions'
  | 'reporting';

export interface ObservabilityMetrics {
  scope: 'trace-backed-visible-cases';
  generatedAt: string;
  notes: string[];
  cases: {
    visibleTotal: number;
    traceBacked: number;
    completed: number;
    unlocated: number;
    cancelled: number;
    active: number;
  };
  leadTime: {
    metric: 'case_created → report_drafted / run_completed（完成案件）';
    unit: 'minutes';
    count: number;
    avg: number | null;
    min: number | null;
    max: number | null;
  };
  stageDwell: {
    unit: 'minutes';
    byStage: Partial<Record<ObservabilityStageKey, { samples: number; avg: number | null }>>;
  };
  firstHypothesis: {
    metric: 'case_created → 首次 hypothesis_created';
    unit: 'minutes';
    count: number;
    avg: number | null;
  };
  toolOutcomes: {
    total: number;
    ok: number;
    partial: number;
    error: number;
    missingDataRate: number | null;
    sourceFailureRate: number | null;
    bySource: Record<string, { total: number; error: number; partial: number }>;
  };
  evidence: {
    registered: number;
    reused: number;
    withdrawn: number;
    facts: number;
  };
  approvals: {
    requested: number;
    decided: number;
    approved: number;
    returned: number;
    rejected: number;
    expired: number;
    returnedOrRejectedRate: number | null;
  };
  budget: {
    traceBackedCases: number;
    avgToolCallsUsed: number | null;
    avgTokensUsedK: number | null;
    maxToolCallsUsed: number | null;
  };
  outcomes: {
    completedRate: number | null;
    unlocatedRate: number | null;
  };
}

interface MutableStageStat {
  totalMs: number;
  samples: number;
}

const STAGES: ObservabilityStageKey[] = [
  'intake',
  'fact_finding',
  'scope',
  'hypothesis_generation',
  'hypothesis_testing',
  'root_cause_review',
  'actions',
  'reporting',
];

function parseMs(value: string | undefined | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round2(numerator / denominator) : null;
}

function average(values: number[]): number | null {
  return values.length > 0 ? round2(values.reduce((sum, item) => sum + item, 0) / values.length) : null;
}

function stageOfEvent(event: TraceEvent): ObservabilityStageKey | null {
  if (event.stage && (STAGES as string[]).includes(event.stage)) return event.stage as ObservabilityStageKey;
  return null;
}

function payloadOf(event: TraceEvent): Record<string, unknown> {
  return (event.payload ?? {}) as Record<string, unknown>;
}

export function computeObservabilityMetrics(input: {
  events: TraceEvent[];
  cases: InvestigationCase[];
  now: Date;
}): ObservabilityMetrics {
  const { events, cases, now } = input;
  const caseIds = new Set(events.map((event) => event.caseId));
  const traceCases = cases.filter((item) => caseIds.has(item.id));
  const byCase = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const list = byCase.get(event.caseId);
    if (list) list.push(event);
    else byCase.set(event.caseId, [event]);
  }
  for (const list of byCase.values()) {
    list.sort((a, b) => a.seq - b.seq || Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  }

  const leadTimes: number[] = [];
  const hypothesisTimes: number[] = [];
  const stageStats = new Map<ObservabilityStageKey, MutableStageStat>();
  const addStage = (stage: ObservabilityStageKey, ms: number): void => {
    if (!Number.isFinite(ms) || ms < 0) return;
    const current = stageStats.get(stage) ?? { totalMs: 0, samples: 0 };
    current.totalMs += ms;
    current.samples += 1;
    stageStats.set(stage, current);
  };

  let completed = 0;
  let unlocated = 0;
  let cancelled = 0;
  let active = 0;
  for (const item of traceCases) {
    if (item.status === 'completed') completed += 1;
    else if (item.status === 'unlocated') unlocated += 1;
    else if (item.status === 'cancelled') cancelled += 1;
    else active += 1;
  }

  for (const list of byCase.values()) {
    const created = list.find((event) => event.type === 'case_created');
    const createdMs = parseMs(created?.occurredAt);
    const firstHypothesis = list.find((event) => event.type === 'hypothesis_created');
    if (createdMs !== null && firstHypothesis) {
      const hypMs = parseMs(firstHypothesis.occurredAt);
      if (hypMs !== null && hypMs >= createdMs) hypothesisTimes.push((hypMs - createdMs) / 60_000);
    }

    // 阶段停留：用事件自带 stage 与发生时间计算同阶段相邻事件间隔（无 stage 的审计事件忽略）
    const staged = list.filter((event) => stageOfEvent(event) !== null);
    for (let index = 0; index < staged.length - 1; index += 1) {
      const current = staged[index]!;
      const next = staged[index + 1]!;
      const stage = stageOfEvent(current);
      const fromMs = parseMs(current.occurredAt);
      const toMs = parseMs(next.occurredAt);
      if (!stage || fromMs === null || toMs === null || toMs < fromMs) continue;
      addStage(stage, (toMs - fromMs) / 60_000);
    }

    const last = list.at(-1);
    const completedAt =
      [...list].reverse().find((event) => event.type === 'run_completed' || event.type === 'report_drafted') ??
      (last && (last.type === 'run_completed' || last.type === 'case_closed') ? last : undefined);
    if (createdMs !== null && completedAt) {
      const doneMs = parseMs(completedAt.occurredAt);
      const caseItem = traceCases.find((item) => item.id === list[0]!.caseId);
      if (doneMs !== null && doneMs >= createdMs && caseItem?.status === 'completed') {
        leadTimes.push((doneMs - createdMs) / 60_000);
      }
    }
  }

  let toolTotal = 0;
  let toolOk = 0;
  let toolPartial = 0;
  let toolError = 0;
  const bySource: Record<string, { total: number; error: number; partial: number }> = {};
  let evidenceRegistered = 0;
  let evidenceReused = 0;
  let evidenceWithdrawn = 0;
  let facts = 0;
  let approvalRequested = 0;
  let approvalDecided = 0;
  let approved = 0;
  let returned = 0;
  let rejected = 0;
  let expired = 0;

  for (const list of byCase.values()) {
    for (const event of list) {
      if (event.type === 'tool_result') {
        toolTotal += 1;
        const payload = payloadOf(event);
        const status = typeof payload.status === 'string' ? payload.status : 'unknown';
        const source =
          typeof payload.sourceSystem === 'string' && payload.sourceSystem.trim()
            ? payload.sourceSystem
            : 'unknown';
        const sourceEntry = bySource[source] ?? { total: 0, error: 0, partial: 0 };
        sourceEntry.total += 1;
        if (status === 'partial') {
          toolPartial += 1;
          sourceEntry.partial += 1;
        } else if (status === 'error') {
          toolError += 1;
          sourceEntry.error += 1;
        } else if (status === 'ok') {
          toolOk += 1;
        }
        bySource[source] = sourceEntry;
      } else if (event.type === 'evidence_registered') {
        evidenceRegistered += 1;
      } else if (event.type === 'evidence_reused') {
        evidenceReused += 1;
      } else if (event.type === 'evidence_withdrawn') {
        evidenceWithdrawn += 1;
      } else if (event.type === 'fact_updated') {
        facts += 1;
      } else if (event.type === 'approval_requested') {
        approvalRequested += 1;
      } else if (event.type === 'approval_decided') {
        approvalDecided += 1;
        const decision = payloadOf(event).decision;
        if (decision === 'approved') approved += 1;
        else if (decision === 'returned') returned += 1;
        else if (decision === 'rejected') rejected += 1;
        else if (decision === 'expired') expired += 1;
      }
    }
  }

  const byStage: ObservabilityMetrics['stageDwell']['byStage'] = {};
  for (const stage of STAGES) {
    const stat = stageStats.get(stage);
    if (stat) byStage[stage] = { samples: stat.samples, avg: round2(stat.totalMs / stat.samples) };
  }

  const toolCalls = traceCases.map((item) => item.budget?.toolCallsUsed ?? 0);
  const tokens = traceCases.map((item) => item.budget?.tokensUsedK ?? 0);
  const outcomeDenominator = completed + unlocated;

  return {
    scope: 'trace-backed-visible-cases',
    generatedAt: now.toISOString(),
    notes: [
      '指标来自当前服务端 Trace 事件聚合；演示 / 验收 / 测试案件会计入，不代表真实生产流量。',
      '缺失数据率 = partial 工具结果 / 工具结果总数；源失败率 = error 工具结果 / 工具结果总数。',
      '阶段停留按事件携带的 stage 与相邻时间计算；同一时刻写入的测试事件可能显示 0 分钟。',
    ],
    cases: {
      visibleTotal: cases.length,
      traceBacked: traceCases.length,
      completed,
      unlocated,
      cancelled,
      active,
    },
    leadTime: {
      metric: 'case_created → report_drafted / run_completed（完成案件）',
      unit: 'minutes',
      count: leadTimes.length,
      avg: average(leadTimes),
      min: leadTimes.length > 0 ? round2(Math.min(...leadTimes)) : null,
      max: leadTimes.length > 0 ? round2(Math.max(...leadTimes)) : null,
    },
    stageDwell: { unit: 'minutes', byStage },
    firstHypothesis: {
      metric: 'case_created → 首次 hypothesis_created',
      unit: 'minutes',
      count: hypothesisTimes.length,
      avg: average(hypothesisTimes),
    },
    toolOutcomes: {
      total: toolTotal,
      ok: toolOk,
      partial: toolPartial,
      error: toolError,
      missingDataRate: rate(toolPartial, toolTotal),
      sourceFailureRate: rate(toolError, toolTotal),
      bySource,
    },
    evidence: {
      registered: evidenceRegistered,
      reused: evidenceReused,
      withdrawn: evidenceWithdrawn,
      facts,
    },
    approvals: {
      requested: approvalRequested,
      decided: approvalDecided,
      approved,
      returned,
      rejected,
      expired,
      returnedOrRejectedRate: rate(returned + rejected, approvalDecided),
    },
    budget: {
      traceBackedCases: traceCases.length,
      avgToolCallsUsed: average(toolCalls),
      avgTokensUsedK: average(tokens),
      maxToolCallsUsed: toolCalls.length > 0 ? Math.max(...toolCalls) : null,
    },
    outcomes: {
      completedRate: rate(completed, outcomeDenominator),
      unlocatedRate: rate(unlocated, outcomeDenominator),
    },
  };
}
