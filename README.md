# WhatsApp MCP for Home Assistant

This Home Assistant App links WhatsApp accounts and exposes each account to MCP clients over its own Streamable HTTP endpoint. The app uses Baileys, an unofficial WhatsApp linked-device library. Message history and contacts depend on what WhatsApp sends to the linked device. Linking and sync can change as WhatsApp updates its service.

## Install on Home Assistant OS

[![Install WhatsApp MCP on Home Assistant](https://my.home-assistant.io/badges/supervisor_app.svg)](https://my.home-assistant.io/redirect/supervisor_app/?app=54511ec4_whatsapp_mcp&repository_url=https%3A%2F%2Fgithub.com%2Fchanchurbansal%2Fha-whatsapp-mcp)

Open the badge in your Home Assistant instance. If prompted, add the repository, then select **Install** on the **WhatsApp MCP** app page. Home Assistant builds the app from the repository.

To add the repository manually, go to **Settings → Apps → Install app → ⋮ → Repositories** and enter `https://github.com/chanchurbansal/ha-whatsapp-mcp`. Then select **WhatsApp MCP → Install**.

## Set up WhatsApp

After installation, select **Start → Open Web UI**. Add an account and scan the QR code from **Linked devices** in WhatsApp on your phone.

If the phone revokes a linked session, this version shows the old slot as logged out. To pair again, create a new slot under a different name and update the MCP client endpoint and token.

Clients on the Home Assistant App network can use the app's internal hostname and MCP port 8098. To connect clients outside the app network, configure the app's optional MCP port mapping. Use HTTPS with a trusted reverse proxy or a private encrypted network for clients outside the host. The app's Home Assistant web UI is served through ingress separately from MCP.

In **Chats**, the five most recent chats appear first. Search by name, emoji in the name, or phone number to see matches instead. Select **Load more** to reveal five more entries. Select a chat to see a contact’s **About** or a group’s description and members. Select the access button beside a chat to edit its rule.

## Connect an MCP client

For an account named `CBPersonal`, use `/mcp/whatsapp/cbpersonal` and the account's bearer token. Configure your MCP client for Streamable HTTP and pass the token in the `Authorization: Bearer <token>` header. Keep the token with the client configuration and rotate it from the app if exposed.


### Connect ChatGPT, Claude, Gemini, or Muse

For cloud clients, configure your existing HTTPS reverse proxy or tunnel to forward these routes to the WhatsApp MCP listener. On the Home Assistant app network the standard install is reachable at `http://54511ec4-whatsapp-mcp:8098`.

| Routes to forward | Purpose |
| --- | --- |
| `/mcp/whatsapp/<account>` | One exact MCP route per connected account |
| `/.well-known/oauth-protected-resource/mcp/whatsapp/<account>` | OAuth discovery for that MCP route |
| `/.well-known/oauth-authorization-server/oauth/whatsapp` | Authorization server discovery |
| `/oauth/whatsapp/` | OAuth registration, approval, token, and revocation endpoints |

Preserve query strings, request bodies, and `Authorization` headers. Keep the admin port (8099) and legacy `/connect/` URLs out of the public routing rules. When sharing a hostname with Home Assistant, route these paths ahead of the existing Home Assistant catch-all. The app’s suggested Internet URL comes from Home Assistant’s settings. Routing is configured separately.

1. Select the WhatsApp account, open **Connect an AI app**, verify **Public HTTPS origin**, and select **Enable OAuth**.
2. Enter the MCP URL shown in your client and select **OAuth** with dynamic client registration. ChatGPT supports this under **Plugins → Add custom MCP server**. [ChatGPT connector setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
3. When your client opens the approval page, select **Generate approval code** in the signed-in Home Assistant app panel. Paste the code on the WhatsApp MCP approval page and approve. The code expires in ten minutes and can be used once.
4. Verify tool discovery in your client. **Disable OAuth** revokes the selected account’s OAuth access and refresh tokens.

OAuth grants read-only access to permitted chats. The server uses PKCE and checks which account each token was issued for. Dynamic registration accepts known ChatGPT, Claude, and Google callback URLs. Clients that accept custom headers, including Gemini CLI and Muse Code, may also use the standard per-account endpoint with the bearer token from the app. Sending and group creation are available through that endpoint when enabled in the account settings. [Claude connector setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md) · [Muse Code](https://dev.meta.ai/docs/muse-code/extending)

New accounts start with access blocked by default. Allow specific chats or switch to allow by default and block selected chats. Enable the account's write permissions when you want the MCP client to send messages or create groups. Chat rules govern MCP access to the linked account and do not change WhatsApp's own blocking settings.

WhatsApp can identify the same contact by a phone-number ID and a linked ID. A rule applies to both once their mapping syncs. Block by default keeps unknown IDs inaccessible while sync is incomplete.

| Tool | What it does |
| --- | --- |
| `list_chats` | Browse permitted synced chats in recent-activity order. Search by name, emoji, phone number, or chat ID. |
| `get_chat_details` | Read a contact’s WhatsApp About or a group’s description and permitted members when WhatsApp makes them available. |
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
