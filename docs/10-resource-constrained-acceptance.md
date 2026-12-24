# 10 · 个人项目资源约束下的重排与验收边界（2026-12-24）

> 背景：这是个人项目，没有企业用户、没有授权的真实生产数据、没有标注团队。原先 P0-2 / P0-5 被写成“阻塞全部工作”的企业标准，不符合当前可获得的资源。
> 本文件按「能获得的资源」重排：P0-2 / P0-5 使用降级替代方案补齐可验证部分；真实企业数据与生产验收不伪装，改为**升级路径**。
> 证据等级只使用四档：**真实证据 / 二手证据 / 替代证据 / 确实缺失**。

## 1. 重排结论一览

| 编号 | 原问题 | 现在怎么做（降级替代） | 证据等级 | 当前状态 | 结论边界（成立 / 必须收窄） | 升级路径（有真实用户 / 合同后） |
| --- | --- | --- | --- | --- | --- | --- |
| P0-1 | 生产默认演示策略 / DemoSourceHub | 已完成：生产强制外部策略文件 + HTTP Source Hub；仍保留合成夹具仅用于开发/演示 | 真实证据（自动化测试 + 临时生产实例启动）/ 替代证据（源数据本身为夹具） | 已修复并验证 | 成立：生产配置缺外部策略 / 缺 HTTP Source Hub 会 fail-fast；收窄：未接入企业真实 Source Hub，不等于生产数据链路已验收 | 企业提供真实 Source Hub / 策略审核流程后，用真实端点替换并做联调验收 |
| P0-2 | 真实数据源与领域探针未接通 | 新增**合成夹具 Source Hub**（按产线 / 症状返回对应夹具；未覆盖返回 error / partial；每条标注“合成夹具数据（替代证据）”）；非 SMT 案件改用 `mes.query_lots` 批次追溯 + 参考案例通用探针；移除“任意产线固定 118μm”“未命中硬编码 KB-0142/KB-0207” | **替代证据**（合成夹具执行 + 自动化测试）；**二手证据**（公开 8D / IPC-7525 / SPI 一般原则，仅作方向参考） | **已补齐降级替代（非真实企业接入）** | 成立：SMT / 机加 / 组装已登记夹具上的探针与 fail-closed 行为可测试；收窄：夹具阈值与样例不是真实产线数据，不能声称真实根因正确率、跨行业覆盖或真实 MES/SPC 联调 | 企业提供 Source Hub / MES / SPC / QMS / 知识库接口与沙箱、字段字典、脱敏样例、领域专家确认的探针阈值与 MSA 记录后，替换 `DemoSourceHub` 并做真实 HTTP / 鉴权 / 数据契约验收 |
| P0-3 | Trace 与 workflow_meta / report_versions 不一致 | 已完成：`workflow_meta_updated` 快照 + `report_drafted.content`，SQLite 可从 Trace 重建 | 真实证据（删除 SQLite 重建测试） | 已修复并验证 | 成立：Trace 中存在快照 / 报告正文时，删除 SQLite 可恢复时间线、下一步、actionPlan、已签核报告；收窄：旧 Trace 若没有新字段，缺失正文无法凭空恢复；静态演示只读案件不在 Trace | 若未来接入历史系统，补充旧 Trace 迁移 / 兼容工具并核对真实数据 |
| P0-4 | SSO 会话仅内存、state 固定回退 | 已完成：`sso_sessions` SQLite 共享会话 + 生产 OIDC 强制 ≥32 字节 state secret + 移除硬编码回退 | 真实证据（跨实例 A/B/C 会话 + TTL 清理 + 配置守卫测试） | 已修复并验证 | 成立：多实例共享 SQLite 时会话可跨实例 / 重启读取；收窄：未与真实 QualiRoot IdP 联调，真实 claims / 租户数据范围规则待验证 | 企业注册真实 IdP 客户端、提供 JWKS / issuer / audience / 密钥轮换流程与测试租户后联调 |
| P0-5 | 无真实评测集与上线验收指标 | 新增**可执行替代评测集**：`src/evaluation/synthetic-eval-set.json`（23 条合成夹具，覆盖 Gold / Bad / Ambiguous / Tool failure / Injection）+ `src/evaluation/evaluator.ts` 实时调用生产状态机 / 根因准入 / 炉温策略 / Evidence 规则；`GET /api/quality/evaluation` 与评测页改为实时结果，删除静态 96% 等示例数字；标注为单人标注 + AI 模型第二标注（非独立专家） | **替代证据**（合成夹具 + 单人 / 同源模型复核）；评测方法论限制参考**二手证据**；真实企业效果**确实缺失** | **已补齐降级替代（非真实准确率）** | 成立：23 条合成夹具在当前生产规则下实时通过（规则回归基线）；页面明确标注替代证据/不能证明真实准确率；收窄：不能声称真实根因准确率、误报率、效率提升、LLM 在线效果或上线验收阈值 | 企业质量专家按盲法独立标注真实脱敏案例（双人标注 + 仲裁），冻结时间切分，建立 Gold / Bad / Ambiguous / Tool failure / Injection 金标与上线阈值；模型第二标注仅作辅助 |
| P0-6 | Docker / TLS / WAF / 监控 / 灾备未验证 | 保留单机 Compose / Nginx TLS 限流 / 备份脚本；本机验证备份 + 恢复副本；Docker / TLS / WAF / 监控 / 目标 RESTORE 演练列为升级路径，不阻塞代码闭环 | **真实证据**（本机 Node 24 备份脚本执行 + 恢复服务读取）；**确实缺失**（Docker 构建、TLS 握手、WAF、监控、目标灾备演练） | 本地可验证部分已完成；目标环境项见升级路径 | 成立：备份脚本对当前 SQLite + Trace 可生成一致性快照并校验；收窄：未执行 `docker build` / Compose / TLS / WAF / 监控，不能宣称生产部署验收 | 取得 Docker 主机 / 企业证书 / WAF 规则 / 监控告警后端 / RPO-RTO 与演练窗口后，按 `deploy/README.md` 实测并记录 |

