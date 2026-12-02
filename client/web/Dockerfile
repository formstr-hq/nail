# Builds the merged mailstr.app frontend (prerendered landing + mail app) and,
# on container run, copies the static dist to /output (bind-mount the directory
# your nginx serves).
#
# There is no deployment config in the image. On start, the runtime stage writes
# config.js from the container environment (same names, read at run time):
#   VITE_API_BASE_URL   formstr-backend origin
#   VITE_WS_BASE_URL    formstr-backend websocket origin
#   VITE_API_CANONICAL_BASE_URL  origin the mail app signs into NIP-98 `u` tags
#   VITE_MAIL_DOMAIN    address domain
#   VITE_MAILS_URL      where the mail UI lives
#   VITE_BRIDGE_DOMAIN  outbound bridge domain
#   VITE_PGP_KEYSERVER  optional VKS keyserver
#
# The ARGs below exist only as local/dev build defaults; CI must not pass
# deployment values. Runtime env always wins.

# Build context is the REPO ROOT, not client/web — the app imports the shared
# wire protocol from nostr-bridge, which must therefore be inside the context.
# docker-compose.yml sets `context: .` with `dockerfile: client/web/Dockerfile`.

FROM node:24-alpine AS builder

WORKDIR /app

RUN corepack enable
RUN corepack prepare pnpm@10.15.0 --activate

# Workspace root: the lockfile owns dependency resolution for the whole
# workspace, so it must be in place before the filtered install.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY client/package.json client/
COPY client/web/package.json client/web/
RUN pnpm install --frozen-lockfile --filter mailstr-web

COPY client/web/ client/web/
# storeBundle.test.ts type-imports this post-build guard, so `tsc -b` needs it.
COPY client/scripts/ client/scripts/

# Must land at /app/nostr-bridge so that ../../nostr-bridge/src/protocol
# resolves from the client/web working directory, matching the vite + tsconfig
# aliases (client/web → ../.. is /app).
COPY nostr-bridge/src/protocol/ /app/nostr-bridge/src/protocol/

# The protocol sources import nostr-tools (and their .test.ts files import
# vitest). They sit outside the workspace project, so TypeScript's upward
# node_modules lookup never reaches client/web/node_modules. Point it there so
# these already-installed web deps resolve during `tsc -b`.
RUN ln -s /app/client/web/node_modules /app/nostr-bridge/node_modules

ARG VITE_API_BASE_URL
ARG VITE_WS_BASE_URL
ARG VITE_API_CANONICAL_BASE_URL
ARG VITE_MAIL_DOMAIN
ARG VITE_MAILS_URL
ARG VITE_BRIDGE_DOMAIN
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL} \
    VITE_WS_BASE_URL=${VITE_WS_BASE_URL} \
    VITE_API_CANONICAL_BASE_URL=${VITE_API_CANONICAL_BASE_URL} \
    VITE_MAIL_DOMAIN=${VITE_MAIL_DOMAIN} \
    VITE_MAILS_URL=${VITE_MAILS_URL} \
    VITE_BRIDGE_DOMAIN=${VITE_BRIDGE_DOMAIN}

RUN cd client/web && pnpm run build

# ── Runtime stage: inject env-derived config, then publish the nginx dir ──────
FROM alpine:latest

COPY --from=builder /app/client/web/dist /build-output
COPY client/web/docker-runtime-config.sh /usr/local/bin/docker-runtime-config
RUN chmod 0755 /usr/local/bin/docker-runtime-config

# Generate config.js before copying so a stale placeholder never ships.
CMD ["sh", "-c", "docker-runtime-config /build-output/config.js && mkdir -p /output && cp -rT /build-output /output && echo 'Deployed web dist to /output'"]