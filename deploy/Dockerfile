FROM oven/bun:1.4.0 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.4.0 AS dev-dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

FROM node:26-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tesseract-ocr tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# The test suite, on the same node, ffmpeg and tesseract as the image. CI builds this target first.
FROM base AS test
COPY --from=dev-dependencies /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY connector ./connector
COPY viewer ./viewer
COPY test ./test
RUN npm test && npm run check:connector

FROM base
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# scripts/replay.mjs runs here against a recording, on the ffmpeg that decoded it live.
COPY scripts ./scripts
USER 10001:10001
ENV XBOX_BIND_HOST=0.0.0.0
EXPOSE 18744
STOPSIGNAL SIGTERM
CMD ["node", "src/xbox-receiver.mjs"]
