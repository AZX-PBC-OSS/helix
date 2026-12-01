# azx-edge production image.
#
# Build from the REPO ROOT (the build context is the whole pnpm workspace):
#   docker build -f apps/edge/Dockerfile -t <acr>/helix-edge:<tag> .
#
# The app runs via `node --import tsx src/server.ts` — the `tsx` LOADER, not the
# tsx CLI — and consumes @azx-pbc/shared as raw TS (its `exports` point at
# ./src), so there is no compiled dist and tsx is a runtime dependency of the
# edge. The loader-vs-CLI distinction is load-bearing, not style: the tsx CLI
# installs its own SIGTERM/SIGINT handler that exits 143 outright, which would
# defeat the services' graceful-shutdown drain before it starts
# (packages/shared/src/lifecycle.ts). `node --import tsx` loads TS with no
# handler of its own, so the process's own signal handling is the only one.
#
# The install is production-only: devDependencies (the portal, egress and
# dev-idp test harnesses, Prisma, typescript) stay out of the image. Without
# that, the portal's postinstall would run `prisma generate` here, in a base
# image with no openssl.
#
# Follow-up: precompile to dist, which would drop tsx from the image too.

FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@11.5.3 --activate
WORKDIR /app

FROM base AS build
COPY . .
# Install only the edge package's production dependency closure. --filter-prod
# matters as much as --prod: a plain --filter selects workspace packages through
# devDependencies too, which pulls in the portal and fails its postinstall.
RUN pnpm install --frozen-lockfile --prod --filter-prod @azx-pbc/edge...

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app /app
USER node
EXPOSE 8080
CMD ["pnpm", "--filter", "@azx-pbc/edge", "start"]
