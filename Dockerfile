# One image for the API and the worker. The web app is static files and is not in it.
#
#   docker build -t quotering .
#   docker run --env-file .env -p 4000:4000 quotering                          # API
#   docker run --env-file .env --no-healthcheck quotering node apps/worker/dist/main.js   # worker
#
# NOT YET BUILD-TESTED: written on a machine where Docker was not running. Build it and run
# `npm run test:smoke -- http://localhost:4000` against the container before relying on it.
#
# Migrations are not run from this image: `npm run db:migrate` needs the development tools and
# the privileged database role. Run it from CI or from a checkout, as docs/OPERATIONS.md says.

FROM node:22-slim AS build
WORKDIR /app
COPY . .
RUN npm ci
RUN npm run build -w @quotering/api -w @quotering/worker

FROM node:22-slim AS runtime
ENV NODE_ENV=production
# Inside a container the API must listen on every interface to be reachable from outside it.
ENV API_HOST=0.0.0.0
WORKDIR /app

# The bundles hold our own code. Published packages stay in node_modules, so the production
# dependencies of every workspace are installed here, without the development tools.
COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/ui/package.json packages/ui/
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist

# Uploaded files, when FILE_STORAGE=local. Use S3 when more than one container runs.
RUN mkdir -p storage && chown node:node storage
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/api/dist/main.js"]
