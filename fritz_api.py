"""Fritz!Box Mesh API via login_sid.lua + data.lua page=homeNet (FRITZ!OS 8)."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import xml.etree.ElementTree as ET

import aiohttp

_LOGGER = logging.getLogger(__name__)
EMPTY_SID = "0000000000000000"


def _clean_host(host: str) -> str:
    return re.sub(r"^https?://", "", host).strip().strip("/")


def _md5(challenge: str, password: str) -> str:
    raw = f"{challenge}-{password}"
    return f"{challenge}-{hashlib.md5(raw.encode('utf-16-le')).hexdigest()}"


def _pbkdf2(challenge: str, password: str) -> str:
    p  = challenge.split("$")
    h1 = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(p[2]), int(p[1]))
    h2 = hashlib.pbkdf2_hmac("sha256", h1, bytes.fromhex(p[4]), int(p[3]))
    return f"{p[4]}${h2.hex()}"


async def _login(
    session: aiohttp.ClientSession, host: str, user: str, password: str
) -> str:
    timeout = aiohttp.ClientTimeout(total=15)
    async with session.get(
        f"http://{host}/login_sid.lua?version=2", timeout=timeout
    ) as r:
        r.raise_for_status()
        root = ET.fromstring(await r.text())

    sid       = (root.findtext("SID") or "").strip()
    challenge = (root.findtext("Challenge") or "").strip()
    if sid and sid != EMPTY_SID:
        return sid

    response = (
        _pbkdf2(challenge, password)
        if challenge.startswith("2$")
        else _md5(challenge, password)
    )

    async with session.post(
        f"http://{host}/login_sid.lua?version=2",
        data={"username": user, "response": response},
        timeout=timeout,
    ) as r:
        r.raise_for_status()
        root = ET.fromstring(await r.text())

    sid   = (root.findtext("SID") or "").strip()
    block = (root.findtext("BlockTime") or "0").strip()
    if not sid or sid == EMPTY_SID:
        raise PermissionError(f"Login fehlgeschlagen (BlockTime={block}s)")

    _LOGGER.debug("Fritz!Box Login OK (SID=%s)", sid)
    return sid


async def _post_page(
    session: aiohttp.ClientSession, host: str, sid: str, page: str
) -> dict | None:
    try:
        async with session.post(
            f"http://{host}/data.lua",
            data={"sid": sid, "page": page, "lang": "de"},
            timeout=aiohttp.ClientTimeout(total=15),
        ) as r:
            if r.status != 200:
                return None
            return json.loads(await r.text())
    except Exception as exc:
        _LOGGER.warning("data.lua page=%s: %s", page, exc)
        return None


async def test_connection(host: str, user: str, password: str) -> bool:
    host = _clean_host(host)
    try:
        async with aiohttp.ClientSession() as session:
            sid  = await _login(session, host, user, password)
            resp = await _post_page(session, host, sid, "homeNet")
            return resp is not None and "data" in resp
    except PermissionError as exc:
        _LOGGER.warning("Auth: %s", exc)
        return False
    except Exception as exc:
        _LOGGER.warning("test_connection: %s", exc)
        return False


async def fetch_mesh_data(host: str, user: str, password: str) -> dict:
    host = _clean_host(host)
    async with aiohttp.ClientSession() as session:
        sid  = await _login(session, host, user, password)
        resp = await _post_page(session, host, sid, "homeNet")

    if not resp:
        _LOGGER.error("homeNet lieferte keine Daten")
        return {"nodes": [], "links": []}

    return _process(resp.get("data", {}))


# ─────────────────────────────────────────────────────────────────────────────
# Datenverarbeitung – basierend auf echtem FRITZ!OS 8 homeNet-Format
#
# Struktur eines Geräts:
#   UID, parent, dist, category, conn, master, children
#   nameinfo:  {name}
#   ipinfo:    "192.168.1.x"  ← STRING, kein Dict!
#   stateinfo: {active, online, ...}
#   conninfo:  {kind, speed, desc, bandinfo: [{desc, speed_tx, speed_rx, radio}]}
#   detailinfo: {edit: {params: {dev: ...}}}
# ─────────────────────────────────────────────────────────────────────────────

def _parse_band(desc: str) -> str:
    """Parst Band aus Fritz!Box desc-String wie '5 GHz', '2,4 GHz', '6 GHz'."""
    d = desc.lower().replace(",", ".")
    if "6" in d and "ghz" in d: return "6"
    if "5" in d and "ghz" in d: return "5"
    if "2.4" in d:              return "2.4"
    if "2" in d and "ghz" in d: return "2.4"
    return "unknown"


def _parse_speed(val) -> int:
    """
    Parst Mbit/s aus Fritz!Box Speed-Werten – robust gegen alle Formate:
      195        → 195
      "195 Mbit/s" → 195
      "1 Gbit/s"   → 1000
      "720 Mbit/s" → 720
    """
    if val is None:                  return 0
    if isinstance(val, (int, float)): return int(val)
    s = str(val).strip().lower()
    m = re.search(r"([\d]+(?:[.,]\d+)?)", s)
    if not m: return 0
    num = float(m.group(1).replace(",", "."))
    if "gbit" in s or "gbps" in s:
        return int(num * 1000)
    return int(num)


def _extract_band_and_speed(d: dict) -> tuple[str, int, int]:
    """
    Extrahiert Band + RX/TX aus conninfo.bandinfo.
    Gibt (band, speed_tx_mbit, speed_rx_mbit) zurück.
    Bei mehreren Bändern (MLO) wird das schnellste gewählt.
    """
    conninfo = d.get("conninfo")
    if not isinstance(conninfo, dict):
        conn = str(d.get("conn") or "").lower()
        cat  = str(d.get("category") or "").lower()
        if conn == "lan" or cat == "lan":
            return "LAN", 0, 0
        return "unknown", 0, 0

    kind = str(conninfo.get("kind") or "").lower()
    if kind == "lan":
        speed = _parse_speed(conninfo.get("speed_tx") or conninfo.get("speed") or 0)
        return "LAN", speed, speed

    bandinfo = conninfo.get("bandinfo") or []
    if not isinstance(bandinfo, list) or not bandinfo:
        desc = str(conninfo.get("desc") or "")
        band = _parse_band(desc) if desc else "unknown"
        tx   = _parse_speed(conninfo.get("speed_tx") or 0)
        rx   = _parse_speed(conninfo.get("speed_rx") or 0)
        return band, tx, rx

    # Bestes Band wählen (höchster speed_tx)
    best = max(
        (b for b in bandinfo if isinstance(b, dict)),
        key=lambda b: _parse_speed(b.get("speed_tx", 0)),
        default=bandinfo[0] if bandinfo else {}
    )
    desc = str(best.get("desc") or "")
    band = _parse_band(desc)
    tx   = _parse_speed(best.get("speed_tx") or 0)
    rx   = _parse_speed(best.get("speed_rx") or 0)
    return band, tx, rx


def _extract_ip(d: dict) -> str:
    """ipinfo ist in FRITZ!OS 8 ein direkter String, kein Dict."""
    ip = d.get("ipinfo")
    if isinstance(ip, str):  return ip
    if isinstance(ip, dict): return ip.get("ip") or ip.get("ipv4") or ""
    return ""


def _process(data: dict) -> dict:
    devices_list: list[dict] = data.get("devices", [])
    topology: dict           = data.get("topology", {})
    root_uid: str            = topology.get("rootuid", "")
    topo_devs: dict          = topology.get("devices", {})

    _LOGGER.info("homeNet: %d Geräte, root=%s", len(devices_list), root_uid)

    by_uid: dict[str, dict] = {d["UID"]: d for d in devices_list if "UID" in d}

    # Repeater: hat Kinder + master=True + nicht Root
    repeater_uids: set[str] = set()
    for d in devices_list:
        uid      = d.get("UID", "")
        children = d.get("children") or []
        is_ap    = bool(d.get("master", False))
        cat      = str(d.get("category") or "").lower()
        if uid != root_uid and (is_ap or "repeater" in cat) and children:
            repeater_uids.add(uid)

    nodes: list[dict] = []
    for d in devices_list:
        uid  = d.get("UID", "")
        dist = int(d.get("dist") or 0)

        if uid == root_uid or (dist == 0 and uid and not d.get("parent")):
            kind = "master"
        elif uid in repeater_uids:
            kind = "repeater"
        else:
            kind = "client"

        # Aktiv-Status
        state  = d.get("stateinfo") or {}
        if isinstance(state, dict):
            active = bool(state.get("active", state.get("online", True)))
        else:
            active = True

        # Name
        nameinfo = d.get("nameinfo") or {}
        name = (nameinfo.get("name") if isinstance(nameinfo, dict) else None) or uid

        # IP (String in OS 8!)
        ip = _extract_ip(d)

        # MAC: nicht direkt in homeNet verfügbar – leer lassen
        mac = ""

        # Modell / Firmware
        detailinfo = d.get("detailinfo") or {}
        model      = (detailinfo.get("model") if isinstance(detailinfo, dict) else None) or d.get("boxType") or ""
        firmware   = ""
        vi = d.get("versioninfo")
        if isinstance(vi, dict):
            firmware = vi.get("version", "")

        # Band + Speed aus conninfo.bandinfo
        band, tx, rx = _extract_band_and_speed(d)

        # Alle Bänder für Tooltip (bei MLO-Geräten mehrere)
        all_bands: list[dict] = []
        conninfo = d.get("conninfo")
        if isinstance(conninfo, dict):
            for bi in (conninfo.get("bandinfo") or []):
                if isinstance(bi, dict) and bi.get("desc"):
                    all_bands.append({
                        "band":     _parse_band(bi["desc"]),
                        "desc":     bi["desc"],
                        "speed_tx": int(bi.get("speed_tx") or 0),
                        "speed_rx": int(bi.get("speed_rx") or 0),
                    })

        # Fritz-interne Geräte-ID für Links
        dev_id = (
            (detailinfo.get("edit", {}) or {}).get("params", {}).get("dev")
            if isinstance(detailinfo, dict) else None
        ) or uid

        nodes.append({
            "id":        uid,
            "dev_id":    dev_id,       # für HA-Link
            "name":      name,
            "model":     model,
            "firmware":  firmware,
            "type":      kind,
            "active":    active,
            "mac":       mac,
            "ip":        ip,
            "band":      band,
            "all_bands": all_bands,    # alle Bänder (MLO)
            "rssi":      None,         # homeNet liefert kein RSSI
            "tx":        tx,
            "rx":        rx,
            "dist":      dist,
            "category":  str(d.get("category") or ""),
            "conn":      str(d.get("conn") or ""),
        })

    # Links aus parent-Beziehungen
    links: list[dict] = []
    seen:  set[str]   = set()

    for d in devices_list:
        uid    = d.get("UID", "")
        parent = d.get("parent") or (topo_devs.get(uid) or {}).get("parent") or ""
        if not parent or parent not in by_uid:
            continue

        link_id = f"{parent}↔{uid}"
        if link_id in seen:
            continue
        seen.add(link_id)

        band, tx, rx = _extract_band_and_speed(d)

        links.append({
            "source":           parent,
            "target":           uid,
            "type":             "LAN" if band == "LAN" else "WLAN",
            "band":             band,
            "rssi":             None,
            "cur_data_rate_rx": rx,
            "cur_data_rate_tx": tx,
            "max_data_rate":    0,
            "cur_availability": 0,
        })

    _LOGGER.info("Verarbeitet: %d Knoten, %d Links", len(nodes), len(links))
    return {"nodes": nodes, "links": links}
