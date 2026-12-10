FROM node:24-bookworm-slim

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
RUN npm install --omit=dev
COPY src ./src
COPY bridge_component ./custom_components/whatsapp_mcp_bridge

ENV NODE_ENV=production \
    DATA_DIR=/data \
    ADMIN_HOST=0.0.0.0 \
    ADMIN_PORT=8099 \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=8098 \
    INGRESS_ONLY=1

CMD ["node", "src/server.mjs"]
