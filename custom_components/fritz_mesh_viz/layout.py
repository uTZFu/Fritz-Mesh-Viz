"""Persistente Speicherung der Karten-Anordnung (Räume und Geräte-Positionen)."""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from .const import DOMAIN

STORAGE_KEY = f"{DOMAIN}.layout"
STORAGE_VERSION = 1
MAX_ENTRIES = 5000
_LIMIT = 10000.0


def _num(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if -_LIMIT <= f <= _LIMIT else None


def sanitize(raw: Any) -> dict:
    """Nur bekannte Felder und Zahlen im erlaubten Bereich übernehmen."""
    out: dict = {"rooms": {}, "nodes": {}}
    if not isinstance(raw, dict):
        return out
    rooms = raw.get("rooms")
    if isinstance(rooms, dict):
        for key, r in list(rooms.items())[:MAX_ENTRIES]:
            if not isinstance(r, dict) or not isinstance(key, str) or len(key) > 128:
                continue
            vals = [_num(r.get(k)) for k in ("x", "z", "w", "d")]
            if None in vals or vals[2] <= 0 or vals[3] <= 0:
                continue
            out["rooms"][key] = dict(zip(("x", "z", "w", "d"), vals))
    nodes = raw.get("nodes")
    if isinstance(nodes, dict):
        for key, n in list(nodes.items())[:MAX_ENTRIES]:
            if not isinstance(n, dict) or not isinstance(key, str) or len(key) > 128:
                continue
            x, z = _num(n.get("x")), _num(n.get("z"))
            if x is None or z is None:
                continue
            entry = {"x": x, "z": z}
            floor = n.get("floor")
            if isinstance(floor, str) and len(floor) <= 128:
                entry["floor"] = floor
            out["nodes"][key] = entry
    return out


class LayoutStore:
    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.data: dict = {"rooms": {}, "nodes": {}}

    async def async_load(self) -> None:
        self.data = sanitize(await self._store.async_load())

    async def async_save(self, raw: Any) -> None:
        self.data = sanitize(raw)
        await self._store.async_save(self.data)
