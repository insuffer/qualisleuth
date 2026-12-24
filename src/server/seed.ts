/**
 * src/server/seed.ts
 *
 * 把前端原型种子中的三个「进行中」案件（0318 / 0312 / 0309）通过真实 Harness 命令重放为
 * 服务端权威案件：证据 / 事实 / 假设 / 审批 / 阶段迁移全部写入哈希链 Trace，由 fold 投影。
 * 其余案件（已结案 0305 + 20 个归档案件）为只读历史演示数据，直接由种子提供。
 *
 * 种子只用于本地验收与演示；生产案件通过 POST /api/quality/cases 创建。
 */
import {
  actorFromPrincipal,
  type ActionPlan,
  type HypothesisStatus,
  type Principal,
  type ScopeInfo,
} from '../../shared/quality-contract';
import type {
  Approval as WebApproval,
  Evidence as WebEvidence,
  InvestigationCase,
  TimelineItem,
} from '../../web/src/types';
import type { InvestigationHarness } from '../quality/harness/investigation-harness';
import { DEMO_USERS } from './auth';
import type { WorkflowMeta } from './workflow-meta';

export const MANAGED_CASE_IDS = ['QE-2025-0318', 'QE-2025-0312', 'QE-2025-0309'] as const;
export type ManagedCaseId = (typeof MANAGED_CASE_IDS)[number];

export const HARNESS_ACTOR = { role: 'harness' as const, name: 'Harness' };

/** 8 条根因准入规则全部满足的输入（演示流程中由人工审批 + 探针结果保障，规则评估仍由 Harness 计算并留痕）。 */
export const ROOT_CAUSE_RULES_ALL_PASS = {
  mechanismExplained: true,
  traceableSupportingEvidence: true,
  refutingRecorded: true,
  probeCompletedOrExplained: true,
  scopeDefined: true,
  freshnessAcceptable: true,
  assertionsCited: true,
  unknownsExplicit: true,
} as const;

const OWNER_USER_IDS: Record<string, string> = {
  陈思远: 'u-chen-siyuan',
  周岚: 'u-zhou-lan',
  林浩: 'u-lin-hao',
};

export function ownerPrincipalFor(ownerName: string): Principal {
  const userId = OWNER_USER_IDS[ownerName];
  const user = userId ? DEMO_USERS[userId] : undefined;
  if (!user) throw new Error(`种子案件负责人 ${ownerName} 没有对应的演示账号。`);
  return user;
}

function numericId(id: string): number {
  const match = /(\d+)/.exec(id);
  return match ? Number(match[1]) : 0;
}

export function remapEvidenceIds(ids: string[] | undefined, map: Record<string, string>): string[] {
  return (ids ?? []).map((id) => map[id] ?? id);
}

export function remapText(text: string, map: Record<string, string>): string {
  let output = text;
  for (const [from, to] of Object.entries(map)) {
    if (from !== to) output = output.split(from).join(to);
  }
  return output;
}

