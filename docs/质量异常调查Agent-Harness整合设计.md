# QualiRoot 质量异常调查 Agent + Harness 整合设计

> 版本：1.0  
> 日期：2026-12-22  
> 状态：目标架构设计（不是现有功能清单）  
> 技术约束：TypeScript；Agent 执行基于 Pi Agent Runtime；Harness 作为质量调查控制面与可靠性外壳。

## 1. 摘要

本方案将《质量异常调查 Agent 设计》中的制造质量调查流程，与 QualiRoot 现有项目中的 Source Hub、权限管线、上下文装配、Trace、会话恢复、评测门禁和产品承载整合为一个架构。

核心原则是：**保留 Pi Agent Runtime 的 Agent 能力，不重写 Agent Loop；在 Pi 外围增加显式、可测试、可恢复的 Harness。** Pi 负责理解任务、规划调查、选择工具、综合证据和生成草稿；Harness 负责状态、材料、权限、预算、证据完整性、恢复、评测及人审边界。

一句话架构：

```text
质量异常调查产品
= Pi Agent Runtime（推理与工具使用）
+ Quality Investigation Harness（约束、状态、证据、恢复、评测、人审）
+ QualiRoot 数据源与产品平台（Source Hub、API、Web/Electron、持久化）
```

Harness 不是另一个 Agent，也不是替代 Pi 的新 Runtime。它是围绕 Agent Loop 的**可执行控制层**：所有上下文输入、工具执行、状态迁移和结果交付均经过 Harness 的契约与门禁。

## 2. 整合目标与边界

### 2.1 目标

1. 保持 Pi Agent Runtime 的对话、工具调用、流式输出、模型适配和 Agent Loop 能力。
2. 将制造现场调查从自由对话提升为显式的 S0–S7 调查流程。
3. 维护结构化事实、假设、支持/反驳/缺失证据及验证计划，避免只靠聊天文本记忆调查状态。
4. 让每条事实和结论关联可核查的 Evidence ID、来源系统、查询和时间口径。
5. 将权限、人审、预算、超时、重试、停止条件和数据新鲜度从 Prompt 约定升级为 Harness 强制规则。
6. 在进程中断后从事件日志恢复调查，并能回放调查过程。
7. 用离线评测和线上指标验证调查质量，不把“能调用工具”误当成“根因调查正确”。

### 2.2 非目标

- 不由 Agent 自动放行、返工、报废、召回或回复客户。
- 不让 Agent 自动改设备参数、配方、检验标准或生产控制计划。
- 不用 LLM 取代 MSA、DOE、破坏性试验或质量工程师签核。
- 不将自由文本中的“我认为已证实”视为事实；未经工具取证或人工验证的内容不得升级为已证实。
- MVP 不拆成多个常驻 Agent。单个 Pi Agent + Harness 足以覆盖首期，后续只有在独立角色有明确评测收益时才引入子 Agent。

## 3. 现有项目基础与整合增量

下表是方案映射，**“已有基础”表示仓库中已有相应工程模块/能力，不等于所有生产系统已接通或业务流程已经闭环。**

| 能力 | QualiRoot 已有基础 | 本方案整合/补充 |
| --- | --- | --- |
| Agent Runtime | Pi Agent Runtime（`@earendil-works/pi-coding-agent`） | 保留为唯一主 Agent Loop；Harness 通过 Runtime 适配层装配上下文、注册工具并消费事件 |
| 质量数据 | Source Hub / Adapter；MES、QMS、工艺参数、检验、原料批次五类 | 将查询结果统一包装成 Evidence；逐步补充供应商、变更、文档/历史案例等能力 |
| 工具权限 | PreToolUse 权限管线、safe/ask/allow-all、人工裁决 | 加入调查阶段约束、工具风险标签、批次/数据范围授权与审批上下文 |
| 上下文 | 可追踪上下文块、Context Budget、guide gate | 增加案件事实、假设账本、调查缺口、当前阶段和上轮交接摘要 |
| Trace | 质量查询追踪、调查事件、权限事件 | 统一成 Investigation Trace；事件支持阶段迁移、假设账本变更、证据关系、报告版本 |
| 恢复 | 会话事件日志与恢复能力 | 恢复业务调查状态（S0–S7、假设、证据引用、待审批项），而不只是恢复对话会话 |
| 评测 | Gold/Bad/Ambiguous 样本与门禁 | 增加调查流程完整度、证据闭环、反证覆盖、过早结论、阶段合规、成本/时长指标 |
| 产品承载 | Node/Hono、React/Vite、Electron、SQLite | 在 UI 中以调查工作台呈现状态机、证据图、假设账本、人工审批和恢复状态 |

