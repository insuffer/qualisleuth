# 11 · P1 进展（2026-12-24 起）

> 范围说明：本阶段按用户要求进入 P1；**暂不处理真实数据接入、真实准确率评测与生产部署**（这些保留在 `docs/10-resource-constrained-acceptance.md` 的升级路径）。
> 当前 P1 只做本地可复现、可自动化验证的控制面与评测/观测能力。

## 1. 已完成的 P1 切片

| P1 项 | 实现 | 文件 | 验证 |
| --- | --- | --- | --- |
| P1-1 6M1E 假设模板（按对象） | 在 SMT 5 条 / 通用 4 条基础上，新增**机加 / 压装 / 气密** 5 条（设备 / 来料 / 工艺方法 / 测量 / 环境）与**组装 / 压接 / 连接器** 5 条（设备 / 来料 / 作业方法 / 测量 / 人员）；全部初始为待验证假设，不编造支持 / 反证证据 | `src/server/hypothesis-templates.ts` | `tests/production.test.ts` 模板用例：类别、设备提示、缺失证据、通用回退断言 |
| P1-5 Trace 级评测执行器 | 新增 Trace 回放执行器：校验全局哈希链 / seq、逐案 `recoverCaseFromTrace` 折叠、输出工具轨迹 / 证据 / 审批 / 报告闭环指标与失败原因 | `src/evaluation/trace-evaluator.ts` | 通过 `runP1EvaluationGate` 在种子 Trace + 真实 SPI 探针 Trace 上运行；`tests/server-api.test.ts` P1 用例 |
| P1-6 CI Gate | 新增 `npm run eval:gate`：合成替代评测集 23/23 全部通过、固定 Trace 回放 3 案全部恢复且哈希链完整、工具 `tool_requested/tool_decision/tool_result` 轨迹非空、审批 / 证据闭环存在；可选 `QUALISLEUTH_TRACE_EVAL_PATH` 回放额外 JSONL Trace；已纳入 `npm run ci` | `src/evaluation/gate.ts`、`package.json` | `npm run eval:gate` 输出 `ok:true`；`npm run ci` 通过 |
| P1-7 线上观测埋点 | 新增服务端 Trace 实时聚合 `computeObservabilityMetrics` 与 `GET /api/quality/observability`：完成案件前置时间、首次假设耗时、阶段平均停留、缺失数据频率、源失败率、未定位率、人工退回 / 拒绝率、工具调用预算、证据 / 事实 / 审批计数；按 `Principal.dataScope` 过滤 | `src/server/observability.ts`、`src/server/workflow-service.ts`、`src/server/app.ts`、`web/src/api.ts` | `tests/server-api.test.ts` P1 观测用例：真实推进范围审批 + SPI 探针后返回 `traceBacked=3`、工具 / 证据 / 审批计数，QE 仅见 1 案；`EvaluationPage` 动态展示并标注“含演示 / 测试案件，不是真实生产流量” |

## 2. 当前仍属 P1 后续（未在本次切片内）

- **P1-2 / Pi 自主驱动力**：当前 Pi 调查接口可调用只读工具并回传结果，但 S4 的 `nextSteps` 仍由确定性模板 / 探针推进；尚未让 Pi 输出结构化探针建议并由 Harness 校验后写回状态机。更多 6M1E 探针类型（X-Ray / 切片 / 设备日志等）仍需扩展 ReadOnlyTools + SourceHub 夹具。
- **P1-3 多标签页 / 断网重连 E2E**：Web 已服务端投影 + SSE / hydrate；可继续补 Playwright 双标签并发审批与断线重连回归。
- **P1-4 真实专家评测集**：按用户要求暂不处理真实数据与真实准确率；当前仅保留合成替代评测集与升级路径。
- **P1-7 生产指标后端**：当前聚合基于当前服务端 Trace（含演示 / 验收 / 测试案件）；真实线上流量观测需后续接入真实运行环境（升级路径）。

## 3. 当前验证基线

```text
npm run ci
Test Files  20 passed (20)
Tests       187 passed (187)
eval:gate   ok:true
            synthetic: 23/23 passed (replacement_evidence)
            trace: 108 events / 3 cases / recovered 3 / failed 0 / hashChainValid true
                   toolMetrics: requested 1, decided 1, results 1, ok 1
built, found 0 vulnerabilities
```

> 证据等级：本页均为本地真实执行 / 自动化测试证据；合成替代评测 / 本地种子 Trace 不证明真实产线准确率、真实用户效果或生产部署验收。

## 4. 2026-12-24 独立审查修复轮

- 修复 as-pushed 仓库缺 `web/src/data/seed.ts`（`.gitignore` 未锚定 `data/` 误忽略源码；已从会话导出恢复原件，`data/`、`backups/` 锚定为根目录）。
- 工作流写命令统一鉴权（dataScope + qe/quality_supervisor/quality_lead 角色门）：笔记、假设、现场复测、探针、推进、继续调查、措施/范围审批发起与重提、Pi 调查、暂停/恢复；auditor 等只读角色与范围外账号写命令 403。维护端点（expire-due / sla/run / notifications/dispatch / maintenance/cleanup）同样角色门。
- `dataScopeSchema` 拒绝空范围（fail-closed）；`caseVisibleTo` 缓存缺失回查 DB、未知案件仅 allowAll 放行；生产 SSO 强制 issuer + audience；Cookie 畸形编码不抛 500。
- 数据源健康快照与数据源页标注「演示快照（非实时健康检查）」；SPI 探针结果缺 meanUm/cpk 时报错，不再用演示默认值登记证据。
- 新增 `tests/security-review.test.ts` 9 用例；全量 20 文件 / 187 用例通过，eval gate 23/23。`npm audit` 本轮执行环境 registry 策略 403 未复核，不宣称 0 vulnerabilities 为本轮实测。
