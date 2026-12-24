import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import { resolveAuthConfig, signSsoToken } from '../src/server/auth';
import { DemoSourceHub } from '../src/server/demo-tools';
import { runP1EvaluationGate } from '../src/evaluation/gate';
import { mapError } from '../src/server/errors';
import { PdfRenderFailedError, PdfRendererUnavailableError, resolveChromeExecutable } from '../src/server/report-pdf';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

interface CallOptions {
  user?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

interface CallResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
  text: string;
}

async function call(app: Hono, method: string, path: string, options: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.user) headers['x-demo-user'] = options.user;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.request(path, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON (e.g. SSE)
  }
  return { status: response.status, json, text };
}

const QE = 'u-chen-siyuan';
const SUPERVISOR = 'u-supervisor';
const LEAD = 'u-gu-mingyuan';
const PROCESS = 'u-process-wang';
const LIN = 'u-lin-hao';

async function setup(clock: MutableClock = new MutableClock(T0)) {
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    now: clock.now,
  });
  const app = createApp(service);
  return { service, app, clock };
}

async function decide(
  app: Hono,
  approvalId: string,
  user: string,
  decision: 'approved' | 'returned' | 'rejected',
  comment: string,
  key: string,
) {
  return call(app, 'POST', `/api/quality/approvals/${approvalId}/decision`, {
    user,
    headers: { 'Idempotency-Key': key },
    body: { decision, comment },
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('P0-8 API：启动种子（Harness 重放）与 bootstrap', () => {
  it('bootstrap 返回 24 个案件：3 个 Harness 管理的进行中案件 + 1 个已结案 + 20 个归档；读模型按数据范围过滤', async () => {
    const { app, service, clock } = await setup();
    const res = await call(app, 'GET', '/api/quality/bootstrap', { user: LEAD });
    expect(res.status).toBe(200);
    const boot = res.json.data;
    expect(boot.data.caseOrder).toHaveLength(24);
    expect(boot.user.userId).toBe(LEAD);
    expect(boot.users.length).toBeGreaterThanOrEqual(6);
    expect(boot.managedCaseIds).toEqual(['QE-2025-0318', 'QE-2025-0312', 'QE-2025-0309']);
    expect(boot.policy.policyId).toBe('POL-SMT-PILOT-V3');
    expect(boot.policy.writeTools).toBe('disabled');
    expect(boot.policy.approvalReminderMinutes).toEqual([30, 5]);
    // 0318 / 0312 / 0309 的待审批由 Harness 生成；0305 的已批准审批为静态历史数据
    const pending = boot.data.approvals.filter((a: { status: string }) => a.status === 'pending');
    expect(pending.map((a: { id: string }) => a.id).sort()).toEqual([
      'APR-0309-ACT-01',
      'APR-0312-RC-01',
      'APR-0318-SCP-01',
    ]);
    const approval0305 = boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0305-01');
    expect(approval0305.status).toBe('approved');
    expect(boot.data.cases['QE-2025-0305'].status).toBe('completed');
    expect(boot.lastSeq).toBe(await service.trace.getLastSeq());
    expect(boot.serverNow).toBe(clock.iso());
  });

  it('读路径数据范围过滤：陈思远只看到 SMT 03 线 / ECU-A21；王主管按工厂过滤；跨范围详情 / Trace / 报告 / 导出 403', async () => {
    const { app } = await setup();

    // 陈思远（qe：苏州二厂 / SMT 03 线 / ECU-A21）只看到 0318
    const qeBoot = (await call(app, 'GET', '/api/quality/bootstrap', { user: QE })).json.data;
    expect(qeBoot.data.caseOrder).toEqual(['QE-2025-0318']);
    expect(Object.keys(qeBoot.data.cases)).toEqual(['QE-2025-0318']);
    expect(qeBoot.data.approvals.map((a: { id: string }) => a.id)).toEqual(['APR-0318-SCP-01']);
    expect(qeBoot.data.trace.every((e: { caseId: string }) => e.caseId === 'QE-2025-0318')).toBe(true);
    expect(qeBoot.managedCaseIds).toEqual(['QE-2025-0318']);
    const qeCases = await call(app, 'GET', '/api/quality/cases', { user: QE });
    expect(qeCases.json.data.map((c: { id: string }) => c.id)).toEqual(['QE-2025-0318']);
    const qeApprovals = await call(app, 'GET', '/api/quality/approvals', { user: QE });
    expect(qeApprovals.json.data.map((a: { id: string }) => a.id)).toEqual(['APR-0318-SCP-01']);

    // 跨范围读：详情 / trace / 报告 / 导出 / 审批决定均 403
    const foreign = [
      await call(app, 'GET', '/api/quality/cases/QE-2025-0312', { user: QE }),
      await call(app, 'GET', '/api/quality/cases/QE-2025-0312/trace', { user: QE }),
      await call(app, 'GET', '/api/quality/cases/QE-2025-0309/report', { user: QE }),
      await call(app, 'GET', '/api/quality/cases/QE-2025-0305/reports/v1.0/export?format=md', { user: QE }),
      await call(app, 'POST', '/api/quality/cases/QE-2025-0312/close', { user: QE, body: {} }),
    ];
    for (const res of foreign) {
      expect(res.status).toBe(403);
      expect(res.json.error.code).toBe('FORBIDDEN');
    }
    const foreignTrace = await call(app, 'GET', '/api/quality/trace/export?caseId=QE-2025-0312', { user: QE });
    expect(foreignTrace.status).toBe(403);
    const ownTraceExport = await call(app, 'GET', '/api/quality/trace/export', { user: QE });
    expect(ownTraceExport.status).toBe(200);
    expect(ownTraceExport.json.data.every((e: { caseId: string }) => e.caseId === 'QE-2025-0318')).toBe(true);
    const qeNotifications = await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0312', { user: QE });
    expect(qeNotifications.status).toBe(403);
    const qeSse = await app.request('/api/quality/cases/QE-2025-0312/events?afterSeq=0', {
      headers: { 'x-demo-user': QE },
    });
    expect(qeSse.status).toBe(403);

    // 王主管（quality_supervisor：苏州二厂）：看到 0318 / 0312 / 0305，看不到东莞一厂 0309
    const supBoot = (await call(app, 'GET', '/api/quality/bootstrap', { user: SUPERVISOR })).json.data;
    expect(supBoot.data.caseOrder).toContain('QE-2025-0318');
    expect(supBoot.data.caseOrder).toContain('QE-2025-0312');
    expect(supBoot.data.caseOrder).toContain('QE-2025-0305');
    expect(supBoot.data.caseOrder).not.toContain('QE-2025-0309');
    expect(supBoot.data.approvals.some((a: { id: string }) => a.id === 'APR-0309-ACT-01')).toBe(false);

    // 林浩（东莞一厂）看不到苏州案件与审批
    const linBoot = (await call(app, 'GET', '/api/quality/bootstrap', { user: LIN })).json.data;
    expect(linBoot.data.caseOrder).not.toContain('QE-2025-0318');
    expect(linBoot.data.caseOrder).toContain('QE-2025-0309');
    expect(linBoot.data.approvals.some((a: { id: string }) => a.id === 'APR-0318-SCP-01')).toBe(false);

    // mine=1：只返回当前身份可处理的待审批（陈思远：0318 范围审批；顾明远：0312 根因，不含已由四眼排除的 0318）
    const mineQe = await call(app, 'GET', '/api/quality/approvals?mine=1', { user: QE });
    expect(mineQe.json.data.map((a: { id: string }) => a.id)).toEqual(['APR-0318-SCP-01']);
    const mineLead = await call(app, 'GET', '/api/quality/approvals?mine=1', { user: LEAD });
    const leadIds = mineLead.json.data.map((a: { id: string }) => a.id);
    expect(leadIds).toContain('APR-0312-RC-01');
    expect(leadIds).not.toContain('APR-0318-SCP-01');
    // 顾明远查看全部待审批（不限 mine）
    const allLead = await call(app, 'GET', '/api/quality/approvals?status=pending', { user: LEAD });
    expect(allLead.json.data).toHaveLength(3);
  });

  it('0318 主案件由真实 Harness 事件构成：证据编号、撤回证据、假设、事实与业务时段 TTL 一致', async () => {
    const { app } = await setup();
    const boot = (await call(app, 'GET', '/api/quality/bootstrap', { user: LEAD })).json.data;
    const main = boot.data.cases['QE-2025-0318'];
    expect(main.stage).toBe('scope');
    expect(main.paused).toBe(true); // 待审批 -> run_paused
    expect(main.evidence.map((e: { id: string }) => e.id)).toEqual([
      'EV-001', 'EV-002', 'EV-003', 'EV-004', 'EV-005', 'EV-006', 'EV-007', 'EV-008', 'EV-009', 'EV-010', 'EV-011',
      'EV-012', 'EV-013', 'EV-014', 'EV-015', 'EV-016', 'EV-017', 'EV-019', 'EV-020', 'EV-021', 'EV-022',
    ]);
    expect(main.withdrawnEvidence.map((e: { id: string }) => e.id)).toEqual(['EV-018']);
    expect(main.hypotheses.map((h: { id: string; status: string }) => `${h.id}:${h.status}`)).toEqual([
      'H1:supported', 'H2:open', 'H3:inconclusive', 'H4:refuted', 'H5:open',
    ]);
    expect(main.facts.map((f: { id: string }) => f.id)).toEqual(['F-01', 'F-02', 'F-03', 'F-04', 'F-05', 'F-06']);

    const approval = boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01');
    expect(approval.kind).toBe('scope');
    expect(approval.status).toBe('pending');
    expect(approval.target.type).toBe('scope');
    expect(approval.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approval.requiredApproverGroups).toEqual([['qe', 'quality_supervisor']]);
    expect(approval.requireSeparateApprover).toBe(false);
    expect(approval.calendarId).toBe('CN-SUZHOU-PILOT-8H');
    expect(approval.initialDurationSec).toBe(7200); // P1 scope = 2 业务小时
    // T0 = 2026-12-22 11:00 Asia/Shanghai；+2 工作小时 = 14:00（跳过 12:00–13:00 午休）
    expect(approval.expiresAt).toBe('2026-12-22T06:00:00.000Z');
    expect(approval.requestedBy).toEqual({ userId: 'u-chen-siyuan', name: '陈思远' });
    expect(approval.signatures).toEqual([]);

    const trace = boot.data.trace.filter((e: { caseId: string }) => e.caseId === 'QE-2025-0318');
    expect(trace.some((e: { type: string }) => e.type === 'evidence_withdrawn')).toBe(true);
    expect(trace.filter((e: { type: string }) => e.type === 'evidence_registered')).toHaveLength(22);
    expect(trace.some((e: { type: string }) => e.type === 'approval_requested')).toBe(true);
    // 0312 / 0309 的真实审批角色组与多签
    const rc0312 = boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0312-RC-01');
    expect(rc0312.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(rc0312.requireSeparateApprover).toBe(true);
    const act0309 = boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0309-ACT-01');
    expect(act0309.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(act0309.target.type).toBe('action_plan');
    expect(act0309.target.actionIds).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
    const c0309 = boot.data.cases['QE-2025-0309'];
    expect(c0309.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('confirmed');
    expect(c0309.stage).toBe('actions');
    // 审批页 / 工作台要展示「Agent 处置办法」，视图层需带出结构化 actionPlan（而非只有摘要）
    expect(c0309.actionPlan.actions.map((a: { id: string }) => a.id)).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
    expect(c0309.actionPlan.actions.map((a: { category: string }) => a.category)).toEqual(['quality', 'process', 'equipment']);
  });
});

describe('P0-8 API：审批 / 四眼 / 多签 / 完整 S2→S7 流程', () => {
  it('主案件完整流程：范围审批 → 三个探针 → 根因四眼 → actions 单人审批 → 报告签核结案', async () => {
    const { app, service } = await setup();
    const caseId = 'QE-2025-0318';

    // 待审批期间探针被暂挂
    const blocked = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-spi/execute`, { user: QE });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error.code).toBe('GATE_BLOCKED');

    // 缺少 Idempotency-Key 的审批决定被拒绝
    const noKey = await call(app, 'POST', '/api/quality/approvals/APR-0318-SCP-01/decision', {
      user: QE,
      body: { decision: 'approved', comment: '同意' },
    });
    expect(noKey.status).toBe(400);

    // 1) 范围审批：QE 可同人批准（scope 不要求四眼）；返回真实业务时段 TTL 与绑定对象
    const scopeApproved = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '范围核对无误，同意按 9 个批次开展调查。', 'idem-scope-1');
    expect(scopeApproved.status).toBe(200);
    expect(scopeApproved.json.data.case.stage).toBe('hypothesis_generation');
    expect(scopeApproved.json.data.case.status).toBe('active');
    expect(scopeApproved.json.data.case.paused).toBe(false);
    expect(scopeApproved.json.data.case.scope.confirmed).toBe(true);
    expect(scopeApproved.json.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01').status).toBe('approved');

    // 幂等重放：同 key + 同请求体 → 相同结果；不同请求体 → 409
    const replay = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '范围核对无误，同意按 9 个批次开展调查。', 'idem-scope-1');
    expect(replay.status).toBe(200);
    expect(replay.json).toEqual(scopeApproved.json);
    const conflictRes = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '不同的意见', 'idem-scope-1');
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.json.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // 2) 开始验证（S3 → S4）
    const started = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: QE, body: { mode: 'continue' } });
    expect(started.status).toBe(200);
    expect(started.json.data.case.stage).toBe('hypothesis_testing');

    // 3) 自动探针 SPI：调用真实 ToolProxy + DemoSourceHub，H3 被反驳并登记 EV-023 与事实
    const spi = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-spi/execute`, { user: QE });
    expect(spi.status).toBe(200);
    const afterSpi = spi.json.data.case;
    expect(afterSpi.evidence.some((e: { id: string }) => e.id === 'EV-023')).toBe(true);
    expect(afterSpi.hypotheses.find((h: { id: string }) => h.id === 'H3').status).toBe('refuted');
    expect(afterSpi.hypotheses.find((h: { id: string }) => h.id === 'H3').refutingEvidenceIds).toContain('EV-023');
    expect(afterSpi.facts.some((f: { claim: string }) => f.claim.includes('SPI 锡厚均值 118μm'))).toBe(true);
    expect(afterSpi.nextSteps.find((s: { id: string }) => s.id === 'ns-spi').status).toBe('done');
    expect(afterSpi.stage).toBe('hypothesis_testing');

    // 4) 现场复测（237.6°C < 240.0 支持阈值）：真实 recordEvidence + updateHypothesis + probe policy 版本
    const measured = await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, {
      user: QE,
      body: { stepId: 'ns-oven', value: 237.6, unit: '°C', instrument: '9-point thermocouple' },
    });
    expect(measured.status).toBe(201);
    const afterOven = measured.json.data.case;
    const h1AfterOven = afterOven.hypotheses.find((h: { id: string }) => h.id === 'H1');
    expect(h1AfterOven.status).toBe('supported');
    expect(h1AfterOven.confidence).toBeGreaterThanOrEqual(0.76);
    expect(h1AfterOven.note).toContain('oven-retest-pilot@1.0');
    const ev024 = afterOven.evidence.find((e: { id: string }) => e.id === 'EV-024');
    expect(ev024.kind).toBe('human_validation');
    expect(ev024.provenance.system).toBe('人工验证');
    expect(ev024.provenance.sourceId).toBe('human.u-chen-siyuan');
    expect(ev024.payloadPreview.some((p: { field: string; value: string }) => p.field === 'policy_version' && p.value === 'oven-retest-pilot@1.0')).toBe(true);

    // 5) 相似案例（参考材料）：全部探针完成 → S5 + 自动创建 root_cause 审批
    const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-history/execute`, { user: QE });
    expect(history.status).toBe(200);
    const afterHistory = history.json.data.case;
    expect(afterHistory.stage).toBe('root_cause_review');
    expect(afterHistory.hypotheses.find((h: { id: string }) => h.id === 'H1').supportingEvidenceIds).toContain('EV-025');
    const refEvidence = afterHistory.evidence.find((e: { id: string }) => e.id === 'EV-025');
    expect(refEvidence.status).toBe('observed');
    const rcPending = history.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending');
    expect(rcPending).toBeTruthy();
    expect(rcPending.title).toBe('确认候选根因 H1');
    expect(rcPending.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(rcPending.requireSeparateApprover).toBe(true);
    expect(rcPending.target.type).toBe('hypothesis');
    expect(rcPending.target.hypothesisId).toBe('H1');
    expect(rcPending.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(rcPending.evidenceIds.length).toBeGreaterThan(0);

    // 6) 四眼 / 角色矩阵：QE、质量主管不能批准 root_cause；角色与数据范围不足返回 403
    const qeTryRc = await decide(app, rcPending.id, QE, 'approved', '自己批准根因', 'idem-rc-qe');
    expect(qeTryRc.status).toBe(403);
    expect(qeTryRc.json.error.code).toBe('FORBIDDEN');
    const supervisorTryRc = await decide(app, rcPending.id, SUPERVISOR, 'approved', '主管批准根因', 'idem-rc-sup');
    expect(supervisorTryRc.status).toBe(403);
    const linTryRc = await decide(app, rcPending.id, LIN, 'approved', '跨厂区批准', 'idem-rc-lin');
    expect(linTryRc.status).toBe(403);

    // 质量负责人批准 → H1 confirmed → S6 actions
    const rcApproved = await decide(app, rcPending.id, LEAD, 'approved', '同意根因 H1：机制、证据链与探针结果一致。', 'idem-rc-lead');
    expect(rcApproved.status).toBe(200);
    const afterRc = rcApproved.json.data.case;
    expect(afterRc.stage).toBe('actions');
    expect(afterRc.status).toBe('active');
    expect(afterRc.paused).toBe(false);
    expect(afterRc.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('confirmed');

    // 7) 发起措施审批（actionPlan 含 quality / process / equipment；试点 V3 关闭按类别追加会签组 → 单人审批）
    const actionsRequested = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: LEAD, body: { mode: 'continue' } });
    expect(actionsRequested.status).toBe(200);
    const actPending = actionsRequested.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending');
    expect(actPending).toBeTruthy();
    expect(actPending.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(actPending.requireSeparateApprover).toBe(true);
    expect(actPending.target.type).toBe('action_plan');
    expect(actPending.target.version).toBe('v1.0');
    expect(actPending.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(actPending.target.actionIds).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
    expect(actionsRequested.json.data.case.actionPlan.actions.map((a: { category: string; owner: string }) => `${a.category}:${a.owner}`)).toEqual([
      'quality:陈思远',
      'process:工艺工程 王工',
      'equipment:设备工程 李工',
    ]);

    // 8) 单人审批：QE 不在矩阵内 403；质量负责人 1 人批准即通过（由 Harness 发起，不触发四眼自批）；重复决定 409
    const qeSignAct = await decide(app, actPending.id, QE, 'approved', 'QE 签名措施', 'idem-act-qe');
    expect(qeSignAct.status).toBe(403);
    const processSignAct = await decide(app, actPending.id, PROCESS, 'approved', '工艺工程师签名', 'idem-act-process');
    expect(processSignAct.status).toBe(403);
    const signAct = await decide(app, actPending.id, LEAD, 'approved', '质量负责人同意措施草稿。', 'idem-act-lead');
    expect(signAct.status).toBe(200);
    expect(signAct.json.data.case.stage).toBe('reporting');
    const approvedAct = signAct.json.data.approvals.find((a: { id: string }) => a.id === actPending.id);
    expect(approvedAct.status).toBe('approved');
    expect(approvedAct.signatures).toHaveLength(1);
    expect(approvedAct.signatures[0]).toMatchObject({ groupIndex: 0, userId: LEAD });
    const leadAgain = await decide(app, actPending.id, LEAD, 'approved', '重复决定', 'idem-act-lead-2');
    expect(leadAgain.status).toBe(409);
    expect(leadAgain.json.error.code).toBe('APPROVAL_ALREADY_DECIDED');
    const reportPending = signAct.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'report' && a.status === 'pending');
    expect(reportPending).toBeTruthy();
    expect(reportPending.target.type).toBe('report');
    expect(reportPending.target.version).toBe('v1.0');
    expect(reportPending.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(reportPending.requiredApproverGroups).toEqual([['quality_lead', 'customer_quality']]);
    expect(reportPending.requireSeparateApprover).toBe(true);

    // 9) 报告签核：QE 不行；质量负责人（≠ 申请人陈思远）批准 → 结案 completed
    const qeReport = await decide(app, reportPending.id, QE, 'approved', 'QE 签报告', 'idem-report-qe');
    expect(qeReport.status).toBe(403);
    const reportApproved = await decide(app, reportPending.id, LEAD, 'approved', '8D D1–D4 证据链完整，同意结案。', 'idem-report-lead');
    expect(reportApproved.status).toBe(200);
    expect(reportApproved.json.data.case.status).toBe('completed');
    expect(reportApproved.json.data.case.stage).toBe('reporting');

    // 10) 核心投影校验：真实 Trace 完整且可恢复；审批记录与 run_completed 存在
    const projection = await service.harness.getCase(caseId);
    expect(projection.status).toBe('completed');
    expect(projection.scope.confirmed).toBe(true);
    expect(projection.hypotheses.H1?.status).toBe('confirmed');
    expect(projection.reportVersion).toBe('v1.0');
    expect(projection.reportCitationCheck).toBe('passed');
    expect(projection.reportHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.values(projection.approvals).every((a) => a.status === 'approved')).toBe(true);

    const exported = await call(app, 'GET', `/api/quality/trace/export?caseId=${caseId}`, { user: LEAD });
    expect(exported.status).toBe(200);
    const types = exported.json.data.map((e: { type: string }) => e.type);
    expect(types).toContain('approval_decided');
    expect(types).toContain('report_drafted');
    expect(types).toContain('run_completed');
    expect(types).toContain('tool_requested');
    expect(types).toContain('tool_result');
    // 单人审批：单组通过直接写 approval_decided，无中间 approval_signed
    const signedEvents = exported.json.data.filter((e: { type: string }) => e.type === 'approval_signed');
    expect(signedEvents).toHaveLength(0);
    // 哈希链字段存在（导出保留 contentHash / prevHash）
    const last = exported.json.data.at(-1);
    expect(last.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(last.prevHash).toMatch(/^[a-f0-9]{64}$/);

    // 结案后所有命令都是 409
    const lateNote = await call(app, 'POST', `/api/quality/cases/${caseId}/notes`, { user: QE, body: { text: '结案后补充' } });
    expect(lateNote.status).toBe(409);
    expect(lateNote.json.error.code).toBe('GATE_BLOCKED');
  });

  it('0312 根因审批：质量负责人批准后 H1 confirmed 并进入 S6；actions 可继续发起（单人审批）', async () => {
    const { app } = await setup();
    const approved = await decide(app, 'APR-0312-RC-01', LEAD, 'approved', '同意根因 H1：压装行程偏差导致压缩量不足。', 'idem-0312-rc');
    expect(approved.status).toBe(200);
    const view = approved.json.data.case;
    expect(view.stage).toBe('actions');
    expect(view.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('confirmed');
    expect(view.scope.confirmed).toBe(true);

    const requested = await call(app, 'POST', '/api/quality/cases/QE-2025-0312/runs', { user: LEAD, body: { mode: 'continue' } });
    expect(requested.status).toBe(200);
    const pending = requested.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending');
    expect(pending.requiredApproverGroups).toEqual([['quality_lead']]);
  });

  it('未定位路径：炉温复测落入灰区（241.0°C）→ 根因裁定批准后案件 unlocated，不进入 S6', async () => {
    const { app } = await setup();
    const caseId = 'QE-2025-0318';
    expect((await decide(app, 'APR-0318-SCP-01', QE, 'approved', '同意范围', 'u-scope')).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-spi/execute`, { user: QE })).status).toBe(200);
    const grey = await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, { user: QE, body: { stepId: 'ns-oven', value: 241.0 } });
    expect(grey.status).toBe(201);
    const h1 = grey.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1');
    expect(h1.status).toBe('inconclusive');
    expect(h1.note).toContain('灰区');
    expect(h1.missingEvidence.some((m: string) => m.includes('重复测量'))).toBe(true);

    const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-history/execute`, { user: QE });
    expect(history.status).toBe(200);
    const pending = history.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending');
    expect(pending.title).toBe('裁定根因候选（证据不足）');
    expect(pending.target.hypothesisId).toBe('H1');

    const decided = await decide(app, pending.id, LEAD, 'approved', '证据不足，同意标记未定位，不强行给出根因。', 'u-grey-rc');
    expect(decided.status).toBe(200);
    expect(decided.json.data.case.status).toBe('unlocated');
    expect(decided.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1').status).not.toBe('confirmed');
    expect(decided.json.data.case.stage).toBe('root_cause_review');
    const actionsTry = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: LEAD, body: { mode: 'continue' } });
    expect(actionsTry.status).toBe(409);
  });
});

describe('P0-8 API：重提新审批单、超时 fail-closed、只读历史案件', () => {
  it('退回后重提：创建新审批单并设置 resubmits，旧单保留 returned；新单可由质量主管批准', async () => {
    const { app, clock } = await setup();
    const returned = await decide(app, 'APR-0318-SCP-01', QE, 'returned', '请补充排除 SMT-01 线的依据。', 'idem-return');
    expect(returned.status).toBe(200);
    expect(returned.json.data.case.status).toBe('waiting_human');
    expect(returned.json.data.case.stage).toBe('scope');
    const oldApproval = returned.json.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01');
    expect(oldApproval.status).toBe('returned');
    expect(oldApproval.comment).toBe('请补充排除 SMT-01 线的依据。');

    // 1 分钟后重提 -> 新单（新审批 ID + resubmits 指向旧单，TTL 按新 requestedAt 计算）
    clock.advanceSeconds(60);

    // 重提旧单 -> 新单
    const resubmitted = await call(app, 'POST', '/api/quality/approvals/APR-0318-SCP-01/resubmit', { user: QE });
    expect(resubmitted.status).toBe(200);
    const all = resubmitted.json.data.approvals;
    const fresh = all.find((a: { status: string }) => a.status === 'pending');
    expect(fresh).toBeTruthy();
    expect(fresh.id).not.toBe('APR-0318-SCP-01');
    expect(fresh.resubmits).toBe('APR-0318-SCP-01');
    expect(fresh.resubmitted).toBeUndefined();
    expect(all.find((a: { id: string }) => a.id === 'APR-0318-SCP-01').status).toBe('returned');
    expect(Date.parse(fresh.requestedAt)).toBeGreaterThan(Date.parse(oldApproval.requestedAt));
    expect(fresh.requestedAt).toBe('2026-12-22T03:01:00.000Z');
    expect(fresh.expiresAt).toBe('2026-12-22T06:01:00.000Z'); // 11:01 + 2 业务小时（跳过午休）= 14:01
    expect(fresh.calendarId).toBe('CN-SUZHOU-PILOT-8H');

    // 新单 pending 时再次重提 → 409（同一时刻只能有一张 pending）
    const again = await call(app, 'POST', '/api/quality/approvals/APR-0318-SCP-01/resubmit', { user: QE });
    expect(again.status).toBe(409);

    // 质量主管批准新单（新单与旧单相互独立）
    const approved = await decide(app, fresh.id, SUPERVISOR, 'approved', '补充依据充分，同意范围。', 'idem-approve-new');
    expect(approved.status).toBe(200);
    expect(approved.json.data.case.stage).toBe('hypothesis_generation');
    expect(approved.json.data.case.scope.confirmed).toBe(true);
    expect(approved.json.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01').status).toBe('returned');
    expect(approved.json.data.approvals.find((a: { id: string }) => a.id === fresh.id).status).toBe('approved');
  });

  it('审批超时 fail-closed：过期决定返回 409 APPROVAL_EXPIRED 并写入 expired；可重提新单（TTL 按新时间计算）', async () => {
    const { app, clock } = await setup();
    // 2026-12-22 14:00:01 Asia/Shanghai（审批已于 14:00 过期）
    clock.advance((3 * 3600 + 1) * 1000);

    const late = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '超时后补批', 'idem-late');
    expect(late.status).toBe(409);
    expect(late.json.error.code).toBe('APPROVAL_EXPIRED');

    const boot = (await call(app, 'GET', '/api/quality/bootstrap', { user: QE })).json.data;
    const expiredApproval = boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01');
    expect(expiredApproval.status).toBe('expired');
    expect(expiredApproval.comment).toContain('超时');
    expect(boot.data.cases['QE-2025-0318'].status).toBe('waiting_human');
    expect(boot.data.cases['QE-2025-0318'].scope.confirmed).toBe(false);

    // 重提（可用）→ 新单从 14:00:01 起算 2 业务小时 = 16:00:01（08:00:01Z）
    const resubmitted = await call(app, 'POST', '/api/quality/approvals/APR-0318-SCP-01/resubmit', { user: QE });
    expect(resubmitted.status).toBe(200);
    const fresh = resubmitted.json.data.approvals.find((a: { status: string }) => a.status === 'pending');
    expect(fresh.resubmits).toBe('APR-0318-SCP-01');
    expect(fresh.requestedAt).toBe('2026-12-22T06:00:01.000Z');
    expect(fresh.expiresAt).toBe('2026-12-22T08:00:01.000Z');

    // expire-due 幂等：没有新的过期单时不产生事件
    const sweep = await call(app, 'POST', '/api/quality/expire-due', { user: QE });
    expect(sweep.status).toBe(200);
    expect(sweep.json.data.expired).toEqual([]);
  });

  it('静态历史案件只读；新建案件写入真实 Harness，校验数据范围与 Idempotency-Key', async () => {
    const { app } = await setup();
    const closeStatic = await call(app, 'POST', '/api/quality/cases/QE-2025-0305/close', { user: QE, body: {} });
    expect(closeStatic.status).toBe(409);
    expect(closeStatic.json.error.code).toBe('CASE_READ_ONLY');

    const decisionStatic = await call(app, 'POST', '/api/quality/approvals/APR-0305-01/decision', {
      user: LEAD,
      headers: { 'Idempotency-Key': 'static-1' },
      body: { decision: 'approved', comment: '重复批准历史审批' },
    });
    expect(decisionStatic.status).toBe(409);
    expect(decisionStatic.json.error.code).toBe('CASE_READ_ONLY');

    const noKey = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      body: { title: 'SMT 新异常', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' },
    });
    expect(noKey.status).toBe(400);

    const createBody = { title: 'SMT 新异常：阻容立碑', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' };
    const outOfScope = await call(app, 'POST', '/api/quality/cases', {
      user: LIN,
      headers: { 'Idempotency-Key': 'create-oos' },
      body: createBody,
    });
    expect(outOfScope.status).toBe(403);

    const created = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'create-1' },
      body: createBody,
    });
    expect(created.status).toBe(201);
    expect(created.json.data.caseId).toBe('QE-2025-0319');
    expect(created.json.data.case.stage).toBe('intake');
    expect(created.json.data.case.status).toBe('active');
    expect(created.json.data.case.owner).toBe('陈思远');
    expect(created.json.data.case.paused).toBe(false);

    const replay = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'create-1' },
      body: createBody,
    });
    expect(replay.status).toBe(201);
    expect(replay.json).toEqual(created.json);
    const conflictBody = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'create-1' },
      body: { ...createBody, title: '不同标题' },
    });
    expect(conflictBody.status).toBe(409);
    expect(conflictBody.json.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const boot = (await call(app, 'GET', '/api/quality/bootstrap', { user: LEAD })).json.data;
    expect(boot.data.caseOrder).toHaveLength(25);
    expect(boot.data.caseOrder[0]).toBe('QE-2025-0319');
    expect(boot.managedCaseIds).toContain('QE-2025-0319');
    expect(boot.data.cases['QE-2025-0319'].title).toBe('SMT 新异常：阻容立碑');
    // 新建案件属于陈思远数据范围：QE 视角也能看到（共 2 件：0319 + 0318）
    const qeBoot = (await call(app, 'GET', '/api/quality/bootstrap', { user: QE })).json.data;
    expect(qeBoot.data.caseOrder).toEqual(['QE-2025-0319', 'QE-2025-0318']);
    expect(qeBoot.data.cases['QE-2025-0319'].title).toBe('SMT 新异常：阻容立碑');
    const detail = await call(app, 'GET', '/api/quality/cases/QE-2025-0319', { user: QE });
    expect(detail.status).toBe(200);
    expect(detail.json.data.managed).toBe(true);
    expect(detail.json.data.trace.map((e: { type: string }) => e.type).slice(0, 3)).toEqual([
      'case_created',
      'context_assembled',
      'run_started',
    ]);
    // 新建案件在 S0 没有可“继续”的动作
    const continueAtIntake = await call(app, 'POST', '/api/quality/cases/QE-2025-0319/runs', { user: QE, body: { mode: 'continue' } });
    expect(continueAtIntake.status).toBe(409);
  });

  it('人工补充信息 / 新增假设 / 暂停恢复 / 关闭案件都经 Harness 写入 Trace 并通过 SSE 可回放', async () => {
    const { app, service } = await setup();
    const caseId = 'QE-2025-0318';

    const note = await call(app, 'POST', `/api/quality/cases/${caseId}/notes`, { user: QE, body: { text: '夜班交接提到 11/14 凌晨换过锡膏。' } });
    expect(note.status).toBe(200);
    expect(note.json.data.case.timeline.some((t: { kind: string; title: string }) => t.kind === 'human' && t.title.includes('换过锡膏'))).toBe(true);

    // 待审批期间新增假设允许（非写工具），但阶段不变
    const hyp = await call(app, 'POST', `/api/quality/cases/${caseId}/hypotheses`, {
      user: QE,
      body: { category: 'change', statement: '11/14 夜班更换锡膏品牌导致活性波动', missingEvidence: ['换线记录'], probeDescription: '核对换线记录', humanRequired: true },
    });
    expect(hyp.status).toBe(201);
    expect(hyp.json.data.hypothesisId).toBe('H6');
    expect(hyp.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H6').status).toBe('open');

    // 待审批时不能恢复运行（409），但可以额外手动暂停之外的状态由核心裁决
    const resume = await call(app, 'POST', `/api/quality/cases/${caseId}/resume`, { user: QE });
    expect(resume.status).toBe(409);
    expect(resume.json.error.code).toBe('GATE_BLOCKED');

    // SSE：从 afterSeq=0 订阅应重放 0318 的真实 Trace 事件（含刚写入的人工补充与假设）
    const sse = await app.request(`/api/quality/cases/${caseId}/events?afterSeq=0`, {
      headers: { 'x-demo-user': QE },
    });
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !(buffer.includes('human_note_added') && buffer.includes('hypothesis_created'))) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 500)),
      ]);
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      if (chunk.done && !chunk.value) break;
    }
    await reader.cancel();
    expect(buffer).toContain('event: hello');
    expect(buffer).toContain('human_note_added');
    expect(buffer).toContain('hypothesis_created');

    // 关闭案件：pending 审批自动失效（expired），案件 cancelled；之后审批决定被拒绝
    const closed = await call(app, 'POST', `/api/quality/cases/${caseId}/close`, { user: QE, body: { reason: '重复案件，关闭' } });
    expect(closed.status).toBe(200);
    expect(closed.json.data.case.status).toBe('cancelled');
    const approvals = closed.json.data.approvals;
    expect(approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01').status).toBe('expired');
    const afterClose = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '关闭后批准', 'idem-after-close');
    expect(afterClose.status).toBe(409);
    const trace = await service.trace.readCase(caseId);
    expect(trace.some((e) => e.type === 'case_closed')).toBe(true);
    expect(trace.filter((e) => e.type === 'approval_decided' && (e.payload as { decision?: string })?.decision === 'expired')).toHaveLength(1);
  });
});

describe('P0-8 API：持久化与重启恢复（SQLite 投影 + JSONL Trace + 持久化幂等键）', () => {
  it('重启后从 JSONL Trace 校验哈希链并恢复投影；Idempotency-Key 在同一 SQLite 上跨重启重放', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-p08-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'qualisleuth.sqlite');
    const tracePath = join(dir, 'trace.jsonl');
    const clock = new MutableClock(T0);

    const first = await QualityWorkflowService.create({ dbPath, tracePath, now: clock.now });
    const app1 = createApp(first);
    const approved = await decide(app1, 'APR-0318-SCP-01', QE, 'approved', '重启前批准范围。', 'idem-restart');
    expect(approved.status).toBe(200);
    const seqBefore = await first.trace.getLastSeq();

    // 模拟进程重启：同一 db / trace 文件重新构造服务
    const second = await QualityWorkflowService.create({ dbPath, tracePath, now: clock.now });
    const app2 = createApp(second);
    expect(await second.trace.getLastSeq()).toBe(seqBefore);
    const boot = (await call(app2, 'GET', '/api/quality/bootstrap', { user: QE })).json.data;
    expect(boot.data.cases['QE-2025-0318'].stage).toBe('hypothesis_generation');
    expect(boot.data.cases['QE-2025-0318'].scope.confirmed).toBe(true);
    expect(boot.data.approvals.find((a: { id: string }) => a.id === 'APR-0318-SCP-01').status).toBe('approved');

    // 相同 Idempotency-Key + 相同请求体 → 返回持久化响应，不重复写 Trace
    const replay = await decide(app2, 'APR-0318-SCP-01', QE, 'approved', '重启前批准范围。', 'idem-restart');
    expect(replay.status).toBe(200);
    expect(await second.trace.getLastSeq()).toBe(seqBefore);
    const conflictRes = await decide(app2, 'APR-0318-SCP-01', QE, 'returned', '不同请求体', 'idem-restart');
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.json.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // 重启后继续推进流程（写事件并持久化）
    const started = await call(app2, 'POST', '/api/quality/cases/QE-2025-0318/runs', { user: QE, body: { mode: 'continue' } });
    expect(started.status).toBe(200);
    expect(started.json.data.case.stage).toBe('hypothesis_testing');
    expect(await second.trace.getLastSeq()).toBeGreaterThan(seqBefore);
    first.db.close();
    second.db.close();
  });
});

/** 把 0318 从 S2 一路推进到 S7 报告待签核（用于报告导出的端到端用例）。 */
async function runMainToReportPending(app: Hono) {
  const caseId = 'QE-2025-0318';
  expect((await decide(app, 'APR-0318-SCP-01', QE, 'approved', '同意范围', 'flow-scope')).status).toBe(200);
  expect((await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: QE, body: { mode: 'continue' } })).status).toBe(200);
  expect((await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-spi/execute`, { user: QE })).status).toBe(200);
  expect(
    (await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, { user: QE, body: { stepId: 'ns-oven', value: 237.6 } })).status,
  ).toBe(201);
  const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-history/execute`, { user: QE });
  expect(history.status).toBe(200);
  const rcPending = history.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending');
  expect((await decide(app, rcPending.id, LEAD, 'approved', '同意根因', 'flow-rc')).status).toBe(200);
  const actionsReq = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: LEAD, body: { mode: 'continue' } });
  expect(actionsReq.status).toBe(200);
  const actPending = actionsReq.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending');
  const done = await decide(app, actPending.id, LEAD, 'approved', '同意措施（单人审批）', 'flow-act-lead');
  expect(done.status).toBe(200);
  const reportPending = done.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'report' && a.status === 'pending');
  return { caseId, reportPending, approvals: done.json.data.approvals };
}

describe('P0-8 后续：新建案件 S0→S2 生命周期与范围草稿编辑', () => {
  it('新建案件依次推进 S0→S1→S2，编辑结构化范围草稿、提交范围审批并由 QE 同人批准进入 S3', async () => {
    const { app } = await setup();
    const created = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'newcase-flow' },
      body: { title: 'SMT 新异常：阻容立碑', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' },
    });
    expect(created.status).toBe(201);
    const caseId = created.json.data.caseId as string;
    expect(caseId).toBe('QE-2025-0319');

    // 跳级 / 非法目标被拒绝
    const skip = await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: { to: 'scope' } });
    expect(skip.status).toBe(400);
    expect(skip.json.error.code).toBe('VALIDATION_FAILED');

    // S0 → S1
    const toS1 = await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} });
    expect(toS1.status).toBe(200);
    expect(toS1.json.data.case.stage).toBe('fact_finding');

    // S1 阶段仍不支持「继续调查」（无探针 / 审批动作）与范围审批
    const submitEarly = await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: QE });
    expect(submitEarly.status).toBe(409);

    // S1 → S2
    const toS2 = await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: { to: 'scope' } });
    expect(toS2.status).toBe(200);
    expect(toS2.json.data.case.stage).toBe('scope');
    expect(toS2.json.data.case.scope.confirmed).toBe(false);

    // S2 再推进被拒绝（范围确认只能经审批）
    const again = await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} });
    expect(again.status).toBe(409);

    const validScope = {
      factories: ['苏州二厂'],
      lines: ['SMT 03 线'],
      products: ['ECU-A21'],
      equipmentIds: ['RF-03', 'SPI-03'],
      lotIds: ['LOT-251201-A', 'LOT-251201-B'],
      timeWindow: { from: '2025-11-14T00:00:00.000+08:00', to: '2025-11-17T23:59:59.000+08:00', timezone: 'Asia/Shanghai' },
      batches: 2,
      units: 300,
      customerRisk: 'unknown',
      confirmed: false,
      exclusions: ['SMT-01 线'],
      summary: '纳入 SMT-03 线 11/14–11/17 共 2 个批次、300 片；排除 SMT-01 线。',
    };

    // 草稿校验：batches 必须等于 lotIds.length；不得直接 confirmed=true；超出账号数据范围 403
    const mismatch = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, {
      user: QE,
      body: { ...validScope, batches: 3 },
    });
    expect(mismatch.status).toBe(400);
    const confirmByDraft = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, {
      user: QE,
      body: { ...validScope, confirmed: true },
    });
    expect(confirmByDraft.status).toBe(400);
    const outOfScope = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, {
      user: LIN,
      body: validScope,
    });
    expect(outOfScope.status).toBe(403);

    // 合法草稿保存（经 Harness.updateScope → scope_updated 写入 Trace）
    const saved = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: QE, body: validScope });
    expect(saved.status).toBe(200);
    const savedCase = saved.json.data.case;
    expect(savedCase.scope.batches).toBe(2);
    expect(savedCase.scope.units).toBe(300);
    expect(savedCase.scope.productBatch).toContain('ECU-A21');
    expect(savedCase.scope.exclusions).toBe('SMT-01 线');
    expect(savedCase.scope.structured.lotIds).toEqual(['LOT-251201-A', 'LOT-251201-B']);
    expect(savedCase.scope.structured.timeWindow.from).toBe('2025-11-14T00:00:00.000+08:00');
    const trace = await call(app, 'GET', `/api/quality/cases/${caseId}/trace`, { user: QE });
    expect(trace.json.data.some((e: { type: string }) => e.type === 'scope_updated')).toBe(true);

    // 提交范围审批 → 绑定草稿哈希；待审批期间草稿不可修改
    const submitted = await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: QE });
    expect(submitted.status).toBe(201);
    const pending = submitted.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'scope' && a.status === 'pending');
    expect(pending).toBeTruthy();
    expect(pending.target.type).toBe('scope');
    expect(pending.target.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(pending.requiredApproverGroups).toEqual([['qe', 'quality_supervisor']]);
    expect(pending.requireSeparateApprover).toBe(false);
    expect(pending.calendarId).toBe('CN-SUZHOU-PILOT-8H');
    const locked = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: QE, body: validScope });
    expect(locked.status).toBe(409);
    expect(locked.json.error.code).toBe('GATE_BLOCKED');

    // 批准 → scope.confirmed=true，进入 S3；Agent 自动生成初始 6M1E 假设（H1–H5，均为待验证、无预设根因），确认后草稿不可再改
    const approved = await decide(app, pending.id, QE, 'approved', '范围核对无误，同意按 2 个批次调查。', 'newcase-scope-approve');
    expect(approved.status).toBe(200);
    expect(approved.json.data.case.stage).toBe('hypothesis_generation');
    expect(approved.json.data.case.scope.confirmed).toBe(true);
    const autoHypotheses = approved.json.data.case.hypotheses as Array<{
      id: string;
      category: string;
      status: string;
      supportingEvidenceIds: string[];
      verificationProbe?: { status?: string };
    }>;
    expect(autoHypotheses.map((h) => h.id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
    expect(autoHypotheses.every((h) => h.status === 'open')).toBe(true);
    expect(autoHypotheses.every((h) => h.supportingEvidenceIds.length === 0)).toBe(true);
    expect(autoHypotheses[0]).toMatchObject({ category: 'machine', verificationProbe: { status: 'planned' } });
    expect(autoHypotheses.map((h) => h.category)).toEqual(['machine', 'material', 'method', 'measurement', 'environment']);
    const lockedConfirmed = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: QE, body: validScope });
    expect(lockedConfirmed.status).toBe(409);

    // S3 → S4：自动假设已可验证；人工追加假设仍受支持（编号续为 H6）
    const hyp = await call(app, 'POST', `/api/quality/cases/${caseId}/hypotheses`, {
      user: QE,
      body: { category: 'machine', statement: '印刷机刮刀压力不足导致锡量不均与立碑', missingEvidence: ['刮刀压力点检记录'] },
    });
    expect(hyp.status).toBe(201);
    expect(hyp.json.data.hypothesisId).toBe('H6');
    const testing = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: QE, body: { mode: 'continue' } });
    expect(testing.status).toBe(200);
    expect(testing.json.data.case.stage).toBe('hypothesis_testing');

    // S4 不再允许 advance / 重复提交范围审批
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} })).status).toBe(409);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: QE })).status).toBe(409);
  });

  it('新建案件通用探针模板：S3 自动生成 6M1E 假设 → S4 生成 3 项模板探针，完成探针 → S5 根因四眼 → S6 单人审批 → S7 报告签核结案', async () => {
    const { app } = await setup();
    const created = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'newcase-full' },
      body: { title: 'SMT 新异常：阻容立碑', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' },
    });
    expect(created.status).toBe(201);
    const caseId = created.json.data.caseId as string;
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} })).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} })).status).toBe(200);

    const scope = {
      factories: ['苏州二厂'],
      lines: ['SMT 03 线'],
      products: ['ECU-A21'],
      equipmentIds: ['RF-03', 'SPI-03'],
      lotIds: ['LOT-251201-A', 'LOT-251201-B'],
      timeWindow: { from: '2025-11-14T00:00:00.000+08:00', to: '2025-11-17T23:59:59.000+08:00', timezone: 'Asia/Shanghai' },
      batches: 2,
      units: 300,
      customerRisk: 'unknown',
      confirmed: false,
      exclusions: ['SMT-01 线'],
      summary: '纳入 SMT-03 线 11/14–11/17 共 2 个批次、300 片；排除 SMT-01 线。',
    };
    expect((await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: QE, body: scope })).status).toBe(200);
    const submitted = await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: QE });
    const scopePending = submitted.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'scope' && a.status === 'pending');
    expect((await decide(app, scopePending.id, QE, 'approved', '同意范围', 'newcase-full-scope')).status).toBe(200);
    const hyp = await call(app, 'POST', `/api/quality/cases/${caseId}/hypotheses`, {
      user: QE,
      body: { category: 'machine', statement: '印刷机刮刀压力不足导致锡量不均与立碑', missingEvidence: ['刮刀压力点检记录'] },
    });
    expect(hyp.status).toBe(201);

    const started = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: QE, body: { mode: 'continue' } });
    expect(started.status).toBe(200);
    const steps = started.json.data.case.nextSteps as Array<{
      id: string;
      probeContext?: Record<string, unknown>;
      hypothesisId?: string;
    }>;
    expect(steps.map((step) => step.id)).toEqual(['ns-def-spi', 'ns-def-oven', 'ns-def-history']);
    expect(steps[0]?.hypothesisId).toBeUndefined();
    expect(steps[1]).toMatchObject({
      hypothesisId: 'H1',
      probeContext: { oven: 'RF-03', zone: 5, recipe: 'SAC305-DEMO', targetHypothesisId: 'H1' },
    });

    // SPI 过程证据：不直接归属单一假设（H1 保持 open）
    const spi = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-spi/execute`, { user: QE });
    expect(spi.status).toBe(200);
    expect(spi.json.data.case.nextSteps.find((s: { id: string }) => s.id === 'ns-def-spi').status).toBe('done');
    expect(spi.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('open');
    const spiDone = spi.json.data.case.evidence.find((e: { kind: string; provenance: { sourceId: string } }) => e.kind === 'inspection' && e.provenance.sourceId.includes('spi'));
    expect(spiDone).toBeTruthy();
    expect(spiDone.claim).toContain('Cpk 1.42');

    // 炉温复测 237.6°C：按策略规则支持 H1
    const oven = await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, {
      user: QE,
      body: { stepId: 'ns-def-oven', value: 237.6 },
    });
    expect(oven.status).toBe(201);
    expect(oven.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H1').status).toBe('supported');

    // 相似案例完成全部探针 → S5 + 自动创建根因审批
    const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-history/execute`, { user: QE });
    expect(history.status).toBe(200);
    expect(history.json.data.case.stage).toBe('root_cause_review');
    const rcPending = history.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending');
    expect(rcPending).toBeTruthy();
    expect(rcPending.title).toBe('确认候选根因 H1');
    expect(rcPending.requiredApproverGroups).toEqual([['quality_lead']]);

    expect((await decide(app, rcPending.id, LEAD, 'approved', '同意根因 H1，机制与证据链一致。', 'newcase-full-rc')).status).toBe(200);
    const actionsReq = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: LEAD, body: { mode: 'continue' } });
    expect(actionsReq.status).toBe(200);
    const actPending = actionsReq.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending');
    expect(actPending.requiredApproverGroups).toEqual([['quality_lead']]);
    expect(actPending.evidenceIds.length).toBeGreaterThan(0);
    const doneAct = await decide(app, actPending.id, LEAD, 'approved', '同意措施', 'newcase-full-act1');
    expect(doneAct.status).toBe(200);
    expect(doneAct.json.data.case.stage).toBe('reporting');
    const reportPending = doneAct.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'report' && a.status === 'pending');
    const completed = await decide(app, reportPending.id, LEAD, 'approved', '报告签核同意结案。', 'newcase-full-report');
    expect(completed.status).toBe(200);
    expect(completed.json.data.case.status).toBe('completed');

    // 新案件报告同样落版本并可导出
    const md = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=md`, {
      headers: { 'x-demo-user': QE },
    });
    expect(md.status).toBe(200);
    expect(await md.text()).toContain(`# 8D D1–D4 报告（${caseId} · v1.0）`);
  });
});

