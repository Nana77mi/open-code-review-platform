# syntax=docker/dockerfile:1.7

# ---- Stage 1: Build workspace (shared + server + web) ----
FROM node:22-bookworm-slim AS builder

WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/server/package.json apps/server/tsconfig.json ./apps/server/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/

RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY apps/server ./apps/server
COPY apps/web ./apps/web

RUN pnpm build
RUN pnpm --filter @review-platform/server --prod --legacy deploy /app/server

# ---- Stage 2: Production runtime on Ubuntu 24.04 LTS ----
FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web/dist \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Install Git (>= 2.43 on Ubuntu 24.04, satisfying Alibaba OCR >= 2.41), CA certs, tzdata, curl, gosu
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    tzdata \
    curl \
    gosu \
    openssh-client \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime \
    && echo $TZ > /etc/timezone \
    && useradd --system --create-home --home-dir /home/review --shell /usr/sbin/nologin review \
    && rm -rf /var/lib/apt/lists/*

# Copy Node.js 22 LTS runtime from official Node image (glibc compatible with Ubuntu 24.04)
COPY --from=builder /usr/local/bin/node /usr/local/bin/node
COPY --from=builder /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Install Alibaba OpenCodeReview (ocr) and OpenCode CLI (opencode)
RUN npm install -g @alibaba-group/open-code-review@1.14.9 \
    && (npm install -g opencode-ai@1.19.6 || true) \
    && npm cache clean --force \
    && git --version \
    && node -v \
    && ocr version

WORKDIR /app
COPY --from=builder /app/server /app/server
COPY --from=builder /workspace/apps/web/dist /app/web/dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data /certs \
    && chown -R review:review /app /data /home/review

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--no-warnings=ExperimentalWarning", "/app/server/dist/index.js"]
