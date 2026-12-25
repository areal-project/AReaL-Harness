FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
    && mkdir -p /data && chown 1000:1000 /data && chmod 0700 /data
COPY src/ ./src/
COPY deploy/healthcheck.mjs ./deploy/healthcheck.mjs
COPY deploy/licenses/ ./licenses/
USER 1000:1000
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "src/cli.mjs"]
CMD ["serve", "--config", "/config/relay.json"]
