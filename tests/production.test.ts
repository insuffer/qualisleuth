import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import { resolveAuthConfig } from '../src/server/auth';
import { resolveDeployConfig } from '../src/server/deploy-config';
import { buildDefaultHypotheses, isAssemblyCase, isMachiningCase, isSmtCase } from '../src/server/hypothesis-templates';
import { loadRunPolicySnapshot } from '../src/server/policy-config';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { createDemoPolicy } from '../src/quality/harness/run-policy';

const cleanup: string[] = [];

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function call(
  app: Hono,
  method: string,
  path: string,
  options: { user?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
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
    // SSE / HTML / empty
  }
  return { status: response.status, json: json as Record<string, any>, text, headers: response.headers };
}

const JWKS_ENV = {
  QUALISLEUTH_AUTH_MODE: 'sso',
  QUALISLEUTH_SSO_JWKS_URL: 'https://idp.example.test/.well-known/jwks.json',
  QUALISLEUTH_SSO_ISSUER: 'https://idp.example.test',
  QUALISLEUTH_SSO_AUDIENCE: 'qualisleuth-api',
};

describe('生产部署守卫（deploy-config）', () => {
  it('开发默认允许 demo；生产必须 sso + JWKS/静态公钥，禁止 HS256 与 demo 回落，且不自动灌入演示种子', () => {
    const demo = resolveDeployConfig({}, { mode: 'demo' });
    expect(demo).toMatchObject({
      deployMode: 'development',
      seedDemoData: true,
      demoResetEnabled: true,
      maxBodyBytes: 1024 * 1024,
    });

    expect(() => resolveDeployConfig({ NODE_ENV: 'production' }, { mode: 'demo' })).toThrow(/生产模式.*demo/);
    expect(() =>
      resolveDeployConfig(
        { NODE_ENV: 'production', QUALISLEUTH_SSO_SECRET: 'pilot-sso-secret-0123456789abcdef' },
        { mode: 'sso', ssoSecret: 'pilot-sso-secret-0123456789abcdef' },
      ),
    ).toThrow(/非对称 SSO/);

    const auth = resolveAuthConfig(JWKS_ENV);
    const prodEnv = {
      NODE_ENV: 'production',
      QUALISLEUTH_MAX_BODY_BYTES: '2048',
      QUALISLEUTH_POLICY_FILE: 'C:/policies/smt-pilot.json',
      SOURCE_HUB_MODE: 'http',
      SOURCE_HUB_BASE_URL: 'http://source-hub.internal:9911',
    };
    const prod = resolveDeployConfig(prodEnv, auth);
    expect(prod).toMatchObject({
      deployMode: 'production',
      seedDemoData: false,
      demoResetEnabled: false,
      maxBodyBytes: 2048,
      requireProductionSso: true,
      policyFile: 'C:/policies/smt-pilot.json',
    });
    // P0-1：生产不得沿用演示策略 / DemoSourceHub（必须显式加载策略文件 + 真实 Source Hub）
    expect(() => resolveDeployConfig({ ...prodEnv, QUALISLEUTH_POLICY_FILE: '' }, auth)).toThrow(/QUALISLEUTH_POLICY_FILE/);
    expect(() => resolveDeployConfig({ ...prodEnv, SOURCE_HUB_MODE: 'demo' }, auth)).toThrow(/SOURCE_HUB_MODE=http/);
    expect(() => resolveDeployConfig({ ...prodEnv, SOURCE_HUB_MODE: '' }, auth)).toThrow(/SOURCE_HUB_MODE=http/);
    expect(() => resolveDeployConfig({ ...prodEnv, SOURCE_HUB_BASE_URL: '' }, auth)).toThrow(/SOURCE_HUB_BASE_URL/);
    // 本地显式 development 可覆盖通用 NODE_ENV=production（例如在 CI 构建机上跑 demo 验收）
    expect(resolveDeployConfig({ NODE_ENV: 'production', QUALISLEUTH_DEPLOY_MODE: 'development' }, { mode: 'demo' })).toMatchObject({
      deployMode: 'development',
      seedDemoData: true,
    });
    expect(() => resolveDeployConfig({ QUALISLEUTH_MAX_BODY_BYTES: '10' }, { mode: 'demo' })).toThrow(/QUALISLEUTH_MAX_BODY_BYTES/);
    // 本地可显式关闭演示种子 / 重置，便于空库联调
    expect(
      resolveDeployConfig({ QUALISLEUTH_SEED_DEMO: '0', QUALISLEUTH_DEMO_RESET: 'false' }, { mode: 'demo' }),
    ).toMatchObject({ seedDemoData: false, demoResetEnabled: false });
  });

  it('外部策略快照：生产使用 QUALISLEUTH_POLICY_FILE 校验加载，非法 / 缺失配置 fail-fast', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-policy-'));
    cleanup.push(dir);
    const validPath = join(dir, 'policy.json');
    const custom = createDemoPolicy({ policyId: 'POL-PROD-TEST-1' });
    writeFileSync(validPath, JSON.stringify(custom), 'utf8');

    const loaded = loadRunPolicySnapshot(validPath);
    expect(loaded.policyId).toBe('POL-PROD-TEST-1');
    expect(loaded.approvalPolicy).toEqual(custom.approvalPolicy);
    expect(loaded.businessCalendar.id).toBe(custom.businessCalendar.id);
    expect(loaded.writeTools).toBe('disabled');

    const service = await QualityWorkflowService.create({
      dbPath: ':memory:',
      tracePath: null,
      seed: false,
      policy: loaded,
    });
    expect(service.policy.policyId).toBe('POL-PROD-TEST-1');

    const badJsonPath = join(dir, 'bad.json');
    writeFileSync(badJsonPath, '{not-json', 'utf8');
    expect(() => loadRunPolicySnapshot(badJsonPath)).toThrow(/不是合法 JSON/);

    const badSchemaPath = join(dir, 'bad-schema.json');
    writeFileSync(badSchemaPath, JSON.stringify({ ...custom, policyId: '' }), 'utf8');
    expect(() => loadRunPolicySnapshot(badSchemaPath)).toThrow(/runPolicySnapshotSchema/);

    expect(() => loadRunPolicySnapshot(join(dir, 'missing.json'))).toThrow(/无法读取策略快照文件/);
  });

  it('OIDC state 密钥：生产启用 OIDC 必须显式 ≥32 字节 state secret；缺失时不回落固定密钥', async () => {
    const oidcBase = {
      NODE_ENV: 'production',
      QUALISLEUTH_AUTH_MODE: 'sso',
      QUALISLEUTH_SSO_JWKS_URL: 'https://idp.example.test/.well-known/jwks.json',
      QUALISLEUTH_SSO_ISSUER: 'https://idp.example.test',
      QUALISLEUTH_SSO_AUTHORIZE_URL: 'https://idp.example.test/authorize',
      QUALISLEUTH_SSO_TOKEN_URL: 'https://idp.example.test/token',
      QUALISLEUTH_SSO_CLIENT_ID: 'qualisleuth-web',
      QUALISLEUTH_SSO_CLIENT_SECRET: 'short-client-secret',
      QUALISLEUTH_POLICY_FILE: 'C:/policies/smt-pilot.json',
      SOURCE_HUB_MODE: 'http',
      SOURCE_HUB_BASE_URL: 'http://source-hub.internal:9911',
    };
    const weakAuth = resolveAuthConfig(oidcBase);
    expect(() => resolveDeployConfig(oidcBase, weakAuth)).toThrow(/QUALISLEUTH_SSO_STATE_SECRET/);

    const strongEnv = { ...oidcBase, QUALISLEUTH_SSO_STATE_SECRET: 's'.repeat(40) };
    const strongAuth = resolveAuthConfig(strongEnv);
    expect(resolveDeployConfig(strongEnv, strongAuth)).toMatchObject({
      deployMode: 'production',
      seedDemoData: false,
      demoResetEnabled: false,
    });

    // 手工构造缺少 state 密钥的 AuthConfig：登录入口必须 fail-closed，不能使用内置固定字符串签名 state
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, seed: false });
    const app = createApp(service, {
      auth: {
        mode: 'sso',
        sso: {
          jwksUrl: 'https://idp.example.test/.well-known/jwks.json',
          oidc: {
            authorizeUrl: 'https://idp.example.test/authorize',
            tokenUrl: 'https://idp.example.test/token',
            clientId: 'qualisleuth-web',
          },
        },
      },
    });
    const login = await call(app, 'GET', '/api/auth/sso/login');
    expect(login.status).toBe(503);
    expect(login.json.error.code).toBe('SSO_OIDC_STATE_SECRET_MISSING');
  });
});

