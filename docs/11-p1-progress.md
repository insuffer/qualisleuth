# 11 · P1 进展（2026-12-24 起）

> 范围说明：本阶段按用户要求进入 P1；**暂不处理真实数据接入、真实准确率评测与生产部署**（这些保留在 `docs/10-resource-constrained-acceptance.md` 的升级路径）。
> 当前 P1 只做本地可复现、可自动化验证的控制面与评测/观测能力。

## 1. 已完成的 P1 切片

| P1 项 | 实现 | 文件 | 验证 |
| --- | --- | --- | --- |
| P1-1 6M1E 假设模板（按对象） | 在 SMT 5 条 / 通用 4 条基础上，新增**机加 / 压装 / 气密** 5 条（设备 / 来料 / 工艺方法 / 测量 / 环境）与**组装 / 压接 / 连接器** 5 条（设备 / 来料 / 作业方法 / 测量 / 人员）；全部初始为待验证假设，不编造支持 / 反证证据 | `src/server/hypothesis-templates.ts` | `tests/production.test.ts` 模板用例：类别、设备提示、缺失证据、通用回退断言 |
| P1-5 Trace 级评测执行器 | 新增 Trace 回放执行器：校验全局哈希链 / seq、逐案 `recoverCaseFromTrace` 折叠、输出工具轨迹 / 证据 / 审批 / 报告闭环指标与失败原因 | `src/evaluation/trace-evaluator.ts` | 通过 `runP1EvaluationGate` 在种子 Trace + 真实 SPI 探针 Trace 上运行；`tests/server-api.test.ts` P1 用例 |
| P1-6 CI Gate | 新增 `npm run eval:gate`：合成替代评测集 23/23 全部通过、固定 Trace 回放 3 案全部恢复且哈希链完整、工具 `tool_requested/tool_decision/tool_result` 轨迹非空、审批 / 证据闭环存在；可选 `QUALISLEUTH_TRACE_EVAL_PATH` 回放额外 JSONL Trace；已纳入 `npm run ci` | `src/evaluation/gate.ts`、`package.json` | `npm run eval:gate` 输出 `ok:true`；`npm run ci` 通过 |
| P1-2 Pi 自主驱动 S4（结构化探针建议） | Pi 最终回复末尾输出 `probeSuggestions` JSON；Host 校验层 fail-closed：工具须已注册且 risk=read 且 S4 允许、params 过 descriptor schema、rationale/expectedEvidence 齐全、注入载荷扫描、假设存在、去重、单轮上限 3；合格建议写回 `nextSteps` 为 `pi_suggested` 待执行探针（模板探针保留），不合格逐条拒绝并记入时间线与接口响应；无结构化输出明确记录 nextSteps 未变更。执行仍走 `executeProbe` 统一鉴权 + Harness 工具拦截，执行前复检只读，只登记证据、不自动确认假设；`advanceToNextGate` 按信息增益自动执行 | `src/server/pi-probe-suggestions.ts`、`src/server/workflow-service.ts`、`src/server/workflow-meta.ts`、`web/src/types.ts` | `tests/p1-remaining.test.ts`：校验单元（合法/未注册/写工具/params 越界/注入/假设不存在/多余字段）+ scripted fake bridge 集成（写回、重复被拒、auditor 与范围外 403、执行不改假设状态、自动推进先执行 Pi 探针停在现场复测门禁）。**scripted 输出，未接真实模型，不证明真实模型建议质量** |
| P1-3 双标签并发审批 + SSE 断网重连 | 并发裁决靠 Harness 同案锁串行化 + 审批状态机：同一审批单两处同时裁决只有一处成功，另一处 409 `APPROVAL_ALREADY_DECIDED`，Trace 只写一条 `approval_decided`；SSE 先订阅后回放、回放期间实时事件缓冲、只 flush seq 大于回放最大值的 trace 事件（不丢不重），前端收到 trace 时推进重连游标 | `src/server/app.ts`、`web/src/store/AppStore.tsx`（审批串行化为既有 Harness 能力，本轮补回归） | `tests/p1-remaining.test.ts` 服务端集成：同决定与相反决定并发均一 200 一 409 且单条决定事件；SSE 实时接收、断开期间事件经 `last-event-id` 回放补齐、无重复且对齐 lastSeq。**环境无浏览器二进制，非 Playwright 浏览器 E2E** |
| P1-7 线上观测埋点 | 新增服务端 Trace 实时聚合 `computeObservabilityMetrics` 与 `GET /api/quality/observability`：完成案件前置时间、首次假设耗时、阶段平均停留、缺失数据频率、源失败率、未定位率、人工退回 / 拒绝率、工具调用预算、证据 / 事实 / 审批计数；按 `Principal.dataScope` 过滤 | `src/server/observability.ts`、`src/server/workflow-service.ts`、`src/server/app.ts`、`web/src/api.ts` | `tests/server-api.test.ts` P1 观测用例：真实推进范围审批 + SPI 探针后返回 `traceBacked=3`、工具 / 证据 / 审批计数，QE 仅见 1 案；`EvaluationPage` 动态展示并标注“含演示 / 测试案件，不是真实生产流量” |

