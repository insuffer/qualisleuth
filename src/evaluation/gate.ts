/**
 * src/evaluation/gate.ts
 *
 * P1-6 CI Gate 脚本：
 *   1) 合成替代评测集全部通过（不允许任何预期不符）；
 *   2) 固定种子 Trace 回放：哈希链完整、所有 Trace 案件可 fold / recover、工具轨迹与审批闭环可计数；
 *   3) 可选 QUALISLEUTH_TRACE_EVAL_PATH：对额外导出的 JSONL Trace 做同样回放检查。
 *
 * 运行：npm run eval:gate
 * 注意：这是合成 / 本地种子 Trace 的回归门禁，不是真实生产准确率或线上业务验收。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { traceEventSchema } from '../../shared/quality-contract';
import { createDemoPolicy } from '../quality/harness/run-policy';
import { DEMO_USERS } from '../server/auth';
import { QualityWorkflowService } from '../server/workflow-service';
import { runSyntheticEvaluation, type EvaluationReport } from './evaluator';
import { evaluateTraceEvents, type TraceEvaluationReport } from './trace-evaluator';

export interface P1EvaluationGateResult {
  ok: boolean;
  synthetic: {
    setId: string;
    total: number;
    passed: number;
    failed: number;
    passPercent: number;
    evidenceGrade: EvaluationReport['evidenceGrade'];
  };
  trace: TraceEvaluationReport;
  extraTrace?: TraceEvaluationReport & { path: string };
  failures: string[];
}

function parseJsonlTrace(path: string) {
  const lines = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`Trace 文件第 ${index + 1} 行不是合法 JSON：${path}`);
    }
    return traceEventSchema.parse(raw);
  });
}

export async function runP1EvaluationGate(options: {
  now?: () => Date;
  extraTracePath?: string;
} = {}): Promise<P1EvaluationGateResult> {
  const now = options.now ?? (() => new Date('2026-12-24T00:00:00.000Z'));
  const synthetic = runSyntheticEvaluation(now);
  const failures: string[] = [];
  if (synthetic.summary.failed > 0) {
    failures.push(`合成替代评测集存在 ${synthetic.summary.failed} 条未通过`);
  }

  // 固定种子的本地内存服务：生成可重复的真实 Harness 命令 Trace（3 个托管种子案件）。
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    policy: createDemoPolicy(),
    now,
  });
  let trace: TraceEvaluationReport;
  try {
    // 额外执行一次真实 Harness 探针调用（范围审批 → S3/S4 → SPI 只读工具），
    // 让固定 Trace 回放同时覆盖 tool_requested / tool_decision / tool_result 轨迹。
    const qe = DEMO_USERS['u-chen-siyuan']!;
    await service.decideApproval(
      'APR-0318-SCP-01',
      qe,
      { decision: 'approved', comment: 'eval gate：范围确认（合成验收）' },
      'eval-gate-scope',
    );
    await service.continueRun('QE-2025-0318', qe);
    await service.executeProbe('QE-2025-0318', 'ns-spi', qe);
    const events = await service.trace.readAll();
    trace = evaluateTraceEvents(events, { now: now() });
  } finally {
    service.db.close();
  }
  if (!trace.hashChainValid) failures.push(`Trace 哈希链校验失败：${trace.hashChainErrors.slice(0, 3).join('; ')}`);
  if (trace.failedCases > 0) failures.push(`Trace 回放存在 ${trace.failedCases} 个失败案件`);
  if (trace.recoveredCases < 3) failures.push(`Trace 回放案件数不足：${trace.recoveredCases}`);
  if (trace.toolMetrics.results === 0) failures.push('Trace 中无 tool_result 轨迹用于回放检查');

  let extraTrace: P1EvaluationGateResult['extraTrace'];
  const extraPath =
    options.extraTracePath ??
    process.env.QUALISLEUTH_TRACE_EVAL_PATH?.trim() ??
    '';
  if (extraPath) {
    if (!existsSync(extraPath)) {
      failures.push(`额外 Trace 文件不存在：${extraPath}`);
    } else {
      try {
        const extra = evaluateTraceEvents(parseJsonlTrace(extraPath), { now: now() });
        extraTrace = { ...extra, path: extraPath };
        if (!extra.hashChainValid) failures.push(`额外 Trace 哈希链校验失败：${extraPath}`);
        if (extra.failedCases > 0) failures.push(`额外 Trace 回放失败案件数：${extra.failedCases}（${extraPath}）`);
        if (extra.totalCases === 0) failures.push(`额外 Trace 无案件：${extraPath}`);
      } catch (error) {
        failures.push(`额外 Trace 读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return {
    ok: failures.length === 0,
    synthetic: {
      setId: synthetic.setId,
      total: synthetic.summary.total,
      passed: synthetic.summary.passed,
      failed: synthetic.summary.failed,
      passPercent: synthetic.summary.passPercent,
      evidenceGrade: synthetic.evidenceGrade,
    },
    trace,
    ...(extraTrace ? { extraTrace } : {}),
    failures,
  };
}

async function main(): Promise<void> {
  const result = await runP1EvaluationGate();
  console.log(
    JSON.stringify({
      ok: result.ok,
      synthetic: result.synthetic,
      trace: {
        totalEvents: result.trace.totalEvents,
        totalCases: result.trace.totalCases,
        recoveredCases: result.trace.recoveredCases,
        failedCases: result.trace.failedCases,
        hashChainValid: result.trace.hashChainValid,
        toolMetrics: result.trace.toolMetrics,
        eventCounts: result.trace.eventCounts,
      },
      ...(result.extraTrace
        ? {
            extraTrace: {
              path: result.extraTrace.path,
              totalEvents: result.extraTrace.totalEvents,
              totalCases: result.extraTrace.totalCases,
              failedCases: result.extraTrace.failedCases,
              hashChainValid: result.extraTrace.hashChainValid,
            },
          }
        : {}),
      failures: result.failures,
    }),
  );
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('[eval-gate] 失败：', error);
    process.exit(1);
  });
}
