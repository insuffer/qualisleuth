# 04 · 数据模型与 API 契约（草案）

> 版本：0.6（评审后 v2 + P0-8 接线 + 后续完善第二轮 + AB / C 批次 + 试点 V3 单签简化 + 调查要点透明化 + 生产上线加固）· 2026-12-23  
> 类型源文件（P0 核心，权威）：`shared/quality-contract.ts`（SCHEMA_VERSION = 2）  
> 原型视图类型：`web/src/types.ts`（由 `src/server/view-mappers.ts` 从 core 投影映射，并经 `web/src/api.ts` 消费）  
> 生产落点：`src/server/app.ts`（REST + SSE）、`src/server/workflow-service.ts`、`src/quality/*`

本文件定义前端原型与未来 Hono API / SQLite / JSONL Trace 之间的契约边界。原则：**领域状态由 Host 裁决；UI 通过 hydrate + 事件流订阅获得投影；所有写操作显式、幂等、可审计。**

> **与已落地核心 v2 的对齐说明（`shared/quality-contract.ts` 为准）**
> - `SCHEMA_VERSION = 2`；`TraceEvent` 包含 `schemaVersion`、`prevHash`、`contentHash`（sha256 哈希链），由 `TraceStore` 分配 `seq / id / occurredAt`；新增事件类型 `approval_signed`（多签中间态）与 `scope_updated`。
> - **Principal**：人工命令不再接受 `{role,name}`，而是 `{ userId, displayName, roles, dataScope }`；`Actor` 增加可选 `id` 与 `roles` 快照。`RoleCode = qe | quality_supervisor | quality_lead | process_engineer | equipment_engineer | customer_quality | auditor`。
> - **结构化 ScopeInfo**：`factories / lines / products / equipmentIds / lotIds / timeWindow{from,to,timezone} / batches / units / customerRisk('unknown'|'no_shipment'|'shipped'|'customer_affected') / confirmed / exclusions / summary`；`scope_updated` 不得设置 `confirmed=true`，且待 scope 审批期间禁止修改草稿。
> - **Approval v2**：`requestedBy / target(type,version,contentHash,hypothesisId?,actionIds?) / requiredApproverGroups / requireSeparateApprover / signatures[] / resubmits? / calendarId? / initialDurationSec(业务时段秒) / reasonCode?`；对象绑定：scope=草稿哈希、root_cause=`hypothesisBindingHash`、actions=actionPlan 版本+哈希+actionIds、report=`reportVersion + reportHash`。`approval_decided` payload 增加 `reasonCode?` 与 `signature?`；`approval_signed` payload `{ approvalId, signature }`；`expired` 只能由 `actor.role='system'` 写入，其他决定必须由带 `id` 的人工账号签名 / 决定。
> - **审批责任矩阵（试点默认 `POL-SMT-PILOT-V3`，2026-12-23 简化）**：scope = `['qe','quality_supervisor']`（允许同人）；root_cause = `['quality_lead']`（四眼）；actions = `['quality_lead']`（四眼；`approvalPolicy.actionCountersignEnabled = false` 关闭按 actionPlan 类别追加的 `process_engineer` / `equipment_engineer` 会签组，每类审批 1 人通过即可）；report = `['quality_lead','customer_quality']`（四眼）。`actionCountersignEnabled` 缺省视为开启，显式设为 `true` 可恢复 actions 按措施类别追加会签组（多签引擎与 `approval_signed` 保留）。
> - **审批 TTL**：`approvalTtl[kind][priority]` 为业务时段秒数，按 `businessCalendar`（默认 `CN-SUZHOU-PILOT-8H`：UTC+8、周一至周五 09:00–12:00 / 13:00–18:00、节假日表可配）计算绝对 `expiresAt` 并写入 `calendarId`。不再使用旧的 `approvalTtlSec` 固定秒数。
> - **重提**：必须创建新 `Approval`（新 ID）并设置 `resubmits` 指向上一个 returned / rejected / expired 同类型审批单；旧单状态与签名保留；核心自动关联最近一张未通过的同类型审批单。
> - **报告**：`report_drafted` payload `{ version, contentHash, citationCheck }`（`contentHash = sha256(content)`，`citationCheck` 必须为 `passed` 才能发起 / 批准 report 审批）；`CaseProjection` 增加 `ownerUserId / reportVersion / reportHash / reportCitationCheck`。
> - **RunPolicySnapshot v2**：`approvalTtl / businessCalendar / approvalPolicy / probePolicy / freshnessPolicy / retryBackoffMs`；`toolTimeoutSec` 为单次工具调用**总 deadline**（含重试）；`createDemoPolicy()` 的数值为已确认试点配置，生产必须显式覆盖。
> - **审批 ID**：生产核心生成 `APR-{案件短码}-{SCP|RC|ACT|RPT}-{nn}`（如 `APR-0318-SCP-01`）；重提新单沿用该格式递增，旧格式 `APR-0318-01` 仅存在于 Web 原型种子。
> - `evidence_registered / hypothesis_created / hypothesis_updated / fact_updated` payload 携带完整对象；`approval_requested` payload 携带完整 `Approval`。`run_completed` 的 `completed` 需 report 审批绑定当前报告哈希且 `citationCheck=passed`；`unlocated` 需 root_cause 审批已决定（approved / expired）且无 confirmed 假设。
> - **撤回证据**：历史审批的 `evidenceIds` 可保留已撤回证据快照；新 Hypothesis / Fact / 新审批只能引用当前有效证据；`verified` 事实至少需一条 `verified` 证据。
> - **探针与新鲜度**：`probePolicy.ovenRetest` 规则按 `oven × zone × recipe` 匹配并带 `policyVersion / calibratedBy / calibratedAt / msaRef`；`freshnessPolicy[sourceSystem] = { maxAgeMinutes: number|null, maxFutureSkewSec }`，未配置来源直接拒绝，超龄证据 `stale`，未来数据 `RESULT_TIME_INVALID`。

> **P0-8 已实现 API 对齐（2026-12-22；以 `src/server/app.ts` 为准）**
> - 基础路径：`/api/quality/*`（业务）与 `/api/auth/*`、`/api/health`（平台）。统一成功响应 `{ data, meta? }`，错误 `{ error: { code, message, details? } }`（映射见 `src/server/errors.ts`）。
> - 认证：演示 SSO `POST /api/auth/demo-login { userId }` 签发 HttpOnly Cookie `ql_demo_user`；API 调用可传 `X-Demo-User`。服务端只从 `src/server/auth.ts` 用户目录解析角色与 `dataScope`；未认证时回落到默认演示账号 `u-chen-siyuan`（生产由 QualiRoot SSO 替换并移除回落）。
> - Web 使用 `GET /api/quality/bootstrap`（返回 `{ data: AppData, user, users, policy, serverNow, lastSeq, sourceHealth, managedCaseIds }`）hydrate；SSE 使用全局 `GET /api/quality/stream?afterSeq=` 与按案 `GET /api/quality/cases/:caseId/events?afterSeq=`（`Last-Event-ID` 续订），事件 `hello / trace / case / ping / reset`；`trace` 事件 `id` = Harness seq，`case` 事件为 `{ case, approvals }` 完整投影。
> - **Web 视图补充（2026-12-23）**：`InvestigationCase.actionPlan?` 从 `workflow_meta.actionPlan` 投影（S6 生成措施草稿后存在，含 `version` 与 `actions[{ id, category('quality'|'process'|'equipment'|'other'), description, owner, dueAt }]`），供工作台 / 人工审批 / 案件列表展示「Agent 处置办法」；`policy.approvalPolicy.actionCountersignEnabled?` 随策略返回（试点 V3 为 `false`），Web 按 `policy.approvalPolicy.eligibleRolesByKind` 动态渲染「审批身份路径」。`actionPlan` 属于只读展示投影，审批绑定仍以核心 `Approval.target.contentHash` 为准。
> - 已实现的主要端点：`GET /api/quality/cases`、`POST /api/quality/cases`（需 `Idempotency-Key`）、`GET /api/quality/cases/:caseId`、`GET /api/quality/cases/:caseId/trace?afterSeq=&types=&q=&limit=`、`POST /api/quality/cases/:caseId/notes`、`POST /api/quality/cases/:caseId/hypotheses`、`POST /api/quality/cases/:caseId/close`、`POST /api/quality/cases/:caseId/runs`（`{ mode: 'continue' }`：S3→S4 开始验证 / S6 发起措施审批）、`POST /api/quality/cases/:caseId/pause|resume`、`POST /api/quality/runs/:runId/pause|resume`、`POST /api/quality/cases/:caseId/probes/:stepId/execute`、`POST /api/quality/cases/:caseId/measurements`、`POST /api/quality/cases/:caseId/recompute`、`GET /api/quality/approvals?status=`、`POST /api/quality/approvals/:approvalId/decision`（需 `Idempotency-Key`）、`POST /api/quality/approvals/:approvalId/resubmit`、`POST /api/quality/expire-due`、`GET /api/quality/cases/:caseId/report`、`GET /api/quality/sources/health`、`GET /api/quality/trace/export?caseId=`、`POST /api/quality/demo/reset`（仅演示）。
> - 幂等：`Idempotency-Key` 持久化在 SQLite `idempotency_keys`（`principal_id + route + key`，24h），相同请求体返回持久化响应，不同请求体返回 `409 IDEMPOTENCY_CONFLICT`；同案写命令由 Harness `withCaseLock` 串行化。
> - 审批 ID：`APR-{案件短码}-{SCP|RC|ACT|RPT}-{nn}`，按类型分别递增；种子重放阶段为 0312/0309 的引导审批使用固定 ID（`APR-0312-RC-01`、`APR-0309-RC-01`、`APR-0309-ACT-01`）。
> - 报告审批后置：actions 批准后服务端自动 `advanceStage(reporting)` → `recordReportDraft(v1.0, citationCheck=passed)` → `requestApproval(report)`；report 批准后 `completeRun(completed, reportVersion=v1.0)`；root_cause 批准时若候选假设状态为 supported 则 `updateHypothesis(confirmed)` + `advanceStage(actions, { rootCauseEvaluation: 8 条规则全通过 })`，否则 `completeRun(unlocated)`。
> - 与草案的差异：`POST /runs` 当前只接受 `{ mode: 'continue' }`（不保存 Pi session）；`POST /probes/:stepId/execute` 的演示探针由服务端工作流直接调用 `Harness.executeTool`（参数由种子 / `probeContext` / 策略构造，尚未由 Pi Runtime 生成）；`GET /cases` 等所有读路径与 SSE 已按 `Principal.dataScope` 过滤（见下方 AB 批次）；通知投递当前为 Webhook + SSE（尚未接 SMTP / IM）；多主机 Trace 单写者 / 共享事件总线尚未实现。
> - 持久化实际表：`cases`、`approvals`、`case_projections`、`workflow_meta`、`trace_index`、`idempotency_keys`、`notifications`、`report_versions` 与 `meta`（知识库 / 案件顺序 / 静态只读 Trace / seeded 时间）；`data/trace.jsonl` 仍是事实源，重启时校验哈希链并恢复。

