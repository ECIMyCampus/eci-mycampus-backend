FROM node:22-alpine AS builder
# Prisma necesita OpenSSL y la imagen alpine no lo trae.
RUN apk add --no-cache openssl
WORKDIR /app
COPY package*.json tsconfig.json ./
COPY prisma ./prisma
RUN npm ci
COPY src ./src
RUN npx prisma generate
RUN npm run build

FROM builder AS production-deps
RUN npm prune --omit=dev

FROM node:22-alpine AS runner
# Upgrade Alpine packages (fixes CVE-2026-124747 on busybox/ssl_client), install OpenSSL for Prisma,
# and remove unused global npm/corepack CLIs from the runtime stage (eliminates 35 HIGH/CRITICAL npm CVEs).
RUN apk upgrade --no-cache \
  && apk add --no-cache openssl \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps /app/package*.json ./
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/dist ./dist

USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