/** 种子中的结构化范围（生产案件范围来自人工确认的 ScopeInfo）。 */
export function initialScopeFor(caseId: string, seedCase: InvestigationCase): ScopeInfo {
  if (caseId === 'QE-2025-0318') {
    return {
      factories: ['苏州二厂'],
      lines: ['SMT 03 线'],
      products: ['ECU-A21'],
      equipmentIds: ['RF-03', 'SPI-03'],
      lotIds: [
        'LOT-241114-02',
        'LOT-241114-05',
        'LOT-241115-01',
        'LOT-241115-04',
        'LOT-241115-07',
        'LOT-241116-02',
        'LOT-241116-05',
        'LOT-241117-01',
        'LOT-241117-04',
      ],
      timeWindow: {
        from: '2025-11-14T00:00:00.000+08:00',
        to: '2025-11-17T23:59:59.000+08:00',
        timezone: 'Asia/Shanghai',
      },
      batches: 9,
      units: 1240,
      customerRisk: 'unknown',
      confirmed: false,
      exclusions: ['SMT-01 线', '11/14 之前与 11/17 之后的工单'],
      summary: '纳入 SMT-03 线 11/14–11/17 共 9 个批次、1,240 片；排除 SMT-01 线与其他时段。',
    };
  }
  if (caseId === 'QE-2025-0312') {
    return {
      factories: ['苏州二厂'],
      lines: ['机加 02 线'],
      products: ['电机壳体 M-220'],
      equipmentIds: ['PRESS-02', 'LEAK-04'],
      lotIds: ['LOT-251203-02', 'LOT-251203-06', 'LOT-251204-01'],
      timeWindow: {
        from: '2025-12-03T00:00:00.000+08:00',
        to: '2025-12-04T23:59:59.000+08:00',
        timezone: 'Asia/Shanghai',
      },
      batches: 3,
      units: 860,
      customerRisk: 'no_shipment',
      confirmed: false,
      exclusions: ['12/03 之前批次（气密测试全部在控）'],
      summary: seedCase.scope.summary,
    };
  }
  if (caseId === 'QE-2025-0309') {
    return {
      factories: ['东莞一厂'],
      lines: ['组装 01 线'],
      products: ['FPC 连接器 C-08'],
      equipmentIds: ['JC-05'],
      lotIds: ['LOT-251201-11', 'LOT-251202-04'],
      timeWindow: {
        from: '2025-12-01T00:00:00.000+08:00',
        to: '2025-12-02T23:59:59.000+08:00',
        timezone: 'Asia/Shanghai',
      },
      batches: 2,
      units: 2160,
      customerRisk: 'no_shipment',
      confirmed: false,
      exclusions: ['其他压接工位同期批次（插拔力在控）'],
      summary: seedCase.scope.summary,
    };
  }
  return {
    factories: [seedCase.factory],
    lines: [seedCase.line],
    products: [seedCase.product],
    equipmentIds: [],
    lotIds: [],
    timeWindow: {
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-01T00:00:00.000Z',
      timezone: 'Asia/Shanghai',
    },
    batches: 0,
    units: 0,
    customerRisk: 'unknown',
    confirmed: false,
    exclusions: [],
    summary: '待确认',
  };
}

function toEvidenceDraft(evidence: WebEvidence) {
  const limitations = evidence.limitations
    .map((item) => item.replace(/^已撤回：/, '').trim())
    .filter((item) => item.length > 0);
  return {
    kind: evidence.kind,
    claim: evidence.claim,
    ...(evidence.detail ? { detail: evidence.detail } : {}),
    ...(evidence.payloadPreview && evidence.payloadPreview.length > 0 ? { payloadPreview: evidence.payloadPreview } : {}),
    provenance: {
      system: evidence.provenance.system,
      sourceId: evidence.provenance.sourceId,
      queryId: evidence.provenance.queryId,
      recordIds: [...evidence.provenance.recordIds],
      observedAt: evidence.provenance.observedAt,
      ...(evidence.provenance.asOf ? { asOf: evidence.provenance.asOf } : {}),
      ...(evidence.provenance.units ? { units: evidence.provenance.units } : {}),
      ...(evidence.provenance.timezone ? { timezone: evidence.provenance.timezone } : {}),
      ...(evidence.provenance.sampleSize ? { sampleSize: evidence.provenance.sampleSize } : {}),
    },
    status: evidence.status === 'verified' ? ('verified' as const) : ('observed' as const),
    limitations: limitations.length > 0 ? limitations : ['种子证据（演示数据）'],
    ...(evidence.freshness ? { freshness: evidence.freshness } : {}),
  };
}

