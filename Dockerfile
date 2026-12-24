# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
COPY web/package.json ./web/package.json
RUN npm ci

COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    QUALISLEUTH_DEPLOY_MODE=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    QUALISLEUTH_DATA_DIR=/data

WORKDIR /app

# Chromium + 中文字体用于服务端 PDF 导出；ca-certificates 用于 HTTPS JWKS / IdP / Source Hub。
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-noto-cjk ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system qualisleuth \
    && useradd --system --gid qualisleuth --home /app qualisleuth \
    && mkdir -p /data \
    && chown -R qualisleuth:qualisleuth /data

COPY --from=build --chown=qualisleuth:qualisleuth /app/package.json /app/package-lock.json ./
COPY --from=build --chown=qualisleuth:qualisleuth /app/node_modules ./node_modules
COPY --from=build --chown=qualisleuth:qualisleuth /app/shared ./shared
COPY --from=build --chown=qualisleuth:qualisleuth /app/src ./src
COPY --from=build --chown=qualisleuth:qualisleuth /app/container ./container
COPY --from=build --chown=qualisleuth:qualisleuth /app/deploy ./deploy
COPY --from=build --chown=qualisleuth:qualisleuth /app/web/package.json ./web/package.json
COPY --from=build --chown=qualisleuth:qualisleuth /app/web/dist ./web/dist

USER qualisleuth
EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/ready').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
