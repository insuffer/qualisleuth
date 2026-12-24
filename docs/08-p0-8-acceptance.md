# 08 · P0-8 接线验收手册（Host API + SSE + SQLite + Web）

> 日期：2026-12-22 · 对应 `docs/05-roadmap-and-acceptance.md` 的 **P0-8** 与 `docs/06-p0-core-implementation.md` §8

本手册用于验收 P0-8：Web 已从“浏览器内 reducer 演示”切换为**服务端权威投影 + SSE 实时更新**；审批决定、重提、探针、复测、四眼 / 多签、业务时段 TTL、对象绑定、幂等、只读静态案件、重启恢复全部经真实 Harness / Trace / SQLite 裁决。

> **2026-12-23 更新**：试点策略已升级为 `POL-SMT-PILOT-V3`，`actions` 默认关闭按措施类别追加的会签组（每类审批 1 名合资格审批人通过即可，多签引擎保留可配置）；「调查案件」「人工审批」页已精简（去重复统计卡、单签不再显示会签进度、当前身份可审批项优先）。本文件下方 A / B 节关于三组会签的历史步骤与截图为 P0-8 首轮验收记录；当前手工验收以 `docs/09-followup-acceptance.md` §2.S 为准。

| 工作台（服务端投影 · 初始 S2 待审批） | 人工审批中心（会签进度 + 绑定对象 + 工作日历） |
| --- | --- |
| ![P0-8 工作台](assets/p08-workbench.png) | ![P0-8 人工审批](assets/p08-approvals.png) |

![P0-8 Trace 回放（真实 Harness 事件）](assets/p08-trace.png)

---

## 1. 启动

```powershell
# 在仓库根目录 D:\测试\质量异常
npm run dev:all      # 同时启动 Host API（http://127.0.0.1:8787）与 Web（http://127.0.0.1:5173）
```

或分开启动：

```powershell
npm run server       # Host API：Hono + SSE + SQLite（./data/qualisleuth.sqlite）+ JSONL Trace（./data/trace.jsonl）
npm run dev          # Web：Vite，/api 代理到 127.0.0.1:8787
```

- 首次启动自动**用真实 Harness 命令重放种子**：`QE-2025-0318`（S2 待范围审批）、`QE-2025-0312`（S5 待根因审批）、`QE-2025-0309`（S6 待措施三组会签）三个进行中案件 + `QE-2025-0305`（已结案）+ 20 个归档案件（只读）。
- 需要从干净状态重新验收时：`POST /api/quality/demo/reset`，或左下角头像菜单 →「重置服务端演示数据」，或删除 `data/` 后重启 `npm run server`。
- 登录：演示 SSO 网关。浏览器未登录时默认使用 `u-chen-siyuan`（陈思远，QE）；点击左下角头像切换演示身份，前端只提交 `userId`，**角色与数据范围只由服务端解析**（HttpOnly Cookie `ql_demo_user`；API 调用也可传 `X-Demo-User: <userId>`）。
- **数据范围（A2 起）**：所有读路径（bootstrap / 案件列表 / 详情 / Trace / 报告 / 导出 / 审批 / 通知）与 SSE 广播 / 重放都按当前身份 `dataScope` 过滤。陈思远初始**只看到范围 0318**；查看 `0312` 需切「周岚」或「顾明远」，查看 `0309` 需切「林浩」或「顾明远」；顾明远（allowAll）可见全部 24 件。直接打开范围外案件链接会提示「无权访问或未找到案件」。

### 演示账号

