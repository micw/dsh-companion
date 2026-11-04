# Build from the repository root after pnpm run build:remote.
# Runtime contains only bundled application and public PWA bytes, not build context.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
ENV NODE_ENV=production DSH_GATEWAY_HOST=0.0.0.0 PORT=8080 DSH_GATEWAY_STATIC_DIR=/app/public
WORKDIR /app
COPY --chown=node:node apps/gateway/dist/server.mjs ./server.mjs
COPY --chown=node:node apps/pwa/dist/ ./public/
USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
