"""Config flow für Fritz!Box Mesh Visualization."""

from __future__ import annotations

import logging

import voluptuous as vol

from homeassistant import config_entries

from .const import (
    CONF_FRITZ_HOST,
    CONF_FRITZ_PASSWORD,
    CONF_FRITZ_USER,
    CONF_UPDATE_INTERVAL,
    DEFAULT_HOST,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
)
from .fritz_api import FritzMeshClient, clean_host

_LOGGER = logging.getLogger(__name__)

SCHEMA = vol.Schema({
    vol.Required(CONF_FRITZ_HOST, default=DEFAULT_HOST): str,
    vol.Optional(CONF_FRITZ_USER, default=""): str,
    vol.Required(CONF_FRITZ_PASSWORD): str,
    vol.Optional(CONF_UPDATE_INTERVAL, default=DEFAULT_UPDATE_INTERVAL): vol.All(
        vol.Coerce(int), vol.Range(min=10, max=3600)
    ),
})


class FritzMeshVizConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(self, user_input=None):
        errors = {}

        # Das Panel ist global (/fritz-mesh) – nur eine Instanz zulassen
        if self._async_current_entries():
            return self.async_abort(reason="already_configured")

        if user_input is not None:
            host = clean_host(user_input[CONF_FRITZ_HOST])
            user = user_input.get(CONF_FRITZ_USER, "")
            pw   = user_input[CONF_FRITZ_PASSWORD]
            user_input = {**user_input, CONF_FRITZ_HOST: host}

            await self.async_set_unique_id(host)
            self._abort_if_unique_id_configured()

            client = FritzMeshClient(self.hass, host, user, pw)
            if await client.test_connection():
                return self.async_create_entry(
                    title=f"Fritz!Box @ {host}",
                    data=user_input,
                )
            errors["base"] = "cannot_connect"

        return self.async_show_form(
            step_id="user",
            data_schema=self.add_suggested_values_to_schema(
                SCHEMA,
                {k: v for k, v in (user_input or {}).items() if k != CONF_FRITZ_PASSWORD},
            ),
            errors=errors,
        )