> **后续完善（第二轮）契约与端点增量（2026-12-22；以当前 `src/server/*` 与 `shared/quality-contract.ts` 为准）**
> - **契约增量（`SCHEMA_VERSION` 仍为 2）**：`Evidence.dedupeKey?: string`；`TRACE_EVENT_TYPES` 新增 `evidence_reused`（审计事件，fold 不改变投影字段）；`RunPolicySnapshot.approvalReminderMinutes: number[]`（默认 `[30, 5]`，旧策略快照 parse 自动补默认值）。
> - **新建案件 S0→S2 / 范围草稿**：`PATCH /api/quality/cases/:caseId/scope`（body 为结构化 `ScopeInfo`，`batches` 必须等于 `lotIds.length`，不得 `confirmed=true`，账号数据范围校验；待审批 / 已确认 → 409）；`POST /api/quality/cases/:caseId/advance`（`{ to?: 'fact_finding' | 'scope' }`，仅支持 S0→S1 与 S1→S2，带守卫证据 `intakeIdentified / keyFactsTraceable`）；`POST /api/quality/cases/:caseId/scope/submit`（201；需至少 1 个 `lotId`、阶段 S2、无 pending；创建绑定草稿哈希的 scope 审批）。`ScopeInfo` 视图新增 `structured?: { factories, lines, products, equipmentIds, lotIds, timeWindow, batches, units, customerRisk, confirmed, exclusions, summary }`。
> - **证据去重**：`POST /probes/:stepId/execute` 经 `Harness.executeTool` 登记草稿时计算 `dedupeKey = sha256({ toolId, params, queryId, contentHash })`；命中当前有效证据 → 写 `evidence_reused`（payload `{ evidenceId, dedupeKey, toolId, queryId }`）并复用编号；`ExecuteReadOnlyToolResult.reusedEvidenceIds` 返回复用列表；已撤回证据不参与复用。
> - **SLA 提醒**：Host 每 2s（`QUALISLEUTH_SWEEP_MS`）执行 `expireDue()` → `processSla()` → `refreshExternal()`；`notifications` 行 `kind = reminder_30m | reminder_5m`、`due_at = expiresAt - N 分钟`、`UNIQUE(approval_id, kind)`；SSE 事件 `notification` payload 为 `{ id, caseId, caseTitle, approvalId, approvalKind, title, kind, minutesBefore, dueAt, createdAt, expiresAt, remainingSeconds, message }`；`GET /api/quality/notifications?caseId=`、`POST /api/quality/sla/run`（返回 `{ created, notifications }`）。
> - **报告版本与导出**：`report_versions (case_id, version) PK, content, content_hash, citation_check, status(pending_signoff|signed), created_at, updated_at, signed_at, signed_approval_id`；`GET /api/quality/cases/:caseId/report` 返回 `{ caseId, caseTitle, caseStatus, stage, managed, version, content, contentHash, citationCheck, status, approval, versions[] }`；`GET /api/quality/cases/:caseId/reports/:version/export?format=md|html|json` 返回原始正文（非 `{data}` 包装），附带 `Content-Disposition: inline` 与 `X-Report-Watermark: draft|none`；不存在版本 404。
> - **生产 SSO**：`QUALISLEUTH_AUTH_MODE=sso` + `QUALISLEUTH_SSO_SECRET`（≥16 字节）时仅接受 `Authorization: Bearer <HS256 JWT>`（claims：`sub / name / roles[] / dataScope / exp / iat? / iss?`）；`/api/auth/me` 返回 `authMode: "sso"`、`users: []`；未认证 / 无效 / 过期 → 401 `UNAUTHENTICATED`；`POST /api/auth/demo-login` → 404；默认 `demo` 模式行为不变。
> - **单机多进程**：JSONL Trace 追加与读取由 `<trace.jsonl>.lock` 文件锁串行化并在锁内校验 / 重载磁盘完整哈希链；Harness 在 `crossProcessLockDir`（默认 `<traceDir>/locks`）按 case 加文件锁；`refreshExternal()` 读取其他进程新事件并通过 SSE 广播 `trace` / `case`；`TraceStore` 磁盘行数少于内存视为截断（`SEQ_GAP` fail closed）。
> - **HttpSourceHub**：`SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`（可选 `SOURCE_HUB_TOKEN`、`SOURCE_HUB_TIMEOUT_MS`）；请求 `POST /tools/{toolId}/execute`、响应接受 `SourceHubToolResult` 或 `{ data }` 包装。
> - **Pi Runtime Bridge**：`container/agent-runner/src/quality/pi-runtime-bridge.ts`（不改变 REST 契约；供 Runner 进程集成使用）。