describe('生产 API 加固（createApp）', () => {
  it('非 demo 模式禁用演示数据重置；bootstrap / health / ready 暴露部署与就绪信息', async () => {
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null });
    const app = createApp(service, { auth: { mode: 'demo' }, demoReset: false, deployMode: 'production' });

    const reset = await call(app, 'POST', '/api/quality/demo/reset', { user: 'u-gu-mingyuan' });
    expect(reset.status).toBe(404);
    expect(reset.json.error.code).toBe('DEMO_RESET_DISABLED');

    const boot = await call(app, 'GET', '/api/quality/bootstrap', { user: 'u-gu-mingyuan' });
    expect(boot.status).toBe(200);
    expect(boot.json.data).toMatchObject({
      authMode: 'demo',
      demoMode: true,
      demoResetEnabled: false,
      deployMode: 'production',
      piRuntime: { configured: false },
    });
    expect(boot.json.data.data.caseOrder).toHaveLength(24);

    // health 详情（authMode/deployMode 等）需认证后才返回，未认证只给最小健康信息。
    const health = await call(app, 'GET', '/api/health', { user: 'u-gu-mingyuan' });
    expect(health.status).toBe(200);
    expect(health.json.data).toMatchObject({ ok: true, authMode: 'demo', demoResetEnabled: false, deployMode: 'production' });
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('x-frame-options')).toBe('DENY');
    expect(health.headers.get('referrer-policy')).toBe('no-referrer');
    expect(health.headers.get('cache-control')).toBe('no-store');

    const ready = await call(app, 'GET', '/api/ready');
    expect(ready.status).toBe(200);
    expect(ready.json.data).toMatchObject({ ok: true, cases: 24, approvalsPending: 3, seeded: true });
    expect(ready.json.data.lastSeq).toBeGreaterThan(0);

    // SSO 模式：即便未显式传 demoReset，重置接口也默认禁用（且不依赖认证先返回 404，不泄露服务状态）
    const ssoApp = createApp(service, { auth: resolveAuthConfig(JWKS_ENV), deployMode: 'production' });
    const ssoReset = await call(ssoApp, 'POST', '/api/quality/demo/reset');
    expect(ssoReset.status).toBe(404);
    expect(ssoReset.json.error.code).toBe('DEMO_RESET_DISABLED');
    const ssoBoot = await call(ssoApp, 'GET', '/api/quality/bootstrap');
    expect(ssoBoot.status).toBe(401);
  });

  it('限制 JSON 请求体大小（413 PAYLOAD_TOO_LARGE）并保留业务校验', async () => {
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, seed: false });
    const app = createApp(service, { auth: { mode: 'demo' }, maxBodyBytes: 512 });

    const huge = await call(app, 'POST', '/api/quality/cases', {
      user: 'u-chen-siyuan',
      headers: { 'Idempotency-Key': 'huge-case' },
      body: {
        title: 'x'.repeat(700),
        product: 'ECU-A21',
        defect: '立碑',
        line: 'SMT 03 线',
        factory: '苏州二厂',
        priority: 'P2',
      },
    });
    expect(huge.status).toBe(413);
    expect(huge.json.error.code).toBe('PAYLOAD_TOO_LARGE');

    const invalidJson = await app.request('/api/quality/cases', {
      method: 'POST',
      headers: { 'x-demo-user': 'u-chen-siyuan', 'content-type': 'application/json', 'Idempotency-Key': 'bad-json' },
      body: '{bad',
    });
    expect(invalidJson.status).toBe(400);
    expect(((await invalidJson.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
  });

  it('生产空库启动（seed:false）：不灌入演示数据，仍可新建案件并自动推进 S0→S2', async () => {
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, seed: false });
    const app = createApp(service, { auth: { mode: 'demo' }, deployMode: 'production' });

    const before = await call(app, 'GET', '/api/quality/bootstrap', { user: 'u-chen-siyuan' });
    expect(before.status).toBe(200);
    expect(before.json.data.data.caseOrder).toEqual([]);
    expect(before.json.data.data.currentCaseId).toBe('');
    const ready = await call(app, 'GET', '/api/ready');
    expect(ready.json.data).toMatchObject({ ok: true, cases: 0, approvalsPending: 0, seeded: false });

    const created = await call(app, 'POST', '/api/quality/cases', {
      user: 'u-chen-siyuan',
      headers: { 'Idempotency-Key': 'prod-first-case' },
      body: {
        title: '生产首案：ECU-A21 阻容立碑',
        product: 'ECU-A21',
        defect: '立碑',
        line: 'SMT 03 线',
        factory: '苏州二厂',
        priority: 'P2',
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.data.caseId).toBe('QE-2025-0001');
    expect(created.json.data.case.stage).toBe('intake');
    expect(created.json.data.case.owner).toBe('陈思远');

    const gate = await call(app, 'POST', '/api/quality/cases/QE-2025-0001/advance-to-gate', {
      user: 'u-chen-siyuan',
      body: {},
    });
    expect(gate.status).toBe(200);
    expect(gate.json.data.case.stage).toBe('scope');
    expect(gate.json.data.stopReason).toBe('scope_edit_required');
    const after = await call(app, 'GET', '/api/quality/bootstrap', { user: 'u-chen-siyuan' });
    expect(after.json.data.data.caseOrder).toEqual(['QE-2025-0001']);
    expect(after.json.data.data.currentCaseId).toBe('QE-2025-0001');
  });

  it('同源托管已构建 Web：静态资源 + SPA 回退，且 /api 未命中保持 JSON 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-dist-'));
    cleanup.push(dir);
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root">QualiSleuth SPA</div>', 'utf8');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null, seed: false });
    const app = createApp(service, { auth: { mode: 'demo' }, staticDir: dir });

    const root = await call(app, 'GET', '/');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toContain('text/html');
    expect(root.text).toContain('QualiSleuth SPA');

    const spaLoc = await call(app, 'GET', '/cases/QE-2025-0001');
    expect(spaLoc.status).toBe(200);
    expect(spaLoc.text).toContain('QualiSleuth SPA');

    const asset = await call(app, 'GET', '/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('javascript');

    const apiMissing = await call(app, 'GET', '/api/quality/nope');
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.json.error.code).toBe('NOT_FOUND');

    const missingAsset = await call(app, 'GET', '/assets/missing.js');
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.text).not.toContain('QualiSleuth SPA');
  });
});