## 2. 证据等级说明

- **真实证据**：本地真实运行、自动化测试或真实命令输出（例如 `npm run ci`、删除 SQLite 重建测试、备份脚本执行）。只对本地可复现范围成立。
- **二手证据**：公开标准 / 官方文档 / 公开文章的一般原则，未获取企业授权数据，也不替代标准原文购买或企业专家确认。
  - ASQ 8D 概览：D2 用可量化术语定义问题、D4 根因应验证/证明而非模糊头脑风暴（https://asq.org/quality-resources/eight-disciplines-8d）。
  - IPC-7525 Stencil Design Guidelines 官方目录：焊膏印刷钢网设计指导；具体面积比等数值需以获得的标准原文为准（https://shop.ipc.org/ipc-7525/ipc-7525-standard-only/Revision-b/english）。
  - LLM-as-a-judge 局限：模型评审存在位置 / 冗长 / 自我偏好等偏差，需要人工校准与例外复核；本项目的“模型第二标注”是同源 AI 复核，**不是独立人工标注**（参考 https://aclanthology.org/2025.acl-long.779.pdf ）。
- **替代证据**：合成夹具、演示数据、单人标注 + AI 复核、本地脚本验证等，用来证明工程控制与规则行为，不用于证明真实业务效果。
- **确实缺失**：需要真实用户 / 企业合同 / 生产流量 / 标注团队才能获得，当前不能用替代物伪装。

## 3. 降级替代方案的实现与验证

### 3.1 P0-2：合成夹具 Source Hub + 通用探针

- `src/server/demo-tools.ts`：
  - 明确标注为合成夹具，所有成功结果 `limitations` 含 `合成夹具数据（替代证据），非真实企业记录`；
  - `spi.get_thickness` 仅覆盖 SMT 03 夹具，其它产线返回 `status: error`；`spc.get_profile` 仅覆盖 RF-03；`mes.query_lots` 覆盖 SMT 03 / 机加 02 / 组装 01，未覆盖产线返回 error；
  - `knowledge.search_similar` 按症状选择合成案例（泄漏 / 压接 / BGA 虚焊等），未覆盖返回 `partial` + 空命中，不硬编码 KB-0142 / KB-0207。
