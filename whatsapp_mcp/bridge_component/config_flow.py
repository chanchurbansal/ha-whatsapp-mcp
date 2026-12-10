"""Create the WhatsApp MCP Bridge entry for the companion app."""

from homeassistant import config_entries

from . import DOMAIN


class WhatsAppMCPBridgeConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Set up the bridge without requiring YAML configuration."""

    VERSION = 1

    async def async_step_user(self, user_input=None):
        """Create the single app-managed bridge entry."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        return self.async_create_entry(title="WhatsApp MCP Bridge", data={})
