import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app';
import { DEMO_USERS } from '../src/server/auth';
import {
  PI_DEFAULT_API,
  PI_DEFAULT_PROVIDER,
  preparePiRuntimeConfig,
  resolvePiRuntimeConfig,
  type PiRuntimeConfig,
} from '../src/server/pi-investigation';
import { QualityWorkflowService } from '../src/server/workflow-service';
import { MutableClock, T0 } from './helpers';

const QE = 'u-chen-siyuan';
const LIN = 'u-lin-hao';

const tempDirs: string[] = [];
const servers: Server[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
});

interface MockModelRequest {
  url: string;
  authorization: string | undefined;
  body: {
    model?: string;
    stream?: boolean;
    messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown }>;
    tools?: Array<{ type?: string; function?: { name?: string } }>;
  };
}

interface ScriptedTurn {
  /** 返回本轮助手消息（toolCall 或最终文本）。 */
  respond: (request: MockModelRequest, index: number) => { toolName?: string; args?: unknown; text?: string };
}

function startMockModelServer(script: ScriptedTurn[]): Promise<{ baseUrl: string; requests: MockModelRequest[] }> {
  const requests: MockModelRequest[] = [];
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: MockModelRequest['body'] = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockModelRequest['body'];
      } catch {
        body = {};
      }
      const captured: MockModelRequest = {
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      };
      requests.push(captured);
      const turn = script[Math.min(requests.length - 1, script.length - 1)]!;
      const reply = turn.respond(captured, requests.length - 1);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const base = {
        id: `chatcmpl-mock-${requests.length}`,
        object: 'chat.completion.chunk',
        created: 1_800_000_000,
        model: body.model ?? 'mock-investigator',
      };
      if (reply.toolName) {
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: `call_mock_${requests.length}`,
                    type: 'function',
                    function: { name: reply.toolName, arguments: JSON.stringify(reply.args ?? {}) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        send({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 } });
      } else {
        const text = reply.text ?? '完成调查。';
        // 分两段流式输出，验证 text_delta 拼接与最终消息提取。
        const middle = Math.max(1, Math.floor(text.length / 2));
        send({
          ...base,
          choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, middle) }, finish_reason: null }],
        });
        send({
          ...base,
          choices: [{ index: 0, delta: { content: text.slice(middle) }, finish_reason: null }],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        send({ ...base, choices: [], usage: { prompt_tokens: 180, completion_tokens: 24, total_tokens: 204 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve({ baseUrl: `http://127.0.0.1:${address.port}/v1`, requests });
      }
    });
  });
}

