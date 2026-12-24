# syntax=docker/dockerfile:1
FROM node:26-alpine

LABEL org.opencontainers.image.title="abs-autoconverter" \
      org.opencontainers.image.description="Automatically convert Audiobookshelf books to single-file m4b" \
      org.opencontainers.image.source="https://github.com/upmcplanetracker/docker-absautoconverter"

ENV NODE_ENV=production
WORKDIR /app

# Pull the fixed busybox (CVE-2026-124747) ahead of the base image's rebuild.
RUN apk upgrade --no-cache

# Install production dependencies, then remove the package managers: nothing
# runs them at runtime, and they are the usual source of image-scanner
# findings. `rm -f`/`-rf` so a base image without one of them still builds.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* /root/.npm \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

# LICENSE: MIT requires the notice to ship with every copy
COPY index.js healthcheck.js LICENSE ./
COPY src ./src

# /data holds FAILURE_PERSIST_PATH, SCAN_CACHE_PATH and CONVERSION_LOG_PATH when mounted
RUN mkdir -p /data && chown node:node /data
USER node

# index.js handles SIGTERM: it waits up to 20s for a running cycle, so give
# the container at least 30s to stop (compose stop_grace_period, Quadlet StopTimeout)
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 CMD ["node", "/app/healthcheck.js"]

ENTRYPOINT ["node", "/app/index.js"]
