"""Route WhatsApp MCP through Home Assistant's existing HTTPS endpoint."""

import asyncio
import re

from aiohttp import ClientError, ClientTimeout, web
from homeassistant.components import webhook
from homeassistant.components.http import HomeAssistantView
from homeassistant.helpers.aiohttp_client import async_get_clientsession
import voluptuous as vol

DOMAIN = "whatsapp_mcp_bridge"
UPSTREAM = "http://54511ec4-whatsapp-mcp:8098"
ACCOUNT = r"[a-z0-9][a-z0-9_-]{0,47}"
WEBHOOK_PREFIX = "whatsapp_mcp_"
LIMIT = 23 * 1024 * 1024
REQUEST_HEADERS = {"accept", "authorization", "content-type", "mcp-protocol-version", "origin"}
RESPONSE_HEADERS = {
    "allow", "cache-control", "content-security-policy", "content-type", "location",
    "referrer-policy", "www-authenticate", "x-content-type-options",
}
CONFIG_SCHEMA = vol.Schema(
    {DOMAIN: {vol.Required("accounts"): [vol.Match(rf"^{ACCOUNT}$")]}},
    extra=vol.ALLOW_EXTRA,
)


async def async_setup(hass, config):
    """Register only configured account webhooks and the app's OAuth paths."""
    account_ids = frozenset(config[DOMAIN]["accounts"])
    session = async_get_clientsession(hass)

    async def forward(request, path):
        if request.content_length is not None and request.content_length > LIMIT:
            return web.Response(status=413)
        body = bytearray()
        try:
            async for chunk in request.content.iter_chunked(65536):
                body.extend(chunk)
                if len(body) > LIMIT:
                    return web.Response(status=413)
            headers = {key: value for key, value in request.headers.items() if key.lower() in REQUEST_HEADERS}
            # Preserve the OAuth form's query values without accepting an upstream URL from the caller.
            async with session.request(
                request.method, UPSTREAM + path, params=list(request.query.items()),
                headers=headers, data=bytes(body) if body else None,
                allow_redirects=False, timeout=ClientTimeout(total=40),
            ) as response:
                forwarded = {key: value for key, value in response.headers.items() if key.lower() in RESPONSE_HEADERS}
                return web.Response(status=response.status, headers=forwarded, body=await response.read())
        except (ClientError, asyncio.TimeoutError):
            return web.Response(status=502, text="WhatsApp MCP is unavailable.")

    async def handle_webhook(_hass, webhook_id, request):
        return await forward(request, "/api/webhook/" + webhook_id)

    for account in account_ids:
        webhook.async_register(
            hass, DOMAIN, "WhatsApp MCP", WEBHOOK_PREFIX + account, handle_webhook,
            local_only=False, allowed_methods=("GET", "POST"),
        )

    class OAuthView(HomeAssistantView):
        url = "/oauth/whatsapp/{operation}"
        name = "whatsapp_mcp_bridge:oauth"
        requires_auth = False

        async def get(self, request, operation):
            if operation not in {"authorize", "ha-callback"}:
                return web.Response(status=404)
            return await forward(request, "/oauth/whatsapp/" + operation)

        async def post(self, request, operation):
            if operation not in {"register", "token", "revoke"}:
                return web.Response(status=404)
            return await forward(request, "/oauth/whatsapp/" + operation)

    class ResourceMetadataView(HomeAssistantView):
        url = "/.well-known/oauth-protected-resource/api/webhook/{webhook_id}"
        name = "whatsapp_mcp_bridge:resource_metadata"
        requires_auth = False

        async def get(self, request, webhook_id):
            if not webhook_id.startswith(WEBHOOK_PREFIX) or webhook_id[len(WEBHOOK_PREFIX):] not in account_ids:
                return web.Response(status=404)
            return await forward(request, "/.well-known/oauth-protected-resource/api/webhook/" + webhook_id)

    class IssuerMetadataView(HomeAssistantView):
        url = "/.well-known/oauth-authorization-server/oauth/whatsapp"
        name = "whatsapp_mcp_bridge:issuer_metadata"
        requires_auth = False

        async def get(self, request):
            return await forward(request, self.url)

    class AdminCheckView(HomeAssistantView):
        url = "/api/whatsapp_mcp_bridge/admin"
        name = "whatsapp_mcp_bridge:admin"

        async def get(self, request):
            user = request["hass_user"]
            return web.Response(status=204 if user.is_admin and user.is_active and not user.system_generated else 403)

    for view in (OAuthView, ResourceMetadataView, IssuerMetadataView, AdminCheckView):
        hass.http.register_view(view)
    return True