describe('C1 Pi Runtime 真实模型接入：配置解析 / models.json 生成 / 真实 SDK 端到端（本地 OpenAI 兼容 Mock 模型）', () => {
  it('resolvePiRuntimeConfig：未配置返回 null；缺项抛错；环境变量生成配置使用 $VAR 引用密钥；外部 agent 目录模式', async () => {
    expect(resolvePiRuntimeConfig({})).toBeNull();
    expect(() =>
      resolvePiRuntimeConfig({ QUALISLEUTH_PI_BASE_URL: 'https://llm.example.test/v1', QUALISLEUTH_PI_MODEL: 'm' }),
    ).toThrow(/QUALISLEUTH_PI_API_KEY/);

    const fromEnv = resolvePiRuntimeConfig({
      QUALISLEUTH_PI_BASE_URL: 'https://llm.example.test/v1',
      QUALISLEUTH_PI_MODEL: 'deepseek-chat',
      QUALISLEUTH_PI_API_KEY: 'super-secret-key-123',
      QUALISLEUTH_PI_TIMEOUT_MS: '45000',
    });
    expect(fromEnv).toMatchObject({
      providerId: PI_DEFAULT_PROVIDER,
      modelId: 'deepseek-chat',
      api: PI_DEFAULT_API,
      baseUrl: 'https://llm.example.test/v1',
      apiKeyRef: '$QUALISLEUTH_PI_API_KEY',
      generated: true,
      timeoutMs: 45000,
    });
    expect(fromEnv?.agentDir).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-pi-cfg-'));
    tempDirs.push(dir);
    const prepared = await preparePiRuntimeConfig(fromEnv!, dir);
    expect(prepared.agentDir).toBe(dir);
    const modelsText = readFileSync(join(dir, 'models.json'), 'utf8');
    expect(modelsText).toContain('"apiKey": "$QUALISLEUTH_PI_API_KEY"');
    expect(modelsText).not.toContain('super-secret-key-123');
    const models = JSON.parse(modelsText) as {
      providers: Record<string, { baseUrl: string; api: string; apiKey: string; models: Array<{ id: string }> }>;
    };
    expect(models.providers[PI_DEFAULT_PROVIDER]).toMatchObject({
      baseUrl: 'https://llm.example.test/v1',
      api: 'openai-completions',
      apiKey: '$QUALISLEUTH_PI_API_KEY',
      models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
    });
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
      defaultProvider: string;
      defaultModel: string;
    };
    expect(settings).toEqual({ defaultProvider: PI_DEFAULT_PROVIDER, defaultModel: 'deepseek-chat' });

    // 引用其他环境变量名（避免复制密钥）：models.json 写 $OPENAI_API_KEY，不落明文
    const indirect = resolvePiRuntimeConfig({
      QUALISLEUTH_PI_BASE_URL: 'https://llm.example.test/v1',
      QUALISLEUTH_PI_MODEL: 'm2',
      QUALISLEUTH_PI_API_KEY_ENV: 'MY_LLM_KEY',
      MY_LLM_KEY: 'indirect-secret-xyz',
    });
    expect(indirect?.apiKeyRef).toBe('$MY_LLM_KEY');
    const dir2 = join(dir, 'indirect');
    await preparePiRuntimeConfig(indirect!, dir2);
    expect(readFileSync(join(dir2, 'models.json'), 'utf8')).not.toContain('indirect-secret-xyz');

    // 外部 Pi agent 目录：不生成文件，直接使用
    const external = resolvePiRuntimeConfig({ QUALISLEUTH_PI_AGENT_DIR: 'C:/pi-agent-existing' });
    expect(external).toMatchObject({ generated: false, agentDir: 'C:/pi-agent-existing' });
    expect(await preparePiRuntimeConfig(external!, dir)).toBe(external);

    // 程序化显式配置（无 apiKeyRef）用于本地测试：写入明文 key 到临时目录
    const explicit: PiRuntimeConfig = {
      providerId: 'mock',
      modelId: 'mock-model',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'literal-test-key',
      generated: true,
    };
    const dir3 = join(dir, 'explicit');
    await preparePiRuntimeConfig(explicit, dir3);
    expect(readFileSync(join(dir3, 'models.json'), 'utf8')).toContain('"apiKey": "literal-test-key"');
  });

  it('服务未配置 Pi Runtime：/api/health 标注未配置，POST /pi/investigate 返回 503 PI_RUNTIME_NOT_CONFIGURED；其它案件接口不受影响', async () => {
    const service = await QualityWorkflowService.create({ dbPath: ':memory:', tracePath: null });
    const app: Hono = createApp(service);
    const health = await app.request('/api/health', { headers: { 'x-demo-user': QE } });
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { data: { piRuntime: { configured: boolean } } };
    expect(healthJson.data.piRuntime.configured).toBe(false);

    const call = await app.request('/api/quality/cases/QE-2025-0318/pi/investigate', {
      method: 'POST',
      headers: { 'x-demo-user': QE, 'content-type': 'application/json' },
      body: JSON.stringify({ task: '检查 SPI 数据' }),
    });
    expect(call.status).toBe(503);
    const error = (await call.json()) as { error: { code: string; message: string } };
    expect(error.error.code).toBe('PI_RUNTIME_NOT_CONFIGURED');
    expect(error.error.message).toContain('QUALISLEUTH_PI_BASE_URL');
  });

  it('真实 Pi SDK + 本地 OpenAI 兼容 Mock 模型端到端：越权工具参数被 Host 拒绝 → 合法 SPI 探针经 ToolProxy 登记 EV → 模型归纳最终结论并写入时间线 / Trace', async () => {
    const mock = await startMockModelServer([
      {
        // 第 1 轮：模型故意用范围外产线调用 SPI 工具 → Host 数据范围门禁必须拒绝
        respond: () => ({
          toolName: 'spi_get_thickness',
          args: { line: 'SMT 99 线', range: '11/14-11/17' },
        }),
      },
      {
        // 第 2 轮：模型看到拒绝结果后改用合法产线 → Host 放行并登记 Evidence
        respond: () => ({
          toolName: 'spi_get_thickness',
          args: { line: 'SMT 03 线', range: '11/14-11/17' },
        }),
      },
      {
        // 第 3 轮：模型基于工具返回的脱敏摘要与 Evidence 引用给出最终结论
        respond: () => ({
          text: '已登记 SPI 锡厚证据 EV-023：Cpk 1.42 在控；H1 仍需炉温复测确认，未对范围外产线取证。',
        }),
      },
    ]);

    // 环境变量方式（与生产 QUALISLEUTH_PI_* 一致）；models.json 只保存 $QUALISLEUTH_PI_API_KEY 引用
    setEnv('PI_OFFLINE', '1');
    setEnv('QUALISLEUTH_PI_BASE_URL', mock.baseUrl);
    setEnv('QUALISLEUTH_PI_MODEL', 'mock-investigator');
    setEnv('QUALISLEUTH_PI_API_KEY', 'mock-key-in-env');
    setEnv('QUALISLEUTH_PI_TIMEOUT_MS', '30000');
    const piRuntime = resolvePiRuntimeConfig(process.env);
    expect(piRuntime).toMatchObject({ generated: true, providerId: PI_DEFAULT_PROVIDER, modelId: 'mock-investigator' });

    const dir = mkdtempSync(join(tmpdir(), 'qualisleuth-pi-e2e-'));
    tempDirs.push(dir);
    const clock = new MutableClock(T0);
    const service = await QualityWorkflowService.create({
      dbPath: ':memory:',
      tracePath: null,
      now: clock.now,
      piRuntime,
      piAgentDir: join(dir, 'pi-agent'),
    });
    expect(service.piRuntimeInfo()).toMatchObject({
      configured: true,
      mode: 'generated',
      provider: PI_DEFAULT_PROVIDER,
      model: 'mock-investigator',
    });
    expect(readFileSync(join(dir, 'pi-agent', 'models.json'), 'utf8')).toContain('"apiKey": "$QUALISLEUTH_PI_API_KEY"');

    const app = createApp(service);
    const qe = DEMO_USERS[QE]!;
    const caseId = 'QE-2025-0318';

    // 运行前校验：S2 待审批（未进入 S4）→ 409 GATE_BLOCKED；范围外身份 → 403
    const beforeScope = await app.request(`/api/quality/cases/${caseId}/pi/investigate`, {
      method: 'POST',
      headers: { 'x-demo-user': QE, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(beforeScope.status).toBe(409);
    expect(((await beforeScope.json()) as { error: { code: string } }).error.code).toBe('GATE_BLOCKED');

    // 批准范围审批并进入 S4（沿用种子 0318 真实 Harness 流程）
    const scopeDecision = await service.decideApproval(
      'APR-0318-SCP-01',
      qe,
      { decision: 'approved', comment: '范围确认，同意启动只读 Pi 调查。' },
      'pi-e2e-scope',
    );
    expect(scopeDecision.data.case.stage).toBe('hypothesis_generation');
    const s4 = await service.continueRun(caseId, qe);
    expect(s4.data.case.stage).toBe('hypothesis_testing');

    const evidenceBefore = Object.keys((await service.harness.getCase(caseId)).evidence).length;

    // 范围外身份调用 → 403（读路径数据范围，不触发模型）
    const outOfScope = await app.request(`/api/quality/cases/${caseId}/pi/investigate`, {
      method: 'POST',
      headers: { 'x-demo-user': LIN, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(outOfScope.status).toBe(403);
    expect(mock.requests).toHaveLength(0);

    // 合法调用：真实 Pi SDK 会话 → Mock 模型 → Host ToolProxy → Trace / Evidence
    const response = await app.request(`/api/quality/cases/${caseId}/pi/investigate`, {
      method: 'POST',
      headers: { 'x-demo-user': QE, 'content-type': 'application/json' },
      body: JSON.stringify({ task: '验证 H1：先确认越权产线被拒绝，再检索 SPI 锡厚证据。' }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        runId: string;
        status: string;
        finalMessage: string;
        usage: { tokensK: number; turns: number };
        model: string;
        toolCalls: Array<{
          toolId: string;
          params: string;
          decision: string | null;
          outcome: string;
          reasonCode: string | null;
          evidenceIds: string[];
        }>;
        evidenceIds: string[];
        case: { timeline: Array<{ meta: string; title: string; code?: string; result?: string; evidenceIds?: string[] }> };
      };
    };
    const result = body.data;
    expect(result.status).toBe('completed');
    expect(result.model).toBe(`${PI_DEFAULT_PROVIDER}/mock-investigator`);
    expect(result.finalMessage).toContain('EV-023');
    expect(result.finalMessage).toContain('H1 仍需炉温复测确认');
    expect(result.usage.turns).toBe(3);
    expect(result.usage.tokensK).toBeGreaterThan(0);
    expect(result.toolCalls).toHaveLength(2);

    const [deniedCall, allowedCall] = result.toolCalls;
    expect(deniedCall).toMatchObject({
      toolId: 'spi.get_thickness',
      decision: 'deny',
      outcome: 'denied',
      evidenceIds: [],
    });
    expect(deniedCall!.params).toContain('SMT 99 线');
    expect(deniedCall!.reasonCode).toBeTruthy();
    expect(allowedCall).toMatchObject({
      toolId: 'spi.get_thickness',
      decision: 'allow',
      outcome: 'ok',
      evidenceIds: ['EV-023'],
      reasonCode: 'ALLOWED_READ_ONLY',
    });
    expect(result.evidenceIds).toEqual(['EV-023']);

    // 证据只增加 1 条（越权调用未登记证据）；Evidence 记录来自真实 ToolProxy 草稿
    const after = await service.harness.getCase(caseId);
    expect(Object.keys(after.evidence).length).toBe(evidenceBefore + 1);
    expect(after.evidence['EV-023']).toMatchObject({ kind: 'inspection', status: 'verified' });
    expect(after.evidence['EV-023']!.provenance.system).toBe('检验记录');

    // Trace 中真实写入工具门禁与证据登记事件（requestId 带 Pi 请求标识，供审计）
    const trace = await service.trace.readCase(caseId);
    const piToolEvents = trace.filter((event) => event.type === 'tool_requested' && event.actor.name === 'Pi Runtime');
    expect(piToolEvents).toHaveLength(2);
    expect(trace.some((event) => event.type === 'tool_decision' && event.payload?.reasonCode && event.payload?.decision === 'deny')).toBe(true);
    expect(
      trace.some(
        (event) =>
          event.type === 'evidence_registered' &&
          (event.payload?.evidence as { id?: string } | undefined)?.id === 'EV-023',
      ),
    ).toBe(true);

    // 时间线写入 Pi 调查运行摘要
    const timeline = result.case.timeline.filter((item) => item.meta === 'Pi 调查运行');
    expect(timeline).toHaveLength(1);
    expect(timeline[0]!.code).toContain('mock-investigator');
    expect(timeline[0]!.evidenceIds).toEqual(['EV-023']);
    expect(timeline[0]!.result).toContain('EV-023');

    // Mock 模型侧验证：3 次模型请求；携带 Bearer 密钥、只注册 Host 授权的只读工具（无内置 bash/read/write）
    expect(mock.requests).toHaveLength(3);
    for (const request of mock.requests) {
      expect(request.url).toBe('/v1/chat/completions');
      expect(request.authorization).toBe('Bearer mock-key-in-env');
      const toolNames = (request.body.tools ?? []).map((tool) => tool.function?.name).sort();
      expect(toolNames).toEqual([
        'equipment_query_logs',
        'knowledge_search_similar',
        'lab_cross_section',
        'mes_query_lots',
        'spc_get_profile',
        'spi_get_thickness',
        'xray_inspect_joints',
      ]);
    }
    // 第 2 次请求携带第 1 次被拒绝的工具结果（模型据此改参数）
    const secondToolMessage = (mock.requests[1]!.body.messages ?? []).find((message) => message.role === 'tool');
    expect(secondToolMessage).toBeTruthy();
    expect(String(secondToolMessage!.content)).toContain('SMT 99');
    expect(String(secondToolMessage!.content)).toContain('超出已确认调查范围');
    // 第 3 次请求携带成功工具结果（含 EV-023 引用），最终文本由模型返回
    const thirdToolMessages = (mock.requests[2]!.body.messages ?? []).filter((message) => message.role === 'tool');
    expect(thirdToolMessages).toHaveLength(2);
    expect(String(thirdToolMessages[1]!.content)).toContain('EV-023');

    // /api/health 认证后暴露 Pi 配置摘要（不含密钥）
    const health = await app.request('/api/health', { headers: { 'x-demo-user': QE } });
    const healthText = await health.text();
    expect(healthText).toContain('"configured":true');
    expect(healthText).toContain('mock-investigator');
    expect(healthText).not.toContain('mock-key-in-env');

    // 任务长度校验
    const invalidTask = await app.request(`/api/quality/cases/${caseId}/pi/investigate`, {
      method: 'POST',
      headers: { 'x-demo-user': QE, 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'x'.repeat(1001) }),
    });
    expect(invalidTask.status).toBe(400);
  }, 60_000);
});
