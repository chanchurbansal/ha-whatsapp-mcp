FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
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
