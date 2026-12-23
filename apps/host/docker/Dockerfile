# The host (apps/host) in a container. It drives the box containers through the computer's Docker daemon (the mounted
# socket), so the image carries the docker CLI with its compose and buildx plugins. Built and started by
# `pnpm host:docker` (apps/host/scripts/docker-up.mjs) from the repository root.
FROM docker:29-cli AS docker

FROM node:24-bookworm-slim
# git: the memory directory is a git repository (apps/host/src/memory/git.ts).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
RUN npm install -g pnpm@11.25.0

WORKDIR /repo
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile \
  && pnpm --filter @mose/web build

ENV MOSE_STATE_DIR=/data MOSE_LISTEN=0.0.0.0 MOSE_PORT=8787 MOSE_CHATGPT_CALLBACK_HOST=0.0.0.0
EXPOSE 8787 1455
CMD ["node", "apps/host/src/main.ts"]
