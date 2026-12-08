FROM golang:1.27.4-bookworm AS evidence-decoder
WORKDIR /src
COPY apps/core/worker/demo-evidence/go.mod apps/core/worker/demo-evidence/go.sum ./
RUN go mod download
COPY apps/core/worker/demo-evidence/*.go ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /wrc-demo-evidence .

FROM node:22.17.0-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec turbo run build --filter=@who-ruined/worker...

FROM node:22.17.0-bookworm-slim
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY --chown=node:node --from=build /app /app
COPY --from=evidence-decoder /wrc-demo-evidence /usr/local/bin/wrc-demo-evidence
USER node
CMD ["node", "apps/core/worker/dist/main.js"]
