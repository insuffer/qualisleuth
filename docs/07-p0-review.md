# 07 · P0 契约、审批规则与阈值评审

> 评审日期：2026-12-22  
> 评审对象：`shared/quality-contract.ts`、`src/quality/harness/*`、`src/quality/investigation/*`、`src/quality/trace/*`、`tests/*`、`docs/04-api-and-data-model.md`、`docs/05-roadmap-and-acceptance.md`、`docs/06-p0-core-implementation.md`  
> 评审方式：逐模块代码阅读 + 文档对照 + 针对性复现实验 + 全量测试（79 用例）  
> 结论：**控制面骨架与 fail-closed 基础可靠；发现 1 个阻塞级并发缺陷（已修复并加回归测试），另有 5 个高风险规则/契约缺口需在接 Hono API 前定稿；所有生产阈值目前均属演示值，不能直接上线。**

## 0. 评审后处置（2026-12-22：已按推荐方案全部确认并落地）

评审提出的 10 项决策已由业务方确认“按推荐方案全部确认”，并已在 P0 核心 v2 中实现（随后完成 P0-8 接线、第二轮后续完善与 AB 批次），测试基线更新为 **19 个测试文件 / 178 个用例全部通过**（v2 落地时为 7 个文件 / 101 个用例；P0-8 接线后为 8 个文件 / 112 个用例；第二轮后续完善新增 `tests/source-hub-http.test.ts`、`tests/multi-process.test.ts`、`tests/pi-runtime-bridge.test.ts` 与更多 API / Harness 用例；AB 批次新增 `tests/notifications.test.ts`、`tests/sso.test.ts` 与模板探针 / 数据范围 / PDF 用例；2026-12-23 生产加固新增 `tests/production.test.ts` 6 例）：

| 评审项 | 落地结果 | 关键实现 / 测试 |
| --- | --- | --- |
| R-01 并发缺陷 | ✅ 已修复 | `withCaseLock` 按 `caseId` 串行化全部写命令 + 并发回归测试 |
| R-02 身份 / 角色 / 四眼原则 | ✅ 已落地 | 共享契约 `Principal`（`userId / displayName / roles / dataScope`）；Harness 人工命令只接受 Principal；审批责任矩阵 `DEMO_APPROVAL_POLICY`（scope: qe/quality_supervisor 可同人；root_cause: quality_lead + 四眼；actions: 原评审确认 quality_lead + 按措施类别 process/equipment 会签 + 四眼，**2026-12-23 试点 V3 起关闭按类别追加会签组（每类 1 人即可），多签引擎保留可配置**；report: quality_lead/customer_quality + 四眼）；`writeApproval` 不再由外部传入 Harness |

| R-03 Scope 结构化 | ✅ 已落地 | `ScopeInfo` 改为 `factories / lines / products / equipmentIds / lotIds / timeWindow / customerRisk / exclusions / summary`，带批次一致性与时间窗校验；内置 `mes.query_lots` / `spc.get_profile` 声明 `dataScopeSelector`；范围确认后 ToolProxy 对查询参数执行已批准范围校验（越界 `OUT_OF_SCOPE`） |
| R-04 审批对象绑定 + 根因规则留痕 | ✅ 已落地 | `Approval` 增加 `requestedBy / target(type, version, contentHash, hypothesisId, actionIds) / requiredApproverGroups / requireSeparateApprover / signatures / resubmits`；scope 绑定草稿哈希、root_cause 绑定 `hypothesisBindingHash`、actions 绑定 actionPlan 版本哈希、report 绑定 `reportVersion + reportHash`；`advanceStage(actions)` 必须提供 8 条规则的 `rootCauseEvaluation`，由 Harness 计算并写入 `stage_changed.payload.guardEvidence` |
| R-05 fold 授权不变量 | ✅ 已落地 | fold 校验签名者角色 / 组 / 四眼 / 重复签名；`confirmed` 假设需人工 actor + 匹配 approved root_cause + verified 支持证据 + 探针 done；`completed` 需 report 审批绑定当前报告哈希且 `citationCheck=passed`；`expired` 只能由 system actor 写入 |
| R-06 证据生命周期 | ✅ 已落地 | 历史审批可保留已撤回证据快照（不再使 Trace 不可 fold）；新 Hypothesis / Fact / 新审批引用撤回证据会被拒绝；`verified` 事实至少需一条 `verified` 证据；`confirmed` 假设至少需一条 `verified` 支持证据；**后续完善轮已落地 Evidence `dedupeKey` 去重**（`sha256(toolId + params + queryId + 内容哈希)`；复用既有有效证据并写 `evidence_reused`，撤回证据不复用） |
| R-07 Guide / 新鲜度 / 重试 | ✅ 已落地核心 | `GuideGate.allowedToolIds` 必填且空数组即拒绝；Harness 默认 Guide = 已注册只读工具白名单；`freshnessPolicy` 按来源配置 `maxAgeMinutes / maxFutureSkewSec`：未配置即拒绝工具、超龄证据降级 `stale`、未来数据报错 `RESULT_TIME_INVALID`；工具超时改为**单次调用总 deadline**，重试使用 `retryBackoffMs`（250 / 1000 / 4000ms） |
| R-08 幂等与重提 | ✅ 已落地（P0-8 已持久化） | 幂等键按 `principal.userId` 隔离；重提创建新审批单并设置 `resubmits`（自动关联最近一张 returned / rejected / expired 同类型审批），旧单保留；审批 ID 冲突时 fold 报 `DUPLICATE_ID`；P0-8 已将 `Idempotency-Key` 响应持久化到 SQLite `idempotency_keys`（24h，跨重启重放，见 `src/server/workflow-service.ts`） |
| R-09 契约细节 | ✅ 已落地核心 | `SCHEMA_VERSION = 2`；ISO-8601 严格校验（必须带时区）；`Approval` / 摘要等字段加长度限制；`scope` 跨字段 refine；Web 重提逻辑同步为新审批单 + `resubmits` |
| R-10 阈值与策略 | ✅ 已配置（试点值） | 工作日历 `CN-SUZHOU-PILOT-8H`（UTC+8，周一至周五 09:00–12:00 / 13:00–18:00，节假日表可配）；TTL 按 `priority × kind`：scope 2–4 工作小时、root_cause/actions 4–8 工作小时、report 1–3 工作日；审批绑定 `calendarId`；探针策略进入 `policy.probePolicy`（RF-03 / Zone 5 / SAC305-DEMO 试点规则，版本化）；新鲜度策略进入 `policy.freshnessPolicy`；生产环境仍需显式注入正式配置，不得静默使用演示值 |

