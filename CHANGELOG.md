# Changelog

## 1.2.3

- Show members of permitted groups without opening their direct chats. Verify mentions against the target group’s current membership.
- Use the original WhatsApp message key when quoting synced messages, including photos. Do not fall back to an unquoted send.

## 1.2.2

- Classify HTTP 400 responses from MCP requests without recording payloads or credentials. Request validation and response codes are unchanged.

## 1.2.1

- Resolve reactions using the original WhatsApp message key, including voice notes, linked contact addresses and group participants. Reconstruct keys for older messages.
- Recheck the target, session and send permission before reacting. An empty emoji now removes the current reaction.
- Add request-linked lookup diagnostics and never automatically repeat a reaction write.

## 1.2.0

- Add explicit attachment downloads for permitted messages with native MCP image and audio blocks, embedded files and authenticated resource links.
- Cache files per account with a configurable storage limit, least-recently-used eviction and automatic cleanup after 30 days without access.
- Preserve existing linked sessions and add a private WhatsApp message key for future media lookups.

## 1.1.5

- Fix incorrect contact names and slow searches when WhatsApp assigns alternate IDs. Maintain an indexed directory per profile and refresh only changed entries.
- Correct alternate-ID permission checks for message search, incoming feeds, calls and scheduled events. Earlier versions could return unrelated chats when a read rule was saved against an alternate ID.
- Cancel superseded search requests, show progress and timeout feedback, and record slow database lookups without search text.
- Skip repeated About requests when the linked browser lacks the required WhatsApp method. Keep the remaining contact details available.

## 1.1.4

- Look up individual contacts directly and fall back to their chat. Report unavailable About data separately with a diagnostic reference.
- Recover from a closed browser or crashed page and ignore stale snapshot failures after a disconnect.
- Add a read-only per-profile connection status tool, timestamped connection phases, sampled network errors, slow and failed request logging, and fatal process diagnostics.
- Reduce routine bridge log noise and redact URLs, chat IDs and long numbers from error text.

## 1.1.3

- Retry only the affected profile if startup stalls for two minutes or WhatsApp authenticates without becoming ready. Keep its linked session and allow time to scan a pairing QR.
- Let reconnect and shutdown interrupt a stuck startup. Show retry progress in the selected account's status and remove the stale reconnect notice.

## 1.1.2

- Handle logout once per client and recover from page navigation failures without interrupting other accounts.
- Close failed browser sessions before retrying, allow more time for startup and keep linked sessions on transient disconnects.
- Strip device suffixes from group author IDs before contact lookup.
- Close webhook connections after each response to reduce stale socket resets without retrying message sends.

## 1.1.1

- Fix app image builds by reconciling the package lock during install; the 1.1.0 lockfile omitted the pinned `whatsapp-web.js` dependency.
- Use `npm install` for local setup until the committed lockfile is regenerated from the complete dependency manifest.

## 1.1.0

- Search message text across the local cache while filtering blocked chats before returning results.
- Add replies, contact mentions, polls, reactions, scheduled-event creation and RSVP, and sending audio, voice notes, documents, and stickers.
- Track incoming call notifications and synced call-log messages; expose permitted call records and cached scheduled events.
- Preserve WhatsApp Web community group links where available and expose linked groups with their permission-filtered metadata.
- Add the `parentGroupId` chat-storage migration.

## 1.0.9

- Refresh the setup and troubleshooting guidance, including how to find a failure by its request reference.
- Use the npm lockfile for repeatable app image and local development dependency installs.

## 1.0.8

- Fix an admin chat-list SQL error when searching or filtering chats instead of viewing the unfiltered recent list.

## 1.0.7

- Fix a syntax error in structured diagnostic frame logging that prevented the app from starting.

## 1.0.6

- Add structured, redacted failure logs with request references across HTTP, MCP, WhatsApp, OAuth, storage, and Home Assistant bridge operations.
- Classify transient dependency failures and retry safe connection, snapshot, event persistence, and bridge setup operations with bounded backoff; avoid retrying message sends or group creation when the outcome could be ambiguous.
- Show account connection and snapshot failures in the admin UI, include operation and request references in API errors, and retain visible chat data with backoff when auto-refresh fails.
- Report when a live WhatsApp event could not be persisted after bounded retries so the account does not silently appear fully current.
- Batch full contact, alias, and chat snapshots into a small number of database transactions to reduce event-loop blocking.
- Preserve cleanup and account-list updates when OAuth grant revocation fails during account deletion.