describe('自动初始假设模板（hypothesis-templates）', () => {
  it('按场景生成 6M1E 初始假设：SMT 5 条 / 机加 5 条 / 组装 5 条 / 通用 4 条，不编造支持证据', () => {
    expect(isSmtCase({ line: 'SMT 03 线', product: 'ECU-A21', defect: '立碑' })).toBe(true);
    expect(isSmtCase({ line: '机加 02 线', product: '电机壳体 M-220', defect: '泄漏' })).toBe(false);
    expect(isMachiningCase({ line: '机加 02 线', product: '电机壳体 M-220', defect: '泄漏' })).toBe(true);
    expect(isAssemblyCase({ line: '组装 01 线', product: 'FPC 连接器 C-08', defect: '插拔力异常' })).toBe(true);
    expect(isMachiningCase({ line: '通用 01 线', product: '通用产品', defect: '异常' })).toBe(false);
    expect(isAssemblyCase({ line: '通用 01 线', product: '通用产品', defect: '异常' })).toBe(false);

    const smt = buildDefaultHypotheses({
      factory: '苏州二厂',
      line: 'SMT 03 线',
      product: 'ECU-A21',
      defect: '立碑',
      equipmentIds: ['RF-03'],
    });
    expect(smt.map((item) => item.category)).toEqual(['machine', 'material', 'method', 'measurement', 'environment']);
    expect(smt[0]?.statement).toContain('RF-03');
    expect(smt[0]?.verificationProbe).toMatchObject({ humanRequired: true, status: 'planned' });

    const machining = buildDefaultHypotheses({
      factory: '苏州二厂',
      line: '机加 02 线',
      product: '电机壳体 M-220',
      defect: '泄漏',
      equipmentIds: ['PRESS-02', 'LEAK-04'],
    });
    expect(machining.map((item) => item.category)).toEqual(['machine', 'material', 'method', 'measurement', 'environment']);
    expect(machining.every((item) => item.statement.includes('泄漏'))).toBe(true);
    expect(machining[0]?.statement).toContain('PRESS-02');
    expect(machining[0]?.missingEvidence?.join(' ')).toContain('压装行程');
    expect(machining.some((item) => item.statement.includes('锡膏'))).toBe(false);

    const assembly = buildDefaultHypotheses({
      factory: '东莞一厂',
      line: '组装 01 线',
      product: 'FPC 连接器 C-08',
      defect: '插拔力异常',
      equipmentIds: ['JC-05'],
    });
    expect(assembly.map((item) => item.category)).toEqual(['machine', 'material', 'method', 'measurement', 'man']);
    expect(assembly.every((item) => item.statement.includes('插拔力异常'))).toBe(true);
    expect(assembly[0]?.statement).toContain('JC-05');
    expect(assembly[4]?.missingEvidence?.join(' ')).toContain('培训记录');
    expect(assembly.every((item) => item.status === undefined)).toBe(true);

    const generic = buildDefaultHypotheses({
      factory: '苏州二厂',
      line: '通用 01 线',
      product: '通用产品',
      defect: '异常',
    });
    expect(generic.map((item) => item.category)).toEqual(['machine', 'material', 'method', 'measurement']);
    expect(generic.every((item) => item.statement.includes('异常'))).toBe(true);
    expect(generic.some((item) => item.statement.includes('锡膏'))).toBe(false);
    expect(generic.every((item) => item.status === undefined)).toBe(true);
  });
});