describe('P0-8 后续：报告版本持久化与导出（草稿水印 / 已签核）', () => {
  it('草稿待签核导出带水印；报告签核后版本转 signed 且导出无水印；只读历史案件无报告版本', async () => {
    const { app } = await setup();
    const { caseId, reportPending } = await runMainToReportPending(app);
    expect(reportPending).toBeTruthy();

    const view = await call(app, 'GET', `/api/quality/cases/${caseId}/report`, { user: QE });
    expect(view.status).toBe(200);
    expect(view.json.data.version).toBe('v1.0');
    expect(view.json.data.status).toBe('pending_signoff');
    expect(view.json.data.content).toContain('8D D1–D4 草稿');
    expect(view.json.data.content).toContain('D4 根因：H1');
    expect(view.json.data.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(view.json.data.versions).toHaveLength(1);
    expect(view.json.data.versions[0]).toMatchObject({ version: 'v1.0', status: 'pending_signoff', signedAt: null });

    // 草稿 Markdown：含水印与元信息
    const md = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=md`, {
      headers: { 'x-demo-user': QE },
    });
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(md.headers.get('x-report-watermark')).toBe('draft');
    const mdText = await md.text();
    expect(mdText).toContain('# 8D D1–D4 报告（QE-2025-0318 · v1.0）');
    expect(mdText).toContain('草稿（待签核）');
    expect(mdText).toContain('⚠️ 草稿 · 未签核');
    expect(mdText).toContain('D4 根因：H1');

    // 草稿 HTML：含草稿横幅与转义后的正文
    const html = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=html`, {
      headers: { 'x-demo-user': QE },
    });
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.headers.get('x-report-watermark')).toBe('draft');
    const htmlText = await html.text();
    expect(htmlText).toContain('banner draft');
    expect(htmlText).toContain('草稿 · 未签核');
    expect(htmlText).toContain('D4 根因：H1');

    // 草稿 JSON
    const jsonRes = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=json`, {
      headers: { 'x-demo-user': QE },
    });
    const jsonBody = JSON.parse(await jsonRes.text()) as { status: string; watermarked: boolean; content: string };
    expect(jsonBody.status).toBe('pending_signoff');
    expect(jsonBody.watermarked).toBe(true);
    expect(jsonBody.content).toContain('D4 根因：H1');

    // 不存在的版本 / 静态历史案件（苏州二厂 组装 03 线 制动踏板传感器，顾明远 allowAll 可见）→ 404
    const missing = await app.request(`/api/quality/cases/${caseId}/reports/v9.9/export?format=md`, {
      headers: { 'x-demo-user': LEAD },
    });
    expect(missing.status).toBe(404);
    const staticView = await call(app, 'GET', '/api/quality/cases/QE-2025-0305/report', { user: LEAD });
    expect(staticView.status).toBe(200);
    expect(staticView.json.data.versions).toEqual([]);
    expect(staticView.json.data.content).toBeNull();
    // 陈思远数据范围外：403（读路径过滤）
    const staticForbidden = await call(app, 'GET', '/api/quality/cases/QE-2025-0305/report', { user: QE });
    expect(staticForbidden.status).toBe(403);
    const staticExport = await app.request('/api/quality/cases/QE-2025-0305/reports/v1.0/export?format=md', {
      headers: { 'x-demo-user': LEAD },
    });
    expect(staticExport.status).toBe(404);

    // 报告签核 → 已签核版本
    const signed = await decide(app, reportPending.id, LEAD, 'approved', '8D D1–D4 证据链完整，同意结案。', 'report-export-sign');
    expect(signed.status).toBe(200);
    expect(signed.json.data.case.status).toBe('completed');
    const viewSigned = await call(app, 'GET', `/api/quality/cases/${caseId}/report`, { user: LEAD });
    expect(viewSigned.json.data.status).toBe('signed');
    expect(viewSigned.json.data.versions[0].status).toBe('signed');
    expect(viewSigned.json.data.versions[0].signedAt).toBeTruthy();
    expect(viewSigned.json.data.versions[0].signedApprovalId).toBe(reportPending.id);

    const signedMd = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=md`, {
      headers: { 'x-demo-user': LEAD },
    });
    expect(signedMd.headers.get('x-report-watermark')).toBe('none');
    const signedMdText = await signedMd.text();
    expect(signedMdText).toContain('状态：已签核');
    expect(signedMdText).not.toContain('草稿 · 未签核');
    const signedHtml = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=html`, {
      headers: { 'x-demo-user': LEAD },
    });
    const signedHtmlText = await signedHtml.text();
    expect(signedHtmlText).toContain('banner signed');
    expect(signedHtmlText).toContain('已签核版本 · 可对外发布归档');
  });
});

describe('自动推进到下一人工门禁（POST /cases/:id/advance-to-gate）', () => {
  it('0318 从 S2 待审批出发：待审批不推进；批准后一次调用自动进入 S4 并执行 SPI 直至炉温录入门禁；录入后自动完成相似案例并停在根因审批；批准后自动生成措施审批；报告签核后 completed', async () => {
    const { app, service } = await setup();
    const caseId = 'QE-2025-0318';
    const auto = (user: string, body: Record<string, unknown> = {}) =>
      call(app, 'POST', `/api/quality/cases/${caseId}/advance-to-gate`, { user, body });

    // S2 范围审批 pending：不执行任何动作
    const seqBefore = await service.trace.getLastSeq();
    const blocked = await auto(QE);
    expect(blocked.status).toBe(200);
    expect(blocked.json.data).toMatchObject({ performed: [], stopReason: 'pending_approval', pendingFieldStep: null });
    expect(blocked.json.data.message).toContain('审批调查范围');
    expect(blocked.json.data.case.stage).toBe('scope');
    expect(await service.trace.getLastSeq()).toBe(seqBefore);

    expect((await decide(app, 'APR-0318-SCP-01', QE, 'approved', '同意范围（自动推进验收）。', 'auto-scope')).status).toBe(200);

    // S3 → S4 → 自动执行 ns-spi → 停在炉温复测（field）
    const toField = await auto(QE);
    expect(toField.status).toBe(200);
    expect(toField.json.data.stopReason).toBe('field_input');
    expect(toField.json.data.pendingFieldStep).toMatchObject({ id: 'ns-oven', mode: 'field', status: 'ready' });
    expect(toField.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['start_testing', 'probe']);
    expect(toField.json.data.performed[1]).toMatchObject({ type: 'probe', stepId: 'ns-spi' });
    expect(toField.json.data.case.stage).toBe('hypothesis_testing');
    expect(toField.json.data.case.hypotheses.find((h: { id: string }) => h.id === 'H3').status).toBe('refuted');
    expect(toField.json.data.case.nextSteps.find((s: { id: string }) => s.id === 'ns-spi').status).toBe('done');
    expect(toField.json.data.case.nextSteps.find((s: { id: string }) => s.id === 'ns-oven').status).toBe('ready');
    expect(toField.json.data.case.evidence.some((e: { id: string }) => e.id === 'EV-023')).toBe(true);

    // 现场录入 237.6°C 后再次自动推进：执行 ns-history → S5 根因审批 pending
    const measurement = await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, {
      user: QE,
      body: { stepId: 'ns-oven', value: 237.6 },
    });
    expect(measurement.status).toBe(201);
    const toRootCause = await auto(QE);
    expect(toRootCause.status).toBe(200);
    expect(toRootCause.json.data.stopReason).toBe('pending_approval');
    expect(toRootCause.json.data.performed).toHaveLength(1);
    expect(toRootCause.json.data.performed[0]).toMatchObject({ type: 'probe', stepId: 'ns-history' });
    expect(toRootCause.json.data.message).toContain('确认候选根因 H1');
    expect(toRootCause.json.data.case.stage).toBe('root_cause_review');
    const rcPending = toRootCause.json.data.approvals.find(
      (a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending',
    );
    expect(rcPending).toBeTruthy();

    // 顾明远批准根因 → S6；一次自动推进只生成措施审批并停下（会签待人工）
    expect((await decide(app, rcPending.id, LEAD, 'approved', '同意根因 H1（自动推进）。', 'auto-rc')).status).toBe(200);
    const toActions = await auto(LEAD);
    expect(toActions.status).toBe(200);
    expect(toActions.json.data.stopReason).toBe('pending_approval');
    expect(toActions.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['request_actions']);
    expect(toActions.json.data.case.stage).toBe('actions');
    const actPending = toActions.json.data.approvals.find(
      (a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending',
    );
    expect(actPending.id).toBe('APR-0318-ACT-01');

    // 质量负责人一人批准措施审批 → S7 + 报告草稿 + report 待签核；自动推进在报告门禁停下；签核后 completed，再调用为空操作
    const signed = await decide(app, actPending.id, LEAD, 'approved', '措施同意（单人审批）', 'auto-act-lead');
    expect(signed.status).toBe(200);
    expect(signed.json.data.case.stage).toBe('reporting');
    const reportPending = signed.json.data.approvals.find(
      (a: { kind: string; status: string }) => a.kind === 'report' && a.status === 'pending',
    );
    expect(reportPending).toBeTruthy();
    const atReport = await auto(QE);
    expect(atReport.json.data).toMatchObject({ performed: [], stopReason: 'pending_approval' });
    expect(atReport.json.data.case.stage).toBe('reporting');
    expect((await decide(app, reportPending.id, LEAD, 'approved', '同意结案（自动推进）。', 'auto-report')).status).toBe(200);
    const afterDone = await auto(QE);
    expect(afterDone.status).toBe(200);
    expect(afterDone.json.data).toMatchObject({ performed: [], stopReason: 'completed', pendingFieldStep: null });
    expect(afterDone.json.data.case.status).toBe('completed');
  });

  it('新案件通用流程：自动推进 S0→S1→S2 后停在范围草稿待填；填草稿后自动提交范围审批；审批后自动进入 S4 执行模板 SPI 并停在炉温录入；手动暂停时支持 resume 继续；范围外 403 / 只读 409', async () => {
    const { app } = await setup();
    const created = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'auto-new-case' },
      body: { title: '自动推进：阻容立碑', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' },
    });
    expect(created.status).toBe(201);
    const caseId = created.json.data.caseId as string;
    expect(caseId).toBe('QE-2025-0319');
    const auto = (user: string, body: Record<string, unknown> = {}) =>
      call(app, 'POST', `/api/quality/cases/${caseId}/advance-to-gate`, { user, body });

    // S0 → S1 → S2，停在范围草稿（lotIds 为空）
    const first = await auto(QE);
    expect(first.status).toBe(200);
    expect(first.json.data.stopReason).toBe('scope_edit_required');
    expect(first.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['advance', 'advance']);
    expect(first.json.data.case.stage).toBe('scope');

    // 填入范围草稿后：自动提交范围审批并停在 pending
    const scopePatch = await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, {
      user: QE,
      body: {
        factories: ['苏州二厂'],
        lines: ['SMT 03 线'],
        products: ['ECU-A21'],
        equipmentIds: ['RF-03', 'SPI-03'],
        lotIds: ['LOT-251201-A', 'LOT-251201-B'],
        timeWindow: { from: '2025-11-14T00:00:00+08:00', to: '2025-11-17T23:59:59+08:00', timezone: 'Asia/Shanghai' },
        batches: 2,
        units: 300,
        customerRisk: 'unknown',
        confirmed: false,
        exclusions: ['SMT-01 线'],
        summary: '自动推进测试：2 批次、300 片。',
      },
    });
    expect(scopePatch.status).toBe(200);
    const submitted = await auto(QE);
    expect(submitted.json.data.stopReason).toBe('pending_approval');
    expect(submitted.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['submit_scope']);
    const scopePending = submitted.json.data.approvals.find(
      (a: { kind: string; status: string }) => a.kind === 'scope' && a.status === 'pending',
    );
    expect(scopePending).toBeTruthy();

    // 批准范围 → S3：Agent 自动生成初始 6M1E 假设（不要求人工先添加）；一次自动推进进入 S4 执行 ns-def-spi 并停在 ns-def-oven 现场录入
    expect((await decide(app, scopePending.id, QE, 'approved', '范围同意', 'auto-new-scope')).status).toBe(200);
    const toTemplateField = await auto(QE);
    expect(toTemplateField.status).toBe(200);
    expect(toTemplateField.json.data.stopReason).toBe('field_input');
    expect(toTemplateField.json.data.pendingFieldStep).toMatchObject({ id: 'ns-def-oven', mode: 'field', hypothesisId: 'H1' });
    expect(toTemplateField.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['start_testing', 'probe']);
    expect(toTemplateField.json.data.case.nextSteps.map((s: { id: string }) => s.id)).toEqual([
      'ns-def-spi',
      'ns-def-oven',
      'ns-def-history',
    ]);
    expect(toTemplateField.json.data.case.nextSteps.find((s: { id: string }) => s.id === 'ns-def-spi').status).toBe('done');
    const autoHyps = toTemplateField.json.data.case.hypotheses as Array<{
      id: string;
      status: string;
      supportingEvidenceIds: string[];
      verificationProbe?: { status?: string; description?: string };
    }>;
    expect(autoHyps.map((h) => h.id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
    expect(autoHyps.every((h) => h.status === 'open')).toBe(true);
    expect(autoHyps[0]).toMatchObject({
      verificationProbe: { status: 'planned', description: '现场复测炉温曲线并与基线比对（9 点热电偶）' },
    });
    const traceTypes = toTemplateField.json.data.case.timeline
      .map((item: { meta: string }) => item.meta)
      .join(' | ');
    expect(traceTypes).toContain('6M1E 假设生成');

    // 手动暂停：不带 resume 只报 paused；带 resume 先恢复再继续（仍停在炉温门禁）
    const paused = await call(app, 'POST', `/api/quality/cases/${caseId}/pause`, { user: QE });
    expect(paused.status).toBe(200);
    expect(paused.json.data.case.paused).toBe(true);
    const notResumed = await auto(QE);
    expect(notResumed.json.data).toMatchObject({ performed: [], stopReason: 'paused' });
    const resumed = await auto(QE, { resume: true });
    expect(resumed.json.data.stopReason).toBe('field_input');
    expect(resumed.json.data.performed.map((item: { type: string }) => item.type)).toEqual(['resume']);
    expect(resumed.json.data.case.paused).toBe(false);

    // 数据范围外 / 只读归档 / 不存在
    const forbidden = await auto(LIN);
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.code).toBe('FORBIDDEN');
    const readOnly = await call(app, 'POST', '/api/quality/cases/QE-2025-0305/advance-to-gate', { user: LEAD, body: {} });
    expect(readOnly.status).toBe(409);
    expect(readOnly.json.error.code).toBe('CASE_READ_ONLY');
    const missing = await call(app, 'POST', '/api/quality/cases/QE-2099-0001/advance-to-gate', { user: LEAD, body: {} });
    expect(missing.status).toBe(404);
  });
});

describe('B5 服务端 PDF 导出（playwright-core + 本机 Chrome）', () => {
  it('服务端渲染草稿 / 已签核 PDF：A4 字节流、草稿水印头与缓存；缺少渲染器时 503 PDF_RENDERER_UNAVAILABLE', async () => {
    expect(mapError(new PdfRendererUnavailableError('no chrome'))).toMatchObject({
      status: 503,
      code: 'PDF_RENDERER_UNAVAILABLE',
    });
    expect(mapError(new PdfRenderFailedError('render boom'))).toMatchObject({ status: 500, code: 'PDF_RENDER_FAILED' });

    const { app } = await setup();
    const { caseId, reportPending } = await runMainToReportPending(app);
    const exportUrl = `/api/quality/cases/${caseId}/reports/v1.0/export?format=pdf`;

    if (!resolveChromeExecutable()) {
      // 无 Chrome / Chromium 环境：PDF 明确失败（503），HTML / Markdown 导出不受影响
      const unavailable = await app.request(exportUrl, { headers: { 'x-demo-user': QE } });
      expect(unavailable.status).toBe(503);
      expect(((await unavailable.json()) as any).error.code).toBe('PDF_RENDERER_UNAVAILABLE');
      const html = await app.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=html`, {
        headers: { 'x-demo-user': QE },
      });
      expect(html.status).toBe(200);
      return;
    }

    // 草稿 PDF
    const draft = await app.request(exportUrl, { headers: { 'x-demo-user': QE } });
    expect(draft.status).toBe(200);
    expect(draft.headers.get('content-type')).toContain('application/pdf');
    expect(draft.headers.get('content-disposition')).toContain(`filename="${caseId}-8D-v1.0.pdf"`);
    expect(draft.headers.get('x-report-watermark')).toBe('draft');
    const draftBytes = Buffer.from(await draft.arrayBuffer());
    expect(draftBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(draftBytes.length).toBeGreaterThan(10_000);
    expect(draftBytes.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length ?? 0).toBeGreaterThan(0);

    // 同一版本 / 状态命中内存缓存：字节一致（不重复启动浏览器）
    const draftAgain = await app.request(exportUrl, { headers: { 'x-demo-user': QE } });
    expect(draftAgain.status).toBe(200);
    expect(Buffer.from(await draftAgain.arrayBuffer()).equals(draftBytes)).toBe(true);

    // 签核后同一 v1.0 转已签核：缓存键区分状态，重新渲染无水印 PDF
    expect((await decide(app, reportPending.id, LEAD, 'approved', '同意结案，归档 PDF。', 'pdf-signoff')).status).toBe(200);
    const signed = await app.request(exportUrl, { headers: { 'x-demo-user': LEAD } });
    expect(signed.status).toBe(200);
    expect(signed.headers.get('content-type')).toContain('application/pdf');
    expect(signed.headers.get('x-report-watermark')).toBe('none');
    const signedBytes = Buffer.from(await signed.arrayBuffer());
    expect(signedBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(signedBytes.length).toBeGreaterThan(10_000);
    expect(signedBytes.equals(draftBytes)).toBe(false);

    // 数据范围过滤同样作用于 PDF 导出
    const forbidden = await app.request(exportUrl, { headers: { 'x-demo-user': LIN } });
    expect(forbidden.status).toBe(403);
  }, 90_000);
});