> **AB 批次契约与端点增量（2026-12-22；以当前 `src/server/*` 与 `web/src/types.ts` 为准）**
> - **A1 通用探针模板**：`NextStep.probeContext?: { line?, oven?, zone?, recipe?, targetHypothesisId? }`（可选，旧数据兼容）；`POST /runs`（`mode: continue`）在 S3→S4 且 `nextSteps` 为空时生成 3 条模板探针：`ns-def-spi`（auto，登记过程证据；`cpk >= spiCpkMin` 反驳目标假设 / 否则支持）、`ns-def-oven`（field，目标为主假设，规则取 `policy.probePolicy.ovenRetest[0]`）、`ns-def-history`（auto，参考材料）；`POST /probes/:stepId/execute` 的炉温 / 相似案例使用 `probeContext` 回退默认值；`confirmed` 假设仅对**已定义** `verificationProbe` 的假设要求对应探针 done。
> - **A2 读路径 / SSE 数据范围**：`GET /bootstrap`、`GET /cases`、`GET /cases/:id`（403）、`GET /cases/:id/trace`（403）、`GET /approvals?status=&mine=1`、`GET /notifications?caseId=`（403）、`GET /trace/export?caseId=`（403）、`GET /cases/:id/report`（403）、`GET /cases/:id/reports/:version/export`（403）、`POST /cases/:id/recompute` 以及 SSE 订阅 / 重放均按 `Principal.dataScope` 过滤；除 `/api/health`、`/api/auth/*` 外，所有 `/api/quality/*` 路由先认证（sso 模式无 Token → 401）。
> - **A3/A4 通知投递 + 清理**：`notifications` 增列 `channel, delivery_status(pending|sent|failed), attempts, last_error, sent_at, next_attempt_at`（旧库自动迁移）；`processSla()` 写入收件人快照 `recipients[]` 与 channel / status（配置 `NOTIFY_WEBHOOK_URL` 时 `channel='webhook' / pending`，否则 `sse / sent`）；`POST /api/quality/notifications/dispatch` 与后台扫描调用 `deliverNotifications()`（2xx → sent；429 / 5xx / 网络 / 超时重试最多 3 次，退避 30s / 120s；其他 4xx 立即 failed）；`POST /api/quality/maintenance/cleanup`（删除 `expires_at < now` 幂等键与 `created_at < now-30d` 且非 pending 通知）；周期任务每 30 轮执行一次；`QUALISLEUTH_SWEEP_MS <= 0` 关闭周期任务。
> - **B5 服务端 PDF**：`GET /api/quality/cases/:caseId/reports/:version/export?format=pdf` → `application/pdf`、`Content-Disposition: inline; filename="<caseId>-8D-<version>.pdf"`、`X-Report-Watermark: draft|none`；由 `src/server/report-pdf.ts`（`playwright-core` + 本机 Chrome / Chromium / Edge，`QUALISLEUTH_CHROME_PATH` 或自动探测）渲染 A4 PDF，页脚页码；草稿带横幅 + 斜向水印，已签核无水印；无浏览器 → 503 `PDF_RENDERER_UNAVAILABLE`，渲染失败 → 500 `PDF_RENDER_FAILED`；结果按 `caseId|version|contentHash|draft|signed` 内存缓存。
> - **B6 SSO RS256 / ES256 + JWKS**：`sso` 模式优先 `QUALISLEUTH_SSO_JWKS_URL` 或 `QUALISLEUTH_SSO_PUBLIC_KEY`（RS256 / ES256；`QUALISLEUTH_SSO_ALGORITHMS` 默认 `RS256,ES256`；`ISSUER` / `AUDIENCE` 校验；未知 `kid` 立即刷新 JWKS）；`QUALISLEUTH_SSO_SECRET`（HS256）仅兼容；claims 映射 `sub→userId / name→displayName / roles / dataScope（或 data_scope）` 并经 `principalSchema` 严格校验；`bootstrap.users = []`。
> - **B7 CI**：`npm run ci`（typecheck + test + build + `npm audit --audit-level=high`）、`.github/workflows/ci.yml`。

> **C 批次契约与端点增量（2026-12-22；以当前 `src/server/*` 为准）**
> - **C1 Pi Runtime**：`POST /api/quality/cases/:caseId/pi/investigate`（body `{ task? }`，≤1000 字）仅 S4、无待审批 / 暂停、数据范围内可用；以真实 `createPiRuntimeBridge` + 模型会话运行，模型只能调用 4 个只读工具（`spi.get_thickness` / `spc.get_profile` / `knowledge.search_similar` / `mes.query_lots`，Pi 工具名清洗为 `spi_get_thickness` 等）；每次工具调用经 `Harness.executeTool`，工具事件 / Evidence 入 Trace；返回 `{ runId, status, errorCode?, finalMessage, usage, model, toolCalls[], evidenceIds[], case, approvals }`；错误 503 `PI_RUNTIME_NOT_CONFIGURED` / 409 `GATE_BLOCKED`·`PI_RUN_IN_PROGRESS` / 403 / 400。`GET /api/health` 返回 `piRuntime { configured, mode, provider, model, api, baseUrl }`（不含密钥）。配置：`QUALISLEUTH_PI_AGENT_DIR` 或 `QUALISLEUTH_PI_BASE_URL` + `QUALISLEUTH_PI_MODEL` + `QUALISLEUTH_PI_API_KEY`（或 `QUALISLEUTH_PI_API_KEY_ENV`）；生成的 `<data>/pi-agent/models.json` 中 `apiKey` 只写 `$QUALISLEUTH_PI_API_KEY` / `$<KEY_ENV>`，`settings.json` 设置默认 provider / model。
> - **C2 SSO OIDC 登录**：`GET /api/auth/sso/login`（302 到 `QUALISLEUTH_SSO_AUTHORIZE_URL`，`response_type=code / client_id / redirect_uri / scope / state`，HttpOnly `ql_sso_state` 600s）→ `GET /api/auth/sso/callback`（state 双提交 + HMAC + 过期校验 → `POST QUALISLEUTH_SSO_TOKEN_URL` 授权码换 `id_token` → 既有 JWKS / 公钥验签 → HttpOnly `ql_sso_session` 不透明会话 Cookie，默认 `SqliteSsoSessionStore` 共享 SQLite 会话 TTL 默认 28800s（单进程测试可注入内存 `SsoSessionStore`）；state HMAC 需 `QUALISLEUTH_SSO_STATE_SECRET`（或显式 client_secret，禁止固定回退） → 302 站内 `postLoginRedirect`）；sso 模式 `resolvePrincipalFromHeaders` 先 `Authorization: Bearer` 后 `Cookie: ql_sso_session`；`POST /api/auth/logout` 销毁会话并清 Cookie；错误 404 `SSO_OIDC_NOT_CONFIGURED`、400 `SSO_STATE_INVALID`、401 `SSO_LOGIN_FAILED` / `SSO_TOKEN_INVALID`、502 `SSO_TOKEN_EXCHANGE_FAILED`；OIDC 时 `aud` 未配置默认 `clientId`。
> - **C3 参考 Source Hub 网关**（`npm run source-hub`，默认 9911）：`GET /health`（免认证）、`GET /tools`、`POST /tools/:toolId/execute`（Bearer `SOURCE_HUB_GATEWAY_TOKEN`，`{ toolId?, params, caseId?, runId?, requestId? }` → `{ data: SourceHubToolResult }` + `X-Request-Id`；400 / 401 / 404 `TOOL_NOT_FOUND` / 502 `UPSTREAM_FAILED`·`UPSTREAM_CONTRACT_INVALID`）。
> - **C4 通知通道**：`NOTIFY_CHANNEL=webhook|smtp|wecom|dingtalk|feishu|sse|none`；`NOTIFY_SMTP_*`（host / port / secure / user / pass / from / recipientDomain / timeoutMs）；`NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER`（或 `NOTIFY_<WECOM|DINGTALK|FEISHU>_WEBHOOK_URL` / `_SECRET`）；Outbox 行 `channel` 记录实际通道（`webhook` / `smtp` / `wecom` / `dingtalk` / `feishu`）。
> - **C5 多主机 Trace 单写者**（`npm run trace-writer`，默认 8790）：`POST /leases { key, clientId?, ttlMs? }`、`DELETE /leases/:leaseId`、`GET /lines`、`POST /append { leaseId, line }`、`GET /health`；Host 设 `TRACE_WRITER_URL`（+ `TRACE_WRITER_TOKEN` / `TRACE_WRITER_CLIENT_ID`）时 Trace 使用 `RemoteTraceStorage`，Harness 案件命令使用 `RemoteLeaseLocker`（`case:<caseId>` 租约），`refreshExternal()` 轮询同步。
> - **自动推进到下一人工门禁**（「继续调查」默认自动模式）：`POST /api/quality/cases/:caseId/advance-to-gate`，body `{ resume?: boolean }`；服务端 `advanceToNextGate` 依次调用既有 Harness 命令（手动暂停且 `resume=true` 先恢复；S0→S1→S2；S2 提交范围审批；S3 进入 S4；S4 按信息增益执行 auto 探针，遇 field 探针停止；S6 生成措施审批），在待审批 / field 录入 / 范围草稿待填 / S5·S7 人工处理 / 暂停 / 终态 / 错误时停止；响应 `{ performed[], stopReason, message, pendingFieldStep, case, approvals }`。`stopReason`: `pending_approval｜field_input｜scope_edit_required｜human_review｜completed｜unlocated｜closed｜paused｜blocked｜no_action`。前端「自动 / 逐步」开关（`localStorage` 键 `qualisleuth.runMode`，默认自动）决定「继续调查」走批量接口还是原有单步逻辑。

## 1. 实体关系

```mermaid
erDiagram
  CASE ||--o{ RUN : "has"
  CASE ||--o{ EVIDENCE : "owns"
  CASE ||--o{ HYPOTHESIS : "owns"
  CASE ||--o{ FACT : "owns"
  CASE ||--o{ APPROVAL : "requires"
  CASE ||--o{ TRACE_EVENT : "audited by"
  RUN ||--o{ TRACE_EVENT : "emits"
  HYPOTHESIS }o--o{ EVIDENCE : "supports / refutes"
  FACT }o--o{ EVIDENCE : "cites"
  APPROVAL }o--o{ EVIDENCE : "references"
  RUN ||--o{ TOOL_CALL : "requests"
  TOOL_CALL ||--o| EVIDENCE : "produces"
  CASE ||--o{ REPORT_VERSION : "publishes"
```