| userId | 姓名 | 角色 | 数据范围 |
| --- | --- | --- | --- |
| `u-chen-siyuan` | 陈思远 | `qe` | 苏州二厂 / SMT 03 线 / ECU-A21（0318 负责人） |
| `u-zhou-lan` | 周岚 | `qe` | 苏州二厂 / 机加 02 线 / 电机壳体 M-220（0312 负责人） |
| `u-lin-hao` | 林浩 | `qe` | 东莞一厂 / 组装 01 线 / FPC 连接器 C-08（0309 负责人） |
| `u-supervisor` | 王主管 | `quality_supervisor` | 苏州二厂 |
| `u-gu-mingyuan` | 顾明远 | `quality_lead` | 全部 |
| `u-process-wang` | 王工 | `process_engineer` | 全部 |
| `u-equipment-li` | 李工 | `equipment_engineer` | 全部 |
| `u-customer-zhao` | 赵敏 | `customer_quality` | 全部 |
| `u-auditor-li` | 李静 | `auditor` | 全部 |

---

## 2. 自动验证

```powershell
npm run typecheck    # 核心 + Web 类型检查（通过）
npm test             # 19 个测试文件、178 个用例全部通过
npm run build        # 核心类型检查 + Web 生产构建（通过）
npm run ci           # typecheck + test + build + npm audit --audit-level=high（通过，0 vulnerabilities）
```

其中 `tests/server-api.test.ts`（17 个用例）在 P0-8 基础场景（bootstrap 种子、主案件完整 API 流程、未定位路径、重提、超时 fail-closed、静态只读、新建案件、补充信息 / 新增假设 / 关闭、SSE 重放、持久化重启）之外，已补充：新建案件 S3→S4 通用探针模板（A1）一路结案与报告导出、读路径 / SSE 数据范围过滤（A2）、报告版本持久化与 md / html / json 导出、草稿 / 已签核 PDF（B5）、SLA T-30m / T-5m 提醒幂等、生产 SSO 模式（HS256 兼容）；通知投递 / 清理（A3/A4）与 RS256/JWKS（B6）分别见 `tests/notifications.test.ts`（4 例）与 `tests/sso.test.ts`（6 例）。

---

## 3. 手工验收脚本（浏览器，推荐按顺序走一遍）

打开 `http://127.0.0.1:5173/`（或 `/#/cases/QE-2025-0318`），确保已重置为初始种子。

### A. 0318 主案件：S2 → S7 全链路