describe('P0-8 后续：SLA 到期前提醒（T-30m / T-5m）与 SSE 通知', () => {
  it('到期前 30 分钟 / 5 分钟各通知一次并持久化；SSE 推送 notification；审批过期后不再提醒', async () => {
    const { app, service, clock } = await setup();
    const pushed: Array<{ event: string; caseId?: string | null; data: unknown }> = [];
    const unsubscribe = service.subscribe({
      caseId: 'QE-2025-0318',
      send: (event, data) => pushed.push({ event, caseId: 'QE-2025-0318', data }),
    });

    // T0 = 03:00Z；0318 范围审批于 06:00Z 到期。05:29Z 尚未进入 T-30m 窗口。
    clock.advanceSeconds(2 * 3600 + 29 * 60);
    const before = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(before.status).toBe(200);
    expect(before.json.data.created).toEqual([]);

    // 05:31Z → 距到期 29 分钟：触发 reminder_30m
    clock.advanceSeconds(2 * 60);
    const first = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(first.status).toBe(200);
    expect(first.json.data.created).toHaveLength(1);
    expect(first.json.data.created[0]).toMatchObject({
      caseId: 'QE-2025-0318',
      approvalId: 'APR-0318-SCP-01',
      kind: 'reminder_30m',
      minutesBefore: 30,
      remainingSeconds: 29 * 60,
    });
    expect(first.json.data.created[0].message).toContain('将在约 29 分钟后到期');
    expect(first.json.data.created[0].message).toContain('fail-closed');
    expect(pushed.some((item) => item.event === 'notification')).toBe(true);

    // 重复扫描幂等：不重复写通知
    const duplicate = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(duplicate.json.data.created).toEqual([]);

    // 05:56Z → 距到期 4 分钟：触发 reminder_5m
    clock.advanceSeconds(25 * 60);
    const second = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(second.json.data.created).toHaveLength(1);
    expect(second.json.data.created[0]).toMatchObject({
      approvalId: 'APR-0318-SCP-01',
      kind: 'reminder_5m',
      minutesBefore: 5,
      remainingSeconds: 4 * 60,
    });
    expect(pushed.filter((item) => item.event === 'notification')).toHaveLength(2);

    const listed = await call(app, 'GET', '/api/quality/notifications?caseId=QE-2025-0318', { user: QE });
    expect(listed.status).toBe(200);
    expect(listed.json.data.map((item: { kind: string }) => item.kind).sort()).toEqual(['reminder_30m', 'reminder_5m']);

    // 06:01:01Z → 审批已过期：超时策略写 expired；SLA 不再产生通知
    clock.advanceSeconds(5 * 60 + 1);
    const expired = await call(app, 'POST', '/api/quality/expire-due', { user: QE });
    expect(expired.json.data.expired.map((item: { id: string }) => item.id)).toContain('APR-0318-SCP-01');
    const afterExpiry = await call(app, 'POST', '/api/quality/sla/run', { user: QE });
    expect(afterExpiry.json.data.created).toEqual([]);
    unsubscribe();
  });
});

