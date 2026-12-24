# 策略快照目录

请将经质量 / 工艺 / 业务审核的 `policy.json`（`RunPolicySnapshot` JSON）放在本目录。
`docker-compose.yml` 会把本目录只读挂载到 API 容器的 `/etc/qualisleuth`，并通过
`QUALISLEUTH_POLICY_FILE=/etc/qualisleuth/policy.json` 加载与校验。

- 不要在此目录提交未经审核的演示策略或任何密钥。
- 缺失或非法策略文件时，生产 API 会 fail-fast 拒绝启动（P0-1）。
