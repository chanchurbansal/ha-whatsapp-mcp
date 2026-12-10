# WhatsApp MCP

Open the app's web UI from Home Assistant, add an account, then scan its pairing code from WhatsApp's **Linked devices** screen. Configure which chats and capabilities the MCP client can access.

Connect using Streamable HTTP at `/mcp/whatsapp/<account-slug>` on the app's MCP listener (port 8098) and the account's bearer token. For clients outside the Home Assistant App network, enable the optional port mapping and use an encrypted connection.

The app uses whatsapp-web.js with a headless Chromium browser. Synced contacts and history are limited to data WhatsApp provides to the linked device. Browser sessions and synced data persist in the app's private `/data` directory.
