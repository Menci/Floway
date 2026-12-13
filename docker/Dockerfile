# syntax=docker/dockerfile:1

ARG NODE_VERSION=26.15.0

# The web bundle is platform-independent, so this stage starts from a native
# Node image for BUILDPLATFORM rather than emulating the target architecture.
# https://github.com/docker/docs/blob/cf508182bf559e87e89dfa67052941b092439aea/_vendor/github.com/moby/buildkit/frontend/dockerfile/docs/reference.md#L648-L654
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS web-build
WORKDIR /app

# Node.js 25+ no longer distributes Corepack, so install the pinned
# packageManager directly.
# https://github.com/nodejs/node/blob/d818f1a89471e73fe9d139b743784b7a9d24224c/doc/changelogs/CHANGELOG_V25.md#L1363
COPY package.json ./
RUN set -eu; \
    pm="$(node -p "require('./package.json').packageManager.split('+')[0]")"; \
    npm install -g --no-audit --no-fund "$pm"

COPY pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches ./patches
COPY libs ./libs
COPY upstreams ./upstreams
COPY gateway ./gateway
COPY web ./web

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @floway-dev/web...
RUN pnpm run build:web

# Install only `@floway-dev/platform-node`'s production workspace closure so
# the server image excludes `web/*` dependencies, `tools/`, and devDependencies
# such as `wrangler -> miniflare -> sharp`.
# `--ignore-scripts` bypasses the root `prepare: husky` hook whose binary
# lives in devDependencies; nothing else in the tree needs an install
# script (sharp 0.33+ ships prebuilts through optional deps).
FROM node:${NODE_VERSION}-trixie-slim AS server
WORKDIR /app

COPY package.json ./
RUN set -eu; \
    pm="$(node -p "require('./package.json').packageManager.split('+')[0]")"; \
    npm install -g --no-audit --no-fund "$pm"; \
    npm cache clean --force

COPY pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches ./patches
COPY libs ./libs
COPY upstreams ./upstreams
COPY gateway ./gateway
COPY platforms/node ./platforms/node

RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @floway-dev/platform-node...
COPY --from=web-build /app/web/app/dist/client ./web/app/dist/client
# The former nginx dashboard image exposed the repository license at /LICENSE.
# Keep that public path while the Node static handler owns the web bundle.
COPY LICENSE ./web/app/dist/client/LICENSE

ENV NODE_ENV=production
ENV PORT=8788
ENV HOST=0.0.0.0
ENV FLOWAY_DB_PATH=/data/floway.db
ENV FLOWAY_FILES_DIR=/data/files

RUN mkdir -p /data/files

VOLUME ["/data"]
EXPOSE 8788

CMD ["pnpm", "--filter", "@floway-dev/platform-node", "run", "start:built"]
