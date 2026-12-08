# WhatsApp MCP for Home Assistant

This Home Assistant App links WhatsApp accounts and exposes each account to MCP clients over its own Streamable HTTP endpoint. The app uses Baileys, an unofficial WhatsApp linked-device library. Message history and contacts depend on what WhatsApp sends to the linked device. Linking and sync can change as WhatsApp updates its service.

## Install for private testing

On Home Assistant OS, copy the `whatsapp_mcp` directory to the Home Assistant `local_apps` share. Reload the App Store, install **WhatsApp MCP** from **Local apps**, and start it. Open the app's Home Assistant web UI to add an account and pair it using **Linked devices** on the phone.

If the phone revokes a linked session, this version shows the old slot as logged out. To pair again, create a new slot under a different name and update the MCP client endpoint and token.

Clients on the Home Assistant App network can use the app's internal hostname and MCP port 8098. To connect clients outside the app network, configure the app's optional MCP port mapping. Use HTTPS with a trusted reverse proxy or a private encrypted network for clients outside the host. The app's Home Assistant web UI is served through ingress separately from MCP.

## Connect an MCP client

For an account named `CBPersonal`, use `/mcp/whatsapp/cbpersonal` and the account's bearer token. Configure your MCP client for Streamable HTTP and pass the token in the `Authorization: Bearer <token>` header. Keep the token with the client configuration and rotate it from the app if exposed.

New accounts start with access blocked by default. Allow specific chats or switch to allow by default and block selected chats. Enable the account's write permissions when you want the MCP client to send messages or create groups. Chat rules govern MCP access to the linked account and do not change WhatsApp's own blocking settings.

WhatsApp can identify the same contact by a phone-number ID and a linked ID. A rule applies to both once their mapping syncs. Block by default keeps unknown IDs inaccessible while sync is incomplete.

| Tool | What it does |
| --- | --- |
| `list_chats` | Browse permitted synced chats, with optional search and pagination. |
| `list_contacts` | Browse permitted synced contacts, with optional search and pagination. |
| `read_messages` | Read messages in one permitted chat, with optional text search. |
| `send_message` | Send Unicode text, including emoji, or an image or video with an optional caption. Pass media as canonical base64 with its MIME type. The decoded media limit is 16 MiB. |
| `create_group` | Create a group from permitted contact IDs and report whether each participant's membership could be confirmed. Under block-by-default, explicitly allow the new group before sending to it or reading it. |

The media formats supported by the send tool are JPEG, PNG, WebP, MP4, and 3GPP. The read tool returns text, captions, and basic media metadata from synced messages.

## Develop locally

Requires Node.js 24 or later and npm.

```sh
cd whatsapp_mcp
npm ci
npm test
DATA_DIR=./data npm start
```

Open `http://127.0.0.1:8099` for local administration and connect your MCP client to port 8098. Local development binds both listeners to loopback. Linked-device keys and synced data are stored in the app's persistent data directory. Use synthetic fixtures in tests and keep runtime data out of Git.
