# Built from the repository root: docker build -f apps/web/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY libs libs
COPY services services
COPY apps/web apps/web
COPY e2e/package.json e2e/package.json
# The lockfile spans every workspace, so all manifests must be present for npm ci.
# A lockfile written on another OS lacks Vite's native Linux binaries (npm/cli#4828),
# so the ones matching this image are installed explicitly. Versions are read by file path,
# since a package's "exports" may hide its package.json.
RUN npm ci && ARCH="$(node -p process.arch)" && npm install --no-save --ignore-scripts \
  "@rolldown/binding-linux-${ARCH}-musl@$(node -p "require('./node_modules/rolldown/package.json').version")" \
  "lightningcss-linux-${ARCH}-musl@$(node -p "require('./node_modules/lightningcss/package.json').version")"
RUN npm run build -w @window/web

FROM nginx:1.29-alpine
# The entrypoint puts the container's DNS server in NGINX_LOCAL_RESOLVERS and renders the template.
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY apps/web/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
