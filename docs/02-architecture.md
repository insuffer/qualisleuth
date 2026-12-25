# 02 · 架构设计：从原型到 Harness 控制面

> 版本：0.1 · 2026-12-22  
> 上游：[质量异常调查Agent-Harness整合设计.md](质量异常调查Agent-Harness整合设计.md)  
> 原型实现：`web/src/store/AppStore.tsx`、`web/src/types.ts`、`web/src/data/seed.ts`

## 1. 架构立场：保留 Pi，外挂 Harness

```text
质量异常调查产品
= Pi Agent Runtime（推理、规划、工具意图、语言交互）
+ Quality Investigation Harness（状态、材料、权限、预算、证据、恢复、评测、人审）
+ QualiRoot 产品平台（Source Hub、API、Web/Electron、SQLite/JSONL、权限与审计）
```

Harness **不是另一个 Agent**，也不替代 Pi Agent Loop；它是围绕 Agent Loop 的确定性控制层。原型里所有“智能行为”都是演示脚本（固定数据与规则），刻意把重点放在 **控制面是否清晰、门禁是否一致、状态是否可重建**。

### 1.1 生产目标架构

```mermaid
flowchart TB
  UI["React Web / Electron UI<br/>调查工作台 · 审批 · 报告 · Trace"]
  API["Hono API / Quality routes"]
  APP["Investigation Application Service"]
  H["Quality Investigation Harness"]
  SM["Investigation State Machine"]
  CTX["Context & Evidence Assembler"]
  POL["Policy / Budget / Stop Gates"]
  BR["Pi Runtime Bridge"]
  PI["Pi Agent Runtime"]
  TOOLS["Typed Quality Tools"]
  AUTH["PreToolUse Permission Pipeline"]
  HUB["Source Hub / Adapters / Transport"]
  SYS[("MES / QMS / SPC / Inspection / Material / Docs")]
  STORE[("SQLite 投影 + JSONL Trace + Evidence Store")]
  EVAL["Evaluation Harness"]
  HUMAN["QE / 质量负责人审批"]

  UI --> API --> APP --> H
  H --> SM
  H --> CTX --> BR --> PI
  PI --> TOOLS --> AUTH --> HUB --> SYS
  HUB --> STORE
  H --> STORE
  H --> POL
  POL -->|暂停 / 审批| HUMAN
  HUMAN --> API
  STORE --> EVAL
  EVAL --> H
```

### 1.2 组件职责边界（与设计文档一致）

| 组件 | 负责 | 不负责 |
| --- | --- | --- |
| Pi Agent Runtime | 推理、规划、工具意图、摘要与草稿生成 | 最终权限裁决、事实真伪裁定、业务状态持久化 |
| Harness | Run 生命周期、阶段/预算/停止门禁、工具代理、结果校验、恢复、审计、评测接入 | 替代 LLM 推理或质量工程师判断 |
| State Machine | 校验阶段迁移的进入/退出条件与合法终态 | 推理根因或执行生产措施 |
| Evidence Service | 证据规范化、去重、来源标记、时间口径、访问审计 | 用摘要掩盖原始数据缺失 |
| Permission Pipeline | 每次工具调用的授权、模式、参数与阶段校验；写操作进入 ask | 让 Prompt 自行决定是否越权 |
| Source Hub | Adapter、传输、凭据、字段映射、重试与健康检查 | 直接给出“根因结论” |
| Evaluation Harness | 离线 Trace / 报告质量评估与回归 Gate | 仅靠 LLM 评审决定根因正确性 |
| UI | 把事件流投影为工作台状态 | 成为第二事实源或绕过后端门禁 |

## 2. 原型与生产模块映射

生产仓库按设计文档 §12 扩展现有 TypeScript 质量模块，不另起第二套基础设施。原型代码与生产落点对应如下：

