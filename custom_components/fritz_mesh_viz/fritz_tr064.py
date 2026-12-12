"""Mesh-Topologie über TR-064 (Hosts:1 → X_AVM-DE_GetMeshListPath).

Das ist der von AVM dokumentierte Weg zur vollständigen Mesh-Liste: alle Geräte
(Router, Repeater, Clients), jede Verbindung mit Band/Datenrate. Voraussetzungen
in der Fritz!Box: *Heimnetz → Netzwerk → Netzwerkeinstellungen → „Zugriff für
Anwendungen zulassen“* und ein Benutzer mit der Berechtigung „FRITZ!Box
Einstellungen“ (bzw. Smart Home).

Alle Funktionen sind fehlertolerant gegenüber leicht abweichenden Feldnamen.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import xml.etree.ElementTree as ET
from collections import deque
from urllib.parse import urlsplit

import aiohttp

_LOGGER = logging.getLogger(__name__)

TR064_PORT = 49000
CONTROL_URL = "/upnp/control/hosts"
SERVICE = "urn:dslforum-org:service:Hosts:1"
TIMEOUT = aiohttp.ClientTimeout(total=20)

_BAND_NAMES = {"2": "2.4", "5": "5", "6": "6"}


class TR064Error(Exception):
    """TR-064 nicht nutzbar (Meldung ist für die Statuszeile gedacht)."""


# ─────────────────────────────────────────────────────────────────────────────
# HTTP mit Digest-Authentifizierung (ohne Abhängigkeit von neueren aiohttp-Versionen)
# ─────────────────────────────────────────────────────────────────────────────

def _md5(text: str) -> str:
    return hashlib.md5(text.encode()).hexdigest()  # noqa: S324 – von TR-064 vorgegeben


def _digest_header(challenge: str, method: str, uri: str, user: str, password: str) -> str:
    params = dict(re.findall(r'(\w+)="?([^",]*)"?', challenge))
    realm, nonce = params.get("realm", ""), params.get("nonce", "")
    qop = params.get("qop", "").split(",")[0].strip()
    ha1 = _md5(f"{user}:{realm}:{password}")
    ha2 = _md5(f"{method}:{uri}")
    parts = [f'username="{user}"', f'realm="{realm}"', f'nonce="{nonce}"', f'uri="{uri}"']
    if qop:
        cnonce, nc = os.urandom(8).hex(), "00000001"
        response = _md5(f"{ha1}:{nonce}:{nc}:{cnonce}:{qop}:{ha2}")
        parts += [f'qop={qop}', f"nc={nc}", f'cnonce="{cnonce}"']
    else:
        response = _md5(f"{ha1}:{nonce}:{ha2}")
    parts.append(f'response="{response}"')
    if params.get("opaque"):
        parts.append(f'opaque="{params["opaque"]}"')
    parts.append("algorithm=MD5")
    return "Digest " + ", ".join(parts)


async def _request(session: aiohttp.ClientSession, method: str, url: str, user: str,
                   password: str, headers: dict | None = None, body: str | None = None) -> str:
    """Anfrage; bei 401 mit Digest-Challenge einmal authentifiziert wiederholen."""
    headers = dict(headers or {})
    for attempt in (0, 1):
        async with session.request(method, url, headers=headers, data=body, timeout=TIMEOUT) as r:
            if r.status == 401 and attempt == 0:
                challenge = r.headers.get("WWW-Authenticate", "")
                if "digest" not in challenge.lower():
                    raise TR064Error("HTTP 401 ohne Digest-Anmeldung")
                parts = urlsplit(url)
                uri = parts.path + (f"?{parts.query}" if parts.query else "")
                headers["Authorization"] = _digest_header(challenge, method, uri, user, password)
                continue
            if r.status == 401:
                raise TR064Error("Anmeldung abgelehnt (Benutzer/Passwort oder Berechtigung)")
            if r.status != 200:
                raise TR064Error(f"HTTP {r.status} bei {urlsplit(url).path}")
            return await r.text()
    raise TR064Error("Anmeldung fehlgeschlagen")


async def _soap(session, base: str, user: str, password: str, action: str) -> dict[str, str]:
    envelope = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
        f'<u:{action} xmlns:u="{SERVICE}"/></s:Body></s:Envelope>'
    )
    text = await _request(
        session, "POST", base + CONTROL_URL, user, password,
        headers={"Content-Type": 'text/xml; charset="utf-8"', "SOAPAction": f"{SERVICE}#{action}"},
        body=envelope,
    )
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise TR064Error(f"{action}: ungültige SOAP-Antwort") from exc
    return {el.tag.split("}")[-1]: (el.text or "") for el in root.iter() if len(el) == 0}


def _base(host: str) -> str:
    return f"http://{host.split(':')[0]}:{TR064_PORT}"


async def fetch_raw(session: aiohttp.ClientSession, host: str, user: str, password: str
                    ) -> tuple[dict, list[dict]]:
    """Mesh-JSON und Hostliste holen. Wirft TR064Error mit lesbarer Meldung."""
    base = _base(host)
    try:
        out = await _soap(session, base, user, password, "X_AVM-DE_GetMeshListPath")
        path = out.get("NewX_AVM-DE_MeshListPath")
        if not path:
            raise TR064Error("Fritz!Box liefert keinen Mesh-Pfad (FRITZ!OS zu alt?)")
        text = await _request(session, "GET", base + path if path.startswith("/") else path,
                              user, password)
        try:
            mesh = json.loads(text)
        except ValueError as exc:
            raise TR064Error("Mesh-Liste ist kein JSON") from exc
        if not isinstance(mesh, dict):
            raise TR064Error("Mesh-Liste hat unerwartetes Format")
    except (aiohttp.ClientError, TimeoutError) as exc:
        raise TR064Error(f"TR-064 auf Port {TR064_PORT} nicht erreichbar "
                         f"(„Zugriff für Anwendungen“ aktiviert?): {type(exc).__name__}") from exc

    hosts: list[dict] = []
    try:
        out = await _soap(session, base, user, password, "X_AVM-DE_GetHostListPath")
        hp = out.get("NewX_AVM-DE_HostListPath")
        if hp:
            hosts = parse_hostlist(await _request(session, "GET",
                                                  base + hp if hp.startswith("/") else hp, user, password))
    except (TR064Error, aiohttp.ClientError, TimeoutError) as exc:
        _LOGGER.debug("Hostliste nicht verfügbar (nur IP/Name fehlen): %s", exc)
    return mesh, hosts


def parse_hostlist(xml_text: str) -> list[dict]:
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    out = []
    for item in root.iter():
        if item.tag.split("}")[-1] != "Item":
            continue
        out.append({c.tag.split("}")[-1]: (c.text or "") for c in item})
    return out


# ─────────────────────────────────────────────────────────────────────────────
# Mesh-JSON → internes Format (wie fritz_api._process)
# ─────────────────────────────────────────────────────────────────────────────

def _mac(value) -> str:
    return re.sub(r"[^0-9a-f]", "", str(value or "").lower())


def _fmt_mac(value) -> str:
    h = _mac(value)
    return ":".join(h[i:i + 2] for i in range(0, len(h), 2)).upper() if len(h) == 12 else str(value or "")


def _mbit(value) -> int:
    """Datenrate: die Mesh-Liste liefert kbit/s."""
    try:
        return int(float(value) / 1000)
    except (TypeError, ValueError):
        return 0


def _itf_band(itf: dict) -> str:
    """Band einer WLAN-Schnittstelle: '2.4' | '5' | '6' | 'unknown'; 'LAN' für Kabel."""
    typ = str(itf.get("type") or "").upper()
    name = str(itf.get("name") or "")
    if typ == "LAN" or name.upper().startswith("LAN") or typ == "ETHERNET":
        return "LAN"
    m = re.search(r"(?<![0-9])([256])\s*G(?:HZ)?", name, re.I)
    if m:
        return _BAND_NAMES[m.group(1)]
    for key in ("frequency_band", "band", "wlan_band", "freq_band"):
        val = str(itf.get(key) or "")
        if re.search(r"2[.,]?4|2400", val):
            return "2.4"
        if re.search(r"(?<![0-9])6(?![0-9])|6000|6[.,]\d+ ?GHz", val):
            return "6"
        if re.search(r"(?<![0-9])5(?![0-9])|5000|5[.,]\d+ ?GHz", val):
            return "5"
    ch = itf.get("current_channel") or itf.get("channel")
    try:
        ch = int(ch)
    except (TypeError, ValueError):
        ch = 0
    if 1 <= ch <= 14:
        return "2.4"
    if 32 <= ch <= 177:
        return "5"
    return "unknown" if typ in ("WLAN", "WIFI", "") else "LAN"


def _link_band(link: dict, itf_a: dict | None, itf_b: dict | None) -> str:
    for itf in (itf_a, itf_b):
        if itf:
            b = _itf_band(itf)
            if b not in ("unknown",):
                return b
    typ = str(link.get("type") or "").upper()
    return "LAN" if typ == "LAN" else "unknown"


def _link_rssi(lk: dict) -> float | None:
    """Feldstärke einer WLAN-Verbindung aus dem Mesh-JSON, falls die Fritz!OS-Version sie liefert.

    Möglich sind RCPI-Werte (0..220, dBm = rcpi/2 − 110; 255 = unbekannt) oder direkte dBm-Werte.
    Alles außerhalb des plausiblen Bereichs −110…−10 dBm wird verworfen.
    """
    best = None
    for key in ("rx_rcpi", "tx_rcpi", "rcpi", "rssi", "signal_strength"):
        v = lk.get(key)
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            continue
        dbm = v if v < 0 else (v / 2 - 110 if 0 < v <= 220 else None)
        if dbm is not None and -110 <= dbm <= -10 and (best is None or dbm > best):
            best = float(dbm)
    return best


def parse_mesh(mesh: dict, hosts: list[dict] | None = None) -> dict:
    """Mesh-JSON (nodes → node_interfaces → node_links) in {nodes, links} umsetzen."""
    raw_nodes = [n for n in (mesh.get("nodes") or []) if isinstance(n, dict) and n.get("uid")]
    by_uid = {n["uid"]: n for n in raw_nodes}
    itf_by_uid: dict[str, dict] = {}
    for n in raw_nodes:
        for itf in n.get("node_interfaces") or []:
            if isinstance(itf, dict) and itf.get("uid"):
                itf_by_uid[itf["uid"]] = itf

    host_by_mac = {_mac(h.get("MACAddress")): h for h in (hosts or []) if h.get("MACAddress")}

    # Verbindungen einsammeln (jede steht in beiden Schnittstellen → nach uid entdoppeln)
    links_raw: dict[str, dict] = {}
    for n in raw_nodes:
        for itf in n.get("node_interfaces") or []:
            for lk in (itf.get("node_links") or []) if isinstance(itf, dict) else []:
                if not isinstance(lk, dict):
                    continue
                a, b = lk.get("node_1_uid"), lk.get("node_2_uid")
                if a not in by_uid or b not in by_uid:
                    continue
                state = str(lk.get("state") or "CONNECTED").upper()
                if state not in ("CONNECTED", "UP", "ACTIVE", "1"):
                    continue
                key = lk.get("uid") or "|".join(sorted((str(a), str(b), str(lk.get("node_interface_1_uid")))))
                links_raw.setdefault(key, lk)

    # Wurzel (Master) bestimmen
    def is_master(n):
        return str(n.get("mesh_role") or "").lower() == "master"

    master = next((n for n in raw_nodes if is_master(n)), None)
    if master is None:
        master = next((n for n in raw_nodes if "fritz!box" in str(n.get("device_name") or n.get("device_model") or "").lower()),
                      raw_nodes[0] if raw_nodes else None)

    # Richtung Eltern → Kind per Breitensuche ab dem Master
    adj: dict[str, list[tuple[str, dict]]] = {}
    for lk in links_raw.values():
        adj.setdefault(lk["node_1_uid"], []).append((lk["node_2_uid"], lk))
        adj.setdefault(lk["node_2_uid"], []).append((lk["node_1_uid"], lk))
    parent: dict[str, str] = {}
    if master:
        seen, queue = {master["uid"]}, deque([master["uid"]])
        while queue:
            cur = queue.popleft()
            for nb, _lk in adj.get(cur, []):
                if nb not in seen:
                    seen.add(nb)
                    parent[nb] = cur
                    queue.append(nb)

    links_out: list[dict] = []
    child_bands: dict[str, list[dict]] = {}
    connected: set[str] = set()
    for lk in links_raw.values():
        a, b = lk["node_1_uid"], lk["node_2_uid"]
        if parent.get(b) == a:
            src, dst = a, b
        elif parent.get(a) == b:
            src, dst = b, a
        else:
            src, dst = a, b
        ia, ib = itf_by_uid.get(lk.get("node_interface_1_uid")), itf_by_uid.get(lk.get("node_interface_2_uid"))
        band = _link_band(lk, ia, ib)
        rx, tx = _mbit(lk.get("cur_data_rate_rx")), _mbit(lk.get("cur_data_rate_tx"))
        if not rx and not tx:
            rx, tx = _mbit(lk.get("max_data_rate_rx")), _mbit(lk.get("max_data_rate_tx"))
        desc = "LAN" if band == "LAN" else ({"2.4": "2,4 GHz", "5": "5 GHz", "6": "6 GHz"}.get(band, "WLAN"))
        links_out.append({"source": src, "target": dst, "band": band, "desc": desc,
                          "cur_data_rate_rx": rx, "cur_data_rate_tx": tx,
                          "rssi": None if band == "LAN" else _link_rssi(lk)})
        child_bands.setdefault(dst, []).append(
            {"band": band, "desc": desc, "speed_rx": rx, "speed_tx": tx})
        connected.update((a, b))

    nodes_out: list[dict] = []
    for n in raw_nodes:
        uid = n["uid"]
        role = str(n.get("mesh_role") or "").lower()
        ntype = "master" if (master and uid == master["uid"]) else ("repeater" if role == "slave" else "client")
        macs = [_mac(i.get("mac_address")) for i in (n.get("node_interfaces") or []) if isinstance(i, dict)]
        macs = [m for m in macs if m]
        host = next((host_by_mac[m] for m in macs if m in host_by_mac), {})
        name = (n.get("device_name") or n.get("device_friendly_name") or host.get("HostName")
                or (macs and _fmt_mac(macs[0])) or uid)
        bands = child_bands.get(uid, [])
        main = max(bands, key=lambda x: x["speed_rx"] + x["speed_tx"]) if bands else {}
        active = ntype == "master" or uid in connected
        nodes_out.append({
            "id": uid, "name": str(name), "type": ntype,
            "model": n.get("device_model") or host.get("X_AVM-DE_Model") or "",
            "firmware": n.get("device_firmware_version") or "",
            "category": role,
            "ip": host.get("IPAddress", ""), "mac": _fmt_mac(macs[0]) if macs else "",
            "active": active,
            "band": main.get("band") or ("LAN" if ntype == "master" else "unknown"),
            "all_bands": bands,
            "tx": main.get("speed_tx", 0), "rx": main.get("speed_rx", 0),
        })

    routers = sum(1 for n in nodes_out if n["type"] in ("master", "repeater"))
    _LOGGER.info("TR-064 Mesh: %d Knoten (%d Router/Repeater), %d Verbindungen",
                 len(nodes_out), routers, len(links_out))
    return {"nodes": nodes_out, "links": links_out}
