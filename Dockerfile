# Multi-stage build. Context: repository root.   docker build -t backstage .
# Node 24 for every stage: native modules (better-sqlite3) must match the runtime.
FROM node:24-trixie-slim AS packages
WORKDIR /app
COPY backstage/package.json backstage/yarn.lock backstage/backstage.json ./
COPY backstage/.yarnrc.yml ./
COPY backstage/.yarn ./.yarn
COPY backstage/packages packages
COPY backstage/plugins plugins
# Keep only package.json files so the dependency layer is cached until dependencies change.
RUN find packages plugins -mindepth 2 -maxdepth 2 \! -name package.json -exec rm -rf {} \+

FROM node:24-trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 g++ build-essential libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=packages /app .
RUN --mount=type=cache,target=/root/.cache/yarn yarn install --immutable
COPY backstage .
RUN yarn tsc && yarn build:backend

FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends libsqlite3-0 python3 g++ build-essential \
    && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/.yarn ./.yarn
COPY --from=build --chown=node:node /app/.yarnrc.yml /app/backstage.json ./
COPY --from=build --chown=node:node /app/yarn.lock /app/package.json /app/packages/backend/dist/skeleton.tar.gz ./
RUN tar xzf skeleton.tar.gz && rm skeleton.tar.gz
RUN --mount=type=cache,target=/home/node/.cache/yarn,uid=1000,gid=1000 yarn workspaces focus --all --production
COPY --from=build --chown=node:node /app/packages/backend/dist/bundle.tar.gz ./
RUN tar xzf bundle.tar.gz && rm bundle.tar.gz
COPY --chown=node:node backstage/app-config.yaml backstage/app-config.production.yaml ./
# Software templates referenced by app-config.production.yaml (./templates/...)
COPY --chown=node:node templates ./templates
EXPOSE 7007
CMD ["node", "packages/backend", "--config", "app-config.yaml", "--config", "app-config.production.yaml"]
