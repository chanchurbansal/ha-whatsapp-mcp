# WhatsApp MCP

Open the app's web UI from Home Assistant, add an account, then scan its pairing code from WhatsApp's **Linked devices** screen. Configure which chats and capabilities the MCP client can access.

Connect using Streamable HTTP at `/mcp/whatsapp/<account-slug>` on the app's MCP listener (port 8098) and the account's bearer token. For clients outside the Home Assistant App network, enable the optional port mapping and use an encrypted connection.

The app uses whatsapp-web.js with a headless Chromium browser. Synced contacts and history are limited to data WhatsApp provides to the linked device. Browser sessions and synced data persist in the app's private `/data` directory.

## Downloading an attachment

Ask your MCP client to download a specific synced message's attachment. The chat needs **Read only** or **Read and send** access. Images and audio use native MCP content blocks by default. Documents and videos arrive as embedded resources. Use `delivery: "embedded"` for clients that require embedded files or `delivery: "link"` for an authenticated cache link with inline fallback. Resource reads require current permission on the same account. The app runs no AI models. The first download requires a connected account and media still available to the linked device.

Under **Configuration**, set `attachment_cache_mib` to the maximum binary storage per account in MiB (default 512). Set it to 0 to disable caching. Restart the app to apply changes. Files expire 30 days after last access. Cleanup runs at startup and hourly. Protect app backups because they may contain downloaded files. Update the existing app in place to preserve linked sessions.