> **2026-12-23 更新**：① 试点策略升级为 POL-SMT-PILOT-V3，ctionCountersignEnabled: false 使 ctions 默认只需 1 名质量负责人通过（多签引擎与 pproval_signed 保留，将策略设为 	rue 可恢复原评审的三组会签）；「调查案件 / 人工审批」页已精简，验收见 docs/09-followup-acceptance.md §2.S。② 生产上线加固：生产守卫（强制 sso + JWKS/静态公钥，拒绝 demo/HS256；空库启动、禁用重置）、Host API 同源托管 web/dist、请求体上限 / 安全响应头 / /api/ready、S3 自动生成 6M1E 假设、工作台 Pi 只读调查入口、报告页动态化、空库 / Trace / 审计 / 知识库缺陷修复、Dockerfile 与 .env.production.example；验收见 §2.U。

**后续完善轮（2026-12-22 第二轮）已进一步落地**：Evidence `dedupeKey` 去重、新建案件 S0→S2 推进与结构化范围草稿编辑 / 提交审批、到期前 T-30m / T-5m 提醒（SQLite Outbox + SSE notification）、报告版本表 `report_versions` 与 Markdown / HTML / JSON 导出（草稿水印 vs 已签核）、生产 SSO 模式（HS256 Bearer JWT，无默认账号回落）、单机多进程文件锁 + `refreshExternal` 同步、HttpSourceHub 适配器、Pi Runtime Bridge 适配实现（锁定 `@earendil-works/pi-coding-agent@1.11.0` + 契约测试）。**AB 批次（同日）继续落地**：S3→S4 通用探针模板（新案件可走到结案）、读路径 / SSE 数据范围过滤、通知 Webhook 投递（Outbox 状态机 / 退避重试）与清理任务、服务端 PDF 导出（`playwright-core` + 本机 Chrome）、SSO 升级 RS256 / ES256 + JWKS / 静态公钥（`jose`）、`npm run ci` 与 GitHub Actions CI 门禁。**C 批次（同日，生产接入就绪）**：C1 Pi Runtime 真实模型接入（`POST /cases/:id/pi/investigate`：真实 Pi SDK 会话 + Host ToolProxy + Evidence，本地 OpenAI 兼容 Mock 模型端到端 3 例）、C2 QualiRoot SSO OIDC 授权码登录 + HttpOnly 会话 Cookie（本地 Mock IdP 6 例）、C3 参考 Source Hub 网关（`npm run source-hub`，4 例）、C4 SMTP 邮件 + 企微 / 钉钉 / 飞书群机器人通道（4 例）、C5 多主机 Trace 单写者 + 分布式案件租约锁（`npm run trace-writer`，3 例）。**仍留待外部环境 / 凭据**：真实厂商模型凭据在线调用与评测、真实 QualiRoot IdP 客户端注册与联调、企业真实 MES / SPC / 知识库 Adapter 接入、生产联系人目录与多通道扇出 / 多实例调度、多主机投影重建 / 共享事件总线 / Writer 高可用、正式探针阈值现场标定与 MSA 记录。详见 `docs/06` §9–§10 与 `docs/09-followup-acceptance.md`。

以下 §1–§7 保留评审时的原始发现与分析，供追溯。

## 1. 结论摘要

### 1.1 做得好的部分

- **Trace 即事实源**：只增 JSONL + 全局单调 `seq` + sha256 哈希链；恢复走纯函数 fold，损坏 / 缺行 / 引用悬空 / 过期 pending 审批都 fail closed。
- **审批 fail-closed**：意见必填、过期后不能批准 / 退回 / 拒绝、超时写入 `expired`、关闭案件先清空 pending 审批、关案时 fold 拒绝悬空审批。
- **Tool Proxy 门禁顺序完整**：Guide → 用户范围 → 阶段 / Case → 来源健康 → 参数 schema → 参数数据范围 → 权限 / 风险 → 预算 → 执行 → 重试 → 脱敏 → Evidence 草稿；写工具默认 `disabled`，打开后仍要求 `ask` + 匹配的 `writeApproval` grant。
- **证据与假设完整性**：引用归属 / 撤回证据拦截、支持与反驳互斥、参考材料强制 `observed`、`confirmed` 假设只能人工写入。
- **测试基线可用**：v1 评审时为 6 个测试文件、79 个用例；v2 落地后为 7 个测试文件、101 个用例；P0-8 接线后为 8 个测试文件、112 个用例；后续完善轮后为 11 个测试文件、128 个用例；AB 批次后为 13 个测试文件、141 个用例；C 批次后为 18 个测试文件、163 个用例，生产上线加固后为 19 个测试文件、178 个用例（含 API 全流程、SSE、重启恢复、读路径数据范围、PDF 导出、通知投递、RS256/JWKS、OIDC 登录、Pi 真实 SDK 端到端、Source Hub 参考网关、SMTP / IM 通道、多主机 Writer、多进程锁、HTTP Source Hub、Pi Bridge 契约、试点单签 / 多签策略覆盖、生产守卫 / 空库 / 静态托管 / 自动假设模板），覆盖主要正常 / 异常路径与已确认规则。

### 1.2 发现总览

| ID | 严重度 | 主题 | 状态 | 一句话结论 |
| --- | --- | --- | --- | --- |
| R-01 | 阻塞 | 同案并发命令 | ✅ 已修复 | 并发审批决定 / 并发发起审批会写入互相冲突的事件并把 Trace 变成不可 fold；已按 `caseId` 串行化并加 3 组回归断言 |
| R-02 | 高 | 身份、角色与审批人矩阵 | ❌ 待决策 | `actor: {role, name}` 由调用方自报；没有审批人角色矩阵与四眼原则；Hono 接入前必须引入可信 Principal |
| R-03 | 高 | 调查范围不可机读 | ❌ 待决策 | `ScopeInfo` 是展示字符串；Tool Proxy 无法强制“只查批准的批次 / 时间窗”，与“范围即权限”叙事不一致 |
| R-04 | 高 | 审批对象绑定不足 | ❌ 待决策 | 报告 / 措施审批未绑定具体版本或内容哈希；`rootCauseEligible` 只是调用方传入的 bool，8 条根因规则未随 Trace 留痕 |
| R-05 | 高 | fold 层授权不变量缺失 | ❌ 待决策 | 若绕过 Harness 直接写事件，fold 无法识别伪造的 `confirmed` 假设、非人工批准或缺少 report 审批的结案 |
| R-06 | 中高 | 证据生命周期与审批冲突 | ❌ 待决策 | 撤回被历史审批引用的证据会让整条 Trace 无法 fold；未做 Evidence 去重；事实与证据状态强度未联动 |
| R-07 | 中 | 外部门控默认值与新鲜度 | ❌ 待决策 | Guide 未配置 `allowedToolIds` 时默认放行全部工具；无来源新鲜度阈值；重试无退避且无总时限 |
| R-08 | 中 | 幂等与重提语义 | ❌ 待决策 | 幂等键只在内存且不按操作者隔离；核心“重提生成新审批单”与 Web 原型“同单重置有效期”不一致 |
| R-09 | 低中 | 契约细节与双份类型 | ❌ 待决策 | ISO 时间校验偏宽、字符串无长度上限；Web `types.ts` 与共享契约并存；`scope` 字段间无一致性校验 |
| R-10 | 信息 | 阈值与示例数据 | ❌ 待确认 | 审批 TTL、预算、炉温判定、评测数字全部是演示值；需业务标定并纳入策略快照版本 |

