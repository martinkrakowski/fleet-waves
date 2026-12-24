# syntax=docker/dockerfile:1.7
#
# One image for staging, built by build-image.yml. The web container runs
# `next start`; the API container runs the Nitro bundle.

# Both stages name the multi-platform index digest of the tag, read from the registry on 2026-12-24.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN yarn install --immutable
# The web build cache is not needed to serve, so it does not ship.
RUN yarn turbo build --filter=@fleet/web --filter=@fleet/api
RUN rm -rf apps/web/.next/cache

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
# The runtime runs `node` only. npm/npx (and their bundled dependencies) are not needed and are removed so the
# image scan covers only what the service ships.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production
# The application is read-only for the serving user, except the web cache that `next start` writes and
# the default installation folder that a setup write writes.
COPY --from=build /app /app
RUN install -d -o node -g node apps/web/.next/cache installation
USER node
CMD ["node", "apps/api/.output/server/index.mjs"]
