# WhatsApp MCP for Home Assistant

This Home Assistant App links WhatsApp accounts and exposes each account to MCP clients over its own Streamable HTTP endpoint. The app uses Baileys, an unofficial WhatsApp linked-device library. Message history and contacts depend on what WhatsApp sends to the linked device. Linking and sync can change as WhatsApp updates its service.

## Install for private testing

Clone the private GitHub repository directly on your Home Assistant OS server. Your GitHub browser sign-in does not give the Home Assistant App Store access to private repositories.

1. On GitHub, create a fine-grained personal access token scoped to **chanchurbansal/ha-whatsapp-mcp** with **Contents: Read-only**. [GitHub token instructions](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
2. In Home Assistant, install or open the official **Terminal & SSH** app and select **Open Web UI**. Run:

   ```sh
   git -c credential.helper= clone --branch main --single-branch \
     https://github.com/chanchurbansal/ha-whatsapp-mcp.git \
     /local_apps/ha-whatsapp-mcp
   ```

   At the prompts, enter your GitHub username and use the token as the password. Enter the token only at the password prompt. If your terminal exposes the same share as `/addons`, use that path in place of `/local_apps`.

3. In Home Assistant, go to **Settings → Apps → Install app**, then choose **⋮ → Check for updates**. Under **Local apps**, select **WhatsApp MCP → Install**. Home Assistant builds the app from the checkout.
4. Select **Start → Open Web UI**. Add an account and scan its QR code on your phone under WhatsApp **Linked devices**. [Home Assistant local app instructions](https://contributors.home-assistant.io/apps/first-app/)

If you already copied the app into the local apps share, use a single copy of the app there so the Supervisor sees only one `whatsapp_mcp` slug. If terminal access is unavailable, you can download the repository from GitHub using **Code → Download ZIP** and copy the extracted `whatsapp_mcp` folder to the `local_apps` share.

To fetch a newer version, run `git -C /local_apps/ha-whatsapp-mcp -c credential.helper= pull --ff-only` and enter the same credentials when prompted. Then check for updates in the App Store and select **Update** when the repository's app version has increased.

## Install through the App Store after the repository is public

[Open the Add App Repository dialog in Home Assistant](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fchanchurbansal%2Fha-whatsapp-mcp) and select **Add**. You can also enter `https://github.com/chanchurbansal/ha-whatsapp-mcp` under **Settings → Apps → Install app → ⋮ → Repositories**. Install **WhatsApp MCP** from the new repository section, then select **Start → Open Web UI**. The public App Store install uses a different app ID from the private local install. [Home Assistant repository instructions](https://contributors.home-assistant.io/apps/guides/repository/)

## Set up WhatsApp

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