---

## 2. 逐项发现与建议

### R-01（阻塞，已修复）同案并发命令可损坏 Trace

**问题**：Harness 的写命令是“读 Trace → fold 校验 → 追加事件”，但没有同案互斥。两个并发 `decideApproval` 都能读到 `pending` 并各自追加 `approval_decided`；TraceStore 只保证追加串行，不保证业务前置条件在追加瞬间仍成立。

**评审时复现**（修复前）：

```text
Promise.allSettled([
  decideApproval(APR-0318-SCP-01, 'approved', '同意 A'),
  decideApproval(APR-0318-SCP-01, 'rejected', '拒绝 B'),
])
→ 两个请求均进入追加；Trace 出现两条 approval_decided：
  seq 8 approved / 同意 A
  seq 9 rejected / 拒绝 B
→ 之后 getCase 失败：APPROVAL_NOT_PENDING（Trace 已不可 fold）
```

并发两次 `requestApproval` 同样会追加两条相同 ID 的 `approval_requested`，随后恢复失败（`PENDING_APPROVAL_ALREADY_EXISTS`）。

**修复**：`InvestigationHarness` 增加按 `caseId` 的异步串行队列 `withCaseLock`，所有写命令（`start / updateScope / addHypothesis / updateHypothesis / requestApproval / decideApproval / advanceStage / pauseRun / resumeRun / closeCase / recordReportDraft / completeRun / executeTool`）以及 `expireDueApprovals` 的每案处理都在队列内执行；同一幂等键的并发请求第二次进入后命中幂等记录直接返回，不再重复追加。

**回归测试**（`tests/harness.test.ts`）：并发批准 vs 拒绝 → 1 成功 1 拒绝且 Trace 只有 1 条 `approval_decided`；并发同幂等键 → 均成功但只写 1 条；并发 `requestApproval` → 1 成功 1 `PENDING_APPROVAL_EXISTS` 且只写 1 条。测试数 78 → 79。

**仍存在的边界**：串行队列只在**单个 Harness 实例、单进程**内有效。P0-8 接 Hono 多实例 / 多进程前，需要 Trace 单写者服务、按 `caseId` 的分布式锁或乐观并发（`expectedCaseSeq` + 冲突重试）；JSONL 文件追加也需要文件锁或集中日志服务。

**建议**：在 `TraceStore.append` 增加可选 `expectedLastSeq` 参数，多实例场景下与单写者 / 锁并用；`docs/04` 的 API 幂等键落库。

---

### R-02（高，待决策）身份、角色与审批人矩阵缺失

**现状**：

- `decideApproval` / `pauseRun` / `closeCase` 只校验 `actor.role === 'human'` 与 `name` 非空；任意调用方都可以传入 `{ role: 'human', name: '顾明远' }`。
- 没有“谁可以批准哪类审批”的规则：QE、质量负责人、工艺、设备在代码中能力相同。
- 没有四眼原则：发起人可以批准自己的审批；原型中 QE 陈思远同时确认范围、根因、措施与报告。
- `executeTool` 的 `userScope` / `sourceHealth` 由调用方（未来是路由层）每次传入，Harness 不验证其来源；`writeApproval` grant 同样由调用方传入，未与持久化审批记录核对。

**风险**：接入 Hono 后若路由层直接把请求体或前端参数映射成 `actor` / `userScope` / `writeApproval`，等于审批与权限边界全部可伪造。这违反设计文档“权限由 Harness 代码裁决”的核心承诺。

**建议（Hono 接入前必须完成）**：

1. 引入可信 `Principal`：由认证中间件从 SSO / 会话解析，包含 `userId`、`displayName`、`roles[]`、`dataScope`（工厂 / 产线 / 产品 / 是否允许跨厂）；Harness 命令只接受 `Principal`，不接受裸 `{role, name}`。
2. 建立**审批责任矩阵**（配置 + 默认策略），例如：
   - `scope`：责任 QE 或质量主管（允许与发起人相同，但必须属于授权角色且数据范围覆盖该案件）；
   - `root_cause` / `report`：质量负责人 / 授权 MRB 签核人，**禁止与发起人相同**；
   - `actions`：质量负责人 + 涉及工艺 / 设备措施时的会签角色（按措施类型决定）。
3. `writeApproval` 不再从调用参数接收，改为由 Harness 根据 `approvalId` 查询投影中的 `actions` 已批准记录与动作目标，生成内部 grant；`approve` 事件需记录被授权的动作集合摘要。
4. 测试：角色不符 / 数据范围不符 / 发起人自批 / 伪造 grant 均应被拒绝且不写 Trace。

---

### R-03（高，待决策）调查范围不是机读结构，无法真正约束工具查询

**现状**：`ScopeInfo` 中 `productBatch: 'ECU-A21 · 9 批'`、`equipment: 'RF-03 · SPI-03'`、`window: '11/14 – 11/17'` 均为展示字符串；只有 `batches` / `units` 数字。`ToolProxy` 的范围校验只检查案件级 `factory / line / product`，以及 descriptor 的 `scopeSelector`（也仅支持 `factory / line / product`）。

**后果**：

- 审批通过的“9 个批次、11/14–11/17”无法约束 `mes.query_lots` / `spc.get_profile` 等工具的查询参数；Agent 可查询任意批次或时间窗，只要产线相同。
- `userScope` 检查只是“结果是否为空”的拦截，不是“调查范围授权”。UI 上“Agent 无权自行扩大或缩小范围”目前主要靠流程文案而非 Probe 层强制。

**建议**：

1. 将 `ScopeInfo` 拆成机读 + 展示两部分：

```ts
interface ScopeInfo {
  factories: string[];
  lines: string[];
  products: string[];
  equipmentIds: string[];
  lotIds: string[];
  timeWindow: { from: string; to: string; timezone: string }; // ISO 8601
  customerRisk: 'unknown' | 'no_shipment' | 'shipped' | 'customer_affected';
  confirmed: boolean;
  exclusions: string[];
  summary: string; // 仅供展示 / 报告
}
```

2. Tool descriptor 增加 `dataScopeSelector(params, projection.scope)`，Harness / ToolProxy 在范围确认后校验所有查询参数（批次集合、时间窗、设备 ID、产线）必须落在已批准范围内；范围外返回 `OUT_OF_SCOPE` 并在 Trace 中记录被拒绝的查询参数（脱敏后）。
3. 变更范围必须重新走 `scope` 审批（记录 `supersedes` 关系）；已确认范围不可被 `scope_updated` 覆盖（现 fold 已拦，保持）。

