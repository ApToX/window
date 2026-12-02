# syntax=docker/dockerfile:1
# Built from the repository root: docker build -f apps/web/Dockerfile .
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
# A lockfile written on another OS lacks Vite's native Linux binaries (npm/cli#4828),
# so the ones matching this image are installed explicitly. Versions are read by file path,
# since a package's "exports" may hide its package.json.
RUN npm pkg delete scripts.postinstall && npm ci && ARCH="$(node -p process.arch)" && npm install --no-save --ignore-scripts \
  "@rolldown/binding-linux-${ARCH}-musl@$(node -p "require('./node_modules/rolldown/package.json').version")" \
  "lightningcss-linux-${ARCH}-musl@$(node -p "require('./node_modules/lightningcss/package.json').version")"
COPY tsconfig.base.json ./
COPY libs libs
RUN npm run build:libs
COPY apps/web apps/web
RUN npm run build -w @window/web

FROM nginx:1.29-alpine
# The entrypoint puts the container's DNS server in NGINX_LOCAL_RESOLVERS and renders the template.
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY apps/web/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
