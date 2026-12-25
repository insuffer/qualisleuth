# QualiSleuth · 质量异常调查 Agent

[![CI](https://github.com/insuffer/qualisleuth/actions/workflows/ci.yml/badge.svg)](https://github.com/insuffer/qualisleuth/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)


面向制造质量异常的调查 Agent 工作台：把一次异常调查从自由对话升级为 **S0–S7 显式状态机 + 假设账本 + 证据链 + 人审门禁 + 可回放 Trace**，每一步结论都有证据、可审计、可恢复。

**在线演示：https://lyocearn.top/qualisleuth/**（演示模式，合成数据，无需登录）

![主案件调查工作台](docs/assets/workbench.png)

## 核心能力

- **S0–S7 状态机**：范围审批 → 假设检验 → 根因四眼确认 → 措施审批 → 8D 签核结案，退回 / 重提、超时 fail-closed、未定位与跨数据范围拒绝都有明确语义。
- **假设账本与证据链**：假设、证据、审批对象哈希绑定，证据去重（`dedupeKey`），结论不绑定证据不生效。
- **Trace 作为事实来源**：JSONL 哈希链 Trace 存储，案件状态由 Trace 投影生成；服务重启可完整恢复调查历史、工具调用与审批记录，SSE 重连去重保序。
- **探针取证 fail-closed**：只读探针（X 光关节检查、实验室截面、设备日志、批次追溯等）经 Host 结构化校验后才写入下一步计划；未覆盖场景返回 error / partial，不套用其他产线数据，不自动变更假设。
- **权限与并发治理**：工作流命令统一 scope + 角色鉴权，空数据范围默认拒绝；并发审批单赢家（200/409）、幂等键同键异体 409、案件级互斥避免快照覆盖。
- **评测门**：23 例合成评测集接入 CI（`npm run eval:gate`，23/23），214 项 Vitest 用例覆盖核心、API 与安全回归。

## 快速开始

环境要求：Node.js `^20.19.0` 或 `>=22.12.0`，npm ≥ 10。

```bash
npm install
npm run dev:all
# Host API → http://127.0.0.1:8787
# Web      → http://127.0.0.1:5173/
```

常用脚本：

```bash
npm run server      # 仅 Host API（Hono REST + SSE + SQLite + Trace）
npm run dev         # 仅 Web（Vite，/api 代理到 8787）
npm run typecheck   # 核心 + Web 类型检查
npm test            # Vitest（23 个文件 / 214 个用例）
npm run eval:gate   # 合成评测门
npm run build       # 核心类型检查 + Web 生产构建
npm run ci          # typecheck + test + eval:gate + build + npm audit
```

生产部署见 [deploy/README.md](deploy/README.md) 与 [.env.production.example](.env.production.example)：生产模式强制 SSO（RS256/ES256 + JWKS）、审核过的策略快照与真实 Source Hub，缺一拒绝启动。

## 架构概览

```
web/ (React + TS) ──REST/SSE──▶ src/server/ (Hono Host API)
                                   │  服务端权威投影（SQLite）
                                   ├─ src/quality/  S0–S7 状态机 · 假设账本 · Harness 控制环
                                   ├─ Trace Store   JSONL 哈希链，事实来源
                                   ├─ Tool Proxy    只读探针，权限与策略拦截
                                   └─ Source Hub    demo 合成夹具 / http 真实接入
shared/  前后端共享契约（SCHEMA_VERSION=2）
```

设计文档：[产品设计](docs/01-product-design.md) · [架构](docs/02-architecture.md) · [API 与数据模型](docs/04-api-and-data-model.md) · [目标架构设计](docs/质量异常调查Agent-Harness整合设计.md) · [完整实现记录](docs/12-implementation-notes.md)

## 目录结构

```
├── web/          React 工作台前端
├── src/
│   ├── server/   Host API（Hono REST + SSE + SQLite 投影）
│   ├── quality/  状态机、假设账本、Trace、Harness
│   └── evaluation/ 评测门
├── shared/       前后端共享契约
├── container/    Agent runner 容器侧代码
├── tests/        Vitest 测试
├── docs/         设计、架构、验收与实现记录
└── deploy/       部署配置（nginx / 策略 / 备份）
```

## 诚实边界

- 演示与评测数据均为**合成数据**；合成 fixture 明确标注为替代证据，只证明确定性规则在夹具上的行为，不宣称真实准确率。
- **真实模型未接通**：Pi Runtime 探针建议目前走 scripted fake bridge，真实模型质量未证明；接入点与 fail-closed 校验已就绪。
- 探针阈值**待专家确认**；真实专家双盲标注、真实 MES/SPC/QMS 联调列入升级路径，见 [docs/10-resource-constrained-acceptance.md](docs/10-resource-constrained-acceptance.md)。
- 测试为服务端集成测试，不是浏览器 E2E。

## License

[MIT](LICENSE) © 2026 Lyo