/** 生成围堵与纠正措施草稿（actions 审批对象；策略开启 actionCountersignEnabled 时按措施类别追加会签组）。 */
export function buildActionPlan(seed: {
  caseId: string;
  units: number;
  batches: number;
  line: string;
  product: string;
}, nowIso: string, version = 'v1.0'): ActionPlan {
  const dueAt = new Date(Date.parse(nowIso) + 72 * 3_600_000).toISOString();
  if (seed.caseId === 'QE-2025-0309') {
    return {
      version,
      actions: [
        {
          id: 'ACT-01',
          category: 'quality',
          description: '隔离在制品 2,160 件并复核连接器插拔力检验记录',
          owner: '林浩',
          dueAt,
        },
        {
          id: 'ACT-02',
          category: 'process',
          description: '复核并固化 JC-05 压接高度与压接工艺参数',
          owner: '工艺工程 王工',
          dueAt,
        },
        {
          id: 'ACT-03',
          category: 'equipment',
          description: '校验 JC-05 压接机模具闭合限位并恢复设备点检',
          owner: '设备工程 李工',
          dueAt,
        },
      ],
    };
  }
  if (seed.caseId === 'QE-2025-0318') {
    return {
      version,
      actions: [
        {
          id: 'ACT-01',
          category: 'quality',
          description: '隔离在制品 1,240 片并暂停 RF-03 第 5 温区排产，复核炉温曲线记录',
          owner: '陈思远',
          dueAt,
        },
        {
          id: 'ACT-02',
          category: 'process',
          description: '校验回流焊工艺参数与热电偶校准，固化第 5 温区峰值温度点检',
          owner: '工艺工程 王工',
          dueAt,
        },
        {
          id: 'ACT-03',
          category: 'equipment',
          description: '检修 RF-03 第 5 温区加热回路与接线端子，复核电流跌落记录',
          owner: '设备工程 李工',
          dueAt,
        },
      ],
    };
  }
  return {
    version,
    actions: [
      {
        id: 'ACT-01',
        category: 'quality',
        description: `隔离 ${seed.line} 相关在制品（${seed.units} 片 / ${seed.batches} 批）并复核检验记录`,
        owner: '质量工程',
        dueAt,
      },
      {
        id: 'ACT-02',
        category: 'process',
        description: `复核 ${seed.product} 关键工艺参数并固化作业标准`,
        owner: '工艺工程 王工',
        dueAt,
      },
      {
        id: 'ACT-03',
        category: 'equipment',
        description: `校验 ${seed.line} 关键设备状态与传感器，恢复点检`,
        owner: '设备工程 李工',
        dueAt,
      },
    ],
  };
}

function buildSeedMeta(seedCase: InvestigationCase): WorkflowMeta {
  return {
    ownerRole: seedCase.ownerRole,
    updatedAtLabel: seedCase.updatedAtLabel,
    conclusion: structuredClone(seedCase.conclusion),
    timeline: structuredClone(seedCase.timeline),
    nextSteps: structuredClone(seedCase.nextSteps),
    tokenK: seedCase.budget.tokensUsedK,
    toolCallsBaseline: seedCase.budget.toolCallsUsed,
  };
}

function remapMeta(meta: WorkflowMeta, idMap: Record<string, string>): WorkflowMeta {
  const mapTimelineItem = (item: TimelineItem): TimelineItem => ({
    ...item,
    title: remapText(item.title, idMap),
    meta: remapText(item.meta, idMap),
    ...(item.code ? { code: remapText(item.code, idMap) } : {}),
    ...(item.result ? { result: remapText(item.result, idMap) } : {}),
    ...(item.warning ? { warning: remapText(item.warning, idMap) } : {}),
    ...(item.evidenceIds ? { evidenceIds: remapEvidenceIds(item.evidenceIds, idMap) } : {}),
  });
  return {
    ...meta,
    conclusion: {
      ...meta.conclusion,
      text: remapText(meta.conclusion.text, idMap),
    },
    timeline: meta.timeline.map(mapTimelineItem),
    nextSteps: meta.nextSteps.map((step) => ({
      ...step,
      title: remapText(step.title, idMap),
      ...(step.subLabel ? { subLabel: remapText(step.subLabel, idMap) } : {}),
      ...(step.doneSummary ? { doneSummary: remapText(step.doneSummary, idMap) } : {}),
      ...(step.evidenceId ? { evidenceId: idMap[step.evidenceId] ?? step.evidenceId } : {}),
    })),
  };
}

