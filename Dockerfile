# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build -w @kyoorouter/dashboard && npm run build -w @kyoorouter/api

FROM node:24-bookworm-slim AS runtime
ARG KYOO_VERSION=0.1.0
LABEL org.opencontainers.image.title="KyooRouter" \
      org.opencontainers.image.description="Self-hosted AI Router gateway" \
      org.opencontainers.image.version="${KYOO_VERSION}" \
      org.opencontainers.image.licenses="GPL-2.0-only"
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/dashboard/dist ./apps/dashboard/dist

RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/index.js"]
