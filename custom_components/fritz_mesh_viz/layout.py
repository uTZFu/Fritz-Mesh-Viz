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


MAX_POINTS = 400
MAX_CONTEXT = 60
MAX_WALLS = 2000


def _points(raw: Any, limit: int = MAX_POINTS) -> list[list[float]]:
    """Polygon als Liste [x, z] – ungültige Punkte werden verworfen."""
    out: list[list[float]] = []
    if not isinstance(raw, list):
        return out
    for p in raw[:limit]:
        if isinstance(p, (list, tuple)) and len(p) == 2:
            x, z = _num(p[0]), _num(p[1])
            if x is not None and z is not None:
                out.append([round(x, 2), round(z, 2)])
    return out


def sanitize(raw: Any) -> dict:
    """Nur bekannte Felder und Zahlen im erlaubten Bereich übernehmen."""
    out: dict = {"rooms": {}, "nodes": {}, "floors": {}, "walls": {}, "building": None, "context": [], "context_h": [], "gap": None, "geo": None, "rot": 0, "h3d": False, "house": True}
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
            # HA-Zuordnung zum Zeitpunkt des Platzierens: ändert sie sich, gilt die Platzierung als veraltet
            for k in ("fa", "aa"):
                if isinstance(n.get(k), str) and len(n[k]) <= 128:
                    entry[k] = n[k]
            if n.get("pin") is True:
                entry["pin"] = True               # bewusst auf andere Etage gelegt
            out["nodes"][key] = entry
    floors = raw.get("floors")
    if isinstance(floors, dict):
        for key, f in list(floors.items())[:200]:
            if not isinstance(f, dict) or not isinstance(key, str) or len(key) > 128:
                continue
            vals = [_num(f.get(k)) for k in ("x", "z", "w", "d")]
            if None in vals or vals[2] <= 0 or vals[3] <= 0:
                continue
            entry = dict(zip(("x", "z", "w", "d"), vals))
            elev, fh = _num(f.get("elev")), _num(f.get("h"))
            if elev is not None and -200 <= elev <= 500:
                entry["elev"] = round(elev, 2)          # freie Höhe der Ebene in m (Keller negativ)
            if fh is not None and 1 <= fh <= 30:
                entry["h"] = round(fh, 2)               # Geschosshöhe in m
            poly = _points(f.get("poly"), 64)
            if len(poly) >= 3:
                entry["poly"] = poly                    # Grundfläche als Polygon (Eckpunkte)
            out["floors"][key] = entry
    walls = raw.get("walls")
    if isinstance(walls, dict):
        for key, lst in list(walls.items())[:200]:
            if not isinstance(key, str) or len(key) > 128 or not isinstance(lst, list):
                continue
            clean = []
            for w in lst[:MAX_WALLS]:
                if isinstance(w, (list, tuple)) and len(w) == 4:
                    vals = [_num(v) for v in w]
                    if None not in vals:
                        clean.append([round(v, 2) for v in vals])
            if clean:
                out["walls"][key] = clean
    b = raw.get("building")
    if isinstance(b, dict):
        pts = _points(b.get("points"))
        if len(pts) >= 3:
            name = b.get("name")
            levels = _num(b.get("levels"))
            height = _num(b.get("height"))
            out["building"] = {"points": pts, "name": name[:80] if isinstance(name, str) else "",
                               "levels": levels, "osm_id": str(b.get("osm_id", ""))[:40],
                               "height": height if height is not None and 0 < height <= 400 else None}
    ctx = raw.get("context")
    if isinstance(ctx, list):
        hs = raw.get("context_h")
        hs = hs if isinstance(hs, list) else []
        for i, poly in enumerate(ctx[:MAX_CONTEXT]):
            pts = _points(poly, 200)
            if len(pts) >= 3:
                out["context"].append(pts)
                h = _num(hs[i]) if i < len(hs) else None
                out["context_h"].append(round(h, 1) if h is not None and 0 < h <= 400 else None)
    geo = raw.get("geo")
    if isinstance(geo, dict):
        lat, lon, ox, oz = (_num(geo.get(k)) for k in ("lat", "lon", "ox", "oz"))
        style = geo.get("style")
        if lat is not None and lon is not None and -90 <= lat <= 90 and -180 <= lon <= 180:
            out["geo"] = {"lat": round(lat, 6), "lon": round(lon, 6), "ox": round(ox or 0, 2), "oz": round(oz or 0, 2),
                          "style": style if style in ("off", "osm", "sat") else "off"}
    rot = _num(raw.get("rot"))
    if rot is not None:
        out["rot"] = round(((rot + 180) % 360) - 180, 1)
    out["h3d"] = raw.get("h3d") is True   # alt (v1.7), nur noch Kompatibilität
    out["house"] = raw.get("house") is not False
    gap = _num(raw.get("gap"))
    if gap is not None and 2 <= gap <= 40:
        out["gap"] = gap
    return out


class LayoutStore:
    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self.data: dict = sanitize({})

    async def async_load(self) -> None:
        self.data = sanitize(await self._store.async_load())

    async def async_save(self, raw: Any) -> None:
        self.data = sanitize(raw)
        await self._store.async_save(self.data)
