"""Integrationscode neu laden – ohne Neustart von Home Assistant.

Python-Module bleiben in ``sys.modules`` und im Loader-Cache von Home Assistant
hängen, auch wenn sich die Dateien auf der Platte ändern. Deshalb reicht ein
normales „Neu laden“ des Eintrags nicht. Dieser Ablauf entlädt die Einträge,
wirft die Module und Loader-Caches der Integration weg, importiert alles frisch
und richtet die Einträge wieder ein.

Grenzen: Ändert sich eine *Abhängigkeit* (``requirements`` im Manifest) oder
ein anderes Python-Paket, ist weiterhin ein Neustart nötig. Das Browser-Frontend
(JS) wird erst nach dem Neuladen der Browserseite (F5) aktualisiert.
"""

from __future__ import annotations

import asyncio
import importlib
import logging
import sys

from homeassistant.components import persistent_notification
from homeassistant.core import HomeAssistant

_LOGGER = logging.getLogger(__name__)

DOMAIN = "fritz_mesh_viz"
PKG = f"custom_components.{DOMAIN}"
RESTART_NOTIFICATION = f"{DOMAIN}_restart"


def purge_caches(hass: HomeAssistant) -> int:
    """Module und Loader-Caches der Integration verwerfen. Gibt die Zahl entfernter Module zurück."""
    from homeassistant import loader

    gone = [m for m in sys.modules if m == PKG or m.startswith(PKG + ".")]
    for name in gone:
        del sys.modules[name]
    importlib.invalidate_caches()
    for key in (loader.DATA_COMPONENTS, loader.DATA_MISSING_PLATFORMS):
        cache = hass.data.get(key)
        if isinstance(cache, dict):
            for k in [k for k in cache if k == DOMAIN or str(k).startswith(DOMAIN + ".")]:
                cache.pop(k, None)
    integrations = hass.data.get(loader.DATA_INTEGRATIONS)
    if isinstance(integrations, dict):
        integrations.pop(DOMAIN, None)
    hass.data.pop(loader.DATA_CUSTOM_COMPONENTS, None)   # Manifest (Version) neu einlesen
    hass.data.pop(f"{DOMAIN}_layout_store", None)         # alte Store-Klasse nicht weiterverwenden
    return len(gone)


async def async_hot_reload(hass: HomeAssistant) -> bool:
    """Alle Einträge entladen, Code neu importieren, Einträge neu einrichten (nie zwei gleichzeitig)."""
    lock = hass.data.setdefault(f"{DOMAIN}_reload_lock", asyncio.Lock())
    if lock.locked():
        _LOGGER.debug("Neuladen läuft bereits")
        return False
    async with lock:
        return await _hot_reload(hass)


async def _hot_reload(hass: HomeAssistant) -> bool:
    from homeassistant import loader

    entries = list(hass.config_entries.async_entries(DOMAIN))
    try:
        for entry in entries:
            if not await hass.config_entries.async_unload(entry.entry_id):
                raise RuntimeError("Eintrag ließ sich nicht entladen")
        removed = purge_caches(hass)
        integration = await loader.async_get_integration(hass, DOMAIN)
        component = await integration.async_get_component()      # frischer Import
        await component.async_setup(hass, {})                    # WebSocket-Befehle/Dienste neu registrieren
        for entry in entries:
            await hass.config_entries.async_setup(entry.entry_id)
        _LOGGER.info("Home Mesh: Code neu geladen (%s Module, Version %s)", removed, integration.version)
        persistent_notification.async_dismiss(hass, RESTART_NOTIFICATION)
        return all(e.state.value == "loaded" for e in entries)
    except Exception as exc:  # noqa: BLE001
        _LOGGER.error("Neuladen ohne Neustart fehlgeschlagen: %s", exc, exc_info=True)
        persistent_notification.async_create(
            hass,
            "Das Update wurde installiert, ließ sich aber nicht im laufenden Betrieb aktivieren "
            f"({exc}). Bitte Home Assistant neu starten.",
            title="Home Mesh: Neustart erforderlich", notification_id=RESTART_NOTIFICATION)
        return False
