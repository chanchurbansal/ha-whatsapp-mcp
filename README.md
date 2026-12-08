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

The app uses Streamable HTTP. Choose the connection method your client supports.

| Client | Connection |
| --- | --- |
| ChatGPT custom MCP plugin | Use the OAuth webhook URL below. For direct setup, use the secret HTTPS link and select **No authentication**. [ChatGPT setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) |
| Claude custom connector | Use the OAuth webhook URL below. For direct setup, use the secret HTTPS link and select **No sign in**. [Claude setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |
| Gemini CLI | Use the account endpoint with an `Authorization: Bearer <token>` header and HTTP transport. [Gemini CLI setup](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md) |
| Gemini Apps | Where custom apps are available, use the secret HTTPS link if the setup offers a connection without OAuth. [Gemini Apps requirements](https://support.google.com/gemini/answer/17209137) |
| Muse Code | Configure `transport: streamable_http`, the account endpoint as `url`, and the bearer token in `headers.Authorization`. [Muse Code setup](https://dev.meta.ai/docs/muse-code/extending) |

Clients that require OAuth can use the Home Assistant Webhook Proxy described below. Muse Code is the supported Muse configuration surface.

#### Require Home Assistant sign-in over the existing Internet URL

Home Assistant’s **Settings → System → Network → Home Assistant URL → Internet** setting supplies the hostname. The Home Assistant Webhook Proxy adds an MCP route on that hostname. The Internet URL by itself reaches Home Assistant Core. The WhatsApp MCP listener runs separately. [Home Assistant remote access](https://www.home-assistant.io/docs/configuration/remote/)

1. In WhatsApp MCP, select the account, open **Connect an AI app**, clear the prefilled **Public HTTPS origin**, and select **Create secret link**. Copy the internal path.
2. Configure the **Webhook Proxy for HA MCP** with `mcp_server_url` set to `http://54511ec4-whatsapp-mcp:8098` followed by the copied path for the standard App Store install. Keep port `8098` unpublished on the host.
3. Enable OAuth and select `ha_auth`. Leave the proxy’s `remote_url` blank for Nabu Casa detection. For another hostname, copy the existing Home Assistant **Internet** URL into `remote_url`. Follow the proxy’s first-run setup, including the Home Assistant restart it requests to install its integration.
4. Use the **remote webhook URL** from the proxy in your OAuth-capable MCP client. Sign in to Home Assistant when prompted. Share only the webhook URL with the client. Keep the upstream secret path inside Home Assistant. [Webhook Proxy configuration and OAuth setup](https://github.com/homeassistant-ai/ha-mcp/blob/master/homeassistant-addon-webhook-proxy/DOCS.md)

This proxy configuration targets one WhatsApp account. In `ha_auth` mode, any Home Assistant user who can authenticate to the proxy receives the configured account’s read scope. WhatsApp chat rules still apply. Use this setup only if that scope is appropriate for the users of the Home Assistant instance. If the proxy already serves HA-MCP, keep that upstream and use a separate OAuth gateway for WhatsApp MCP. The stable and development variants of this proxy share Home Assistant routes and cannot run together.

#### Connect directly through a reverse proxy or tunnel

1. Give cloud clients a reachable HTTPS endpoint using a reverse proxy or tunnel that forwards to this app’s MCP listener on port `8098`. For the Home Assistant store install, a proxy on the app network can target `http://54511ec4-whatsapp-mcp:8098`. Forward only `/mcp/whatsapp/` paths, and omit request paths and authorization headers from proxy logs. Publishing the GitHub repository does not make your MCP endpoint reachable. [HA-MCP remote access reference](https://github.com/homeassistant-ai/ha-mcp/blob/master/homeassistant-addon/DOCS.md)
2. In WhatsApp MCP, select an account and expand **Connect an AI app**. **Public HTTPS origin** starts with Home Assistant’s configured HTTPS Internet URL when one is available in the app panel. Edit it if your MCP proxy uses a different address, or enter it manually if the field is blank. Select **Create secret link**.
3. Paste the resulting URL into the client’s custom MCP setup. Start by asking it to list the allowed chats.

The secret link grants read-only access to that account’s permitted chats. Anyone holding the full URL can use it from a network that reaches your endpoint. The full link is shown once and can be revoked or replaced without rotating the account’s bearer token. The bearer-token endpoint also supports writes when enabled in the account settings.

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