| 原型位置 | 生产落点 | 迁移说明 |
| --- | --- | --- |
| `web/src/types.ts` | `shared/quality-contract.ts` + `src/quality/investigation/*` | 领域契约跨 Host / Runner 共用；变更同步副本并做 schemaVersion 管理 |
| `web/src/data/seed.ts` | SQLite 种子 / Source Hub fixtures / 评测样本 | 生产数据必须带真实来源与口径；演示文案不得进入报告模板 |
| `web/src/store/AppStore.tsx` 的 reducer 规则 | `src/quality/harness/investigation-harness.ts`、`run-policy.ts`、`tool-proxy.ts` | Host 侧执行；浏览器不再承载权威规则 |
| `runSpiThicknessStep` / `runOvenRetestStep` / `runSimilarCasesStep` | Pi 工具代理 + `EvidenceService` + 人工验证入口 | 用真实 Typed Tools 替换脚本；阈值与判定规则改为可配置策略并纳入评测 |
| `decideApproval` / `EXPIRE_APPROVAL` / `RESUBMIT_APPROVAL` | Approval Service + Run Policy + PreToolUse ask | 幂等键、审计、超时定时器、恢复校验在服务端完成 |
| `appendTrace` + 同 reducer 更新投影 | `src/quality/trace/`（JSONL 只增）+ SQLite 投影 | **生产必须先追加事件，再异步/同步更新投影；恢复时投影只读 fold** |
| 汇总动作 `CONTINUE_INVESTIGATION`（UI 层拆分） | Harness 领域命令 + Pi 调用 | 由 Harness 决定是否启动/恢复 Pi Run；UI 只提交意图 |
| `pages/workbench/*` | `web/src/` 调查工作台组件 + API client + SSE 订阅 | 只消费 view model；不直接拼接业务规则 |
| `components/Stepper` 等展示 | `web/src/components/quality/*` | 可复用于 Web 与 Electron |
| 本地 `localStorage` | SQLite + JSONL / 对象存储 | 演示持久化只是方便评审；生产需要恢复校验与多端一致性 |

**结论**：原型不是把规则“写死在前端”，而是以可评审的方式表达目标交互；P0 第一件事就是把 reducer 中的领域规则原样迁到 Host 并加契约测试。

> **P0 进展（2026-12-22，v2 + P0-8 接线 + 后续完善第二轮 + AB 批次）**：Host 侧核心骨架与 Host API 服务已落地，并通过 **19 个测试文件、178 个 Vitest 用例**——`shared/quality-contract.ts`（`SCHEMA_VERSION=2`）、`src/quality/investigation/{state-machine,evidence-service,hypothesis-ledger,probe-policy}.ts`、`src/quality/trace/{trace-store,fold,recovery}.ts`、`src/quality/canonical.ts`、`src/quality/concurrency.ts`、`src/quality/harness/{run-policy,tool-proxy,read-only-tools,investigation-harness}.ts`、`container/agent-runner/src/quality/{runtime-bridge,pi-runtime-bridge}.ts`、`src/server/{index,app,auth,db,errors,seed,workflow-service,view-mappers,workflow-meta,demo-tools,notifications,report-pdf,source-hub-http}.ts`。评审确认的 10 项决策（Principal/RBAC/四眼/多签、结构化 Scope + 已确认范围校验、审批对象版本哈希绑定、工作时段 TTL、探针策略版本化、新鲜度策略、Guide 白名单 fail-closed、重提新单语义、fold 授权不变量）均已实现。**Web 已切换为服务端投影**（`web/src/api.ts` + bootstrap hydrate + SSE `/api/quality/stream`；浏览器内 reducer 已移除，仅保留 `qualisleuth.lastCase`），写命令全部经 Hono API → `QualityWorkflowService` → `InvestigationHarness`，SQLite 投影 + 持久化 `Idempotency-Key` + JSONL 哈希链 Trace 已接线。Web 工作台顶部「案件要点」条（调查原因 / 根因、Agent 处置办法、当前由谁审批 + 审批身份路径）、人工审批上下文（`ApprovalContext`）与案件列表每行「原因 / 处置 / 审批」要点均由 `web/src/lib/case-insight.ts` 从服务端投影（含 `InvestigationCase.actionPlan`、`policy.approvalPolicy`）计算，Agent 不代批、不执行。**后续完善（第二轮）**：新建案件 S0→S2 推进 + 结构化范围草稿编辑 / 提交审批、Evidence `dedupeKey`（`evidence_reused`）、到期前 T-30m / T-5m SLA 提醒（Outbox + SSE）、`report_versions` 与导出、单机多进程文件锁 + `refreshExternal()` 同步、`HttpSourceHub`、锁定 `@earendil-works/pi-coding-agent@1.11.0` 的 `pi-runtime-bridge.ts`。**AB 批次**：**A1** S3→S4 通用模板探针（`probeContext` + 策略规则，3 条探针，新案件可结案）；**A2** 读路径与 SSE / 重放按 `Principal.dataScope` 过滤（含 `approvals?mine=1` 与全部 `/api/quality/*` 认证）；**A3/A4** 通知 Outbox 状态机 + Webhook 投递（HMAC / Bearer、退避重试）+ 过期幂等键 / 旧通知清理；**B5** 服务端 PDF 导出（`playwright-core` + 本机 Chrome，草稿水印 / 已签核无水印）；**B6** SSO 升级 RS256 / ES256 + JWKS / 静态公钥（`jose`，算法白名单、iss / aud、kid 轮换，HS256 兼容）；**B7** `npm run ci` 与 `.github/workflows/ci.yml`（typecheck + test + build + audit）。**演示探针仍是服务端工作流确定性参数调用 `Harness.executeTool`，尚未切换到真实模型驱动的 Pi 自主调查**；真实模型 / 真实 SSO 网关签发 / Source Hub 网关部署联调与多主机 Trace 单写者仍待后续。**C 批次（生产接入就绪）**：C1 Pi Runtime 真实模型接入（`POST /cases/:id/pi/investigate`，真实 Pi SDK 会话 → 模型工具调用 → Host ToolProxy → Evidence / Trace，本地 OpenAI 兼容 Mock 模型端到端验证）；C2 SSO OIDC 授权码登录 + HttpOnly 会话 Cookie（`/api/auth/sso/login|callback`，`SsoSessionStore`，本地 Mock IdP 验证）；C3 独立 Source Hub 参考网关（`npm run source-hub`）；C4 SMTP 邮件（nodemailer）+ 企微 / 钉钉 / 飞书群机器人通知通道（加签、错误分类）；C5 多主机 Trace 单写者 + 分布式案件租约锁（`npm run trace-writer`、`RemoteTraceStorage`、`RemoteLeaseLocker`）。详见 `06-p0-core-implementation.md` §8–§10、`07-p0-review.md`、`08-p0-8-acceptance.md` 与 `09-followup-acceptance.md`。

