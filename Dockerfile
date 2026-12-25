# Stage 1: Build TypeScript sources
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run build

# Stage 2: Minimal production runtime (non-root)
FROM node:22-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY SLA_POLICY_NOTES.md ./

# The escalation worker keeps its database in /app/data.
RUN mkdir -p data && chown -R node:node /app
USER node

EXPOSE 3000

CMD ["node", "dist/infrastructure/http/server.js"]
