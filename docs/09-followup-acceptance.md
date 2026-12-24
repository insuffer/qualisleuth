# 09 · 后续完善验收手册（第二轮 + AB 批次 + C 批次：S0→S2、去重、SLA、通知投递、报告 / PDF、SSO JWKS / OIDC 登录、多进程 / 多主机、Source Hub 网关、Pi 真实模型接入、多通道通知、CI 门禁）

> 日期：2026-12-22 · 对应 `docs/06-p0-core-implementation.md` §9  
> 前置：`docs/08-p0-8-acceptance.md` 的 P0-8 接线已验收（Host API + SSE + SQLite + Web 服务端投影）

本轮在 P0-8 基础上补齐"后续"清单中的能力，并落地后续四批规划中的 **AB 批次**（A1 新建案件通用探针模板、A2 读路径 / SSE 数据范围过滤、A3/A4 通知投递 + 清理任务、B5 服务端 PDF 导出、B6 RS256/JWKS SSO、B7 CI 门禁）与 **C 批次（生产接入就绪 / 本地联调闭环）**：C1 Pi Runtime 真实模型接入（真实 SDK 会话 + Host ToolProxy + Evidence / Trace，本地 OpenAI 兼容 Mock 模型端到端验证）、C2 QualiRoot SSO OIDC 授权码登录（HttpOnly 会话 Cookie，本地 Mock IdP 验证）、C3 Source Hub 参考网关（独立 HTTP 服务，`SOURCE_HUB_MODE=http` 联调）、C4 SMTP 邮件 + 企业 IM（企微 / 钉钉 / 飞书）通知通道、C5 多主机 Trace 单写者服务 + 分布式案件租约锁（两个 Host 并发命令串行）。2026-12-23 追加**审批简化（试点策略 `POL-SMT-PILOT-V3`，actions 改为单人审批，多签引擎保留可配置）+ 调查案件 / 人工审批页精简**（见 §2.S）。自动化基线为 **19 个测试文件 / 178 个用例**。

---

## 1. 自动验证

```powershell
npm run typecheck   # 核心 + Web 通过
npm test            # 19 个测试文件 / 178 个用例全部通过
npm run build       # 核心类型检查 + Web 生产构建通过
npm run ci          # 一键门禁：typecheck + test + build + npm audit --audit-level=high（当前 0 vulnerabilities）
```

本轮新增 / 扩展的测试：

| 测试文件 | 覆盖 |
| --- | --- |
| `tests/server-api.test.ts`（19 例） | 新建案件 S0→S2 + 范围草稿校验 / 提交 / 批准 / 待审批锁定；**A1 新案件 S3→S4 通用探针模板（SPI / 炉温 / 相似案例，动态 `probeContext` + 策略规则）一路走到 completed 并导出报告**；**A2 读路径数据范围过滤（陈思远 / 王主管 / 林浩 / 顾明远 的 bootstrap / cases / approvals / `mine=1` / 详情 / Trace / 报告 / 导出 / 通知 / 案级 SSE 403 / 跨范围 trace 导出 403）**；**自动推进到下一人工门禁（0318 S2 pending 不推进 → 批准后一次调用 S3→S4 + SPI 停在炉温录入 → 录入后自动 ns-history 停在根因审批 → 自动生成措施审批（单签）→ 报告签核后 completed；新案件空草稿停 `scope_edit_required`、填后自动提交范围审批、无假设返回 `blocked` 提示、S3→S4 模板 SPI 停在炉温、手动暂停 `resume` 继续、403 / 只读 409 / 404）**；报告版本持久化与 md / html / json 导出（草稿水印、已签核无水印、静态案件 404）；**B5 草稿 / 已签核 PDF（`%PDF-`、A4、缓存、`X-Report-Watermark`、403 范围校验；无 Chrome 环境验证 503 `PDF_RENDERER_UNAVAILABLE`）**；SLA T-30m / T-5m 提醒幂等与 SSE `notification`；生产 SSO 模式（无 token / 伪造 / 过期 / 篡改 → 401，demo-login 404，角色仍受 Harness 约束） |
| `tests/notifications.test.ts`（4 例） | **A3/A4** Webhook 通道（Bearer Token + `X-Signature` HMAC-SHA256 + 收件人快照 + `dispatch` 投递 → `sent`、幂等）；503 退避（30s / 120s）三次后成功、400 立即 `failed` 不再重试；未配置通道时仅 Outbox（`channel=sse`）+ SSE 广播、`createNotificationChannelFromEnv`、`resolveReminderRecipients`；**清理任务**（过期幂等键、30 天前非 pending 通知、pending 保留）与旧库 `notifications` 表自动迁移补列 |
| `tests/sso.test.ts`（6 例） | **B6** `resolveAuthConfig`（demo / 缺配置抛错 / JWKS / 静态公钥 PEM `\n` 转义 / 算法列表 / HS256 兼容）；本地 JWKS HTTP Server + RSA 密钥对签发 RS256 Token：bootstrap 200 + dataScope 过滤、`/auth/me`、审批 RBAC、401 拒绝过期 / iss / aud / 未知 kid / 错误密钥 / HS256 算法混淆 / `alg=none` / 非法 claims；JWKS 轮换（未知 kid 立即刷新，旧密钥 Token 失效）；静态 PEM 公钥模式；HS256 兼容 + 可选 iss / aud 校验 |
| `tests/harness.test.ts`（+2 例） | Evidence `dedupeKey`：同工具 + 同参数复用 `EV-001` 并写 `evidence_reused`；不同参数登记 `EV-002`；撤回后不复用；**审批简化（V3）**：多签用例显式开启 `actionCountersignEnabled: true` 验证 quality_lead + process_engineer + equipment_engineer 三组会签写 2 次 `approval_signed` 后由第三组通过；试点默认策略用例验证 actions 仅 `[['quality_lead']]`、process_engineer 403 `APPROVER_NOT_ELIGIBLE`、quality_lead 1 人批准即 `signatures.length=1` 且无 `approval_signed` |
| `tests/production.test.ts`（**生产加固**，8 例） | 生产部署守卫（demo / HS256 拒绝启动、JWKS 生产配置、策略文件 + 真实 Source Hub 强制要求、开发覆盖）、外部策略快照加载与 schema 校验（非法 JSON / 缺字段 / 文件缺失 fail-fast）、非 demo 禁用重置 + 安全响应头 + `/api/ready` + bootstrap 字段、413 超大请求体 / 非法 JSON、生产空库启动 + 新建案件 + S0→S2、静态托管 + SPA 回退 + API 404、SMT / 通用自动假设模板 |
| `tests/source-hub-http.test.ts`（4 例） | HttpSourceHub：Bearer Token / X-Request-Id / 契约校验；503 重试 3 次恢复与耗尽；404 / 非 JSON / 契约不符不重试；超时 `TIMEOUT`；`SOURCE_HUB_MODE` 选择 |
| `tests/multi-process.test.ts`（1 例） | 两个服务实例共享同一 SQLite + JSONL：跨进程 seq 接续、并发审批只成功一个、全新 TraceStore 校验哈希链、`refreshExternal()` 广播 trace / case（含 Windows delete-pending `open('wx')` EPERM 按锁竞争重试） |
| `tests/pi-runtime-bridge.test.ts`（6 例） | Pi Bridge：工具名清洗与映射、`defineTool` 工具调用只回传 Host `onToolRequest`、脱敏摘要 / Evidence 引用 / `isError`、文本增量 / 用量 / 最终消息、`abort`、不可信材料边界、失败分类 |
| `tests/pi-e2e.test.ts`（**C1**，3 例） | `resolvePiRuntimeConfig` / `preparePiRuntimeConfig`（生成 `models.json` 只写 `$QUALISLEUTH_PI_API_KEY` 引用、`QUALISLEUTH_PI_API_KEY_ENV` 间接引用、外部 `QUALISLEUTH_PI_AGENT_DIR`）；未配置时 `/api/health` 标注未配置、`POST /pi/investigate` → 503 `PI_RUNTIME_NOT_CONFIGURED`；**真实 `@earendil-works/pi-coding-agent` 会话 + 本地 OpenAI 兼容 Mock 模型端到端**：模型故意调用范围外产线 → Host 数据范围门禁拒绝并回传拒绝原因 → 模型改用合法产线 → ToolProxy 经真实 HTTP 登记 `EV-023` → 模型归纳最终结论；断言 3 次模型请求（Bearer 密钥、仅注册 4 个只读工具、第 2 次含拒绝文案、第 3 次含 `EV-023`）、Evidence / Trace / 时间线 / usage / 403 / 409 门禁 |
| `tests/sso-oidc.test.ts`（**C2**，6 例） | `resolveAuthConfig` OIDC 配置（三项必填 / 默认 `audience=clientId` / 会话存储）；授权码登录全流程（`/sso/login` 302 + state Cookie → Mock IdP `/token` 换 `id_token`（RS256 / JWKS）→ `/sso/callback` 校验 state / 验签 / 映射 Principal → HttpOnly 会话 Cookie → `/auth/me`、bootstrap 范围过滤、审批写命令 → `logout` 清除会话）；负向：demo 404、state 缺失 / 不匹配 / 篡改 / 过期 400、IdP error 401、token 端点 5xx / 非 JSON / 缺 `id_token` 502、`id_token` 错 aud / iss / 过期 / 非法角色或范围 401；会话 TTL 过期 401、code 重放 502；开放重定向回退 `/`、伪造 Cookie 401 |
| `tests/source-hub-gateway.test.ts`（**C3**，4 例） | 参考 Source Hub 网关（真实 HTTP 服务）：`/health` 免认证、`/tools` 与 `/tools/:id/execute` Bearer 鉴权、工具白名单 404、非法 JSON / `toolId` 不匹配 400、`X-Request-Id` 透传、响应契约校验 502 `UPSTREAM_CONTRACT_INVALID` / 上游异常 502 `UPSTREAM_FAILED`；`HttpSourceHub → 网关` 成功与 401 / 404 不可重试错误；**Host → ToolProxy → HttpSourceHub → 网关** 批准 0318 范围进入 S4 后执行 `ns-spi`，`EV-023` 经真实 HTTP 网关登记并反驳 H3 |
| `tests/notification-channels.test.ts`（**C4**，4 例） | `SmtpNotificationChannel` 对接本地最小 SMTP 服务器（真实 nodemailer 协议：AUTH、信封、发件人 / 收件人域名重写、`X-Notification-Id`、主题；4xx 临时失败可重试，535 认证失败 / 550 收件人拒绝不可重试；无收件人 / 连接拒绝）；SMTP 接入 Outbox 状态机（SLA → pending → `deliverNotifications` → sent，`attempts=1`，4 个角色组收件人）；`ImWebhookNotificationChannel` 企微 markdown、钉钉加签 URL、飞书加签 body、业务 errcode / HTTP 5xx / 400 / 非 JSON 分类；`createNotificationChannelFromEnv` 通道选择与配置校验 |
| `tests/multi-host-writer.test.ts`（**C5**，3 例） | Trace Writer（真实 HTTP 服务）：Bearer 鉴权、按 key 租约互斥、非 `trace` 租约拒绝追加、篡改 / 断链事件 409 `TRACE_INTEGRITY_FAILED`、合法事件落盘并由全新 `TraceStore` 校验；`RemoteTraceStorage + TraceStore` 跨租约连续 seq；`RemoteLeaseLocker` 同 key 串行与 `LEASE_TIMEOUT`；**两个 Host 共享 SQLite + Writer**：Host A 真实 Harness 种子（96 条事件，含 3 条 `workflow_meta_updated` 快照）→ Host B 从 Writer 恢复、A 批准范围后 B `refreshExternal` 同步、并发审批 `APR-0312-RC-01` 仅一个 200 / 另一个 409、两 Host 投影一致、中央 JSONL 哈希链完整且仅一条 `approval_decided` |

浏览器回归（Playwright，真实 Host API + Web）：新建案件 `QE-2025-0319` 全流程（创建 S0 → 继续调查 S1 → S2 → 编辑范围草稿 → 提交范围审批 `APR-0319-SCP-01` → 批准进入 S3 → 无假设继续被守卫拒绝 → 人工新增 H1 → S4 → 模板探针 → 结案），0318 / 0312 原流程不回退，切换身份后列表与当前案件可见性随数据范围变化。2026-12-23 起审批矩阵升级为试点 V3：actions 改为单人审批（1 名质量负责人），原有 0318 / 0312 / 0319 流程逐步推进时 actions 均 1 人批准即进入报告阶段；**审批优化与页面整理回归见 §2.S**。C 批次新增能力通过真实 HTTP 服务 / 真实 SDK 会话的集成测试验证（见上表）；Web 在 SSO 失败态提供「通过 QualiRoot SSO 登录」入口。

---

## 2. 手工验收脚本

确保已重启 Host API（`npm run server` 或 `npm run dev:all`）并处于初始种子状态（头像菜单 →「重置服务端演示数据」或删除 `data/` 后重启）。打开 http://127.0.0.1:5173/ （当前身份陈思远）。

### A. 新建案件 S0→S2 + 范围草稿编辑 + 提交范围审批 + S3→S4