| 步骤 | 操作 | 预期（服务端权威） |
| --- | --- | --- |
| A1 | 直接点「批准」（不填意见） | 前端必填校验：提示“审批意见为必填项”，不发送请求 |
| A2 | 填意见，点「批准」 | 200；审批卡变为“审批结果 · 已批准”，审批人陈思远（scope 允许同人）；阶段进入 **S3 假设生成**；审批卡下方角色提示/时间线更新；Trace 页新增 `approval_decided`、`stage_changed` |
| A3 | 点右上「继续调查」 | S3 → **S4 假设检验**；toast “进入 S4 假设检验” |
| A4 | 再点「继续调查」 | 执行 SPI 探针：ToolProxy 调 `spi.get_thickness` → 登记 `EV-023` → H3 变“已排除”（反驳证据 EV-023）→ 新增事实；`tool_requested / tool_decision / tool_result / evidence_registered / hypothesis_updated / fact_updated` 进入真实 Trace |
| A5 | 再点「继续调查」→ 弹窗输入 `237.6` → 「登记为人工验证证据」 | 策略判定 `supports`（`oven-retest-pilot@1.0`）：登记 `EV-024`（`human_validation`，provenance `human.u-chen-siyuan`），H1 保持 supported、置信度 ≥ 0.76、探针 done；新增事实 |
| A6 | 再点「继续调查」 | 执行相似案例检索（参考材料 `EV-025`，`reference-only` → status observed）；全部探针完成 → 进入 **S5 根因确认**，自动出现待审批「确认候选根因 H1」（`APR-0318-RC-01`，绑定假设哈希，四眼，`quality_lead`） |
| A7 | 当前身份陈思远，填意见后点「批准」 | **403** toast：`账号角色 [qe] 不在审批 … 要求的角色组内（quality_lead）`；审批仍待处理；审批卡提示“四眼原则：申请人与审批人必须分离…” |
| A8 | 左下角头像 → 切换「顾明远」；填意见，点「批准」 | 200；H1 状态变为“已确认”，阶段进入 **S6 措施与验证**；真实 Trace 写入 `hypothesis_updated(confirmed)`（human actor 顾明远）与带 8 条根因规则评估的 `stage_changed`（`guardEvidence`） |
| A9 | 点「继续调查」 | 创建 actions 审批（`APR-0318-ACT-01`）：审批卡显示三个会签角色组「质量负责人 · 待签 / 工艺工程师 · 待签 / 设备工程师 · 待签」、绑定对象「措施清单 v1.0（3 项）」、四眼原则、工作日历；按钮变为「签名同意」 |
| A10 | 顾明远填意见，点「签名同意」 | 200；审批仍为待审批，第 1 组变为「质量负责人 · 顾明远」；角色提示“当前身份已签名，等待其他会签角色组”；Trace 新增 `approval_signed`（不是 `approval_decided`） |
| A11 | 顾明远再点「签名同意」 | **409** toast：`账号 u-gu-mingyuan 已在审批 … 上签名，不能重复签名。` |
| A12 | 切换「王工」，填意见签名；再切换「李工」查看进度并签名 | 王工签名 → 2/3 仍 pending；李工签名 → 3/3 通过；阶段进入 **S7 报告沉淀**，自动装配 8D 草稿 v1.0（`report_drafted`，`citationCheck=passed`，内容哈希）并创建 report 审批（`APR-0318-RPT-01`，`quality_lead / customer_quality`，四眼） |
| A13 | 当前身份李工：审批卡角色提示“当前身份不在审批责任矩阵内…” | 不点批准（如点会 403）；切换「赵敏」（客户质量），填意见点「批准」 | 200；案件状态变为 **已结案**；`run_completed` 写入 Trace；报告审批绑定当前 `reportVersion + reportHash` |
| A14 | 打开「Trace 回放」选择 0318 | 事件为真实 Harness 事件（真实 seq / 哈希链），含 `tool_*`、`evidence_withdrawn`、`approval_signed`、`stage_changed`（含 `guardEvidence`）、`report_drafted`、`run_completed`；无浏览器内 reducer 生成的伪事件 |

### B. 0312：跨数据范围 + 四眼 + 第二张多签审批

| 步骤 | 操作 | 预期 |
| --- | --- | --- |
| B1 | 切「周岚」或「顾明远」后打开 `/#/cases/QE-2025-0312`（陈思远直接打开会显示「无权访问或未找到案件」，API `GET /cases/QE-2025-0312` → 403） | 待审批「确认候选根因 H1」（`APR-0312-RC-01`，绑定 H1）；顾明远角色提示可签，周岚（qe）提示不在审批责任矩阵内 |
| B2 | （API）以陈思远 `POST /cases/QE-2025-0312/...` 或 `POST /approvals/APR-0312-RC-01/decision` | **403**：`账号数据范围无权访问 / 审批案件 QE-2025-0312`（读路径与命令层双重校验） |
| B3 | 切换顾明远，填意见点批准 | 200；H1 confirmed；进入 S6；点「继续调查」创建 actions 审批，三组会签待签（`APR-0312-ACT-01`） |

### C. 0309 / 0305：多签待审批 & 只读历史案件

- `/#/cases/QE-2025-0309`：切换「林浩」或「顾明远」后可打开（陈思远 / 周岚 / 王主管不可见）；已有 `APR-0309-ACT-01`（actions，三组会签），由 3 个不同演示账号依次签名可推进到报告阶段。
- `/#/cases/QE-2025-0305`（已结案，苏州二厂）：切王主管或顾明远可见（陈思远范围外 403），与 20 个归档案件均为只读；页面上任何写操作按钮被禁用/拒绝；直接 POST 命令返回 409 `CASE_READ_ONLY`。