## 3. 核心运行模型

### 3.1 一次 Run 的生命周期

```text
创建 / 恢复 Case
  → 校验用户与数据范围
  → 创建 Run（预算、模型、策略快照）
  → 装配带 provenance 的上下文
  → 调用 Pi Runtime
  → 捕获工具意图
  → PreToolUse 过闸（Guide → 用户/租户 → 阶段 → 来源健康 → 参数 → 权限 → 预算）
  → Source Hub 执行
  → 结果 schema / 脱敏 / Evidence 登记
  → 追加 Trace + 更新案件投影与假设账本
  → 继续推理或暂停等待人审 / 现场补录
  → 验证阶段出口条件
  → 交付草稿、未决项与下一步建议
```

关键不变量：

1. 不存在绕过 Tool Proxy / PreToolUse 的直连工具路径；Pi 发起的每个工具调用都走代理。
2. Runtime 流式文本可展示，但未经校验的陈述**永不**写入事实清单或 confirmed 根因。
3. “没有新增信息”时结束循环并标记证据饱和，不无限调用工具。
4. 预算耗尽时保留证据与假设，进入待人工 / 未定位，不强行给根因排名。

### 3.2 工具调用时序（生产）

```mermaid
sequenceDiagram
  autonumber
  participant PI as Pi Runtime (Runner)
  participant BR as Runtime Bridge
  participant TP as Tool Proxy
  participant PP as PreToolUse Pipeline
  participant SH as Source Hub
  participant ES as Evidence Service
  participant TR as Trace Store
  participant PJ as Case Projection

  PI->>BR: tool_call(name, args)
  BR->>TP: typed request (unknown → revalidate)
  TP->>PP: evaluate(context, tool, args)
  PP-->>TP: allow / ask / deny + reason
  alt deny or pending approval
    TP->>TR: tool_decision(deny / wait_human)
    TP-->>BR: structured denial / paused
  else allow
    TP->>SH: execute(read-only adapter)
    SH-->>TP: result + provenance + limitations
    TP->>TP: schema + 脱敏 + 单位/时区校验
    TP->>ES: register evidence
    ES-->>TP: Evidence ID
    TP->>TR: tool_result + evidence_registered
    TR->>PJ: append → project
    TP-->>BR: standard result + evidence refs
    BR-->>PI: tool result
  end
```

### 3.3 审批与 Run 暂停时序（生产）

