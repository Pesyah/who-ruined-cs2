FROM node:22.17.0-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY apps/services/anti-cheat apps/services/anti-cheat
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @who-ruined/contracts build && pnpm --filter @who-ruined/anti-cheat build

FROM node:22.17.0-bookworm-slim
WORKDIR /app
COPY --chown=node:node --from=build /app/node_modules/.pnpm /app/node_modules/.pnpm
COPY --chown=node:node --from=build /app/apps/services/anti-cheat /app/apps/services/anti-cheat
COPY --chown=node:node --from=build /app/packages/contracts /app/packages/contracts
USER node
CMD ["node", "apps/services/anti-cheat/dist/main.js"]