## 2. 核心契约摘要

完整类型见 `web/src/types.ts`，此处列出生产契约必须保留的字段与不变量。

### 2.1 InvestigationCase

```ts
type InvestigationStage =
  | 'intake' | 'fact_finding' | 'scope' | 'hypothesis_generation'
  | 'hypothesis_testing' | 'root_cause_review' | 'actions' | 'reporting';

type CaseStatus = 'active' | 'waiting_human' | 'unlocated' | 'completed' | 'cancelled';

interface InvestigationCase {
  id: string;                 // 稳定 Case ID：QE-2025-0318
  issueId?: string;           // 关联异常单 / NCR
  title: string;
  priority: 'P0' | 'P1' | 'P2' | 'P3';
  stage: InvestigationStage;
  status: CaseStatus;
  factory: string;
  line: string;
  product: string;
  defect: string;
  owner: string;
  runId: string;              // 最近 / 当前 Run
  paused: boolean;            // Run 级暂停标记（原型简化）
  conclusion: Conclusion;     // 置信度仅提示，不是放行依据
  facts: CaseFact[];
  hypotheses: Hypothesis[];
  evidence: Evidence[];
  withdrawnEvidence?: Evidence[];
  scope: ScopeInfo;
  nextSteps: NextStep[];
  budget: RunBudget;
  archived?: boolean;         // 原型演示档案只读
}
```

**不变量**

- 一个 Case 同一时刻最多一个 `active` Run；`cancelled`、`completed` 为终态（unlocated 可人工补充验证后另开 Run，由后续实现定义）。
- `stage` 只能由合法转移改变；`status = completed` 仅当 S7 报告签核通过；`unlocated` 仅当根因裁定批准但候选不满足证据规则。
- 所有 `evidenceIds / supportingEvidenceIds / refutingEvidenceIds` 在写入时必须存在于当前 Case；撤回证据进入 `withdrawnEvidence`，不得被新假设引用为支持 / 反驳。
- 结论卡文本不是事实源；事实只存在于 `facts` 且必须绑定 Evidence。

### 2.2 Evidence

```ts
type EvidenceStatus = 'observed' | 'verified' | 'disputed' | 'stale' | 'unavailable' | 'withdrawn';

interface SourceProvenance {
  system: string;
  sourceId: string;
  queryId: string;
  recordIds: string[];
  observedAt: string;   // ISO 8601
  asOf?: string;        // 数据截止口径
  units?: string;
  timezone?: string;
  sampleSize?: string;
}

interface Evidence {
  id: string;           // EV-014
  caseId: string;
  kind: 'batch' | 'inspection' | 'process_param' | 'spc' | 'material' | 'ncr' | 'document' | 'human_validation';
  claim: string;
  detail?: string;
  payloadPreview?: Array<{ field: string; value: string }>;
  provenance: SourceProvenance;
  status: EvidenceStatus;
  limitations: string[];
  freshness?: string;
}
```

- 历史案例等参考材料使用 `status: 'observed'`（原型），触发源工具在结果中标注 `trustLevel: 'reference-only'`；生产可增加 `trustLevel` 枚举字段，但不得伪装为 `verified` 根因证据。
- 人工验证（`kind: 'human_validation'`）必须可归因到人（`actor` / `provenance.sourceId`）。
- 写入时若缺少 `queryId / observedAt / sourceId`，结果可登记为 `observed` 但必须在 `limitations` 中显式写明缺口；**不得由模型补齐**。

### 2.3 Hypothesis 与事实

```ts
type HypothesisStatus = 'open' | 'supported' | 'refuted' | 'inconclusive' | 'confirmed';
type HypothesisCategory = 'man' | 'machine' | 'material' | 'method' | 'measurement' | 'environment' | 'change' | 'other';

interface Hypothesis {
  id: string;                 // H1
  caseId: string;
  category: HypothesisCategory;
  statement: string;
  supportingEvidenceIds: string[];
  refutingEvidenceIds: string[];
  missingEvidence: string[];
  verificationProbe?: {
    toolIds: string[];
    description: string;
    humanRequired: boolean;
    status?: 'planned' | 'done';
    resultNote?: string;
  };
  status: HypothesisStatus;
  confidence?: number;        // 仅排序提示，不用于自动确认
  supersedes?: string;        // 修订版本指向被取代的旧假设 ID
  note?: string;
  updatedAtLabel?: string;
}

interface CaseFact {
  id: string;                 // F-01
  claim: string;
  evidenceIds: string[];
  status: EvidenceStatus;
}
```

- 状态语义：`open` 待验证；`supported` 有支持证据但未经人工确认；`refuted` 被反驳 / 已排除；`inconclusive` 证据不足；`confirmed` 已由授权人确认根因。
- `confidence` 变化不改变状态；`confirmed` 只能由 `approval_decided` 触发的领域命令产生。
- 旧假设不物理删除；修订用新 ID + `supersedes`。

### 2.4 Approval

```ts
type ApprovalKind = 'scope' | 'root_cause' | 'actions' | 'report';
type ApprovalStatus = 'pending' | 'approved' | 'returned' | 'rejected' | 'expired';

interface Approval {
  id: string;                 // APR-0318-01
  caseId: string;
  kind: ApprovalKind;
  title: string;
  summary: string;
  details?: string;
  impact?: string;
  risk?: string;
  evidenceIds: string[];
  requestedAt: string;
  expiresAt: string;
  initialDurationSec: number; // 重提时重置有效期使用
  status: ApprovalStatus;
  comment?: string;           // 审批意见（必填）
  decidedAt?: string;
  decidedBy?: string;
}
```

**审批生命规则**

| 事件 | 前置状态 | 结果 | 副作用 |
| --- | --- | --- | --- |
| 创建审批 | 阶段出口守卫满足且无 pending | `pending` + 固化有效期 | `approval_requested`；Run 暂停（可配置） |
| 批准 `scope` | pending + 人工有权限 + 意见非空 | `approved` | 范围 `confirmed = true`；S2→S3；解锁探针 |
| 批准 `root_cause`（候选为 supported） | 同上 | `approved` + Hx `confirmed` | S5→S6；不执行任何措施 |
| 批准 `root_cause`（候选非 supported） | 同上 | `approved` + Case `unlocated` | 不进入 S6；保留全部证据与反证 |
| 批准 `actions` | 同上 | `approved` | S6→S7；登记草稿；自动装配 8D 并创建 `report` 审批；写工具保持关闭 |
| 批准 `report` | 同上 | `approved` + Case `completed` | `run_completed`；不自动写回 QMS / 知识库 |
| 退回 / 拒绝 | pending + 意见非空 | `returned` / `rejected`；Case `waiting_human` | 阶段不变，可重提 |
| 超时 | pending 且 `now > expiresAt` | `expired`；Case `waiting_human` | 由系统 actor 写入，fail-closed |
| 重新提交 | returned / rejected / expired 且案件未关闭 / 结案 / 未定位 | **新审批单** `pending`（新 `id`），`resubmits` 指向旧单；旧单状态 / 意见 / 签名保留；新单按当前时间重算 TTL | `approval_requested`（新 Approval） |
| 关闭案件 | 任意非终态 | 关联 pending → `expired`（案件关闭） | `case_closed`，记录保留 |

> **P0-8 编排说明**：核心 `Harness.decideApproval` 只写审批决定 / 签名（scope 批准由 fold 置 `scope.confirmed=true`），不自动迁移阶段；`src/server/workflow-service.ts` 在审批变为 `approved` 后按 kind 依次调用 Harness 命令（scope→S3；root_cause→确认假设 + S6 或 unlocated；actions→S7 + 报告草稿 + report 审批；report→结案）。多签未满时只记录 `approval_signed` 与会签进度；试点 V3 的 `scope / root_cause / actions / report` 均为单组审批，第一人签名即通过并写 `approval_decided`（无中间 `approval_signed`）。人审不得由前端直接修改 `expiresAt` / `status`。

## 3. Trace 事件目录

所有事件信封：

```ts
interface TraceEvent {
  id: string;             // TR-31
  seq: number;            // 全局单调递增（按存储流）；或改造为按 case 单调 + globalSeq，二选一需固定
  caseId: string;
  runId: string;
  type: string;
  occurredAt: string;     // ISO 8601，服务端时钟
  actor: { role: 'agent' | 'human' | 'harness' | 'system'; name: string };
  stage?: InvestigationStage;
  summary: string;
  payload?: Record<string, unknown>;   // 已脱敏
  evidenceIds?: string[];
  hypothesisIds?: string[];
}
```

> 原型 `seq` 为全局单调（主案件从 1 开始，后续案件继续累加），因此主案件初始为 1–18，新增事件从 19 起；生产建议同时保留 `globalSeq`（审计流顺序）与 `caseSeq`（案件内连续），或按案件独立事件流。当前原型 UI 以全局 seq 展示。