| 步骤 | 操作 | 预期 |
| --- | --- | --- |
| A1 | 左侧「调查案件」→「新建调查」，填写标题（≥4 字）、产品 `ECU-A21`、缺陷 `立碑`，优先级 P2，点「创建并进入 S0」 | 跳转到新案件 `QE-2025-0319`（`stage=intake`），标题正确；范围卡显示“待确认”，提示“当前为 S0 受理；点击右上「继续调查」推进到 S2…”；Trace 已有 `case_created / context_assembled / run_started` |
| A2 | 点右上「继续调查」 | toast “S0 受理 → S1 事实取证：识别字段已确认可用。”；`stage=fact_finding` |
| A3 | 再点「继续调查」 | toast “S1 事实取证 → S2 范围界定：请核对范围草稿并提交范围审批。”；`stage=scope`；范围卡出现「编辑范围草稿」「提交范围审批」按钮 |
| A4 | 点「编辑范围草稿」 | 弹窗预填工厂/产线/产品/时间窗；不填批次直接点「保存范围草稿」→ 前端校验提示至少 1 个批次 |
| A5 | 填设备 `RF-03, SPI-03`、批次 `LOT-251201-A, LOT-251201-B`、数量 `300`、时间窗 `2025-11-14T00:00:00+08:00` ~ `2025-11-17T23:59:59+08:00`、排除 `SMT-01 线`、摘要自拟，点「保存范围草稿」 | toast “调查范围草稿已更新并写入 Trace；可点击「提交范围审批」。”；范围卡变为「ECU-A21 · 2 批 / RF-03 · SPI-03 / 11/14 – 11/17」；Trace 出现 `scope_updated`（`batches=2 === lotIds.length`） |
| A6 | 点「提交范围审批」 | 创建 `APR-0319-SCP-01` 待审批（绑定范围草稿 `contentHash`），范围卡提示“范围审批处理中；待审批期间草稿不可修改”；此时再次 PATCH 范围被 409 拒绝（API）；`scope.submit` 返回 201 |
| A7 | 填审批意见 → 点「批准」 | `scope.confirmed=true`，进入 S3（`hypothesis_generation`）；Trace 出现 `approval_decided` + `stage_changed` |
| A8 | 点「继续调查」（尚未添加假设） | **409** toast：`阶段 S4 假设检验 的出口守卫未满足：hasVerifiableHypotheses。`（状态机 fail closed） |
| A9 | 在假设账本点「人工添加假设」，填写可验证陈述（如“印刷机刮刀压力不足导致锡量不均与阻容立碑”），提交 | 新增 `H1`（open），Trace 出现 `hypothesis_created` |
| A10 | 再点「继续调查」 | 进入 S4（`hypothesis_testing`）；toast “进入 S4 假设检验：请按信息增益执行右侧验证探针。”；右侧「下一步建议」自动出现 **3 条通用模板探针**：`ns-def-spi`（自动，SPI 锡厚过程证据）、`ns-def-oven`（字段复测，绑定 `H1`，规则取 `policy.probePolicy.ovenRetest[0]`）、`ns-def-history`（自动，相似案例参考材料）；Trace 出现 `stage_changed` + 模板探针就绪（不再硬编码 RF-03 / Zone5 / SAC305-DEMO 文案） |
| A11 | 按右侧建议依次完成模板探针 | ① 点 `SPI 锡厚（自动探针）` → 自动登记过程证据（`cpk >= spiCpkMin` 时反驳目标假设 / 否则支持）；② 在炉温复测弹窗录入 `237.6` → 按策略规则支持 `H1` 并登记证据；③ 点 `检索相似历史案例` → 登记参考材料（参考材料强制 `observed`） |
| A12 | 3 条探针完成后 | 自动进入 **S5 根因确认** 并创建根因审批（绑定假设哈希）；切换顾明远批准 → 进入 S6；后续与 0318 相同（**actions 单人审批** → 报告 → 签核 → **案件 completed**），报告导出 `v1.0` 可用（`md / html / json / pdf`） |
| A13 | （API 验收）`PATCH /api/quality/cases/QE-2025-0319/scope` 且 `batches: 3`（与 2 个 `lotIds` 不一致） | 400 `VALIDATION_FAILED`（batches 必须等于 lotIds 长度） |
| A14 | （API 验收）`PATCH` 携带 `confirmed: true` | 400 `VALIDATION_FAILED`（不能直接自确认） |
| A15 | （API 验收）用林浩（`X-Demo-User: u-lin-hao`）PATCH 苏州二厂案件范围 | 403 `FORBIDDEN`（账号数据范围不足） |

> 自动验收：`npx vitest run tests/server-api.test.ts -t "通用探针模板"`（新案件 S0→S4→模板探针→S5→S6→结案 + 报告导出）。已存在自定义 `nextSteps` 的案件（如 0318 种子）保持原探针与文案不变；`confirmed` 假设仅当**已定义** `verificationProbe` 时才要求该探针 `done`（无探针假设可直接 confirmed）。

### B. Evidence 去重（dedupeKey）

- 自动验收：`npx vitest run tests/harness.test.ts -t 去重`。
- 行为：同一案件内同一工具 + 同一规范化参数 + 同一 `queryId` + 同一证据内容哈希 → 第二次调用不新增 EV 编号、不再写 `evidence_registered`，而是写 `evidence_reused`（payload 含 `evidenceId` / `dedupeKey` / `toolId` / `queryId`），`ExecuteReadOnlyToolResult.reusedEvidenceIds` 返回复用 ID；参数变化（如 `range` 从 `72h` 改为 `24h`）或原证据已撤回 → 登记新证据（新 `dedupeKey`）。证据详情 JSON 中可见 `dedupeKey` 字段。

### C. SLA 到期前提醒（T-30m / T-5m）

- 策略：`RunPolicySnapshot.approvalReminderMinutes` 默认 `[30, 5]`；到期时间 `expiresAt` 前 30 分钟与 5 分钟各提醒一次（同一审批每个阈值只写一条 `notifications`）。
- 自动验收：`npx vitest run tests/server-api.test.ts -t SLA`（用可注入时钟验证 05:29Z 无提醒 → 05:31Z 产生 `reminder_30m` → 重复扫描幂等 → 05:56Z 产生 `reminder_5m` → 过期后不再提醒，并验证 SSE `notification` 广播）。
- 手工 / 集成验证：
  ```powershell
  # 查看已生成通知（随审批临近到期而出现）
  Invoke-RestMethod 'http://127.0.0.1:8787/api/quality/notifications?caseId=QE-2025-0318'
  # 主动触发一次 SLA 扫描（服务端每 2s 也会自动执行）
  Invoke-RestMethod -Method Post 'http://127.0.0.1:8787/api/quality/sla/run'
  ```
  Web 页面保持打开且 SSE 已连接时，进入提醒窗口后会收到 warning toast：`⏰ 「审批调查范围」将在约 N 分钟后到期（HH:mm，APR-...）；超时将按 fail-closed 自动拒绝…`。审批 `expired` 后不再提醒，并与超时扫描（`POST /api/quality/expire-due`）衔接。

### D. 报告版本与导出

1. 走完 0318 至 S6 措施审批通过（单人审批，见 `docs/08` A 节与本文 §2.S）后，自动装配 `v1.0` 报告草稿并创建 report 审批：
   - `GET /api/quality/cases/QE-2025-0318/report` → `status: "pending_signoff"`、`version: "v1.0"`、`content` 含 D1–D4、`contentHash` 为 64 位哈希、`versions: [{ version: "v1.0", status: "pending_signoff", signedAt: null }]`。
   - 导出草稿（四种格式）：
     - `GET /api/quality/cases/QE-2025-0318/reports/v1.0/export?format=md` → `X-Report-Watermark: draft`，正文含 `状态：草稿（待签核）` 与 `⚠️ 草稿 · 未签核（仅供内部评审，禁止对外发布 / 回复客户）`；
     - `...?format=html` → 页面顶部橙色横幅 `草稿 · 未签核` + 半透明斜向水印 + 元信息（内容哈希 / 引用校验）；
     - `...?format=json` → `{ status: "pending_signoff", watermarked: true, contentHash, content, ... }`；
     - `...?format=pdf` → `Content-Type: application/pdf`、`Content-Disposition: inline; filename="QE-2025-0318-8D-v1.0.pdf"`、`X-Report-Watermark: draft`，正文 `%PDF-` 字节流由服务端 Chrome（`playwright-core`）渲染，含草稿横幅 / 斜向水印 / 页脚页码；同一版本状态二次请求命中内存缓存；
   - 浏览器「报告生成」页点「导出草稿 PDF」→ 新标签打开服务端 PDF；无 Chrome / Chromium 时返回 **503 `PDF_RENDERER_UNAVAILABLE`**（HTML / MD / JSON 仍可用）。
2. 切换顾明远（或赵敏）批准 report 审批 → 案件 `completed`；再次查询 report：`status: "signed"`、`versions[0].status: "signed"`、`signedAt` / `signedApprovalId` 非空；导出 md 为 `状态：已签核` 且无水印、`X-Report-Watermark: none`；HTML 绿色横幅 `已签核版本 · 可对外发布归档`；PDF 无水印（`X-Report-Watermark: none`，字节与草稿不同）；报告页按钮变为「导出已签核 PDF」。
3. 只读历史案件 `QE-2025-0305`：`/report` 返回 `versions: []`、`content: null`；导出任意版本 → 404 `NOT_FOUND`。
4. 自动验收：`npx vitest run tests/server-api.test.ts -t "报告版本|B5 服务端 PDF"`。

### E. 生产 SSO 模式（RS256 / ES256 + JWKS / 静态公钥；HS256 仅兼容）

**推荐（生产）：JWKS + RS256 / ES256**

```powershell
$env:QUALISLEUTH_AUTH_MODE = 'sso'
$env:QUALISLEUTH_SSO_JWKS_URL = 'https://idp.example.test/.well-known/jwks.json'  # 或 QUALISLEUTH_SSO_PUBLIC_KEY='-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'
$env:QUALISLEUTH_SSO_ISSUER = 'https://idp.example.test'
$env:QUALISLEUTH_SSO_AUDIENCE = 'qualisleuth-api'
# 可选：$env:QUALISLEUTH_SSO_ALGORITHMS = 'RS256,ES256'（默认即此；HS256 不在默认白名单）
npm run server
```

- `resolveAuthConfig`：`sso` 模式必须提供 `QUALISLEUTH_SSO_JWKS_URL` 或 `QUALISLEUTH_SSO_PUBLIC_KEY`（推荐），或 ≥16 字节 `QUALISLEUTH_SSO_SECRET`（HS256 本地兼容）；三者皆无 → 启动失败。
- Token claims：`sub`（→ `userId`）、`name`（→ `displayName`）、`roles[]`、`dataScope`（或 `data_scope`）、`exp`、`iss`、`aud`，经 `principalSchema` 严格校验（未知角色 / 范围结构非法 / 缺 sub 或 name → 401）。
- 验签：`jose` 显式算法白名单（拒绝 HS256 算法混淆与 `alg=none`）；`iss / aud / exp` 校验（`clockTolerance` 默认 5s）；`kid` 未知时 `cooldownDuration: 0` 立即重新拉取 JWKS（支持 IdP 密钥轮换）；静态 PEM 公钥按 Token 头的算法导入。
- 自动验收：`npx vitest run tests/sso.test.ts`（本地 JWKS HTTP Server + RSA 密钥对：正常 200 / 过期 / iss / aud / 未知 kid / 错误密钥 / 算法混淆 / `alg=none` / 非法 claims / kid 轮换 / 静态公钥 / HS256 兼容）。

**本地 / 集成测试兼容：HS256 共享密钥**

```powershell
$env:QUALISLEUTH_AUTH_MODE = 'sso'
$env:QUALISLEUTH_SSO_SECRET = 'pilot-sso-secret-0123456789abcdef'   # ≥16 字节；可选 QUALISLEUTH_SSO_ISSUER / AUDIENCE 校验 iss / aud
npm run server
```

- 签发测试 Token（HS256，`signSsoToken`）：
  ```powershell
  npx tsx -e "import { signSsoToken } from './src/server/auth'; console.log(signSsoToken({ userId: 'u-gu-mingyuan', displayName: '顾明远', roles: ['quality_lead'], dataScope: { allowAll: true } }, 'pilot-sso-secret-0123456789abcdef', 3600))"
  ```

**两种 Token 共同行为**

- 无 Token 访问 `GET /api/health` → 200（含 `authMode: "sso"`）；`GET /api/quality/bootstrap` → **401 `UNAUTHENTICATED`**；仅带 `X-Demo-User` 或 Cookie → 仍 401；`POST /api/auth/demo-login` → **404**。
- `GET /api/quality/bootstrap` 带 `Authorization: Bearer <token>` → 200，`user` 由 claims 映射（如顾明远 → allowAll 见 24 件；陈思远范围只见 0318），`users = []`（不暴露演示目录）；`GET /api/auth/me` 同上。
- `POST /api/quality/approvals/APR-0312-RC-01/decision` 用顾明远 Token + `Idempotency-Key` 批准 → 200（进入 S6）；QE Token 尝试批准 0309 措施 / 0312 根因 → 403（Token 只证明身份，RBAC / 四眼 / 数据范围仍由 Harness 裁决）。
- Token 过期、签名篡改、用其他密钥签名、iss / aud 不匹配、算法不在白名单 → 401。
- 切回本地演示：清除 `QUALISLEUTH_AUTH_MODE` 环境变量并重启（默认 `demo`）。

### F. Source Hub HTTP 适配器

```powershell
$env:SOURCE_HUB_MODE = 'http'
$env:SOURCE_HUB_BASE_URL = 'http://127.0.0.1:9911'   # 既有 Source Hub / 质量数据网关地址
$env:SOURCE_HUB_TOKEN = '<gateway-token>'             # 仅 Host 环境变量持有，不进 Trace / 不进 Runner
npm run server
```

- 网关契约：`POST {baseUrl}/tools/{toolId}/execute`，Body `{ toolId, params, caseId, runId, requestId }`，请求头 `Authorization: Bearer <token>`、`X-Request-Id: <requestId>`；响应为 `SourceHubToolResult` 或 `{ data: SourceHubToolResult }`（字段：`sourceSystem / sourceId / queryId / recordIds / observedAt / asOf? / units? / timezone? / sampleSize? / structured / status: ok|partial|error / limitations? / partialReason?`）。
- 错误分类：超时 / 网络 / 429 / 5xx → 可重试（ToolProxy 在单次调用总 deadline 内按 `retryBackoffMs` 退避，耗尽返回 `SOURCE_EXECUTION_FAILED` + `errorCode`）；404 / 其他 4xx / 非 JSON / schema 不符 → 不重试（`SOURCE_ERROR` / `VALIDATION`）。
- 自动验收：`npx vitest run tests/source-hub-http.test.ts`（本地 HTTP 网关模拟 503 重试恢复、耗尽、404、非 JSON、契约不符、超时、环境变量选择与缺 URL 报错）。
- 未配置 `SOURCE_HUB_MODE=http` 时继续使用 `DemoSourceHub`（确定性演示数据）。

### G. 单机多进程共享数据目录

```powershell
# 终端 1（主实例）
$env:PORT = '8787'; npm run server
# 终端 2（第二实例，共享同一 data 目录；QualiSleuth 会自动使用 data/locks 下的文件锁）
$env:PORT = '8788'; npm run server
```

- 在 8787 上执行一个写命令（如批准 0318 范围），随后 `GET http://127.0.0.1:8788/api/quality/bootstrap` 可看到最新投影；8788 的 SSE 客户端会在约 2 秒内收到 `refreshExternal()` 广播的 `trace` / `case` 事件。
- 同时在两个实例上批准同一待审批（例如 0312 根因 `APR-0312-RC-01`）→ 仅一个成功，另一个返回 409 `APPROVAL_ALREADY_DECIDED`；`data/trace.jsonl` 的 `seq` 连续、哈希链可被全新 `TraceStore` 校验通过。
- 自动验收：`npx vitest run tests/multi-process.test.ts`。
- 边界：文件锁仅对**同一主机共享文件系统**有效；多主机部署仍需 Trace 单写者服务 / 分布式锁与共享事件总线。删除 `data/locks` 不会丢数据（只是临时锁文件，服务会自动重建）。

### H. Pi Runtime Bridge（P0-5）

- 自动验收：`npx vitest run tests/pi-runtime-bridge.test.ts`（用注入 `sessionFactory` 的假会话验证完整契约，不发起真实模型请求）。
- 代码入口：`container/agent-runner/src/quality/pi-runtime-bridge.ts`
  ```ts
  import { createPiRuntimeBridge } from './container/agent-runner/src/quality/pi-runtime-bridge';
  const bridge = createPiRuntimeBridge(); // 默认使用真实 @earendil-works/pi-coding-agent@1.11.0
  const result = await bridge.run(input, {
    onTextDelta: (d) => process.stdout.write(d),
    onToolRequest: async (req) => hostHarness.executeToolForRuntime(req), // 交回 Host ToolProxy
    onUsage: (u) => log(u),
  });
  ```
