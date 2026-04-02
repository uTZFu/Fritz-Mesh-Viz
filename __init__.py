"""Fritz!Box Mesh Visualization – Home Assistant Integration."""

from __future__ import annotations

import logging
import os
from datetime import timedelta

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .const import (
    CONF_FRITZ_HOST,
    CONF_FRITZ_PASSWORD,
    CONF_FRITZ_USER,
    CONF_UPDATE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
    PANEL_ICON,
    PANEL_JS_URL,
    PANEL_TITLE,
    PANEL_URL,
)
from .fritz_api import fetch_mesh_data

_LOGGER = logging.getLogger(__name__)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    host     = entry.data[CONF_FRITZ_HOST]
    user     = entry.data.get(CONF_FRITZ_USER, "")
    password = entry.data[CONF_FRITZ_PASSWORD]
    interval = entry.data.get(CONF_UPDATE_INTERVAL, DEFAULT_UPDATE_INTERVAL)

    # Prüfe ob JS-Datei vorhanden ist
    www_path = hass.config.path("www", "fritz-mesh-panel.js")
    if not os.path.exists(www_path):
        _LOGGER.error(
            "JS-Datei fehlt! Bitte kopieren: "
            "custom_components/fritz_mesh_viz/fritz-mesh-panel.js → www/fritz-mesh-panel.js"
        )

    async def _fetch() -> dict:
        try:
            return await fetch_mesh_data(host, user, password)
        except Exception as exc:
            raise UpdateFailed(str(exc)) from exc

    coordinator = DataUpdateCoordinator(
        hass,
        _LOGGER,
        name=DOMAIN,
        update_method=_fetch,
        update_interval=timedelta(seconds=interval),
    )

    await coordinator.async_config_entry_first_refresh()
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator

    # WebSocket-Command registrieren
    try:
        websocket_api.async_register_command(hass, ws_get_mesh_data)
    except Exception:
        pass  # Bereits registriert bei Reload – kein Problem

    # Panel registrieren
    from homeassistant.components.panel_custom import async_register_panel
    from homeassistant.components.frontend import async_remove_panel

    # Altes Panel entfernen falls vorhanden (z.B. nach Reload)
    try:
        async_remove_panel(hass, PANEL_URL)
    except (KeyError, ValueError):
        pass  # War nicht registriert

    await async_register_panel(
        hass,
        webcomponent_name="fritz-mesh-visualization",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        frontend_url_path=PANEL_URL,
        config={"entry_id": entry.entry_id},
        require_admin=False,
        js_url=PANEL_JS_URL,
    )

    _LOGGER.info("Fritz Mesh Panel bereit unter /%s (JS: %s)", PANEL_URL, PANEL_JS_URL)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    from homeassistant.components.frontend import async_remove_panel
    try:
        async_remove_panel(hass, PANEL_URL)
    except (KeyError, ValueError):
        pass
    hass.data[DOMAIN].pop(entry.entry_id, None)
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