- `src/server/workflow-service.ts`：
  - 非 SMT 案件在 S3→S4 生成 `ns-def-mes`（`mes.query_lots` 批次追溯）+ `ns-def-history`（参考案例）通用模板探针，不套用 SPI / 炉温演示规则；
  - 相似案例未命中时不再硬编码案例编号、不提升假设置信度；命中时才关联参考证据。
- 自动化验证：`tests/server-api.test.ts` 新增 2 例（夹具覆盖/未覆盖 fail-closed；非 SMT 新案件 S0→S2→S3→S4 执行通用探针登记 Evidence）。

### 3.2 P0-5：可执行替代评测集与动态评测页

- 数据：`src/evaluation/synthetic-eval-set.json`（23 条，5 个类别：Gold 6 / Bad 6 / Ambiguous 4 / Tool failure 4 / Injection 3）。
  - 标注方式：`singleLabel` = 项目作者单人标注；`modelSecondLabel` = AI 助手复核（同源模型，非独立人工）；`agreement: true` 全部一致，但明确披露同源偏差。
  - `evidenceGrade: replacement_evidence`；`upgradePath` 明确真实专家标注与上线阈值路径。
- 执行器：`src/evaluation/evaluator.ts` 实时调用 `validateStageTransition` / `evaluateRootCauseEligibility` / `evaluateOvenRetest` / `buildEvidenceRecord`；每次请求重新计算，不存静态百分比。
- API / 页面：`GET /api/quality/evaluation`；`web/src/pages/EvaluationPage.tsx` 读取实时结果，显示通过/失败、类别、用例明细、标注限制和升级路径；线上观测明确标“确实缺失”。
- 自动化验证：`tests/server-api.test.ts` 断言 API 返回替代证据等级、23 条用例、23 通过、Injection 隔离动作实际为 `observed` + 参考材料限制；页面通过 `npm run build` / `npm run typecheck`。
- 成立与收窄：
  - 成立：当前生产规则在 23 条合成夹具上全部符合预期，可作为规则回归基线；
  - 收窄：不是真实数据准确率，不证明模型能力、真实产线根因正确率、误报率或上线阈值。

### 3.3 P0-6：本地可验证部分与确实缺失

- 已验证：`deploy/backup/backup.mjs` 在本机 Node 24 对临时 SQLite + `trace.jsonl` 执行成功，`integrity: ok`、24 案件、96 Trace 行；备份复制到新数据目录后启动服务恢复 `cases=24,lastSeq=96`。
- 确实缺失：本机 `Get-Command docker` = 0，无法执行 Docker build / Compose up / TLS 握手 / WAF / Prometheus 等监控 / 真实灾备演练；这些不再作为当前 P0 阻塞项，列入升级路径。

## 4. 升级路径（将来有真实用户 / 合同后）

1. **真实数据源（P0-2 升级）**：由企业提供 MES / SPC / QMS / 知识库 / Source Hub 的测试环境、鉴权、接口契约、字段字典与脱敏样例；将 `HttpSourceHub` 指向真实网关，保留合成夹具为本地回归；由工艺 / 质量专家确认炉温、SPI 等阈值并留存 MSA / 标定记录。
2. **真实评测（P0-5 升级）**：与企业质量专家制定标注规范；真实脱敏案件按 Gold / Bad / Ambiguous / Tool failure / Injection 分层，双人独立标注 + 仲裁，冻结时间切分与版本；将评测集接入 CI Gate，并以真实线上指标建立基线；模型第二标注仅作辅助与偏差检查。
3. **真实部署（P0-6 升级）**：在目标 Docker 主机执行 `deploy/README.md` 的 Compose / TLS / WAF 接入 / 监控告警配置 / 备份恢复演练，记录实际 RPO / RTO 与责任人；生产密钥由密钥管理 / secrets 注入。
4. **真实 IdP（P0-4 升级）**：注册真实 QualiRoot / 企业 OIDC 客户端，验证 JWKS 轮换、iss / aud / 角色 / dataScope claims 与多实例 SQLite / 会话策略。

## 5. 当前自动化基线

- `npm run ci`：**19 个测试文件 / 178 个用例通过**，核心 + Web 构建通过，`npm audit --audit-level=high` 0 vulnerabilities。
- 相关新增测试位于 `tests/server-api.test.ts`（P0-2 2 例 + P0-5 1 例）；`npm run typecheck` 核心 + Web 通过。
