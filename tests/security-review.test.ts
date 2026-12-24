/**
 * tests/security-review.test.ts
 *
 * 2026-12-24 独立审查回归：工作流写命令统一鉴权（scope + 角色）、维护端点角色门、
 * dataScope 空范围 fail-closed、Cookie 畸形编码、生产 SSO iss/aud、数据源健康诚实标注、
 * caseVisibleTo 缓存缺失回查 DB。
 */
import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import { DEMO_USERS, parseCookieHeader } from '../src/server/auth';
import type { AuthConfig } from '../src/server/auth';
import { resolveDeployConfig } from '../src/server/deploy-config';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { dataScopeSchema } from '../shared/quality-contract';
import { MutableClock, T0 } from './helpers';

const CASE_ID = 'QE-2025-0318';
const CASE_BASE = `/api/quality/cases/${CASE_ID}`;

type CallOptions = {
  user?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

async function call(
  app: Hono,
  method: string,
  path: string,
  options: CallOptions = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.user) headers['x-demo-user'] = options.user;

  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const response = await app.request(path, { method, headers, body });
  const text = await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text };
}

async function setup() {
  const clock = new MutableClock(T0);
  const service = await QualityWorkflowService.create({
    dbPath: ':memory:',
    tracePath: null,
    now: clock.now,
  });
  const app = createApp(service);
  return { app, service };
}

function normalizeTraceEvents(result: any): any[] {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.events)) return result.events;
  return [];
}