| type | 生产方 | 触发 | 关键 payload |
| --- | --- | --- | --- |
| `case_created` | 人工 / 系统 | 创建案件 | `issueId?`, `priority`, `factory`, `line` |
| `context_assembled` | Harness | 装配 Guide / 事实 / 假设 / 工具目录 | `guide`, `writeTools`, `trustBoundary` |
| `run_started` | Harness | 创建或恢复 Run | 预算快照、模型、策略版本 |
| `stage_changed` | Harness | 守卫通过后的阶段迁移 | `from`, `to`, `guard` |
| `tool_requested` | Agent | Pi 请求工具 | `toolId`, `params`, `risk` |
| `tool_decision` | Harness / PreToolUse | 权限裁决 | `decision`, `toolId`, `policy` |
| `tool_result` | Source Hub | 工具返回（成功 / 部分成功 / 失败） | `status`, `latencyMs`, `logsHash`, `errorType?` |
| `evidence_registered` | Harness | 证据入账 | `evidenceId`, `sourceSystem`, `status`, `kind?` |
| `evidence_withdrawn` | Harness / 人工 | 来源冲突等撤回 | `evidenceId`, `reason` |
| `fact_updated` | Harness | 新增或更新事实 | `factId`, `status`, `evidenceIds?` |
| `hypothesis_created` | Agent / 人工 | 生成或人工添加假设 | `hypothesisId`, `category`, `status`, `missingEvidence?` |
| `hypothesis_updated` | Harness / 人工 | 证据关系或状态变化 | `hypothesisId`, `status`, `addedSupporting?`, `addedRefuting?`, `confidence?` |
| `approval_requested` | Harness | 需要人审 | `approvalId`, `kind`, `resubmitted?` |
| `approval_decided` | 人工 / 系统超时策略 | 审批决定 | `approvalId`, `kind`, `decision`, `comment?` |
| `human_note_added` | 人工 | 补充信息 | `text`, `effect: 'context-only'`, `gateBypass: false` |
| `report_drafted` | Agent / Harness | 装配报告草稿 | `version`, `sections`, `citationCheck` |
| `run_paused` / `run_resumed` | Harness / 人工 | 暂停 / 恢复 | `reason?`, `approvalId?` |
| `run_completed` | Harness | 结案或未定位 | `reportVersion?`, `outcome?`, `status?` |
| `run_failed` | Harness | 不可恢复失败 | `errorCode`, `recoverable`, `lastGoodSeq` |
| `case_closed` | 人工 | 关闭案件 | `status: 'cancelled'`, `pendingApprovalsVoided` |

**生产事件补充要求**：`schemaVersion` 必须写入每个事件；原始响应只存内容哈希 / 对象存储 key；事件发布到 SSE 时使用同一个 `seq` 作为游标。

## 4. REST API（Hono，草案）

Base path：`/api/quality`。统一响应包：`{ data, meta? }`；错误见 §6。

### 4.1 案件与工作台

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/bootstrap` | 一次返回 `{ data, user, users, policy, serverNow, lastSeq, sourceHealth, managedCaseIds }`；`data` 按 `Principal.dataScope` 过滤；`sso` 模式下 `users = []` |
| `GET` | `/cases?q=&status=` | 案件列表（**已实现**：按 `Principal.dataScope` 过滤；`q` 匹配编号 / 标题 / 产线 / 产品 / 负责人；`status` 过滤） |
| `POST` | `/cases` | 创建案件（S0）；返回 Case 与首个 Run；需 `Idempotency-Key`；创建人数据范围必须覆盖案件工厂 / 产线 / 产品 |
| `GET` | `/cases/:caseId` | 工作台主数据：Case 投影 + 当前 Run + 当前 pending 审批 + 下一步建议 + 最近结论；范围外 → **403 `FORBIDDEN`** |
| `GET` | `/cases/:caseId/trace?afterSeq=&types=&q=&limit=` | 事件流分页查询（只增）；范围外 403 |
| `POST` | `/cases/:caseId/notes` | 人工补充信息；只写上下文，不绕过门禁 |
| `POST` | `/cases/:caseId/hypotheses` | 人工添加假设（open 状态） |
| `POST` | `/cases/:caseId/close` | 关闭案件；使 pending 审批失效 |
| `PATCH` | `/cases/:caseId/scope` | 保存结构化范围草稿（`factories / lines / products / equipment / lotIds / batches / units / windowStart / windowEnd / exclusions / summary`）；`batches === lotIds.length`、账号数据范围校验、禁止 `confirmed=true`；待审批 / 已确认 → 409 |
| `POST` | `/cases/:caseId/advance` | 推进 `{ to? }`：S0→S1（`intakeIdentified`）、S1→S2（`keyFactsTraceable`）；其他阶段 409 |
| `POST` | `/cases/:caseId/advance-to-gate` | 自动推进到下一人工门禁（「继续调查」自动模式）：body `{ resume?: boolean }`；返回 `performed[] / stopReason / message / pendingFieldStep / case / approvals`；每一步仍走 Harness 守卫并写入 Trace / SSE；403 / 409 `CASE_READ_ONLY` / 404 |
| `POST` | `/cases/:caseId/scope/submit` | 绑定范围草稿哈希发起 scope 审批（`lotIds.length ≥ 1`、仅 S2；返回 201） |
| `POST` | `/cases/:caseId/runs` | 启动 / 继续 Run（`mode: continue | resume`）；Harness 校验阶段守卫与 pending 审批；S3→S4 且无 `nextSteps` 时生成 3 条通用模板探针（`probeContext` + 策略规则） |
| `POST` | `/cases/:caseId/pause`、`/cases/:caseId/resume` | 按案件暂停 / 恢复 Run（内部按当前 runId 解析） |
| `POST` | `/runs/:runId/pause` | 暂停 Run（不冻结审批时钟） |
| `POST` | `/runs/:runId/resume` | 恢复 Run |
| `POST` | `/runs/:runId/cancel` | 取消 Run（可选；案件关闭走 `/cases/:id/close`） |
| `POST` | `/expire-due` | 触发一次超时扫描（system actor 写 `approval_decided(expired)`，fail-closed） |
| `POST` | `/demo/reset` | 演示模式：清空数据库与 Trace 并重新重放种子 |

`GET /cases/:caseId` 响应示意：

```json
{
  "data": {
    "case": {
      "id": "QE-2025-0318",
      "title": "ECU-A21 主板 BGA 虚焊率异常升高",
      "priority": "P1",
      "stage": "scope",
      "status": "active",
      "owner": "陈思远",
      "paused": false,
      "runId": "RUN-0318-03",
      "conclusion": { "confidence": "中", "text": "…", "updatedAtLabel": "2 分钟前" },
      "scope": { "batches": 9, "units": 1240, "confirmed": false },
      "budget": { "maxWallClockMin": 45, "maxToolCalls": 24, "toolCallsUsed": 7, "maxTokensK": 180, "tokensUsedK": 42 }
    },
    "pendingApproval": {
      "id": "APR-0318-01",
      "kind": "scope",
      "title": "审批调查范围",
      "expiresAt": "2026-12-22T15:20:00.000Z",
      "remainingSeconds": 13330,
      "status": "pending"
    },
    "evidence": { "total": 21, "withdrawn": ["EV-018"] },
    "hypotheses": { "total": 5, "byStatus": { "supported": 1, "open": 2, "inconclusive": 1, "refuted": 1 } }
  },
  "meta": { "asOf": "2026-12-22T11:58:00.000Z", "lastSeq": 18 }
}
```

> **服务端时间**：倒计时以服务端返回的 `remainingSeconds` + `serverNow` 计算，避免客户端时钟漂移；超时由服务端裁决。

### 4.2 证据与探测

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/cases/:caseId/evidence/:evidenceId` | 证据详情：来源、queryId、记录 ID、限制、关联假设 |
| `POST` | `/cases/:caseId/probes/:stepId/execute` | 执行自动只读探针 / 登记外部验证：S3 自动先迁移 S4；经 `Harness.executeTool` 走真实 ToolProxy + Source Hub（Guide / DataScope / 已确认 Scope / 新鲜度 / 预算）；`nextSteps[].probeContext` 提供默认参数；SPI 探针按 `cpk >= spiCpkMin` 支持 / 反驳目标假设；参考材料强制 `observed` |
| `POST` | `/cases/:caseId/measurements` | 录入现场复测结果：`{ stepId, value, unit?, measuredBy?, measuredAt?, instrument?, hypothesisId? }`；按策略规则 `ovenRetest[0]`（炉型 × 温区 × 配方，版本化）判定 supports / inconclusive / refutes，登记 `human_validation` Evidence（provenance 记录操作者与策略版本）并更新假设 / 进入 S5 |
| `POST` | `/cases/:caseId/recompute` | 重新计算 / 返回当前案件投影与审批（按数据范围过滤） |
| `POST` | `/cases/:caseId/pi/investigate` | **C1** Pi Runtime 真实模型调查（仅 S4、只读取证；body `{ task? }`）；模型工具调用经 `Harness.executeTool` 登记 Evidence 并写入 Trace；返回 `finalMessage / usage / toolCalls / evidenceIds / case / approvals`；503 / 409 / 403 / 400 见上方 C 批次说明 |