```mermaid
sequenceDiagram
  autonumber
  participant H as Harness
  participant SM as State Machine
  participant TR as Trace Store
  participant API as Hono API
  participant UI as 工作台 UI
  participant QE as QE / 质量负责人

  H->>SM: validate exit guard (e.g. scope draft ready)
  H->>TR: approval_requested + run_paused
  TR-->>UI: SSE 事件投影
  UI-->>QE: 待审批卡 + 倒计时（服务端 expiresAt）
  QE->>API: POST /approvals/:id/decision + Idempotency-Key
  API->>H: approve(request)
  H->>H: 校验身份/范围、待审批仍有效、非重放
  alt approved
    H->>TR: approval_decided(approved)
    H->>SM: transition guard validated
    H->>TR: stage_changed
    H-->>API: new case view
    API-->>UI: 状态更新 + 可继续
  else returned / rejected / expired
    H->>TR: approval_decided(returned/rejected/expired)
    H->>SM: case → waiting_human（阶段不变）
  end
```

### 3.4 超时策略

- 审批创建时固化业务时段 `initialDurationSec`、`calendarId`（默认 `CN-SUZHOU-PILOT-8H`：周一至周五 09:00–12:00 / 13:00–18:00，节假日可配）、按 `priority × kind` 计算后的绝对 `expiresAt` 以及审批对象绑定（target version + contentHash）；超时默认拒绝（fail-closed），任何情况下不“默认通过”。
- 超时可由服务端定时任务或读时惰性判定触发；决定必须写 Trace 且幂等。过期未处理的 pending 审批会让恢复校验 fail closed，必须先执行超时策略写 `approval_decided(expired)`（仅 `system` actor 可写）。
- **审批责任矩阵 + 四眼 + 多签引擎（评审确认；试点 V3 默认单签）**：scope = `qe / quality_supervisor`（同人允许）；root_cause = `quality_lead`（申请人 ≠ 审批人）；actions = `quality_lead`（申请人 ≠ 审批人；`actionCountersignEnabled = false` 时单签，显式开启后按 actionPlan 类别追加 `process_engineer` / `equipment_engineer` 会签组）；report = `quality_lead / customer_quality`（申请人 ≠ 审批人）。多签时未满足全部角色组写 `approval_signed`（保持 pending / paused），全部满足后写 `approval_decided(approved)`；单签时第一人签名即写 `approval_decided(approved)`；每个用户对同一审批单仅能签名一次。
- 重新提交创建**新审批单**并设置 `resubmits` 指向旧单；旧单状态、意见与签名保留；新单重新计算 TTL。旧批准不可复用于不同对象或动作。
- 原型把 `expiresAt` 存在 localStorage 并恢复，由 `useCountdown` 在客户端触发 `EXPIRE_APPROVAL`；生产必须由服务端时钟裁决，客户端倒计时只作展示。

## 4. 调查状态机

### 4.1 阶段与守卫

| 当前阶段 | 可迁移到 | 进入下一阶段的最低条件（Guard） | 不满足时 |
| --- | --- | --- | --- |
| S0 受理 intake | S1 事实取证 | 核心识别字段可用，或明确列出缺失项 | 请求用户补充，不臆造批次 / 时间 |
| S1 事实取证 fact_finding | S2 范围界定 | 关键事实有来源、查询时间、记录 ID，缺口已登记 | 标记来源不可用 / 无权限 / 无数据 |
| S2 范围界定 scope | S3 假设生成 | 范围草稿含纳入 / 排除依据 + **人工批准** `APR-*-01` | 保持 provisional；探针不可执行 |
| S3 假设生成 hypothesis_generation | S4 假设检验 | 假设可被支持 / 反驳 / 验证；范围已确认 | 要求补材料或列为未知 |
| S4 假设检验 hypothesis_testing | S5 根因确认 | 全部探针完成并新增证据，或证据饱和 / 预算受限 | 停止循环，进入待人工 / 未定位 |
| S5 根因确认 root_cause_review | S6 措施与验证 | 候选满足证据规则 + **人工批准** `APR-*-02` | 保持候选；批准但证据不足 → unlocated |
| S6 措施与验证 actions | S7 报告沉淀 | **人工批准**措施草稿 `APR-*-03` | 保持草稿；不调用写工具 |
| S7 报告沉淀 reporting | completed | **人工签核** 8D D1–D4 `APR-*-04` | 保持草稿；不可对外发布 |
| 任意非终态 | cancelled | 人工关闭案件（保留记录，pending 审批失效） | — |