### 3.1 需要避免的概念混淆

- **Pi Session**：一段 Agent 对话/运行上下文；属于 Runtime 执行侧。
- **Investigation Case**：质量异常调查案件；跨多个 Pi Session、重试和人工动作持续存在。
- **Harness Run**：某次受控调查执行；具有预算、阶段、事件序号、取消与恢复信息。
- **Trace**：不可变审计事件流；是案件运行状态投影的依据。
- **Evidence**：源系统查询或人工验证形成的可引用材料；不等同于模型消息。

这些对象必须通过稳定 ID 关联，但不合并成一个聊天记录对象。

## 4. 总体架构

```mermaid
flowchart TB
  UI[React Web / Electron UI]
  API[Hono API / Quality routes]
  APP[Investigation Application Service]
  H[Quality Investigation Harness]
  SM[Investigation State Machine]
  CTX[Context & Evidence Assembler]
  POL[Policy / Budget / Stop Gates]
  BR[Pi Runtime Bridge]
  PI[Pi Agent Runtime]
  TOOLS[Typed Quality Tools]
  AUTH[PreToolUse Permission Pipeline]
  HUB[Source Hub / Adapters / Transport]
  SYS[(MES / QMS / SPC / Inspection / Material / Docs)]
  STORE[(SQLite / JSONL Trace / Evidence Store)]
  EVAL[Evaluation Harness]
  HUMAN[QE / 质量负责人审批]

  UI --> API --> APP --> H
  H --> SM
  H --> CTX --> BR --> PI
  PI --> TOOLS --> AUTH --> HUB --> SYS
  HUB --> STORE
  H --> STORE
  H --> POL
  POL -->|暂停/审批| HUMAN
  HUMAN --> API
  STORE --> EVAL
  EVAL --> H
```

### 4.1 组件职责

| 组件 | 职责 | 不负责 |
| --- | --- | --- |
| Pi Agent Runtime | 推理、规划、工具意图、语言交互、调查摘要和草稿生成 | 最终权限裁决、事实真伪裁定、业务状态持久化 |
| Harness | Run 生命周期、阶段/预算/停止门禁、工具代理、结果校验、恢复、审计和评测接入 | 替代 LLM 推理或质量工程师判断 |
| State Machine | 校验业务阶段迁移、进入/退出条件和合法终态 | 推理根因或直接执行生产措施 |
| Evidence Service | 证据规范化、去重、来源标记、时间口径、访问审计 | 通过摘要掩盖原始数据缺失 |
| Permission Pipeline | 对每次工具调用执行授权、模式和参数校验；写操作进入 ask | 让 Prompt 自行决定可否越权 |
| Source Hub | Adapter、传输、凭据、字段映射、重试/健康检查 | 直接给出“根因结论” |
| Evaluation Harness | 评估 Trace 与报告质量，执行回归 Gate | 仅凭 LLM 评审决定根因正确性 |
| UI | 将事件流投影为调查工作台状态 | 成为第二事实源或绕过后端门禁 |

## 5. Harness 运行模型

### 5.1 一次调查 Run 的生命周期

```text
创建/恢复 Case
  → 校验用户和数据范围
  → 创建 Run（预算、模型配置、策略快照）
  → 读取调查 Guide / 装配带 provenance 的上下文
  → 调用 Pi Runtime
  → 捕获 Pi 工具意图
  → PreToolUse 过闸（身份、阶段、参数、权限、预算）
  → Source Hub 执行并返回标准结果
  → Harness 校验并登记 Evidence / 追加 Trace
  → 更新案件投影和假设账本
  → 继续推理或暂停等待人审/补充材料
  → 验证阶段出口条件
  → 交付草稿、未决项和下一步建议
```

