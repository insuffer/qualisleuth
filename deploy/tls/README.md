# TLS 证书目录

请将企业签发的证书放到本目录（不要提交到版本库）：

- `fullchain.pem`：完整证书链
- `privkey.pem`：私钥（权限 600，仅运维可读）

`docker-compose.yml` 会把本目录只读挂载到 Nginx 容器的 `/etc/nginx/tls`。