### 4.2 根因准入规则（生产必须可配置且可测）

Agent 只能提交候选根因。升级为 confirmed 需同时满足：

1. 机制 / 因果链解释与观测一致，而非仅相关性；
2. 关键支持证据来自可核查来源，且反证已记录；
3. 至少一个关键验证探针有结果，或明确注明无法执行及原因；
4. 批次、时间窗、产品 / 设备范围明确，证据新鲜度与口径可接受；
5. 报告中每条事实性断言能映射到 Evidence ID，未知项显式保留。

原型中的对应实现：

- **探针门槛**：3 个探针完成 → 自动进入 S5 并创建根因审批；
- **反证显式保留**：H1 的 `refutingEvidenceIds` 包含 `EV-021`，拒绝以“只有支持证据”方式确认；
- **灰区 / 反驳处理**：现场复测 240.0–242.4°C → H1 `inconclusive`；≥242.5°C → 增加反驳证据；两种情况根因审批标题变为「裁定根因候选（证据不足）」，批准也无法确认根因，案件 `unlocated`；
- 置信度仅作排序提示，不自动转成 confirmed 或放行。

## 5. 数据模型与证据服务

### 5.1 对象分层

| 对象 | 生命周期 | 原型字段 | 说明 |
| --- | --- | --- | --- |
| Case | 跨多个 Run / 重试 / 人工动作持续存在 | `InvestigationCase`：阶段、状态、结论、范围、假设、事实、证据、下一步、预算 | 业务事实聚合，不等同聊天记录 |
| Run | 单次受控执行 | `runId`、`paused`、`budget`；Trace 中 `runId` | 生产需要独立 Run 表、取消令牌与心跳 |
| Pi Session | Runtime 上下文 | 原型无（未接 Pi） | 可恢复运行上下文，但不能覆盖案件账本 / Trace |
| Evidence | 源查询 / 人工验证形成的可引用材料 | `id / kind / claim / payloadPreview / provenance / status / limitations` | 旧证据不覆盖，通过状态变化与后续事件表达 |
| Hypothesis | 可反驳、可验证的候选解释 | `category / statement / supporting / refuting / missing / probe / status / supersedes` | 修订使用新版本 + `supersedes` |
| Approval | 单次人工决策请求 | `kind / title / summary / impact / risk / evidenceIds / expiresAt / status / comment` | 只增 Trace，保持幂等 |
| TraceEvent | 不可变审计事件 | `id / seq / type / occurredAt / actor / stage / payload` | 案件状态唯一事实源 |

### 5.2 证据规范

每条 Evidence 必须尽可能携带：`sourceSystem`、`queryId`、`recordIds`、`observedAt`、`asOf`、单位 / 时区、样本量、限制、明确错误分类。字段缺失须报告缺口，不能由模型补齐。原型中 `EV-018` 演示了“来源口径冲突 → 撤回证据并保留审计记录”：

- 不删除，移入 `withdrawnEvidence`，状态 `withdrawn`；
- 证据 tab 下方以虚线分隔展示；
- 证据抽屉明确“不参与推断”。

## 6. 原型状态管理：Event-sourced 风格的简化实现

原型使用单个 `AppData`：

```ts
interface AppData {
  version: number;
  cases: Record<string, InvestigationCase>;
  caseOrder: string[];
  approvals: Approval[];
  trace: TraceEvent[];
  knowledge: KnowledgeEntry[];
  currentCaseId: string;
}
```

所有变更通过 `appReducer(state, action)` 完成（`web/src/store/AppStore.tsx`）：

- **关键约定**：每次领域动作都在同一 reducer 内调用 `appendTrace(...)`，并生成单调递增 `seq`；
- 领域动作：`DECIDE_APPROVAL`、`EXPIRE_APPROVAL`、`RESUBMIT_APPROVAL`、`RUN_AUTO_STEP`、`SUBMIT_MEASUREMENT`、`START_TESTING`、`REQUEST_ACTIONS_APPROVAL`、`ADD_HYPOTHESIS`、`SEND_NOTE`、`TOGGLE_PAUSE`、`CANCEL_CASE`、`CREATE_CASE`、`RESET_DEMO`；
- **纯函数化**：reducer 内使用 `structuredClone(state)` 后修改并返回新对象；不执行 I/O、不生成随机结果（仅 ID 生成使用 `Date.now`/随机）；
- **持久化**：`useEffect` 将 `AppData` 写入 `localStorage[qualisleuth.demo.v4]`；版本不匹配时回退到种子。