## 1.0.5

- Use the persisted chat activity value for recent-chat ordering instead of recalculating it from message history on each query.
- Refresh all currently loaded chat rows in one database request rather than sequentially refetching each page.
- Update chat activity directly when each message is persisted, and backfill existing activity values once.

## 1.0.4

- Reuse a successful per-account WhatsApp chat and contact snapshot for up to 24 hours, while continuing to persist incremental messages and contact updates.
- Add a Refresh chats and contacts action that forces a full snapshot for the selected connected account.
- Reuse contact records while syncing chats and messages to avoid repeated contact lookups.

## 1.0.3

- Show the active account name and endpoint in the account and chat sections, and include the account slug in the selector.
- Clear a previously stored saved contact name when WhatsApp explicitly reports that no saved name remains; preserve it when an update omits those fields.

## 1.0.2

- Preserve the actual whatsapp-web.js startup exception and stack in app logs, and report the selected Chromium executable to diagnose QR startup failures.
- Normalize CommonJS and ESM package exports when loading whatsapp-web.js.

## 1.0.1

- Automatically request a new pairing QR when WhatsApp logs out a linked session; add a Reconnect and show QR action for disconnected accounts.
- Add account deletion with confirmation, removing its linked-device session, synced data, permissions, MCP token, and OAuth grants, then syncing the Home Assistant bridge account list.

## 1.0.0

- Replace the Baileys socket client with whatsapp-web.js running in headless Chromium; account slots must be paired again after upgrading from 0.x, while account settings, permissions, stored messages, and MCP tokens are retained.
- Read saved address-book names from WhatsApp Web and retain the WhatsApp profile name as a separate fallback.
- Normalize WhatsApp Web `@c.us` contact IDs to the existing `@s.whatsapp.net` storage format.
- Bundle Chromium and FFmpeg in the app image for WhatsApp Web session and media support.

## 0.1.18

- Store an address-book name separately from the WhatsApp profile name when the adapter provides it; preserve that priority across later profile-only updates.
- Log OAuth callback receipt and sanitized rejection reasons to identify missing, malformed, or expired callback state without logging credentials or state values.

## 0.1.17

- Replace the chat access rules form with a three-way Blocked, Read only, and Read and send control on each chat; delay filter-driven removal by five seconds after a change.
- Prefer the contact's saved address-book name over WhatsApp profile names.
- Add an optional `whatsapp:send` OAuth scope that exposes `send_message` for chats with Read and send permission. Mark sending as destructive and require explicit approval for each recipient and message.

## 0.1.16

- Refresh the visible Chats list automatically every five seconds while the administration page is open, preserving its search, permission filter, and loaded pages.
- Remove the manual Refresh chats button.

## 0.1.15

- Replace account-wide allow-all and send toggles with block-by-default chat permissions: blocked by default, read-only, or read and send.
- Add a Chats filter for account-default, read-only, and read-and-send permissions.
- Migrate existing explicit allow rules to read-only or read-and-send based on the prior account send setting; remove legacy block rules and make all accounts default to blocked.

## 0.1.14

- Add the read-only `list_incoming_messages` incremental feed across permitted chats, with per-account resumable cursors and a two-hour original-message age cap.
- Migrate existing message storage to preserve ingestion order while excluding pre-migration history from feed bootstrap.
- Align the app package and MCP server identification with app version 0.1.14.

## 0.1.13

- Allow the bridge integration to load when no legacy YAML configuration is present.
- Bump the bundled bridge integration to 0.1.10 so existing installs receive the startup fix.

## 0.1.12

- Keep retrying bridge setup after the Home Assistant restart needed to load newly installed integration code.
- Avoid reloading the bridge config entry when its account list has not changed.

## 0.1.11

- Update the ChatGPT connection troubleshooting steps for the automatic bridge setup.

## 0.1.10

- Bundle and automatically install or update the WhatsApp MCP Bridge integration from the app.
- Create the bridge config entry through the Home Assistant Core API and register account webhooks from the app's account list.
- Show a Home Assistant notification requesting a restart after the bridge integration is first installed or updated.
- Add app and Home Assistant debug logs for bridge installation, account synchronization, webhook forwarding, and upstream errors.