- 已实现：锁定 `@earendil-works/pi-coding-agent@1.11.0`；`createAgentSession` + `defineTool`（只注册 `input.allowedToolIds`，名称清洗并保留映射）+ `SessionManager.inMemory`；工具 `execute` 只调用 `onToolRequest`，回传脱敏摘要 / Evidence 引用并标记 `isError`；`message_update(text_delta)` → `onTextDelta`；`message_end` 提取最终文本与 `totalTokens`；`turn_end` → `onUsage`；`abort(runId)` 调用会话取消并返回 `aborted`；不可信材料用 `<<<UNTRUSTED_MATERIAL>>>` 边界包裹。
- 真实模型运行需要为 Pi SDK 配置模型凭据（`~/.pi` / `agentDir` 下的 auth / models 配置，或通过宿主传入 `agentDir`）；当前演示探针（SPI / 炉温复测 / 相似案例）仍由服务端工作流以确定性参数调用 Harness / ToolProxy，**尚未切换为 Pi 驱动的自主选工具**（留待有凭据后的端到端联调与评测）。

### I. 读路径 / SSE 数据范围过滤（A2）

演示账号数据范围（`src/server/auth.ts` 的 `DEMO_USERS`）：陈思远（苏州二厂 / SMT 03 线 / ECU-A21）、周岚（苏州二厂 / 机加 02 线 / 电机壳体 M-220）、林浩（东莞一厂 / 组装 01 线 / FPC 连接器 C-08）、王主管（苏州二厂，不限线别 / 产品）、顾明远 / 王工 / 李工 / 赵敏 / 李静（`allowAll`）。

| 身份 | 可见案件（种子初始） | 说明 |
| --- | --- | --- |
| 陈思远 `u-chen-siyuan`（默认） | `QE-2025-0318` | 初始停在 S2 的主案件；`/approvals` 仅见 `APR-0318-SCP-01` |
| 周岚 `u-zhou-lan` | `QE-2025-0312` | 打开 `#/cases/QE-2025-0312` 需切为周岚或顾明远 |
| 林浩 `u-lin-hao` | `QE-2025-0309` | 看不到苏州二厂案件与审批 |
| 王主管 `u-supervisor` | `QE-2025-0318`、`QE-2025-0312`、`QE-2025-0305` | 按工厂过滤，看不到东莞一厂 `0309` |
| 顾明远 `u-gu-mingyuan`（及 allowAll 账号） | 全部 24 件 | 审批 / 四眼角色仍受 Harness 约束 |

- 浏览器：保持陈思远，地址栏直接打开 `http://127.0.0.1:5173/#/cases/QE-2025-0312` → 显示「无权访问或未找到案件」；左侧「调查案件」只列出 0318。切到头像「周岚」→ 列表只显示 0312（新建 / 范围内案件仍可见），若切换前正打开不在新范围内的案件会自动跳回案件列表；切「顾明远」→ 列表显示 24 件。
- API（PowerShell）：
  ```powershell
  # 陈思远只见 0318 / 1 条待审批
  Invoke-RestMethod 'http://127.0.0.1:8787/api/quality/cases' -Headers @{ 'X-Demo-User' = 'u-chen-siyuan' }
  # 跨范围详情 / Trace / 报告 / 导出 / 通知 / 案级 SSE → 403 FORBIDDEN
  Invoke-RestMethod 'http://127.0.0.1:8787/api/quality/cases/QE-2025-0312' -Headers @{ 'X-Demo-User' = 'u-chen-siyuan' }
  # 返回当前身份可处理的待审批 + 自己已签署 / 已决定的审批（可加 &status=pending 只看待办）
  Invoke-RestMethod 'http://127.0.0.1:8787/api/quality/approvals?mine=1' -Headers @{ 'X-Demo-User' = 'u-gu-mingyuan' }
  # trace/export 不带 caseId 时按范围过滤；带跨范围 caseId → 403
  Invoke-RestMethod 'http://127.0.0.1:8787/api/quality/trace/export' -Headers @{ 'X-Demo-User' = 'u-chen-siyuan' }
  ```