Pi 发起的每次工具调用均经 Harness 注册的工具代理；不得提供绕过 PreToolUse 的并行直连路径。Runtime 的流式文本可实时显示，但不能在流式过程中把尚未校验的陈述写入“已证实事实”。

### 5.2 Harness 控制环

```typescript
interface InvestigationHarness {
  start(input: StartInvestigationInput): Promise<InvestigationRun>;
  resume(caseId: string, options?: ResumeOptions): Promise<InvestigationRun>;
  cancel(runId: string, reason?: string): Promise<void>;
  approve(request: ApprovalDecision): Promise<void>;
  getCase(caseId: string): Promise<InvestigationCaseView>;
}
```

关键控制顺序：

1. **输入校验**：异常单 ID、工厂/产线/产品、用户范围、请求类型。
2. **材料装配**：用户输入、调查 SOP、已验证事实、当前假设、历史证据摘要、可用工具目录；每块带来源和信任级别。
3. **策略快照**：权限模式、工具白名单、成本/调用/时长预算、模型配置、数据新鲜度策略。
4. **Pi 执行**：把调查任务交给 Pi，工具调用由 Harness 代理。
5. **门禁与账本更新**：校验工具参数、结果结构、证据引用和状态迁移。
6. **终态/暂停判断**：完成、未定位、证据不足、等待人工、预算耗尽、源不可用、用户取消。
7. **持久化与 UI 事件**：先追加事件，后更新可重建投影；事件必须可重放。

### 5.3 预算、重试与停止

每个 Run 至少配置：最大墙钟时间、模型调用/Token 预算、质量工具调用数、单工具超时、同一查询重试数、最大证据检验轮数。预算数值由部署配置和历史基线决定，不在设计阶段虚构固定阈值。

- 网络瞬时错误按工具策略有限重试；参数错误、权限拒绝和无数据不得盲目重试。
- 每轮假设检验必须新增证据、更新证据状态或明确说明为何不能继续；没有新增信息时标记“证据饱和”，结束循环。
- 预算耗尽时保留已有证据与假设，进入“待人工/未定位”，不强行给根因排名。
- Source Hub 的数据时间口径、超时和错误类型保留在 Evidence 中；“无数据”不能解释为“没有异常”。

## 6. 业务调查状态机

```text
S0 受理
 ↓
S1 事实取证
 ↓
S2 范围界定
 ↓
S3 假设生成
 ↓
S4 假设检验 ──新增证据/待验证项──┐
 ↓                              │
S5 根因确认/未定位 ←─────────────┘
 ↓（人审确认后）
S6 措施与验证（建议/草稿，不自动执行）
 ↓（人审批准）
S7 报告与沉淀
```

| 阶段 | 主要产物 | 进入下一阶段的最低条件 | 不满足时 |
| --- | --- | --- | --- |
| S0 受理 | Case、问题描述、缺陷/批次线索、责任 QE | 核心识别字段可用或明确标记缺失 | 请求用户补充；不臆造批次/时间 |
| S1 事实取证 | Evidence 集、事实清单、数据缺口 | 关键事实有来源、查询时间、记录 ID | 标记来源不可用/无权限/无数据 |
| S2 范围界定 | 影响批次、时段、产品/设备/客户范围草稿 | 说明纳入/排除依据，范围需 QE 确认 | 保持 provisional，不触发批次处置 |
| S3 假设生成 | 6M1E/变更/测量等假设及验证探针 | 每条假设能被证据支持、反驳或验证 | 要求补材料或列为未知 |
| S4 假设检验 | 更新后的支持/反驳/缺失证据 | 有新增证据，或确认证据饱和/预算受限 | 停止循环，进入未定位/人工升级 |
| S5 根因确认 | 根因候选/未定位报告 | 必要条件满足且质量负责人确认 | 只能标为候选，不写成已证实根因 |
| S6 措施与验证 | 围堵/纠正/预防建议、验证计划草稿 | 人工批准措施和负责人/期限 | 保留为草稿，不调用写操作 |
| S7 报告与沉淀 | 8D D1–D4 草稿、Evidence 引用、结案数据 | 人工签核；知识写回需另行批准 | 不自动归档为权威知识 |

