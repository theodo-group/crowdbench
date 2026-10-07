# Base: Node + git + Claude Code. With --sandbox docker, each untrusted command (setup, agent, evaluators) runs in a container of this image.
FROM node:22.14.0-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system safe.directory '*'
ARG CLAUDE_CODE_VERSION=2.1.283
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force
# Claude Code refuses bypassPermissions as root outside a declared sandbox; we run as node anyway.
ENV IS_SANDBOX=1 DISABLE_AUTOUPDATER=1 CROWDBENCH_REGISTRY_DIR=/registry CROWDBENCH_IN_CONTAINER=1
WORKDIR /app

# Dev: source is bind-mounted, deps live in the image.
FROM base AS dev
COPY package.json package-lock.json* ./
RUN npm install
RUN chown -R node:node /app
USER node

FROM base AS build
COPY package.json package-lock.json* ./
RUN npm install
COPY . .
RUN npm run build && npm prune --omit=dev

# Dashboard: `serve` only, no git or Claude Code. The registry deploys it with its data in /registry.
FROM node:22.14.0-bookworm-slim AS dashboard
ENV CROWDBENCH_IN_CONTAINER=1 CROWDBENCH_REGISTRY_DIR=/registry
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard ./dashboard
# The registry's CI also runs `site` from this image to build the public page.
COPY --from=build /app/site ./site
USER node
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["serve"]

# Runtime: the CLI used by bin/crowd.
FROM base AS runtime
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard ./dashboard
COPY --from=build /app/site ./site
USER node
WORKDIR /project
ENTRYPOINT ["node", "/app/dist/cli.js"]
