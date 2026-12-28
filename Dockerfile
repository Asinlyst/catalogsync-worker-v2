FROM node:22-alpine

WORKDIR /app
COPY package.json worker.mjs ./
COPY lib ./lib

ENV NODE_ENV=production \
    AUTO_UPDATE=1 \
    EDGE_BASE=https://api.catalogsync.xyz \
    DATA_DIR=/data \
    PORT=10000

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/health >/dev/null 2>&1 || exit 1

CMD ["node", "--max-old-space-size=320", "worker.mjs"]
