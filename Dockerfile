# One image recipe for every backend service: docker build --build-arg SERVICE=state-manager .
ARG NODE_VERSION=24-alpine

FROM node:${NODE_VERSION} AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY libs libs
COPY services services
COPY apps/web/package.json apps/web/package.json
COPY e2e/package.json e2e/package.json
# The root `postinstall` builds the shared libs, in dependency order.
RUN npm ci
ARG SERVICE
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