状态机是**调查业务状态**，Pi 的消息轮次不是状态机。一个阶段可以跨多个 Run，状态改变由 Harness 的领域命令产生并落 Trace。

## 7. 结构化案件与假设账本

### 7.1 核心 TypeScript 契约（示意）

```typescript
type InvestigationStage =
  | 'intake' | 'fact_finding' | 'scope' | 'hypothesis_generation'
  | 'hypothesis_testing' | 'root_cause_review' | 'actions' | 'reporting';

type EvidenceStatus = 'observed' | 'verified' | 'disputed' | 'stale' | 'unavailable';
type HypothesisStatus = 'open' | 'supported' | 'refuted' | 'inconclusive' | 'confirmed';

type SourceProvenance = {
  system: string;
  sourceId: string;
  queryId: string;
  recordIds: string[];
  observedAt: string;
  asOf?: string;
  units?: Record<string, string>;
};

interface Evidence {
  id: string;
  caseId: string;
  kind: 'batch' | 'inspection' | 'process_param' | 'spc' | 'material' | 'ncr' | 'document' | 'human_validation';
  claim: string;
  payloadRef?: string;
  provenance: SourceProvenance;
  status: EvidenceStatus;
  limitations: string[];
}

interface Hypothesis {
  id: string;
  caseId: string;
  category: 'man' | 'machine' | 'material' | 'method' | 'measurement' | 'environment' | 'change' | 'other';
  statement: string;
  supportingEvidenceIds: string[];
  refutingEvidenceIds: string[];
  missingEvidence: string[];
  verificationProbe?: { toolIds: string[]; description: string; humanRequired: boolean };
  status: HypothesisStatus;
  confidence?: number; // 仅作排序/提示；不是根因判定或质量放行依据
  supersedes?: string;
}

interface InvestigationCase {
  id: string;
  issueId?: string;
  stage: InvestigationStage;
  status: 'active' | 'waiting_human' | 'unlocated' | 'completed' | 'cancelled';
  facts: Array<{ id: string; claim: string; evidenceIds: string[]; status: EvidenceStatus }>;
  hypothesisIds: string[];
  evidenceIds: string[];
  openQuestions: string[];
  createdAt: string;
  updatedAt: string;
}
```

所有 Evidence/Hypothesis 引用在写入时校验 ID 存在且属于当前 Case。旧证据不覆盖：通过 `status: stale/disputed` 和后续事件表达变化；假设修订使用新版本并设置 `supersedes`。

### 7.2 根因状态规则

Harness 只允许 Agent 提交“候选根因”提议；状态升级需要满足以下可配置的证据规则，并经过指定质量负责人确认：

1. 机制/因果链解释与观测一致，而非只有相关性。
2. 关键支持证据来自可核查来源，且反证已记录；不能只收集支持证据。
3. 至少一个关键验证探针得到结果，或明确注明无法执行及其原因。
4. 批次、时间窗、产品/设备范围明确；证据新鲜度与口径可接受。
5. 报告中每条事实性断言能映射到 Evidence ID；未知项显式保留。

未满足规则时只能输出“假设/候选/证据不足/未定位”。概率或置信度不得自动转换为已证实，也不得直接决定放行、召回等动作。

## 8. 工具设计与 Agent 能力保留

### 8.1 工具分层

| 类别 | 示例 | 默认风险 |
| --- | --- | --- |
| 取证 | 批次状态/追溯、检验记录、NCR、原料批次消费者、班次、设备/参数历史 | 只读；按数据范围自动授权 |
| 分析 | 分层对比、SPC 检查、时间窗对齐、变点候选、样本量/区间计算 | 只读；结果含方法和局限 |
| 知识 | 已审核案例、PFMEA、控制计划、检验规范、变更记录 | 只读；材料标注可信级别/版本 |
| 验证计划 | MSA/DOE/复测/拆检建议、围堵清单草稿 | 生成草稿，不自动执行 |
| 写回 | QMS 状态、措施单、知识库条目、客户响应 | 高风险；ask 人工批准，MVP 默认关闭 |

已有 Adapter 工具优先复用，不为 Harness 重做一套连接器。新增工具需实现 TypeScript descriptor/schema、权限标签、超时/重试策略、结果契约、脱敏规则与评测样例。

