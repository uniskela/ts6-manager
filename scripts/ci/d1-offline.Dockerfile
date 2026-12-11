# Inputs are staged by the trusted builder and this recipe is run without networking.
ARG NODE_IMAGE=node@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a
FROM ${NODE_IMAGE} AS build
ENV CI=true npm_config_build_from_source=true npm_config_nodedir=/usr/local
COPY d1-inputs/pnpm /opt/pnpm
COPY d1-inputs/store /opt/store
WORKDIR /app/packages/discord-bridge
COPY packages/discord-bridge/package.json packages/discord-bridge/pnpm-lock.yaml packages/discord-bridge/.npmrc ./
RUN node /opt/pnpm/bin/pnpm.cjs install --offline --frozen-lockfile --ignore-workspace --store-dir /opt/store

COPY packages/backend/src/voice/tslib /app/packages/backend/src/voice/tslib
COPY packages/discord-bridge/tsconfig.json ./
COPY packages/discord-bridge/scripts ./scripts
COPY packages/discord-bridge/src ./src
COPY packages/discord-bridge/lab/docker-compose.private-beta.yml packages/discord-bridge/lab/docker-compose.private-pilot.yml ./lab/
COPY tsconfig.base.json /app/tsconfig.base.json
RUN node scripts/sync-tslib.mjs \
 && ./node_modules/.bin/tsc --noEmit \
 && node scripts/run-tests.mjs \
 && ./node_modules/.bin/tsx src/lab/smoke-deps.ts \
 && rm -rf evidence \
 && mkdir evidence

FROM ${NODE_IMAGE} AS runtime
ARG SOURCE_COMMIT
LABEL org.opencontainers.image.source="https://github.com/uniskela/ts6-manager" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}" \
      ts6.bridge.experimental="true" \
      ts6.bridge.public="false"
WORKDIR /app/packages/discord-bridge
COPY --from=build /app/packages/discord-bridge/node_modules ./node_modules
COPY --from=build /app/packages/discord-bridge/.vendor ./.vendor
COPY --from=build /app/packages/discord-bridge/src ./src
COPY --from=build /app/packages/discord-bridge/package.json /app/packages/discord-bridge/tsconfig.json ./
COPY --from=build /app/tsconfig.base.json /app/tsconfig.base.json
COPY --from=build --chown=node:node /app/packages/discord-bridge/evidence ./evidence
USER node
ENTRYPOINT ["./node_modules/.bin/tsx"]
CMD ["src/lab/smoke-deps.ts"]