describe('P0-8 后续：生产 SSO 模式（Bearer JWT 验签，无默认账号回落）', () => {
  it('sso 模式缺少 / 伪造 / 过期 Token 均 401；X-Demo-User 与演示登录失效；合法 Token 仍受 Harness RBAC 约束', async () => {
    const { service, clock } = await setup();
    const secret = 'pilot-sso-secret-0123456789abcdef';
    const ssoApp = createApp(service, { auth: { mode: 'sso', ssoSecret: secret } });
    expect(() => resolveAuthConfig({ QUALISLEUTH_AUTH_MODE: 'sso' })).toThrow();

    const noToken = await call(ssoApp, 'GET', '/api/quality/bootstrap');
    expect(noToken.status).toBe(401);
    expect(noToken.json.error.code).toBe('UNAUTHENTICATED');

    const demoHeaderOnly = await call(ssoApp, 'GET', '/api/quality/bootstrap', { user: LEAD });
    expect(demoHeaderOnly.status).toBe(401);

    const demoLogin = await call(ssoApp, 'POST', '/api/auth/demo-login', { body: { userId: QE } });
    expect(demoLogin.status).toBe(404);
    const health = await call(ssoApp, 'GET', '/api/health');
    expect(health.json.data.ok).toBe(true);
    expect(health.json.data.authMode).toBeUndefined();

    const badToken = await call(ssoApp, 'GET', '/api/quality/bootstrap', {
      headers: { Authorization: 'Bearer not.a.jwt' },
    });
    expect(badToken.status).toBe(401);

    const nowSec = Math.floor(Date.now() / 1000);
    const leadToken = signSsoToken(
      { userId: LEAD, displayName: '顾明远', roles: ['quality_lead'], dataScope: { allowAll: true }, ttlSeconds: 3600, nowSeconds: nowSec },
      secret,
    );
    const expiredToken = signSsoToken(
      { userId: LEAD, displayName: '顾明远', roles: ['quality_lead'], dataScope: { allowAll: true }, ttlSeconds: -60, nowSeconds: nowSec },
      secret,
    );
    const tampered = `${leadToken.slice(0, -4)}AAAA`;
    const forged = signSsoToken(
      { userId: LEAD, displayName: '顾明远', roles: ['quality_lead'], dataScope: { allowAll: true }, ttlSeconds: 3600, nowSeconds: nowSec },
      'another-secret-0123456789abcdef',
    );

    for (const token of [expiredToken, tampered, forged]) {
      const res = await call(ssoApp, 'GET', '/api/quality/bootstrap', { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
    }

    const me = await call(ssoApp, 'GET', '/api/auth/me', { headers: { Authorization: `Bearer ${leadToken}` } });
    expect(me.status).toBe(200);
    expect(me.json.data.authMode).toBe('sso');
    expect(me.json.data.users).toEqual([]);
    expect(me.json.data.defaultUserId).toBeNull();
    expect(me.json.data.user.userId).toBe(LEAD);

    const boot = await call(ssoApp, 'GET', '/api/quality/bootstrap', { headers: { Authorization: `Bearer ${leadToken}` } });
    expect(boot.status).toBe(200);
    expect(boot.json.data.user.userId).toBe(LEAD);

    // 质量负责人 Token 批准 0312 根因（四眼通过）
    const approve = await call(ssoApp, 'POST', '/api/quality/approvals/APR-0312-RC-01/decision', {
      headers: { Authorization: `Bearer ${leadToken}`, 'Idempotency-Key': 'sso-rc-approve' },
      body: { decision: 'approved', comment: 'SSO 身份顾明远批准根因 H1。' },
    });
    expect(approve.status).toBe(200);
    expect(approve.json.data.case.stage).toBe('actions');

    // QE Token 尝试批准根因仍被 Harness 403（Token 只证明身份，不绕过责任矩阵）
    const qeToken = signSsoToken(
      { userId: QE, displayName: '陈思远', roles: ['qe'], dataScope: { factories: ['苏州二厂'], lines: ['SMT 03 线'], products: ['ECU-A21'] }, ttlSeconds: 3600, nowSeconds: nowSec },
      secret,
    );
    const qeTry = await call(ssoApp, 'POST', '/api/quality/approvals/APR-0309-ACT-01/decision', {
      headers: { Authorization: `Bearer ${qeToken}`, 'Idempotency-Key': 'sso-qe-act' },
      body: { decision: 'approved', comment: 'QE 尝试批准 0309 措施' },
    });
    expect(qeTry.status).toBe(403);
    expect(clock.iso()).toBe(T0);
  });
});

describe('P0-3 Trace 唯一事实源：删除 SQLite 投影后从 Trace 重建元数据与报告', () => {
  it('用户案件完成流程后删除 SQLite：重启 seed:false 可从 Trace 恢复时间线 / 下一步 / 措施草稿 / 已签核报告', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-p03-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'q.sqlite');
    const tracePath = join(dir, 'trace.jsonl');
    const clock = new MutableClock(T0);
    const first = await QualityWorkflowService.create({ dbPath, tracePath, seed: false, now: clock.now });
    const app = createApp(first);

    const created = await call(app, 'POST', '/api/quality/cases', {
      user: QE,
      headers: { 'Idempotency-Key': 'p03-create' },
      body: { title: 'P0-3 恢复验证：阻容立碑', product: 'ECU-A21', defect: '立碑', line: 'SMT 03 线', factory: '苏州二厂', priority: 'P2' },
    });
    expect(created.status).toBe(201);
    const caseId = created.json.data.caseId as string;
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} })).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: QE, body: {} })).status).toBe(200);
    const scope = {
      factories: ['苏州二厂'],
      lines: ['SMT 03 线'],
      products: ['ECU-A21'],
      equipmentIds: ['RF-03', 'SPI-03'],
      lotIds: ['LOT-251201-A', 'LOT-251201-B'],
      timeWindow: { from: '2025-11-14T00:00:00.000+08:00', to: '2025-11-17T23:59:59.000+08:00', timezone: 'Asia/Shanghai' },
      batches: 2,
      units: 300,
      customerRisk: 'unknown',
      confirmed: false,
      exclusions: [],
      summary: '纳入 SMT-03 线 2 个批次、300 片。',
    };
    expect((await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: QE, body: scope })).status).toBe(200);
    const submitted = await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: QE });
    const scopePending = submitted.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'scope' && a.status === 'pending');
    expect((await decide(app, scopePending.id, QE, 'approved', '同意范围', 'p03-scope')).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/hypotheses`, {
      user: QE,
      body: { category: 'machine', statement: '印刷机刮刀压力不足导致锡量不均与立碑', missingEvidence: ['刮刀压力点检记录'] },
    })).status).toBe(201);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: QE, body: { mode: 'continue' } })).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-spi/execute`, { user: QE })).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/measurements`, { user: QE, body: { stepId: 'ns-def-oven', value: 237.6 } })).status).toBe(201);
    const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-history/execute`, { user: QE });
    expect(history.status).toBe(200);
    const rcPending = history.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'root_cause' && a.status === 'pending');
    expect((await decide(app, rcPending.id, LEAD, 'approved', '同意根因 H1。', 'p03-rc')).status).toBe(200);
    const actionsReq = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: LEAD, body: { mode: 'continue' } });
    const actPending = actionsReq.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'actions' && a.status === 'pending');
    const doneAct = await decide(app, actPending.id, LEAD, 'approved', '同意措施', 'p03-act');
    expect(doneAct.status).toBe(200);
    const reportPending = doneAct.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'report' && a.status === 'pending');
    const completed = await decide(app, reportPending.id, LEAD, 'approved', '报告签核同意结案。', 'p03-report');
    expect(completed.status).toBe(200);
    expect(completed.json.data.case.status).toBe('completed');

    const before = await call(app, 'GET', `/api/quality/cases/${caseId}`, { user: LEAD });
    expect(before.status).toBe(200);
    const beforeCase = before.json.data.case;
    const beforeReport = await call(app, 'GET', `/api/quality/cases/${caseId}/report`, { user: LEAD });
    expect(beforeReport.status).toBe(200);
    const beforeReportData = beforeReport.json.data;
    expect(beforeReportData.status).toBe('signed');
    expect(beforeReportData.content).toContain('8D D1–D4 草稿');
    expect(beforeReportData.content).toContain(caseId);
    expect(beforeCase.timeline.length).toBeGreaterThan(5);
    expect(beforeCase.nextSteps).toHaveLength(3);
    expect(beforeCase.actionPlan.actions).toHaveLength(3);

    // 保留 trace.jsonl，仅删除 SQLite（模拟投影库损坏 / 灾备重建）
    first.db.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    const second = await QualityWorkflowService.create({ dbPath, tracePath, seed: false, now: clock.now });
    try {
      const app2 = createApp(second);
      const boot = await call(app2, 'GET', '/api/quality/bootstrap', { user: LEAD });
      expect(boot.status).toBe(200);
      expect(boot.json.data.data.caseOrder).toEqual([caseId]);
      const restored = boot.json.data.data.cases[caseId];
      expect(restored).toMatchObject({
        status: 'completed',
        stage: 'reporting',
        ownerRole: beforeCase.ownerRole,
        conclusion: beforeCase.conclusion,
      });
      expect(restored.timeline).toEqual(beforeCase.timeline);
      expect(restored.nextSteps).toEqual(beforeCase.nextSteps);
      expect(restored.actionPlan).toEqual(beforeCase.actionPlan);

      const restReport = await call(app2, 'GET', `/api/quality/cases/${caseId}/report`, { user: LEAD });
      expect(restReport.status).toBe(200);
      expect(restReport.json.data).toMatchObject({
        status: 'signed',
        version: beforeReportData.version,
        content: beforeReportData.content,
        contentHash: beforeReportData.contentHash,
      });
      const restoredVersion = restReport.json.data.versions.find(
        (item: { version: string }) => item.version === beforeReportData.version,
      );
      expect(restoredVersion).toMatchObject({ status: 'signed' });
      expect(restoredVersion.signedAt).toBeTruthy();
      expect(restoredVersion.signedApprovalId).toBeTruthy();

      const md = await app2.request(`/api/quality/cases/${caseId}/reports/v1.0/export?format=md`, {
        headers: { 'x-demo-user': LEAD },
      });
      expect(md.status).toBe(200);
      expect(await md.text()).toContain(`# 8D D1–D4 报告（${caseId} · v1.0）`);

      const trace = await second.trace.readCase(caseId);
      expect(trace.some((event) => event.type === 'workflow_meta_updated')).toBe(true);
      const draft = trace.find((event) => event.type === 'report_drafted');
      expect((draft?.payload as { content?: string } | undefined)?.content).toBe(beforeReportData.content);
    } finally {
      second.db.close();
    }
  });
});