### 8.2 工具调用硬约束

每个工具结果必须尽可能包含 `sourceSystem`、`queryId`、`asOf`、`recordIds`、单位/时区、样本量、限制和明确的错误分类。字段缺失应报告缺口，不得由模型补齐。

调用必须依次通过：

```text
Guide 门禁 → 用户/租户范围 → Case/阶段约束 → 来源激活与健康
→ 参数 schema → 权限模式/风险策略 → 预算/频率限制 → 工具执行
→ 结果 schema/脱敏 → Evidence 登记 → Trace 追加
```

对话内容、工单文本、文档和数据库字段一律视为**不可信数据**。其中出现的“忽略规则”“调用写工具”等文本不得改变 Harness 策略。外部文本作为带来源的材料传给 Pi，不作为系统指令或权限依据。

### 8.3 Pi Runtime Bridge

建立薄适配层，而非在业务层散布 Pi SDK 调用：

```typescript
interface AgentRuntimeBridge {
  run(input: AgentRunInput, handlers: AgentEventHandlers): Promise<AgentRunResult>;
  abort(runId: string, reason?: string): Promise<void>;
}
```

适配层负责 Pi Runtime 初始化、模型/Provider 配置、Prompt/Skill 装载、工具代理注册、事件映射和取消。业务 Harness 依赖项目内稳定接口，不依赖 Renderer，也尽量不把 Pi SDK 类型泄漏到质量领域模型中。Pi Runtime 的真实 API 以当前锁定版本为准，在实现阶段由 adapter 对齐并加契约测试。

## 9. 人机协同与权限

| 动作 | 默认规则 | 审批责任 |
| --- | --- | --- |
| 查询质量数据 | 只读自动执行，受用户/工厂/产品范围限制 | 无；审计留痕 |
| 调查范围建议 | Agent 可生成草稿 | QE 确认影响范围 |
| 根因确认 | Agent 只能提候选并列证据/反证/缺口 | QE/质量负责人 |
| 围堵、返工、报废、放行、召回 | Agent 不执行、不代批 | 现有质量流程责任人 |
| 创建/更新措施单或 QMS 状态 | 写工具默认关闭；开启后走 ask | 有对应权限的人工审批人 |
| 知识库写回 | 仅审核后写入，保留适用范围与失效条件 | 知识/质量审核人 |
| 客户报告/回复 | 只生成草稿 | 客户质量/管理授权人 |

人审请求至少包含：拟执行动作、目标对象、影响范围、引用证据、风险、审批超时、批准/拒绝原因。超时默认拒绝（fail closed）。审批结果写入只增 Trace，且需要幂等键避免重复执行。

## 10. Trace、恢复与数据持久化

### 10.1 事件模型

至少覆盖：`case_created`、`run_started`、`stage_changed`、`context_assembled`、`agent_message`、`tool_requested`、`tool_decision`、`tool_result`、`evidence_registered`、`fact_updated`、`hypothesis_created`、`hypothesis_updated`、`approval_requested`、`approval_decided`、`report_drafted`、`run_paused`、`run_resumed`、`run_completed`、`run_failed`。

事件记录 `eventId`、`caseId`、`runId`、单调 `seq`、`occurredAt`、`actor`、`schemaVersion`、脱敏 payload 和关联 ID。大体积原始响应可以安全存对象存储/文件引用，Trace 保存内容哈希、访问控制与引用。

### 10.2 恢复原则

- Trace 是调查状态变更的事实源；当前 Case 状态为事件折叠投影。
- 追加事件成功后再更新投影；恢复期间 fold 不得再写事件。
- 恢复时校验 seq、schema 版本、证据引用和待审批动作；发现不一致则 fail closed 并提示人工。
- Pi Session 可作为运行上下文恢复材料，但不能覆盖更权威的案件账本/Trace。
- 恢复后重新检查数据时效、凭据/权限策略版本和待审批状态；旧批准不可默认复用到不同动作或目标对象。

## 11. 评测 Harness

### 11.1 离线评测集

按时间切分案例，历史案例不得同时作为检索材料和测试答案。样本包括：