现场复测请求：

```json
{
  "stepId": "ns-oven",
  "hypothesisId": "H1",
  "parameter": "zone5_peak_temp",
  "value": 237.6,
  "unit": "°C",
  "instrument": "9-point thermocouple (calibrated)",
  "measuredBy": "陈思远",
  "measuredAt": "2026-12-22T12:05:00+08:00"
}
```

服务端校验：`stepId` 属于当前 Case；阶段允许（范围已确认、无 pending 审批、未暂停）；值域 / 单位合理；写入人具备权限。判定阈值属于策略配置（原型演示：`< 240°C` 支持、`240.0–242.4°C` 灰区、`≥ 242.5°C` 反驳；**不得直接照搬为生产阈值**）。

### 4.3 审批

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/approvals?status=pending|decided|rejected|all&mine=1` | 审批中心列表：按 `Principal.dataScope` 过滤；`mine=1` 返回当前身份可处理的待审批 + 自己已签署 / 已决定的审批（可叠加 `status=pending` 只看待办）；pending 按 expiresAt 升序 |
| `POST` | `/approvals/:approvalId/decision` | 决定：`{ decision: 'approved'|'returned'|'rejected', comment, reasonCode? }`；必须带 `Idempotency-Key` |
| `POST` | `/approvals/:approvalId/resubmit` | 重新提交（returned/rejected/expired 且案件允许；创建新审批单并设置 `resubmits` 关联原单） |
| `GET` | `/notifications?caseId=` | SLA 提醒 Outbox 列表（含 `channel / deliveryStatus / attempts / lastError / sentAt / nextAttemptAt / recipients`）；范围外 `caseId` → 403 |
| `POST` | `/sla/run` | 手动触发一次 SLA 提醒扫描（服务端每 2s 自动执行）；外部通道启用时新通知 `pending`，仅 SSE 时 `channel=sse / sent` |
| `POST` | `/notifications/dispatch` | 投递待发送通知（后台扫描也会自动调用）；返回 `{ channel, attempted, sent, failed, scheduled, pending }` |
| `POST` | `/maintenance/cleanup` | 清理过期幂等键（`expires_at < now`）与 30 天前非 pending 通知；返回 `{ deletedIdempotencyKeys, deletedNotifications, cutoff }` |
| `GET` | `/api/auth/sso/login` | **C2** OIDC 授权码登录入口：302 到 IdP `authorizeUrl` 并设置 HttpOnly `ql_sso_state`（`Path=/api/auth/sso`，600s）；未配置 → 404 `SSO_OIDC_NOT_CONFIGURED` |
| `GET` | `/api/auth/sso/callback` | **C2** IdP 回调：校验 state → Token 端点换 `id_token` → 验签 → 302 `postLoginRedirect` + HttpOnly `ql_sso_session`；400 `SSO_STATE_INVALID` / 401 `SSO_LOGIN_FAILED`·`SSO_TOKEN_INVALID` / 502 `SSO_TOKEN_EXCHANGE_FAILED` |
| `POST` | `/api/auth/logout` | demo 清 Cookie；sso 销毁服务端会话并清除会话 / state Cookie |

- 服务端在写入前校验：审批仍 `pending`、未过期、操作者在审批责任矩阵中、`comment` 非空、案件未关闭 / 结案；
- 幂等：同一 `Idempotency-Key` + 相同请求体返回同一结果；不同请求体复用 key 返回 409；
- 过期审批的批准请求返回 `409 APPROVAL_EXPIRED`，并按策略写入一条 `approval_decided(expired)`（如尚未写入）。

### 4.4 报告与知识

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/cases/:caseId/report` | 报告视图：当前 8D D1–D4 版本（`version / content / contentHash / citationCheck / status / approval / versions[]`）；静态历史案件 `versions: []`、`content: null`；范围外 403 |
| `GET` | `/cases/:caseId/reports/:version/export?format=md\|html\|json\|pdf` | 导出报告：草稿带水印（`X-Report-Watermark: draft`、橙横幅、斜向水印），已签核 `none`；`pdf` 由服务端 `playwright-core` + 本机 Chrome 渲染为 A4（`Content-Type: application/pdf`，页脚页码，内存缓存），无渲染器 → 503 `PDF_RENDERER_UNAVAILABLE`，渲染失败 → 500 `PDF_RENDER_FAILED`；不存在版本 404、范围外 403 |
| `GET` | `/knowledge?q=&type=` | 已审核知识检索（参考材料） |
| `POST` | `/knowledge/:id/publish-requests` | 知识写回申请（P2；需人工审核） |

### 4.5 平台与可观测

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/sources/health` | Source Hub 各源健康、延迟、最近同步、工具清单（需认证） |
| `POST` | `/sources/health/refresh` | 触发健康检查（限频；设计稿） |
| `GET` | `/evaluation/report`（规划）→ 实现为 `GET /api/quality/evaluation` | 实时执行合成替代评测集并返回证据等级 / 用例 / 通过率（替代证据；非真实企业评测） |
| `GET` | `/audit/events?type=&q=&cursor=` | 访问与决策审计（由 Trace 投影，只读；当前由 `/cases/:id/trace` 与 `/trace/export` 提供） |
| `GET` | `/trace/export?caseId=` | 导出脱敏 Trace JSON；按当前身份 `dataScope` 过滤，带跨范围 `caseId` → 403 `FORBIDDEN` |

## 5. 事件推送（SSE）

`GET /api/quality/stream?afterSeq=0`（全局流，仅推送当前身份 `dataScope` 可见案件的事件）与 `GET /api/quality/cases/:caseId/events?afterSeq=18`（按案；范围外直接 403）。认证与 REST 相同（demo：Cookie / `X-Demo-User`；sso：Bearer Token）。

```text
event: hello
data: {"serverNow":"...","lastSeq":96,"afterSeq":18,"caseId":"QE-2025-0318"}

id: 19
event: trace
data: {"seq":19,"type":"approval_decided","occurredAt":"...","summary":"批准 APR-0318-SCP-01 · 审批调查范围","payload":{...}}

event: case
data: {"case":{...},"approvals":[...]}

event: notification
data: {"id":"NTF-...","caseId":"QE-2025-0318","kind":"reminder_30m","message":"…","channel":"webhook","deliveryStatus":"pending","recipients":[...]}