- 过滤点：`getAppData / bootstrap（caseOrder、cases、approvals、trace、managedCaseIds）/ GET /cases / getCaseDetail / listCaseTrace / listApprovals({mine}) / listNotifications / exportTrace / webTraceAfter / getReportView / exportReport（md / html / json / pdf）/ SSE 订阅广播（Subscriber.principal）/ 案级 SSE 先 assertCaseVisible / GET /sources/health 等所有 `/api/quality/*` 路由均要求已认证 Principal`。命令层 Harness 校验不变（纵深防御）。
- 自动验收：`npx vitest run tests/server-api.test.ts -t "读路径数据范围过滤"`。

### J. 通知投递状态机（Webhook）+ 清理任务（A3 / A4）

```powershell
# 可选：启用外部 Webhook 通道（通知网关 / 机器人 webhook 均可）；不设置时仅 SSE + Outbox 审计
$env:NOTIFY_WEBHOOK_URL = 'http://127.0.0.1:9911/notify'
$env:NOTIFY_WEBHOOK_TOKEN = 'gateway-token'          # → Authorization: Bearer <token>
$env:NOTIFY_WEBHOOK_SECRET = 'hmac-secret'           # → X-Signature: sha256=<HMAC-SHA256(rawBody)>
$env:NOTIFY_WEBHOOK_TIMEOUT_MS = '5000'              # 可选
npm run server
```

- `notifications` 表增列：`channel`（`sse` / `webhook`）、`delivery_status`（`pending` / `sent` / `failed`；仅 SSE 记录写 `sent`）、`attempts`、`last_error`、`sent_at`、`next_attempt_at`；旧库启动时自动 `ALTER TABLE` 补列。`GET /api/quality/notifications` 返回上述字段与 `recipients`（按审批角色组解析的演示目录占位地址 `u-...@qualisleuth.example`，写入 Outbox 快照）。
- 时间推进到审批到期前 30 分钟（或调用 `POST /api/quality/sla/run` 时已进入窗口）→ `created[0]` 为 `{ channel: "webhook", deliveryStatus: "pending", attempts: 0, nextAttemptAt: <now> }`；SSE 仍实时广播 `notification` 事件。
- `POST /api/quality/notifications/dispatch`（后台每 2s 也会自动投递，单次最多 20 条）→ Webhook 请求体 `{ event: "approval_reminder", attempt, recipients, notification }`，请求头含 `X-Notification-Id`、`X-Notification-Kind`、`Authorization`、`X-Signature`：
  - 2xx → `delivery_status="sent"`、`attempts=1`、`sent_at` 写入、`next_attempt_at=NULL`；
  - 429 / 5xx / 网络错误 / 超时 → 保持 `pending`，`last_error` 记录原因，`next_attempt_at` 按第 1 / 2 次尝试分别退避 30s / 120s；第 3 次仍失败 → `failed`（不再重试）；
  - 其他 4xx → 立即 `failed`，不重试。
- 清理任务：`POST /api/quality/maintenance/cleanup` 删除 `expires_at < now` 的幂等键与 `created_at < now - 30 天` 且非 `pending` 的通知（待投递通知保留）；后台每 30 个扫描周期自动执行一次；`QUALISLEUTH_SWEEP_MS <= 0` 可关闭全部周期任务（测试 / 特殊部署）。
- 自动验收：`npx vitest run tests/notifications.test.ts`（4 例：成功投递 + 签名 / 收件人 / 幂等；503 三次退避成功与 400 立即失败；未配置通道与通道工厂 / 收件人解析；清理与旧库迁移）。

### K. 服务端 PDF 导出（B5）

- 渲染器：`playwright-core`（不随包下载浏览器）驱动本机 Chrome / Chromium / Edge；解析顺序：服务选项 `pdfChromePath` → `QUALISLEUTH_CHROME_PATH` → `CHROME_PATH` → 常见安装路径（Windows Chrome / Edge、Linux chromium / google-chrome / microsoft-edge、macOS Chrome / Chromium）。可用 `npx tsx -e "import { resolveChromeExecutable } from './src/server/report-pdf'; console.log(resolveChromeExecutable())"` 检查。
- 接口：`GET /api/quality/cases/:caseId/reports/:version/export?format=pdf` → `application/pdf`、`Content-Disposition: inline; filename="<caseId>-8D-<version>.pdf"`、`X-Report-Watermark: draft|none`。A4 纵向、保留背景色（`print-color-adjust: exact`）、页脚 `QualiSleuth · 8D 报告  n / total`；草稿额外含顶部橙色横幅与居中斜向 `草稿 · 未签核` 水印，已签核版本无水印。渲染结果按 `caseId|version|contentHash|draft|signed` 做内存缓存（≤32 条），签核后自动失效重渲染。
- 错误：找不到可执行文件 → **503 `PDF_RENDERER_UNAVAILABLE`**；浏览器启动 / 渲染失败 → **500 `PDF_RENDER_FAILED`**；HTML / Markdown / JSON 导出不依赖浏览器。数据范围过滤与其它导出相同（范围外 403）。
- 自动验收：`npx vitest run tests/server-api.test.ts -t "B5 服务端 PDF"`（本机有 Chrome 时断言 `%PDF-`、大小、草稿 / 已签核字节不同、缓存命中、范围外 403；无 Chrome 环境自动走 503 分支断言）。

### L. CI 门禁（B7）

- 本地：`npm run ci` = `npm run typecheck && npm test && npm run build && npm audit --audit-level=high`（最近一次：typecheck 通过；19 文件 / 178 用例通过；核心 + Web 构建通过；`found 0 vulnerabilities`）。
- GitHub Actions：`.github/workflows/ci.yml`，`push`（`main`）与 `pull_request` 触发；`ubuntu-latest` + Node 24 + `npm ci` → `npm run ci`，成功后将 `web/dist` 作为 artifact 上传（保留 7 天）。`QUALISLEUTH_SWEEP_MS=0` 仅用于避免测试期间无关后台扫描（不启动 `src/server/index.ts` 时本来也不会运行）。

### M. Pi Runtime 真实模型接入（C1）

**接口**：`POST /api/quality/cases/:caseId/pi/investigate`，body `{ "task"?: "≤1000 字调查任务" }`（省略使用默认任务）。仅允许 **S4 假设检验**、范围已确认、无待审批、未暂停、当前身份数据范围覆盖案件；模型只能调用 Host 授权的 4 个只读工具（`spi.get_thickness` / `spc.get_profile` / `knowledge.search_similar` / `mes.query_lots`，Pi 侧自动清洗为 `spi_get_thickness` 等），每次工具调用都经 `Harness.executeTool → ToolProxy` 门禁（Guide / DataScope / 已确认范围 / 新鲜度 / 预算）并登记 Evidence。返回 `{ runId, status, errorCode?, finalMessage, usage, model, toolCalls[], evidenceIds[], case, approvals }`；`toolCalls[]` 记录 `decision / outcome / reasonCode / evidenceIds / durationMs`。失败语义：未配置 → 503 `PI_RUNTIME_NOT_CONFIGURED`；非 S4 / 待审批 / 暂停 → 409 `GATE_BLOCKED`；同案并发运行 → 409 `PI_RUN_IN_PROGRESS`；范围外 → 403；`task` 超长 → 400。运行摘要写入案件时间线（`Pi 调查运行`，含模型、工具调用次数、tokens、Evidence 引用）；`/api/health` 新增 `piRuntime { configured, mode, provider, model, api, baseUrl }`（不含密钥）。

**配置（环境变量）**：

| 环境变量 | 说明 |
| --- | --- |
| `QUALISLEUTH_PI_AGENT_DIR` | 复用已有 Pi agent 目录（含 `models.json` / `settings.json` / `auth.json`）；配置此项即启用，其余 `*_PI_*` 可选 |
| `QUALISLEUTH_PI_BASE_URL` | 生成模式必填：OpenAI 兼容 / Pi 支持的模型端点 base URL（SDK 追加 `/chat/completions`） |
| `QUALISLEUTH_PI_MODEL` | 生成模式必填：模型 ID（写入 `models.json` 并设为默认模型） |
| `QUALISLEUTH_PI_API_KEY` / `QUALISLEUTH_PI_API_KEY_ENV` | 生成模式必填：密钥本身，或指向另一个已存在的环境变量名（避免复制密钥）；生成的 `<data>/pi-agent/models.json` 只写 `"apiKey": "$QUALISLEUTH_PI_API_KEY"` 或 `"$<KEY_ENV>"`，不落明文 |
| `QUALISLEUTH_PI_PROVIDER` / `QUALISLEUTH_PI_API` | 默认 `qualisleuth` / `openai-completions` |
| `QUALISLEUTH_PI_MAX_TURNS` / `QUALISLEUTH_PI_TIMEOUT_MS` / `QUALISLEUTH_PI_CWD` | 最大轮数（默认策略 `maxEvidenceRounds`）/ 超时（默认 120000ms，超时调用 `bridge.abort`）/ Pi 工作目录（默认进程 cwd） |

**真实凭据启动步骤**：

```powershell
$env:QUALISLEUTH_PI_BASE_URL = 'https://llm-gateway.example.internal/v1'   # 任意 OpenAI 兼容端点
$env:QUALISLEUTH_PI_MODEL    = '<model-id>'
$env:QUALISLEUTH_PI_API_KEY_ENV = 'QUALI_LLM_API_KEY'                     # 或直接 QUALISLEUTH_PI_API_KEY
$env:QUALI_LLM_API_KEY       = '<your-key>'
npm run server
# 1) GET /api/health → data.piRuntime.configured = true
# 2) 批准 0318 范围审批并点「继续调查」进入 S4（或新建案件到 S4）
# 3) 发起 Pi 调查：
$body = @{ task = '请检索 SPI 锡厚数据并评估 H1，保留证据缺口。' } | ConvertTo-Json
Invoke-RestMethod -Method Post `
  -Uri 'http://127.0.0.1:8787/api/quality/cases/QE-2025-0318/pi/investigate' `
  -Headers @{ 'X-Demo-User' = 'u-chen-siyuan' } -ContentType 'application/json' -Body $body
```

**本地自动验收**：`npx vitest run tests/pi-e2e.test.ts`（3 例）。测试启动本地 OpenAI 兼容 Mock 模型（SSE 流式 `tool_calls`），走**真实 `@earendil-works/pi-coding-agent` `createAgentSession` + `defineTool` + 自定义工具循环 + 真实 HTTP**：第 1 轮模型用范围外产线调用 `spi_get_thickness` → Host 数据范围门禁拒绝（模型收到「超出已确认调查范围」）→ 第 2 轮改用 `SMT 03 线` → ToolProxy 经 HTTP 登记 `EV-023` → 第 3 轮模型归纳结论；断言模型请求携带 Bearer、只注册 4 个只读工具、Trace 写入 `tool_requested / tool_decision / evidence_registered`、时间线与 usage 正确。

> **真实凭据阻塞说明（本机环境）**：当前环境没有可用外部模型凭据——`~/.pi/agent/models.json` 中配置的 DeepSeek Key 调 `GET https://api.deepseek.com/models` 返回 401（invalid key），`api.openai.com` 连接超时，环境变量 `OPENAI_API_KEY` 非 OpenAI 可用密钥。因此「真实厂商模型」那一次在线调用尚未执行；**代码路径与本地 Mock 完全一致**（同一 `createPiRuntimeBridge` / `createAgentSession`），填入有效 `QUALISLEUTH_PI_*` 后按上面 3 步即可联调。Pi 调查目前为只读取证 / 咨询（不替代确定性 S4 探针推进阶段、不绕过人工审批）；Pi 自主驱动 `nextSteps` 状态机保留为后续演进。

### N. QualiRoot SSO：OIDC 授权码登录 + HttpOnly 会话 Cookie（C2）

**新增配置（在已有 `QUALISLEUTH_AUTH_MODE=sso` + JWKS/公钥（或 HS256 兼容密钥）之上）**：

```powershell
$env:QUALISLEUTH_SSO_AUTHORIZE_URL = 'https://sso.qualigroup.example/oauth2/authorize'
$env:QUALISLEUTH_SSO_TOKEN_URL     = 'https://sso.qualigroup.example/oauth2/token'
$env:QUALISLEUTH_SSO_CLIENT_ID     = 'qualisleuth-web'
$env:QUALISLEUTH_SSO_CLIENT_SECRET = '<client-secret>'
# 可选：QUALISLEUTH_SSO_REDIRECT_URI（默认按请求 Origin 拼 /api/auth/sso/callback）
#       QUALISLEUTH_SSO_SCOPE（默认 openid profile）
#       QUALISLEUTH_SSO_POST_LOGIN_REDIRECT（默认 /，仅允许站内相对路径）
#       QUALISLEUTH_SSO_SESSION_TTL_SEC（默认 28800）
```

- **流程**：浏览器访问 `GET /api/auth/sso/login` → 302 到 IdP `authorizeUrl`（`response_type=code`、`client_id`、`redirect_uri`、`scope`、`state=<nonce>.<exp>.<HMAC>`），同时下发 HttpOnly `ql_sso_state` Cookie（`Path=/api/auth/sso`，600s）→ IdP 回调 `GET /api/auth/sso/callback?code=&state=` → 校验 state（Cookie 双提交 + HMAC + 过期）→ `POST tokenUrl`（`application/x-www-form-urlencoded`，`grant_type=authorization_code`、`client_secret_post`）→ 取 `id_token` 用现有 JWKS / 静态公钥（RS256 / ES256；算法白名单 / iss / aud / exp / `principalSchema`）验签并映射 Principal（`aud` 未显式配置时默认 `clientId`）→ 生成不透明会话 ID（默认 `SqliteSsoSessionStore` 共享 SQLite 会话表 `sso_sessions`，TTL）→ 下发 HttpOnly `ql_sso_session`（`Path=/`、`SameSite=Lax`、`Max-Age`）→ 302 到 `postLoginRedirect`（`//evil`、绝对 URL 等回退 `/`）。
- **认证方式**：`/api/quality/*` 与 `/api/auth/me` 同时接受 `Authorization: Bearer <JWT>`（脚本 / API 客户端）与 `Cookie: ql_sso_session=<sid>`（浏览器登录后）；无凭据仍 401。`POST /api/auth/logout` 在 sso 模式销毁会话并清除会话 / state Cookie。Web 端在加载失败时显示「通过 QualiRoot SSO 登录」链接（`/api/auth/sso/login`）。
- **错误语义**：未配置 OIDC → 404 `SSO_OIDC_NOT_CONFIGURED`；state 缺失 / 不匹配 / 篡改 / 过期 → 400 `SSO_STATE_INVALID`；IdP 回调 `error=` → 401 `SSO_LOGIN_FAILED`；Token 端点网络 / 超时 / 非 2xx / 非 JSON / 缺 `id_token` → 502 `SSO_TOKEN_EXCHANGE_FAILED`；`id_token` 验签失败 / 错 iss / 错 aud / 过期 / 角色与范围非法 → 401 `SSO_TOKEN_INVALID`。
- **自动验收**：`npx vitest run tests/sso-oidc.test.ts`（6 例，本地 Mock IdP：`/jwks` + `/token` 一次性授权码 + RS256 `id_token`）。覆盖登录成功全链路、会话 Cookie 访问 / 写命令、退出失效、全部负向分支、TTL 过期、code 重放、开放重定向防护。
- **真实 QualiRoot 网关联调**：在 IdP 注册 Web 客户端（回调地址 `https://<host>/api/auth/sso/callback`，授权码模式，签发 `sub / name / roles / dataScope / iss / aud / exp` 的 RS256 `id_token`，JWKS 可达）→ 配置上面环境变量并启动 Host → 浏览器打开站点 → 点击「通过 QualiRoot SSO 登录」→ 登录后 `bootstrap` 按 claims 的数据范围过滤。**边界**：默认会话存储在共享 SQLite `sso_sessions`（多实例 / 重启有效；显式注入内存 `SsoSessionStore` 时仅单进程）；尚未实现 refresh token / RP-Initiated Logout / PKCE（`client_secret_post` 为机密客户端模式）。

### O. Source Hub 参考网关（C3）

```powershell
# 终端 1：独立 Source Hub 网关（默认 127.0.0.1:9911）
$env:SOURCE_HUB_GATEWAY_PORT = '9911'
$env:SOURCE_HUB_GATEWAY_TOKEN = 'source-hub-gateway-token'   # 不设置则开放（仅限本地）
npm run source-hub

# 终端 2：Host 切换到 HTTP Source Hub
$env:SOURCE_HUB_MODE = 'http'
$env:SOURCE_HUB_BASE_URL = 'http://127.0.0.1:9911'
$env:SOURCE_HUB_TOKEN = 'source-hub-gateway-token'
npm run server
```

- 网关端点：`GET /health`（免认证：服务名、工具列表、`authRequired`）；`GET /tools`（Bearer；4 个工具目录）；`POST /tools/:toolId/execute`（Bearer；body `{ toolId?, params, caseId?, runId?, requestId? }` → 调上游适配器 → 按 `sourceHubToolResultSchema` 校验 → `{ data: result }` + `X-Request-Id` 回显）。错误：401 `UNAUTHORIZED`、400 `INVALID_JSON` / `VALIDATION_FAILED` / `TOOL_ID_MISMATCH`、404 `TOOL_NOT_FOUND`、502 `UPSTREAM_FAILED` / `UPSTREAM_CONTRACT_INVALID`；Host 侧 `HttpSourceHub` 将 429/5xx/网络/超时归为可重试、404/其它 4xx/契约不符不可重试。
- 上游适配器默认 `DemoSourceHub`（确定性演示数据），可通过 `createSourceHubGateway({ upstream })` 注入真实 MES / SPC / 知识库适配器；网关自身无状态、无凭据落盘、可独立部署 / 扩缩容。
- **自动验收**：`npx vitest run tests/source-hub-gateway.test.ts`（4 例：网关契约 / 错误分类；`HttpSourceHub → 网关`；`Host → ToolProxy → HttpSourceHub → 网关` 真实 HTTP 执行 `ns-spi` 探针并登记 `EV-023` 反驳 H3；4 个工具逐一对照演示源）。
- **真实内部系统接入**：将 `DemoSourceHub` 替换为企业 Adapter（实现 `SourceHubPort.execute(toolId, params, context)`，返回带 `sourceSystem / sourceId / queryId / recordIds / observedAt / asOf / status / structured / limitations` 的真实口径），网关侧补充限流、mTLS / 网关鉴权与审计日志即可；Host / ToolProxy / Evidence 链路无需改动。

### P. SMTP 邮件 + 企业 IM 通知通道（C4）

`NOTIFY_CHANNEL` 选择外部通道（单通道）：`webhook`（默认，兼容旧 `NOTIFY_WEBHOOK_URL`）/ `smtp` / `wecom` / `dingtalk` / `feishu` / `sse|none`（强制只走 SSE）。未设置 `NOTIFY_CHANNEL` 时的推断顺序：`NOTIFY_WEBHOOK_URL` → webhook；`NOTIFY_SMTP_HOST` 或 `SMTP_HOST` → smtp；`NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER` → IM。

| 通道 | 环境变量 | 行为 |
| --- | --- | --- |
| SMTP | `NOTIFY_SMTP_HOST`（或 `SMTP_HOST`）、`NOTIFY_SMTP_PORT`（默认 587）、`NOTIFY_SMTP_SECURE`（默认端口 465 为 true）、`NOTIFY_SMTP_USER` / `NOTIFY_SMTP_PASS`（或 `SMTP_USER` / `SMTP_PASS`）、`NOTIFY_SMTP_FROM`、`NOTIFY_SMTP_RECIPIENT_DOMAIN`、`NOTIFY_SMTP_TIMEOUT_MS` | nodemailer 发送纯文本提醒邮件（主题含 `T-30m/5m` 与审批标题，头 `X-Notification-Id` / `X-Notification-Kind`）；收件人来自 Outbox 快照（演示目录 `@qualisleuth.example`，`NOTIFY_SMTP_RECIPIENT_DOMAIN=corp.example` 可重写为真实企业域）；SMTP 4xx 可重试、5xx / 认证 / 信封错误不可重试 |
| 企微 `wecom` | `NOTIFY_IM_WEBHOOK_URL` 或 `NOTIFY_WECOM_WEBHOOK_URL` | `{ msgtype: 'markdown', markdown: { content } }`；`errcode≠0` 不可重试 |
| 钉钉 `dingtalk` | `NOTIFY_IM_WEBHOOK_URL` 或 `NOTIFY_DINGTALK_WEBHOOK_URL`，`NOTIFY_IM_SECRET` / `NOTIFY_DINGTALK_SECRET` | `markdown` 消息；配置密钥时 URL 追加 `timestamp=<ms>&sign=urlencode(base64(HMAC-SHA256(secret, `${ts}\n${secret}`)))` |
| 飞书 `feishu` | `NOTIFY_IM_WEBHOOK_URL` 或 `NOTIFY_FEISHU_WEBHOOK_URL`，`NOTIFY_IM_SECRET` / `NOTIFY_FEISHU_SECRET` | `msg_type: 'text'`；配置密钥时 body 追加 `timestamp=<秒>` 与 `sign=base64(HMAC-SHA256(key=`${ts}\n${secret}`, data=''))` |

- 所有通道沿用 Outbox 状态机：`deliverNotifications()` 最多 3 次、30s / 120s 退避；2xx 且业务 `errcode/code == 0` 记 `sent`；429 / 5xx / 网络 / 超时可重试；其它 4xx / 业务错误码不可重试（直接 `failed`）；`last_error` / `attempts` 可在 `GET /api/quality/notifications` 审计。
- 工厂对未知 `NOTIFY_CHANNEL`、缺少 URL / Host / Provider 等配置 **启动即抛错**（fail fast）；密钥只来自环境变量，不进入 Trace / 响应。
- **自动验收**：`npx vitest run tests/notification-channels.test.ts`（4 例：最小 SMTP 服务器真实协议投递 / 错误分类；SMTP 接入 Outbox 状态机；企微 / 钉钉加签 / 飞书加签格式与错误分类；工厂配置选择与校验）。
- **边界**：当前 Outbox 行以单通道投递（`channel` 字段记录实际通道），多通道并发扇出 / 每个通道独立重试计数、生产联系人目录（替换 `resolveReminderRecipients` 的演示目录占位地址）仍待后续。

### Q. 多主机 Trace 单写者 + 分布式案件锁（C5）

```powershell
# 终端 1：中央 Trace 单写者（默认 127.0.0.1:8790；数据默认 data/trace-writer.jsonl）
$env:TRACE_WRITER_PORT = '8790'
$env:TRACE_WRITER_TOKEN = 'trace-writer-token'
$env:TRACE_WRITER_DATA_PATH = 'D:\shared-data\trace-writer.jsonl'
npm run trace-writer

# 终端 2 / 3：两个 Host 指向同一 Writer（各自本地 SQLite 投影需先种子 / 共享；演示用同一数据目录）
$env:PORT = '8787'                       # 第二个实例 8788
$env:TRACE_WRITER_URL = 'http://127.0.0.1:8790'
$env:TRACE_WRITER_TOKEN = 'trace-writer-token'
$env:TRACE_WRITER_CLIENT_ID = 'host-a'   # 第二个实例 host-b
npm run server
```

- Writer 端点：`GET /health`（免认证：`lastSeq / lastHash / activeLeases / persistence`）；`POST /leases { key, clientId?, ttlMs? }` → 201 `{ leaseId, expiresAt }` 或 409 `LEASE_HELD`；`DELETE /leases/:leaseId`；`GET /lines { lines }`；`POST /append { leaseId, line }` → 校验租约（必须为 `trace` key 且未过期）+ `seq === 行数 + 1` + `prevHash` 连续 + `contentHash === computeEventHash(event)` 后追加并落盘，失败 409 `LEASE_INVALID` / `TRACE_INTEGRITY_FAILED`。
- Host 接入（`TRACE_WRITER_URL`）：Trace 使用 `RemoteTraceStorage`（不再写本地 `data/trace.jsonl` / 文件锁）；Harness 的 `distributedLock` 使用 `createRemoteLeaseLocker().withCaseLock`（租约 key = `case:<caseId>`，与 `trace` key 分离避免死锁），整条“读投影 → 校验 → 追加事件”命令跨主机串行；`refreshExternal()` 轮询 Writer 同步投影并经 SSE 广播。日志显示 `Trace：远程单写者（http://…）`。
- 运维注意：Writer 启动时完整校验已有 JSONL（损坏 / 断链拒绝启动）；默认持久化为 `appendFile`，单实例可换共享存储 / 高可用部署；**新 Host 的 SQLite 投影**仍需共享 SQLite 文件或后续基于 Trace 的重建脚本；SSE 跨主机广播仍依赖各 Host 的 `refreshExternal()` 轮询（共享事件总线为下一步）；`POST /api/quality/demo/reset` 在外部 Writer 模式下不可清空中央 Trace（种子需指向空 Writer）。
- **自动验收**：`npx vitest run tests/multi-host-writer.test.ts`（3 例：Writer 鉴权 / 租约 / 篡改拒绝 / 落盘校验；`RemoteLeaseLocker` 串行与超时；两个 Host 共享 SQLite + Writer 的种子、同步、并发审批 200 + 409、中央哈希链完整且仅一条 `approval_decided`）。

### R. 自动推进到下一人工门禁（「继续调查」自动 / 逐步）

- **界面**：工作台标题右侧新增 `自动 | 逐步` 分段开关（`localStorage` 键 `qualisleuth.runMode`，默认 `自动`）。
  - **自动**：点一次「继续调查」调用 `POST /api/quality/cases/:caseId/advance-to-gate`，服务端串行推进阶段并按信息增益执行所有 `auto` 探针，直到下一人工门禁；过程中每步仍经 Harness 守卫并写入 Trace / Evidence、广播 SSE。
  - **逐步**：保留原有单步逻辑（S0→S1、S1→S2、S3→S4 各一次；S4 每次只执行一条信息增益最高的 ready 探针）。切换后刷新页面保持选择。
  - 按钮文案随状态变化：`继续调查`（自动可用）/ `下一步`（逐步）/ `查看审批`（待审批）/ `恢复并继续`（手动暂停 + 自动）/ `恢复运行`（手动暂停 + 逐步）/ `自动推进中…`（请求中）/ `已结案` / `已取消` / `未定位`。
- **停点（`stopReason`）**：
  | stopReason | 触发 | 前端表现 |
  | --- | --- | --- |
  | `pending_approval` | 范围 / 根因 / 措施 / 报告任一审批 pending | toast「已自动执行 N 步…已停在人工审批：「…」待处理」+ 高亮审批卡 |
  | `field_input` | S4 下一条信息增益最高的 ready 探针为 field（炉温复测） | 自动打开测量弹窗（`pendingFieldStep`），录入 237.6°C 后点一次继续自动跑余下 auto 探针 |
  | `scope_edit_required` | S2 范围草稿 `lotIds` 为空（新案件） | warning toast 提示先编辑范围草稿，停留 S2 |
  | `blocked` | 守卫不通过（如 S3 无假设 `hasVerifiableHypotheses`）或来源 / 校验错误 | warning toast 展示原因（含「请先人工添加至少一条可验证假设」提示） |
  | `human_review` | S5 / S7 且无 pending（退回 / 拒绝 / 过期待人工重提） | 高亮审批卡并提示人工处理 |
  | `paused` | 手动暂停且未带 `resume: true` | 提示先恢复运行 |
  | `completed` / `unlocated` / `closed` | 终态 | 提示无后续自动动作 |
  | `no_action` | 无可执行探针 | info toast |
- **实际效果**：
  - 0318：批准范围后 → 点一次自动进入 S4 并执行 `ns-spi`，停在炉温录入弹窗 → 录入 237.6 → 点一次自动执行 `ns-history`，停在根因审批（`APR-0318-RC-01`）；顾明远批准根因 → 点一次自动生成措施审批（`APR-0318-ACT-01`，单人审批）并停在审批；顾明远直接批准 → 停在报告签核；顾明远签核后结案。
  - 新案件：S0 点一次自动推进到 S2 并停在「范围草稿未填」提示 → 编辑草稿保存 → 点一次自动提交范围审批并停在 pending → 批准后进入 S3 →（未添加假设时点自动推进给出 `hasVerifiableHypotheses` + 添加假设提示，不越过守卫）→ 添加 H1 → 点一次自动进入 S4、执行 `ns-def-spi` 并停在 `ns-def-oven` 炉温弹窗 → 录入 → 点一次自动执行 `ns-def-history` 并停在根因审批。
  - 手动暂停：自动模式下按钮显示「恢复并继续」，一次点击 `resume: true` 先恢复再继续到下一门禁；逐步模式仍是「恢复运行」，点击只恢复。
- **配置 / 参数**：`POST /api/quality/cases/:caseId/advance-to-gate` body `{ "resume"?: boolean }`（默认 `false`）；响应 `{ performed[], stopReason, message, pendingFieldStep, case, approvals }`。
- **提示位置（toast）**：工作台桌面宽度（≥1121px）下 `.toast-viewport` 从右上角下移到步骤条区域（`top: 104px; right: 22px`），不再遮挡标题栏的「暂停 / 关闭调查 / 自动·逐步 / 继续调查」；其它页面与 ≤1120 / 手机端保持右上角（实测 1120 / 1100 / 1024 / 820 / 768 / 390 宽、1–3 行长提示均不与按钮区相交）；工作台底部输入框 / 审批按钮不会被遮挡。
- **自动验收**：`npx vitest run tests/server-api.test.ts -t "自动推进到下一人工门禁"`（2 例）；Playwright 实测见 `docs/assets/workbench.png` 与 `tests` 说明。

### S. 审批简化（单签）与「调查案件 / 人工审批」页整理（2026-12-23）

- **背景**：反馈「调查案件与人工审评感觉很乱，每次审评都需要许多人进行审批」。原试点策略对 actions 在 `quality_lead` 之外按措施类别追加 `process_engineer` / `equipment_engineer` 会签组，典型措施草稿需 3 组会签（顾明远 / 王工 / 李工各切一次账号）；同时案件页顶部 4 个摘要卡与筛选 tabs 计数重复，审批页 3 个概览卡 + 多签 chip 导致信息密度过高。
- **试点审批矩阵（`POL-SMT-PILOT-V3`）**：

  | 审批 kind | `requiredApproverGroups` | 规则 | 审批人 |
  | --- | --- | --- | --- |
  | `scope` | `[['qe','quality_supervisor']]` | 允许同人（`requireSeparateApprover: false`） | QE 或质量主管，1 人 |
  | `root_cause` | `[['quality_lead']]` | 四眼（`requestedBy` 不可自批） | 质量负责人，1 人 |
  | `actions` | `[['quality_lead']]` | 四眼；`actionCountersignEnabled: false` | 质量负责人，1 人 |
  | `report` | `[['quality_lead','customer_quality']]` | 四眼 | 质量负责人或客户质量，1 人 |

- **策略与引擎**：
  - `shared/quality-contract.ts`：`approvalPolicySchema` 新增可选 `actionCountersignEnabled?: boolean`（缺省 / 旧快照视为开启，向后兼容）。
  - `src/quality/harness/run-policy.ts`：`DEMO_APPROVAL_POLICY.actionCountersignEnabled = false`，`policyId = 'POL-SMT-PILOT-V3'`；`createDemoPolicy` 支持覆盖 `approvalPolicy`。
  - `src/quality/harness/investigation-harness.ts`：`buildApprovalTargetAndGroups` 仅当 `policy.actionCountersignEnabled !== false` 时按 `actionPlan.actions[].category` 追加 `process` / `equipment` 会签组；`approval_signed` / 多组签名引擎保持不变，可由企业策略显式开启。
  - `src/server/workflow-service.ts`：`requestActionsApproval` 以 `HARNESS_ACTOR` 写 `approval_requested` Trace actor（审批单 `requestedBy` 仍记录案件负责人并供四眼校验）；时间线 / 自动推进步骤 / toast 文案去掉「会签角色组 / 需多角色会签」，改为「审批角色组」。
  - 种子（重置后）：24 案件 / 3 待审批（`APR-0318-SCP-01` scope、`APR-0312-RC-01` root_cause、`APR-0309-ACT-01` actions 均只需 1 人）/ lastSeq 96（含 3 条 workflow_meta_updated 快照）。
- **页面整理**：
  - `web/src/pages/CasesPage.tsx`：移除顶部 4 个摘要指标卡（进行中 / 待人工 / 已结案 / 写工具）；页头仅显示总数与待审批数；筛选 tabs（全部 / 进行中 / 待人工 / 已结案 / 已取消）已带计数；状态列改为「状态 pill + 轻量优先级文本 P1/P2/P3」（P1 红、P2 灰蓝、P3 灰）；表尾去重文案。
  - `web/src/pages/ApprovalsPage.tsx`：移除 3 个 overview 统计卡；顶部工具栏 = 待处理 / 已处理 / 全部 tabs + 「其中 N 项待你审批 · 写工具关闭 · 超时自动拒绝」；卡片精简为「类型 + 标题 + 状态 chip + 摘要 + 风险 + 元信息（案件 / 发起 / 证据 / 绑定 / 单号）+ 签名要求」，已决定卡显示决定人 / 时间 / 意见。
  - 可操作性聚焦：`isActionable`（角色组命中、当前用户未签、非四眼自批）为真的待审批排在最前，显示琥珀色「待你审批」chip、蓝色边框 / 侧栏、主按钮「去审批」；其余显示「等待QE / 质量主管」等灰色 chip 与次按钮「查看案件」。
  - 单签展示：`requiredApproverGroups.length === 1` 时只显示「需 1 人：质量负责人」单枚提示，不再出现「会签 x/y」；多签时保留会签进度与各角色组 chips。
  - `web/src/styles/pages.css`：删除无用的 `.summary-strip` / `.summary-metric*` / `.approval-overview` / `.approval-stat*` 规则，新增 `.approval-toolbar*`、`.approval-state-chip*`、`.approval-signers*`、`.approval-signer-chip*`、`.case-priority*` 等样式。
- **手工验收**：
  1. 重置数据后以顾明远打开 `/#/approvals`：待处理 3 条，其中 2 条「待你审批」（根因、措施，排前）、1 条「等待QE / 质量主管」（范围）；页面无「会签」字样与 `0/3`。切陈思远：只显示 1 条可审批的范围审批（「待你审批」）。
  2. 0318 单签全流程：陈思远批准范围 → 自动推进停在炉温录入 → 录入 `237.6` → 自动推进停在根因审批 → 切顾明远批准根因 → 自动推进生成 `APR-0318-ACT-01`（`requiredApproverGroups=[['quality_lead']]`）→ 顾明远直接批准（无需切王工 / 李工 / 赵敏）→ 停在 report 审批 → 顾明远签核 → 案件 `completed`；4 张审批单每张 `signatures.length = 1`，Trace 无 `approval_signed`。0312 / 0309 的 actions 同样由质量负责人 1 人批准即可推进。
  3. 多签能力回归：`npx vitest run tests/harness.test.ts -t "countersign"`（显式开启 `actionCountersignEnabled: true` 时仍生成 quality_lead + process_engineer + equipment_engineer 三组，前两组签名写 `approval_signed` 且保持 pending，第三组通过写入 `approval_decided`）。
  4. 响应式：Playwright 实测 1920 / 1440 / 1280 / 1100 / 820 / 390 宽度下 `/#/cases` 与 `/#/approvals` 无页面级横向溢出、无 JS 错误；≤1100 时案件表格沿用 `.table-wrap` 容器内横向滚动；审批卡片在 ≤760 堆叠为单列。
- **自动验收**：`npx vitest run tests/policy.test.ts tests/harness.test.ts tests/server-api.test.ts`；全仓 `npm test` → **19 个测试文件 / 178 个用例**通过；`npm run ci` 通过。

### T. 调查要点透明化：原因 / Agent 处置办法 / 审批身份（2026-12-23）

- **背景**：反馈「想知道每次调查是由于什么原因造成的，agent 的处置办法是什么，需要什么身份去审批，这些都不够清楚明白」。原先根因埋在假设账本里、结构化 `actionPlan` 只在服务端 `workflow_meta` 中未进入 Web 视图、审批人/角色提示分散；现在把三个问题做成贯穿案件列表 / 工作台 / 审批中心的显式信息。
- **数据与共享逻辑**：
  - `web/src/types.ts` 新增 `ActionItem / ActionPlan` 与可选的 `InvestigationCase.actionPlan`；`src/server/view-mappers.ts` 的 `assembleCaseView` 从 `workflow_meta.actionPlan` 投影（S6 生成措施草稿后存在；历史归档案件可为空，不臆造措施）。
  - `web/src/api.ts` 的 `PolicyView.approvalPolicy` 补充 `actionCountersignEnabled?: boolean`。
  - `web/src/lib/labels.ts` 统一角色中文名（`roleLabel / rolesLabel`）、审批短名与措施类别标签（质量 / 工艺 / 设备 / 其他）。
  - `web/src/lib/case-insight.ts`：集中计算
    - `getCaseCauseInsight`：已确认根因 / 待确认候选根因 / 验证中领先假设 / 待生成假设 / 原因待定位 / 未定位 / 历史归档，并给出支持与反证证据数；
    - `getCaseDispositionInsight`：措施草稿状态（待审批 / 已批准 / 被退回·拒绝·超时 / 待生成）与措施类别、负责人、期限；无草稿时说明「待根因确认后生成」「需点击继续调查生成」或「历史归档未保留」；
    - `getCaseApprovalInsight`：待审批（需几人 / 什么角色 / 可审批的演示账号 / 当前身份是否可批及原因）或下一审批门禁（范围 / 根因 / 措施 / 报告需谁审批）、已完成签核人、已关闭 / 未定位；
    - `approvalRuleSummary`：按当前策略渲染全流程审批身份路径（V3：范围 QE / 质量主管（可同人）→ 根因 质量负责人（四眼）→ 措施 质量负责人（四眼）→ 报告 质量负责人 / 客户质量（四眼）；若策略开启 `actionCountersignEnabled` 同时提示按类别追加工艺 / 设备会签）。
  - `web/src/components/ApprovalContext.tsx`：审批上下文组件（「调查原因 / 候选根因 / 范围草稿」+「Agent 处置办法 / 确认后的处置办法 / 下一步」+ 措施清单 `ActionPlanList`，含类别、描述、负责人、期限）。
- **页面落地**：
  - **工作台**（`CaseBrief.tsx`，在步骤条与三栏之间）：`调查原因 / 根因` · `Agent 处置办法` · `当前由谁审批` 三栏要点 + 底部 `审批身份路径`；待审批时显示 `待审批：…`、`需 1 人：质量负责人`、`可审批人：质量负责人（顾明远）`、`当前：顾明远（质量负责人）· 可审批` 或 `需切换为…`，并可点「定位审批卡」。深色审批卡只保留一行「需要审批身份：需 1 人：… · 可审批人：…」+ 角色组 chips + 当前身份提示，不再重复整块事实，保证 1440×900 下倒计时、意见框、批准 / 退回 / 拒绝按钮仍在首屏可见。
  - **人工审批**（`ApprovalsPage.tsx`）：工具栏下方新增 `审批身份路径` 提示条；每张卡片先给 `ApprovalContext`（调查原因 + Agent 处置办法，如 0309 显示质量 / 工艺 / 设备三项措施及负责人、期限），右侧新增「需要审批身份」信息块（`1 人 · 质量负责人` / `可审批人：…`）与当前身份可审批 / 需切换提示；已处理卡片在决定行显示审批身份。
  - **调查案件**（`CasesPage.tsx`）：每行标题下新增三行要点 `原因 / 处置 / 审批`（单行省略，悬停显示全文），例如 0312 显示「候选根因 H1：压装工位行程偏差导致密封圈压缩量不足（待质量负责人确认）」「根因确认后由 Agent 生成围堵与纠正措施草稿」「待你审批 · 需 1 人：质量负责人」。
- **手工验收**：
  1. 重置数据（24 案件 / 3 待审批）后打开 `/#/cases`：每行可见「原因 / 处置 / 审批」；0318 为待定位 / 待根因确认后生成 / 待他人审批 · 需 1 人 QE / 质量主管；0312 为候选根因 H1 / 待根因确认后生成 / 待你审批 · 需 1 人质量负责人；0309 为已确认根因 H1 / 草稿待审批（3 项措施）/ 待你审批 · 需 1 人质量负责人；0305 为历史归档。
  2. 顾明远打开 `/#/cases/QE-2025-0309`：顶部要点显示已确认根因 H1、三项处置措施（质量 林浩 / 工艺 王工 / 设备 李工）、`待你审批 · 需 1 人：质量负责人`、`当前：顾明远（质量负责人）· 可审批`；深色审批卡显示「需要审批身份」并在 1440×900 首屏可见批准按钮。
  3. 顾明远打开 `/#/cases/QE-2025-0312` 批准根因 → 要点立即变为 `已确认根因` + `根因已确认，等待生成围堵与纠正措施草稿` + `下一步审批：措施与验证 · 需 1 人：质量负责人`；点一次「继续调查」生成 `APR-0312-ACT-01` 后，要点列出三项措施（隔离 / 工艺 / 设备），审批卡显示 `待你审批`；批准后停在报告签核，再签核结案。
  4. 顾明远 / 陈思远分别打开 `/#/approvals`：顶部 `审批身份路径`；范围审批卡显示「调查缘起 · 范围草稿」+「下一步」+ `需要审批身份 1 人 · QE / 质量主管`（陈思远可审批、顾明远需切换）；根因审批卡显示候选根因 H1 与支持 / 反证证据；措施审批卡逐条列出 3 项措施。
  5. 多视口：1920 / 1440 / 1280 / 1100 / 820 / 390 宽度下 `/#/cases`、`/#/approvals` 无页面级横向溢出、无 JS 错误；工作台要点条在 ≥1121px 三栏、≤1120px 纵向堆叠；`/cases` 表格 ≤1100 时沿用 `.table-wrap` 内部横向滚动。
- **自动验收**：`tests/server-api.test.ts` 断言种子 `QE-2025-0309` 与 0318 actions 发起后的 `case.actionPlan` 已随视图返回；`npx vitest run tests/server-api.test.ts`（19 例）与 `npm test`（19 文件 / 178 用例）通过；`npm run ci` 通过。截图见 `docs/assets/workbench.png`、`docs/assets/approvals.png`、`docs/assets/cases-brief.png`。

### U. 生产上线加固与真实可用性修复（2026-12-23）

- **背景**：用户要求「真实上线，缺陷还是很明显的」。代码审计发现并修复以下上线阻塞 / 明显缺陷：默认 demo 免登录 + 任意重置、生产空库被灌入演示种子、生产未托管构建后的 Web、无请求体上限 / 安全响应头 / 就绪探针、新建案件 S3 不自动生成假设（要求人工先加）、报告页硬编码 0318 演示内容、Trace 页硬编码 0318 导致新库 / 新案件崩溃、空库 `/` 落到「未找到案件」、新建案件责任人硬编码陈思远、溯源页 / 审计页写死演示人员、Pi 调查 API 无界面入口。
- **生产部署守卫（`src/server/deploy-config.ts` + `index.ts`）**：
  - `resolveDeployMode`：`QUALISLEUTH_DEPLOY_MODE=production` 或 `NODE_ENV=production`（可用 `QUALISLEUTH_DEPLOY_MODE=development` 显式覆盖）；`resolveDeployConfig(env, auth)` 在启动前 fail-fast：
    - 生产必须 `QUALISLEUTH_AUTH_MODE=sso`，否则抛错（禁止 demo 免登录回落）；
    - 生产必须 `QUALISLEUTH_SSO_JWKS_URL` 或 `QUALISLEUTH_SSO_PUBLIC_KEY`（RS256 / ES256）；拒绝仅 HS256 共享密钥；
    - **P0-1 补强（2026-12-24）**：生产必须 `QUALISLEUTH_POLICY_FILE`（`RunPolicySnapshot` JSON 经 `runPolicySnapshotSchema` 启动校验，禁止内置演示策略）与 `SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`（禁止默认 `DemoSourceHub`）；`index.ts` 加载外部策略并传入服务；
    - 生产 `seedDemoData=false`（首次启动为空库，不自动重放演示案件）、`demoResetEnabled=false`、`maxBodyBytes` 默认 1 MiB（`QUALISLEUTH_MAX_BODY_BYTES`，1024–16 MiB）。
  - 开发模式可用 `QUALISLEUTH_SEED_DEMO=0` / `QUALISLEUTH_DEMO_RESET=false` 显式空库联调 / 关闭重置。
  - `index.ts`：`seed: deploy.seedDemoData`；传入 `createApp` 的 `demoReset / maxBodyBytes / deployMode / staticDir`；后台 sweep 增加重入保护；`npm start` 脚本；日志打印部署模式 / 认证 / 种子 / 重置 / 请求体上限（不含密钥）。
  - **同源托管**：`QUALISLEUTH_WEB_DIST`（默认 `web/dist`）存在 `index.html` 时，Host API 直接托管静态资源并对非 `/api` 路由做 SPA 回退（缺失带扩展名资源不致返回 HTML）；`/api/*` 未命中保持 JSON 404。
- **API 加固（`src/server/app.ts`）**：
  - 请求体流式读取并限制大小：超限返回 **413 `PAYLOAD_TOO_LARGE`**（不再一次性无上限读入）；非法 JSON 仍 400 `VALIDATION_FAILED`。
  - 全 `/api/*` 响应头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`Cache-Control: no-store`，HTTPS / `X-Forwarded-Proto=https` 时追加 HSTS；HTML 报告导出追加严格 CSP（仅内联样式）。
  - `GET /api/ready`：校验 SQLite 可读 + Trace 可访问，返回 `{ ok, lastSeq, cases, approvalsPending, seeded, ... }`，失败 503 `NOT_READY`；`GET /api/health` 追加 `deployMode / demoResetEnabled / uptimeSec`。
  - `POST /api/quality/demo/reset`：仅 `auth.mode=demo && demoResetEnabled` 可用，否则 **404 `DEMO_RESET_DISABLED`**（SSO 模式始终禁用）。
  - `bootstrap` 追加 `authMode / demoMode / demoResetEnabled / deployMode / piRuntime`。
- **Agent 真实可用性**：
  - **S3 自动假设**（`src/server/hypothesis-templates.ts` + `workflow-service`）：范围审批通过进入 S3 时若案件无假设，由 Agent 记录 `hypothesis_created`（actor `Pi Runtime`）自动生成 6M1E 初始假设——SMT / 回流焊场景 5 条（设备→来料→方法→测量→环境，H1 带 planned `verificationProbe`），其它场景 4 条（设备→来料→方法→测量）；全部 `open`、无任何支持 / 反证证据、不预设根因；人工仍可追加 / 修订。升级前停在 S3 且无假设的案件在「继续调查」时自动补齐。新案件从空库到 S3→S4→S5 根因审批无需人工先填假设。
  - **Pi 只读调查入口**：工作台「Agent 调查进展」头部新增 `Pi 只读调查` 按钮（S4 且未暂停 / 无待审批可用；未配置时禁用并提示需设置 `QUALISLEUTH_PI_*` 或 `QUALISLEUTH_PI_AGENT_DIR`），调用 `POST /cases/:id/pi/investigate`，结果 / 工具调用数 / 证据编号写入 toast 与时间线，仍经 ToolProxy 与人工门禁。
- **报告生成页动态化（`web/src/pages/ReportsPage.tsx` 重写）**：不再硬编码 0318 的团队 / 事实 / 措施 / 证据编号。按当前账号范围内案件下拉选择，调用 `GET /api/quality/cases/:id/report` 获取真实版本；D1 团队取案件负责人 + 措施清单工艺 / 设备责任人 + 报告签核人；D2 取案件缺陷、范围、结构化事实与 Evidence；D3 取 `actionPlan` 与 actions 审批状态；D4 取领先假设、支持 / 反证证据、缺失项与并行假设；D5–D8 固定说明；右侧展示真实版本 / 哈希 / 状态 / 签核人 / 未决项 / 关键证据索引。支持未装配、草稿待签核、已签核、历史归档无正文、案件已关闭等状态；导出 PDF 仍走服务端 Chromium。
- **其他缺陷修复**：
  - 空库 `/` 回退到调查案件页并显示「还没有调查案件」+ 新建 CTA；`/reports`、`/trace` 空库显示空态不崩溃；`TracePage` 不再硬编码 `QE-2025-0318`。
  - `CasesPage` 新建案件责任人默认当前登录用户且下拉来自当前目录（不再写死 3 个演示姓名）。
  - `Sidebar` / `SettingsPage`：SSO / 生产模式隐藏演示身份切换列表与「重置演示数据」，仅展示当前登录身份与「生产数据保护」提示。
  - `AuditPage` 角色卡由 `users` / 当前 Principal 与能力表动态生成（服务账号仍固定展示），不再展示虚构 `.demo` 邮箱与写死角色；`KnowledgePage` 空库显示「知识库为空」。
  - 部署产物：`Dockerfile`（Node 24 + Chromium + 中文字体 + 非 root 用户 + `/data` volume + `/api/ready` healthcheck）、`.dockerignore`、`.env.production.example`（含生产必填项与注入占位符）。
- **手工 / 自动验收**：
  - `tests/production.test.ts`（8 例）：部署守卫（生产 demo / HS256 抛错、JWKS 配置、外部策略文件与 HTTP Source Hub 必填、开发覆盖）、外部策略加载与校验（合法 / 非法 JSON / schema 错 / 文件缺失）、禁用重置 + 安全响应头 + `/api/ready` + bootstrap 部署字段、413 超大请求体与非法 JSON、生产空库启动 + 新建案件 + 自动推进 S0→S2、静态托管 + SPA 回退 + API JSON 404、SMT / 通用假设模板。
  - CLI：`NODE_ENV=production QUALISLEUTH_AUTH_MODE=demo` 与 `...AUTH_MODE=sso QUALISLEUTH_SSO_SECRET=...` 均在启动时报清楚原因退出（exit 1）。
  - 真实生产配置临时实例（8897，JWKS，临时空库目录）：启动日志显示 `部署模式：production ... 演示种子：关闭；演示重置：禁用`；`/api/health` 200；`/api/ready` 200（cases 0）；`/api/quality/bootstrap` 401；`POST /api/quality/demo/reset` 404；`/` 与 `/cases/...` 返回构建后的 `index.html`。
  - 开发空库（`QUALISLEUTH_SEED_DEMO=0`）Playwright：`/` 显示调查案件空态；`/reports`、`/approvals` 空态正常；新建 `QE-2025-0001`（owner 默认陈思远）→ S0→S2 → 范围草稿 → 批准 → S3 自动生成 `H1–H5`（均 open）→ 继续调查到 S4 / SPI / 炉温录入 237.6 → 相似案例 → S5 候选根因 `H1 supported`（`APR-0001-RC-01`，需质量负责人 1 人）。
  - 报告页 Playwright（1440×900）：0318 初始未装配（无硬编码「王工」）；切 0309 显示真实措施清单（隔离 2,160 件等）；切 0305 显示历史归档无正文；推进 0318 到报告草稿后显示「当前为草稿 · 尚未签核（v1.0）」与报告措施；签核后显示「已签核归档（v1.0）」与「导出已签核 PDF」，version 落库 `v1.0:signed`。
  - `npm run ci`：**19 个测试文件 / 178 个用例**通过、核心 + Web 构建通过、0 vulnerabilities。

---

## 3. 新增 API / 环境变量速查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `PATCH` | `/api/quality/cases/:caseId/scope` | 保存结构化范围草稿（`batches === lotIds.length`、禁止 `confirmed=true`、账号数据范围校验；待审批 / 已确认 → 409） |
| `POST` | `/api/quality/cases/:caseId/advance` | 推进 `{ to? }`：S0→S1（`intakeIdentified`）、S1→S2（`keyFactsTraceable`）；其他阶段 409 |
| `POST` | `/api/quality/cases/:caseId/advance-to-gate` | **R** 自动推进到下一人工门禁：body `{ resume?: boolean }`；返回 `{ performed[], stopReason, message, pendingFieldStep, case, approvals }`；`stopReason` = `pending_approval｜field_input｜scope_edit_required｜human_review｜completed｜unlocated｜closed｜paused｜blocked｜no_action`；每步仍走 Harness 守卫 / Trace / SSE；范围外 403、只读 409、不存在 404 |
| `POST` | `/api/quality/cases/:caseId/scope/submit` | 提交范围审批（绑定草稿哈希；需 `lotIds.length ≥ 1`；仅 S2；返回 201） |
| `GET` | `/api/quality/approvals?status=&mine=1` | 按数据范围过滤；`mine=1`（或 `true`）返回当前身份可处理的待审批 + 自己已签署 / 已决定的审批（可叠加 `status=pending` 只看待办）（A2） |
| `GET` | `/api/quality/cases/:caseId/report` | 报告视图：`version / content / contentHash / citationCheck / status / approval / versions[]`；范围外 403（A2） |
| `GET` | `/api/quality/cases/:caseId/reports/:version/export?format=md\|html\|json\|pdf` | 导出报告：草稿带水印（`X-Report-Watermark: draft`），已签核 `none`；`pdf` 由服务端 Chrome 渲染，无渲染器 503 `PDF_RENDERER_UNAVAILABLE`（B5）；不存在 404、范围外 403 |
| `GET` | `/api/quality/notifications?caseId=` | SLA 提醒 Outbox 列表（含 `channel / deliveryStatus / attempts / lastError / sentAt / nextAttemptAt / recipients`）；范围外 caseId 403（A2/A3） |
| `POST` | `/api/quality/sla/run` | 手动触发一次 SLA 扫描（服务端每 2s 自动执行）；配置外部通道时新通知落 `pending` |
| `POST` | `/api/quality/notifications/dispatch` | 投递待发送通知 → `{ channel, attempted, sent, failed, scheduled, pending }`（A3） |
| `POST` | `/api/quality/maintenance/cleanup` | 清理过期幂等键 + 30 天前非 pending 通知 → `{ deletedIdempotencyKeys, deletedNotifications, cutoff }`（A4） |
| `GET` | `/api/quality/stream`、`/api/quality/cases/:caseId/events?afterSeq=` | SSE：按当前身份 `dataScope` 过滤广播与重放；案级流范围外 403（A2） |
| `GET` | `/api/quality/trace/export?caseId=` | Trace 导出：按 `dataScope` 过滤；跨范围 caseId 403（A2） |
| `GET` | `/api/health` | 存活 + `policyId / authMode / piRuntime { configured, mode, provider, model, api, baseUrl }`（C1，不含密钥） |
| `POST` | `/api/quality/cases/:caseId/pi/investigate` | **C1** Pi Runtime 真实模型调查（仅 S4、只读取证）：body `{ task? }`（≤1000 字）；返回 `{ runId, status, errorCode?, finalMessage, usage, model, toolCalls[], evidenceIds[], case, approvals }`；503 `PI_RUNTIME_NOT_CONFIGURED` / 409 `GATE_BLOCKED`·`PI_RUN_IN_PROGRESS` / 403 |
| `GET` | `/api/auth/sso/login` | **C2** OIDC 授权码登录：302 到 IdP `authorizeUrl`（`response_type=code / client_id / redirect_uri / scope / state`）+ HttpOnly `ql_sso_state`（`Path=/api/auth/sso`，600s）；未配置 → 404 `SSO_OIDC_NOT_CONFIGURED` |
| `GET` | `/api/auth/sso/callback` | **C2** IdP 回调：校验 state（Cookie 双提交 + HMAC + 过期）→ `POST tokenUrl` 换 `id_token` → JWKS / 公钥验签并映射 Principal → 下发 HttpOnly `ql_sso_session` → 302 `postLoginRedirect`（默认 `/`）；400 `SSO_STATE_INVALID` / 401 `SSO_LOGIN_FAILED`·`SSO_TOKEN_INVALID` / 502 `SSO_TOKEN_EXCHANGE_FAILED` |
| `POST` | `/api/auth/logout` | demo 清 Cookie；**C2** sso 模式销毁服务端会话并清除 `ql_sso_session` / `ql_sso_state` |

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Host API 监听 |
| `QUALISLEUTH_DATA_DIR` | `./data` | SQLite + `trace.jsonl` + `locks/` + `pi-agent/`（Pi 生成模式配置） |
| `QUALISLEUTH_SWEEP_MS` | `2000` | 超时 / SLA / 通知投递 / 跨进程同步扫描间隔；`<= 0` 关闭周期任务（清理任务每 30 个周期执行一次） |
| `QUALISLEUTH_AUTH_MODE` | `demo` | `demo`（Cookie / `X-Demo-User` / 默认演示账号）或 `sso`（Bearer JWT + OIDC 会话 Cookie，无默认账号回落） |
| `QUALISLEUTH_SSO_JWKS_URL` / `QUALISLEUTH_SSO_PUBLIC_KEY` | — | `sso` 模式推荐配置：RS256 / ES256 验签（JWKS 自动刷新轮换 / 静态 PEM 公钥，PEM 内换行可写 `\n`） |
| `QUALISLEUTH_SSO_ISSUER` / `QUALISLEUTH_SSO_AUDIENCE` | — | 校验 `iss` / `aud`（OIDC 登录时 `aud` 未设置默认 `clientId`） |
| `QUALISLEUTH_SSO_ALGORITHMS` | `RS256,ES256` | 允许的签名算法白名单（HS256 不在默认白名单） |
| `QUALISLEUTH_SSO_SECRET` | — | 仅本地测试兼容：HS256 共享密钥（≥16 字节）；与 JWKS / 公钥同时配置时优先非对称 |
| `QUALISLEUTH_SSO_AUTHORIZE_URL` / `TOKEN_URL` / `CLIENT_ID` | — | **C2** OIDC 授权码登录三项必填（同时配置才启用；缺一启动抛错） |
| `QUALISLEUTH_SSO_CLIENT_SECRET` | — | 机密客户端 Token 交换（`client_secret_post`）；可回退作为 state HMAC 密钥（仅开发/测试；生产需显式 ≥32 字节 `QUALISLEUTH_SSO_STATE_SECRET`，禁止内置固定回退） |
| `QUALISLEUTH_SSO_REDIRECT_URI` / `SCOPE` / `POST_LOGIN_REDIRECT` / `SESSION_TTL_SEC` | 按请求 Origin 拼 `/api/auth/sso/callback` / `openid profile` / `/` / `28800` | OIDC 回调地址、scope、登录后站内跳转（`//evil` 等回退 `/`）、会话 Cookie 有效秒数 |
| `QUALISLEUTH_PI_AGENT_DIR` | — | **C1** 复用已有 Pi agent 目录（含 `models.json` / `settings.json` / `auth.json`）；配置即启用 Pi 调查 |
| `QUALISLEUTH_PI_BASE_URL` / `MODEL` / `API_KEY` | — | **C1** 生成模式：模型端点 base URL、模型 ID、密钥（三者缺一启动抛错） |
| `QUALISLEUTH_PI_API_KEY_ENV` | — | **C1** 密钥引用其他环境变量名（生成的 `models.json` 只写 `$<VAR>`，不落明文） |
| `QUALISLEUTH_PI_PROVIDER` / `API` / `MAX_TURNS` / `TIMEOUT_MS` / `CWD` | `qualisleuth` / `openai-completions` / 策略值 / `120000` / 进程 cwd | **C1** 生成目录的 provider / 协议、最大轮数、超时（超时 `bridge.abort`）、Pi 工作目录 |
| `NOTIFY_CHANNEL` | 推断 | **C4** `webhook` / `smtp` / `wecom` / `dingtalk` / `feishu` / `sse`（`none`，仅 SSE）；未设置时按 `NOTIFY_WEBHOOK_URL` → `NOTIFY_SMTP_HOST`/`SMTP_HOST` → `NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER` 推断 |
| `NOTIFY_WEBHOOK_URL` / `NOTIFY_WEBHOOK_TOKEN` / `NOTIFY_WEBHOOK_SECRET` / `NOTIFY_WEBHOOK_TIMEOUT_MS` | — | 通用 Webhook 通知通道（Bearer Token / HMAC-SHA256 签名） |
| `NOTIFY_SMTP_HOST` / `PORT` / `SECURE` / `USER` / `PASS` / `FROM` / `RECIPIENT_DOMAIN` / `TIMEOUT_MS` | 回退 `SMTP_*` / 默认 587、465→secure、10s | **C4** SMTP 邮件通道（`NOTIFY_SMTP_RECIPIENT_DOMAIN=corp.example` 将 `@qualisleuth.example` 快照地址重写为企业域） |
| `NOTIFY_IM_WEBHOOK_URL` 或 `NOTIFY_<WECOM\|DINGTALK\|FEISHU>_WEBHOOK_URL`；`NOTIFY_IM_SECRET` 或 `NOTIFY_<PROVIDER>_SECRET` | — | **C4** 企微 / 钉钉 / 飞书群机器人 Webhook（钉钉、飞书配置密钥时自动加签） |
| `QUALISLEUTH_CHROME_PATH` / `CHROME_PATH` | 自动探测 | 服务端 PDF 渲染使用的 Chrome / Chromium / Edge 路径 |
| `SOURCE_HUB_MODE` | `demo` | `demo`（DemoSourceHub）或 `http`（HttpSourceHub） |
| `SOURCE_HUB_BASE_URL` | — | `http` 模式必填（可指向 `npm run source-hub` 参考网关 `http://127.0.0.1:9911`） |
| `SOURCE_HUB_TOKEN` / `SOURCE_HUB_TIMEOUT_MS` | — / `15000` | 网关凭据 / 请求超时 |
| `SOURCE_HUB_GATEWAY_PORT` / `HOST` / `TOKEN` | `9911` / `127.0.0.1` / — | **C3** 参考 Source Hub 网关监听与 Bearer 鉴权（`npm run source-hub`） |
| `TRACE_WRITER_URL` / `TRACE_WRITER_TOKEN` / `TRACE_WRITER_CLIENT_ID` | — | **C5** Host 接入中央 Trace 单写者（`RemoteTraceStorage` + 分布式案件锁）；未设置时使用本地 JSONL + 文件锁 |
| `TRACE_WRITER_PORT` / `HOST` / `TOKEN` / `DATA_PATH` | `8790` / `127.0.0.1` / — / `./data/trace-writer.jsonl` | **C5** Writer 监听、Bearer 鉴权、持久化 JSONL（`DATA_PATH=''` 为内存） |

### SQLite 表 / 迁移增量

| 表 | 关键列 | 说明 |
| --- | --- | --- |
| `notifications` | `id PK, case_id, approval_id, kind, due_at, created_at, payload_json, channel, delivery_status, attempts, last_error, sent_at, next_attempt_at, UNIQUE(approval_id, kind)` | SLA 到期前提醒 Outbox（kind = `reminder_30m` / `reminder_5m`）；`channel` 默认 `sse`、`delivery_status` 默认 `sent`；旧库启动自动 `ALTER TABLE ADD COLUMN` 补列（A3/A4） |
| `report_versions` | `(case_id, version) PK, content, content_hash, citation_check, status, created_at, updated_at, signed_at, signed_approval_id` | 8D 报告版本：`pending_signoff` → `signed` |
| `idempotency_keys` | `(principal_id, route, key) PK, request_hash, response_json, created_at, expires_at` | 持久化幂等键（24h）；`cleanupExpired` 清理已过期记录 |
| `sso_sessions` | `id PK, principal_json, created_at, expires_at`（索引 `expires_at`） | P0-4 共享 SSO 会话存储；多实例共用 SQLite 时可跨实例读取 / 注销，`cleanupExpired` 清理过期行 |
| 其余 | `cases / approvals / case_projections / workflow_meta / trace_index` | 见 P0-8 文档；P0-3 起 `workflow_meta` 与 `report_versions` 可从 Trace `workflow_meta_updated` / `report_drafted.content` 重建 |

### 契约与文件增量

- `Evidence.dedupeKey?: string`（可选，兼容历史证据）；`TRACE_EVENT_TYPES` 新增 `evidence_reused`（fold 审计事件）
- `RunPolicySnapshot.approvalReminderMinutes: number[]`（默认 `[30, 5]`；读取旧策略快照自动补默认值）
- `NextStep.probeContext?: { line?, oven?, zone?, recipe?, targetHypothesisId? }`（A1 通用模板探针上下文；可选，旧数据兼容；`SCHEMA_VERSION` 仍为 2）
- 新增文件（AB）：`src/server/notifications.ts`（通道接口 / `WebhookNotificationChannel` / 工厂 / 收件人解析）、`src/server/report-pdf.ts`（Chrome 路径解析 / `renderHtmlToPdf` / 错误类型）、`.github/workflows/ci.yml`；新增测试 `tests/notifications.test.ts`、`tests/sso.test.ts`
- 新增文件（C 批次）：`src/server/pi-investigation.ts`（Pi 配置解析 / 生成 `models.json`+`settings.json` / 摘要）、`src/server/sso-oidc.ts`（state 签名 / 授权 URL / 授权码交换 / Cookie 工具）、`src/server/source-hub-gateway.ts`（参考 Source Hub 网关，可独立运行）、`src/server/trace-writer.ts`（Trace 单写者 + 租约服务）、`src/quality/trace/remote-trace-storage.ts`（`RemoteTraceStorage` / 租约客户端 / `RemoteLeaseLocker`）；`src/server/workflow-service.ts` 新增 `runPiInvestigation` / `traceStorage` / `caseLock` 选项，`app.ts` 新增 `/pi/investigate`、`/auth/sso/login|callback`、`/auth/logout`（sso），`auth.ts` 新增 `SsoSessionStore` / `OidcLoginConfig` / OIDC 环境变量 / 会话 Cookie 解析，`harness` 新增 `distributedLock`
- 自动推进（R）：`src/server/workflow-service.ts` 新增 `advanceToNextGate` 与导出类型 `AutoAdvanceStopReason` / `AutoAdvancePerformed`，`app.ts` 新增 `POST /api/quality/cases/:caseId/advance-to-gate`；`web/src/api.ts` 新增 `advanceToNextGate` 与 `AutoAdvanceResult` 类型，`AppStore` 新增同名 action 并 `applyState` 同步返回投影，`WorkbenchPage.tsx` 新增 `runMode`（`localStorage` 键 `qualisleuth.runMode`，默认 auto）、`runAutoAdvance`、`自动 / 逐步` 开关与动态按钮文案；`workbench.css` 新增 `.run-mode-toggle` / `.run-mode-btn` 样式
- 新增测试（C 批次）：`tests/pi-e2e.test.ts`（3）、`tests/sso-oidc.test.ts`（5）、`tests/source-hub-gateway.test.ts`（4）、`tests/notification-channels.test.ts`（4）、`tests/multi-host-writer.test.ts`（3）；`tests/server-api.test.ts` 新增自动推进 2 例（17 → 19 例）→ 全仓 **18 个文件 / 162 个用例**
- 审批简化与页面整理（S，2026-12-23）：`shared/quality-contract.ts` 新增 `approvalPolicySchema.actionCountersignEnabled?`；`run-policy.ts` 策略 `POL-SMT-PILOT-V3`（`actionCountersignEnabled: false`）与 `createDemoPolicy({ approvalPolicy })` 覆盖；`investigation-harness.ts` 仅开启时追加 actions 会签组；`workflow-service.ts` 发起人 / 文案；`CasesPage.tsx`、`ApprovalsPage.tsx`、`RightRail.tsx`、`WorkbenchPage.tsx`、`pages.css`；`tests/harness.test.ts` 新增试点单签 1 例（原多签用例显式开启 `actionCountersignEnabled: true`）→ 全仓 **19 个文件 / 178 个用例**
- 调查要点透明化（T，2026-12-23）：`web/src/types.ts` 新增 `ActionItem / ActionPlan` 与 `InvestigationCase.actionPlan`；`src/server/view-mappers.ts` 投影 `workflow_meta.actionPlan`；`web/src/api.ts` `PolicyView.approvalPolicy.actionCountersignEnabled?`；新增 `web/src/lib/case-insight.ts`、`web/src/components/ApprovalContext.tsx`、`web/src/pages/workbench/CaseBrief.tsx`；`labels.ts` 角色 / 措施类别标签；`CasesPage.tsx` 三行要点；`ApprovalsPage.tsx` 审批身份路径条 + 审批上下文 + 需要审批身份块；`RightRail.tsx` 需要审批身份行；`tests/server-api.test.ts` 增加 `actionPlan` 视图断言；新增截图 `docs/assets/cases-brief.png`，更新 `docs/assets/workbench.png`、`docs/assets/approvals.png`
- 新增脚本（`package.json`）：`npm run source-hub`（参考 Source Hub 网关）、`npm run trace-writer`（Trace 单写者）；`npm run ci` 不变（自动覆盖新增测试）
- 新增依赖：`jose@^6.3.1`（RS256/ES256 + JWKS）、`playwright-core@^1.66.1`（驱动本机 Chrome，不下载浏览器）、`nodemailer@^10.6.10`（SMTP；`@types/nodemailer` 为 devDependency）；`npm audit` 仍 0 vulnerabilities

---

## 4. 验收截图与产物

- 新建案件范围草稿编辑弹窗与 S2 状态：`docs/assets/p08-newcase-scope-modal.png`（如未生成可由 `npm run dev:all` 复现，步骤见 §2.A）。
- 调查要点透明化（2026-12-23 更新，Playwright 1440×900 实测）：
  - `docs/assets/workbench.png`：S6 措施待审批工作台，顶部「调查原因 / Agent 处置办法 / 当前由谁审批」要点条 + 审批身份路径，深色审批卡含「需要审批身份」与可直接操作的批准 / 退回 / 拒绝按钮；
  - `docs/assets/approvals.png`：人工审批中心，顶部审批身份路径条 + 每卡「调查原因 / Agent 处置办法」上下文 + 右侧「需要审批身份」块；
  - `docs/assets/cases-brief.png`：调查案件列表，每行「原因 / 处置 / 审批」三行要点。
- 生产上线加固（2026-12-23，Playwright 实测）：
  - `docs/assets/reports-draft.png`：报告生成页已重写为动态案件 / 版本渲染（0318 v1.0 草稿 · 待签核，真实措施清单 / 根因 / 事实 / 证据索引）；
  - `docs/assets/newcase-s3-auto-hypotheses.png`：空库新建 `QE-2025-0001` 批准范围后进入 S3，Agent 自动生成 H1–H5 初始假设（均待验证、无预设根因）；
  - `docs/assets/empty-cases.png`：生产空库 / 无案件时的调查案件空态（新建调查入口）。
- 其余证据：`docs/assets/p08-workbench.png`、`p08-approvals.png`、`p08-trace.png`（P0-8 第一轮）；报告导出 HTML 可由 `GET /api/quality/cases/QE-2025-0318/reports/v1.0/export?format=html` 直接查看。
- AB 批次（Playwright 实测截图）：
  - `docs/assets/ab-newcase-s4-template-probes.png`：新建案件 `QE-2025-0319` 进入 S4 后自动生成 3 条通用模板探针（SPI 锡厚 / 现场炉温复测 / 相似历史案例）与右侧建议卡；
  - `docs/assets/ab-cases-zhou-scope.png`：切换「周岚」后案件列表仅显示其数据范围内案件（`QE 2025 0312`），当前打开案件不在新范围时自动回到列表；
  - 其余实测产物（临时，不随仓库提交）：`03-newcase-s4-template-probes.png`、`04-newcase-s5-rootcause.png`、`05-newcase-completed.png`、`06b-reports-signed-pdf.png`、`07-cases-zhou.png`、`08-0312-zhou.png`、`09-cases-lead.png`、`ab-0319-report.pdf`（408 KB A4 PDF，含页脚页码；新案件 v1.0 报告较短为 1 页）。

---

## 5. 仍属后续（本轮未做 / 有意保留）

| 项 | 现状 | 下一步 |
| --- | --- | --- |
| 真实厂商模型在线调用 | **C1 已完成 Pi Runtime 真实模型接入链路**：`POST /cases/:id/pi/investigate` → 真实 Pi SDK 会话 → 模型工具调用 → Host ToolProxy → Evidence / Trace / 时间线；本地 OpenAI 兼容 Mock 模型 + 真实 SDK / HTTP / Host 端到端测试通过（3 例） | 提供有效模型凭据（`QUALISLEUTH_PI_BASE_URL/MODEL/API_KEY` 或 `QUALISLEUTH_PI_AGENT_DIR`）后按 §2.M 三步做真实厂商在线调用，评测成本 / 延迟 / 输出稳定性；由 Pi 自主驱动 S4 探针状态机（替换确定性探针参数）与更多 6M1E 探针类型 |
| 真实 QualiRoot SSO 网关联调 | ✅ RS256 / ES256 + JWKS / 静态公钥、iss / aud / 算法白名单 / kid 轮换（`tests/sso.test.ts` 6 例）；**C2 OIDC 授权码登录 + HttpOnly 会话 Cookie + Web 登录入口**（`tests/sso-oidc.test.ts` 6 例，本地 Mock IdP） | 用真实 QualiRoot IdP 注册客户端（回调 `/api/auth/sso/callback`，签发 `sub / name / roles / dataScope / iss / aud / exp`）并按 §2.N 联调；多实例共享会话存储 / 粘性会话；refresh token、RP-Initiated Logout、PKCE |
| 真实 Source Hub 部署 | ✅ HttpSourceHub + **C3 参考 Source Hub 网关**（独立 HTTP 服务、Bearer、契约校验、`X-Request-Id`、4 工具）已通过 Host → ToolProxy → HttpSourceHub → 网关真实 HTTP 测试（4 例） | 用企业 MES / SPC / 知识库 Adapter 替换参考网关的 `DemoSourceHub` 上游并按 §2.O 部署；网关侧补充限流、mTLS / 网关鉴权、审计日志与生产健康检查 |
| 多主机部署 | ✅ **C5 Trace 单写者服务 + `RemoteTraceStorage` + 分布式案件租约锁**：两 Host 共享 SQLite + Writer 并发审批 200/409、中央哈希链完整（3 例）；单机多进程文件锁保留 | 新 Host 的 SQLite 投影从 Trace 重建（或迁移 Postgres）；共享事件总线（Redis Streams / NATS）替代 `refreshExternal` 轮询；Writer 高可用 / 备份；Writer 持久化改为 fsync / 共享存储 |
| Pi 驱动的进一步探针规划 | ✅ S3→S4 通用模板探针已落地（`ns-def-spi` / `ns-def-oven` / `ns-def-history`，`probeContext` + 策略规则驱动）；Pi 调查可使用 4 个只读工具取证 | 更多探针类型（6M1E 模板 / X-Ray / 切片 / 设备日志）；由 Pi 输出结构化的探针参数 / 假设更新建议并经 Harness 校验后推进 `nextSteps` |
| 通知通道 | ✅ Outbox 状态机 + Webhook + **C4 SMTP 邮件 + 企微 / 钉钉 / 飞书群机器人**（加签、错误分类、退避、审计）；收件人为演示目录占位地址 | 多通道并发扇出与每通道独立重试计数；接入生产联系人目录 / 邮箱映射；多实例选主调度避免重复投递 |
| PDF 导出 | ✅ 服务端 Chromium（`playwright-core` + 本机 Chrome）A4 渲染、页码页脚、草稿横幅 + 斜向水印 / 已签核无水印、内存缓存、无渲染器 503 | 生产镜像内置固定版本 Chromium 或有沙箱的渲染服务；如需封面 / 签核页版式与归档存储可继续扩展 |
| 数据范围读路径过滤 | ✅ `GET /cases`、bootstrap、详情 403、approvals（含 `mine=1`）、notifications、Trace / trace 导出、报告 / 导出、SSE 广播与重放均按 `Principal.dataScope` 过滤 | 数据量增大后下推到 SQL 查询 / 分页；审计日志与评测数据按范围过滤（当前 P0-5 替代评测集为全局合成夹具） |
| 评测与观测 | **已补齐降级替代（P0-5，替代证据）**：`src/evaluation/synthetic-eval-set.json`（23 条合成夹具，单人标注 + AI 模型复核）+ 实时执行器 + `GET /api/quality/evaluation` + 动态评测页；真实线上指标**确实缺失** | 企业质量专家按盲法独立标注真实脱敏案件、双人 + 仲裁、时间切分与上线阈值（升级路径见 `docs/10-resource-constrained-acceptance.md`）；线上指标埋点需真实流量 |
| 持久化演进 | SQLite（`node:sqlite`）单机 + WAL + busy_timeout；Trace 本地 JSONL 或多主机 Writer | 高并发 / 多主机里程碑迁移 Postgres（幂等键 / Outbox 可用 `FOR UPDATE SKIP LOCKED`），投影重建与读写分离 |
| 依赖安全审计 | ✅ `overrides.semver = 7.8.6`；`npm audit` 当前 **0 vulnerabilities**；`npm run ci` 含 `npm audit --audit-level=high`，`.github/workflows/ci.yml` 每次 push / PR 执行（19 文件 / 178 用例通过） | 升级 Pi SDK / Vite / Hono / nodemailer 时复查依赖与审计；生产构建镜像只装运行期依赖并定期扫描 |
| 调查要点透明化（原因 / 处置 / 审批身份） | ✅ 工作台顶部 `案件要点` 三栏 + 审批身份路径；人工审批卡片「调查原因 / Agent 处置办法」上下文 + 右侧「需要审批身份 / 可审批人 / 当前身份」；调查案件列表每行 `原因 / 处置 / 审批` 三行要点；`InvestigationCase.actionPlan` 从 `workflow_meta.actionPlan` 投影；`web/src/lib/case-insight.ts` 统一计算根因阶段、处置草稿状态与审批门禁（固定/动态策略路径） | 如需展示措施执行进度（负责人回填 / 验证结果），需接入执行侧数据；更多动作类别或自定义审批矩阵可在 `policy.approvalPolicy` 中配置后由页面自动读取；可为审批上下文增加原文证据抽屉跳转 |
| 试点审批矩阵与单签 | ✅ 2026-12-23 试点 V3：每类审批 1 名合资格审批人通过即可（actions 关闭按类别追加会签组，`actionCountersignEnabled: false`）；多签引擎 / `approval_signed` 保留并通过显式开启策略的测试；审批页按「当前身份可审批」排序并简化信息层级 | 由业务方在正式推广前确认是否对高风险措施恢复按类别会签（将策略 `actionCountersignEnabled` 设为 `true` 即可）或配置委派 / 代理；审批批量处理与移动端卡片流式列表可按需补充 |
| 生产部署与安全 | ✅ `QUALISLEUTH_DEPLOY_MODE=production` / `NODE_ENV=production` 强制 sso + JWKS / 静态公钥、拒绝 demo 与 HS256；生产强制外部策略 + HTTP Source Hub；空库启动不灌演示种子；禁用演示重置；同源托管 `web/dist`；JSON 体积上限 + 安全响应头 + `/api/ready`；`Dockerfile` / `.env.production.example` / `npm start`；**P0-4 SQLite 共享 SSO 会话 + 强制 state 密钥**；**P0-3 Trace 元数据 / 报告正文快照与 SQLite 重建**；`docker-compose.yml` / `deploy/` TLS 限流配置与备份脚本 | 真实 QualiRoot IdP 客户端注册与 JWKS 联调；真实企业 MES / SPC / QMS / 知识库 Source Hub；真实 Docker 镜像构建 / Compose 启动 / TLS 握手 / WAF 接入 / 监控告警 / 备份恢复演练（当前开发机无 Docker，Deploy 资产尚未在目标环境验证） |
| Agent 自动假设与 Pi 入口 | ✅ S3 自动生成 6M1E 初始假设（SMT 5 条 / 通用 4 条，全部 open 且无证据，H1 带待执行验证探针）；工作台 `Pi 只读调查` 按钮调用 C1 接口（未配置禁用） | 真实模型凭据与在线效果评测；按行业 / 产线配置更多探针模板与 Source Hub 工具（当前模板探针仍面向回流焊 / SPI 演示源）；Pi 自主规划 S4 探针 |
| 报告生成页 | ✅ 动态读取案件 + `GET /report`，按当前账号范围内案件选择；D1–D4 全部来自案件事实 / 假设 / 措施 / 报告版本；覆盖未装配 / 草稿 / 已签核 / 归档无正文 / 已关闭 | 报告模板版本管理与更多 8D 字段（D5–D8 人工填写）；导出历史版本列表与归档下载；Word / 受控 PDF 签章 |


---

## 6. P0 闭环补强（2026-12-24，按推荐方案）

### 6.1 已修复并验证

| 编号 | 改动 | 验证 |
| --- | --- | --- |
| P0-1 | 生产必填 `QUALISLEUTH_POLICY_FILE`（zod 校验）+ `SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`，启动装配外部策略并打印策略 ID | `tests/production.test.ts`（8 例）；CLI 缺策略 / 缺 Source Hub exit 1；临时策略实例 `POL-PROD-VERIFY-1` `/api/health` 返回该策略、`/api/ready` 200、bootstrap 401 |
| P0-3（方案 A） | 新增 Trace 事件 `workflow_meta_updated`（完整 `WorkflowMeta` 快照）与 `report_drafted.payload.content`；`fold` 校验新事件；SQLite `workflow_meta/report_versions` 仅作缓存；`init()` 检测 Trace 非空且 SQLite 投影为空时从 Trace 重建案件投影 / 审批 / 元数据 / 报告版本 | `tests/server-api.test.ts` P0-3 用例：完整新案件流程后删除 `qualisleuth.sqlite`（保留 `trace.jsonl`），重启 `seed:false` 恢复 `caseOrder`、时间线、下一步、actionPlan、signed 报告正文与导出；全量 `npm run ci` 19 文件 / 178 用例通过 |
| P0-4（方案 A） | 新增 `sso_sessions` SQLite 表、`SqliteSsoSessionStore`（多实例 / 重启共享会话、过期清理）；`createApp` 默认切到共享存储；生产启用 OIDC 强制 ≥32 字节 `QUALISLEUTH_SSO_STATE_SECRET`（或强 client_secret），移除 `qualisleuth-oidc-state` 固定回退；无密钥登录 503 `SSO_OIDC_STATE_SECRET_MISSING` | `tests/sso-oidc.test.ts`（6 例）跨实例 A/B/C 会话读取、共享注销、TTL 过期清理、缺 state 密钥 fail-closed；`tests/production.test.ts` OIDC 弱密钥 / 强密钥配置守卫；全量通过 |
| P0-2（降级替代，非真实企业接入） | `DemoSourceHub` 改为显式合成夹具：按产线 / 症状返回夹具；未覆盖产线 / 症状 error / partial（不套用 SMT 数据、不硬编码 KB 编号）；所有成功结果 limitations 标注“合成夹具数据（替代证据）”；非 SMT 新案件用 `mes.query_lots` 批次追溯 + 参考案例通用探针，不套用 SPI / 炉温演示规则 | `tests/server-api.test.ts` 新增 2 例：夹具覆盖 / 未覆盖 fail-closed；机加 02 线新案件 S0→S2→S3→S4 生成 `ns-def-mes` / `ns-def-history`，执行后登记合成夹具 Evidence（`3 批 / 860 片`、`KB-SYN-LEAK-01`） |
| P0-5（降级替代评测） | 新增 `src/evaluation/synthetic-eval-set.json`（23 条合成夹具，Gold 6 / Bad 6 / Ambiguous 4 / Tool failure 4 / Injection 3；单人标注 + AI 模型复核）与 `src/evaluation/evaluator.ts` 实时执行生产规则；新增 `GET /api/quality/evaluation`；`EvaluationPage` 改为读取实时结果，移除静态 96% 等示例数字，显示替代证据等级 / 标注限制 / 升级路径 | `tests/server-api.test.ts` 新增 1 例：API 返回 `EVAL-SYNTH-2026-12-24`、`evidenceGrade=replacement_evidence`、23/23 通过，Injection 用例实际为 `observed` + 参考材料限制；`npm run typecheck` 核心 + Web 通过 |
| P0-6（部署资产 + 本地可验证部分） | 新增 `docker-compose.yml`（API + Nginx + backup profile）、`deploy/nginx/qualisleuth.conf`（TLS / HTTP→HTTPS / 限流 / SSE）、`deploy/backup/backup.mjs`、`deploy/README.md`；`Dockerfile` 复制 `deploy/` 到运行镜像；`.env.production.example` 增加 `QUALISLEUTH_SSO_STATE_SECRET` | 本机 Node 24 执行备份脚本：`{"ok":true,"sqlite":{"integrity":"ok","cases":24,"workflowMeta":3},"trace":{"lines":96,"lastSeq":96}}`；备份文件复制到新数据目录后启动服务恢复 `cases=24,lastSeq=96`。Docker build / Compose up / TLS 握手 / WAF / 监控 / 目标环境恢复演练见升级路径（本机 `docker` 命令数量为 0） |

### 6.2 确实缺失与升级路径（不阻塞当前代码闭环）

- **P0-2 升级路径**：合成夹具只验证工程门禁与局部模板探针；真实企业 Source Hub / MES / SPC / QMS / 知识库接口、鉴权、数据字典、脱敏样例与专家确认阈值需企业试点提供后替换 `DemoSourceHub` / 接入 `HttpSourceHub`。
- **P0-5 升级路径**：替代评测集只验证确定性规则在 23 条合成夹具上的行为；真实根因准确率 / 误报率 / 效率基线需企业质量专家双人盲标 + 仲裁、时间切分与上线阈值，不能在个人项目中用模型复核冒充。
- **P0-6 升级路径**：当前环境无 Docker CLI；缺企业 TLS 证书 / 域名、WAF 规则 / 经审核 ModSecurity 镜像、监控告警后端与目标环境 RPO/RTO；按 `deploy/README.md` 在目标环境演练并记录后才能标记为生产部署验收。

详见 `docs/10-resource-constrained-acceptance.md` 的资源约束重排、证据等级与逐项结论边界。
