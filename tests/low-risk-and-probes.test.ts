/**
 * 低危三项 + 新探针回归。
 * 合成夹具数据仅作为替代证据，非真实企业记录。
 */
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { DEMO_USERS } from '../src/server/auth';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';
import {
  DemoSourceHub,
  DEMO_PROBE_TOOLS,
  xrayInspectJointsTool,
  labCrossSectionTool,
  equipmentQueryLogsTool,
} from '../src/server/demo-tools';
import { validatePiProbeSuggestions } from '../src/server/pi-probe-suggestions';
import { ToolRegistry } from '../src/quality/harness/tool-proxy';
import { registerBuiltinReadOnlyTools } from '../src/quality/harness/read-only-tools';

const CASE_ID = 'QE-2025-0318';
const APPROVAL_ID = 'APR-0318-SCP-01';

async function createTestService() {
  const clock = new MutableClock(T0);
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    now: clock.now,
  });
  return { service, clock };
}

function authHeaders(userId: string, extra: Record<string, string> = {}) {
  return { 'x-demo-user': userId, ...extra };
}

async function postCase(app: any, userId: string, body: Record<string, unknown>) {
  return app.request('/api/quality/cases', {
    method: 'POST',
    headers: {
      'x-demo-user': userId,
      'content-type': 'application/json',
      'idempotency-key': `test-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    },
    body: JSON.stringify(body),
  });
}

function limitationsText(result: any): string {
  const lim = result?.limitations;
  if (Array.isArray(lim)) return lim.join(' ');
  return String(lim ?? '');
}

function draftLimitationsText(draft: any): string {
  const lim = draft?.limitations;
  if (Array.isArray(lim)) return lim.join(' ');
  return String(lim ?? '');
}

const BASE_CASE_BODY = {
  title: '低危回归测试案件',
  product: 'ECU-A21',
  defect: '焊点空洞',
  line: 'SMT 03 线',
  factory: '苏州二厂',
  priority: 'P2',
};

describe('低危-1：/api/health 最小暴露面', () => {
  it('未认证只返回最小健康信息，认证后补充策略与运行时信息', async () => {
    const { service } = await createTestService();
    const app = createApp(service);

    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const json: any = await res.json();
    const data = json.data;
    expect(data.ok).toBe(true);
    expect(data.status).toBe('ok');
    for (const key of [
      'policyId',
      'piRuntime',
      'authMode',
      'deployMode',
      'demoResetEnabled',
      'uptimeSec',
    ]) {
      expect(data).not.toHaveProperty(key);
    }

    const authRes = await app.request('/api/health', {
      headers: authHeaders('u-chen-siyuan'),
    });
    expect(authRes.status).toBe(200);
    const authJson: any = await authRes.json();
    const authData = authJson.data;
    expect(authData).toHaveProperty('policyId');
    expect(authData.authMode).toBe('demo');
    expect(authData).toHaveProperty('piRuntime');
  });
});

describe('低危-2：案件创建严格字段', () => {
  it('拒绝 owner / ownerName 注入，并按认证用户落 owner', async () => {
    const { service } = await createTestService();
    const app = createApp(service);

    const ownerRes = await postCase(app, 'u-chen-siyuan', {
      ...BASE_CASE_BODY,
      owner: '冒充者',
    });
    expect(ownerRes.status).toBe(400);

    const ownerNameRes = await postCase(app, 'u-chen-siyuan', {
      ...BASE_CASE_BODY,
      ownerName: '冒充者',
    });
    expect(ownerNameRes.status).toBe(400);

    const okRes = await postCase(app, 'u-chen-siyuan', BASE_CASE_BODY);
    expect([200, 201]).toContain(okRes.status);
    const okJson: any = await okRes.json();
    expect(okJson.data.case.owner).toBe('陈思远');
  });
});

describe('低危-3：演示重置权限与 bootstrap', () => {
  it('仅 quality_lead 可重置，且受 demoReset 配置约束', async () => {
    const { service } = await createTestService();
    const app = createApp(service);

    const qeRes = await app.request('/api/quality/demo/reset', {
      method: 'POST',
      headers: authHeaders('u-chen-siyuan'),
    });
    expect(qeRes.status).toBe(403);

    const auditorRes = await app.request('/api/quality/demo/reset', {
      method: 'POST',
      headers: authHeaders('u-auditor-li'),
    });
    expect(auditorRes.status).toBe(403);

    const leadRes = await app.request('/api/quality/demo/reset', {
      method: 'POST',
      headers: authHeaders('u-gu-mingyuan'),
    });
    expect(leadRes.status).toBe(200);

    const { service: service2 } = await createTestService();
    const appNoReset = createApp(service2, {
      auth: { mode: 'demo' },
      demoReset: false,
      deployMode: 'production',
    });
    const noResetRes = await appNoReset.request('/api/quality/demo/reset', {
      method: 'POST',
      headers: authHeaders('u-gu-mingyuan'),
    });
    expect(noResetRes.status).toBe(404);
  });

  it('bootstrap 按角色返回 demoResetAllowed，并暴露 demoResetEnabled', async () => {
    const { service } = await createTestService();
    const app = createApp(service);

    const qeRes = await app.request('/api/quality/bootstrap', {
      headers: authHeaders('u-chen-siyuan'),
    });
    const qeJson: any = await qeRes.json();
    expect(qeJson.data.demoResetAllowed).toBe(false);
    expect(qeJson.data.demoResetEnabled).toBe(true);

    const leadRes = await app.request('/api/quality/bootstrap', {
      headers: authHeaders('u-gu-mingyuan'),
    });
    const leadJson: any = await leadRes.json();
    expect(leadJson.data.demoResetAllowed).toBe(true);
  });
});

describe('新探针回归：探针声明与参数校验', () => {
  it('DEMO_PROBE_TOOLS 元数据符合只读与阶段约束', () => {
    expect(DEMO_PROBE_TOOLS.map((tool) => tool.id)).toEqual([
      'spi.get_thickness',
      'xray.inspect_joints',
      'lab.cross_section',
      'equipment.query_logs',
    ]);
    for (const tool of DEMO_PROBE_TOOLS) {
      expect(tool.risk).toBe('read');
      expect(tool.allowedStages).toContain('hypothesis_testing');
    }
    expect(xrayInspectJointsTool.requiresScopeConfirmed).toBe(true);
    expect(labCrossSectionTool.requiresScopeConfirmed).toBe(true);
  });

  it('探针参数严格校验', () => {
    expect(
      xrayInspectJointsTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        sampleCount: 10,
        extra: 1,
      }).success,
    ).toBe(false);
    expect(
      xrayInspectJointsTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        sampleCount: 0,
      }).success,
    ).toBe(false);
    expect(
      xrayInspectJointsTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        sampleCount: 201,
      }).success,
    ).toBe(false);
    expect(
      xrayInspectJointsTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        sampleCount: 50,
      }).success,
    ).toBe(true);

    expect(
      labCrossSectionTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        sampleCount: 5,
      }).success,
    ).toBe(false);
    expect(
      labCrossSectionTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        lotId: 'LOT-0318',
        sampleCount: 51,
      }).success,
    ).toBe(false);
    expect(
      labCrossSectionTool.inputSchema.safeParse({
        line: 'SMT 03 线',
        lotId: 'LOT-0318',
        sampleCount: 5,
      }).success,
    ).toBe(true);

    expect(
      equipmentQueryLogsTool.inputSchema.safeParse({
        equipmentId: 'RF-03',
        range: '30d',
      }).success,
    ).toBe(false);
    expect(
      equipmentQueryLogsTool.inputSchema.safeParse({
        equipmentId: 'RF-03',
        range: '72h',
      }).success,
    ).toBe(true);
  });
});

describe('新探针回归：合成夹具覆盖与未覆盖', () => {
  it('xray / lab / equipment 返回覆盖数据或未覆盖错误', async () => {
    const hub = new DemoSourceHub(() => new Date(T0));
    const meta = {
      requestId: 'REQ-T',
      caseId: CASE_ID,
      runId: 'RUN-T',
    } as any;

    const xrayOk = await hub.execute(
      'xray.inspect_joints',
      { line: 'SMT 03 线', sampleCount: 50 },
      meta,
    );
    expect(xrayOk.status).toBe('ok');
    expect((xrayOk.structured as any).voidRatePercent).toBe(12.4);
    expect(limitationsText(xrayOk)).toContain('合成夹具数据（替代证据）');

    const xrayMissing = await hub.execute(
      'xray.inspect_joints',
      { line: '机加 02 线', sampleCount: 50 },
      meta,
    );
    expect(xrayMissing.status).toBe('error');
    expect(String((xrayMissing as any).partialReason ?? '')).toContain('未覆盖');

    const labSmtOk = await hub.execute(
      'lab.cross_section',
      { line: 'SMT 03 线', lotId: 'LOT-0318', sampleCount: 5 },
      meta,
    );
    expect(labSmtOk.status).toBe('ok');
    expect((labSmtOk.structured as any).crackObserved).toBe(false);

    const labAssemblyOk = await hub.execute(
      'lab.cross_section',
      { line: '组装 01 线', lotId: 'LOT-0318', sampleCount: 5 },
      meta,
    );
    expect(labAssemblyOk.status).toBe('ok');
    expect((labAssemblyOk.structured as any).crackObserved).toBe(true);

    const labMissing = await hub.execute(
      'lab.cross_section',
      { line: '机加 02 线', lotId: 'LOT-0318', sampleCount: 5 },
      meta,
    );
    expect(labMissing.status).toBe('error');

    const equipOk = await hub.execute(
      'equipment.query_logs',
      { equipmentId: 'RF-03', range: '72h' },
      meta,
    );
    expect(equipOk.status).toBe('ok');
    expect((equipOk.structured as any).alarmCount).toBe(3);
    expect((equipOk.structured as any).latestAlarmCode).toBe('ALM-Z5-HEAT');

    const equipMissing = await hub.execute(
      'equipment.query_logs',
      { equipmentId: 'RF-99', range: '72h' },
      meta,
    );
    expect(equipMissing.status).toBe('error');
  });
});

describe('新探针回归：Pi 白名单与证据草稿标注', () => {
  it('Pi 建议仅接受已注册只读且参数合法的探针', () => {
    const registry = new ToolRegistry();
    registerBuiltinReadOnlyTools(registry);
    for (const tool of DEMO_PROBE_TOOLS) {
      registry.register(tool);
    }

    const valid = validatePiProbeSuggestions(
      [
        {
          toolId: 'xray.inspect_joints',
          params: { line: 'SMT 03 线', sampleCount: 50 },
          rationale: '核对 BGA 焊点空洞分布以支撑假设',
          expectedEvidence: '焊点空洞率原始数据',
          hypothesisId: 'H1',
        },
      ],
      registry,
      { hypothesisIds: ['H1'] },
    );
    expect(valid.accepted).toHaveLength(1);
    expect(valid.rejected).toHaveLength(0);

    const badRange = validatePiProbeSuggestions(
      [
        {
          toolId: 'equipment.query_logs',
          params: { equipmentId: 'RF-03', range: '30d' },
          rationale: '查看设备日志',
          expectedEvidence: '设备告警日志',
          hypothesisId: 'H1',
        },
      ],
      registry,
      { hypothesisIds: ['H1'] },
    );
    expect(badRange.accepted).toHaveLength(0);
    expect(badRange.rejected).toHaveLength(1);

    const unregisteredWrite = validatePiProbeSuggestions(
      [
        {
          toolId: 'equipment.delete_logs',
          params: { equipmentId: 'RF-03' },
          rationale: '删除日志',
          expectedEvidence: '删除结果',
          hypothesisId: 'H1',
        },
      ],
      registry,
      { hypothesisIds: ['H1'] },
    );
    expect(unregisteredWrite.accepted).toHaveLength(0);
    expect(unregisteredWrite.rejected).toHaveLength(1);
  });

  it('证据草稿标注合成夹具与判定阈值待确认', () => {
    const xrayDrafts = xrayInspectJointsTool.toEvidenceDrafts!({
      params: { line: 'SMT 03 线', sampleCount: 50 },
      output: {
        inspectedJoints: 486,
        voidRatePercent: 12.4,
        maxVoidPercent: 31.8,
        finding: 'x',
      },
      result: {
        sourceSystem: '检验记录',
        sourceId: 'fixture.xray.smt03',
        queryId: 'Q1',
        recordIds: ['XRAY-SYN-0318-A'],
        observedAt: T0,
      },
      health: { sourceSystem: '检验记录', status: 'healthy' },
      limitations: ['合成夹具数据（替代证据），非真实企业记录'],
    } as any);
    expect(Array.isArray(xrayDrafts)).toBe(true);
    const xrayDraft: any = xrayDrafts[0];
    expect(xrayDraft.claim).toContain('判定阈值待专家确认');
    const xrayLimitations = draftLimitationsText(xrayDraft);
    expect(xrayLimitations).toContain('合成夹具数据（替代证据）');
    expect(xrayLimitations).toContain('判定阈值待专家确认');

    const equipmentDrafts = equipmentQueryLogsTool.toEvidenceDrafts!({
      params: { equipmentId: 'RF-03', range: '72h' },
      output: {
        eventCount: 132,
        alarmCount: 3,
        latestAlarmCode: 'ALM-Z5-HEAT',
        window: '72h',
      },
      result: {
        sourceSystem: 'SPC',
        sourceId: 'fixture.equipment.rf03',
        queryId: 'Q2',
        recordIds: ['EQ-SYN-0318-A'],
        observedAt: T0,
      },
      health: { sourceSystem: 'SPC', status: 'healthy' },
      limitations: ['合成夹具数据（替代证据），非真实企业记录'],
    } as any);
    expect(Array.isArray(equipmentDrafts)).toBe(true);
    const equipmentDraft: any = equipmentDrafts[0];
    expect(equipmentDraft.claim).toContain('ALM-Z5-HEAT');
  });
});
describe('新探针回归：经 Harness 拦截链路执行并登记证据', () => {
  it('xray / equipment 在 S4 执行登记证据，未覆盖产线被工具层拒绝', async () => {
    const { service } = await createTestService();
    const qe = DEMO_USERS['u-chen-siyuan']!;
    await service.decideApproval(
      APPROVAL_ID,
      qe,
      { decision: 'approved', comment: '同意范围' },
      'k-probes-approve',
    );
    await service.continueRun(CASE_ID, qe);

    const sourceHealth = Object.fromEntries(
      ['MES', 'SPC', '检验记录', 'QMS', 'WMS', '知识库'].map((name) => [
        name,
        { sourceSystem: name, status: 'healthy' as const },
      ]),
    );
    const runTool = (toolId: string, params: unknown, requestId: string) =>
      service.harness.executeTool(
        CASE_ID,
        { toolId, params },
        {
          principal: qe,
          sourceHealth,
          actor: { role: 'agent', name: 'Pi Runtime' },
          requestId,
        } as any,
      );

    const xray: any = await runTool(
      'xray.inspect_joints',
      { line: 'SMT 03 线', sampleCount: 50 },
      'REQ-PROBES-XRAY',
    );
    expect(xray.outcome.decision).toBe('allow');
    expect(xray.outcome.outcome).toBe('ok');
    expect(xray.evidenceIds.length).toBeGreaterThan(0);

    const logs: any = await runTool(
      'equipment.query_logs',
      { equipmentId: 'RF-03', range: '72h' },
      'REQ-PROBES-LOG',
    );
    expect(logs.outcome.decision).toBe('allow');
    expect(logs.evidenceIds.length).toBeGreaterThan(0);

    const projection: any = await service.harness.getCase(CASE_ID);
    const evidence = Object.values(projection.evidence) as any[];
    const xrayEvidence = evidence.find((item) => String(item.claim).includes('X-Ray 焊点检查'));
    expect(xrayEvidence).toBeTruthy();
    expect(xrayEvidence.claim).toContain('判定阈值待专家确认');
    expect(xrayEvidence.limitations.join(' ')).toContain('合成夹具数据（替代证据）');
    const logEvidence = evidence.find((item) => String(item.claim).includes('ALM-Z5-HEAT'));
    expect(logEvidence).toBeTruthy();

    // 未覆盖产线：夹具 fail-closed，不套用 SMT 03 数据登记证据。
    const uncovered: any = await runTool(
      'xray.inspect_joints',
      { line: '机加 02 线', sampleCount: 10 },
      'REQ-PROBES-XRAY-UNCOVERED',
    );
    expect(uncovered.outcome.outcome).not.toBe('ok');
    expect(uncovered.evidenceIds).toHaveLength(0);
  });
});
