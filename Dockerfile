# One image, two processes:
#   API     (default CMD)  node dist/server.js
#   worker  (override)     node dist/worker/ingestion.worker.js
# Node 22 in both stages: Prisma 7 needs >= 20.19, and the builder and runner must
# match or native modules built in one fail to load in the other.

FROM node:22-alpine AS builder
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app

# postinstall runs `prisma generate`, so the schema and config must be present first.
COPY package.json yarn.lock ./
COPY prisma ./prisma/
COPY prisma.config.ts ./
RUN yarn install --frozen-lockfile --network-timeout 600000

COPY . .
RUN yarn prisma generate && yarn build

FROM node:22-alpine AS runner
RUN apk add --no-cache openssl
WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/dist ./dist
# prisma/ + prisma.config.ts + node_modules (with the prisma CLI) are needed by
# `prisma migrate deploy`, which the deploy runs from this image before swapping containers.
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json

EXPOSE 3000
ENV PORT=3000

CMD ["node", "dist/server.js"]
