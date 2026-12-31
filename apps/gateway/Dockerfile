# Build from the repository root after pnpm run build:remote.
# Runtime contains only bundled application and public PWA bytes, not build context.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ENV NODE_ENV=production DSH_GATEWAY_HOST=0.0.0.0 PORT=8080 DSH_GATEWAY_STATIC_DIR=/app/public
WORKDIR /app
COPY --chown=node:node apps/gateway/dist/server.mjs ./server.mjs
COPY --chown=node:node apps/pwa/dist/ ./public/
USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
