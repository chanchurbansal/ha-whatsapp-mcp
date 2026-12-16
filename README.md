# WhatsApp MCP for Home Assistant

This Home Assistant App links WhatsApp accounts and exposes each account to MCP clients over its own Streamable HTTP endpoint. It uses whatsapp-web.js to run WhatsApp Web in a headless Chromium browser. This is an unofficial linked-device client; message history and contact details depend on what WhatsApp Web provides to the linked device. WhatsApp can change its web client at any time.

## Install on Home Assistant OS

[![Install WhatsApp MCP on Home Assistant](https://my.home-assistant.io/badges/supervisor_app.svg)](https://my.home-assistant.io/redirect/supervisor_app/?app=54511ec4_whatsapp_mcp&repository_url=https%3A%2F%2Fgithub.com%2Fchanchurbansal%2Fha-whatsapp-mcp)

Open the badge in your Home Assistant instance. If prompted, add the repository, then select **Install** on the **WhatsApp MCP** app page. Home Assistant builds the app from the repository.

To add the repository manually, go to **Settings → Apps → Install app → ⋮ → Repositories** and enter `https://github.com/chanchurbansal/ha-whatsapp-mcp`. Then select **WhatsApp MCP → Install**.

## Set up WhatsApp

After installation, select **Start → Open Web UI**. Add an account and scan the QR code from **Linked devices** in WhatsApp on your phone.

After updating from version 0.x, each account needs to be paired again once because Baileys sessions cannot be reused by the browser-backed client. The existing account slot, settings, permissions, messages, and MCP token are retained while you pair it. The app retries temporary disconnections using the existing linked session. If startup or loading after authentication stalls for two minutes, only that profile retries. A pairing QR awaiting a scan pauses this timeout. After logout or authentication failure, it requests a fresh QR code for that same slot. **Reconnect and show QR** clears the selected browser session and requires pairing again.

The account panel also has a **Delete account** action. After confirmation, it removes the WhatsApp browser session, chat and message data, permissions, MCP token, and OAuth grants for that account. This cannot be undone.

Clients on the Home Assistant App network can use the app's internal hostname and MCP port 8098. For clients outside the app network, configure the optional MCP port mapping and use HTTPS through a trusted reverse proxy or a private encrypted network. The Home Assistant web UI is served through ingress separately from MCP.

In **Chats**, the five most recent chats appear first and update automatically every five seconds while the page is open. Search saved names, profile names, chat titles, emoji or formatted phone numbers. Each account builds a temporary SQLite directory on first use, then updates changed entries. The first lookup after a restart or full sync can take longer. Select **Load more** to reveal more entries. Select a chat to see a contact’s **About** or a group’s description and members. Use the three-way control beside each chat to set Blocked, Read only, or Read and send. If a permission filter is selected, a chat switched out of that filter remains visible for five seconds.

## Connect an MCP client

For an account named `CBPersonal`, use `/mcp/whatsapp/cbpersonal` and the account's bearer token. Configure your MCP client for Streamable HTTP and pass the token in the `Authorization: Bearer <token>` header. Keep the token with the client configuration and rotate it from the app if exposed.


### Connect ChatGPT

For ChatGPT on Home Assistant OS, use the **WhatsApp MCP Bridge** in this repository. Home Assistant serves the webhook over its existing Internet URL and handles administrator sign-in. The bridge forwards only the configured WhatsApp account paths to the app. The client receives a WhatsApp-scoped OAuth token.

1. Install or update WhatsApp MCP to the latest available release. Keep port 8098 unpublished on the host unless you deliberately need an external MCP connection. Uninstalling the app removes its stored WhatsApp sessions and settings.
2. Start the app. It installs or updates the WhatsApp MCP Bridge integration, creates its Home Assistant entry, and keeps the registered account webhooks in sync as accounts are added. On the first install or bridge update, Home Assistant shows a restart notification. Restart Home Assistant once so Core can load the integration. The app then completes bridge setup automatically. No custom component copy or YAML edit is needed.
3. In **WhatsApp MCP → Connect ChatGPT**, confirm the prefilled HTTPS Internet URL and choose **Enable OAuth**. If you previously used a secret link or approval code, enable OAuth and update the URL in ChatGPT.
4. Use the displayed `https://<your-ha-host>/api/webhook/whatsapp_mcp_<account>` URL in ChatGPT. Select **OAuth** with dynamic client registration and complete the Home Assistant sign-in. Refresh or scan the tools. [ChatGPT connector setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

If ChatGPT says it couldn't confirm the connection, check the public endpoint before retrying. Substitute the exact URL shown by **Connect ChatGPT** and run this from outside your home network.

```sh
mcp_url='https://<your-ha-host>/api/webhook/whatsapp_mcp_<account>'
curl -i --max-time 15 "$mcp_url"
```

- **401 with a `WWW-Authenticate: Bearer` challenge containing `resource_metadata`** means the request reached the OAuth-enabled MCP endpoint. Open that metadata URL and the authorization server's discovery URL at `https://<your-ha-host>/.well-known/oauth-authorization-server/oauth/whatsapp`. Both should return JSON. The protected resource's `resource` must exactly match the URL entered in ChatGPT.
- **200 with an empty body** can mean Home Assistant received an unregistered webhook. Check the app logs for a successful bridge config entry and account webhook registration, then confirm Home Assistant was restarted after the bridge was first installed or updated.
- **404 or 502** warrants checking the app version and OAuth setting, then checking the bridge's routes and whether it can reach the running app on port 8098. A login page, proxy redirect, or timeout warrants checking the public HTTPS route for the webhook, discovery, and OAuth paths.

### Troubleshooting

- For MCP HTTP 400s, check the `reason` in `http_request`. After JSON parsing, `rpc_method`, `id_type`, `params_type` and `protocol_version` help distinguish malformed requests from protocol negotiation failures. Unknown method names are masked. A rejected notification can occur alongside a successful tool call.

- For a failed reaction, search for `reaction_lookup` and the request reference. The record distinguishes a missing message, mismatched target, lookup errors and a resolved target. A resolved lookup alone does not confirm the write. Check WhatsApp before retrying an unconfirmed update.

- A search that runs for 12 seconds displays a timeout. Look for `directory_slow` in the app log for database work taking at least 100 ms. Compare its request ID with `http_request` to distinguish database latency from overall request time. Search timings omit the search text and contact names.

- Run `get_connection_status` for the affected profile. The last 32 connection events are held in memory until the app restarts. The status reflects WhatsApp Web events. A cached chat list alone cannot establish connectivity.
- Search **Settings → Apps → WhatsApp MCP → Log** for the request reference or `request_id`. Look for `whatsapp.connection` events with the same account and generation. Elapsed times start when that connection attempt begins. Network errors for web.whatsapp.com are sampled once per minute per browser. Compare their timestamps with Home Assistant DNS and host logs.
- If a contact has `aboutUnavailable`, the contact lookup succeeded but About failed. Use the reference to find `whatsapp.contact_about`. A missing or private About can also return null without an error.
- For a 502, check Supervisor for a stopped app and look for `process.fatal` or a new `process_start`. If you want Home Assistant to restart a crashed app automatically, enable **Watchdog** in the app's Info tab. A profile that needs pairing still requires a QR scan.
- `bridge_ready` appears at setup or recovery. Routine checks continue every 30 seconds without repeating healthy messages. When sharing logs, remove account labels and review third-party error text for personal data.

OAuth grants read access to permitted chats. A client that requests the optional `whatsapp:send` scope also receives `send_message`; that tool is available only for chats set to **Read and send**. If an existing ChatGPT connection lacks the send tool, reconnect it so it can request the additional scope. Before every send, the assistant must ask for explicit approval of the exact recipient and message contents. The tool is marked as a destructive action so compatible MCP clients can request confirmation. OAuth does not expose group creation. Use **Disable OAuth** to revoke the account’s connector tokens. The separate local bearer-token endpoint supports sending and group creation when enabled in the account settings.

Every account blocks chats by default. Set an individual chat to **Read only** or **Read and send** to grant access. The Chats list can filter by account default, read-only, or read-and-send permission. Group creation remains an account-level setting; participants must also have chat access. Chat permissions govern MCP access to the linked account and do not change WhatsApp's own blocking settings.

WhatsApp can identify the same contact by a phone-number ID and a linked ID. A rule applies to both once their mapping syncs. Block by default keeps unknown IDs inaccessible while sync is incomplete. The app prefers the saved address-book name provided by WhatsApp Web, then falls back to the contact's WhatsApp profile name. Contact names may take a short time to appear after initial pairing while WhatsApp Web syncs the account.

| Tool | What it does |
| --- | --- |
| `get_connection_status` | Read this profile’s last reported state, pairing requirement and up to 32 recent connection events. |
| `list_chats` | Browse permitted synced chats in recent-activity order. Search by name, emoji, phone number, or chat ID. |
| `get_chat_details` | Read a contact’s WhatsApp About or a permitted group’s description and members when WhatsApp makes them available. Direct-chat access is separate and is not granted by group membership. |
| `list_contacts` | Browse permitted synced contacts, with optional search and pagination. |
| `read_messages` | Read messages in one permitted chat, with optional text search. |
| `download_attachment` | Download one attachment on explicit request. Pass the synced message's `chatId` and its `id` as `messageId`. Requires read permission. |
| `search_messages` | Search message text across the permitted local cache; it does not fetch additional WhatsApp history. |
| `list_incoming_messages` | Drain incoming and outgoing messages across permitted chats in first-persisted order, using a resumable cursor. Original message timestamps older than two hours are excluded. |
| `send_message` | Send text or supported media, optionally as a reply or with mentions. For group mentions, use member IDs from `get_chat_details` with matching WhatsApp `@number` markers in the text. The target group must include each mentioned member. Requires the `whatsapp:send` OAuth scope and the chat's Read and send permission. Get explicit approval of the exact chat, content, quoted message, media, and mentions before each call. Pass media as canonical base64 with its MIME type. The decoded media limit is 16 MiB. |
| `send_poll`, `vote_in_poll`, `get_poll_results` | Create polls, vote, and read poll votes in permitted chats. Writes require Read and send permission and explicit approval for each action. |
| `react_to_message` | Add or replace a reaction on a message or voice note using its chat ID and message ID. Pass an empty emoji to remove your reaction. Requires Read and send permission and explicit approval of the target and emoji. |
| `create_event`, `respond_to_event`, `list_events` | Create scheduled events, RSVP, and list event messages available in the local cache. Event listing reflects synced messages from this release onward; older cached rows are not backfilled. Writes require Read and send permission and explicit approval. |
| `list_calls` | Read locally tracked call records from permitted chats. Incoming-call tracking begins with this release and does not backfill older calls. WhatsApp Web does not provide complete call outcomes or duration through the event. |
| `list_community_groups` | List permitted synced groups linked to a permitted community when WhatsApp Web provides that relationship. Use **Refresh chats and contacts** to sync relationships. Community support in the underlying library is incomplete. |
| `create_group` | Create a group from permitted contact IDs and report whether each participant's membership could be confirmed. Set the new group to Read only or Read and send before reading it or sending messages. |

### On-demand downloads

For example, call `download_attachment` with `{"chatId":"100@g.us","messageId":"sample-file"}`. The first MCP content block contains JSON with `filename`, `mimeType` and `size` in bytes. Use the optional `delivery` parameter to select the remaining content blocks.

| Delivery | Response |
| --- | --- |
| `auto` (default) | Native MCP `image` or `audio` for those MIME types, including voice notes. Other files use an embedded `resource`. Cached files also include a `resource_link`. |
| `embedded` | An embedded `resource` containing the original base64 `blob` for any format. |
| `link` | A `resource_link` for cached files. If storage is disabled, full or unavailable and the file cannot be cached, the original bytes are returned inline as in `auto`. |

To retrieve a linked file, pass the returned `whatsapp://attachments/<uuid>` URI to MCP `resources/read` on the same authenticated account. Reads check current chat permissions, refresh the retention period and return a base64 blob. Only the URI template is discoverable. Expired, evicted or deleted resources cannot trigger a remote fetch. Explicitly request a new download if needed. No public URL is created.

Treat filenames and content as untrusted. Home Assistant delivers original bytes without AI processing, transcription or conversion. Client format and response-size support determine whether the client can interpret the file.

The app invokes WhatsApp Web's `downloadMedia()` only for this tool. It accepts PDFs, Office files, images, videos, audio, voice notes, stickers and other downloadable media. View-once and ephemeral messages are excluded. Older messages may lack a complete WhatsApp key. A cache miss needs a connected session and media still available to WhatsApp Web. A permitted cached file can remain available offline even after the remote copy disappears.

Each account has private `attachments/` files and separate `attachments.sqlite` metadata under its data directory. The Home Assistant option `attachment_cache_mib` (standalone environment variable `ATTACHMENT_CACHE_MIB`) defaults to 512 MiB **per account**. Zero disables storage. Larger files bypass the cache. The oldest access is evicted first to make room. Files expire after 30 days without access, with checks on read and cleanup on startup and hourly. Blocking a chat immediately denies access. Deleting an account removes its cache. Protect local storage and backups as these files are decrypted. Look for `attachment_download`, `attachment_eviction` and `attachment_cache` events for diagnostics.

### Sending media

Supported send types include JPEG, PNG, WebP, MP4, 3GPP, common audio formats, OGG/WebM voice notes, PDF, plain text, CSV, Office documents, ZIP, and WebP stickers. The read tool returns text, captions, and basic media metadata from synced messages. Availability depends on the WhatsApp Web session and current library support.

### Drain and resume the message feed

On the first call, provide `since` as a UTC RFC 3339 timestamp ending in `Z`; then save every returned cursor and pass it on the next call. Drain while `has_more` is true. Keep the cursor even when a page is empty or `has_more` is false so the next poll can find new arrivals without rescanning older messages.

```js
let cursor = loadSavedCursor()
let since = cursor ? undefined : new Date(Date.now() - 60 * 60 * 1000).toISOString()
let hasMore = true

while (hasMore) {
  const page = await mcp.callTool({
    name: 'list_incoming_messages',
    arguments: cursor ? { cursor, limit: 100 } : { since, limit: 100 },
  })
  for (const message of page.messages) consumeOrDeduplicate(message.message_id, message)
  cursor = page.next_cursor
  saveCursor(cursor)
  since = undefined
  hasMore = page.has_more
}
```

The feed filters by first-persisted time and rechecks chat permissions on each page. It returns only messages whose original WhatsApp timestamp is within two hours of the request. Cursors are account-specific and become invalid if that account’s stored data is reset. Existing stored history remains available through `read_messages`, but pre-migration records are not silently backfilled into this feed.

## Develop locally

Requires Node.js 24 or later, npm, and a local Chromium installation for running the WhatsApp adapter.

```sh
cd whatsapp_mcp
npm install
npm test
DATA_DIR=./data npm start
```

In IntelliJ IDEA, open the repository root with the JavaScript and Node.js plugins enabled. Select Node.js 24 or later as the project runtime and run `npm install` in `whatsapp_mcp`. Choose **WhatsApp MCP tests** to run the suite or **WhatsApp MCP local** to start the server with data in `whatsapp_mcp/data`.

Open `http://127.0.0.1:8099` for local administration and connect your MCP client to port 8098. Local development binds both listeners to loopback. Linked-device keys and synced data are stored in the app's persistent data directory. Use synthetic fixtures in tests and keep runtime data out of Git.