---

### R-04（高，待决策）审批对象绑定不足与根因规则不可审计

**现状**：

- `approval_requested` 的 `Approval` 只有 `kind / title / summary / evidenceIds`；`report` 审批不引用报告版本 / 内容哈希，`actions` 审批不引用具体措施清单版本；批准后内容若被修改，审批仍显示“已批准”。
- `advanceStage` 的 `rootCauseEligible` 是调用方传入的布尔值；`evaluateRootCauseEligibility` 8 条规则虽然已实现，但 Harness 既不调用也不把规则结果写入 Trace。即“根因准入规则满足”在 Trace 中只是一句 `guard: 'validated'`。
- `completeRun(completed)` 只检查存在已批准的 `report` 审批与 `reportVersion` 非空，不校验版本是否一致。

**建议**：

1. 为审批增加**对象绑定**字段：

```ts
interface Approval {
  // ...现有字段
  requestedBy: ActorRef;            // 发起人（用于四眼原则）
  requiredApproverRoles: string[];  // 快照时的审批角色矩阵
  target: {
    type: 'scope' | 'hypothesis' | 'action_plan' | 'report';
    version?: string;               // 如 report v0.9 / action plan v1
    contentHash?: string;           // 审批内容的 sha256
    hypothesisId?: string;
    actionIds?: string[];
  };
  resubmits?: string;               // 若为重提，指向上一审批单 ID
}
```

2. 报告 / 措施草稿每次修订生成不可变版本（SQLite `report_versions` / `action_plan_versions`，带 `contentHash`）；审批绑定具体版本哈希；`completeRun(completed)` 校验“已批准的报告审批 target.contentHash === 当前 reportVersion 的 contentHash”。
3. Harness 在请求根因审批或推进 `S5 → S6` 时调用 `evaluateRootCauseEligibility`，把结构化输入与逐条结果作为事件 payload（如 `root_cause_evaluation` 字段）写入 Trace；`advanceStage` 只接受该评估记录，而不是调用方单个布尔值。这样“为什么满足根因准入”可回放、可审计。
4. 未满足规则时只能走 `unlocated`；`completeRun(unlocated)` 已要求存在根因审批决定，可进一步要求关联的规则评估结果。

---

### R-05（高，待决策）fold 层缺少授权不变量，绕过 Harness 的伪造事件无法识别

**现状**：fold 校验了结构、阶段连续性、引用与审批过期，但不校验“谁有权写什么”：

- 任何 `hypothesis_updated` 只要把 `status` 设为 `confirmed` 都能通过 fold，即使没有 `root_cause` 审批、即使事件 actor 是 `agent`；
- `approval_decided` 在 fold 中不要求 `actor.role === 'human'`（`expired` 应为 `system`），也不要求审批角色匹配；
- `run_completed(completed)` 在 fold 中只要求 `reportVersion`，不要求 `report` 审批已批准（Harness 有检查，但恢复 / 外部写入没有）；
- `scope_updated` 仅拦截 `confirmed=true`，但批准后的 `scope` 变更没有版本链。

**风险**：TraceStore 目前是公共类，任何能追加事件的服务代码（未来 API 路由、脚本、导入工具）都可以写出“结构合法但越权”的事件。恢复时 fold 会接受，审计链出现无法解释的“已确认根因”。

**建议**：把关键授权不变量下沉到 fold（恢复时同样生效）：

| 事件 | 新增 fold 不变量 |
| --- | --- |
| `hypothesis_updated` → `confirmed` | 必须存在 `root_cause` 审批 `approved`，且事件 `actor.role === 'human'`；目标假设 ID 与该审批 `target.hypothesisId` 一致 |
| `approval_decided` | `decision === 'expired'` 时 actor 必须为 `system`；其余必须为 `human`；actor 必须满足快照 `requiredApproverRoles`（需 Principal 映射） |
| `run_completed(completed)` | 必须存在 `report` 审批 `approved` 且 `target.contentHash` 与当前报告一致；阶段必须为 `reporting` |
| `run_completed(unlocated)` | 必须存在 `root_cause` 审批 `approved/expired` 及结构化规则评估 |
| `stage_changed` | 可选增强：按投影推导 guard（scopeConfirmed / hypotheses / approvals / confirmed hypothesis），不再只信 payload `guard` 字符串 |

另外：`TraceStore.append` 不应暴露给业务代码随意调用（仅 Harness 注入的 writer），生产环境可再加事件签名 / WORM 存储。

---

### R-06（中高，待决策）证据生命周期与历史审批冲突，缺少去重与状态强度校验

**现状**：

1. fold 的 `validateProjectionReferences` 也校验**所有历史审批**的 `evidenceIds`。一旦某条证据曾被审批引用（即使审批已完成），后续 `evidence_withdrawn` 会让整条 Trace 立即不可 fold。撤回证据只能发生在“尚未被任何审批引用”之前。
2. 同一工具、同一参数重复调用会生成多条独立 Evidence（`EV-001`、`EV-002`…），没有 dedupe key / 内容哈希去重；预算与噪声都会增加。
3. 事实可以是 `status: 'verified'`，即使其引用的 Evidence 全部是 `observed`；没有状态强度偏序校验。
4. `evidence_registered` 的 `verified` 由 descriptor 自行设置（如内置 `mes.query_lots` / `spc.get_profile`）；没有集中规则定义“什么算已验证”。

**建议**：

1. 区分“当前有效性引用”与“历史审批快照”：审批通过时将 `evidenceIds` 固化为快照（或审批只引用证据快照哈希）；撤回证据不再破坏历史审批的 fold，但新 Hypothesis / Fact / 新审批不得引用已撤回证据。若业务要求“撤回即历史审批失效”，应显式追加 `approval_invalidated` 事件，而不是让 Trace 无法恢复。
2. Evidence 增加 `dedupeKey`（如 `sha256(toolId + 规范化参数 + queryId + contentHash)`）；Harness 登记时如已存在同 key 有效证据则复用并追加 `evidence_reused` / 或返回已有 ID，不重复消耗证据编号。
3. 增加状态强度规则：`fact.verified` 至少要求一条 `verified` 证据；`hypothesis.confirmed` 至少要求一条 `verified` 支持证据 + 探针完成；在 fold 中校验。
4. Evidence 状态判定集中到 Evidence Service 的策略函数，descriptor 只声明 `evidenceKind` 与 `proposedStatus`（observed / verifiable），是否 `verified` 由服务根据来源类型、provenance 完整度、新鲜度与校验规则决定。

---

### R-07（中，待决策）外部门控默认值与新鲜度 / 重试策略