## 2. 当前仍属 P1 后续（未在本次切片内）

- **P1-2 后续**：结构化探针建议链路已完成（见上表），但只用 scripted fake bridge 验证契约；真实模型在线建议质量、成本/延迟评测待有效凭据。更多探针类型已补 X-Ray / 切片 / 设备日志（见 §6，合成夹具替代证据，阈值待专家确认）。
- **P1-3 后续**：并发审批与 SSE 重连已完成服务端集成验证；真浏览器 Playwright 双标签 E2E 待有浏览器二进制的环境补跑。
- **P1-4 真实专家评测集**：按用户要求暂不处理真实数据与真实准确率；当前仅保留合成替代评测集与升级路径。
- **P1-7 生产指标后端**：当前聚合基于当前服务端 Trace（含演示 / 验收 / 测试案件）；真实线上流量观测需后续接入真实运行环境（升级路径）。

## 3. 当前验证基线

```text
npm run ci
Test Files  23 passed (23)
Tests       214 passed (214)
eval:gate   ok:true
            synthetic: 23/23 passed (replacement_evidence)
            trace: 108 events / 3 cases / recovered 3 / failed 0 / hashChainValid true
                   toolMetrics: requested 1, decided 1, results 1, ok 1
built；npm audit 本地执行环境 registry 策略 403 未复核（CI runner 上实测，见下）
```

> 证据等级：本页均为本地真实执行 / 自动化测试证据；合成替代评测 / 本地种子 Trace 不证明真实产线准确率、真实用户效果或生产部署验收。

## 4. 2026-12-24 独立审查修复轮

- 修复 as-pushed 仓库缺 `web/src/data/seed.ts`（`.gitignore` 未锚定 `data/` 误忽略源码；已从会话导出恢复原件，`data/`、`backups/` 锚定为根目录）。
- 工作流写命令统一鉴权（dataScope + qe/quality_supervisor/quality_lead 角色门）：笔记、假设、现场复测、探针、推进、继续调查、措施/范围审批发起与重提、Pi 调查、暂停/恢复；auditor 等只读角色与范围外账号写命令 403。维护端点（expire-due / sla/run / notifications/dispatch / maintenance/cleanup）同样角色门。
- `dataScopeSchema` 拒绝空范围（fail-closed）；`caseVisibleTo` 缓存缺失回查 DB、未知案件仅 allowAll 放行；生产 SSO 强制 issuer + audience；Cookie 畸形编码不抛 500。
- 数据源健康快照与数据源页标注「演示快照（非实时健康检查）」；SPI 探针结果缺 meanUm/cpk 时报错，不再用演示默认值登记证据。
- 新增 `tests/security-review.test.ts` 9 用例；全量 20 文件 / 187 用例通过，eval gate 23/23。`npm audit` 本轮执行环境 registry 策略 403 未复核，不宣称 0 vulnerabilities 为本轮实测。