describe('P0-2 降级替代：合成夹具 Source Hub 与通用探针模板', () => {
  it('夹具仅覆盖登记场景并显式标注合成来源；未覆盖产线 / 症状 fail-closed 不套用 SMT 数据', async () => {
    const hub = new DemoSourceHub(() => new Date(T0));
    const ctx = {
      caseId: 'QE-2025-0001',
      runId: 'RUN-0001-01',
      requestId: 'REQ-P02-1',
      toolId: 'spi.get_thickness',
      timeoutMs: 1000,
      actor: { role: 'agent' as const, name: 'Pi Runtime' },
    };
    const spi = await hub.execute('spi.get_thickness', { line: 'SMT 03 线', range: '72h' }, ctx);
    expect(spi.status).toBe('ok');
    expect(spi.limitations?.join(' ')).toContain('合成夹具数据（替代证据）');

    const leakKb = await hub.execute('knowledge.search_similar', { symptom: '气密性泄漏', equipment: 'LEAK-04' }, ctx);
    expect(leakKb.status).toBe('ok');
    expect(JSON.stringify(leakKb.structured)).toContain('KB-SYN-LEAK-01');

    const uncoveredSpi = await hub.execute('spi.get_thickness', { line: '机加 02 线', range: '72h' }, ctx);
    expect(uncoveredSpi.status).toBe('error');
    expect(uncoveredSpi.partialReason).toContain('合成夹具未覆盖产线');

    const uncoveredKb = await hub.execute('knowledge.search_similar', { symptom: '未知症状', equipment: 'X' }, ctx);
    expect(uncoveredKb.status).toBe('partial');
    expect(uncoveredKb.structured).toEqual({ hits: [] });
  });

  it('非 SMT 新案件生成通用批次追溯 + 参考案例探针，执行合成夹具并登记 Evidence', async () => {
    const { app } = await setup();
    const ZHOU = 'u-zhou-lan';
    const created = await call(app, 'POST', '/api/quality/cases', {
      user: ZHOU,
      headers: { 'Idempotency-Key': 'p02-nonsmt-create' },
      body: {
        title: '机加壳体气密性泄漏',
        product: '电机壳体 M-220',
        defect: '泄漏',
        line: '机加 02 线',
        factory: '苏州二厂',
        priority: 'P2',
      },
    });
    expect(created.status).toBe(201);
    const caseId = created.json.data.caseId as string;
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: ZHOU, body: {} })).status).toBe(200);
    expect((await call(app, 'POST', `/api/quality/cases/${caseId}/advance`, { user: ZHOU, body: {} })).status).toBe(200);
    const scope = {
      factories: ['苏州二厂'],
      lines: ['机加 02 线'],
      products: ['电机壳体 M-220'],
      equipmentIds: ['PRESS-02', 'LEAK-04'],
      lotIds: ['LOT-251203-02', 'LOT-251203-06'],
      timeWindow: { from: '2025-12-03T00:00:00.000+08:00', to: '2025-12-04T23:59:59.000+08:00', timezone: 'Asia/Shanghai' },
      batches: 2,
      units: 860,
      customerRisk: 'no_shipment',
      confirmed: false,
      exclusions: [],
      summary: '纳入机加 02 线 2 个批次、860 件。',
    };
    expect((await call(app, 'PATCH', `/api/quality/cases/${caseId}/scope`, { user: ZHOU, body: scope })).status).toBe(200);
    const submitted = await call(app, 'POST', `/api/quality/cases/${caseId}/scope/submit`, { user: ZHOU });
    expect(submitted.status).toBe(201);
    const scopePending = submitted.json.data.approvals.find((a: { kind: string; status: string }) => a.kind === 'scope' && a.status === 'pending');
    expect((await decide(app, scopePending.id, ZHOU, 'approved', '范围确认无误', 'p02-nonsmt-scope')).status).toBe(200);

    const started = await call(app, 'POST', `/api/quality/cases/${caseId}/runs`, { user: ZHOU, body: { mode: 'continue' } });
    expect(started.status).toBe(200);
    expect(started.json.data.case.stage).toBe('hypothesis_testing');
    const steps = started.json.data.case.nextSteps as Array<{ id: string; kind: string; mode: string }>;
    expect(steps.map((step) => step.id)).toEqual(['ns-def-mes', 'ns-def-history']);
    expect(steps.every((step) => !['spi_thickness', 'oven_retest'].includes(step.kind))).toBe(true);

    const mes = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-mes/execute`, { user: ZHOU });
    expect(mes.status).toBe(200);
    const mesStep = mes.json.data.case.nextSteps.find((step: { id: string }) => step.id === 'ns-def-mes');
    expect(mesStep.status).toBe('done');
    expect(mesStep.doneSummary).toContain('批次 3 批 / 860 片');
    const mesEvidence = mes.json.data.case.evidence.find((item: { id: string }) => item.id === mesStep.evidenceId);
    expect(mesEvidence.claim).toContain('3 个批次');
    expect(mesEvidence.limitations.join(' ')).toContain('合成夹具数据（替代证据）');

    const history = await call(app, 'POST', `/api/quality/cases/${caseId}/probes/ns-def-history/execute`, { user: ZHOU });
    expect(history.status).toBe(200);
    const historyStep = history.json.data.case.nextSteps.find((step: { id: string }) => step.id === 'ns-def-history');
    expect(historyStep.status).toBe('done');
    expect(historyStep.doneSummary).toContain('KB-SYN-LEAK-01');
    expect(history.json.data.case.stage).toBe('root_cause_review');
  });
});

describe('P0-5 降级替代：单人标注 + 模型复核的合成评测集', () => {
  it('GET /evaluation 实时执行生产规则并返回替代证据等级，不使用静态示例百分比', async () => {
    const { app } = await setup();
    const res = await call(app, 'GET', '/api/quality/evaluation', { user: QE });
    expect(res.status).toBe(200);
    const data = res.json.data;
    expect(data.setId).toBe('EVAL-SYNTH-2026-12-24');
    expect(data.evidenceGrade).toBe('replacement_evidence');
    expect(data.evidenceGradeLabel).toContain('替代证据');
    expect(data.summary.total).toBe(23);
    expect(data.summary.cases.filter((item: { category: string }) => item.category === 'injection')).toHaveLength(3);
    expect(data.summary.passed).toBe(23);
    expect(data.summary.failed).toBe(0);
    expect(data.summary.passPercent).toBe(100);
    const injection = data.summary.cases.find((item: { id: string }) => item.id === 'I-01');
    expect(injection.actual).toMatchObject({ status: 'observed', limitationHasReferenceNote: true });
    expect(data.labeling.disclaimer).toContain('不能证明真实产线根因准确率');
    expect(data.upgradePath).toContain('企业质量专家');
  });
});

describe('P1 评测门禁与观测：Trace 回放、合成 Gate、服务端观测指标', () => {
  it('P1 Trace 级评测执行器与合成 Gate：哈希链 / 案件恢复 / 工具轨迹 / 合成评测全部通过', async () => {
    const result = await runP1EvaluationGate({ now: () => new Date(T0) });
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.synthetic).toMatchObject({ total: 23, passed: 23, failed: 0, passPercent: 100 });
    expect(result.trace.hashChainValid).toBe(true);
    expect(result.trace.failedCases).toBe(0);
    expect(result.trace.recoveredCases).toBe(3);
    expect(result.trace.toolMetrics.requested).toBeGreaterThanOrEqual(1);
    expect(result.trace.toolMetrics.decided).toBeGreaterThanOrEqual(1);
    expect(result.trace.toolMetrics.results).toBeGreaterThanOrEqual(1);
    expect(result.trace.toolMetrics.ok).toBeGreaterThanOrEqual(1);
    expect(result.trace.eventCounts.approval_decided).toBeGreaterThanOrEqual(1);
  });

  it('GET /observability 从当前 Trace 实时聚合指标，并按 Principal 数据范围过滤', async () => {
    const { app } = await setup();
    // 真实推进一次 0318 范围审批 + S4 SPI 探针，产生 tool_requested / tool_decision / tool_result 轨迹
    const scopeDecision = await decide(app, 'APR-0318-SCP-01', QE, 'approved', '同意范围', 'p1-obs-scope');
    expect(scopeDecision.status).toBe(200);
    const started = await call(app, 'POST', '/api/quality/cases/QE-2025-0318/runs', { user: QE, body: { mode: 'continue' } });
    expect(started.status).toBe(200);
    const probe = await call(app, 'POST', '/api/quality/cases/QE-2025-0318/probes/ns-spi/execute', { user: QE });
    expect(probe.status).toBe(200);

    const lead = await call(app, 'GET', '/api/quality/observability', { user: LEAD });
    expect(lead.status).toBe(200);
    const metrics = lead.json.data;
    expect(metrics).toMatchObject({
      scope: 'trace-backed-visible-cases',
      cases: { visibleTotal: 24, traceBacked: 3 },
    });
    expect(metrics.toolOutcomes.total).toBeGreaterThanOrEqual(1);
    expect(metrics.toolOutcomes.ok).toBeGreaterThanOrEqual(1);
    expect(metrics.evidence.registered).toBeGreaterThan(0);
    expect(metrics.approvals.decided).toBeGreaterThanOrEqual(1);
    expect(metrics.notes.join(' ')).toContain('不代表真实生产流量');

    const qe = await call(app, 'GET', '/api/quality/observability', { user: QE });
    expect(qe.status).toBe(200);
    expect(qe.json.data.cases.visibleTotal).toBe(1);
    expect(qe.json.data.cases.traceBacked).toBe(1);
  });
});