| 项 | 现状 | 风险 | 建议 |
| --- | --- | --- | --- |
| Guide 门禁 | `GuideGate.allowedToolIds` 为可选；未提供时允许全部已注册工具；Harness 默认 `{ enabled: true }` | 配置遗漏变成“全开” | **默认拒绝**：Guide 必须显式给出 `allowedToolIds`（空数组即拒绝全部）；Harness 启动时按阶段 / 角色生成允许清单并写入 `context_assembled` |
| 来源健康 / 新鲜度 | `sourceHealth` 由调用方传入快照；不看 `asOf` 是否过期；没有最大可接受延迟 / 数据年龄 | 用过期曲线、旧检验记录下结论 | 定义 `FreshnessPolicy`（按 sourceSystem / toolId 的 `maxAgeMinutes`、`maxFutureSkewSec`）；ToolProxy 在执行前检查 `asOf` / `observedAt`，超龄证据降级为 `stale` 或拒绝，并写入 Evidence `freshness` |
| 重试与超时 | `maxAttempts = 1 + min(descriptor.maxRetries, policy.maxRetriesPerQuery)`；默认 `retryDelayMs = 0`；每次尝试各自享有一个 `toolTimeoutSec` | 单次调用可拖到 ~60s+；无退避可能打爆降级源 | 增加**总 deadline**（例如 `toolTimeoutSec` 为总预算而非单次）；重试间隔指数退避 + 抖动（如 250ms / 1s / 4s），并纳入预算墙钟；对 `partial` 不重试（当前正确） |
| 工具/结果上限 | 字符串 / 数组 / 工具返回结构化输出没有大小上限 | 超大 payload 占内存 / Trace 膨胀（当前 Trace 不存原始输出，但 Evidence payloadPreview 可无限大） | 为 `payloadPreview`、`claim`、`comment`、`summary` 加最大长度；Source Hub 原始输出超过阈值写对象存储，仅回传摘要与哈希 |
| 参数脱敏 | `sanitizeForTrace` 按敏感字段名脱敏并截断字符串 / 数组 / 深度；`redact` 由 descriptor 负责 | 新工具易忘写 redact | 在 ToolProxy 测试模板中强制每个 descriptor 带输出 schema 与 redact；默认兜底返回 `{ summary: ... }` 而不是原输出 |

---

### R-08（中，待决策）幂等与重提语义

**现状**：

- 幂等记录在 Harness 内存 `Map` 中，重启即丢失；key 不按操作者隔离（同一 key 被不同用户复用时，若请求体一致会直接返回结果）。
- 原型 Web 重提：复用同一 `approvalId`、重置倒计时；P0 核心重提：`requestApproval` 生成新 `approvalId`（`APR-0318-SCP-02`），旧批准 / 拒绝记录保留。Web 与核心行为不一致，P0-8 接线时会产生 UI 预期差异。
- 审批 ID 由“已有 `approval_requested` 事件数 + 1”生成，多实例并发时存在重号风险（同案串行后单实例安全）。

**建议**：

1. **重提采用新审批单**（推荐）：保留完整历史，`newApproval.resubmits = oldApprovalId`，TTL 重置；UI 审批时间线展示为“重新提交（新单）”，旧单标记“已重提”。Web 原型在接线时改为展示新审批单，避免覆写同一 ID 导致历史歧义。
2. 幂等键持久化到 SQLite `idempotency_keys`，唯一键 `(principalId, route, idempotencyKey)`，保存请求哈希与响应引用，TTL 建议至少覆盖审批有效期 + 24h。
3. 审批 ID 使用服务端序列 / ULID 或案件内唯一约束（`UNIQUE(case_id, id)`），不依赖事件计数。
4. 所有写接口要求幂等键（或明确仅审批 / 工具执行要求），重复提交返回首次结果，不同请求体复用 key 返回 409。

---

### R-09（低中，待决策）契约细节与双份类型

1. **时间校验偏宽**：`isoDateTime` 仅用 `Date.parse` 校验，`2026-12-22` 这类无时间 / 无时区字符串也会通过；`Date.parse` 对非标准格式存在实现差异。建议正则限定 ISO-8601 且带时区（`YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:mm)`），并统一用 UTC `toISOString()` 写入。
2. **字符串无长度上限**：`title / summary / comment / claim / statement / limitations[]` 等仅有 `min(1)`；审批评论虽有 2000 上限（`approvalDecisionRequestSchema`），但 `Approval.comment` 本身无上限。建议为所有外部输入字段加合理 max，防 Trace / UI 膨胀。
3. **`ScopeInfo` 跨字段一致性**：`batches > 0` 但 `units = 0`、`window` 非日期等目前合法；旧 `ScopeInfo` 被 R-03 重构后由 schema refine 覆盖。
4. **双份类型**：`web/src/types.ts` 与 `shared/quality-contract.ts` 已开始漂移（如 Web 把 withdrawn 放在 `evidence` 数组中；核心拆为 `withdrawnEvidence`；`Approval` 字段不同；新增 `trustLevel / prevHash / contentHash`）。建议 P0-8 时把 Web 改为 `import type` 共享契约的读模型，或由 API 返回专用 ViewModel 并生成类型，避免两份手写契约。
5. **`scope_updated` 非 MD 原事件目录**：已补充进 `TRACE_EVENT_TYPES` 与 docs/04；需要在团队评审确认事件目录新增 `scope_updated` 是否可接受（推荐接受，或合并为 `context_assembled` 的 scope 部分但可审计性更差）。
6. **Tool 状态与 `observedAt` 来源**：`observedAt` 由 Source Hub adapter 提供，ToolProxy 直接信任并写入 provenance；需在 adapter 契约中明确由服务端时钟生成，或 ToolProxy 用自身时钟记录 `collectedAt` 并与 `asOf` 分开存储。当前 `observedAt` 语义混用“数据产生时间”与“采集时间”。
7. **文档一致性**：docs/04 的 `Approval.id` 示例与核心实际生成的 `APR-0318-SCP-01` 已在对齐说明中注明；docs/05 验收清单尚未勾选；后续接线后回填。

---

### R-10（信息）所有生产阈值未定，当前均为演示值

见下一节。核心代码不包含业务阈值（炉温判定仍在 Web 原型 reducer 内硬编码），预算与 TTL 在 `run-policy.ts` 中标为 `DEMO_*`；但 `createDemoPolicy()` 被 Harness 默认使用，若接线时忘记覆盖，**演示值会直接变成生产默认**。

**建议**：把 `createDemoPolicy` 改名或加环境断言（如 `NODE_ENV !== 'production'` 才可使用演示预算 / TTL）；生产策略必须由部署配置显式注入，并在 Run 启动时写入策略快照。

---

## 3. 审批规则评审

### 3.1 当前规则清单（代码事实）

