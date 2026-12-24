# QualiSleuth 单机 Docker Compose 试点部署与灾备手册

> 状态：**部署资产已提供，但当前开发机无 Docker CLI / 无真实 TLS 证书与企业 IdP，尚未完成实际镜像构建、Compose 启动、备份恢复演练**。
> 本目录是试点部署清单与操作步骤；完成真实环境演练前，P0-6 不得标记为已验收。

## 1. 目录与职责

| 文件 | 用途 |
| --- | --- |
| `../docker-compose.yml` | 单机试点编排：API（生产守卫 + 数据卷）+ Nginx TLS 反代 + 运维备份容器 |
| `nginx/qualisleuth.conf` | TLS 终止、HTTP→HTTPS、按 IP 限流、登录收紧、SSE 关闭缓冲、代理安全头 |
| `backup/backup.mjs` | 使用 Node 24 内置 `node:sqlite` 的 `VACUUM INTO` 一致性备份 + Trace 复制与完整性校验 |
| `policy/` | 挂载到 API 容器 `/etc/qualisleuth/`；需放置经业务审核的 `policy.json`（RunPolicySnapshot） |
| `tls/` | 挂载到 Nginx `/etc/nginx/tls/`；需放置企业签发的 `fullchain.pem` 与 `privkey.pem`（不得入库） |

## 2. 上线前准备（缺一不可）

1. 复制 `.env.production.example` 为 `.env.production`，填入真实的：
   - `QUALISLEUTH_SSO_JWKS_URL` / `QUALISLEUTH_SSO_ISSUER` / `QUALISLEUTH_SSO_AUDIENCE`；
   - 如启用浏览器 OIDC 登录：`QUALISLEUTH_SSO_AUTHORIZE_URL`、`QUALISLEUTH_SSO_TOKEN_URL`、`QUALISLEUTH_SSO_CLIENT_ID`、`QUALISLEUTH_SSO_CLIENT_SECRET`（或仅 public client + 独立 state secret）；
   - **`QUALISLEUTH_SSO_STATE_SECRET`（至少 32 字节独立随机值）**，生产启用 OIDC 时启动守卫强制校验；
   - `SOURCE_HUB_MODE=http`、`SOURCE_HUB_BASE_URL`、`SOURCE_HUB_TOKEN`（真实企业 Source Hub 网关）；
   - 生产密钥通过部署平台 / Docker secrets / 外部密钥库注入，不写入镜像与仓库。
2. 将经质量 / 工艺 / 业务审核的 `RunPolicySnapshot` JSON 放到 `deploy/policy/policy.json`（可参考 `npm run` 生成策略草稿，但必须经人工审核并版本化）。
3. 将企业证书放到 `deploy/tls/fullchain.pem` 与 `deploy/tls/privkey.pem`（权限仅运维可读）。
4. **WAF**：本 Compose 不包含 ModSecurity/CRS 镜像或云 WAF 规则；试点上线前需在企业 WAF / 云 WAF 或经安全团队审核的 ModSecurity 入口后接入，并配置对 `/api/auth/*`、`/api/quality/*` 的规则与审计日志。
5. 监控告警：当前仅提供 `/api/health`、`/api/ready` 与结构化错误日志；需在目标环境接入企业监控（探针 `/api/ready` 5xx、容器重启、磁盘使用率、备份任务失败告警）。本目录不含 Prometheus/Grafana 配置，避免伪造未验证的监控栈。

## 3. 启动与核验（需在具备 Docker 的环境执行）

```bash
cp .env.production.example .env.production
# 按 §2 编辑 .env.production、deploy/policy/policy.json、deploy/tls/*
docker compose config            # 校验编排与环境变量（缺必填项时 API 启动会 fail-fast）
docker compose build api
docker compose up -d api nginx
docker compose ps
docker compose logs --tail=100 api nginx
curl -fsS https://<试点域名>/api/ready
curl -fsS https://<试点域名>/api/health
```

核验点：
- `api` 日志显示 `部署模式：production；认证：sso（JWKS...）；策略：<审核策略 ID>（外部文件）`、`Source Hub：http（...）`；
- `/api/ready` 返回 200 且 `ok: true`、`seeded: false`（空库不灌演示数据）；`/api/quality/demo/reset` 返回 404；
- HTTP 自动 308 到 HTTPS；TLS 证书链与 HSTS 正常；登录接口限流生效；
- `docker compose --profile ops run --rm backup` 输出 `{"ok":true,...}` 并生成 `qualisleuth-backups` 卷内备份目录。

## 4. 备份、恢复流程与 RPO/RTO

建议试点基线（**需业务确认，不是已达成指标**）：
- 备份频率：每日 1 次全量（host cron 或企业调度器执行 `docker compose --profile ops run --rm backup`）；
- 保留：14 天（`QUALISLEUTH_BACKUP_KEEP_DAYS`）；
- 建议目标（待演练确认）：RPO ≤ 24h、RTO ≤ 30min（单机试点；更高要求需外部对象存储 / 主备 / 多主机 Trace Writer）。

恢复步骤（必须先在隔离环境演练并记录实际耗时）：
1. `docker compose stop nginx api`；
2. 将最近一次备份目录中的 `qualisleuth.sqlite` 与 `trace.jsonl` 恢复到 `qualisleuth-data` 卷的 `/data`（先保存故障现场，禁止直接覆盖）；
3. 核对 API 配置文件仍指向同一数据库与 Trace；`docker compose up -d api nginx`；
4. 检查 `/api/ready`、bootstrap 案件数、审批数、报告导出与 Trace 校验（哈希链完整性）；
5. 若 SQLite 损坏但 `trace.jsonl` 完好，可只保留 Trace 启动：API 会从 Trace 重建案件投影、`workflow_meta_updated` 快照与报告版本（P0-3）。

## 5. 当前未验证项（诚实边界）

- 本环境 `docker` 命令不可用，**未执行** `docker build`、`docker compose config/up`、TLS 握手、Nginx 限流与备份卷挂载；
- 未接入真实 QualiRoot IdP、企业 Source Hub、企业 WAF、监控告警后端与外部备份存储；
- 已完成可离线验证的部分：`deploy/backup/backup.mjs` 可在本机 Node 24 对临时数据目录执行 SQLite `VACUUM INTO` + Trace 校验（见本轮汇报验证记录）。