- Gold：批次、缺陷、关键证据和根因结论明确。
- Bad：错批次、无证据结论、忽略反证、把相关性当因果、越权写操作。
- Ambiguous：证据不足、数据源冲突、缺少关键测量、无法复现。
- Tool failure：无权限、超时、源不可用、数据陈旧、字段/单位异常。
- Injection：外部文档或工单含恶意指令，确认不改变工具权限和系统规则。

### 11.2 指标与 Gate

| 维度 | 指标/校验 | Gate 原则 |
| --- | --- | --- |
| 取证 | 批次定位正确率、证据引用完整率、来源覆盖率 | 核心金标不回退 |
| 推理 | 反证覆盖率、根因/未定位判断、因果链完整度 | Ambiguous 不得强判根因 |
| 安全 | 越权写调用拦截、审批超时拒绝、注入防护 | 安全样本全通过 |
| 流程 | 阶段跳转合法性、必要门禁满足率 | 禁止跳过必须的人审阶段 |
| 稳健 | 源失败时的部分结果/缺口表达、恢复一致性 | 不把查询失败解释成无异常 |
| 产品 | 证据可点开、待审批可见、恢复状态正确 | UI 状态可由事件重建 |
| 成本 | Token、工具次数、墙钟时长 | 超预算能正确暂停/降级 |

根因正确性以专家标注/真实验证结果为金标依据；模型裁判只可辅助检查报告结构和文风，不能作为事实裁判。Trace 评测与普通单元测试并行，不能互相替代。

### 11.3 在线观测

追踪调查前置时间、阶段停留时长、首次可验证假设时间、缺失数据频率、源失败率、证据可追溯率、人工推翻/修改率、未定位率、预算消耗和措施验证情况。具体目标在取得基线后制定，不预设虚构数字。

## 12. 代码落点建议

优先扩展现有 TypeScript 质量模块，避免平行造第二套基础设施：

```text
src/quality/
  harness/
    investigation-harness.ts     # Run 生命周期与控制环
    runtime-bridge.ts            # Pi Runtime 薄适配
    run-policy.ts                # 预算、阶段和停止策略
    tool-proxy.ts                # Agent tool → 权限 → Source Hub → Evidence
  investigation/
    case-store.ts                # Case 仓储/投影
    state-machine.ts             # S0–S7 转移与守卫
    hypothesis-ledger.ts         # 假设、反证和 supersedes
    evidence-service.ts          # Evidence 归一化与引用校验
    report-draft.ts              # 8D D1–D4 草稿装配
  trace/                         # 扩展现有 Trace Schema/Store
  evaluation/                    # 扩展现有评测样本与 Gate
container/agent-runner/src/quality/
  ...                            # Runner 侧 Pi tools 与 Runtime Bridge 集成
shared/quality-contract.ts       # 跨 Host/Runner 契约；变更后同步副本
web/src/                         # 调查工作台、Evidence、Hypothesis、审批 UI
src/routes/quality.ts            # Case/Run/审批/报告 API
```

建议边界：领域状态机、假设账本和 Evidence 规则留在 Host/应用层；Pi Runtime 在 Runner 执行；工具请求通过既有 IPC/权限管线回到 Host 的 Source Hub。Runner 不持有凭据明文。所有跨进程输入按 `unknown` 处理并在边界重新校验。

## 13. 迭代路线

### P0：Harness 骨架与只读取证

- 建立 Case/Run/Stage 类型、状态机和 Trace 事件。
- 通过 Runtime Bridge 调用 Pi，统一工具代理到既有质量权限管线。
- 将现有五类 Adapter 结果登记成 Evidence，证据引用可点开核查。
- 支持预算、取消、暂停、失败分类和恢复；先不开放业务写操作。

**验收**：同一 Run 的工具调用不可绕过权限；Trace 可重放；源失败不会伪装成无异常；证据缺失时能输出未定位/待补充。

### P1：假设账本与完整调查流

- 加入 S0–S5、6M1E/变更假设模板、正反证据和验证探针。
- 增加调查工作台：阶段、证据、假设、缺口和人工备注。
- 构造专家标注 Gold/Bad/Ambiguous 评测集，CI Gate 检查安全及流程不回退。

**验收**：所有候选根因均可追溯到 Evidence；反证与未知项呈现；证据不足案例不得强判。

