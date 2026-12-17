# syntax=docker/dockerfile:1.7
ARG NODE_VERSION=26.14.0

FROM node:${NODE_VERSION}-slim AS toolchain
ENV CI=true \
    VP_NODE_MANAGER=no \
    VP_BIN_DIR=/opt/vite-plus/bin \
    VP_DATA_DIR=/opt/vite-plus \
    VP_CACHE_DIR=/root/.cache/vite-plus
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# The installer of .devcontainer/on-create.sh. A file, so a curl failure stops the build.
RUN curl -fsSL --retry 3 --max-time 120 https://vite.plus -o /tmp/vp-install.sh \
 && bash /tmp/vp-install.sh \
 && rm /tmp/vp-install.sh \
 && test -x "$VP_BIN_DIR/vp" \
 && ln -s "$VP_BIN_DIR/vp" /usr/local/bin/vp
WORKDIR /src
COPY . .

FROM toolchain AS web-build
ARG T3CODE_RELAY_URL=https://t3.jamesgornet.com
RUN --mount=type=cache,id=t3-pnpm-store,target=/root/.cache/pnpm \
    vp install --frozen-lockfile --filter=@t3tools/scripts... --filter=@t3tools/web...
ENV T3CODE_AUTH_PROVIDER=hub \
    VITE_T3CODE_AUTH_PROVIDER=hub \
    T3CODE_RELAY_URL=${T3CODE_RELAY_URL} \
    VITE_HOSTED_APP_URL=${T3CODE_RELAY_URL}
# Single origin: a baked VITE_HTTP_URL or VITE_WS_URL breaks every remote browser.
RUN test -z "${VITE_HTTP_URL:-}${VITE_WS_URL:-}" \
 && test ! -e .env && test ! -e .env.local \
 && vp run --filter @t3tools/web build \
 && test -f apps/web/dist/index.html

FROM toolchain AS hub-deps
RUN --mount=type=cache,id=t3-pnpm-store,target=/root/.cache/pnpm \
    vp install --frozen-lockfile --prod --filter=@t3tools/hub...

FROM node:${NODE_VERSION}-slim AS t3-hub
ENV NODE_ENV=production \
    HUB_PORT=8080 \
    HUB_WEB_DIST=/app/apps/web/dist
RUN groupadd --system --gid 10001 t3 \
 && useradd --system --uid 10001 --gid 10001 --no-create-home \
      --home-dir /nonexistent --shell /usr/sbin/nologin t3
WORKDIR /app
COPY --from=hub-deps /src/package.json /src/pnpm-workspace.yaml ./
COPY --from=hub-deps /src/node_modules ./node_modules
COPY --from=hub-deps /src/packages ./packages
COPY --from=hub-deps /src/infra/relay ./infra/relay
COPY --from=hub-deps /src/apps/hub ./apps/hub
COPY --from=web-build /src/apps/web/dist ./apps/web/dist
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "apps/hub/src/bin.ts"]