/**
 * 通过 Harness 真实命令把一个种子案件重放到种子所处的阶段 / 审批状态。
 * 返回该案件的初始工作流展示元数据（时间线 / 结论 / 下一步 / token 基线）。
 */
export async function seedManagedCase(
  harness: InvestigationHarness,
  seedCase: InvestigationCase,
  seedApprovals: WebApproval[],
  nowIso: string,
): Promise<WorkflowMeta> {
  const caseId = seedCase.id;
  const ownerPrincipal = ownerPrincipalFor(seedCase.owner);
  const leadPrincipal = DEMO_USERS['u-gu-mingyuan']!;
  const leadActor = actorFromPrincipal(leadPrincipal);

  await harness.start(
    {
      caseId,
      runId: seedCase.runId,
      ...(seedCase.issueId ? { issueId: seedCase.issueId } : {}),
      title: seedCase.title,
      priority: seedCase.priority,
      owner: seedCase.owner,
      factory: seedCase.factory,
      line: seedCase.line,
      product: seedCase.product,
      defect: seedCase.defect,
      initialScope: initialScopeFor(caseId, seedCase),
    },
    ownerPrincipal,
  );
  await harness.advanceStage(caseId, 'fact_finding', { intakeIdentified: true }, HARNESS_ACTOR);

  // 证据：按种子顺序登记（含已撤回证据 -> 先登记再撤回），保持 EV 编号与种子一致。
  const evidenceIdMap: Record<string, string> = {};
  const orderedEvidence = [...seedCase.evidence, ...(seedCase.withdrawnEvidence ?? [])].sort(
    (a, b) => numericId(a.id) - numericId(b.id),
  );
  for (const evidence of orderedEvidence) {
    const recorded = await harness.recordEvidence(caseId, toEvidenceDraft(evidence), HARNESS_ACTOR);
    evidenceIdMap[evidence.id] = recorded.evidenceId;
    if (evidence.status === 'withdrawn') {
      const reason =
        evidence.limitations
          .map((item) => item.replace(/^已撤回：/, '').trim())
          .find((item) => item.includes('撤回')) ?? '来源口径冲突，已撤回，不参与推断';
      await harness.withdrawEvidence(caseId, recorded.evidenceId, reason, HARNESS_ACTOR);
    }
  }

  // 事实
  for (const fact of seedCase.facts) {
    const evidenceIds = remapEvidenceIds(fact.evidenceIds, evidenceIdMap);
    await harness.addFact(
      caseId,
      {
        claim: remapText(fact.claim, evidenceIdMap),
        evidenceIds,
        status: fact.status === 'verified' ? 'verified' : 'observed',
      },
      HARNESS_ACTOR,
    );
  }

  // 假设（种子里已 confirmed 的假设先以 supported 创建，待根因审批后再确认）
  for (const hypothesis of seedCase.hypotheses) {
    const status: HypothesisStatus = hypothesis.status === 'confirmed' ? 'supported' : hypothesis.status;
    await harness.addHypothesis(
      caseId,
      {
        category: hypothesis.category,
        statement: remapText(hypothesis.statement, evidenceIdMap),
        supportingEvidenceIds: remapEvidenceIds(hypothesis.supportingEvidenceIds, evidenceIdMap),
        refutingEvidenceIds: remapEvidenceIds(hypothesis.refutingEvidenceIds, evidenceIdMap),
        missingEvidence: [...hypothesis.missingEvidence],
        ...(hypothesis.verificationProbe
          ? {
              verificationProbe: {
                toolIds: [...hypothesis.verificationProbe.toolIds],
                description: hypothesis.verificationProbe.description,
                humanRequired: hypothesis.verificationProbe.humanRequired,
                ...(hypothesis.verificationProbe.status ? { status: hypothesis.verificationProbe.status } : {}),
                ...(hypothesis.verificationProbe.resultNote
                  ? { resultNote: hypothesis.verificationProbe.resultNote }
                  : {}),
              },
            }
          : {}),
        status,
        ...(typeof hypothesis.confidence === 'number' ? { confidence: hypothesis.confidence } : {}),
        ...(hypothesis.note ? { note: hypothesis.note } : {}),
      },
      HARNESS_ACTOR,
    );
  }

  await harness.advanceStage(caseId, 'scope', { keyFactsTraceable: true }, HARNESS_ACTOR);

  const meta = buildSeedMeta(seedCase);
  const approvalIdMap: Record<string, string> = {};
  const scopeSeed = seedApprovals.find((item) => item.kind === 'scope');

  if (caseId === 'QE-2025-0318') {
    const summary = scopeSeed?.summary ?? seedCase.scope.summary;
    const { approval } = await harness.requestApproval(
      caseId,
      {
        kind: 'scope',
        title: scopeSeed?.title ?? '审批调查范围',
        summary: remapText(summary, evidenceIdMap),
        ...(scopeSeed?.impact ? { impact: remapText(scopeSeed.impact, evidenceIdMap) } : {}),
        ...(scopeSeed?.risk ? { risk: remapText(scopeSeed.risk, evidenceIdMap) } : {}),
        evidenceIds: remapEvidenceIds(scopeSeed?.evidenceIds, evidenceIdMap),
      },
      HARNESS_ACTOR,
    );
    if (scopeSeed) approvalIdMap[scopeSeed.id] = approval.id;
  } else if (caseId === 'QE-2025-0312') {
    const scopeApproval = await harness.requestApproval(
      caseId,
      {
        kind: 'scope',
        title: '确认调查范围',
        summary: seedCase.scope.summary,
        impact: '批准后进入 S3 假设生成与验证探针。',
        risk: '范围过宽会扩大排查成本。',
        evidenceIds: [evidenceIdMap['EV-0312-01']!, evidenceIdMap['EV-0312-03']!],
      },
      HARNESS_ACTOR,
    );
    await harness.decideApproval(
      caseId,
      {
        approvalId: scopeApproval.approval.id,
        decision: 'approved',
        comment: '范围核对无误：3 个批次、860 件在制品已隔离，同意按该范围继续调查。',
        idempotencyKey: 'seed:0312:scope',
      },
      ownerPrincipal,
    );
    await harness.advanceStage(caseId, 'hypothesis_generation', {}, HARNESS_ACTOR);
    await harness.advanceStage(caseId, 'hypothesis_testing', {}, HARNESS_ACTOR);
    await harness.advanceStage(caseId, 'root_cause_review', { allProbesCompleted: true, hasNewEvidence: true }, HARNESS_ACTOR);
    const rcSeed = seedApprovals.find((item) => item.kind === 'root_cause');
    const rootCause = await harness.requestApproval(
      caseId,
      {
        approvalId: 'APR-0312-RC-01',
        kind: 'root_cause',
        hypothesisId: 'H1',
        title: rcSeed?.title ?? '确认候选根因 H1',
        summary: remapText(rcSeed?.summary ?? `确认候选根因：${seedCase.hypotheses[0]?.statement ?? ''}`, evidenceIdMap),
        ...(rcSeed?.impact ? { impact: remapText(rcSeed.impact, evidenceIdMap) } : {}),
        ...(rcSeed?.risk ? { risk: remapText(rcSeed.risk, evidenceIdMap) } : {}),
        evidenceIds: remapEvidenceIds(rcSeed?.evidenceIds, evidenceIdMap),
      },
      HARNESS_ACTOR,
    );
    if (rcSeed) approvalIdMap[rcSeed.id] = rootCause.approval.id;
  } else if (caseId === 'QE-2025-0309') {
    const scopeApproval = await harness.requestApproval(
      caseId,
      {
        kind: 'scope',
        title: '确认调查范围',
        summary: seedCase.scope.summary,
        impact: '批准后进入 S3 假设生成与验证探针。',
        risk: '范围过宽会扩大排查成本。',
        evidenceIds: [evidenceIdMap['EV-0309-01']!, evidenceIdMap['EV-0309-02']!],
      },
      HARNESS_ACTOR,
    );
    await harness.decideApproval(
      caseId,
      {
        approvalId: scopeApproval.approval.id,
        decision: 'approved',
        comment: '范围核对无误：2 个批次、2,160 件已隔离在成品仓，同意按该范围继续调查。',
        idempotencyKey: 'seed:0309:scope',
      },
      ownerPrincipal,
    );
    await harness.advanceStage(caseId, 'hypothesis_generation', {}, HARNESS_ACTOR);
    await harness.advanceStage(caseId, 'hypothesis_testing', {}, HARNESS_ACTOR);
    await harness.advanceStage(caseId, 'root_cause_review', { allProbesCompleted: true, hasNewEvidence: true }, HARNESS_ACTOR);
    const rootCauseApproval = await harness.requestApproval(
      caseId,
      {
        approvalId: 'APR-0309-RC-01',
        kind: 'root_cause',
        hypothesisId: 'H1',
        title: '确认候选根因 H1',
        summary: '压接高度偏低导致连接器端子保持力不足。H2 已反驳，验证探针已完成，建议进入 S6 措施草拟。',
        impact: '批准后进入 S6 措施与验证；Agent 不会自动执行任何动作。',
        risk: '若无压接高度校验记录，需在措施阶段补充确认。',
        evidenceIds: [
          evidenceIdMap['EV-0309-03']!,
          evidenceIdMap['EV-0309-02']!,
          evidenceIdMap['EV-0309-04']!,
        ],
      },
      HARNESS_ACTOR,
    );
    await harness.decideApproval(
      caseId,
      {
        approvalId: rootCauseApproval.approval.id,
        decision: 'approved',
        comment: '同意根因 H1：压接高度 0.78mm 低于规格下限，机制与证据链一致。',
        idempotencyKey: 'seed:0309:root-cause',
      },
      leadPrincipal,
    );
    const projection = await harness.getCase(caseId);
    const h1 = projection.hypotheses['H1']!;
    await harness.updateHypothesis(
      caseId,
      { ...h1, status: 'confirmed', note: '已由质量负责人顾明远确认为根因' },
      leadActor,
    );
    await harness.advanceStage(caseId, 'actions', { rootCauseEvaluation: ROOT_CAUSE_RULES_ALL_PASS }, HARNESS_ACTOR);
    const actionSeed = seedApprovals.find((item) => item.kind === 'actions');
    const actionPlan = buildActionPlan(
      { caseId, units: 2160, batches: 2, line: seedCase.line, product: seedCase.product },
      nowIso,
      'v1.0',
    );
    const actionsApproval = await harness.requestApproval(
      caseId,
      {
        approvalId: 'APR-0309-ACT-01',
        kind: 'actions',
        actionPlan,
        title: actionSeed?.title ?? '审批围堵与纠正措施草稿',
        summary: remapText(actionSeed?.summary ?? '围堵与纠正措施草稿待审批。', evidenceIdMap),
        ...(actionSeed?.impact ? { impact: remapText(actionSeed.impact, evidenceIdMap) } : {}),
        ...(actionSeed?.risk ? { risk: remapText(actionSeed.risk, evidenceIdMap) } : {}),
        evidenceIds: remapEvidenceIds(actionSeed?.evidenceIds, evidenceIdMap),
      },
      HARNESS_ACTOR,
    );
    if (actionSeed) approvalIdMap[actionSeed.id] = actionsApproval.approval.id;
    meta.actionPlan = actionPlan;
  }

  return remapMeta(meta, { ...evidenceIdMap, ...approvalIdMap });
}

