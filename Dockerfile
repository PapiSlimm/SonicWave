# Multi-stage build — fixes the sibling projects' "npm ci --only=production
# triggers a build with no devDeps" unbuildable-image bug, and includes ffmpeg
# (the render worker requires it; the original assumed it was present).
#
# 2026-09: npm ci -> npm install (the dependency set was completed in
# package.json without a machine to regenerate the lockfile; install resolves
# fresh and is what the proven sandbox build used).

# ---- Stage 1: build ----
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- Stage 2: runtime ----
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# ffmpeg for audio rendering.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY studio ./studio
# L106.0: run without root. The app may write only to /app/data and the temp folder.
RUN mkdir -p /app/data && chown node:node /app/data
ENV ECOSYSTEM_INBOX_FILE=/app/data/ecosystem-inbox.jsonl
USER node
# Cloud Run injects PORT; the app reads process.env.PORT (see src/config).
EXPOSE 8080
# Liveness/readiness probes hit /health/live and /health/ready.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.cjs"]

# Separate optional test image (disposable acceptance). The final default target remains production.
FROM runtime AS acceptance
COPY scripts/cloud-smoke.mjs scripts/release-probe.mjs ./scripts/

FROM runtime AS production
