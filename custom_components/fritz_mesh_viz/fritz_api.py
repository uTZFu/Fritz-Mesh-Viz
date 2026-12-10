"""Fritz!Box Mesh API via login_sid.lua + data.lua (FRITZ!OS 8)."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import xml.etree.ElementTree as ET

import aiohttp

from .fritz_tr064 import TR064Error, fetch_raw, parse_mesh


def _upper(v) -> str:
    """Safely convert to uppercase string."""
    return str(v).upper() if v is not None else ""


_LOGGER = logging.getLogger(__name__)
EMPTY_SID = "0000000000000000"


def clean_host(host: str) -> str:
    return re.sub(r"^https?://", "", host.strip()).strip().strip("/")


_clean_host = clean_host  # Rückwärtskompatibilität


def _md5(challenge: str, password: str) -> str:
    return f"{challenge}-{hashlib.md5(f'{challenge}-{password}'.encode('utf-16-le')).hexdigest()}"


def _pbkdf2(challenge: str, password: str) -> str:
    p = challenge.split("$")
    h1 = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(p[2]), int(p[1]))
    h2 = hashlib.pbkdf2_hmac("sha256", h1, bytes.fromhex(p[4]), int(p[3]))
    return f"{p[4]}${h2.hex()}"


async def _login(session: aiohttp.ClientSession, host: str, user: str, password: str) -> str:
    timeout = aiohttp.ClientTimeout(total=15)
    async with session.get(f"http://{host}/login_sid.lua?version=2", timeout=timeout) as r:
        r.raise_for_status()
        root = ET.fromstring(await r.text())

    sid       = (root.findtext("SID") or "").strip()
    challenge = (root.findtext("Challenge") or "").strip()
    if sid and sid != EMPTY_SID:
        return sid

    response = _pbkdf2(challenge, password) if challenge.startswith("2$") else _md5(challenge, password)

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
    return sid


async def _post(session: aiohttp.ClientSession, host: str, sid: str, page: str) -> dict | None:
    try:
        async with session.post(
            f"http://{host}/data.lua",
            # Dieselben Parameter wie die Weboberfläche – neuere FRITZ!OS-Versionen
            # liefern sonst teils HTML statt JSON.
            data={"sid": sid, "page": page, "lang": "de", "xhr": "1", "xhrId": "all", "no_sidrenew": ""},
            timeout=aiohttp.ClientTimeout(total=15),
        ) as r:
            if r.status != 200:
                _LOGGER.warning("data.lua page=%s: HTTP %s", page, r.status)
                return None
            text = await r.text()
        try:
            parsed = json.loads(text)
        except ValueError:
            _LOGGER.warning("data.lua page=%s lieferte kein JSON (Anfang: %r)", page, text[:120])
            return None
        return parsed if isinstance(parsed, dict) else None
    except Exception as exc:
        _LOGGER.warning("data.lua page=%s: %s", page, exc)
        return None


async def _get_json(session: aiohttp.ClientSession, url: str) -> dict | None:
    try:
        async with session.get(url, timeout=aiohttp.ClientTimeout(total=15)) as r:
            if r.status != 200:
                return None
            return json.loads(await r.text())
    except Exception as exc:
        _LOGGER.debug("GET %s: %s", url, exc)
        return None


class FritzMeshClient:
    """Hält die Session-ID zwischen den Abfragen vor.

    Bisher wurde bei jeder Aktualisierung (alle 60 s) neu eingeloggt – das
    erzeugt in der Fritz!Box einen Ereignis-Eintrag pro Minute und kann nach
    Fehlversuchen die Login-Sperre auslösen. Jetzt wird die SID wiederverwendet
    und nur bei Ablauf neu angemeldet.
    """

    def __init__(self, hass, host: str, user: str, password: str) -> None:
        from homeassistant.helpers.aiohttp_client import async_get_clientsession

        self._session = async_get_clientsession(hass)
        self.host = clean_host(host)
        self._user = user
        self._password = password
        self._sid: str | None = None
        self.last_home_net: dict | None = None
        self.last_host_list: dict | None = None
        self.last_mesh: dict | None = None
        self.tr064_error: str = ""
        self._tr064_retry_at: float = 0.0

    async def _ensure_sid(self, force: bool = False) -> str:
        if force or not self._sid:
            self._sid = await _login(self._session, self.host, self._user, self._password)
        return self._sid

    async def _home_net(self) -> dict | None:
        sid = await self._ensure_sid()
        resp = await _post(self._session, self.host, sid, "homeNet")
        if resp is None or "data" not in resp:
            # SID vermutlich abgelaufen → einmal neu anmelden
            sid = await self._ensure_sid(force=True)
            resp = await _post(self._session, self.host, sid, "homeNet")
        return resp

    async def _try_tr064(self) -> dict | None:
        """Vollständige Mesh-Liste per TR-064. Bei Fehlern 30 min Pause (Fritz!Box-Login-Sperre)."""
        if time.monotonic() < self._tr064_retry_at:
            return None
        users = [self._user] if self._user else ["admin", "dslf-config"]
        err = ""
        for user in users:
            try:
                mesh, hosts = await fetch_raw(self._session, self.host, user, self._password)
                data = parse_mesh(mesh, hosts)
            except TR064Error as exc:
                err = str(exc)
                if "abgelehnt" not in err:
                    break          # anderer Benutzername würde nichts ändern
                continue
            except Exception as exc:  # noqa: BLE001
                err = f"{type(exc).__name__}: {exc}"
                break
            if len(data["nodes"]) < 2:
                err = "Mesh-Liste enthält weniger als 2 Geräte"
                self.last_mesh = mesh
                break
            self.last_mesh = mesh
            self.tr064_error = ""
            return data
        self.tr064_error = err
        self._tr064_retry_at = time.monotonic() + 1800
        _LOGGER.warning("TR-064 Mesh-Liste nicht nutzbar (%s) – Rückfall auf data.lua. "
                        "Nächster Versuch in 30 Minuten.", err)
        return None

    async def test_connection(self) -> bool:
        try:
            if await self._try_tr064():
                return True
        except Exception as exc:  # noqa: BLE001
            _LOGGER.debug("TR-064 test: %s", exc)
        try:
            resp = await self._home_net()
            return resp is not None and "data" in resp
        except PermissionError as exc:
            _LOGGER.warning("Auth: %s", exc)
            return False
        except Exception as exc:
            _LOGGER.warning("test_connection: %s", exc)
            return False

    async def fetch_mesh_data(self) -> dict:
        data = await self._try_tr064()
        if data is not None:
            data["meta"] = {"source": "TR-064", "tr064_error": ""}
            return data

        home_resp = await self._home_net()
        if not home_resp or "data" not in home_resp:
            raise RuntimeError("homeNet lieferte keine Daten" + (f" (TR-064: {self.tr064_error})" if self.tr064_error else ""))

        # Host-Liste: enthält auch inaktive Geräte (optional, Fehler sind unkritisch)
        host_list = await _get_json(
            self._session, f"http://{self.host}/hostlist.lua?sid={self._sid}"
        )

        self.last_home_net = home_resp
        self.last_host_list = host_list
        data = _process(home_resp.get("data") or {}, host_list or {})
        data["meta"] = {"source": "data.lua", "tr064_error": self.tr064_error}
        return data


# ─────────────────────────────────────────────────────────────────────────────
# Speed / band helpers
# ─────────────────────────────────────────────────────────────────────────────

def _parse_band(desc: str) -> str:
    d = desc.lower().replace(",", ".")
    if "6" in d and "ghz" in d: return "6"
    if "5" in d and "ghz" in d: return "5"
    if "2.4" in d:              return "2.4"
    if "2" in d and "ghz" in d: return "2.4"
    return "unknown"


def _parse_speed(val) -> int:
    if val is None: return 0
    if isinstance(val, (int, float)): return int(val)
    s = str(val).strip().lower()
    m = re.search(r"([\d]+(?:[.,]\d+)?)", s)
    if not m: return 0
    num = float(m.group(1).replace(",", "."))
    if "gbit" in s or "gbps" in s: return int(num * 1000)
    return int(num)


def _extract_bands(d: dict) -> list[dict]:
    """
    Returns list of real band entries: [{band, desc, speed_tx, speed_rx}]

    Fritz!OS 8 bandinfo format (from real device dump):
      [
        {"speed_tx":6, "radio":2, "speed":"aktiv", "speed_rx":6, "speed_merged":"1,2 Gbit/s", "desc":"5 GHz"},
        {"speed_tx":1152, "radio":2, "speed":"1,2 Gbit/s", "skip_merged":true, "speed_rx":1361, "desc":"5 GHz"},
        {"speed_tx":288, "radio":3, "speed":"288 Mbit/s", "speed_rx":544, "desc":"6 GHz"}
      ]
    Rule: if ANY entry has skip_merged=True → use only entries with skip_merged=True
          else → use entries where speed_tx is a real number (not "aktiv" string)
    """
    conninfo = d.get("conninfo")
    if not isinstance(conninfo, dict):
        conn = str(d.get("conn") or "").lower()
        cat  = str(d.get("category") or "").lower()
        if conn == "lan" or cat == "lan":
            return [{"band": "LAN", "desc": "LAN", "speed_tx": 0, "speed_rx": 0}]
        return []

    kind = str(conninfo.get("kind") or "").lower()
    if kind == "lan":
        spd = _parse_speed(conninfo.get("speed_tx") or conninfo.get("speed") or 0)
        return [{"band": "LAN", "desc": "LAN", "speed_tx": spd, "speed_rx": spd}]

    bandinfo = conninfo.get("bandinfo")
    if not isinstance(bandinfo, list) or not bandinfo:
        # Fallback to top-level desc
        desc = str(conninfo.get("desc") or "")
        if not desc:
            return []
        return [{"band": _parse_band(desc), "desc": desc,
                 "speed_tx": _parse_speed(conninfo.get("speed_tx") or 0),
                 "speed_rx": _parse_speed(conninfo.get("speed_rx") or 0)}]

    # Determine strategy
    has_skip = any(
        isinstance(b, dict) and b.get("skip_merged")
        for b in bandinfo
    )

    result: list[dict] = []
    seen_key: set[str] = set()

    for b in bandinfo:
        if not isinstance(b, dict):
            continue

        desc = str(b.get("desc") or "")
        if not desc:
            continue

        # Skip aggregate/display entries when real ones exist
        if has_skip and not b.get("skip_merged"):
            continue

        # Skip pseudo-entries where speed is a non-numeric string like "aktiv"
        spd_raw = b.get("speed", "")
        if isinstance(spd_raw, str) and spd_raw and not any(c.isdigit() for c in spd_raw):
            continue

        tx   = _parse_speed(b.get("speed_tx") or 0)
        rx   = _parse_speed(b.get("speed_rx") or 0)
        band = _parse_band(desc)
        key  = f"{band}:{desc}"

        if key in seen_key:
            continue
        seen_key.add(key)

        result.append({"band": band, "desc": desc, "speed_tx": tx, "speed_rx": rx})

    return result


def _extract_ip(d: dict) -> str:
    ip = d.get("ipinfo")
    if isinstance(ip, str):  return ip
    if isinstance(ip, dict): return ip.get("ip") or ip.get("ipv4") or ""
    return ""


def _looks_like_device(v) -> bool:
    return isinstance(v, dict) and any(
        k in v for k in ("UID", "nameinfo", "conninfo", "ipinfo", "name", "parent"))


def _device_list(data: dict) -> list[dict]:
    """Geräteliste aus verschiedenen FRITZ!OS-Formaten ziehen.

    Bekannt/erwartet: ``data.devices`` als Liste. Andere Versionen liefern ein
    Objekt (UID → Gerät) oder verschachtelte Listen; als letzte Möglichkeit
    dienen die Geräte aus ``data.topology.devices``.
    """
    def from_container(c) -> list[dict]:
        if isinstance(c, list):
            return [d for d in c if isinstance(d, dict)]
        if isinstance(c, dict):
            vals = [(k, v) for k, v in c.items() if isinstance(v, dict)]
            if vals and all(_looks_like_device(v) for _, v in vals):
                out = []
                for k, v in vals:
                    d = dict(v)
                    d.setdefault("UID", k)
                    out.append(d)
                return out
            out = []
            for v in c.values():
                if isinstance(v, (list, dict)):
                    out.extend(from_container(v))
            return out
        return []

    for key in ("devices", "netDevices", "landevices", "active"):
        found = from_container(data.get(key))
        if found:
            return found
    topo = data.get("topology")
    if isinstance(topo, dict):
        found = [d for d in from_container(topo.get("devices")) if len(d) > 2]
        if found:
            return found
    return []


def summarize(obj, depth: int = 0, key: str = ""):
    """Struktur OHNE Inhalte (Namen, IPs, MACs) – für Diagnose und Fehlersuche."""
    keep = {"kind", "desc", "conn", "category", "type", "band", "rootuid"}
    if isinstance(obj, dict):
        if depth >= 7:
            return f"dict({len(obj)})"
        items = list(obj.items())
        if len(items) > 12 and all(isinstance(v, dict) for _, v in items):
            return {"_dict_of": len(items), "_item": summarize(items[0][1], depth + 1)}
        return {k: summarize(v, depth + 1, k) for k, v in items[:60]}
    if isinstance(obj, list):
        merged: dict = {}
        for it in obj[:5]:
            sm = summarize(it, depth + 1)
            if isinstance(sm, dict):
                for k, v in sm.items():
                    merged.setdefault(k, v)
            else:
                merged = sm
        return {"_list": len(obj), "_item": merged or None}
    if key in keep and isinstance(obj, str) and len(obj) < 24:
        return obj
    return type(obj).__name__


# ─────────────────────────────────────────────────────────────────────────────
# Main processing
# ─────────────────────────────────────────────────────────────────────────────

def _process(data: dict, host_list: dict) -> dict:
    # Active devices from homeNet
    active_devices: list[dict] = _device_list(data)
    topology = data.get("topology")
    topology = topology if isinstance(topology, dict) else {}
    root_uid: str              = str(topology.get("rootuid") or "")
    topo_devs = topology.get("devices")
    topo_devs: dict            = topo_devs if isinstance(topo_devs, dict) else {}
    if not root_uid or root_uid not in {d.get("UID") for d in active_devices}:
        # Wurzel erraten: als Master markiert, sonst „FRITZ!Box“ im Namen
        def _nm(d):
            ni = d.get("nameinfo")
            return str((ni.get("name") if isinstance(ni, dict) else d.get("name")) or "")
        cand = [d for d in active_devices if d.get("master") and not d.get("parent")] \
            or [d for d in active_devices if "fritz!box" in _nm(d).lower()]
        if cand:
            root_uid = str(cand[0].get("UID") or "")

    # All known hosts from hostlist.lua (includes inactive)
    # hostlist.lua returns {"List": [{MACAddress, IPAddress, HostName, Active, UID?}]}
    all_hosts: list[dict] = host_list.get("List", []) if isinstance(host_list, dict) else []

    # Build lookups from hostlist
    mac_by_ip:   dict[str, str] = {}
    mac_by_name: dict[str, str] = {}
    host_by_uid: dict[str, dict] = {}
    inactive_hosts: list[dict] = []  # hosts not in active_devices

    active_uids = {d.get("UID", "") for d in active_devices}

    for h in all_hosts:
        if not isinstance(h, dict):
            continue
        mac  = _upper(h.get("MACAddress"))
        ip   = h.get("IPAddress") or ""
        name = h.get("HostName") or ""
        uid  = h.get("UID") or ""
        active_flag = str(h.get("Active", "1")).strip().lower() in ("1", "true", "yes")

        if ip   and mac: mac_by_ip[ip]     = mac
        if name and mac: mac_by_name[name]  = mac
        if uid:          host_by_uid[uid]   = h

        # Collect inactive hosts not present in active_devices
        if not active_flag and uid not in active_uids:
            inactive_hosts.append(h)

    # Determine which UIDs are parents (= repeaters)
    devices_with_parent: dict[str, str] = {}
    for uid, topo in topo_devs.items():
        if isinstance(topo, dict):
            parent = topo.get("parent", "")
            if parent:
                devices_with_parent[uid] = parent

    parent_uids: set[str] = set(devices_with_parent.values())
    parent_uids.discard("")
    parent_uids.discard(root_uid)

    repeater_uids: set[str] = set()
    for d in active_devices:
        uid = d.get("UID", "")
        if uid == root_uid:
            continue
        if (bool(d.get("master")) or
                d.get("children") or
                uid in parent_uids or
                "repeater" in str(d.get("category") or "").lower()):
            repeater_uids.add(uid)

    def _make_node(d: dict, kind: str, active: bool) -> dict:
        uid      = d.get("UID", "")
        nameinfo = d.get("nameinfo") or {}
        name     = (nameinfo.get("name") if isinstance(nameinfo, dict) else None) or uid

        ip  = _extract_ip(d)
        # MAC: try hostlist lookup by UID, then conninfo, then by IP
        mac = ""
        hl  = host_by_uid.get(uid, {})
        mac = _upper(hl.get("MACAddress"))
        if not mac:
            ci = d.get("conninfo") or {}
            mac = _upper(ci.get("mac") if isinstance(ci, dict) else "")
        if not mac and ip:
            mac = mac_by_ip.get(ip, "")

        model = firmware = ""
        vi = d.get("versioninfo")
        if isinstance(vi, dict):
            firmware = vi.get("version", "")
            model    = vi.get("model", "")
        if not model:
            di = d.get("detailinfo") or {}
            model = (di.get("model") if isinstance(di, dict) else "") or d.get("boxType") or ""

        all_bands = _extract_bands(d)
        primary   = max(all_bands, key=lambda b: b["speed_tx"])["band"] if all_bands else (
            "LAN" if str(d.get("conn") or "").lower() == "lan" else "unknown"
        )
        tx = sum(b["speed_tx"] for b in all_bands)
        rx = sum(b["speed_rx"] for b in all_bands)

        return {
            "id":        uid,
            "name":      name,
            "model":     model,
            "firmware":  firmware,
            "type":      kind,
            "active":    active,
            "mac":       mac,
            "ip":        ip,
            "band":      primary,
            "all_bands": all_bands,
            "rssi":      None,
            "tx":        tx,
            "rx":        rx,
            "dist":      int(d.get("dist") or 0),
            "category":  str(d.get("category") or ""),
            "conn":      str(d.get("conn") or ""),
        }

    # Build active nodes
    nodes: list[dict] = []
    for d in active_devices:
        uid  = d.get("UID", "")
        kind = "master" if uid == root_uid else ("repeater" if uid in repeater_uids else "client")
        nodes.append(_make_node(d, kind, True))

    # Add inactive nodes from hostlist (type=client, active=False)
    active_node_ids = {n["id"] for n in nodes}
    for h in inactive_hosts:
        uid = h.get("UID") or h.get("MACAddress") or ""
        if not uid or uid in active_node_ids:
            continue
        # Build a minimal device dict from hostlist entry
        fake = {
            "UID":      uid,
            "nameinfo": {"name": h.get("HostName") or uid},
            "ipinfo":   h.get("IPAddress") or "",
            "conn":     "wlan",
            "category": "wlan",
        }
        node = _make_node(fake, "client", False)
        # Override MAC directly from hostlist
        node["mac"] = _upper(h.get("MACAddress"))
        node["ip"]  = h.get("IPAddress") or ""
        nodes.append(node)

    # Build links (one per band)
    by_uid = {d.get("UID", ""): d for d in active_devices}
    links: list[dict] = []
    seen:  set[str]   = set()

    for d in active_devices:
        uid    = d.get("UID", "")
        parent = d.get("parent") or d.get("parent_uid") or devices_with_parent.get(uid, "")
        if not parent or parent not in by_uid:
            continue

        pair_key = f"{parent}↔{uid}"
        if pair_key in seen:
            continue
        seen.add(pair_key)

        all_bands = _extract_bands(d)
        if not all_bands:
            conn = str(d.get("conn") or "").lower()
            lt   = "LAN" if conn == "lan" else "unknown"
            all_bands = [{"band": lt, "desc": lt, "speed_tx": 0, "speed_rx": 0}]

        for i, b in enumerate(all_bands):
            links.append({
                "source":           parent,
                "target":           uid,
                "type":             "LAN" if b["band"] == "LAN" else "WLAN",
                "band":             b["band"],
                "desc":             b["desc"],
                "rssi":             None,
                "cur_data_rate_rx": b["speed_rx"],
                "cur_data_rate_tx": b["speed_tx"],
                "_band_index":      i,
                "_band_total":      len(all_bands),
            })

    if len(nodes) < 2:
        _LOGGER.warning(
            "Fritz!Box lieferte kaum Geräte (%d). Struktur der Antwort: %s – "
            "bitte die Diagnose der Integration herunterladen und melden.",
            len(nodes), json.dumps(summarize(data))[:1500])
    _LOGGER.info(
        "Mesh: %d Knoten (%d aktiv, %d inaktiv, %d Repeater), %d Links",
        len(nodes),
        sum(1 for n in nodes if n["active"]),
        sum(1 for n in nodes if not n["active"]),
        sum(1 for n in nodes if n["type"] == "repeater"),
        len(links),
    )
    return {"nodes": nodes, "links": links}
