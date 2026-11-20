# Match the container architecture without mounting the host's Docker binary.
FROM docker:28.5.2-cli AS docker-cli

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY apps/web/package.json apps/web/package.json
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS control
RUN apt-get update && apt-get install -y --no-install-recommends git git-lfs ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/autoship/repository-preparation /var/lib/autoship/brokers \
    && chown node:node /var/lib/autoship/repository-preparation /var/lib/autoship/brokers \
    && chmod 0700 /var/lib/autoship/brokers
ENV AUTOSHIP_REPOSITORY_TMP=/var/lib/autoship/repository-preparation
WORKDIR /app
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node sandbox ./sandbox
USER node
CMD ["node", "dist/apps/control/src/api.js"]

FROM nginx:1.28-alpine AS web
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/web /usr/share/nginx/html
