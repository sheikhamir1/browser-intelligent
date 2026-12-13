# syntax=docker/dockerfile:1
# =============================================================================
# Frontend image - DEVELOPMENT (Vite dev server with HMR).
#
# The container runs `npm run dev`; the host's `frontend/src` is bind-mounted by
# docker-compose.yml so edits hot-reload, while `node_modules` stays inside the
# image (mounting the host's copy would leak Linux/other-platform binaries).
#
# API calls are same-origin `/api/...`: nginx in prod, and here the Vite proxy
# pointed at `http://api-dev:8003` by VITE_PROXY_TARGET. That is why the browser never
# needs to know the backend's port or the CORS configuration.
# =============================================================================
FROM node:20-alpine AS base

WORKDIR /app

# Install from the lockfile only (`npm ci` = reproducible). Copied before the rest
# so a source edit does not reinstall 400 packages.
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY frontend/ ./

EXPOSE 5176
# VITE_USE_POLLING: in-container file watching over a bind mount needs polling on
# Docker Desktop for macOS/Windows; without it HMR silently stops working.
ENV NODE_ENV=development \
    VITE_PORT=5176 \
    VITE_PROXY_TARGET=http://api-dev:8003 \
    VITE_USE_POLLING=true \
    CHOKIDAR_USEPOLLING=1

CMD ["sh", "-c", "npm run dev -- --host 0.0.0.0 --port ${VITE_PORT:-5176}"]