event: ping
data: {}
```

- 服务端事件：`hello`（服务端时间 / 末 seq / 游标回显）、`trace`（`id` = 全局 `seq`，支持 `Last-Event-ID` 续订）、`case`（`{ case, approvals }` 完整投影，客户端按案幂等替换）、`notification`（SLA 提醒 + 投递字段；客户端弹 toast）、`reset`（演示数据重置）、`ping`（10s 心跳）。
- 订阅者可见性：`publish` 按每个连接的 `Principal.dataScope` 过滤；重放 `webTraceAfter(afterSeq, caseId, principal)` 只返回可见案件事件；案级流在建立前 `assertCaseVisible`。
- 客户端先 bootstrap / `GET /cases/:id` hydrate，再用 `lastSeq` 续订；断线自动重连并携带 `Last-Event-ID` 或 `afterSeq`；若 `lastSeq > afterSeq` 重新 bootstrap 补齐投影。
- UI 合并策略：只接受 `seq = localMaxSeq + 1` 的事件；出现空洞则重新 hydrate；审批倒计时基于服务端 `expiresAt` / `remainingSeconds` 展示，到期与投递以服务端为准。

## 6. 错误模型与状态码

```ts
interface ApiError {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    traceId?: string;
  };
}
```

| HTTP | code | 场景 | 客户端处理 |
| --- | --- | --- | --- |
| 400 | `VALIDATION_FAILED` | 参数缺失 / schema 不合法 / 单位异常 | 字段级错误 |
| 401 | `UNAUTHENTICATED` | `sso` 模式缺少 / 无效 / 过期 Token；或 `sso` 配置缺失导致启动失败 | 跳转登录（demo 模式不出现） |
| 403 | `FORBIDDEN` | 角色 / 四眼 / 数据范围不足（读路径范围外同样 403） | 提示无权限，不显示操作入口 |
| 404 | `NOT_FOUND` | 案件、证据、审批、报告版本不存在；sso 模式下禁用演示登录 | 空态 / 返回列表 |
| 409 | `GATE_BLOCKED` | 阶段守卫不满足（如待审批时执行探针、暂停时继续、S3 无假设进入 S4） | 提示原因并定位审批 / 恢复入口 |
| 409 | `APPROVAL_EXPIRED` | 审批已超时（需先由超时策略落 expired 再重提） | 刷新为超时结果卡，提供重新提交 |
| 409 | `APPROVAL_ALREADY_DECIDED` | 已被他人处理 / 并发决定失败 | 刷新审批投影 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同 `Idempotency-Key` 不同请求体 | 提示刷新后重试 |
| 409 | `CONFLICT_SEQ` | `expectedSeq` 不匹配 / 并发写 | 重新 hydrate |
| 422 | `EVIDENCE_REF_INVALID` | 引用了不存在或不属于当前 Case 的证据（含已撤回证据） | 拒绝写入假设 / 事实 |
| 502 / 503 | `SOURCE_UNAVAILABLE` / `SOURCE_DEGRADED` | 源超时 / 降级 / 部分字段缺失 | 登记缺口，不解释为无异常，可重试只读 |
| 503 | `PDF_RENDERER_UNAVAILABLE` | PDF 导出时未找到 Chrome / Chromium / Edge 可执行文件 | 提示设置 `QUALISLEUTH_CHROME_PATH` 或改用 HTML / Markdown / JSON 导出 |
| 500 | `PDF_RENDER_FAILED` | 浏览器启动 / PDF 渲染异常 | 提示重试或改用 HTML 打印 |
| 429 | `BUDGET_EXHAUSTED` | 工具 / Token / 墙钟预算耗尽 | 暂停并保留结果，提示人工处理 |
| 500 | `INTERNAL_ERROR` | 未处理异常（fail closed；服务端日志记录） | 提示稍后重试 |

原型中的门禁拦截通过 toast + 高亮审批卡表达，对应生产 `409 GATE_BLOCKED` 的前端表现。

## 7. 持久化表设计（SQLite 投影 + JSONL Trace）

建议 SQLite 表（投影可重建，Trace 为事实源）：

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `cases` | `id PK, issue_id, title, priority, stage, status, owner, factory, line, product, defect, paused, current_run_id, conclusion_json, scope_json, created_at, updated_at, last_seq` | Case 当前投影 |
| `runs` | `id PK, case_id FK, status, budget_json, policy_snapshot_json, pi_session_ref, started_at, ended_at` | 每次受控执行 |
| `approvals` | `id PK, case_id FK, kind, title, summary, impact, risk, evidence_ids_json, status, requested_at, expires_at, initial_duration_sec, decided_at, decided_by, comment, idem_key` | 审批投影；`UNIQUE(case_id, idem_key)` |
| `evidence` | `id PK, case_id FK, kind, claim, detail, payload_ref, provenance_json, status, limitations_json, freshness, observed_at, withdrawn_at` | 证据账本（withdrawn 保留行） |
| `hypotheses` | `id PK, case_id FK, category, statement, supporting_ids_json, refuting_ids_json, missing_json, probe_json, status, confidence, supersedes, updated_at` | 假设账本投影 |
| `facts` | `id PK, case_id FK, claim, evidence_ids_json, status, updated_at` | 事实清单 |
| `trace_events` | `seq INTEGER PK, event_id UNIQUE, case_id, run_id, type, occurred_at, actor_json, stage, summary, payload_json, evidence_ids_json, hypothesis_ids_json, schema_version` | 由 JSONL 投影的查询索引；append-only |
| `report_versions`（已实现） | `(case_id, version) PK, content, content_hash, citation_check, status(pending_signoff\|signed), created_at, updated_at, signed_at, signed_approval_id` | 8D 草稿与签核；`GET /report` 与导出读取 |
| `notifications`（已实现） | `id PK, case_id, approval_id, kind, due_at, created_at, payload_json, channel, delivery_status(pending\|sent\|failed), attempts, last_error, sent_at, next_attempt_at, UNIQUE(approval_id, kind)` | SLA 提醒 Outbox（T-30m / T-5m 幂等）；Webhook 投递状态机；旧库自动 `ALTER TABLE` 补列 |
| `idempotency_keys`（已实现） | `(principal_id, route, key) PK, request_hash, response_json, created_at, expires_at` | 写接口持久化幂等（24h），`cleanupExpired` 清理过期行 |
| `cases / approvals / case_projections / workflow_meta / trace_index`（已实现） | 投影与元数据，见 `src/server/db.ts` | 由 Harness 事件 / 服务端编排更新 |
| 设计稿其余表（`runs / evidence / hypotheses / facts / probe_executions / source_health`） | 见 `shared/quality-contract.ts` 与 Harness 投影 | 当前由 fold 投影 + `case_projections` 保存，尚未单独拆表 |

**为什么 Trace 不用 SQLite 单表做主存储**：设计要求事件只增、可回放、可归档。推荐 JSONL 文件（按天 / 案件分段，带内容哈希链）作为权威日志，SQLite 表为查询投影；大体积原始响应存对象存储 / 文件并只在 Trace 中放哈希与引用。

**迁移**：`schemaVersion` 写入每个事件；读取旧版本时在内存中做纯函数 migration，再 fold；不重写历史事件。破坏性 schema 变更需要新事件类型或迁移脚本 + 双读验证。

## 8. 配置项（部署）

```ts
interface HarnessPolicyConfig {
  writeTools: 'disabled' | 'ask';           // MVP 固定 disabled
  approvalOnTimeout: 'reject';              // fail-closed，不可配置为通过
  maxWallClockMin: number;                  // 演示 45
  maxTokensK: number;                       // 演示 180
  maxToolCalls: number;                     // 演示 24
  toolTimeoutSec: number;                   // 演示 20
  maxRetriesPerQuery: number;               // 演示 2
  maxEvidenceRounds: number;                // 演示 6
  approvalTtl: { scopeSec: 13330; rootCauseSec: 7200; actionsSec: 7200; reportSec: 43200 };
  probePolicy: { ovenSupportMaxC: 240.0; ovenGrayMaxC: 242.4 }; // 原型演示规则，生产需按炉型标定
  traceRetentionDays: number;               // 演示 180
}
```

原则：文档中的数值仅用于原型演示与配置示例，**不构成设计默认值或生产承诺**；生产数值由部署配置和历史基线确定，并随每个 Run 写入策略快照。

Host 服务端实际读取的环境变量（`src/server/{index,auth,notifications,pi-investigation,report-pdf,source-hub-http}.ts`、`src/quality/trace/remote-trace-storage.ts`；参考网关 / Trace Writer 进程读取各自前缀变量）：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Host API 监听地址 |
| `QUALISLEUTH_DATA_DIR` | `./data` | SQLite（`qualisleuth.sqlite`）+ `trace.jsonl` + `locks/` + `pi-agent/`（Pi 生成目录） |
| `QUALISLEUTH_SWEEP_MS` | `2000` | 周期任务间隔（超时 → SLA 提醒 → 通知投递 → 跨进程同步；每 30 轮清理一次）；`<= 0` 关闭 |
| `QUALISLEUTH_AUTH_MODE` | `demo` | `demo` 或 `sso`（Bearer JWT + 可选 OIDC 会话 Cookie） |
| `QUALISLEUTH_SSO_JWKS_URL` / `QUALISLEUTH_SSO_PUBLIC_KEY` | — | `sso` 非对称验签（RS256 / ES256）；二选一 |
| `QUALISLEUTH_SSO_ISSUER` / `QUALISLEUTH_SSO_AUDIENCE` | — | `iss` / `aud` 校验（OIDC 时 `aud` 默认 `clientId`） |
| `QUALISLEUTH_SSO_ALGORITHMS` | `RS256,ES256` | 允许算法白名单（逗号分隔） |
| `QUALISLEUTH_SSO_SECRET` | — | HS256 兼容共享密钥（≥16 字节）；仅无 JWKS / 公钥时生效 |
| `QUALISLEUTH_SSO_AUTHORIZE_URL` / `QUALISLEUTH_SSO_TOKEN_URL` / `QUALISLEUTH_SSO_CLIENT_ID` | — | OIDC 授权码登录（三项同时配置才启用）；`_CLIENT_SECRET`、`_REDIRECT_URI`、`_SCOPE`（默认 `openid profile`）、`_POST_LOGIN_REDIRECT`（默认 `/`）、`_SESSION_TTL_SEC`（默认 `28800`）可选 |
| `QUALISLEUTH_PI_AGENT_DIR` 或 `QUALISLEUTH_PI_BASE_URL` + `QUALISLEUTH_PI_MODEL` + `QUALISLEUTH_PI_API_KEY` | — | Pi Runtime 配置；可用 `QUALISLEUTH_PI_API_KEY_ENV` 引用其他环境变量名；可选 `_PROVIDER`（`qualisleuth`）、`_API`（`openai-completions`）、`_MAX_TURNS`、`_TIMEOUT_MS`（`120000`）、`_CWD` |
| `NOTIFY_CHANNEL` | 推断 | `webhook` / `smtp` / `wecom` / `dingtalk` / `feishu` / `sse` / `none`；未设置时按 `NOTIFY_WEBHOOK_URL` → `NOTIFY_SMTP_HOST`/`SMTP_HOST` → `NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER` 推断 |
| `NOTIFY_WEBHOOK_URL` / `NOTIFY_WEBHOOK_TOKEN` / `NOTIFY_WEBHOOK_SECRET` / `NOTIFY_WEBHOOK_TIMEOUT_MS` | — / — / — / `5000` | 通用 Webhook 通知通道（Bearer / HMAC-SHA256 签名） |
| `NOTIFY_SMTP_HOST` / `PORT` / `SECURE` / `USER` / `PASS` / `FROM` / `RECIPIENT_DOMAIN` / `TIMEOUT_MS` | — / `587` / `port===465` / — / — / `FROM` 或 user 或 `qualisleuth@localhost` / — / `10000` | SMTP 邮件通道（回退 `SMTP_*`）；`RECIPIENT_DOMAIN` 重写演示目录 `@qualisleuth.example` 收件人 |
| `NOTIFY_IM_WEBHOOK_URL` / `NOTIFY_IM_SECRET` / `NOTIFY_IM_PROVIDER`（或 `NOTIFY_<WECOM\|DINGTALK\|FEISHU>_WEBHOOK_URL` / `_SECRET`） | — | 企微 / 钉钉 / 飞书群机器人（钉钉、飞书配置密钥时自动加签） |
| `QUALISLEUTH_CHROME_PATH` / `CHROME_PATH` | 自动探测 | PDF 渲染使用 Chrome / Chromium / Edge 路径 |
| `SOURCE_HUB_MODE` | `demo` | `demo` 或 `http` |
| `SOURCE_HUB_BASE_URL` / `SOURCE_HUB_TOKEN` / `SOURCE_HUB_TIMEOUT_MS` | — / — / `15000` | HttpSourceHub 网关地址、Bearer 凭据、超时（可指向参考网关 `http://127.0.0.1:9911`） |
| `SOURCE_HUB_GATEWAY_PORT` / `HOST` / `TOKEN` | `9911` / `127.0.0.1` / — | 参考 Source Hub 网关（`npm run source-hub`） |
| `TRACE_WRITER_URL` / `TRACE_WRITER_TOKEN` / `TRACE_WRITER_CLIENT_ID` | — | Host 接入远程 Trace 单写者（`RemoteTraceStorage` + 分布式案件锁）；未设置使用本地 JSONL |
| `TRACE_WRITER_PORT` / `HOST` / `TOKEN` / `DATA_PATH` | `8790` / `127.0.0.1` / — / `./data/trace-writer.jsonl` | Trace Writer 进程（`npm run trace-writer`）；`DATA_PATH=''` 为内存 |

