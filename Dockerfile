# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    pkg-config \
    libtool \
    autoconf \
    automake \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
COPY drizzle ./drizzle
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && apt-get purge -y --auto-remove curl \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /usr/sbin/nologin abel \
    && mkdir -p /app/data /music \
    && chown -R abel:abel /app /music

COPY --from=builder --chown=abel:abel /app/package.json ./package.json
COPY --from=builder --chown=abel:abel /app/node_modules ./node_modules
COPY --from=builder --chown=abel:abel /app/dist ./dist
COPY --from=builder --chown=abel:abel /app/drizzle ./drizzle

USER abel

ENV NODE_ENV=production \
    DB_PATH=/app/data/abel.db \
    MUSIC_DIRS=/music \
    FFMPEG_PATH=ffmpeg \
    YTDLP_PATH=yt-dlp \
    YTDLP_JS_RUNTIME=node

CMD ["node", "dist/main.js"]
