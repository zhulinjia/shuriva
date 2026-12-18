FROM node:24.19.0-bookworm-slim AS dependencies
WORKDIR /app
ENV CI=true
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && npm install --global pnpm@12.14.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ patches/

FROM dependencies AS build
RUN pnpm install --frozen-lockfile
COPY index.html tsconfig.json tsconfig.app.json tsconfig.node.json vite.config.ts ./
COPY scripts/clean-server-output.mjs scripts/copy-server-assets.mjs ./scripts/
COPY public/ ./public/
COPY src/ ./src/
COPY shared/ ./shared/
COPY server/ ./server/
COPY types/ ./types/
RUN pnpm build:app

FROM dependencies AS production
RUN pnpm install --prod --frozen-lockfile

FROM node:24.19.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production SHURIVA_HOST=0.0.0.0 SHURIVA_PORT=3000 SHURIVA_DATA_DIR=/data/instance
RUN install -d -o node -g node -m 0700 /data /backups
COPY --from=production /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY package.json ./
COPY scripts/health.mjs ./scripts/health.mjs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=6s --start-period=20s --retries=3 CMD ["node", "scripts/health.mjs"]
CMD ["node", "dist-server/server/main.js"]
