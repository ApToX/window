# syntax=docker/dockerfile:1
# One image recipe for every backend service: docker build --build-arg SERVICE=state-manager .
ARG NODE_VERSION=24-alpine

FROM node:${NODE_VERSION} AS build
WORKDIR /repo
# Only the manifests go in before the install, so a source edit keeps the cached dependency layer.
# The lockfile spans every workspace, so all their manifests must be present for npm ci;
# the globs mirror `workspaces` in the root package.json.
COPY --parents package.json package-lock.json \
  apps/*/package.json services/*/package.json libs/*/package.json \
  e2e/package.json load/package.json ./
# The root `postinstall` builds the libs, whose sources are not here yet, so it is dropped from
# this stage's copy; the dependencies' own install scripts still run. The libs are built below.
RUN npm pkg delete scripts.postinstall && npm ci
COPY tsconfig.base.json ./
COPY libs libs
RUN npm run build:libs
ARG SERVICE
COPY services/${SERVICE} services/${SERVICE}
RUN npm run build -w services/${SERVICE} && npm prune --omit=dev --ignore-scripts

FROM node:${NODE_VERSION}
ARG SERVICE
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/libs libs
COPY --from=build /repo/services/${SERVICE} services/${SERVICE}
WORKDIR /repo/services/${SERVICE}
USER node
CMD ["node", "dist/main.js"]
