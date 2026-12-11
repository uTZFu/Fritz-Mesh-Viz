"""Home Mesh – Home Assistant Integration (Fritz!Box, Zigbee, Bluetooth, Matter/Thread)."""

from __future__ import annotations

import logging
from datetime import timedelta
from pathlib import Path

import voluptuous as vol

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .const import (
    CONF_FRITZ_HOST,
    CONF_FRITZ_PASSWORD,
    CONF_FRITZ_USER,
    CONF_UPDATE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    DOMAIN,
    FRONTEND_DIR,
    OLD_PANEL_URL,
    PANEL_ICON,
    PANEL_JS_URL,
    PANEL_STATIC_URL,
    PANEL_TITLE,
    PANEL_URL,
)
from .fritz_api import FritzMeshClient
from .graph import build_graph
from .hotreload import async_hot_reload
from .layout import LayoutStore

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

PLATFORMS = ["update"]

_STATIC_REGISTERED = f"{DOMAIN}_static_registered"
LAYOUT_KEY = f"{DOMAIN}_layout_store"


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Einmalige Einrichtung: WebSocket-Command und statischer Pfad für das Panel."""
    websocket_api.async_register_command(hass, ws_get_mesh_data)
    websocket_api.async_register_command(hass, ws_get_layout)
    websocket_api.async_register_command(hass, ws_set_layout)

    async def _hot_reload(call: ServiceCall) -> None:
        """Neuen Code nach einem HACS-Update ohne Neustart aktivieren."""
        hass.async_create_background_task(async_hot_reload(hass), f"{DOMAIN}_hot_reload")

    hass.services.async_register(DOMAIN, "reload_code", _hot_reload)

    if not hass.data.get(_STATIC_REGISTERED):
        frontend_path = Path(__file__).parent / FRONTEND_DIR
        await hass.http.async_register_static_paths(
            [StaticPathConfig(PANEL_STATIC_URL, str(frontend_path), False)]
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

    # Kein first_refresh: Ist die Fritz!Box gerade nicht erreichbar, sollen
    # Zigbee/Bluetooth/Matter trotzdem angezeigt werden.
    await coordinator.async_refresh()
    coordinator.client = client  # für die Diagnose
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator

    # Falls noch ein Panel von einem früheren Lauf existiert, zuerst entfernen
    for url in (PANEL_URL, OLD_PANEL_URL):
        frontend.async_remove_panel(hass, url, warn_if_unknown=False)

    await panel_custom.async_register_panel(
        hass,
        webcomponent_name="home-mesh-panel",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        frontend_url_path=PANEL_URL,
        config={"entry_id": entry.entry_id},
        require_admin=False,
        js_url=PANEL_JS_URL,
    )

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    _LOGGER.info("Home Mesh Panel bereit unter /%s", PANEL_URL)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    frontend.async_remove_panel(hass, PANEL_URL, warn_if_unknown=False)
    hass.data.get(DOMAIN, {}).pop(entry.entry_id, None)
    return unloaded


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
    if coordinator.last_update_success:
        fd = coordinator.data or {}
        meta = fd.get("meta") or {}
        routers = sum(1 for n in fd.get("nodes", []) if n.get("type") in ("master", "repeater"))
        fritz_status = f"{len(fd.get('nodes', []))} Geräte, {routers} Router ({meta.get('source', '?')})"
        if meta.get("tr064_error"):
            fritz_status += f" – TR-064: {meta['tr064_error']}"
    else:
        fritz_status = f"Fehler: {coordinator.last_exception}"

    try:
        result = await build_graph(hass, coordinator.data, fritz_status)
    except Exception as exc:  # noqa: BLE001
        _LOGGER.exception("Graph konnte nicht erstellt werden")
        connection.send_error(msg["id"], "graph_failed", str(exc))
        return
    connection.send_result(msg["id"], result)


async def _layout_store(hass: HomeAssistant) -> LayoutStore:
    store = hass.data.get(LAYOUT_KEY)
    if store is None:
        store = LayoutStore(hass)
        await store.async_load()
        hass.data[LAYOUT_KEY] = store
    return store


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/get_layout"})
@websocket_api.async_response
async def ws_get_layout(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict
) -> None:
    store = await _layout_store(hass)
    connection.send_result(msg["id"], store.data)


@websocket_api.websocket_command(
    {vol.Required("type"): f"{DOMAIN}/set_layout", vol.Required("layout"): dict}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_layout(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict
) -> None:
    store = await _layout_store(hass)
    await store.async_save(msg["layout"])
    connection.send_result(msg["id"], store.data)
