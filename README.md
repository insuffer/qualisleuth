# QualiSleuth · 质量异常调查 Agent 工作台

> 设计原型 v0.1 · 2026-12-22  
> 依据：《质量异常调查Agent-Harness整合设计.md》与项目参考视觉稿

QualiSleuth 是一个面向制造现场质量工程师（QE）与质量负责人的 **质量异常调查工作台**。它把一次异常调查从自由对话升级为 **S0–S7 显式状态机 + 假设账本 + 证据链 + 人审门禁 + 可回放 Trace**。

本仓库交付三层成果：

1. **项目设计文档**：产品设计、架构映射、UI 规范、数据契约/API、迭代与验收计划（`docs/`）。
2. **可交互前端 + Host API 服务（P0-8 已接线 + 后续完善第二轮、AB 批次与 C 批次）**：React + TypeScript 工作台（`web/`）已切换为**服务端权威投影**——Hono REST + SSE + `node:sqlite` 投影 + JSONL 哈希链 Trace（`src/server/`）。主案件走通 **S2 范围审批 → S3/S4 假设检验 → S5 根因四眼确认 → S6 措施审批（试点 V3 单签）→ S7 8D 签核结案** 的真实 Harness 流程，以及退回 / 重提、超时 fail-closed、拒绝、未定位、跨数据范围拒绝、只读历史案件、新建案件（S0→S4 范围草稿编辑 / 提交审批 / 通用探针模板）、实时 Trace 回放。后续第二轮与 AB 批次补齐：Evidence `dedupeKey` 去重、SLA 到期前 T-30m/T-5m 提醒 + Webhook Outbox 投递（重试退避 / 状态审计）+ 过期幂等键 / 通知清理、报告版本表与 md/html/json/**pdf** 导出（服务端 Chromium 渲染，草稿水印 / 已签核）、生产 SSO（**RS256 / ES256 + JWKS / 静态公钥**，保留 HS256 兼容）、**读路径（列表 / bootstrap / 详情 / 审批 / 通知 / Trace / 导出）与 SSE / 重放的 DataScope 过滤**、单机多进程文件锁 + 同步、HttpSourceHub、Pi Runtime Bridge（锁定 `@earendil-works/pi-coding-agent@1.11.0`）、CI 门禁（typecheck + test + build + audit）。**C 批次继续补齐生产接入就绪项**：**C1** Pi Runtime 真实模型接入（`POST /cases/:id/pi/investigate`：真实 Pi SDK 会话 + 模型工具调用 → Host ToolProxy → Evidence / Trace，本地 OpenAI 兼容 Mock 模型端到端验证）；**C2** QualiRoot SSO **OIDC 授权码登录** + HttpOnly 会话 Cookie（`/api/auth/sso/login` / `callback`，本地 Mock IdP 验证）；**C3** 独立 **Source Hub 参考网关**（`npm run source-hub`，Bearer / 契约校验 / `X-Request-Id`）；**C4** **SMTP 邮件 + 企微 / 钉钉 / 飞书群机器人**通知通道（加签、错误分类、Outbox 重试）；**C5** **多主机 Trace 单写者 + 分布式案件租约锁**（`npm run trace-writer`、`RemoteTraceStorage`、`RemoteLeaseLocker`）。**2026-12-23 审批简化与页面整理**：试点策略升级为 `POL-SMT-PILOT-V3`，`actionCountersignEnabled: false` 关闭 actions 按措施类别追加的会签组（每类审批 1 名合资格审批人通过即可；多签引擎与 `approval_signed` 保留，可显式开启）；「调查案件」与「人工审批」页去重复统计卡、单签不再显示「会签 x/y」、当前身份可审批项排前并突出倒计时与主操作；详见 `docs/09-followup-acceptance.md` §2.S。**同日调查要点透明化**：工作台顶部新增「调查原因 / 根因 · Agent 处置办法 · 当前由谁审批」要点条与审批身份路径，人工审批卡片展示原因 + 措施清单 + 需要审批身份（含可审批人 / 当前身份提示），调查案件列表每行显示「原因 / 处置 / 审批」三行要点；`InvestigationCase.actionPlan` 进入 Web 视图，共享计算集中在 `web/src/lib/case-insight.ts`；详见 `docs/09-followup-acceptance.md` §2.T。
3. **P0 控制面核心（评审后 v2）**：按目标架构落地的 Host 侧 TypeScript 模块（`shared/`、`src/quality/`、`src/server/`、`container/`、`tests/`），包含共享契约（`SCHEMA_VERSION=2`）、S0–S7 状态机、哈希链 JSONL Trace Store、fold / 恢复校验与授权不变量、只读 Tool Proxy 与内置只读工具、InvestigationHarness 控制环（Principal / RBAC / 四眼 / 多签 / 审批对象哈希绑定 / 工作时段 TTL / 新鲜度策略 / 探针策略）；由 **21 个测试文件、196 个 Vitest 用例**验证。

![主案件调查工作台](docs/assets/workbench.png)

## 快速开始

环境要求：Node.js `^20.19.0` 或 `>=22.12.0`（Vite 8 要求；已在 Node 24.16 验证），npm ≥ 10。

```bash
npm install
npm run dev:all
# Host API → http://127.0.0.1:8787；Web → http://127.0.0.1:5173/
```

也可以分开启动：

```bash
npm run server       # Host API：Hono REST + SSE + SQLite（data/qualisleuth.sqlite）+ Trace（data/trace.jsonl）
npm run dev          # Web：Vite，/api 代理到 127.0.0.1:8787
```

其他脚本：

```bash
npm run build        # 核心类型检查 + Web 生产构建（输出到 web/dist）
npm run preview      # 预览生产构建（http://127.0.0.1:4173，/api 代理到 127.0.0.1:8787）
npm run typecheck    # 核心 + Web TypeScript 类型检查
npm run typecheck:core  # 仅 P0 核心与服务端（shared / src / container / tests）
npm test             # 运行核心 + API 测试（Vitest，21 个文件 / 196 个用例）
npm run ci           # CI 门禁：typecheck + test + build + npm audit --audit-level=high
npm run source-hub   # C3：参考 Source Hub 网关（默认 127.0.0.1:9911；SOURCE_HUB_GATEWAY_TOKEN）
npm run trace-writer # C5：多主机 Trace 单写者 + 租约服务（默认 127.0.0.1:8790；TRACE_WRITER_TOKEN）
```

**2026-12-23 生产上线加固（第二轮）**：`QUALISLEUTH_DEPLOY_MODE=production` 强制 sso + JWKS/静态公钥（拒绝 demo 与 HS256）；生产空库启动、不灌演示种子、禁用演示重置；Host API 同源托管 `web/dist`；JSON 请求体上限 + 安全响应头 + `/api/ready`；S3 自动生成 6M1E 初始假设（SMT 5 条 / 通用 4 条）不再要求人工先填；工作台新增「Pi 只读调查」入口；报告生成页改为按案件 / 服务端报告版本动态渲染（移除 0318 硬编码）；修复空库 `/`、Trace 页硬编码、新建案件责任人写死、审计页演示角色与知识库空态；提供 `Dockerfile`、`.env.production.example`、`npm start`。

演示数据（案件投影、审批、Trace、幂等键、通知 Outbox、报告版本）保存在服务端 `data/`（SQLite + JSONL Trace + `locks/`），**本地开发模式**首次启动自动用真实 Harness 命令重放种子（生产模式为空库启动，不灌演示数据）；左下角头像菜单或「系统设置 → 重置演示数据」会清空并重新重放（仅本地 demo 模式可见 / 可用）。验收步骤见 `docs/08-p0-8-acceptance.md`（P0-8 接线）与 `docs/09-followup-acceptance.md`（后续完善第二轮 + AB 批次 + C 批次 + §2.U 生产加固）。生产接入位（环境变量）：

| 环境变量 | 作用 |
| --- | --- |
| `QUALISLEUTH_AUTH_MODE=sso` | 启用 Bearer JWT + 可选 OIDC 会话 Cookie（无默认账号回落、禁用演示登录） |
| `QUALISLEUTH_SSO_JWKS_URL` / `QUALISLEUTH_SSO_PUBLIC_KEY` | 生产 SSO：RS256 / ES256 的 JWKS 地址或静态 PEM 公钥（二选一；PEM 可把换行写成 `\n`） |
| `QUALISLEUTH_SSO_ISSUER` / `QUALISLEUTH_SSO_AUDIENCE` | 校验 `iss` / `aud`（OIDC 登录时 `aud` 未设置默认 `clientId`） |
| `QUALISLEUTH_SSO_ALGORITHMS` | 允许的签名算法，默认 `RS256,ES256`（HS256 不在默认白名单） |
| `QUALISLEUTH_SSO_SECRET` | 仅本地集成测试 / 兼容：HS256 共享密钥（≥16 字节） |
| `QUALISLEUTH_SSO_AUTHORIZE_URL`、`QUALISLEUTH_SSO_TOKEN_URL`、`QUALISLEUTH_SSO_CLIENT_ID`（+ `_CLIENT_SECRET`、`_REDIRECT_URI`、`_SCOPE`、`_POST_LOGIN_REDIRECT`、`_SESSION_TTL_SEC`） | **C2** OIDC 授权码登录（三项必填同时配置才启用）；浏览器访问 `/api/auth/sso/login`，回调 `/api/auth/sso/callback` |
| `QUALISLEUTH_SSO_STATE_SECRET` | OIDC state HMAC 签名密钥；生产启用 OIDC 时必填且 ≥32 字节（缺省仅开发/测试可回退显式 client_secret，已移除内置固定回退）；会话存于共享 SQLite `sso_sessions` |
| `QUALISLEUTH_PI_AGENT_DIR` 或 `QUALISLEUTH_PI_BASE_URL` + `QUALISLEUTH_PI_MODEL` + `QUALISLEUTH_PI_API_KEY`（或 `QUALISLEUTH_PI_API_KEY_ENV`）；可选 `_PROVIDER` / `_API` / `_MAX_TURNS` / `_TIMEOUT_MS` / `_CWD` | **C1** Pi Runtime 真实模型调查（生成 `<data>/pi-agent/models.json` 只写 `$VAR` 引用，不落明文）；未配置时 `/pi/investigate` 返回 503 |
| `NOTIFY_CHANNEL`（`webhook` / `smtp` / `wecom` / `dingtalk` / `feishu` / `sse`） | **C4** 选择外部通知通道；未设置时按 `NOTIFY_WEBHOOK_URL` → `NOTIFY_SMTP_HOST`/`SMTP_HOST` → `NOTIFY_IM_WEBHOOK_URL` + `NOTIFY_IM_PROVIDER` 推断 |
| `NOTIFY_WEBHOOK_URL`、`NOTIFY_WEBHOOK_TOKEN`、`NOTIFY_WEBHOOK_SECRET`、`NOTIFY_WEBHOOK_TIMEOUT_MS` | 通用 Webhook 投递（Bearer Token / HMAC-SHA256 签名 `X-Signature`） |
| `NOTIFY_SMTP_HOST`、`NOTIFY_SMTP_PORT`、`NOTIFY_SMTP_SECURE`、`NOTIFY_SMTP_USER`、`NOTIFY_SMTP_PASS`、`NOTIFY_SMTP_FROM`、`NOTIFY_SMTP_RECIPIENT_DOMAIN` | **C4** SMTP 邮件通道（nodemailer；4xx 可重试 / 5xx 与认证失败不可重试） |
| `NOTIFY_IM_WEBHOOK_URL`、`NOTIFY_IM_SECRET`、`NOTIFY_IM_PROVIDER`（或 `NOTIFY_<WECOM\|DINGTALK\|FEISHU>_WEBHOOK_URL` / `_SECRET`） | **C4** 企微 / 钉钉（加签 URL）/ 飞书（加签 body）群机器人 |
| `QUALISLEUTH_CHROME_PATH` / `CHROME_PATH` | 服务端 PDF 渲染使用的 Chrome / Chromium / Edge 可执行文件；未设置时自动探测常见安装路径，找不到时 PDF 导出返回 503 `PDF_RENDERER_UNAVAILABLE` |
| `SOURCE_HUB_MODE=http`、`SOURCE_HUB_BASE_URL`、`SOURCE_HUB_TOKEN` | 切换 HttpSourceHub（可指向 `npm run source-hub` 参考网关 `http://127.0.0.1:9911`） |
| `SOURCE_HUB_GATEWAY_PORT` / `HOST` / `TOKEN` | **C3** 参考 Source Hub 网关监听（默认 `9911`）与 Bearer 鉴权 |
| `TRACE_WRITER_URL`、`TRACE_WRITER_TOKEN`、`TRACE_WRITER_CLIENT_ID` | **C5** Host 接入中央 Trace 单写者（`RemoteTraceStorage` + 分布式案件锁）；未设置时使用本地 JSONL + 文件锁 |
| `TRACE_WRITER_PORT` / `HOST` / `TOKEN` / `DATA_PATH` | **C5** Trace Writer 监听（默认 `8790`）、Bearer 鉴权、持久化路径（默认 `data/trace-writer.jsonl`） |
| `QUALISLEUTH_DATA_DIR`、`PORT`、`QUALISLEUTH_SWEEP_MS` | 覆盖数据目录、端口（默认 8787）与后台扫描周期（默认 2000ms；≤0 关闭周期任务） |

## 生产上线部署（2026-12-23 加固）

> 生产模式为 **fail-fast**：不满足安全配置时进程直接拒绝启动，不带病上线。

```bash
cp .env.production.example .env        # 按企业 IdP / 模型 / Source Hub 填值；密钥由部署平台注入
npm run build                          # 类型检查 + web/dist 生产构建
NODE_ENV=production QUALISLEUTH_DEPLOY_MODE=production npm start
# 同一端口同时提供 API + Web：http://127.0.0.1:8787/ ；健康检查 /api/health、就绪探针 /api/ready
```

- **强制生产 SSO + 审核策略 + 真实 Source Hub**：`QUALISLEUTH_DEPLOY_MODE=production`（或 `NODE_ENV=production`）下必须：
  - `QUALISLEUTH_AUTH_MODE=sso` 且配置 `QUALISLEUTH_SSO_JWKS_URL` 或 `QUALISLEUTH_SSO_PUBLIC_KEY`（RS256 / ES256）；demo 免登录与 HS256 共享密钥都会被启动守卫拒绝（本地显式 `QUALISLEUTH_DEPLOY_MODE=development` 可覆盖）；
  - `QUALISLEUTH_POLICY_FILE` 指向经审核的 `RunPolicySnapshot` JSON（按 `runPolicySnapshotSchema` 启动校验，禁止使用内置演示策略）；
  - `SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`（禁止默认使用 `DemoSourceHub` 演示数据）。
- **不污染真实数据**：生产首次启动为空库（不自动重放演示种子），`POST /api/quality/demo/reset` 返回 404 `DEMO_RESET_DISABLED`；演示身份切换与重置入口在前端隐藏。
- **同源托管 Web**：`QUALISLEUTH_WEB_DIST`（默认 `web/dist`）存在时由 Host API 直接服务静态资源与 SPA 回退（`/`、`/cases/...` 等），无需额外部署 Vite；`/api/*` 未命中保持 JSON 404。
- **API 加固**：JSON 请求体流式读取上限默认 1 MiB（超限 413 `PAYLOAD_TOO_LARGE`）；`/api/*` 统一 `nosniff / X-Frame-Options: DENY / no-referrer / Cache-Control: no-store`，HTTPS 反代下追加 HSTS；HTML 报告导出带 CSP；`GET /api/ready` 检查 SQLite 与 Trace 可用性（失败 503）。
- **Agent 开箱可用**：范围审批通过进入 S3 后由 Agent 自动生成 6M1E 初始假设（SMT 5 条 / 通用 4 条，全部待验证、无预设根因）；配置 `QUALISLEUTH_PI_*` 或 `QUALISLEUTH_PI_AGENT_DIR` 后，工作台「Pi 只读调查」按钮可调用真实模型只读取证（结果写入 Trace 与时间线，仍受 ToolProxy / 人工审批门禁）。
- **Docker**（多阶段构建，内置 Chromium + 中文字体用于 PDF，非 root 运行，`/data` 数据卷，healthcheck 调 `/api/ready`）：
  ```bash
  docker build -t qualisleuth:latest .
  docker run -d --name qualisleuth -p 8787:8787 --env-file .env.production \
    -v qualisleuth-data:/data qualisleuth:latest
  ```
  - 单机试点 Compose（API + Nginx TLS/限流 + backup 运维 profile）见 `deploy/README.md`；当前开发机无 Docker CLI、无企业证书 / IdP / Source Hub，Compose 启动与恢复演练未执行，属于升级路径（不作为当前代码闭环阻塞项；证据等级见 `docs/10-resource-constrained-acceptance.md`）。
- **上线检查**：`GET /api/health` 返回 `deployMode:"production"`、`demoResetEnabled:false`；不带 Token 的 `/api/quality/bootstrap` 为 401；`POST /api/quality/demo/reset` 为 404；`/api/ready` 200 且 `cases:0`（空库）；浏览器 `/` 可打开登录 / 空态页面并新建第一起案件。
- **仍需企业外部环境的事项**（代码 / 部署资产已留接入位，本机无凭据 / 无 Docker 无法联调）：真实 QualiRoot IdP 客户端注册与 JWKS 联调；企业 MES / SPC / QMS / 知识库 Source Hub Adapter；有效模型凭据下的在线效果 / 成本评测；生产镜像实际构建与 Compose / TLS / WAF / 监控告警 / 备份恢复演练。**P0-4 已实现 SQLite 共享 SSO 会话与强制 state 密钥；P0-3 已实现 Trace 权威元数据快照 / 报告正文与 SQLite 删除后重建**。

## 5 分钟演示路径

1. **初始状态**：主案件 `QE 2025 0318 · ECU-A21 主板 BGA 虚焊率异常升高` 停在 **S2 范围界定**，右侧待审批卡由服务端投影驱动（剩余时间按业务时段 TTL 计算：P1 范围审批 2 个工作小时，工作日历 `CN-SUZHOU-PILOT-8H`，跳过午休 / 夜间 / 周末）。左下角显示当前演示身份「陈思远 · 质量工程师 · SSO」。
2. **门禁验证**：不填意见直接点「批准」→ 提示审批意见必填；直接点右侧「下一步建议」或顶部「继续调查」→ 被 Harness 暂挂并提示先完成审批。
3. **批准范围**：填写意见后点「批准」→ 服务端 Harness 写入 `approval_decided` 并迁移阶段，案件进入 **S3 假设生成**，审批卡变为「已批准」结果，范围卡标记「已确认」，待审批角标 3 → 2。
4. **进入假设检验**：点顶部「继续调查」（默认 **自动** 模式）→ 自动进入 **S4 假设检验** 并按信息增益执行真实探针（ToolProxy + 策略），在需要现场录入时停下：
   - 自动执行「检索 SPI 锡厚数据（H3）」：调用只读工具登记 `EV-023`，H3 被反驳并写入 Trace；随后停在「现场复测 RF-03 炉温曲线」录入弹窗（示例 `237.6°C` 按策略 `oven-retest-pilot@1.0` 支持 H1 并登记 `EV-024`；`241.2°C` 落入灰区 → 后续未定位；`≥ 242.5°C` 反驳；人工验证证据含操作者 provenance 与策略版本）；
   - 录入并提交后，再点一次「继续调查」→ 自动执行「检索相似历史案例」（登记 `EV-025`，参考材料强制 observed）并停在 **S5 根因确认审批**。
   - 想逐步观察每一步？点右上角 `自动 | 逐步` 开关切到「逐步」，每次「下一步」只推进一个阶段或执行一条探针。
5. **根因四眼确认**：停在根因审批（绑定假设哈希）时，当前身份陈思远（QE）点批准会被 **403** 拒绝；切换左下角头像为「顾明远（质量负责人）」再批准 → H1 变为「已确认」，进入 **S6 措施与验证**。
6. **措施单人审批 + 8D 签核**：在 S6 点「继续调查」→ 自动生成措施审批（`APR-0318-ACT-01`，`requiredApproverGroups=[['quality_lead']]`，四眼原则、绑定 actionPlan）并停在审批。顾明远填意见点「批准」→ **1 人通过**即进入 **S7 报告沉淀**，自动装配 8D D1–D4 v1.0（`report_drafted`，citationCheck=passed）并创建报告审批（无需切换王工 / 李工）。顾明远直接签核报告（或切「赵敏（客户质量）」）→ 案件 **已结案**，`run_completed` 写入 Trace。
7. **分支体验**：
   - 退回补充 / 拒绝 → 旧单保持 `returned` / `rejected`，可「重新提交审批」创建**新审批单**并设置 `resubmits` 关联原单；倒计时到期由服务端以 system actor 写入 `expired`（fail-closed），过期后补批返回 409 `APPROVAL_EXPIRED`，可重提；
   - 炉温录入 `241.2°C` 灰区 → 根因审批变为「裁定根因候选（证据不足）」，批准后案件标记「未定位」，不进入 S6；
   - 打开 `0312`：陈思远直接打开会被 403（数据范围外），需先切「周岚（苏州二厂 / 机加 02 线）」或「顾明远」；切为顾明远批准根因后同样进入措施单人审批；
   - 左下角头像菜单可切换 9 个演示身份、重置服务端演示数据；**读路径与 SSE 均按当前身份 `dataScope` 过滤**：陈思远（苏州二厂 / SMT 03 线 / ECU-A21）只见 0318；切「周岚」可见 0312（机加 02 线 / 电机壳体 M-220）← 才可批准 0312 根因；切「林浩」可见 0309（东莞一厂 / 组装 01 线）；切「王主管」（苏州二厂）可见 0318 / 0312 / 0305；切「顾明远」（allowAll）可见全部 24 件。链接直接打开范围外案件 → 403 提示「无权访问或未找到案件」；
   - 「调查案件 → 新建调查」创建 `QE-2025-0319` 停在 S0：默认「自动」模式下点一次「继续调查」自动推进 S0→S1→S2 并停在「请先编辑范围草稿」提示 → 范围卡「编辑范围草稿」（填写批次 / 数量 / 时间窗 / 排除范围）→ 点一次「继续调查」自动提交范围审批并停在待审批 → 批准进入 S3，**Agent 自动生成 5 条 6M1E 初始假设（H1–H5，全部待验证、无预设根因）** → 再点一次「继续调查」自动进入 S4 并执行模板 SPI 探针，停在炉温复测弹窗 → 录入 `237.6` → 再点一次自动执行相似案例并停在根因审批（H1 获支持）→ 四眼 → 措施单人审批 → 报告签核结案；切到「逐步」可恢复每次只走一步；升级前停在 S3 且无假设的旧案会在继续调查时自动补齐假设；
   - 「报告生成」页按当前账号范围内案件下拉选择，实时读取 `GET /api/quality/cases/:id/report`：D1 团队 / D2 问题与范围 / D3 措施清单 / D4 候选根因与证据均来自当前案件（不再写死 0318 内容）；未装配、草稿待签核、已签核、历史归档无正文分别显示对应状态。导出 PDF 由服务端调用本机 Chrome（`playwright-core`）渲染 A4，草稿带“草稿 · 未签核”横幅与斜向水印（`X-Report-Watermark: draft`），已签核无水印；无 Chrome 时返回 503；审批临近到期 30 分钟 / 5 分钟会收到 `⏰` 提醒 toast（配置 `NOTIFY_WEBHOOK_URL` 时同时写入 Outbox 由后台 / `POST /api/quality/notifications/dispatch` 投递，失败按 30s / 120s 退避重试，最多 3 次）；
   - 工作台「Pi 只读调查」：配置 `QUALISLEUTH_PI_BASE_URL/MODEL/API_KEY` 或 `QUALISLEUTH_PI_AGENT_DIR` 后在 S4 可点击，真实模型只读取证并写入 Evidence / Trace；未配置时按钮禁用并提示配置方法。
8. **回放与核查**：点击「回放 Trace」逐步播放；「Trace 回放」页展示真实 Harness 事件（seq / 哈希链 / 工具门禁 / 会签 / 报告哈希）；点击任意 `EV-xxx` 打开证据口径抽屉。

## 已实现范围

| 模块 | 能力 |
| --- | --- |
| 调查工作台 | 三栏布局（Agent 进展 / 假设账本 / 审批与下一步）、S0–S7 步骤条（悬浮查看产物与出口条件）、暂停恢复、关闭调查、Agent 补充信息 |
| 假设账本 | 6M1E 假设卡（支持 / 反驳 / 缺失证据 / 验证探针）、选中展开探针、人工添加假设、证据 21 条 + 事实清单 6 条、证据口径抽屉 |
| 人审门禁 | 范围 / 根因 / 措施 / 报告四类审批、意见必填、倒计时、超时自动拒绝（fail-closed）、退回 / 拒绝 / 重新提交、审批中心 |
| 探针与证据 | 自动只读探针、现场复测录入（透明规则 + 灰区处理）、人工验证证据、历史案例参考材料、事实与假设更新 |
| Trace 回放 | 工作台回放抽屉（播放 / 单步 / 进度拖动 / 事件载荷）、完整 Trace 页（筛选、全文检索、JSON 导出） |
| 报告 | 依据当前案件状态动态装配的 8D D1–D4 草稿 / 已签核版本、未决项、关键证据索引 |
| 平台管理 | 数据源与工具权限分层、评测报告（明确标注示例数据与线上指标待采集）、账号与访问审计、系统设置、帮助中心 |

## P0 控制面核心（评审后 v2，已落地，独立于 Web 原型）

按 `docs/06-p0-core-implementation.md` 完成 P0-1 至 P0-6 的 Host 侧核心骨架，并落地 `docs/07-p0-review.md` 中确认的 10 项决策；由 **21 个测试文件、196 个 Vitest 用例**覆盖：

| 模块 | 文件 | 已实现 |
| --- | --- | --- |
| 共享契约 | `shared/quality-contract.ts` | `SCHEMA_VERSION=2`；zod schema + 类型：Principal / RoleCode / DataScope、结构化 ScopeInfo、ActionPlan、Approval（target / signatures / resubmits）、RunPolicy（工作日历 / 审批矩阵 / 探针策略 / 新鲜度）、TraceEvent |
| 状态机与探针 | `src/quality/investigation/state-machine.ts`、`probe-policy.ts` | S0–S7 合法边、8 项出口守卫、8 条根因准入规则；按炉型 × 温区 × 配方评估炉温复测（supports / inconclusive / refutes，规则版本化） |
| Trace Store | `src/quality/trace/trace-store.ts` | 只增 JSONL + 内存存储、全局单调 seq、sha256 哈希链、并发写入串行化、损坏 / 断链 fail closed |
| 折叠与恢复 | `src/quality/trace/fold.ts`、`recovery.ts`、`src/quality/canonical.ts` | 纯函数事件折叠；内容哈希工具；fold 层授权与对象绑定不变量（多签 / 四眼 / confirmed 假设 / report 结案 / 撤回证据快照）；恢复校验 fail closed |
| 证据与假设服务 | `src/quality/investigation/evidence-service.ts`、`hypothesis-ledger.ts` | Evidence 草稿规范化、引用归属 / 撤回校验、参考材料强制 observed；假设新增 / 反驳 / 探针 / supersedes；`hypothesisBindingHash` |
| Run 策略 | `src/quality/harness/run-policy.ts` | 试点工作日历 `CN-SUZHOU-PILOT-8H`、按 `priority × kind` 的业务时段 TTL、审批责任矩阵、探针策略、新鲜度策略、预算检查 |
| 只读 Tool Proxy | `src/quality/harness/tool-proxy.ts`、`read-only-tools.ts` | Guide 白名单 fail-closed → 用户 DataScope → 阶段 / Case → 来源健康 → 新鲜度策略 → 参数 schema → 参数范围 → 已确认 ScopeInfo 范围 → 权限 → 预算 → Source Hub；总 deadline + 退避重试、结果脱敏、stale 判定、Evidence 草稿；3 个内置只读工具 |
| Harness 控制环 | `src/quality/harness/investigation-harness.ts` | Principal-only 人工命令、同案写命令串行化、审批责任矩阵 / 四眼 / 多签引擎（试点 V3 默认单签；显式开启 `actionCountersignEnabled` 时 actions 按措施类别多签并写 `approval_signed`）、对象版本哈希绑定、工作时段 TTL、重提新审批单 + `resubmits`、根因 8 条规则评估写入 Trace、报告 / 哈希绑定、关闭案件清空 pending |
| Runner 边界 | `container/agent-runner/src/quality/runtime-bridge.ts` | `AgentRuntimeBridge` / 事件 / 工具回传接口（不依赖 Pi SDK，不持有凭据） |

```bash
npm run typecheck:core   # 核心类型检查通过
npm test                 # 21 个测试文件，196 个用例全部通过
```

## P0-8 接线（Host API + SSE + SQLite + Web，已落地）

| 模块 | 文件 | 已实现 |
| --- | --- | --- |
| Host API 服务 | `src/server/{index,app,auth,db,errors,notifications,report-pdf}.ts` | Hono REST（`/api/quality/*`，统一 `{ data, meta? }` 与错误模型）+ SSE（全局流与按案流、`Last-Event-ID`、心跳）；认证适配 demo（HttpOnly Cookie / `X-Demo-User`）与生产 `sso`（RS256/ES256 + JWKS / 静态公钥，HS256 仅兼容测试）；`node:sqlite` 表：`cases / approvals / case_projections / workflow_meta / trace_index / idempotency_keys / notifications / report_versions`（旧库自动 `ALTER TABLE` 迁移）；每 2s 超时扫描 + SLA 提醒 + 通知投递 + 跨进程同步，低频清理过期幂等键与 30 天前通知 |
| 工作流编排 | `src/server/{workflow-service,seed,view-mappers,workflow-meta,demo-tools}.ts` | 审批 / 重提 / 探针 / 复测 / 暂停恢复 / 关闭 / 新建 / 补充信息 / 新增假设全部经 Harness；审批通过后的阶段迁移、根因确认、报告装配、结案由服务端按 kind 编排；3 个进行中种子案件用真实 Harness 命令重放（哈希链 Trace）；**S3→S4 无 `nextSteps` 时生成 3 条通用模板探针**（`probeContext` + 策略规则驱动，去硬编码）；读模型（bootstrap / cases / 详情 / 审批 / 通知 / Trace / 报告 / 导出 / SSE 订阅与重放）统一按 `Principal.dataScope` 过滤；持久化 `Idempotency-Key`（24h，跨重启重放）；`DemoSourceHub` + `spi.get_thickness` 走真实 ToolProxy 门禁链 |
| Web 接线 | `web/src/api.ts`、`web/src/store/AppStore.tsx`、`web/src/pages/*`、`web/src/components/Sidebar.tsx`、`web/vite.config.ts` | 删除浏览器内 reducer 与 localStorage 演示数据；bootstrap hydrate + SSE 增量合并；写操作全部 POST API 并对失败提示服务端原因；侧边栏切换演示身份（切换后当前案件不在新范围则跳回列表）+ 连接状态；审批卡 / 审批中心按签名组显示单签要求或会签进度（单签无「会签 x/y」）、绑定对象、工作日历、四眼与“当前身份能否签名”，并优先呈现当前身份可审批项；调查案件页已去重复统计卡；报告页默认 PDF 导出；Vite 代理 `/api` |
| 验收 | `tests/server-api.test.ts`、`tests/notifications.test.ts`、`tests/sso.test.ts`、`docs/08-p0-8-acceptance.md`、`docs/09-followup-acceptance.md` | API 集成用例（全流程、权限、重提、过期、只读、SSE、重启恢复、数据范围过滤、PDF、通知投递、RS256/JWKS 等）；手工验收脚本 + 已知边界 |

```bash
npm run typecheck        # 核心 + Web 类型检查通过
npm test                 # 21 个测试文件，196 个用例全部通过
npm run build            # 核心类型检查 + Web 生产构建通过
npm run ci               # typecheck + test + build + audit（GitHub Actions 同款门禁）
npm run dev:all          # 启动 Host API（8787）+ Web（5173）
```

> 当前演示探针由服务端工作流直接调用真实 ToolProxy + `DemoSourceHub`，角色 / 数据范围 / 四眼 / 多签 / TTL / 对象绑定 / Trace 均由核心真实裁决；Pi Runtime Bridge 已适配锁定 SDK 但尚未接管演示探针（需真实模型凭据联调）。

### 2026-12-24 P0 闭环补强（按推荐方案）

- **P0-1 已修复并验证**：生产启动强制 `QUALISLEUTH_POLICY_FILE`（`runPolicySnapshotSchema` 校验）+ `SOURCE_HUB_MODE=http` + `SOURCE_HUB_BASE_URL`；不再默认内置演示策略 / `DemoSourceHub`。
- **P0-3 已修复并验证（方案 A）**：新增 `workflow_meta_updated` Trace 事件保存完整 `WorkflowMeta` 快照（时间线 / 下一步 / 结论 / actionPlan / 报告正文），`report_drafted` 载荷保存报告正文；删除 SQLite 后 `seed:false` 启动从 Trace 重建投影、审批、`workflow_meta` 与 `report_versions`（已签核状态按审批 / `run_completed` 恢复）。
- **P0-4 已修复并验证（方案 A）**：新增 SQLite `sso_sessions` 表与 `SqliteSsoSessionStore`，多实例 / 重启共享 OIDC 会话；生产 OIDC 强制 ≥32 字节 `QUALISLEUTH_SSO_STATE_SECRET`，移除 `qualisleuth-oidc-state` 硬编码回退（缺密钥登录 503 fail-closed）。
- **P0-2（降级替代，非真实企业接入）**：`DemoSourceHub` 明确为合成夹具 Source Hub，按已登记产线 / 症状返回夹具，未覆盖返回 error / partial 且不套用 SMT 数据；非 SMT 案件使用 `mes.query_lots` 批次追溯 + 参考案例通用探针。真实企业 Source Hub / MES / SPC / QMS / 知识库联调列入升级路径（见 `docs/10-resource-constrained-acceptance.md`）。
- **P0-5（降级替代评测）**：新增 23 条合成替代评测集（单人标注 + AI 模型复核）与实时执行器 / API / 动态评测页；移除静态 96% 示例。只证明确定性规则在合成夹具上的行为，不宣称真实准确率或上线阈值；真实专家双盲标注列入升级路径。
- **P0-6（本地可验证部分完成）**：备份脚本本机实测通过（`integrity: ok`、24 案件、96 Trace 行）并验证恢复副本读取；Docker build / Compose / TLS / WAF / 监控 / 目标环境恢复演练仍属升级路径（本机无 Docker）。
- 证据等级、结论边界与升级路径见 `docs/10-resource-constrained-acceptance.md`；自动化基线更新为 **21 个测试文件 / 196 个用例**。

## 后续完善（第二轮 + AB 批次 + C 批次，已落地）

| 能力 | 文件 | 已实现 |
| --- | --- | --- |
| 新建案件 S0→S2 + 范围草稿 | `src/server/workflow-service.ts`、`web/src/pages/workbench/{WorkbenchModals,RightRail}.tsx`、`WorkbenchPage.tsx` | `PATCH /cases/:id/scope`（结构化范围草稿，batches=lotIds、数据范围校验、禁止自确认）、`POST /cases/:id/advance`（S0→S1→S2 守卫）、`POST /cases/:id/scope/submit`（绑定草稿哈希发起审批）；Web 范围草稿弹窗、「编辑范围草稿 / 提交范围审批」按钮与 `structured` 视图字段 |
| A1 通用探针模板 | `src/server/workflow-service.ts`、`src/quality/harness/investigation-harness.ts`、`src/quality/trace/fold.ts`、`web/src/types.ts` | `NextStep.probeContext`（line / oven / zone / recipe / targetHypothesisId）；S3→S4 且 `nextSteps` 为空时 `buildDefaultNextSteps()` 按 `probeContext` + 策略生成 `ns-def-spi`（auto 登记过程证据）/ `ns-def-oven`（field，规则取 `policy.probePolicy.ovenRetest[0]`）/ `ns-def-history`（auto 参考材料）；SPI 按 `cpk >= spiCpkMin` 支持 / 反驳目标假设；种子 0318 行为保持兼容；confirmed 假设只在**已定义** `verificationProbe` 时要求探针 done |
| 自动推进「继续调查」 | `src/server/{workflow-service,app}.ts`、`web/src/{api.ts,store/AppStore.tsx,pages/WorkbenchPage.tsx,styles/workbench.css}`、`tests/server-api.test.ts` | 新增 `POST /api/quality/cases/:caseId/advance-to-gate`（`advanceToNextGate`）：串行推进阶段并执行 auto 探针，停在待审批 / 炉温等 field 录入 / 范围草稿待填 / S5·S7 人工处理 / 暂停 / 结案 / 守卫阻断，返回 `performed[] / stopReason / message / pendingFieldStep`，每步仍走 Harness 守卫与 Trace / SSE。Web 默认「自动」模式（`localStorage` 键 `qualisleuth.runMode`）：点一次「继续调查」自动推进到下一人工门禁（`field_input` 直接弹出录入框、`pending_approval` 高亮审批卡）；顶部 `自动 / 逐步` 开关可切回单步模式；按钮文案随状态动态变化；新增 2 例 API 测试 + Playwright 自动/逐步回归 |
| A2 读路径 / SSE 数据范围 | `src/server/{workflow-service,app}.ts`、`web/src/store/AppStore.tsx` | `getAppData / bootstrap / getCaseDetail / listCaseTrace / listApprovals({mine}) / listNotifications / exportTrace / webTraceAfter / getReportView / exportReport` 按 `Principal.dataScope` 过滤；`GET /cases`、`GET /approvals?mine=1`、`GET /cases/:id` 等范围外 403；SSE 订阅者按 Principal 过滤广播、案级流先校验可见性、重放只返回可见事件；切换身份后当前案件不在新范围则跳回列表 |
| A3/A4 通知投递 + 清理任务 | `src/server/{notifications,db,workflow-service,app,index}.ts` | `notifications` 表新增 `channel / delivery_status / attempts / last_error / sent_at / next_attempt_at`（旧库自动迁移）；`NotificationChannel` 接口 + `WebhookChannel`（Bearer Token / HMAC-SHA256 签名，2xx 成功，429 / 5xx / 网络 / 超时可重试，4xx 不可重试，最多 3 次、30s / 120s 退避，耗尽 `failed`）；`processSla` 写入收件人快照与 pending/sent；`deliverNotifications()` 供后台扫描与 `POST /notifications/dispatch`；`cleanupExpired()` 清理过期幂等键与 30 天前非 pending 通知（`POST /maintenance/cleanup`，后台每 30 个扫描周期一次；`QUALISLEUTH_SWEEP_MS<=0` 关闭周期扫描） |
| B5 服务端 PDF 导出 | `src/server/report-pdf.ts`、`src/server/{workflow-service,app,errors}.ts`、`web/src/pages/ReportsPage.tsx` | `playwright-core` 驱动本机 Chrome / Chromium / Edge（`QUALISLEUTH_CHROME_PATH` / `CHROME_PATH` 或自动探测常见路径）把报告 HTML 渲染为 A4 PDF（页码页脚、保留背景色、草稿斜向水印 + 横幅）；`exportReport` 支持 `pdf`（内存缓存按案件 / 版本 / 哈希 / 水印状态，`X-Report-Watermark: draft｜none`）；无浏览器返回 503 `PDF_RENDERER_UNAVAILABLE`，渲染异常 500 `PDF_RENDER_FAILED`；报告页默认打开 PDF |
| B6 SSO RS256/ES256 + JWKS | `src/server/auth.ts`、`src/server/app.ts`、`tests/sso.test.ts` | `resolveAuthConfig` 支持 `QUALISLEUTH_SSO_JWKS_URL` / `QUALISLEUTH_SSO_PUBLIC_KEY` / `ISSUER` / `AUDIENCE` / `ALGORITHMS`（默认 `RS256,ES256`）；`jose` `createRemoteJWKSet`（`cooldownDuration: 0` 支持未知 `kid` 立即刷新轮换）+ 静态 PEM 公钥；显式算法白名单拒绝 HS256 混淆 / `none`，校验 iss / aud / exp（clockTolerance）；`resolvePrincipalFromHeaders` 异步化；保留 HS256 `QUALISLEUTH_SSO_SECRET` 本地兼容并可选校验 iss / aud |
| B7 CI 门禁 | `package.json`、`.github/workflows/ci.yml` | `npm run ci` = typecheck + test + build + `npm audit --audit-level=high`；GitHub Actions：Node 24、`npm ci`、执行 `npm run ci`、上传 `web/dist` |
| C1 Pi Runtime 真实模型接入 | `src/server/{pi-investigation,workflow-service,app,index}.ts`、`tests/pi-e2e.test.ts` | `POST /api/quality/cases/:caseId/pi/investigate`（仅 S4、只读取证）：`resolvePiRuntimeConfig`（`QUALISLEUTH_PI_AGENT_DIR` 或 `BASE_URL/MODEL/API_KEY` / `API_KEY_ENV`）生成 `<data>/pi-agent/models.json` + `settings.json`（密钥只写 `$VAR` 引用）；`runPiInvestigation` 用真实 `createPiRuntimeBridge` 运行会话，模型每次工具调用回到 `Harness.executeTool` 经 ToolProxy 门禁并登记 Evidence，返回 `finalMessage / usage / toolCalls / evidenceIds` 并把运行摘要写入时间线；`/api/health` 暴露 `piRuntime` 摘要。本地 OpenAI 兼容 Mock 模型 + 真实 SDK / HTTP 端到端测试 3 例（越权产线被拒 → 合法 SPI 登记 EV-023 → 结论）；真实厂商调用待有效凭据 |
| C2 SSO OIDC 授权码登录 | `src/server/{auth,sso-oidc,app}.ts`、`web/src/store/AppStore.tsx`、`tests/sso-oidc.test.ts` | `QUALISLEUTH_SSO_AUTHORIZE_URL/TOKEN_URL/CLIENT_ID(+_CLIENT_SECRET/_REDIRECT_URI/_SCOPE/_POST_LOGIN_REDIRECT/_SESSION_TTL_SEC)` 启用：`/api/auth/sso/login` → IdP → `/api/auth/sso/callback` 校验 state（Cookie 双提交 + HMAC + 过期）→ `POST tokenUrl` 换 `id_token` → JWKS / 公钥验签 → HttpOnly `ql_sso_session`（`SsoSessionStore`，TTL）→ 302 站内跳转；sso 模式同时接受 Bearer 与会话 Cookie；`/api/auth/logout` 销毁会话；Web 失败态显示「通过 QualiRoot SSO 登录」；Mock IdP 6 例（全链路 + 负向 + TTL + 开放重定向） |
| C3 Source Hub 参考网关 | `src/server/source-hub-gateway.ts`、`package.json`、`tests/source-hub-gateway.test.ts` | `npm run source-hub`（默认 9911）：`GET /health`、`GET /tools`、`POST /tools/:toolId/execute`（Bearer `SOURCE_HUB_GATEWAY_TOKEN`、工具白名单、`X-Request-Id`、响应 `sourceHubToolResultSchema` 校验、400/401/404/502 分类）；上游默认 `DemoSourceHub` 可替换为真实 Adapter；测试覆盖网关契约、`HttpSourceHub → 网关`、`Host → ToolProxy → HttpSourceHub → 网关` 执行 `ns-spi` 登记 `EV-023` |
| C4 SMTP / IM 通知通道 | `src/server/notifications.ts`、`tests/notification-channels.test.ts` | 在 Webhook 基础上新增 `SmtpNotificationChannel`（nodemailer；主题 / 头 / 收件人域重写；4xx 可重试、5xx 与认证 / 信封错误不可重试）与 `ImWebhookNotificationChannel`（企微 markdown、钉钉加签 URL、飞书加签 body，业务 errcode / HTTP 错误分类）；`NOTIFY_CHANNEL` 选择 / 自动推断 / 缺配置启动失败；沿用 Outbox 重试退避与 `last_error` 审计；最小 SMTP 服务器 + HTTP 捕获服务器测试 4 例 |
| C5 多主机 Trace 单写者 | `src/server/trace-writer.ts`、`src/quality/trace/remote-trace-storage.ts`、`src/quality/harness/investigation-harness.ts`、`src/server/{workflow-service,index}.ts`、`tests/multi-host-writer.test.ts` | `npm run trace-writer`（默认 8790，Bearer、JSONL 持久化、启动全链校验）：按 key 发放短租约（`trace` / `case:<caseId>`）、`GET /lines`、`POST /append`（仅 trace 租约，校验 seq / prevHash / contentHash）；Host 设 `TRACE_WRITER_URL` 时 Trace 走 `RemoteTraceStorage`、Harness 命令走 `RemoteLeaseLocker` 分布式案件锁，`refreshExternal()` 轮询同步；两 Host 共享 SQLite + Writer 并发审批 200 / 409、中央哈希链完整测试 3 例 |
| Evidence `dedupeKey` | `shared/quality-contract.ts`、`src/quality/harness/investigation-harness.ts` | 去重键 `sha256(toolId + params + queryId + 内容哈希)`；同键有效证据复用（`evidence_reused`，不新增 EV 编号）；参数变化或证据已撤回则新登记 |
| SLA 到期前提醒 | `src/quality/harness/run-policy.ts`、`src/server/{db,workflow-service,app,index}.ts`、Web SSE | `approvalReminderMinutes` 默认 `[30, 5]`；`notifications` 表 `UNIQUE(approval_id, kind)` 幂等；`processSla()` + SSE `notification` + Web warning toast；`GET /notifications`、`POST /sla/run` |
| 报告版本与导出 | `src/server/{db,workflow-service,app}.ts`、`web/src/pages/ReportsPage.tsx` | `report_versions` 表（`pending_signoff` → `signed`）；`GET /cases/:id/report`；`GET /cases/:id/reports/:version/export?format=md\|html\|json\|pdf`（草稿水印 `X-Report-Watermark: draft`，已签核 `none`）；报告页导出接服务端视图 |
| 生产 SSO 模式 | `src/server/auth.ts`、`app.ts`、`index.ts` | `QUALISLEUTH_AUTH_MODE=sso`：仅接受 Bearer JWT（JWKS / 静态公钥 → RS256 / ES256；或 HS256 兼容），无默认账号回落、禁用演示登录、bootstrap 不返回演示账号目录；Token 只证明身份，审批仍受 Harness 矩阵 / 四眼 / 数据范围约束 |
| 单机多进程安全 | `src/quality/concurrency.ts`、`trace/trace-store.ts`、`harness/investigation-harness.ts`、`server/workflow-service.ts` | 文件锁串行化 JSONL 追加 / 读取与同案命令（Windows delete-pending 时 `open('wx')` 的瞬时 EPERM 按竞争重试）；`TraceStore` 读前校验磁盘完整哈希链（截断 fail closed）；每 2s `refreshExternal()` 广播其他进程事件并经 SSE 推送 |
| HttpSourceHub（P0-7 接入位） | `src/server/source-hub-http.ts` | `POST {baseUrl}/tools/{toolId}/execute`，Bearer Token 仅存 Host 环境变量，响应契约校验，超时 / 网络 / 429 / 5xx 可重试、404 / 非 JSON / 契约不符不重试；`SOURCE_HUB_MODE=http` 启用 |
| Pi Runtime Bridge（P0-5） | `container/agent-runner/src/quality/pi-runtime-bridge.ts` | 锁定 `@earendil-works/pi-coding-agent@1.11.0`：`createAgentSession` + `defineTool`（只注册 Guide 允许工具，工具 execute 只回传 Host `onToolRequest`）+ `SessionManager.inMemory`；事件映射（文本增量 / 用量 / 最终消息）/ `abort` / 不可信材料边界；`sessionFactory` 注入用于无凭据契约测试（6 例） |
| 验收 | `docs/09-followup-acceptance.md`、`tests/{server-api,harness,notifications,sso,pi-e2e,sso-oidc,source-hub-gateway,notification-channels,multi-host-writer,source-hub-http,multi-process,pi-runtime-bridge}.test.ts` | 手工 / 联调验收（新建案件 / 通用探针 / 数据范围 / 通知投递 / 清理 / PDF / RS256-JWKS / OIDC / SMTP / IM / 参考 Source Hub 网关 / Pi 模型接入 / 多主机写入 / 多进程 / Pi Bridge）+ 自动测试 21 文件 / 196 用例 |

## 页面预览

| 调查案件（每行「原因 / 处置 / 审批」要点） | 人工审批（原因 + Agent 处置办法 + 需要审批身份） |
| --- | --- |
| ![调查案件要点](docs/assets/cases-brief.png) | ![人工审批](docs/assets/approvals.png) |

| 报告生成（草稿） | 移动端工作台（390px） |
| --- | --- |
| ![报告生成](docs/assets/reports-draft.png) | <img src="docs/assets/workbench-mobile.png" width="320" alt="移动端工作台" /> |

## 项目结构

```text
.
├─ 质量异常调查Agent-Harness整合设计.md   # 输入：目标架构设计
├─ README.md
├─ shared/
│  └─ quality-contract.ts                  # 跨 Host / Runner 领域契约（SCHEMA_VERSION=2）
├─ src/
│  ├─ quality/
│  │  ├─ canonical.ts                      # 规范化 JSON / sha256 / hypothesisBindingHash
│  │  ├─ concurrency.ts                    # 单机跨进程文件锁（JSONL Trace + 同案命令）
│  │  ├─ harness/                          # investigation-harness / tool-proxy / run-policy / read-only-tools
│  │  ├─ investigation/                    # state-machine / evidence-service / hypothesis-ledger / probe-policy
│  │  └─ trace/                            # trace-store（跨进程同步）/ remote-trace-storage（多主机单写者客户端 + 租约锁）/ fold / recovery
│  └─ server/                              # P0-8 Host API：Hono REST + SSE + SQLite 投影 + 工作流编排
│     ├─ index.ts                          # 服务入口（默认 127.0.0.1:8787；本地 JSONL 或 TRACE_WRITER_URL 远程单写者）
│     ├─ app.ts / auth.ts / errors.ts      # 路由与 SSE、demo SSO / 生产 RS256·ES256(JWKS) 与 HS256 兼容、错误模型
│     ├─ sso-oidc.ts                       # C2 OIDC 授权码登录（state 签名 / 授权 URL / 授权码交换 / Cookie）
│     ├─ workflow-service.ts / seed.ts     # Harness 编排 + 通用探针模板 + 数据范围过滤 + Pi 调查 + 幂等 + SLA / 通知投递 + 清理 + 报告版本 + 同步
│     ├─ pi-investigation.ts               # C1 Pi Runtime 配置解析 / models.json 生成 / 摘要（不含密钥）
│     ├─ notifications.ts / report-pdf.ts  # Webhook + SMTP + 企微 / 钉钉 / 飞书通道（HMAC / 加签 / 退避）/ 服务端 Chromium PDF 渲染
│     ├─ source-hub-http.ts / source-hub-gateway.ts / demo-tools.ts # HttpSourceHub / C3 参考网关（npm run source-hub）/ 演示 Source Hub
│     ├─ trace-writer.ts                   # C5 多主机 Trace 单写者 + 租约服务（npm run trace-writer）
│     ├─ deploy-config.ts                   # 生产部署守卫（sso + JWKS/公钥，拒绝 demo/HS256；生产空库、禁用演示重置）
│     ├─ hypothesis-templates.ts            # S3 自动生成 6M1E 初始假设（SMT 5 条 / 通用 4 条，全部待验证）
│     ├─ db.ts / workflow-meta.ts / view-mappers.ts
├─ Dockerfile / .dockerignore                # 生产镜像：Node 24 + Chromium + 中文字体 + 非 root + /data + /api/ready healthcheck
├─ .env.production.example                   # 生产部署环境变量模板（SSO JWKS / OIDC / Pi / Source Hub / 通知 / Trace 单写者）
├─ .github/workflows/ci.yml                # CI 门禁：Node 24 → npm ci → npm run ci（typecheck + test + build + audit）
├─ container/
│  └─ agent-runner/src/quality/
│     ├─ runtime-bridge.ts                 # Pi Runtime Bridge 稳定接口（Runner 侧）
│     └─ pi-runtime-bridge.ts              # 真实适配（锁定 @earendil-works/pi-coding-agent@1.11.0）
├─ tests/                                  # Vitest（21 个文件 / 196 用例）：状态机 / 证据假设 / Trace / Tool Proxy / 只读工具 / 策略探针 / Harness / Server API / 生产守卫 · 空库 · 静态托管 / 通知投递 / SSO-JWKS / HttpSourceHub / 多进程 / Pi Bridge / Pi E2E / OIDC / Source Hub 网关 / SMTP·IM / 多主机 Writer
├─ web/dist/                                 # 构建产物（生产由 Host API 同源托管；SPA 回退 index.html）
├─ web/src/api.ts                            # API 客户端：Bootstrap 部署字段 / Pi 调查 / 报告视图 / 审批与范围草稿
├─ web/src/lib/case-insight.ts               # 案件要点：原因 / 根因、Agent 处置办法、审批身份与可审批人
├─ web/src/pages/ReportsPage.tsx             # 动态 8D 报告页（按案件 + 服务端报告版本，支持未装配 / 草稿 / 已签核 / 归档）
├─ docs/
│  ├─ 01-product-design.md                 # 产品设计：用户、信息架构、核心流程、页面规格
│  ├─ 02-architecture.md                   # 架构映射：原型 → Harness / Pi / Source Hub 落地
│  ├─ 03-ui-design-spec.md                 # 视觉与交互规范：token、组件、响应式、可访问性
│  ├─ 04-api-and-data-model.md             # 数据契约、Trace 目录、REST / SSE、持久化表
│  ├─ 05-roadmap-and-acceptance.md         # P0–P3 迭代、任务拆解、验收与风险
│  ├─ 06-p0-core-implementation.md         # P0 核心 + P0-8 + 后续完善实现说明、测试覆盖、差距
│  ├─ 07-p0-review.md                      # P0 评审报告与已确认的 10 项决策
│  ├─ 08-p0-8-acceptance.md                # P0-8 接线验收手册
│  ├─ 09-followup-acceptance.md            # 后续完善（第二轮 + AB 批次 + C 批次）验收 / 联调手册
│  └─ assets/                              # 界面截图
├─ data/                                   # 运行时数据（首次启动自动创建；不纳入版本管理）
│  ├─ qualisleuth.sqlite                   # SQLite 投影 + 幂等键 + 通知 Outbox + 报告版本
│  ├─ trace.jsonl                          # 只增哈希链 Trace（事实源）
│  └─ locks/                               # 单机多进程文件锁（自动创建）
└─ web/                                    # 可交互工作台（React 19 + Vite 8 + TypeScript，/api 代理到 Host API）
   ├─ src/
   │  ├─ types.ts                          # 视图模型类型（Case / Evidence / Hypothesis / Approval / Trace…）
   │  ├─ api.ts                            # Host API 客户端（bootstrap / 写命令 / 类型）
   │  ├─ store/AppStore.tsx                # API hydrate + SSE 合并（不再包含权威业务规则）
   │  ├─ data/seed.ts                      # 种子数据源（仅由服务端 src/server/seed.ts 重放导入）
   │  ├─ components/                       # Sidebar / Stepper / Overlays / StatusPills / PageHeader
   │  ├─ pages/
   │  │  ├─ WorkbenchPage.tsx + workbench/ # 工作台、审批卡、证据抽屉、Trace 回放、弹窗
   │  │  └─ *.tsx                          # 其余 9 个二级页面
   │  ├─ lib/                              # 路由、标签常量、格式化
   │  └─ styles/                           # tokens / base / shell / workbench / overlays / pages
   └─ public/favicon.svg
```

## 边界说明（已接通 vs 生产待接）

本仓库包含 **项目设计 + 可交互工作台 + P0 Host 侧控制面核心 + Host API 服务 + 生产部署产物**；已完成本地可上线加固，企业外部系统凭据与基础设施仍待接入：

- **已落地（可独立测试 / 本地验收 / 联调）**：共享契约与核心控制环（见上）；**Host API（Hono REST + SSE）、SQLite 投影 + 持久化 `Idempotency-Key` + 通知 Outbox（Webhook / SMTP / 企微 / 钉钉 / 飞书，退避重试 / 清理）+ 报告版本（md / html / json / 服务端 PDF）、读路径与 SSE / 重放按 DataScope 过滤、demo SSO 与生产 SSO（RS256/ES256 + JWKS / 静态公钥，**OIDC 授权码登录 + HttpOnly 会话 Cookie**，HS256 兼容）、S3→S4 通用探针模板、Web 服务端投影（单签 / 会签签名要求、案件与审批页精简、当前身份可审批项优先、工作日历、范围草稿编辑、PDF 导出、身份切换后范围跳转、SSO 登录入口）**、HttpSourceHub 适配器 + **参考 Source Hub 网关（`npm run source-hub`）**、Pi Runtime Bridge 实现（`@earendil-works/pi-coding-agent@1.11.0`）+ **C1 `POST /pi/investigate` 真实模型调查链路（本地 OpenAI 兼容 Mock 模型端到端验证）**、单机多进程锁 + `refreshExternal()` 同步、**多主机 Trace 单写者 + 分布式案件锁（`npm run trace-writer`）**、**生产上线加固**（`deploy-config.ts` 生产守卫：强制 sso + JWKS/静态公钥，拒绝 demo / HS256；生产空库启动、不灌演示种子、禁用演示重置；Host API 同源托管 `web/dist`；请求体上限 + 安全响应头 + `/api/ready`；S3 自动生成 6M1E 假设（SMT 5 条 / 通用 4 条）；工作台 `Pi 只读调查` 入口；报告生成页动态案件 / 版本渲染；`Dockerfile`、`.env.production.example`、`npm start`）、CI 门禁（`.github/workflows/ci.yml` + `npm run ci`）；
- **降级替代（个人项目资源约束）**：真实企业 Source Hub / 标注团队不伪装为当前 P0 阻塞。P0-2 已用合成夹具 Source Hub + 通用探针补齐（替代证据）；P0-5 已用 23 条合成替代评测集 + 单人标注 / AI 模型复核 + 动态评测页补齐（替代证据，`GET /api/quality/evaluation`）；P0-6 已完成本地备份 / 恢复脚本实测，Docker / TLS / WAF / 监控 / 目标环境演练列为升级路径。证据等级、成立 / 收窄结论与升级路径见 `docs/10-resource-constrained-acceptance.md`。
- **演示数据**：种子案件中的时间、批次、人员为虚构演示示例；P0-5 评测页已改为实时执行合成替代评测集（不复用种子案件充当真实金标），不再展示 96% 等静态示例数字；策略数值为已确认试点配置，生产必须显式注入并禁止静默使用演示值；Pi Coding Agent 的传递依赖 `semver` 已用 `overrides` 锁定 `7.8.6`（`npm audit` 0 vulnerabilities，升级 SDK 时需复查）。

## 下一步

AB 批次、C 批次、2026-12-23 审批简化 / 调查要点透明化与生产上线加固均已完成（A1–A4、B5–B7、C1 Pi 真实模型接入、C2 OIDC 登录、C3 参考 Source Hub 网关、C4 SMTP / IM 通道、C5 多主机 Trace 单写者、生产守卫 / 空库 / 静态托管 / 自动假设 / 动态报告 / 部署产物；21 个测试文件 / 196 用例通过；验收 / 联调步骤见 `docs/09-followup-acceptance.md` §2.M–§2.U）。后续建议顺序：

1. **真实外部环境联调**：提供有效模型凭据跑真实厂商在线调用并评测成本 / 延迟 / 稳定性；用真实 QualiRoot IdP 注册 OIDC 客户端并联调；将参考 Source Hub 网关上游替换为企业 MES / SPC / 知识库 Adapter；接入企业 SMTP / IM 机器人与真实联系人目录；
2. **多主机生产化**：新 Host 的 SQLite 投影从 Trace 重建 / 迁移 Postgres、共享事件总线（Redis Streams / NATS）替代 `refreshExternal` 轮询、Writer 高可用与 fsync、共享会话存储；
3. **P1 剩余**：Pi 结构化探针建议经 Host 校验写回 S4 `nextSteps`、双标签并发审批与 SSE 断网重连已完成服务端集成验证（scripted fake Pi、非浏览器 E2E，见 `docs/11-p1-progress.md`）；后续为真实模型在线评测、真浏览器 Playwright E2E、更多 6M1E 探针类型（X-Ray / 切片 / 设备日志）与真实专家评测集。