### D. 退回 / 超时 / 重提

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 退回重提 | 在 0318 重置后，范围审批点「退回补充」并填意见 → 页面出现「重新提交审批」 | 旧单 `returned` 保留（审批中心可见，含意见）；点击重提后生成**新审批单**（`APR-0318-SCP-02`，卡片与时间线显示“关联原单 APR-0318-SCP-01”）；新单到期时间按当前时间 + 2 业务小时计算；切换王主管可批准新单 |
| 倒计时到期 | 审批等待到 `expiresAt`（或临时修改系统时间/等待） | 倒计时归零后前端调用 `POST /api/quality/expire-due`，服务端以 **system actor** 写入 `approval_decided(expired)`（fail-closed），案件 `waiting_human`，审批结果卡显示“超时未处理，已自动拒绝”，可「重新提交审批」 |
| 过期后补批 | 审批已过期时再点批准 | 409 `APPROVAL_EXPIRED`（或已写入过期后为 409 `APPROVAL_ALREADY_DECIDED`），不会通过 |

### E. 其他页面与体验

- 「人工审批」页：3 条待审批按到期时间升序，显示会签进度 `0/1`、`0/3`、角色组 chip、绑定对象、工作日历 `CN-SUZHOU-PILOT-8H`。
- 「Trace 回放」：`/#/trace?case=QE-2025-0318` 展示真实事件流；「导出 Trace JSON」可用。
- 「报告生成」：已结案后可见已签核报告状态与引用。
- 「系统设置 → 重置演示数据」或头像菜单「重置服务端演示数据」：清空 SQLite + Trace 并重新重放种子（回到 3 项待审批）。
- 响应式：1440 / 1280 / 1100 / 820 / 390 宽度无横向溢出（已用 Playwright 实测）。

---