describe('security review regressions', () => {
  it('auditor 只读：工作流写请求全部 403', async () => {
    const { app } = await setup();
    const auditor = 'u-auditor-li';
    const requests: Array<[string, string, unknown?]> = [
      ['POST', `${CASE_BASE}/notes`, { text: 'x' }],
      [
        'POST',
        `${CASE_BASE}/hypotheses`,
        { category: 'machine', statement: 'x' },
      ],
      ['POST', `${CASE_BASE}/advance`, {}],
      ['POST', `${CASE_BASE}/advance-to-gate`, {}],
      ['POST', `${CASE_BASE}/measurements`, { stepId: 'ns-oven', value: 240 }],
      ['POST', `${CASE_BASE}/probes/ns-def-spi/execute`, {}],
      ['POST', `${CASE_BASE}/pause`, {}],
      ['POST', `${CASE_BASE}/runs`, {}],
      ['PATCH', `${CASE_BASE}/scope`, {}],
      ['POST', `${CASE_BASE}/scope/submit`, {}],
      ['POST', `${CASE_BASE}/close`, {}],
    ];

    for (const [method, path, body] of requests) {
      const res = await call(app, method, path, { user: auditor, body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('范围外 QE（LIN）写 0318 全部 403', async () => {
    const { app } = await setup();
    const lin = 'u-lin-hao';
    const requests: Array<[string, string, unknown?]> = [
      ['POST', `${CASE_BASE}/notes`, { text: 'x' }],
      [
        'POST',
        `${CASE_BASE}/hypotheses`,
        { category: 'machine', statement: 'x' },
      ],
      ['POST', `${CASE_BASE}/measurements`, { stepId: 'ns-oven', value: 240 }],
      ['POST', `${CASE_BASE}/runs`, {}],
      ['POST', `${CASE_BASE}/advance`, {}],
    ];

    for (const [method, path, body] of requests) {
      const res = await call(app, method, path, { user: lin, body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it('范围内 QE 写笔记成功', async () => {
    const { app } = await setup();
    const res = await call(app, 'POST', `${CASE_BASE}/notes`, {
      user: 'u-chen-siyuan',
      body: { text: '回归测试笔记' },
    });
    expect(res.status).toBe(200);
  });

  it('维护端点角色门：AUDITOR 全部 403，QE expire-due 200', async () => {
    const { app } = await setup();
    const auditor = 'u-auditor-li';
    const qe = 'u-chen-siyuan';
    const maintenancePaths = [
      '/api/quality/expire-due',
      '/api/quality/sla/run',
      '/api/quality/notifications/dispatch',
      '/api/quality/maintenance/cleanup',
    ];

    for (const path of maintenancePaths) {
      const res = await call(app, 'POST', path, { user: auditor, body: {} });
      expect(res.status, path).toBe(403);
    }

    const qeRes = await call(app, 'POST', '/api/quality/expire-due', {
      user: qe,
      body: {},
    });
    expect(qeRes.status).toBe(200);
  });

  it('dataScopeSchema 拒绝空范围并接受有效范围', () => {
    expect(dataScopeSchema.safeParse({}).success).toBe(false);
    expect(dataScopeSchema.safeParse({ allowAll: false }).success).toBe(false);
    expect(dataScopeSchema.safeParse({ factories: [] }).success).toBe(false);

    expect(dataScopeSchema.safeParse({ allowAll: true }).success).toBe(true);
    expect(
      dataScopeSchema.safeParse({ factories: ['苏州二厂'] }).success,
    ).toBe(true);
  });

  it('parseCookieHeader 遇到畸形百分号编码不抛错', () => {
    expect(() => parseCookieHeader('a=%E0%A4%A; b=ok')).not.toThrow();
    expect(parseCookieHeader('a=%E0%A4%A; b=ok').b).toBe('ok');
  });

  it('生产 resolveDeployConfig 强制 SSO issuer 与 audience', () => {
    const prodEnv = {
      NODE_ENV: 'production',
      QUALISLEUTH_POLICY_FILE: 'C:/policies/x.json',
      SOURCE_HUB_MODE: 'http',
      SOURCE_HUB_BASE_URL: 'http://hub.internal:9911',
    };

    const authNoIssuer = {
      mode: 'sso',
      sso: {
        jwksUrl: 'https://idp.example.test/jwks.json',
        audience: 'qualisleuth-api',
      },
    } satisfies AuthConfig;

    const authNoAudience = {
      mode: 'sso',
      sso: {
        jwksUrl: 'https://idp.example.test/jwks.json',
        issuer: 'https://idp.example.test',
      },
    } satisfies AuthConfig;

    const authComplete = {
      mode: 'sso',
      sso: {
        jwksUrl: 'https://idp.example.test/jwks.json',
        issuer: 'https://idp.example.test',
        audience: 'qualisleuth-api',
      },
    } satisfies AuthConfig;

    const run = (auth: AuthConfig) => resolveDeployConfig(prodEnv, auth);

    expect(() => run(authNoIssuer)).toThrow(/QUALISLEUTH_SSO_ISSUER/);
    expect(() => run(authNoAudience)).toThrow(/QUALISLEUTH_SSO_AUDIENCE/);
    expect(() => run(authComplete)).not.toThrow();
  });

  it('GET sources/health 每项 note 含演示快照', async () => {
    const { app } = await setup();
    const res = await call(app, 'GET', '/api/quality/sources/health', {
      user: 'u-chen-siyuan',
    });
    expect(res.status).toBe(200);
    const items = res.json?.data;
    expect(Array.isArray(items)).toBe(true);
    for (const item of items) {
      expect(String(item?.note ?? '')).toContain('演示快照');
    }
  });

  it('caseVisibleTo 缓存缺失时回查 DB 且受限账号不放行', async () => {
    const { service } = await setup();
    const visibilityCache = (
      service as unknown as { caseVisibility: Map<string, unknown> }
    ).caseVisibility;
    visibilityCache.delete(CASE_ID);

    const linTrace = await service.exportTrace(
      undefined,
      DEMO_USERS['u-lin-hao'],
    );
    const linEvents = normalizeTraceEvents(linTrace);
    expect(linEvents.some((event) => event?.caseId === CASE_ID)).toBe(false);

    const qeTrace = await service.exportTrace(
      undefined,
      DEMO_USERS['u-chen-siyuan'],
    );
    const qeEvents = normalizeTraceEvents(qeTrace);
    expect(qeEvents.some((event) => event?.caseId === CASE_ID)).toBe(true);
  });
});