## 5. 2026-12-24 P1 剩余项轮（Pi 探针建议 + 并发/重连）

- 新增 `tests/p1-remaining.test.ts` 9 用例；全量 21 文件 / 196 用例通过，eval gate 23/23，build 通过。`npm audit` 本轮本地 registry 策略 403 未复核，不宣称 0 vulnerabilities 为本轮本地实测（上一轮 CI runner 已实测通过）。
- 口径：Pi 建议链路用 scripted fake bridge 验证，未接真实模型；并发/重连为服务端集成测试，非浏览器 E2E。真实数据、真实准确率、生产部署仍按用户要求暂缓。

## 6. 2026-12-24 低危三项 + 更多探针类型轮

- 低危三项：`/api/health` 未认证只返回最小健康信息（ok/status/serverNow），policyId/Pi 摘要等详情需带凭据（demo 默认账号回落不算认证）；`createCase` owner 由服务端从登录 Principal 派生，请求 schema strict 拒绝客户端自报 owner/ownerName，前端建案表单负责人改为只读展示当前账号；demo reset 仅 quality_lead 可触发（其他角色 403，生产/SSO 仍 404 禁用），bootstrap 新增 `demoResetAllowed` 供 UI 显隐。
- 新增三类只读探针（`src/server/demo-tools.ts`，与 SPI 一起注册为 `DEMO_PROBE_TOOLS`，Source Hub 网关白名单同步）：`xray.inspect_joints`（检验记录，S4、需范围确认，SMT 03 夹具）、`lab.cross_section`（QMS，S4、需范围确认，SMT 03 / 组装 01 夹具）、`equipment.query_logs`（SPC，S1/S4，RF-03 夹具）。参数 schema strict，未覆盖产线/设备 fail-closed 返回 error 不套用夹具；只报原始夹具值，空洞率/IMC/裂纹判定阈值标注待专家确认，不下合格结论；证据 limitations 标注合成夹具替代证据。Pi `probeSuggestions` 白名单自动覆盖新工具，通用探针支持 toolId+params 形式执行，6M1E 模板引用新探针（假设条数与默认 nextSteps 数量不变）。
- 新增 `tests/low-risk-and-probes.test.ts` 10 用例；全量 22 文件 / 206 用例通过，eval gate 23/23，build 通过。`npm audit` 本地 registry 策略 403 未复核（CI runner 实测）。真实数据、真实准确率、生产部署仍暂缓；新探针为合成夹具替代证据，不证明真实产线效果。

## 7. 2026-12-24 深挖 bug 轮（并发 / 幂等 / 畸形输入）

- 工作流层 per-case 可重入互斥（AsyncLocalStorage）：写命令串行化，meta 快照读-改-写不并发交错。修复并发不同探针步骤状态被旧 meta 覆盖丢失、并发同一步骤重复登记事实；Pi 结尾 meta 段与 expireDue meta 段同样进锁，Pi 运行本身不持锁。
- 建案全局串行分配 caseId：并发建案（不同幂等键）不再撞号 409 CASE_EXISTS。
- 幂等 in-flight 校验请求哈希：同 key 不同请求体并发提交返回 409 IDEMPOTENCY_CONFLICT，不再静默返回第一个结果（建案与审批决定均覆盖）。
- 非对象 JSON body（null/数组/字符串）统一 400 VALIDATION_FAILED，不再打成 500；Idempotency-Key 上限 200 字符。
- 边界上限补齐：建案字段、假设 missingEvidence/toolIds、测量字段、scope 数组与 summary/units 均设上限。
- 新增 `tests/bug-hunt.test.ts` 8 用例；全量 23 文件 / 214 用例通过，eval gate 23/23，build 通过。`npm audit` 本地 registry 策略 403 未复核（CI runner 实测）。