**原型与生产的关键差异（需要在 P0 解决）**：

| 方面 | 原型 | 生产要求 |
| --- | --- | --- |
| 写入顺序 | reducer 中同时追加 Trace 与更新状态 | 先持久化事件成功，再更新投影；失败则拒绝状态变更 |
| 事实源 | 直接读取 `AppData` 投影 | 从 Trace fold 重建投影；恢复期间只读 fold 不写事件 |
| 并发 / 幂等 | 单浏览器、单用户 | 幂等键、乐观锁（expectedSeq）、单案件单活跃 Run |
| 超时 | 客户端定时器 | 服务端时钟 + 定时任务 / 惰性判定 |
| 时间 | 种子时间为演示相对时间 | 服务端统一时钟与 `asOf` 口径 |
| 持久化 | localStorage | SQLite 投影 + JSONL 追加日志 + 对象存储引用 |
| 权限 | 单机演示无鉴权 | SSO / 角色 / 数据范围 / PreToolUse 策略 |

这些差异在 UI 与交互上尽量保持同构，使前端可以在不改信息架构的前提下切到真实 API。

## 7. 恢复与一致性

### 7.1 事件模型

至少覆盖：`case_created`、`run_started`、`stage_changed`、`context_assembled`、`agent_message`、`tool_requested`、`tool_decision`、`tool_result`、`evidence_registered`、`evidence_withdrawn`、`fact_updated`、`hypothesis_created`、`hypothesis_updated`、`approval_requested`、`approval_decided`、`report_drafted`、`run_paused`、`run_resumed`、`run_completed`、`run_failed`、`human_note_added`、`case_closed`（原型已覆盖除 `agent_message`、`run_failed` 外的主要事件）。

事件字段：`eventId`、`caseId`、`runId`、单调 `seq`、`occurredAt`、`actor`、`schemaVersion`、脱敏 `payload` 与关联 ID。大体积原始响应放对象存储 / 文件引用，Trace 存内容哈希与访问控制引用。

### 7.2 恢复步骤（生产）

1. 读取 Case 元数据与最新投影 seq；
2. 按序读取 JSONL Trace 并校验 `seq` 连续、`schemaVersion` 可迁移、`evidenceIds` / `hypothesisIds` 均存在于当前 Case；
3. 校验待审批动作：是否过期、是否仍对应当前动作与目标对象、策略版本是否一致；
4. 若不一致 → **fail closed**，冻结自动推进并提示人工；
5. Pi Session 仅作为运行上下文材料恢复；如果与案件账本 / Trace 冲突，以 Trace 为准；
6. 恢复后重新检查数据时效、凭据 / 权限策略版本；旧批准不得复用到不同动作或目标对象。

## 8. 安全与信任边界

| 威胁 | 控制 |
| --- | --- |
| 外部数据 Prompt Injection | 工单 / 文档 / 数据库字段一律视为不可信数据；作为带来源材料传入 Pi，不作为系统指令或权限依据；上线注入评测集 |
| 越权写操作 | 写工具默认关闭；开启后必须进入 `ask` 并经人工批准；原型中“关闭调查”与所有审批都声明无外部副作用 |
| 审批重放 / 重复执行 | 幂等键 + 单次状态迁移；原型前端通过“非 pending 直接拒绝”实现最小幂等 |
| 审批超时悬置 | 默认拒绝（fail-closed），超时写入 Trace |
| 凭据泄露 | Runner 不持有 Source Hub 凭据明文；工具请求经既有 IPC / 权限管线回 Host |
| 跨进程输入篡改 | 所有跨进程输入按 `unknown` 处理，在 Host / Bridge 边界重新校验 schema |
| 模型误述证据 | Evidence ID 保留、裁剪声明、断言引用校验；事实清单只能绑定 Evidence 写入 |
| 数据源失败被误读 | 保留错误分类与缺口；无数据 / 超时不得解释为“无异常” |

## 9. 评测与观测

### 9.1 离线评测

- 按时间切分案例，历史案例不得同时作为检索材料与测试答案；
- 样本类别：Gold、Bad、Ambiguous、Tool failure、Injection；
- Gate：安全样本全通过、流程门禁满足率、核心金标不回退；根因正确性以专家标注与真实结果为准，LLM 仅辅助结构与文风；
- Trace 级回归：Prompt / 模型 / Runtime 版本变更时回放固定 Trace，对比工具轨迹、证据闭环、成本与恢复一致性。