## 4. API 速查（默认 `http://127.0.0.1:8787`，统一响应 `{ data, meta? }`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 存活 + 当前策略 ID |
| `GET` | `/api/auth/me` | 当前身份、演示账号列表 |
| `POST` | `/api/auth/demo-login` | `{ userId }` → 设置 HttpOnly Cookie（演示 SSO） |
| `POST` | `/api/auth/logout` | 清除 Cookie |
| `GET` | `/api/quality/bootstrap` | Web hydrate：AppData（按 `dataScope` 过滤）+ user/users/policy/serverNow/lastSeq/sourceHealth/managedCaseIds |
| `GET` | `/api/quality/cases?q=&status=` | 案件列表（按 `Principal.dataScope` 过滤） |
| `POST` | `/api/quality/cases` | 新建 S0 案件（需 `Idempotency-Key`） |
| `GET` | `/api/quality/cases/:caseId` | 案件 + 审批 + 该案 Trace + pending + managed 标记（范围外 403） |
| `GET` | `/api/quality/cases/:caseId/trace?afterSeq=&types=&q=&limit=` | 事件分页 / 过滤（范围外 403） |
| `PATCH` | `/api/quality/cases/:caseId/scope` | 保存结构化范围草稿（A1 / 第二轮） |
| `POST` | `/api/quality/cases/:caseId/advance` | 推进 S0→S1 / S1→S2（守卫） |
| `POST` | `/api/quality/cases/:caseId/scope/submit` | 提交范围审批（绑定草稿哈希，201） |
| `POST` | `/api/quality/cases/:caseId/notes` | `{ text }` 人工补充（仅上下文） |
| `POST` | `/api/quality/cases/:caseId/hypotheses` | 人工新增假设（open） |
| `POST` | `/api/quality/cases/:caseId/close` | 关闭案件（pending 自动 expired） |
| `POST` | `/api/quality/cases/:caseId/runs` | `{ mode: 'continue' }`：S3→S4 开始验证（无 `nextSteps` 时生成 3 条通用模板探针）；S6 发起措施审批 |
| `POST` | `/api/quality/cases/:caseId/pause` / `resume` | 暂停 / 恢复 Run |
| `POST` | `/api/quality/runs/:runId/pause` / `resume` | 同上（按 Run） |
| `POST` | `/api/quality/cases/:caseId/probes/:stepId/execute` | 执行自动只读探针（SPI / 相似案例 / 模板探针；`probeContext` 回退默认参数） |
| `POST` | `/api/quality/cases/:caseId/measurements` | `{ stepId, value, ... }` 现场复测（人工验证证据；策略规则版本化） |
| `POST` | `/api/quality/cases/:caseId/recompute` | 重新读取当前投影（按范围） |
| `GET` | `/api/quality/approvals?status=pending\|decided\|all&mine=1` | 审批中心（按 `dataScope` 过滤；`mine=1` 返回当前身份可处理的待审批 + 自己已签署 / 已决定的审批） |
| `POST` | `/api/quality/approvals/:approvalId/decision` | `{ decision, comment, reasonCode? }`，**必须** `Idempotency-Key` |
| `POST` | `/api/quality/approvals/:approvalId/resubmit` | 重提（新审批单 + `resubmits`） |
| `POST` | `/api/quality/expire-due` | 超时策略扫描（system actor 写入 expired） |
| `GET` | `/api/quality/notifications?caseId=` | SLA 提醒 Outbox（含 `channel / deliveryStatus / attempts / lastError / sentAt / nextAttemptAt / recipients`；范围外 caseId 403） |
| `POST` | `/api/quality/sla/run` | 手动触发一次 SLA 提醒扫描 |
| `POST` | `/api/quality/notifications/dispatch` | 投递待发送通知（Webhook） |
| `POST` | `/api/quality/maintenance/cleanup` | 清理过期幂等键与 30 天前非 pending 通知 |
| `GET` | `/api/quality/cases/:caseId/report` | 报告视图：版本 / 正文 / 哈希 / 引用校验 / 状态 / 审批 / 版本列表（范围外 403） |
| `GET` | `/api/quality/cases/:caseId/reports/:version/export?format=md\|html\|json\|pdf` | 导出报告（草稿水印 `X-Report-Watermark: draft` / 已签核 `none`；PDF 服务端 Chromium 渲染，无渲染器 503；范围外 403；不存在版本 404） |
| `GET` | `/api/quality/sources/health` | 数据源健康（演示） |
| `GET` | `/api/quality/trace/export?caseId=` | 导出真实 Harness Trace（按范围过滤；跨范围 caseId 403） |
| `POST` | `/api/quality/demo/reset` | 仅演示：清库并重新重放种子 |
| `GET` | `/api/quality/stream?afterSeq=` | 全局 SSE：`hello / trace / case / notification / ping / reset`（按当前身份范围过滤） |
| `GET` | `/api/quality/cases/:caseId/events?afterSeq=` | 按案 SSE（支持 `Last-Event-ID`；范围外 403） |

错误模型：`{ error: { code, message, details? } }`。常见：`401 UNAUTHENTICATED`（sso 模式）、`400 VALIDATION_FAILED`、`403 FORBIDDEN`（含读路径范围外）、`404 NOT_FOUND`、`409 GATE_BLOCKED / APPROVAL_EXPIRED / APPROVAL_ALREADY_DECIDED / ALREADY_SIGNED / CASE_READ_ONLY / IDEMPOTENCY_CONFLICT`、`422 EVIDENCE_REF_INVALID`、`502 SOURCE_UNAVAILABLE / SOURCE_DEGRADED`、`503 PDF_RENDERER_UNAVAILABLE`、`500 PDF_RENDER_FAILED / INTERNAL_ERROR`。

PowerShell 调用示例（切换为顾明远并批准根因）：

