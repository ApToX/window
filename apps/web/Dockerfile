# Built from the repository root: docker build -f apps/web/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /repo
# Only the manifests go in before the install, so a source edit keeps the cached dependency layer.
# The lockfile spans every workspace, so all their manifests must be present for npm ci.
COPY package.json package-lock.json ./
COPY libs/contracts/package.json libs/contracts/package.json
COPY libs/database/package.json libs/database/package.json
COPY libs/messaging/package.json libs/messaging/package.json
COPY services/api-gateway/package.json services/api-gateway/package.json
COPY services/hash-analyzer/package.json services/hash-analyzer/package.json
COPY services/state-manager/package.json services/state-manager/package.json
COPY services/tcp-commander/package.json services/tcp-commander/package.json
COPY apps/web/package.json apps/web/package.json
COPY e2e/package.json e2e/package.json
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