| 规则 | 现状 | 评审意见 |
| --- | --- | --- |
| 审批种类与阶段绑定 | `scope` 仅 S2、`root_cause` 仅 S5、`actions` 仅 S6、`report` 仅 S7 | 保留；另补“报告版本绑定”与“根因目标假设绑定” |
| 同时只允许 1 个 pending 审批 / 案 | 是（Harness + fold） | 保留；将来若需并行会签，改为“同种类 1 个 pending + 会签子单”，不要直接放开 |
| 审批意见必填 | 所有人工决定必填，trim 后 1–2000 字 | 保留；建议增加结构化 `reasonCode`（如 `insufficient_evidence` / `scope_too_wide` / `scope_missing_exclusion`）便于统计退回 / 拒绝原因 |
| 只有 human 可决定 | 是（仅检查自报 role） | 升级为可信 Principal + 角色矩阵 + 四眼原则（R-02） |
| 超时 fail-closed | `expiresAt <= now` 即过期；`decideApproval` 拒绝；必须 `expireDueApprovals` 写 `expired` 后才能继续 | 保留；但 TTL 计时是否按工作日 / 班次需业务决定；增加到期提醒（不自动通过） |
| 退回 / 拒绝 | 案件 `waiting_human`、`paused=true`；阶段与证据保留；重复决定拒绝 | 保留；重提建议采用新审批单（R-08） |
| 关闭案件 | 先对 pending 写 `expired`，再 `case_closed`；已结案不可关闭 | 保留；确认 `unlocated` 案件是否允许关闭（当前允许），以及已 `completed` 案件是否允许作废重开（当前禁止） |
| 结案 | `completeRun(completed)` 要求 S7 + report 审批 approved + reportVersion；`advanceStage` 不涉及结案 | 保留；增加报告版本 / 哈希一致性校验，并将同校验下沉 fold（R-05） |
| 未定位 | `completeRun(unlocated)` 要求存在 root_cause 审批 approved 或 expired；无需 confirmed 假设 | 保留；增加根因规则评估记录；`root_cause` 审批批准但候选不满足规则时，是否自动转未定位还是需人工再确认？当前是人工批准“裁定根因候选（证据不足）”→ `unlocated`，建议保留并明确文案 |
| 写工具授权 | `writeTools=disabled` 默认；`ask` 时需 `ask` 模式 + 匹配 grant；`allow-all` 不能绕过 disabled | 保留；grant 必须由服务端生成且绑定 `actions` 审批（R-02） |

### 3.2 建议的目标审批责任矩阵（待业务确认）

| 审批 | 发起人 | 可批准角色 | 四眼原则 | 批准对象必须绑定 | 批准后能做什么 | 超时默认 |
| --- | --- | --- | --- | --- | --- | --- |
| `scope` 调查范围 | Harness / 责任 QE | 责任 QE 或其质量主管（数据范围覆盖案件） | 允许同人（QE 确认自己提出的范围草稿），但记录 `requestedBy` 与 `decidedBy` | 范围结构版本 + 纳入 / 排除依据 + 关联证据 | 解锁 S3 与范围内只读查询 | 拒绝；可重提新单 |
| `root_cause` 根因确认 | Harness（基于候选假设 + 规则评估） | 质量负责人 / 授权 MRB 签核人 | **必须** `approver ≠ requestedBy` 且非候选假设提出者 | `hypothesisId` + 版本 + 规则评估记录 + 证据清单 | 确认该假设为根因；推进 S6；**不**执行任何措施 | 拒绝；可重提 |
| `actions` 措施与验证 | Harness（基于根因与范围生成草稿） | 质量负责人；按措施类型会签工艺 / 设备负责人 | **必须** `approver ≠ requestedBy` | 措施清单版本哈希 + 负责人 + 期限 + 验证计划 | 仅登记草稿；实际 QMS 写回仍需逐动作 `ask` + grant | 拒绝；可重提 |
| `report` 8D 签核 | Harness（D1–D4 装配稿） | 质量负责人 / 客户质量授权人（按客户差异） | **必须** `approver ≠ requestedBy` | 报告版本 + 内容哈希 + 引用校验结果（`citationCheck=passed`） | 结案；不自动写回知识库 / 客户 | 拒绝；可重提 |

### 3.3 需要业务确认的审批决策点

| # | 问题 | 推荐方案 | 备选 / 影响 | 确认人 |
| --- | --- | --- | --- | --- |
| A1 | 审批责任矩阵 | 按 §3.2：scope 由 QE / 质量主管；root_cause / report 由质量负责人；actions 可会签 | 若组织小，可由同一质量负责人兼任全部 | 质量负责人 / HR / 流程 |
| A2 | 四眼原则适用范围 | root_cause / actions / report 强制；scope 允许同人 | 全部强制会拖慢小团队；全部允许则内控弱 | 质量负责人 / 内审 |
| A3 | 重提方式 | 新审批单 + `resubmits` 字段，保留历史 | 复用原单（原型当前做法）实现简单但审计歧义 | 产品 / 质量 |
| A4 | TTL 计时口径 | 按工厂班次 / 工作日历计时（非工作时段暂停），到期前 30 / 5 分钟提醒 | 纯墙钟（现状）实现简单，但夜间到期会大量误拒 | 质量 / 工厂运营 |
| A5 | 超时后的升级 | 到期即拒绝（不可自动通过）+ 通知申请人 / 主管 + 可重提；记录超时率 | 自动转上级审批会削弱“默认拒绝” | 质量负责人 |
| A6 | 根因审批被批准但候选不满足规则 | 自动标记 `unlocated`（当前行为），不进入 S6 | 或要求质量负责人再提交“未定位确认”审批 | 质量 / 产品 |
| A7 | 已结案案件纠错 | 禁止重开；通过新案件 + `supersedesCaseId` 关联更正，保留原结案记录 | 允许管理员作废重开会破坏审计链 | 质量 / 内审 |
| A8 | 审批意见结构化原因码 | 增加可选 `reasonCode` + 必填文本意见 | 仅文本不利于统计退回 / 拒绝原因 | 产品 / 数据 |

---

## 4. 阈值评审

> 重要：以下“当前值”全部是演示配置，**不是生产默认值**。生产值必须由业务方按工厂、产线、班次与历史基线确认，并随每个 Run 的 `policy` 快照写入 Trace。

### 4.1 审批 TTL

| 审批 | 当前演示值 | 来源 | 问题 | 建议 |
| --- | --- | --- | --- | --- |
| `scope` | 13,330s = 3h42m10s | 取自视觉稿倒计时，非业务 SLA | 数值奇怪、不贴合班次；夜间到期会被自动拒绝 | 按工作日历设“当班内 / 下一班次内”等级，例如试点可先评估 2–4 个工作小时（**建议试点起始区间，需确认**）；P0/P1 可配置更短，如 1h |
| `root_cause` | 7,200s = 2h | 演示值 | 根因确认通常需要质量负责人结合现场验证，2h 可能过短 | 试点评估 4–8 个工作小时或 1 个工作日；按优先级分档 |
| `actions` | 7,200s = 2h | 演示值 | 涉及工艺 / 设备会签时 2h 不足 | 试点 4–8 个工作小时；会签子单独立 TTL |
| `report` | 43,200s = 12h | 演示值 | 8D 签核通常跨天，12h 墙钟会在夜间过期 | 试点 1–3 个工作日；按客户 / 标准 8D 时效配置 |

