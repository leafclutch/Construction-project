# Thekka: the API and the built app in one image (see docs/DEPLOY.md).
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
# The browser needs the public push key at build time.
ARG VITE_VAPID_PUBLIC_KEY
ENV VITE_VAPID_PUBLIC_KEY=$VITE_VAPID_PUBLIC_KEY
RUN pnpm build && pnpm build:server && pnpm prune --prod

FROM node:22-slim
ENV NODE_ENV=production SERVE_APP=1 HOST=0.0.0.0 PORT=8787 FILES_DIR=/data/files APP_DIR=/app/dist
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/server-dist ./server-dist
COPY --from=build /app/db ./db
RUN mkdir -p /data/files && chown node:node /data/files
USER node
VOLUME /data/files
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server-dist/index.js"]
