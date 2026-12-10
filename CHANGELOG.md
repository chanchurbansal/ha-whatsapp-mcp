# Changelog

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
