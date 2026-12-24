/**
 * src/server/index.ts
 *
 * P0-8 Host API 服务入口：Hono REST + SSE + SQLite 投影 + JSONL Trace。
 * 运行：npm run server（默认 http://127.0.0.1:8787，数据目录 ./data）。
 *
 * 环境变量：
 * - PORT / HOST / QUALISLEUTH_DATA_DIR
 * - QUALISLEUTH_AUTH_MODE=demo|sso（sso 优先 QUALISLEUTH_SSO_JWKS_URL / PUBLIC_KEY → RS256/ES256；
 *   仅本地测试兼容 QUALISLEUTH_SSO_SECRET → HS256；禁用演示登录与默认账号回落）
 * - SOURCE_HUB_MODE=demo|http（http 需 SOURCE_HUB_BASE_URL，可选 SOURCE_HUB_TOKEN / SOURCE_HUB_TIMEOUT_MS）
 * - NOTIFY_WEBHOOK_URL（可选，外部通知投递；NOTIFY_WEBHOOK_TOKEN / NOTIFY_WEBHOOK_SECRET）
 * - QUALISLEUTH_CHROME_PATH（可选，服务端 PDF 渲染使用的 Chrome / Chromium）
 * - QUALISLEUTH_SWEEP_MS（默认 2000：超时扫描 + SLA 到期前提醒 + 通知投递 + 跨进程同步；≤0 关闭周期扫描）
 */
import { serve } from '@hono/node-server';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createApp } from './app';
import { resolveAuthConfig } from './auth';
import { describeDeployConfig, resolveDeployConfig } from './deploy-config';
import { loadRunPolicySnapshot } from './policy-config';
import { createNotificationChannelFromEnv } from './notifications';
import { resolvePiRuntimeConfig } from './pi-investigation';
import { createSourceHubFromEnv } from './source-hub-http';
import { createDemoPolicy } from '../quality/harness/run-policy';
import { QualityWorkflowService } from './workflow-service';
import { RemoteTraceStorage, createRemoteLeaseLocker } from '../quality/trace/remote-trace-storage';

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const hostname = process.env.HOST ?? '127.0.0.1';
  const dataDir = resolve(process.env.QUALISLEUTH_DATA_DIR ?? resolve(process.cwd(), 'data'));
  await mkdir(dataDir, { recursive: true });

  // 生产守卫：生产模式必须 sso + 非对称密钥；否则直接抛错拒绝启动（不带病上线）。
  const auth = resolveAuthConfig(process.env);
  const deploy = resolveDeployConfig(process.env, auth);
  const policy = deploy.policyFile ? loadRunPolicySnapshot(deploy.policyFile) : createDemoPolicy();
  const sourceHubSelection = createSourceHubFromEnv(process.env);
  const notificationChannel = createNotificationChannelFromEnv(process.env);
  const piRuntime = resolvePiRuntimeConfig(process.env);
  const staticDir = resolve(process.env.QUALISLEUTH_WEB_DIST ?? resolve(process.cwd(), 'web/dist'));
  const staticEnabled = existsSync(join(staticDir, 'index.html'));

  // 多主机部署：TRACE_WRITER_URL 指向外部 Trace 单写者服务，Trace 与案件命令锁都走 Writer 租约。
  const traceWriterUrl = process.env.TRACE_WRITER_URL?.trim() || undefined;
  const traceWriterToken = process.env.TRACE_WRITER_TOKEN?.trim() || undefined;
  const writerClientId = process.env.TRACE_WRITER_CLIENT_ID?.trim() || `host-${process.pid}`;
  const remoteTraceStorage = traceWriterUrl
    ? new RemoteTraceStorage({
        baseUrl: traceWriterUrl,
        ...(traceWriterToken ? { token: traceWriterToken } : {}),
        clientId: writerClientId,
      })
    : null;
  const remoteLocker = traceWriterUrl
    ? createRemoteLeaseLocker({
        baseUrl: traceWriterUrl,
        ...(traceWriterToken ? { token: traceWriterToken } : {}),
        clientId: writerClientId,
      })
    : null;

  const service = await QualityWorkflowService.create({
    dbPath: resolve(dataDir, 'qualisleuth.sqlite'),
    tracePath: remoteTraceStorage ? null : resolve(dataDir, 'trace.jsonl'),
    ...(remoteTraceStorage ? { traceStorage: remoteTraceStorage } : {}),
    ...(remoteLocker ? { caseLock: remoteLocker.withCaseLock } : {}),
    sourceHub: sourceHubSelection.sourceHub,
    policy,
    notificationChannel,
    // 生产默认空库启动，不自动灌入演示种子；本地开发 / 测试保持自动重放演示案件。
    seed: deploy.seedDemoData,
    ...(piRuntime ? { piRuntime } : {}),
  });
  const boot = await service.getAppData();
  console.log(
    `[api] 已加载 ${boot.caseOrder.length} 个案件，${boot.approvals.filter((item) => item.status === 'pending').length} 项待审批；Trace 末 seq=${await service.trace.getLastSeq()}`,
  );
  console.log(`[api] ${describeDeployConfig(deploy, auth, policy.policyId)}；Web 静态目录：${staticEnabled ? staticDir : '未提供（仅 API；开发可用 Vite 5173）'}`);
  console.log(
    `[api] Source Hub：${sourceHubSelection.mode}${sourceHubSelection.baseUrl ? `（${sourceHubSelection.baseUrl}）` : '（确定性演示数据）'}；提醒通道：${notificationChannel ? `webhook（${notificationChannel.name}）` : 'sse-only'}；Pi Runtime：${piRuntime ? `${piRuntime.providerId}/${piRuntime.modelId}（${piRuntime.generated ? '自动生成 agent 目录' : '外部 agent 目录'}）` : '未配置（/pi/investigate 返回 503）'}；Trace：${traceWriterUrl ? `远程单写者（${traceWriterUrl}）` : '本地 JSONL + 文件锁'}`,
  );

  const app = createApp(service, {
    auth,
    demoReset: deploy.demoResetEnabled,
    maxBodyBytes: deploy.maxBodyBytes,
    deployMode: deploy.deployMode,
    ...(staticEnabled ? { staticDir } : {}),
  });
  const sweepEnv = Number(process.env.QUALISLEUTH_SWEEP_MS ?? 2000);
  const sweepMs = Number.isFinite(sweepEnv) ? sweepEnv : 2000;
  let timer: ReturnType<typeof setInterval> | undefined;
  if (sweepMs > 0) {
    let sweepTicks = 0;
    let sweeping = false;
    timer = setInterval(() => {
      if (sweeping) return;
      sweeping = true;
      sweepTicks += 1;
      void (async () => {
        try {
          await service.expireDue();
          await service.processSla();
          await service.deliverNotifications();
          await service.refreshExternal();
          if (sweepTicks % 30 === 0) await service.cleanupExpired();
        } catch (error) {
          console.error('[sweep] 超时 / SLA / 通知投递 / 跨进程同步扫描失败：', error);
        } finally {
          sweeping = false;
        }
      })();
    }, sweepMs);
  }

  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log(`[api] QualiSleuth API 已启动：http://${hostname}:${info.port}`);
    console.log(`[api] 数据目录：${dataDir}（SQLite 投影 + trace.jsonl 哈希链 Trace）`);
  });

  const shutdown = (): void => {
    if (timer) clearInterval(timer);
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('[api] 启动失败：', error);
  process.exit(1);
});