## 9. 原型动作 → API 映射

| 原型动作（`AppAction`） | 未来 API | 备注 |
| --- | --- | --- |
| `DECIDE_APPROVAL` | `POST /approvals/:id/decision` | 需 `Idempotency-Key`；超时由服务端判定 |
| `EXPIRE_APPROVAL` | 服务端定时任务 / 惰性判定 | 客户端不再主动写 |
| `RESUBMIT_APPROVAL` | `POST /approvals/:id/resubmit` | 创建新审批单并设置 `resubmits` 关联原单（旧单 / 意见保留），TTL 按当前时间重算 |
| `EXPIRE_APPROVAL`（倒计时归零） | `POST /expire-due`（或服务端 2s 扫描） | 客户端不再写决定；服务端以 system actor 写入 `expired` 并经 SSE 推送 |
| `RUN_AUTO_STEP` / `START_TESTING` | `POST /cases/:id/probes/:stepId/execute` / `POST /cases/:id/runs` | 由 Harness 调 Pi / Tool Proxy |
| `SUBMIT_MEASUREMENT` | `POST /cases/:id/measurements` | 人工验证 Evidence |
| `REQUEST_ACTIONS_APPROVAL` | `POST /cases/:id/runs`（continue）或领域命令 | 由 Harness 生成措施审批 |
| `ADD_HYPOTHESIS` | `POST /cases/:id/hypotheses` | 仅 open 假设 |
| `SEND_NOTE` | `POST /cases/:id/notes` | 仅上下文 |
| `TOGGLE_PAUSE` | `POST /runs/:id/pause` / `resume` | — |
| `CANCEL_CASE` | `POST /cases/:id/close` | pending 审批失效 |
| `CREATE_CASE` | `POST /cases` | 返回 S0 案件 |
| `RESET_DEMO` | 仅原型 | 生产无此接口 |

## 生产部署与安全契约增量（2026-12-23）

- **部署模式（`src/server/deploy-config.ts`）**：`QUALISLEUTH_DEPLOY_MODE=production`（或 `NODE_ENV=production`，可用 `QUALISLEUTH_DEPLOY_MODE=development` 覆盖）时启动前强制校验：
  - `QUALISLEUTH_AUTH_MODE=sso`；
  - 存在 `QUALISLEUTH_SSO_JWKS_URL` 或 `QUALISLEUTH_SSO_PUBLIC_KEY`（RS256 / ES256），拒绝仅 HS256 的 `QUALISLEUTH_SSO_SECRET`；
  - **`QUALISLEUTH_POLICY_FILE` 指定经审核的 `RunPolicySnapshot` JSON（`src/server/policy-config.ts` 启动时按 `runPolicySnapshotSchema` 校验，禁止内置演示策略）**；
  - **`SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`（禁止默认 `DemoSourceHub`）**；
  - 生产 `seedDemoData=false`、`demoResetEnabled=false`，`QUALISLEUTH_MAX_BODY_BYTES` 默认 1 MiB（1024–16 MiB）。
  - 开发模式支持 `QUALISLEUTH_SEED_DEMO=0` / `QUALISLEUTH_DEMO_RESET=false`。
- **新增 / 变更 API**：
  - `GET /api/ready` → `{ data: { ok, lastSeq, cases, approvalsPending, seeded, serverNow, policyId, deployMode } }`；SQLite 或 Trace 不可访问 → 503 `NOT_READY`。
  - `GET /api/health` 增 `deployMode / demoResetEnabled / uptimeSec`（不含密钥）。
  - `GET /api/quality/bootstrap` 增 `authMode ('demo'|'sso') / demoMode / demoResetEnabled / deployMode / piRuntime`；SSO 模式 `users=[]`。
  - `POST /api/quality/demo/reset` 仅在 `auth.mode=demo && demoResetEnabled` 时可用，否则 404 `DEMO_RESET_DISABLED`。
  - `POST /api/quality/cases/:caseId/runs` 在 S3 若案件无假设，会由 Agent 自动生成 6M1E 初始假设（H1–Hn，`open`，无证据）后再推进 S4；旧数据停在 S3 且无假设时同样自动补齐。
  - `POST /api/quality/cases` `owner` 缺省仍为当前 Principal 显示名（Web 新建弹窗默认当前登录用户）。
- **请求与响应安全**：
  - JSON 请求体流式读取超过 `maxBodyBytes` → 413 `PAYLOAD_TOO_LARGE`；非法 JSON 仍 400 `VALIDATION_FAILED`。
  - `/api/*` 响应头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy: camera=(), microphone=(), geolocation=()`、`Cache-Control: no-store`；HTTPS 或 `X-Forwarded-Proto: https` 时追加 `Strict-Transport-Security`。
  - HTML 报告导出（`format=html`）追加 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`。
- **Web 同源托管**：`QUALISLEUTH_WEB_DIST`（默认 `web/dist`）存在 `index.html` 时，Host API 提供静态文件与 SPA 回退（非 `/api` 且不带文件扩展名的 GET/HEAD 返回 `index.html`；缺失带扩展名资源与 `/api/*` 未命中返回 JSON 404）。
- **Web 读取字段**：`web/src/api.ts` `BootstrapPayload` 增 `authMode / demoMode / demoResetEnabled / deployMode / piRuntime` 与 `PiInvestigationResult`；`AppStore` 增 `piRuntime / runPiInvestigation / demoMode / demoResetEnabled / deployMode`。`ReportsPage` 使用 `GET /cases/:id/report` 的 `ReportView` 动态渲染当前选择案件。
- **部署产物**：`Dockerfile`（Node 24 多阶段 + Chromium + Noto CJK + 非 root + `/data` + `/api/ready` healthcheck）、`.dockerignore`、`.env.production.example`、`npm start`。