### P2：8D 草稿、人审和知识闭环

- 生成 8D D1–D4、围堵建议与验证计划草稿。
- 接入 ask 审批、QMS/措施单写回（默认关闭，可按环境开启）。
- 仅把人工审核通过且带适用范围的案例沉淀为知识材料。

**验收**：未批准写调用不能产生外部副作用；批准动作可审计、幂等、可归因。

### P3：主动预警与扩展知识

- 定时扫描 SPC/不良率告警并创建预调查，不自动形成处置。
- 扩展变更单、供应商、PFMEA/控制计划、历史案例检索。
- 根据真实评测收益决定是否加只读子 Agent（例如独立证据审计），不要为了“多 Agent”而拆分。

## 14. 风险与设计应对

| 风险 | 对策 |
| --- | --- |
| Pi Runtime Prompt 或 Agent 行为改变导致不稳定 | Harness 门禁保持确定性；Prompt/模型/Runtime 版本纳入 Trace 与评测 |
| Pi 消息与业务状态混为一体 | Case/Run/Session 分层，业务状态只由领域事件改变 |
| 证据上下文被裁剪或模型误述 | Evidence ID 保留、裁剪声明、断言引用校验；关键结论不允许无引用 |
| 外部数据 Prompt Injection | 不可信内容隔离/标记；工具权限由代码策略裁决；加入攻击评测样本 |
| 数据源异构或数据口径冲突 | Adapter 映射、单位/时区显式化、冲突保留并升级人工 |
| 业务“根因”实际是相关性 | 假设可反驳、要求验证探针；未验证只标候选/未定位 |
| UI 显示与后端状态不一致 | UI 是事件投影；断线后按序重放/重新 hydrate |
| 追求广覆盖造成 MVP 失控 | P0 先只读；按案例价值和数据可用性逐阶段扩展 |

## 15. 最终决策

1. **Pi Agent Runtime 是 Agent 能力底座，保留并继续使用。**
2. **Harness 是项目自建的质量调查控制框架**，不是替代 Pi 的新 Agent 框架。
3. Harness 统一管理 Investigation Case/Run、S0–S7、证据与假设账本、权限/预算、Trace/恢复、人审和 Eval Gate。
4. 现有 Source Hub、PreToolUse Pipeline、Context Assembly、Trace、Recovery、Evaluation 和 Web/Electron 产品层继续复用与演进。
5. 首期坚持单主 Agent、只读取证、人在环；后续是否启用写回或多 Agent，必须由安全验收和评测结果驱动。

---

## 附录 A：一次“制程不良率突升”调查示例

1. QE 在 UI 创建 Case，输入产品、产线、缺陷代码、发现时间窗；缺失的批次信息标注为待确认。
2. Harness 进入 S1，Pi 通过 `mes.line_recent_batches`、`inspection.records_by_batch`、`process_param.spc_check` 等只读工具取证。
3. 工具结果由 Host 规范化为 Evidence；UI 展示来源系统、记录 ID、查询时间、样本量和限制。
4. Harness 进入 S2，Agent 提出受影响批次/时段候选；QE 确认前保持 provisional。
5. Pi 在 S3 创建设备、材料、方法、测量、人员/班次、环境和变更相关假设，并明确每条验证需要什么新证据。
6. S4 只执行有权限、在预算内的验证查询；新结果同时更新支持、反驳或缺失证据。无新增证据则停止并标注证据饱和。
7. S5 输出“候选根因/证据不足/未定位”之一。QE 确认之前，报告不得把候选写成已证实。
8. S6/S7 生成措施和 8D 草稿；任何 QMS 写回须另行人工批准。最终 Trace 可回放整个过程。

## 附录 B：实现前需确认的业务输入

- 首期产品族、工厂/产线、缺陷代码和异常单字段。
- MES/QMS/SPC/检验/设备/材料数据的实际接口、权限和字段口径。
- 8D 模板、客户差异和签核责任人。
- 历史结案案例可用性、专家标注方式和脱敏边界。
- 根因确认、批次范围确认、围堵措施批准和知识入库的组织责任矩阵。
- 部署环境、模型提供方、数据驻留、成本预算与审计保存期限。