```powershell
$headers = @{ 'X-Demo-User' = 'u-gu-mingyuan'; 'Idempotency-Key' = 'manual-rc-001' }
$body = @{ decision = 'approved'; comment = '同意根因 H1' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8787/api/quality/approvals/APR-0312-RC-01/decision' -Headers $headers -ContentType 'application/json' -Body $body
```

---

## 5. 数据与文件

| 路径 | 说明 |
| --- | --- |
| `data/qualisleuth.sqlite` | SQLite 投影：`cases`（Web 视图）、`approvals`、`case_projections`（fold 投影副本）、`workflow_meta`、`trace_index`、`idempotency_keys`、`notifications`（Outbox + 投递状态，旧库自动补列）、`report_versions`（报告版本）、`meta`（知识库 / 案件顺序 / 静态 Trace） |
| `data/trace.jsonl` | 真实 Harness Trace（只增 JSONL，每行 sha256 哈希链事件，`schemaVersion=2`）；服务重启时校验并恢复 |
| `data/locks/` | 单机多进程文件锁（按案锁 + Trace 追加锁） |
| `src/server/*` | Host API 服务（见 `docs/06` §8.1；含 `notifications.ts`、`report-pdf.ts`、`source-hub-http.ts`） |
| `web/src/api.ts`、`web/src/store/AppStore.tsx` | Web 客户端与 API 接线 |
| `tests/server-api.test.ts`、`tests/notifications.test.ts`、`tests/sso.test.ts` | 集成 / 通知 / SSO 测试（合计 27 例；全仓 19 文件 / 178 例） |

---

## 6. 已知边界（本次未完成 / 有意保留）

| 项 | 现状（P0-8 原始边界 → 后续 / AB 已补齐项） |
| --- | --- |
| 真实 Pi Runtime | ✅ Bridge 已适配锁定 `@earendil-works/pi-coding-agent@1.11.0`（`pi-runtime-bridge.ts`）；演示探针仍由服务端工作流直接调 `Harness.executeTool`（真实模型凭据下联调待接，见 `docs/09` §5） |
| 真实 Source Hub | ✅ `HttpSourceHub` 已实现（`SOURCE_HUB_MODE=http`）；默认仍为 `DemoSourceHub` 演示数据，真实 Adapter / 网关部署待接 |
| 认证 | ✅ 演示 SSO（Cookie / `X-Demo-User`）已保留；生产 `sso` 模式支持 RS256 / ES256 + JWKS / 静态公钥（`jose`，算法白名单 / iss / aud / kid 轮换）与 HS256 兼容；真实 QualiRoot 网关联调待接 |
| 数据范围过滤 | ✅ 读路径（bootstrap / cases / 详情 403 / trace / approvals·`mine=1` / notifications / report / 导出 / trace 导出）与 SSE 广播 / 重放均按 `Principal.dataScope` 过滤（A2） |
| 新建案件推进 | ✅ S0→S2 推进 + 范围草稿编辑 / 提交审批 + **S3→S4 通用模板探针**（A1），新案件可走到结案；更多探针类型待扩展 |
| 多实例部署 | ✅ 单机多进程文件锁 + JSONL 校验 + `refreshExternal()` 同步已落地；多主机 Trace 单写者 / 共享事件总线待接 |
| 到期前提醒 / 通知 | ✅ T-30m / T-5m 提醒 + SQLite Outbox + Webhook 投递通道（HMAC / Token、退避重试、失败审计）+ 清理任务（A3/A4）；SMTP / IM 通道待接 |
| Evidence 去重（dedupeKey） | ✅ 已实现（`evidence_reused`） |
| 报告导出 | ✅ 草稿 / 已签核版本 + md / html / json 导出 + **服务端 PDF**（`playwright-core` + 本机 Chrome，B5） |
| 评测 / 观测 | 仍为示例数据；Trace 级评测集与线上埋点待接；`npm run ci` 门禁已落地（B7） |