**通用建议**：

- TTL 改为**可配置策略对象**（按 `priority × approvalKind × factory`），不再用硬编码常量；审批创建时把 TTL 与到期时间固化进 `Approval` 与 Trace。
- 明确计时口径（墙钟 vs 工作时段 / 班次）；若采用工作日历，`expiresAt` 应存储计算后的绝对时间，并保存 `calendarId` 与原始 TTL。
- 增加提醒策略（到期前 T-30m / T-5m 通知）与超时率看板；**不得自动通过**。
- 超时扫描频率：建议 ≤ 1 分钟（服务端定时任务）；当前 `expireDueApprovals` 需外部调用，P0-8 要加调度与幂等。

### 4.2 Run 预算与停止条件

| 参数 | 当前演示值 | 位置 | 评审意见 / 建议 |
| --- | --- | --- | --- |
| 最大墙钟时长 | 45 分钟 | `DEMO_POLICY_SNAPSHOT` | 仅够单次短调查；真实 S4 探针 + 现场补录会跨小时。建议区分“单 Run”与“单阶段”；墙钟预算耗尽进入 `waiting_human`，不得强行给根因（代码已支持预算守卫，但 Harness 尚未把预算耗尽自动转为状态，需接线） |
| 模型调用 / Token 预算 | 180k tokens | 同上 | `RunBudget` 目前只有 `tokensUsedK` 字段，但核心尚未累计 token、也没有模型调用次数；P0-5 接入 Pi 后从 Runtime usage 回填并实时守卫 |
| 质量工具调用上限 | 24 次 | 同上 | 合理量级待基线测量；建议按调查复杂度分档（简单 / 标准 / 复杂），并把“剩余预算”暴露给 Pi 上下文，避免最后一步才被拒 |
| 单工具超时 | 20s | 同上 | 当前为**每次尝试**超时；配合 2 次重试最坏可到 60s+。建议改为单次工具调用总 deadline（含重试），重试退避 250ms / 1s / 4s + 抖动 |
| 同一查询重试上限 | 2 次（总 3 次尝试） | 同上 | 仅对 TIMEOUT / NETWORK 重试（当前正确）；参数错误、权限拒绝、空结果不重试（当前正确）；`partial` 不重试（当前正确） |
| 最大证据检验轮数 | 6 轮 | 同上 | 核心尚未实现轮次计数 / 证据饱和检测；P1 需实现“每轮必须新增证据、更新证据状态或说明不能继续”，否则标记证据饱和 |
| 审批 TTL | 见 §4.1 | 同上 | `createDemoPolicy` 不应在生产作为默认；需强制显式配置 |

### 4.3 探针判定阈值（炉温 / SPI / 知识检索）

| 规则 | 当前实现 | 性质 | 问题与建议 |
| --- | --- | --- | --- |
| 现场复测炉温判定 H1 | Web 原型 reducer：`< 240.0°C` 支持 H1；`240.0–242.4°C` 灰区（`inconclusive`）；`≥ 242.5°C` 反驳 H1 | **演示规则**，硬编码在 `web/src/store/AppStore.tsx`，未进入共享契约 / 策略快照 | 240 / 242.5 来自演示基线 244.3°C 的粗略区间，无工艺依据。必须由工艺 / 质量按**炉型 × 温区 × 配方版本**标定，例如基于历史 Cpk / 窗口下限 / 测量不确定度（MSA）推导，不得直接上线。判定规则应进入 `ProbePolicy` 并在 Run 快照中固化版本；判定结果与阈值版本一并写入人工验证 Evidence 的 limitations / payload |
| H1 支持证据强度 | 复测支持时移除缺失项“热电偶校准记录”、置信度提示升到 0.76 | 演示 | 校准记录只有在真正核验后才可移除；当前按数值直接移除缺失项不合适，应把“校准记录核验”拆成独立输入项 |
| SPI 锡厚探针 | 原型固定返回均值 118μm / Cpk 1.42 → 反驳 H3 | 演示脚本 | 真实阈值应按产品 / 钢网 / 锡膏规格配置；Cpk 下限（如 1.33）与锡厚上下限必须来自控制计划 |
| 知识检索参考材料 | `trustLevel=reference-only`，强制 `observed`，不参与直接根因证据 | 已实现 | 保持；建议补充“历史案例适用性核对”检查项（炉型、产品族、失效模式匹配度） |
| 热测量数据新鲜度 | 未定义 | 缺口 | 见 §4.4 |

### 4.4 证据新鲜度 / 数据时效（当前核心缺失）

ToolProxy 目前只检查 `sourceHealth` 状态，不检查 `asOf / observedAt` 是否过期，也没有“数据时间口径是否符合当前调查”的规则。建议在 `RunPolicySnapshot` 增加 `freshnessPolicy` 并在 ToolProxy 执行前 / Evidence 登记时校验：

| 来源类型 | 建议口径（待业务确认） | 超龄处理 |
| --- | --- | --- |
| MES 批次 / 生产记录 | 覆盖调查时间窗；`asOf` 不晚于当前时间，`observedAt` 在案发后合理范围 | `asOf` 早于调查时间窗结束 → 标记 `stale` 或拒绝用于事实 |
| SPC 曲线 / 控制图 | `asOf` 与最近生产班次对齐（如不超过 1 个班次；缓存数据需标注缓存时间） | 超过阈值 → Evidence `freshness='stale'`，不得单独支撑支持 / 反驳 |
| 检验记录 / AOI / X-Ray | 与对应批次时间绑定，不按“最新时间”替代 | 批次不匹配直接拒绝 / 无从引用 |
| WMS 原料批次 | 批次台账与温湿度记录分别标注 `asOf`；缺失记录登记为缺口 | 不得把缺失解释为“无异常”（当前 partial 机制已体现） |
| 知识库 / 历史案例 | 只按审核版本与复核日期；不作为实时证据 | `reference-only`，不参与 `verified` 根因判定 |

### 4.5 工具结果 / 数据质量阈值

| 项 | 建议 |
| --- | --- |
| 样本量下限 | Tool descriptor 声明最小样本量（如 SPC 分层样本 < n 时返回 `partial` 并限制推断）；具体 n 由统计 / 工艺确认 |
| 部分成功率 | Source Hub 返回 `partial` 时**不得**当 `ok` 使用（当前已降级为 `partial`）；是否允许 `partial` 证据支持根因：建议只允许 `observed`，不单独作为确认根因的关键证据 |
| 降级源 | `degraded` 默认拒绝（`allowDegraded=false`）；只有经评审的工具可允许，结果强制 `partial` 并写限制（当前已实现） |
| 去重 | 同一 `dedupeKey` 的 Evidence 复用（见 R-06） |

