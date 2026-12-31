FROM node:22-slim

WORKDIR /app

# Install dependencies (including tsx for running server.ts directly in production)
COPY package.json package-lock.json* bun.lock* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

# Copy application source
COPY . .

# Build React/Vite frontend into ./dist
RUN npm run build

# Ensure persistent data directory exists
RUN mkdir -p /app/data

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data

EXPOSE 3000

CMD ["npx", "tsx", "server.ts"]