### 9.2 线上指标

调查前置时间、阶段停留时长、首次可验证假设时间、缺失数据频率、源失败率、证据可追溯率、人工推翻 / 修改率、未定位率、预算消耗、措施验证情况。原型「评测报告」页把这些指标标为“事件可推导 / 待补埋点”，不展示虚构生产数字。

## 10. 测试策略

| 层次 | 重点用例 |
| --- | --- |
| 领域单元测试 | S0–S7 合法 / 非法迁移；审批门禁；超时自动拒绝；灰区 → 未定位；确认根因需人工；重提有效期重置 |
| 证据服务测试 | Evidence 引用必须存在于当前 Case；旧证据不覆盖；撤回证据不参与推断；scope 归属校验 |
| Trace 测试 | seq 单调；追加顺序；重放 fold 与直接投影一致；schemaVersion 迁移；损坏 Trace fail closed |
| 工具代理 / 权限 | 参数 schema、阶段约束、来源健康、只读自动授权、写工具 ask / 关闭、注入文档不能提权 |
| 前端 E2E（Playwright） | 初始态与审批必填；批准 / 退回 / 重提 / 超时 / 拒绝；3 个探针与灰区分支；完整四审批结案；新增假设、备注、暂停、关闭、新建；档案只读；响应式 1440 / 1280 / 1100 / 820 / 390 无横向溢出；控制台无错误 |
| 评测 Gate | 安全与流程 Gate 必须 100%；核心金标不回退；成本 / 时长在预算内 |

## 11. 推荐部署拓扑（生产）

```text
[Web / Electron Renderer]
        │ HTTPS (REST + SSE)
        ▼
[QualiRoot Host · Hono]
  ├─ Quality routes / Auth / RBAC / 数据范围
  ├─ Investigation Application Service
  ├─ Harness Control Plane（状态机 / 审批 / 预算 / Tool Proxy）
  ├─ Context Assembler / Trace Writer / Recovery
  └─ SQLite 投影 + JSONL Trace + Evidence Store
        │
        ├── Source Hub Adapters ──▶ MES / QMS / SPC / Inspection / WMS / Docs
        │
        └── Agent Runner（独立进程 / 容器）
              ├─ Pi Runtime Bridge
              ├─ Pi Agent Runtime（唯一主 Agent Loop）
              └─ Typed Tools 代理（经 IPC / PreToolUse 回 Host，不持凭据）
```

## 12. 架构决策记录（ADR 摘要）

| 编号 | 决策 | 理由 | 代价 / 后续 |
| --- | --- | --- | --- |
| ADR-01 | 保留 Pi Agent Runtime 为唯一主 Agent Loop | 复用成熟推理、工具调用、流式与模型适配；Harness 聚焦确定性控制 | 薄 Bridge 已实现并锁定 `@earendil-works/pi-coding-agent@1.11.0`（`pi-runtime-bridge.ts`，工具只回传 Host `onToolRequest`），契约测试通过；仍需真实模型凭据下联调与 Runner IPC 接线 |
| ADR-02 | 前端不做业务权威，仅做投影 | 防止第二事实源、绕过门禁、多端不一致 | 原型阶段规则曾暂存 reducer；P0-8 已迁回 Host（`src/quality/` + `src/server/`），Web 只保留 toast / 当前案件 / 连接状态等 UI 状态 |
| ADR-03 | 写工具默认关闭，MVP 只读 | 质量场景外部副作用风险高；先证明调查质量 | 8D 回写、措施单等需 P2 单独安全验收 |
| ADR-04 | 审批超时默认拒绝 + 可重提 | 避免“默认通过”造成越权；重提保留人工控制 | 需要通知与 SLA 机制配合，避免流程停滞 |
| ADR-05 | 证据不足允许未定位 | 比错误根因更安全；符合质量工程责任边界 | 需要线上未定位率与人工升级流程 |
| ADR-06 | 单主 Agent，不拆多 Agent | MVP 控制成本与不确定性；多 Agent 需评测收益证明 | P3 再评估只读子 Agent（如独立证据审计） |
| ADR-07 | 原型用 localStorage、规则用纯 reducer | 无需后端即可评审完整交互与信息架构 | P0-8 已移除：数据改为 SQLite 投影 + JSONL Trace，Web 只消费服务端投影并通过 SSE 增量合并 |