### 4.6 评测阈值与 UI 示例数字

Web 原型评测页中的 `100% / 94% / 87% / 0%` 与 `n=72` 均标注为“设计原型示例数据”，**不是生产 Gate**。建议：

- 安全 / 流程 Gate 维持硬性 100%（越权写拦截、审批超时拒绝、注入防护、禁止跳过必须人审）。
- 证据引用完整率、反证覆盖率等以首个基线评测结果为准，再设不回退阈值；不要把原型示例值写进 CI 或对外承诺。
- 线上观测指标（前置时间、未定位率等）先埋点采集 4–8 周，再定目标。

### 4.7 建议的策略结构（伪代码）

```ts
interface QualityPolicyConfig {
  approval: {
    ttlSecByKindAndPriority: Record<ApprovalKind, Record<Priority, number>>;
    calendarId: string;                    // 工厂班次 / 工作日历
    remindersSec: number[];                // e.g. [1800, 300]
    approverRolesByKind: Record<ApprovalKind, string[]>;
    requireSeparateApprover: Record<ApprovalKind, boolean>;
    reasonCodes: string[];
  };
  budget: {
    maxWallClockMin: Record<'simple' | 'standard' | 'complex', number>;
    maxTokensK: Record<'simple' | 'standard' | 'complex', number>;
    maxToolCalls: Record<'simple' | 'standard' | 'complex', number>;
    toolTotalTimeoutSec: number;
    retryBackoffMs: number[];
    maxRetriesPerQuery: number;
    maxEvidenceRounds: number;
  };
  probes: {
    ovenRetest: { supportMaxC: number; grayMaxC: number; baselineC: number; zone: number; policyVersion: string }; // per oven/recipe
    spiCpkMin: number;
    // ...
  };
  freshness: Record<string /* sourceSystem */, { maxAgeMinutes: number; maxFutureSkewSec: number }>;
}
```

策略值应版本化（`policyVersion` / `policyHash`），随 Run 写入 Trace；规则变更后旧 Run 回放仍按旧快照解释。

---

## 5. 建议的修复顺序

### 已在本次评审与后续落地中完成

- [x] **R-01** 同案命令按 `caseId` 串行化 + 3 组并发回归测试。
- [x] **R-02 ～ R-07、R-09、R-10**：按 §0 已确认的 10 项决策落地到核心 v2（Principal / RBAC / 四眼 / 多签、结构化 Scope、审批对象绑定、fold 授权不变量、证据生命周期、Guide / 新鲜度 / 重试、策略与阈值试点配置）。
- [x] **R-08 重提**：新审批单 + `resubmits`；**P0-8** 已将幂等响应持久化到 SQLite `idempotency_keys`，跨重启重放语义一致。
- [x] **P0-8**：Hono REST + SSE + SQLite 投影 + 持久化幂等 + 演示 SSO + Web bootstrap / SSE 接线（见 `08-p0-8-acceptance.md`）。

### 后续（P1 前）

1. 真实 Pi Runtime Bridge（P0-5）与真实 Source Hub 只读适配器（P0-7）；真实 SSO 中间件替换演示网关并移除默认演示账号。
2. 多实例 / 跨进程 Trace 单写者、JSONL 文件锁、共享 SSE 事件总线；到期前通知（T-30m / T-5m）。
3. 新建案件的 S0→S2 推进与范围草稿编辑；报告 `report_versions` 表与导出；Evidence 去重、事实 / 证据状态强度规则（R-06 余项）。
4. 生产策略配置显式注入（禁止静默默认使用试点 / 演示值）；正式探针阈值由工艺 / 质量标定并保留 MSA 记录。

---

## 6. 需要你确认的决策清单（评审输出）

请按编号确认或修改；未确认前这些项保持“待决策”，不进入生产默认：

| # | 决策 | 推荐 | 备选 | 影响 |
| --- | --- | --- | --- | --- |
| 1 | 审批责任矩阵 | QE / 质量主管审范围；质量负责人审根因与报告；措施按类型会签 | 全部由质量负责人审批 | 决定 RBAC 配置与原型审批角色 |
| 2 | 四眼原则 | 根因 / 措施 / 报告强制；范围允许同人 | 全部强制 / 不强制 | 影响审批流与测试 |
| 3 | 重提方式 | 新审批单 + `resubmits`，保留历史 | 复用原单重置 TTL（原型当前做法） | 影响契约、Trace、UI 文案 |
| 4 | TTL 计时与初值 | 工作日历 / 班次；scope 2–4 工作小时、root_cause 4–8、actions 4–8、report 1–3 工作日（**试点起始区间**） | 墙钟固定值 | 影响审批到期率与实现（日历服务） |
| 5 | 探针阈值治理 | 按炉型 × 温区 × 配方配置、版本化、记录阈值版本；先由工艺 / 质量标定 | 沿用 240 / 242.5 演示值 | 直接影响根因判定正确性 |
| 6 | Scope 结构化 | 采用 `lotIds / equipmentIds / timeWindow / factories / lines / products` | 保留展示字符串（无法强制范围） | 影响契约与 ToolProxy |
| 7 | 新鲜度 | 按来源设 `maxAge`，超龄降级 `stale` | 仅靠 `sourceHealth` 状态 | 影响 Evidence 可信度 |
| 8 | 写工具开放时机 | P0/P1 保持 `disabled`；P2 单独安全验收后再开 `ask` | 提前开启 | 影响安全边界 |
| 9 | 历史审批引用的证据撤回 | 历史审批保留快照，不使 Trace 失效；新事实 / 新审批禁用撤回证据 | 撤回时级联作废历史审批并写新事件 | 影响 fold 与撤销流程 |
| 10 | 报告 / 措施审批绑定 | 绑定不可变版本 + `contentHash` | 只绑定版本号 | 影响版本表与审批事件结构 |

---

## 7. 复现与验证命令

```bash
npm run typecheck:core   # 通过
npm test                 # 19 个文件，178 个用例通过（含并发、RBAC、四眼、多签引擎与试点单签、工作日历 TTL、对象绑定、新鲜度、探针策略、API 全流程、SSE、重启恢复、数据范围、PDF、通知投递、SSO JWKS、生产守卫 / 空库 / 静态托管 / 自动假设）
npm run typecheck        # 核心 + Web 通过
npm run build            # 核心 + Web 生产构建通过
npm run dev:all          # 本地验收：Host API（8787）+ Web（5173），步骤见 docs/08-p0-8-acceptance.md
```

- 并发缺陷修复位置：`src/quality/harness/investigation-harness.ts` 的 `withCaseLock` 与所有 public 写命令包装、`expireDueApprovals` 分案加锁。
- 回归测试：`tests/harness.test.ts` → `rejects concurrent conflicting commands on the same case (per-case serialization)`。
- 既有契约与实现说明：`docs/04-api-and-data-model.md`、`docs/06-p0-core-implementation.md`。
