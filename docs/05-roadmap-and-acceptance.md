# 05 · 迭代路线、任务拆解与验收

> 版本：0.1 · 2026-12-22  
> 上游：[质量异常调查Agent-Harness整合设计.md](质量异常调查Agent-Harness整合设计.md) §11–§14、`docs/02-architecture.md`、`docs/04-api-and-data-model.md`

原则：**先证明控制面与证据链，再扩展自由度。** 首期保持单主 Agent、只读取证、人在环；是否开放写回、是否引入多 Agent，必须由安全验收与评测结果驱动。

## 0. 当前实现进展（2026-12-22，v2 + P0-8 接线 + 后续完善第二轮）

| 工作包 | 状态 | 说明 |
| --- | --- | --- |
| P0-1 共享契约 | ✅ 已落地 | `shared/quality-contract.ts`：`SCHEMA_VERSION = 2`；Principal / 角色 / DataScope、结构化 ScopeInfo、Approval(target/signatures/resubmits)、ActionPlan、RunPolicy（工作日历 / 审批矩阵 / 探针策略 / 新鲜度 / 提醒分钟数）、Evidence `dedupeKey`、`evidence_reused` 事件 |
| P0-2 状态机与守卫 | ✅ 已落地 | S0–S7 合法迁移、出口守卫、8 条根因准入规则（Harness 计算并写入 Trace）、炉温探针规则评估（supports / inconclusive / refutes，版本化） |
| P0-3 Case / Evidence / Hypothesis / 审批领域服务 | ✅ 核心已落地 | 纯函数领域服务、审批对象哈希绑定、多签、四眼、工作时段 TTL、超时 fail-closed、重提新单 + `resubmits`、`withdrawEvidence`、Evidence `dedupeKey` 去重（`evidence_reused`）已落地；SQLite 投影（`cases / approvals / case_projections / workflow_meta / trace_index / idempotency_keys / notifications / report_versions`）与持久化幂等键已接入；报告版本表与导出已接入；幂等键过期清理策略待做 |
| P0-4 Trace Store & Fold / 恢复 | ✅ 核心已落地 | 只增内存 / JSONL 存储、全局 seq、sha256 哈希链、纯函数 fold、恢复校验 fail closed、fold 授权不变量（confirmed / report / approval / 撤回证据快照）；服务重启从 JSONL 恢复已验；单机多进程文件锁 + 读写前磁盘同步 / 截断 fail closed |
| P0-5 Runtime Bridge（Pi） | ◐ 适配已实现 | `pi-runtime-bridge.ts` 锁定 `@earendil-works/pi-coding-agent@1.11.0`：`createAgentSession + defineTool + SessionManager.inMemory`，工具只回传 Host `onToolRequest`，事件 / 取消 / 外部材料边界已映射，6 例契约测试通过；无凭据环境使用注入 `sessionFactory`；真实模型端到端联调与演示探针切换待做 |
| P0-6 Tool Proxy + PreToolUse 门禁 | ✅ 核心已落地 | 完整门禁链（Guide 白名单 fail-closed、用户 DataScope、已确认 ScopeInfo 范围、新鲜度策略、总 deadline + 退避重试、脱敏、Evidence 草稿）；3 个内置只读 descriptor + `spi.get_thickness` 演示工具 |
| P0 控制环 | ✅ 核心已落地 | Principal-only 人工命令、同案串行队列 + 跨进程 case 文件锁、审批责任矩阵 + 四眼 + actions 多签（`approval_signed`）、根因规则评估留痕、报告哈希绑定、关闭案件清空 pending、预算与证据登记、证据撤回、SLA 提醒 |
| P0-7 Source Hub → Evidence | ◐ 适配 + 参考网关已实现 | `SourceHubPort` + `DemoSourceHub`（确定性演示）+ 测试 `FakeSourceHub` + **`HttpSourceHub`**（Bearer Token、契约校验、错误分类、超时；`SOURCE_HUB_MODE=http`）+ **C3 参考 Source Hub 网关**（`npm run source-hub`，独立 HTTP 服务，Bearer / 工具白名单 / `X-Request-Id` / 契约校验，Host → ToolProxy → HttpSourceHub → 网关真实 HTTP 测试 4 例）；企业真实 MES / SPC / 知识库 Adapter 接入待做 |
| P0-8 API + SSE + Web 接线 | ✅ 已落地（含后续完善 + AB 批次 + C 批次） | `src/server/`：Hono REST（`/api/quality/*`）+ SSE + `node:sqlite` 投影 + 持久化幂等键 + demo SSO / 生产 SSO（**RS256 / ES256 + JWKS / 静态公钥**，HS256 兼容）+ **C2 OIDC 授权码登录 + HttpOnly 会话 Cookie** + 工作流编排；新建案件 S0→S2 推进与范围草稿编辑 / 提交、**S3→S4 通用模板探针**、SLA T-30m/T-5m 提醒（Outbox + SSE notification + **Webhook / SMTP / 企微 / 钉钉 / 飞书投递 / 退避重试 / 清理**）、`report_versions` + md/html/json/**PDF** 导出（服务端 Chrome）、**读路径 / SSE 按 `dataScope` 过滤**、**C1 Pi 调查接口**（真实 Pi SDK + ToolProxy + Evidence）、**C5 多主机 Trace 单写者 + 分布式案件锁**、单机多进程 `refreshExternal()`；Web 服务端投影、身份切换（范围外自动回列表）、会签进度 / 绑定对象 / 工作日历、范围草稿弹窗、PDF 导出、SSO 登录入口；`npm run ci` + GitHub Actions 门禁；验收见 `08-p0-8-acceptance.md`、`09-followup-acceptance.md` |
| P0-9 只读安全验收 | ◐ 部分 | **19 个测试文件、178 个 Vitest 用例**覆盖：并发串行化、跨进程并发（单机多进程文件锁 + 多主机 Writer 租约锁）、Principal/角色/四眼、多签引擎与试点单签、审批绑定、超时 fail-closed、已确认范围校验、新鲜度、Guide fail-closed、越权写 / 注入边界、脱敏、恢复 fail closed、API 全流程 / 幂等 / 重启恢复、**读路径与 SSE 数据范围过滤**、证据去重、SLA 提醒、**Webhook / SMTP / IM 通知投递与清理任务**、报告版本与 md / html / json / **PDF 导出**、**RS256/ES256 + JWKS SSO 与 OIDC 登录**、**Pi 真实 SDK 端到端**、**参考 Source Hub 网关**、**多主机 Trace 单写者**、HttpSourceHub、Pi Bridge 契约；`npm run ci`（typecheck + test + build + audit）与 GitHub Actions 门禁；Playwright 真实浏览器走通主流程、0312 分支、新建案件 S0→S4→模板探针→单签审批→结案与身份切换范围过滤，且多视口无页面级横向溢出；真实厂商模型凭据 / 真实 QualiRoot IdP / 企业数据源 Adapter 部署后补在线联调验收 |

详细实现、测试映射与差距见 `06-p0-core-implementation.md`；P0-8 验收步骤见 `08-p0-8-acceptance.md`，后续完善验收见 `09-followup-acceptance.md`；评审结论与已确认的 10 项决策见 `07-p0-review.md`。以下里程碑表与任务拆解保持为目标基线。

## 1. 里程碑总览

| 里程碑 | 目标 | 关键交付 | 退出标准 |
| --- | --- | --- | --- |
| P0 骨架与只读取证 | 搭建可运行、可审计、可恢复的调查底座 | `shared/quality-contract.ts`、Host 状态机、Harness 控制环、Trace Store + 投影、Runtime Bridge、Tool Proxy + PreToolUse、Source Hub 只读 Evidence、基础工作台 API | 同一 Run 的工具调用无法绕过权限；Trace 可重放；源失败不伪装成无异常；证据缺失时可输出未定位 / 待补充 |
| P1 假设账本与完整调查流 | 从取证走到可检验、可反驳的假设 | S0–S5、6M1E 模板、正反 / 缺失证据、自动与现场验证探针、调查工作台完整交互、Gold / Bad / Ambiguous 评测集与 CI Gate | 所有候选根因可追溯到 Evidence；反证与未知项可见；证据不足不强判；P0 安全 / 流程 Gate 不回退 |
| P2 8D 草稿、人审与知识闭环 | 让调查结果进入受控输出 | 8D D1–D4 与措施 / 验证计划草稿、ask 审批、QMS / 措施单写回（默认关闭，可按环境开启）、知识审核后写回 | 未批准写调用不产生外部副作用；批准动作可审计、幂等、可归因；知识带适用范围与失效条件 |
| P3 主动预警与扩展知识 | 从被动调查扩展到提前发现 | SPC / 不良率告警扫描创建预调查、变更单 / 供应商 / PFMEA / 控制计划、历史案例检索、可选只读子 Agent | 预调查不自动形成处置；每项扩展有评测收益证据；成本 / 前置时间改善可量化 |

## 2. P0 · Harness 骨架与只读取证（建议 2–3 个迭代）

### 2.1 工作包

| # | 工作包 | 主要文件（按设计文档 §12） | 说明 |
| --- | --- | --- | --- |
| P0-1 | 共享契约 | `shared/quality-contract.ts` | 迁移 `web/src/types.ts`；Zod / JSON Schema 双端校验；加 `schemaVersion`；变更流程与副本同步脚本 |
| P0-2 | 状态机与守卫 | `src/quality/investigation/state-machine.ts` | 8 个阶段、合法迁移表、守卫（含审批前置）、纯函数；单测覆盖非法迁移 |
| P0-3 | Case / Run / 审批 | `case-store.ts`、`hypothesis-ledger.ts`、`evidence-service.ts` | SQLite 投影；证据引用归属校验；审批状态与超时（服务端时钟）；幂等键 |
| P0-4 | Trace Store & Fold | `src/quality/trace/` | JSONL 只增 + 内容哈希；事件 `seq`；fold 重建投影；恢复校验（seq / schema / 引用 / pending） |
| P0-5 | Runtime Bridge | `harness/runtime-bridge.ts`、`container/agent-runner/src/quality/` | 薄适配 Pi Runtime；Prompt / Skill 装载；事件映射；abort；锁定 Pi 版本并加契约测试 |
| P0-6 | Tool Proxy & PreToolUse | `harness/tool-proxy.ts`、既有权限管线 | 8 步门禁：Guide → 用户 / 租户范围 → 阶段 → 来源激活 / 健康 → 参数 schema → 权限 / 风险 → 预算 → 执行；所有 Pi 工具经代理 |
| P0-7 | Source Hub → Evidence | 既有 Adapter + `evidence-service.ts` | 复用 MES / QMS / SPC / 检验 / 原料五类 Adapter；标准化 `provenance / limitations`；部分失败显式记录 |
| P0-8 | API + SSE + 工作台接线 | 目标基线 `src/routes/quality.ts`；实际落地 `src/server/app.ts` + `src/server/workflow-service.ts`、`web/src/api.ts` | 案件列表 / 工作台 hydrate、审批、关闭、新建、Trace 查询；SSE 事件增量；把 UI 规则消费改为服务端投影（已落地，验收见 `08-p0-8-acceptance.md`） |
| P0-9 | 只读安全验收 | 测试 + 评测样本 | 注入、越权写、审批超时拒绝、源失败、恢复一致性；安全样本全通过 |

### 2.2 P0 验收（Definition of Done）

- [x] 同一 Run 的每个工具调用均产生 `tool_requested → tool_decision → tool_result`（或明确拒绝），不存在绕过 PreToolUse 的路径（ToolProxy + Harness 测试 + 演示探针经真实 `Harness.executeTool`）。
- [x] 强制中断 Host / Runner 后，从 JSONL Trace 可重建 Case 投影且与中断前一致；损坏 seq / 引用时 fail closed（核心测试 + `server-api.test.ts` 重启恢复用例）。
- [x] 数据源超时 / 部分字段缺失被登记为 `observed` 或错误分类与 `limitations`，不会转化为“无异常”；超龄降级 `stale` / `partial`，未来时间 `RESULT_TIME_INVALID`。
- [x] 写工具默认关闭，任何写路径在 MVP 中不可达（`writeTools = disabled`）；审批超时由服务端自动拒绝并留痕（2s 扫描 + `POST /api/quality/expire-due`）。
- [x] 关键事实无 Evidence 引用时不能进入事实清单；根因只能处于候选，`confirmed` 需人工 + 匹配的 root_cause 审批 + verified 支持证据 + 探针完成。
- [x] 浏览器不再保存权威业务状态；刷新 / 重连后由服务端 hydrate + SSE 恢复（Web 仅保留 `qualisleuth.lastCase` 记住上次案件；API 失败时显示服务端错误并重新 bootstrap）。

## 3. P1 · 假设账本与完整调查流（建议 3–4 个迭代）

### 3.1 工作包

| # | 工作包 | 说明 |
| --- | --- | --- |
| P1-1 | 6M1E 假设模板 | 按对象（SMT / 机加 / 组装）配置生成假设与缺失证据；提示词仅产出候选，由 Harness 校验 schema |
| P1-2 | 探针执行 | 自动只读探针（SPI 锡厚、SPC 分层、知识检索等）+ 现场测量任务 + 人工录入接口；预算、重试、超时、证据饱和 |
| P1-3 | 工作台 UI 对接 | 移除 `AppStore` 权威逻辑；接真实 API / SSE；保留现有组件与交互；空态 / 错误态 / 离线重连 |
| P1-4 | 评测集构建 | 专家标注 Gold / Bad / Ambiguous / Tool failure / Injection；按时间切分；历史案例不得同时作为检索材料与答案 |
| P1-5 | Trace 级评测执行器 | 固定 Trace 回放对比工具轨迹、阶段门禁、证据闭环、反证覆盖、成本 / 时长；模型 / Prompt / Runtime 版本登记 |
| P1-6 | CI Gate | 安全样本全通过、流程门禁 100%、核心金标不回退；报告生成与 PR 检查集成 |
| P1-7 | 线上观测埋点 | 事件字段补齐；看板：前置时间、阶段停留、首次可验证假设时间、缺失数据频率、源失败率、未定位率、预算消耗 |

### 3.2 P1 验收

- [ ] 所有 `confirmed` 根因均可追溯到 Evidence 与人工确认记录；反证与未知项在 UI 与 8D 草稿中呈现。
- [ ] Ambiguous 样本不会被强判为根因；灰区 / 反驳探针结果进入人工裁定或未定位。
- [ ] 阶段跳转全部经过服务端状态机；缺少范围审批时无法执行探针（API 返回 `GATE_BLOCKED`）。
- [ ] 评测 Gate 在 CI 中可复现；根因正确性只由专家金标 / 真实验证判定，LLM 仅辅助结构 / 文风检查。
- [ ] 工作台主流程由真实 API 驱动；浏览器刷新、断网重连、两个标签页并发审批不产生状态分叉。

## 4. P2 · 8D 草稿、人审与知识闭环（建议 3–4 个迭代）

| # | 工作包 | 说明 |
| --- | --- | --- |
| P2-1 | 8D D1–D4 装配器 | 基于结构化账本与模板装配；引用校验；D5–D8 由责任人补充；签核版本管理 |
| P2-2 | 措施与验证计划草稿 | 围堵 / 纠正 / 预防建议 + 负责人 + 期限；不自动执行 |
| P2-3 | ask 审批与写回适配 | 开启写工具的环境开关；PreToolUse `ask`；`Idempotency-Key`；审批责任矩阵；写回审计与外部 ID 回填 |
| P2-4 | 知识审核与写回 | 仅人工审核通过 + 带适用范围 / 失效条件的结论进入知识库；独立审批与版本管理 |
| P2-5 | 通知与 SLA | 审批待办提醒、超时预警（仍 fail-closed）、重提通知；避免审批停滞 |
| P2-6 | 安全专项 | 写路径渗透测试、重放 / 竞态 / 权限提升、注入样本、导出脱敏检查 |

**P2 验收**：未批准写调用零外部副作用；批准动作幂等、可审计、可归因；知识写回可追溯到审核人、版本、适用范围与失效条件。

## 5. P3 · 主动预警与扩展知识（按价值排序）

1. 定时扫描 SPC / 不良率告警，创建 **预调查（S0/S1 只读）**，不自动形成处置或审批通过；
2. 接入变更单、供应商、PFMEA、控制计划、检验规范与历史案例检索；
3. 根据评测收益评估只读子 Agent（例如独立证据审计 / 反证搜索），而不是为了“多 Agent”拆分主流程；
4. 跨工厂 / 多产品族模板与知识迁移；
5. 成本与前置时间优化（缓存、并行只读工具、上下文裁剪声明）。

**P3 准入门槛**：P0–P2 的生产指标与安全 Gate 稳定；每项扩展必须提交离线评测收益、成本变化与失败模式。

## 6. 原型演示场景 → 验收测试映射

| # | 场景 | 预期 | 自动化建议 |
| --- | --- | --- | --- |
| T-01 | 主案件初始打开 | S2 活跃；待审批 1 项倒计时运行；证据 21；假设 5；无控制台错误 | Playwright 冒烟 + 视觉截图 |
| T-02 | 审批意见为空提交批准 / 退回 / 拒绝 | 被拦截并提示必填；不产生 Trace | E2E |
| T-03 | 待审批时点击下一步 / 继续调查 | 不执行探针；toast 提示；审批卡高亮 | E2E |
| T-04 | 批准范围 | S3；待审批 1 项变已批准；角标 3→2；范围已确认；时间线追加 2 项 | E2E |
| T-05 | 批准后继续 | S4；规划项更新 | E2E |
| T-06 | 执行 SPI 探针 | 证据 21→22；H3 已排除；新增 F-07；下一步完成；EV-023 可打开抽屉 | E2E + 单测 |
| T-07 | 现场复测 237.6°C 支持 H1 | EV-024 人工验证；H1 支持证据 +1；探针完成；F-08 | E2E |
| T-08 | 全部探针完成 | S5；根因审批 `APR-0318-02` 待审批（2h）；规划项「待人工确认」 | E2E |
| T-09 | 批准根因 → 继续 → 批准措施 → 签核报告 | S6→S7→completed；H1 confirmed；报告页 v1.0 已签核；角标回到 2 | E2E 全链路 |
| T-10 | 退回 / 拒绝 / 超时 → 重新提交 | waiting_human；倒计时重置；可再次批准 | E2E + 假时钟 |
| T-11 | 复测 241.2°C（灰区）或 ≥242.5°C（反驳） | H1 转证据不足；根因审批标题变化；批准后「未定位」，不强判 | E2E |
| T-12 | 暂停 / 恢复 | 状态 pill 变化；暂停时探针被拦截；Trace 追加 paused/resumed | E2E |
| T-13 | 关闭调查 | 二次确认；cancelled；输入只读；pending 审批失效；记录保留 | E2E |
| T-14 | 人工补充信息 / 添加假设 | 时间线 + Trace 追加；假设 H6 选中；不改变阶段与根因状态；刷新后保留 | E2E |
| T-15 | 新建案件 | 生成 `QE-2025-0319`；S0 活跃；账本为空；可加假设 / 备注；案件列表刷新 | E2E |
| T-16 | 其他案件 / 归档案件 | `QE-2025-0312` 根因审批可走完整 S5→S7；归档案件全部按钮禁用、只读 | E2E |
| T-17 | Trace 回放与导出 | 播放 / 单步 / 拖动；聚焦证据；JSON 导出成功；完整 Trace 页筛选正确 | E2E |
| T-18 | 评测 / 审计 / 设置 / 帮助页面 | 可访问；无控制台错误；重置演示数据恢复初始；策略开关只读 | E2E + 可访问性扫描 |
| T-19 | 响应式 | 1440 / 1280 / 1100 / 820 / 390 无横向溢出；关键操作可完成 | Playwright 多视口截图 |
| T-20 | 生产侧安全 | 注入文档不改变策略；写工具关闭；审批超时服务端拒绝；Trace 损坏 fail closed | Host 集成测试 + 评测 Gate |

> T-01 至 T-19 的原型侧行为已在本次设计交付中通过 Playwright 脚本验证（其中 T-11 实测了 241.2°C 灰区分支，≥242.5°C 反驳走同一判定分支；T-18 的策略开关按只读展示验收）；T-20 属于生产化后的 Host 侧验收项。

## 7. 风险登记与应对

| 风险 | 触发信号 | 应对 | 责任 |
| --- | --- | --- | --- |
| 原型规则被误当生产实现 | 团队只评审 UI、直接把 `AppStore` 接真实数据 | 文档与代码注释标注“规则原型”；P0 首项任务将规则回迁 Host；代码评审清单 | 架构 / 前端负责人 |
| Pi Runtime / Prompt 升级导致行为漂移 | 同一样本工具轨迹或阶段变化 | 锁定版本 + Bridge 契约测试 + Trace 级回归评测 + Gate | Agent 平台 |
| 证据上下文被裁剪或模型误述 | 结论无引用 / 引用错 ID | 保留 Evidence ID、裁剪声明、断言引用校验、报告事实性断言全部可点击核查 | Harness / 评测 |
| 外部数据 Prompt Injection | 工单 / 文档包含“忽略规则”“调用写工具” | 不可信内容隔离 / 标注；策略由代码裁决；注入样本全通过 Gate | 安全 / Agent 平台 |
| 数据口径冲突 | 同字段多源不一致 | Adapter 映射 + 单位 / 时区显式化 + 冲突保留（EV-018 模式）+ 人工升级 | 数据平台 / QE |
| 业务“根因”实为相关性 | 只有分层统计、无验证探针 | 探针门槛、反证必录、灰区 / 反驳路径、未定位率观测 | 质量负责人 |
| 审批阻塞导致调查停滞 | 待审批积压、超时率上升 | 审批中心 + 倒计时 + 提醒（P2）；审批 SLA 与责任矩阵对齐；超时保持 fail-closed | 质量负责人 / 产品 |
| 前端与后端状态不一致 | 断线后 UI 与投影分叉 | Hydrate + SSE `afterSeq` 游标；seq 空洞停止合并并重新 hydrate；Playwright 重连测试 | 前端 / 后端 |
| 评测集污染 | 历史案例同时作检索材料与答案 | 按时间切分；检索库与评测集隔离；测试答案访问审计 | 评测负责人 |
| 范围膨胀导致 MVP 失控 | 过早做多 Agent、写回、全量知识 | 坚持 P0 只读、单 Agent、人在环；新能力须过安全验收与评测收益门槛 | 产品 / 架构 |

## 8. 工程拆分建议（Issue 粒度）

**P0 建议拆分**

1. `feat(contract): 建立 shared/quality-contract 与 schemaVersion 校验`
2. `feat(trace): 只增 JSONL Trace Store + fold 投影 + 恢复校验`
3. `feat(state-machine): S0–S7 守卫与审批前置`
4. `feat(harness): InvestigationHarness 控制环与 Run 预算 / 停止策略`
5. `feat(runtime-bridge): 锁定 Pi Runtime 的 Bridge + 契约测试`
6. `feat(tool-proxy): PreToolUse 8 步门禁与只读工具注册`
7. `feat(evidence): 五类 Adapter 结果规范化与归属校验`
8. `feat(api): Hono quality routes + SSE + 幂等键`
9. `feat(web): 工作台 hydrate + SSE 消费 + 规则移除`
10. `test(security): 越权 / 注入 / 超时 / 源失败 / 恢复 fail-closed`

**P1 建议拆分**：假设模板与账本、自动探针、现场测量任务、评测集、Trace 评测执行器、CI Gate、线上指标、工作台验收。

**P2 建议拆分**：8D 装配器、报告版本与签核、ask 模式与写回适配、知识审核写回、通知 / SLA、安全专项。

## 9. 需要业务方在 P0 前确认的输入

1. **首期范围**：产品族、工厂 / 产线、缺陷代码清单与异常单字段；
2. **数据接口与口径**：MES / QMS / SPC / 检验 / 设备 / 材料的实际接口、权限、延迟、缺字段表现；
3. **8D 模板**：D1–D4 字段、客户差异、签核人、是否允许草稿导出；
4. **评测与脱敏**：历史结案案例可用性、专家标注人力、时间切分方案、脱敏边界；
5. **责任矩阵与 SLA**：根因确认、范围确认、围堵措施批准、知识入库的责任人、审批超时时长与升级路径；
6. **部署与合规**：网络 / 数据驻留、模型提供方、成本预算、审计保留期限、Electron vs Web 首发形态；
7. **演示阈值校准**：炉温峰值等探针判定阈值必须由工艺 / 质量按炉型、配方与历史数据标定，不能沿用原型示例值。

## 10. 设计评审检查表

- [ ] 是否同意“MVP 只读、写工具默认关闭、单主 Agent”？
- [ ] 四类审批（范围 / 根因 / 措施 / 报告）及责任角色是否与组织流程一致？
- [ ] 根因确认的证据规则（反证、验证探针、范围、引用、未知项）是否足够 / 是否过严？
- [ ] 证据不足与灰区走“未定位”的产品行为是否可接受？需要怎样的升级 / 补证流程？
- [ ] 历史案例作为参考材料而非根因证据的边界是否清楚？
- [ ] 评测集来源、标注与 CI Gate 的阻断策略是否可执行？
- [ ] 首批接入哪些真实数据源？谁负责适配与口径确认？
