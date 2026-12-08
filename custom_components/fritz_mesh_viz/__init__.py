"""Fritz!Box Mesh Visualization – Home Assistant Integration."""

from __future__ import annotations

import logging
from datetime import timedelta
from pathlib import Path

import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .const import (
    CONF_FRITZ_HOST,
    CONF_FRITZ_PASSWORD,
    CONF_FRITZ_USER,
    CONF_UPDATE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
    PANEL_ICON,
    PANEL_JS_FILE,
    PANEL_JS_URL,
    PANEL_STATIC_URL,
    PANEL_TITLE,
    PANEL_URL,
)
from .fritz_api import FritzMeshClient

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

_STATIC_REGISTERED = f"{DOMAIN}_static_registered"


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Einmalige Einrichtung: WebSocket-Command und statischer Pfad für das Panel."""
    websocket_api.async_register_command(hass, ws_get_mesh_data)

    if not hass.data.get(_STATIC_REGISTERED):
        js_path = Path(__file__).parent / PANEL_JS_FILE
        await hass.http.async_register_static_paths(
            [StaticPathConfig(f"{PANEL_STATIC_URL}/{PANEL_JS_FILE}", str(js_path), False)]
        )
        hass.data[_STATIC_REGISTERED] = True
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    client = FritzMeshClient(
        hass,
        entry.data[CONF_FRITZ_HOST],
        entry.data.get(CONF_FRITZ_USER, ""),
        entry.data[CONF_FRITZ_PASSWORD],
    )
    interval = entry.data.get(CONF_UPDATE_INTERVAL, DEFAULT_UPDATE_INTERVAL)

    async def _fetch() -> dict:
        try:
            return await client.fetch_mesh_data()
        except Exception as exc:
            raise UpdateFailed(str(exc)) from exc

    coordinator = DataUpdateCoordinator(
        hass,
        _LOGGER,
        config_entry=entry,
        name=DOMAIN,
        update_method=_fetch,
        update_interval=timedelta(seconds=interval),
    )

    await coordinator.async_config_entry_first_refresh()
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator

    # Falls noch ein Panel von einem früheren Lauf existiert, zuerst entfernen
    frontend.async_remove_panel(hass, PANEL_URL, warn_if_unknown=False)

    await panel_custom.async_register_panel(
        hass,
        webcomponent_name="fritz-mesh-visualization",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        frontend_url_path=PANEL_URL,
        config={"entry_id": entry.entry_id},
        require_admin=False,
        js_url=PANEL_JS_URL,
    )

    _LOGGER.info("Fritz Mesh Panel bereit unter /%s", PANEL_URL)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    frontend.async_remove_panel(hass, PANEL_URL, warn_if_unknown=False)
    hass.data.get(DOMAIN, {}).pop(entry.entry_id, None)
    return True


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/get_mesh_data"})
@websocket_api.async_response
async def ws_get_mesh_data(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    domain_data = hass.data.get(DOMAIN, {})
    if not domain_data:
        connection.send_error(msg["id"], "not_configured", "Integration nicht eingerichtet")
        return

    coordinator: DataUpdateCoordinator = next(iter(domain_data.values()))
    if coordinator.data is None:
        connection.send_error(msg["id"], "no_data", "Keine Mesh-Daten verfügbar")
        return

    connection.send_result(msg["id"], coordinator.data)
