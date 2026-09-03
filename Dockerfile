# ── build stage: compile native deps (better-sqlite3) with a full toolchain ──
FROM node:20-bookworm AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json* ./
RUN npm install --omit=dev

# ── runtime stage ──
FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/wartung.db
COPY --from=build /app/server/node_modules ./server/node_modules
COPY server ./server
COPY public ./public
EXPOSE 3000
VOLUME ["/data"]
CMD ["node", "server/server.js"]
