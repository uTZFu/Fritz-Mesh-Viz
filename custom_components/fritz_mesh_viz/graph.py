"""Gesamtbild aller Netzwerke: Fritz!Box (WLAN/LAN) + ZHA + Bluetooth + Matter/Thread.

Alle Quellen werden zu EINEM Graphen zusammengeführt. Geräte, die in mehreren
Netzen auftauchen (z.B. ESPHome-Bluetooth-Proxy im WLAN, Matter-Steckdose im
WLAN, Zigbee-Koordinator im LAN), werden über die Home-Assistant-Geräteregistry
(MAC, Bluetooth-MAC, IEEE) bzw. IP-Adressen zu einem Knoten verschmolzen.

Jede Quelle ist optional und fehlertolerant: fällt eine aus, erscheinen die
anderen trotzdem; der Status steht in ``sources``.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping
from typing import Any
from urllib.parse import urlparse

from homeassistant.core import HomeAssistant
from homeassistant.helpers import area_registry as ar
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import floor_registry as fr

from .linkmodel import annotate as annotate_links

_LOGGER = logging.getLogger(__name__)

# Netze (für Filter/Farben im Frontend)
NET_WIFI = "wifi"
NET_LAN = "lan"
NET_ZIGBEE = "zigbee"
NET_BLE = "ble"
NET_THREAD = "thread"
NET_MOBILE = "mobile"  # Mobilfunk (HA-Companion-App meldet sich remote per 4G/5G/LTE)
NET_HOST = "host"  # interne Verbindung (USB-Stick, lokaler BT-Adapter, Matter-Server)

MAX_UNKNOWN_BLE = 150
SUB_ROLE_CANDIDATES = {"ble_master", "ble_proxy", "thread_br", "matter_bridge", "bt_scanner"}


def norm_mac(value: Any) -> str:
    """MAC/EUI in 12- bzw. 16-stelligen Kleinbuchstaben-Hex ohne Trenner."""
    if value is None:
        return ""
    return re.sub(r"[^0-9a-f]", "", str(value).lower())


def fmt_mac(value: str) -> str:
    h = norm_mac(value)
    return ":".join(h[i:i + 2] for i in range(0, len(h), 2)).upper()


# ─────────────────────────────────────────────────────────────────────────────
# Graph mit Verschmelzung
# ─────────────────────────────────────────────────────────────────────────────

class Graph:
    def __init__(self) -> None:
        self.nodes: dict[str, dict] = {}
        self.links: list[dict] = []
        self._alias: dict[str, str] = {}       # beliebiger Schlüssel → Knoten-ID
        self._by_ha: dict[str, str] = {}       # HA device_id → Knoten-ID
        self._link_idx: dict[tuple, dict] = {}
        self.merge_log: list[dict] = []        # welche Knoten wurden aus welchem Grund vereint

    def resolve(self, key: str | None) -> str | None:
        if not key:
            return None
        seen = 0
        while key in self._alias and seen < 10:
            key = self._alias[key]
            seen += 1
        return key if key in self.nodes else None

    def alias(self, key: str, node_id: str) -> None:
        if key and key != node_id:
            self._alias[key] = node_id

    def node_for_ha(self, ha_device_id: str | None) -> str | None:
        return self._by_ha.get(ha_device_id) if ha_device_id else None

    def add(self, node_id: str, networks: list[str] | None = None, **fields) -> dict:
        """Knoten anlegen oder mit vorhandenem verschmelzen."""
        existing = self.resolve(node_id)
        if existing:
            node = self.nodes[existing]
        else:
            node = self.nodes[node_id] = {
                "id": node_id, "name": node_id, "role": "client", "networks": [],
                "active": True, "ip": "", "mac": "", "model": "", "manufacturer": "",
                "area": "", "ha_device_id": None, "ha_device_ids": [], "details": {}, "sub_roles": [],
            }
            fields.setdefault("name", node_id)
        for net in networks or []:
            if net not in node["networks"]:
                node["networks"].append(net)
        details = fields.pop("details", None) or {}
        node["details"].update({k: v for k, v in details.items() if v not in (None, "", [])})
        for key, value in fields.items():
            if value in (None, "", [], {}):
                continue
            if key in ("name", "role") and existing and node.get(key) not in (None, "", node["id"]):
                continue  # Name/Rolle der Erstquelle (Fritz) behalten
            node[key] = value
        if node.get("ha_device_id"):
            self._by_ha.setdefault(node["ha_device_id"], node["id"])
            if node["ha_device_id"] not in node["ha_device_ids"]:
                node["ha_device_ids"].append(node["ha_device_id"])
        return node

    def add_sub_role(self, node_id: str | None, sub_role: str) -> None:
        """Zusatzrolle (z.B. Bluetooth-Proxy, Thread-Border-Router) an bestehendem Knoten."""
        nid = self.resolve(node_id)
        if nid and sub_role not in self.nodes[nid]["sub_roles"]:
            self.nodes[nid]["sub_roles"].append(sub_role)

    def merge_into(self, key: str, target_id: str, networks: list[str], **fields) -> dict:
        """Fremdschlüssel (z.B. zb:<ieee>) auf vorhandenen Knoten umbiegen."""
        self.alias(key, target_id)
        return self.add(target_id, networks, **fields)

    def link(self, src: str | None, dst: str | None, net: str, **fields) -> None:
        s, t = self.resolve(src), self.resolve(dst)
        if not s or not t or s == t:
            return
        band = fields.get("band", "")
        key = (min(s, t), max(s, t), net, band)
        if key in self._link_idx:
            old = self._link_idx[key]
            # stärkere Verbindung behalten
            for k in ("lqi", "rssi"):
                if fields.get(k) is not None and (old.get(k) is None or fields[k] > old[k]):
                    old[k] = fields[k]
            if old.get("assumed") and not fields.get("assumed"):
                old["assumed"] = False
            return
        lnk = {"source": s, "target": t, "net": net, "assumed": False, **fields}
        self._link_idx[key] = lnk
        self.links.append(lnk)

    def merge_nodes(self, keep: str | None, drop: str | None, reason: str = "") -> bool:
        """Zwei bereits angelegte Knoten zu einem vereinen (Geräte mit mehreren Funkschnittstellen).

        Verbindungen, die vor der Vereinigung angelegt wurden, werden auf den
        behaltenen Knoten umgebogen und Doppelte zusammengefasst.
        """
        k, d = self.resolve(keep), self.resolve(drop)
        if not k or not d or k == d:
            return False
        kn, dn = self.nodes[k], self.nodes[d]
        for net in dn["networks"]:
            if net not in kn["networks"]:
                kn["networks"].append(net)
        for sub in dn["sub_roles"]:
            if sub not in kn["sub_roles"]:
                kn["sub_roles"].append(sub)
        # Rolle: Spezialrollen (Proxy/Border-Router …) wandern als Zusatzrolle mit
        if dn["role"] in SUB_ROLE_CANDIDATES and dn["role"] != kn["role"]:
            if dn["role"] not in kn["sub_roles"]:
                kn["sub_roles"].append(dn["role"])
        elif kn["role"] in ("client", "ble") and dn["role"] not in ("client", "ble"):
            kn["role"] = dn["role"]
        for field in ("ip", "mac", "model", "manufacturer", "area", "ha_device_id", "band",
                      "lqi", "rssi", "all_bands", "tx", "rx"):
            if kn.get(field) in (None, "", [], 0) and dn.get(field) not in (None, "", [], 0):
                kn[field] = dn[field]
        if kn.get("name") in (None, "", k) and dn.get("name") not in (None, "", d):
            kn["name"] = dn["name"]
        for dk, dv in dn["details"].items():
            kn["details"].setdefault(dk, dv)
        kn["details"].setdefault("merged", [])
        kn["details"]["merged"].append(f"{dn['name']} ({d.split(':')[0]}) – {reason}" if reason else dn["name"])
        kn["active"] = bool(kn.get("active", True) or dn.get("active", True))
        for did in dn.get("ha_device_ids", []):
            if did not in kn["ha_device_ids"]:
                kn["ha_device_ids"].append(did)
        if kn.get("ha_device_id") and kn["ha_device_id"] not in kn["ha_device_ids"]:
            kn["ha_device_ids"].append(kn["ha_device_id"])
        for did in kn["ha_device_ids"]:
            self._by_ha[did] = k
        for key, tgt in list(self._alias.items()):
            if tgt == d:
                self._alias[key] = k
        self._alias[d] = k
        del self.nodes[d]
        # Links umbiegen + deduplizieren
        old_links, self.links, self._link_idx = self.links, [], {}
        for l in old_links:
            if l["source"] == d:
                l["source"] = k
            if l["target"] == d:
                l["target"] = k
            if l["source"] == l["target"]:
                continue
            key = (min(l["source"], l["target"]), max(l["source"], l["target"]), l["net"], l.get("band", ""))
            if key in self._link_idx:
                old = self._link_idx[key]
                for q in ("lqi", "rssi", "speed_rx", "speed_tx"):
                    if l.get(q) is not None and (old.get(q) is None or l[q] > old[q]):
                        old[q] = l[q]
                if old.get("assumed") and not l.get("assumed"):
                    old["assumed"] = False
                continue
            self._link_idx[key] = l
            self.links.append(l)
        self.merge_log.append({"keep": kn["name"], "drop": dn["name"], "drop_id": d, "keep_id": k,
                               "reason": reason})
        return True

    def has_link(self, node_id: str, net: str | None = None) -> bool:
        return any(
            (l["source"] == node_id or l["target"] == node_id) and (net is None or l["net"] == net)
            for l in self.links
        )

    def as_dict(self) -> dict:
        return {"nodes": list(self.nodes.values()), "links": self.links}


# ─────────────────────────────────────────────────────────────────────────────
# Index über die HA-Geräteregistry
# ─────────────────────────────────────────────────────────────────────────────

class HaIndex:
    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self.dev_reg = dr.async_get(hass)
        area_reg = ar.async_get(hass)
        self.by_mac: dict[str, str] = {}
        self.by_bt: dict[str, str] = {}
        self.by_zigbee: dict[str, str] = {}
        self.by_host: dict[str, str] = {}
        self.ip_to_mac: dict[str, str] = {}
        self.areas = {a.id: a.name for a in area_reg.async_list_areas()}

        for dev in self.dev_reg.devices.values():
            for ctype, cval in dev.connections:
                key = norm_mac(cval)
                if ctype == dr.CONNECTION_NETWORK_MAC:
                    self.by_mac.setdefault(key, dev.id)
                elif ctype == dr.CONNECTION_BLUETOOTH:
                    self.by_bt.setdefault(key, dev.id)
                elif ctype == dr.CONNECTION_ZIGBEE:
                    self.by_zigbee.setdefault(key, dev.id)

        # Config-Einträge mit Host/IP (ESPHome, Shelly, Hue, SLZB, OTBR …) → Hauptgerät
        for entry in hass.config_entries.async_entries():
            host = _entry_host(entry.data)
            if not host:
                continue
            devs = dr.async_entries_for_config_entry(self.dev_reg, entry.entry_id)
            main = [d for d in devs if d.via_device_id is None] or devs
            if len(main) == 1:
                self.by_host.setdefault(host.lower(), main[0].id)

        # Geräte mit Konfigurations-URL (http://192.168.1.50/) → Host/IP
        for dev in self.dev_reg.devices.values():
            url = getattr(dev, "configuration_url", None)
            if url:
                host = urlparse(str(url)).hostname or ""
                if host:
                    self.by_host.setdefault(host.lower(), dev.id)

        self._tokens = self._collect_device_tokens(hass)

        # device_tracker liefern IP ↔ MAC (z.B. AVM FRITZ!Box Tools, Nmap, …)
        for state in hass.states.async_all("device_tracker"):
            ip = state.attributes.get("ip")
            mac = norm_mac(state.attributes.get("mac"))
            if ip and mac:
                self.ip_to_mac.setdefault(str(ip), mac)

    def _collect_device_tokens(self, hass: HomeAssistant) -> dict[str, dict[str, set]]:
        """Alles, woran sich ein HA-Gerät im Netzwerk erkennen lässt: MACs, IPs, Hostnamen.

        Quellen: Geräte-Verbindungen (MAC, Bluetooth), Identifier, die wie eine MAC aussehen
        (Shelly, HomeKit-Pairing-ID), Konfigurations-URL und der Host aller Config-Einträge
        des Geräts (ESPHome, Shelly, HomeKit-Accessory-IP …).
        """
        out: dict[str, dict[str, set]] = {}
        entry_hosts: dict[str, list[str]] = {}
        for entry in hass.config_entries.async_entries():
            hosts = _entry_hosts(entry.data)
            if not hosts:
                continue
            devs = dr.async_entries_for_config_entry(self.dev_reg, entry.entry_id)
            main = [d for d in devs if d.via_device_id is None] or devs
            if len(main) == 1:                      # Hub-Einträge (Hue, Matter-Server …) nicht auf Kinder verteilen
                entry_hosts.setdefault(main[0].id, []).extend(hosts)
        for dev in self.dev_reg.devices.values():
            t = {"mac": set(), "ip": set(), "host": set(), "net_mac": set(), "serial": set()}
            ser = serial_token(getattr(dev, "serial_number", None))
            if ser:
                t["serial"].add(ser)
            for ctype, cval in dev.connections:
                m = norm_mac(cval)
                if len(m) in (12, 16):
                    t["mac"].add(m)
                    if ctype == dr.CONNECTION_NETWORK_MAC and len(m) == 12:
                        t["net_mac"].add(m)
            for ident_t in dev.identifiers:          # meist (Domain, ID), HA erlaubt auch längere Tupel
                ident = ident_t[1] if len(ident_t) > 1 else ""
                if not isinstance(ident, str):
                    continue
                if _MAC_RE.match(ident.strip()):
                    t["mac"].add(norm_mac(ident))
                elif ident.startswith("serial_"):           # Matter: serial_<Seriennummer>
                    ser = serial_token(ident[7:])
                    if ser:
                        t["serial"].add(ser)
            hosts = list(entry_hosts.get(dev.id, []))
            url = getattr(dev, "configuration_url", None)
            if url:
                h = urlparse(str(url)).hostname
                if h:
                    hosts.append(h)
            for h in hosts:
                _add_host(t, h)
            out[dev.id] = t
        return out

    def via_device(self, device_id: str | None) -> str | None:
        dev = self.dev_reg.async_get(device_id) if device_id else None
        return dev.via_device_id if dev else None

    def tokens_for_device(self, device_id: str | None) -> dict[str, set]:
        return self._tokens.get(device_id or "", {"mac": set(), "ip": set(), "host": set(), "net_mac": set(), "serial": set()})

    def device(self, device_id: str | None) -> dr.DeviceEntry | None:
        return self.dev_reg.async_get(device_id) if device_id else None

    def describe(self, device_id: str | None) -> dict:
        dev = self.device(device_id)
        if not dev:
            return {}
        return {
            "ha_device_id": dev.id,
            "ha_name": dev.name_by_user or dev.name or "",
            "manufacturer": dev.manufacturer or "",
            "model": dev.model or "",
            "area": self.areas.get(dev.area_id or "", ""),
        }

    def find_for_ip_mac(self, ip: str = "", mac: str = "", name: str = "") -> str | None:
        mac = norm_mac(mac)
        if not mac and ip:
            mac = self.ip_to_mac.get(ip, "")
        if mac:
            dev_id = self.by_mac.get(mac) or self.by_bt.get(mac)
            if dev_id:
                return dev_id
        for key in (ip, name, f"{name}.local" if name else ""):
            if key and key.lower() in self.by_host:
                return self.by_host[key.lower()]
        return None


_MAC_RE = re.compile(r"^([0-9a-fA-F]{2}[:\-]?){5}[0-9a-fA-F]{2}$|^([0-9a-fA-F]{2}[:\-]?){7}[0-9a-fA-F]{2}$")   # MAC oder EUI-64 (Zigbee/Thread)
_BAD_SERIAL = {"unknown", "none", "null", "n/a", "na", "default", "undefined", "serialnumber", "0123456789"}


def serial_token(value: Any) -> str:
    """Seriennummer normalisieren; Platzhalter ('0000000', 'unknown' …) liefern ''."""
    text = re.sub(r"[^a-z0-9]", "", str(value or "").lower())
    if len(text) < 6 or text in _BAD_SERIAL or len(set(text)) < 3:
        return ""
    return text


def is_ipv4(value: str) -> bool:
    import ipaddress
    try:
        ip = ipaddress.ip_address(value.strip())
    except ValueError:
        return False
    return ip.version == 4 and not (ip.is_loopback or ip.is_unspecified or ip.is_link_local)


def _add_host(tokens: dict[str, set], host: str) -> None:
    host = str(host or "").strip().strip("[]")
    if not host:
        return
    if is_ipv4(host):
        tokens["ip"].add(host)
    elif ":" not in host:
        key = norm_name(host)
        if len(key) >= 4:
            tokens["host"].add(key)


def _entry_hosts(data: Any) -> list[str]:
    """Alle Host-/IP-Angaben eines Config-Eintrags (inkl. HomeKit-Accessory-IPs)."""
    if not isinstance(data, Mapping):
        return []
    out: list[str] = []
    for key in ("host", "ip_address", "ip", "hostname", "url", "base_url", "AccessoryIP", "AccessoryIPs",
                "address", "addresses", "device_ip", "local_ip"):
        val = data.get(key)
        vals = val if isinstance(val, (list, tuple)) else [val]
        for v in vals:
            if isinstance(v, str) and v:
                if "://" in v:
                    v = urlparse(v).hostname or ""
                elif v.count(":") == 1:
                    v = v.split(":")[0]
                if v:
                    out.append(v)
    return out


def _entry_host(data: Any) -> str:
    if not isinstance(data, Mapping):
        return ""
    for key in ("host", "ip_address", "ip", "hostname", "url", "base_url"):
        val = data.get(key)
        if isinstance(val, str) and val:
            if "://" in val:
                return urlparse(val).hostname or ""
            return val.split(":")[0] if val.count(":") == 1 else val
    return ""


# ─────────────────────────────────────────────────────────────────────────────
# Quellen
# ─────────────────────────────────────────────────────────────────────────────

def add_fritz(graph: Graph, idx: HaIndex, fritz: dict) -> str | None:
    """Fritz!Box-Mesh in den Graphen übernehmen. Gibt die Master-ID zurück."""
    master_id = None
    for n in fritz.get("nodes", []):
        band = n.get("band") or "unknown"
        if n.get("type") in ("master", "repeater"):
            nets = [NET_LAN, NET_WIFI]
        elif band == "LAN":
            nets = [NET_LAN]
        else:
            nets = [NET_WIFI]
        if not n.get("mac") and n.get("ip") in idx.ip_to_mac:
            n = {**n, "mac": fmt_mac(idx.ip_to_mac[n["ip"]])}
        ha_dev = idx.find_for_ip_mac(n.get("ip", ""), n.get("mac", ""), n.get("name", ""))
        desc = idx.describe(ha_dev)
        node = graph.add(
            n["id"], nets,
            name=n.get("name"), role=n.get("type", "client"), active=n.get("active", True),
            ip=n.get("ip", ""), mac=n.get("mac", ""), model=n.get("model") or desc.get("model"),
            manufacturer=desc.get("manufacturer"), area=desc.get("area"), ha_device_id=ha_dev,
            band=band, all_bands=n.get("all_bands", []), tx=n.get("tx", 0), rx=n.get("rx", 0),
            details={"firmware": n.get("firmware"), "category": n.get("category"),
                     "ha_name": desc.get("ha_name")},
        )
        node["active"] = bool(n.get("active", True))
        if n.get("type") == "master":
            master_id = n["id"]
        if n.get("mac"):
            graph.alias("mac:" + norm_mac(n["mac"]), n["id"])
        if n.get("ip"):
            graph.alias("ip:" + n["ip"], n["id"])
    for l in fritz.get("links", []):
        band = l.get("band") or "unknown"
        graph.link(
            l.get("source"), l.get("target"), NET_LAN if band == "LAN" else NET_WIFI,
            band=band, desc=l.get("desc", ""),
            speed_rx=l.get("cur_data_rate_rx", 0), speed_tx=l.get("cur_data_rate_tx", 0),
            rssi=_num(l.get("rssi")),
        )
    return master_id


def add_router_trackers(hass: HomeAssistant, graph: Graph, idx: HaIndex,
                        hub_id: str | None) -> int:
    """Ersatzquelle: device_tracker der Router-Integration (z.B. „AVM FRITZ!Box Tools“).

    Wird nur genutzt, wenn die direkte Fritz!Box-Abfrage keine Clients liefert.
    Die Verbindungsart ist dort nicht bekannt → Netz „unbekannt“.
    """
    added = 0
    known_macs = {norm_mac(n.get("mac")) for n in graph.nodes.values() if n.get("mac")}
    known_ips = {n.get("ip") for n in graph.nodes.values() if n.get("ip")}
    for st in hass.states.async_all("device_tracker"):
        a = st.attributes
        if a.get("source_type") != "router":
            continue
        mac, ip = norm_mac(a.get("mac")), str(a.get("ip") or "")
        if not (mac or ip) or mac in known_macs or (ip and ip in known_ips):
            continue
        ha_dev = idx.find_for_ip_mac(ip, mac)
        desc = idx.describe(ha_dev)
        nid = "dt:" + (mac or ip)
        graph.add(nid, [NET_WIFI], name=a.get("host_name") or a.get("friendly_name") or nid,
                  role="client", band="unknown", active=st.state == "home", ip=ip,
                  mac=fmt_mac(mac) if mac else "", ha_device_id=ha_dev,
                  manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                  area=desc.get("area"),
                  details={"hint": "Aus Home Assistant (device_tracker) – Verbindungsart unbekannt"})
        graph.link(hub_id, nid, NET_WIFI, band="unknown", assumed=True)
        added += 1
    return added


async def add_ha_host(hass: HomeAssistant, graph: Graph, master_id: str | None) -> str:
    """Home Assistant selbst als Knoten (Drehscheibe für Zigbee/BT/Matter)."""
    ip = ""
    try:
        from homeassistant.components.network import async_get_source_ip
        ip = await async_get_source_ip(hass)
    except Exception:  # noqa: BLE001
        pass
    node_id = graph.resolve("ip:" + ip) if ip else None
    if not node_id:
        for n in graph.nodes.values():
            if n["name"].lower() in ("homeassistant", "home-assistant", "hassio"):
                node_id = n["id"]
                break
    if node_id:
        graph.add(node_id, [], role="ha", details={"ha_host": True})
        graph.nodes[node_id]["role"] = "ha"
    else:
        node_id = "ha"
        graph.add(node_id, [NET_LAN], name="Home Assistant", role="ha", ip=ip)
        if master_id:
            graph.link(master_id, node_id, NET_LAN, band="LAN", assumed=True)
    graph.alias("ha", node_id)
    return node_id


def add_zha(hass: HomeAssistant, graph: Graph, idx: HaIndex, ha_id: str) -> str:
    if "zha" not in hass.config.components:
        return "nicht eingerichtet"
    from homeassistant.components.zha.helpers import get_zha_gateway_proxy

    proxy = get_zha_gateway_proxy(hass)
    infos = [d.zha_device_info for d in proxy.device_proxies.values()]
    radio_path = str(((proxy.config_entry.data or {}).get("device") or {}).get("path") or "")
    radio_host = ""
    if radio_path.startswith(("socket://", "tcp://")):
        radio_host = (urlparse(radio_path).hostname or "")

    coord_id = None
    for info in infos:
        ieee = str(info.get("ieee", ""))
        key = "zb:" + norm_mac(ieee)
        dtype = str(info.get("device_type") or "")
        if info.get("active_coordinator") or dtype == "Coordinator":
            role = "zb_coordinator"
        elif dtype == "Router":
            role = "zb_router"
        else:
            role = "zb_end"
        ha_dev = info.get("device_reg_id") or idx.by_zigbee.get(norm_mac(ieee))
        desc = idx.describe(ha_dev)
        fields = dict(
            name=info.get("user_given_name") or info.get("name") or ieee,
            role=role, active=bool(info.get("available", True)),
            manufacturer=info.get("manufacturer") or desc.get("manufacturer"),
            model=info.get("model") or desc.get("model"), area=desc.get("area"),
            ha_device_id=ha_dev, lqi=_num(info.get("lqi")), rssi=_num(info.get("rssi")),
            details={"ieee": ieee, "nwk": info.get("nwk"), "power_source": info.get("power_source")},
        )
        target = None
        if role == "zb_coordinator":
            coord_id = key
            if radio_host:
                target = graph.resolve("ip:" + radio_host)
        target = target or graph.node_for_ha(ha_dev)
        if target:
            graph.merge_into(key, target, [NET_ZIGBEE], **fields)
            if role == "zb_coordinator" and graph.nodes[target]["role"] == "client":
                graph.nodes[target]["role"] = "zb_coordinator"
        else:
            graph.add(key, [NET_ZIGBEE], **fields)

    for info in infos:
        src = "zb:" + norm_mac(info.get("ieee"))
        for nb in info.get("neighbors") or []:
            graph.link(src, "zb:" + norm_mac(nb.get("ieee")), NET_ZIGBEE,
                       lqi=_num(nb.get("lqi")), relationship=nb.get("relationship", ""))

    if coord_id:
        cid = graph.resolve(coord_id)
        if cid and not radio_host:
            graph.link(ha_id, cid, NET_HOST, desc="USB / seriell")
        # Geräte ohne bekannte Nachbarschaft trotzdem an den Koordinator hängen
        for info in infos:
            nid = graph.resolve("zb:" + norm_mac(info.get("ieee")))
            if nid and nid != cid and not graph.has_link(nid, NET_ZIGBEE):
                graph.link(cid, nid, NET_ZIGBEE, lqi=_num(info.get("lqi")), assumed=True)
    return f"{len(infos)} Geräte"


BLE_COMPANIES = {
    0x004C: "Apple", 0x0006: "Microsoft", 0x0075: "Samsung", 0x00E0: "Google", 0x0087: "Garmin",
    0x0059: "Nordic Semiconductor", 0x02E1: "Victron Energy", 0x0499: "Ruuvi Innovations",
    0x0157: "Xiaomi", 0x038F: "Xiaomi", 0x06D5: "Eve Systems", 0x0131: "Cypress", 0x004F: "Apple (Accessory)",
}
MAX_SCANNERS_PER_DEVICE = 3


def add_bluetooth(hass: HomeAssistant, graph: Graph, idx: HaIndex, ha_id: str) -> str:
    """Bluetooth: Master (lokaler Adapter), Proxys (ESPHome/Shelly …), Endgeräte.

    Bluetooth LE kennt kein Routing. Die Rollen folgen deshalb der Funktion in HA:
    * ble_master – Bluetooth-Adapter von Home Assistant selbst
    * ble_proxy  – entfernter Scanner (Bluetooth-Proxy), reicht Advertisements weiter
    * ble        – Endgerät; jede Verbindung ist ein Scanner, der das Gerät hört (mit RSSI)
    """
    if "bluetooth" not in hass.config.components:
        return "nicht eingerichtet"
    import time

    from homeassistant.components import bluetooth

    scanners = bluetooth.async_current_scanners(hass)
    scanner_ids: dict[str, str] = {}
    scanner_names: dict[str, str] = {}
    local_n = proxy_n = 0
    for sc in scanners:
        source = norm_mac(sc.source)
        key = "bt:" + source
        ha_dev = idx.by_bt.get(source) or idx.by_mac.get(source)
        local = str(getattr(sc, "adapter", "")).startswith("hci")
        local_n += local
        proxy_n += not local
        desc = idx.describe(ha_dev)
        target = graph.node_for_ha(ha_dev) or graph.resolve("mac:" + source)
        mode = getattr(sc, "current_mode", None)
        try:
            heard_n = len(sc.discovered_devices)
        except Exception:  # noqa: BLE001
            heard_n = None
        fields = dict(name=sc.name, manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                      area=desc.get("area"), ha_device_id=ha_dev,
                      details={"bt_scanner": True, "bt_adapter": getattr(sc, "adapter", ""),
                               "bt_source": fmt_mac(source), "connectable": sc.connectable,
                               "scan_mode": str(getattr(mode, "value", mode) or ""),
                               "ble_heard": heard_n,
                               "ble_role": "Master (lokaler Adapter)" if local else "Proxy (entfernter Scanner)"})
        role = "ble_master" if local else "ble_proxy"
        if target:
            graph.merge_into(key, target, [NET_BLE], **fields)
            graph.add_sub_role(target, role)
        else:
            graph.add(key, [NET_BLE], role=role, **fields)
        if local:
            graph.link(ha_id, key, NET_HOST, desc="lokaler Bluetooth-Adapter")
        scanner_ids[source] = key
        scanner_names[key] = sc.name

    # Wer hört welches Gerät? Pro Scanner die Liste seiner Geräte (wie die HA-Visualisierung)
    heard: dict[str, list[tuple[str, int | None, float | None]]] = {}
    for sc in scanners:
        skey = scanner_ids.get(norm_mac(sc.source))
        try:
            items = dict(sc.discovered_devices_and_advertisement_data)
            stamps = dict(getattr(sc, "discovered_device_timestamps", {}) or {})
        except Exception:  # noqa: BLE001
            continue
        for addr, (_dev, adv) in items.items():
            heard.setdefault(norm_mac(addr), []).append(
                (skey, _num(getattr(adv, "rssi", None)), stamps.get(addr)))

    infos = list(bluetooth.async_discovered_service_info(hass, connectable=False))
    known, unknown = [], []
    for si in infos:
        addr = norm_mac(si.address)
        if addr in scanner_ids:
            continue
        ha_dev = idx.by_bt.get(addr) or idx.by_mac.get(addr)
        (known if ha_dev else unknown).append((si, ha_dev))
    unknown.sort(key=lambda x: x[0].rssi or -200, reverse=True)

    now = time.monotonic()
    for si, ha_dev in known + [(s, None) for s, _ in unknown[:MAX_UNKNOWN_BLE]]:
        addr = norm_mac(si.address)
        key = "ble:" + addr
        desc = idx.describe(ha_dev)
        hearers = sorted(heard.get(addr) or [(scanner_ids.get(norm_mac(si.source)), _num(si.rssi), None)],
                         key=lambda h: h[1] if h[1] is not None else -200, reverse=True)
        hearers = [h for h in hearers if h[0]]
        if not hearers:
            # Scanner nicht in der Geräteliste des Adapters: über die Quelle des letzten Advertisements zuordnen
            src = norm_mac(si.source)
            sk = (scanner_ids.get(src) or graph.node_for_ha(idx.by_bt.get(src) or idx.by_mac.get(src))
                  or graph.resolve("mac:" + src))
            if sk:
                hearers = [(sk, _num(si.rssi), None)]
        best = hearers[0][1] if hearers else _num(si.rssi)
        companies = [BLE_COMPANIES.get(k, f"0x{k:04X}") for k in (getattr(si, "manufacturer_data", None) or {})]
        try:
            age = round(now - float(si.time))
        except (TypeError, ValueError):
            age = None
        fields = dict(name=desc.get("ha_name") or si.name or fmt_mac(addr), mac=fmt_mac(addr),
                      manufacturer=desc.get("manufacturer") or (companies[0] if companies else None),
                      model=desc.get("model"), area=desc.get("area"), ha_device_id=ha_dev,
                      rssi=best, unknown=ha_dev is None,
                      details={"ble_name": si.name, "connectable": si.connectable,
                               "last_seen_s": age, "ble_companies": ", ".join(companies),
                               "ble_services": len(getattr(si, "service_uuids", None) or []),
                               "heard_by": [{"scanner": scanner_names.get(h[0], h[0]), "rssi": h[1]}
                                            for h in hearers[:6]]})
        target = graph.node_for_ha(ha_dev)
        if target:
            graph.merge_into(key, target, [NET_BLE], **fields)
        else:
            graph.add(key, [NET_BLE], role="ble", **fields)
        for skey, rssi, _ts in hearers[:MAX_SCANNERS_PER_DEVICE]:
            graph.link(skey, key, NET_BLE, rssi=rssi)
    return (f"{local_n} Master, {proxy_n} Proxys, {len(known)} bekannte + {len(unknown)} unbekannte Geräte")


async def read_thread_routers(hass: HomeAssistant) -> list:
    """Thread-Border-Router aus dem mDNS-Cache (_meshcop._udp) – dieselbe Quelle wie HAs Thread-Seite."""
    try:
        from homeassistant.components import zeroconf
        from homeassistant.components.thread import discovery as td
    except Exception as exc:  # noqa: BLE001
        _LOGGER.debug("Thread-Discovery nicht verfügbar: %s", exc)
        return []
    aiozc = await zeroconf.async_get_async_instance(hass)
    return list(td.async_read_zeroconf_cache(aiozc))


def norm_name(value: Any) -> str:
    """Namen vergleichbar machen: Kleinbuchstaben, ohne .local/.fritz.box und Sonderzeichen."""
    text = re.sub(r"\.(local|lan|fritz\.box|home|localdomain)\.?$", "", str(value or "").strip().lower())
    return re.sub(r"[^a-z0-9]", "", text)


def mac_from_ipv6(addr: str) -> str:
    """MAC aus einer EUI-64-basierten IPv6-Adresse (…xxff:fexx…) ableiten, sonst ''."""
    import ipaddress
    try:
        raw = ipaddress.IPv6Address(addr.split("%")[0]).packed[8:]
    except ValueError:
        return ""
    if raw[3] == 0xFF and raw[4] == 0xFE:
        return bytes([raw[0] ^ 0x02, raw[1], raw[2], raw[5], raw[6], raw[7]]).hex()
    return ""


def _find_node_for_host(graph: Graph, idx: HaIndex, ips: list[str], macs: list[str], names: list[str]) -> tuple[str | None, str]:
    """Fritz!Box-/HA-Knoten zu IP, MAC oder Hostname finden. Gibt (Knoten, Grund) zurück."""
    for addr in ips:
        t = graph.resolve("ip:" + addr)
        if t:
            return t, f"IP {addr}"
    for addr in ips:
        mac = idx.ip_to_mac.get(addr)
        if mac:
            macs = [mac, *macs]
    for mac in macs:
        t = graph.resolve("mac:" + mac) or graph.node_for_ha(idx.by_mac.get(mac) or idx.by_bt.get(mac))
        if t:
            return t, f"MAC {fmt_mac(mac)}"
    for host in names:
        t = graph.node_for_ha(idx.by_host.get(host.lower()))
        if t:
            return t, f"Host {host}"
    wanted = {norm_name(x) for x in names if norm_name(x)}
    if wanted:
        hits = [n["id"] for n in graph.nodes.values()
                if n["role"] != "ha" and (norm_name(n["name"]) in wanted
                                          or norm_name(n["details"].get("ha_name")) in wanted)]
        if len(hits) == 1:
            return hits[0], "Gerätename"
    return None, ""


def add_thread_routers(graph: Graph, idx: HaIndex, ha_id: str, routers: list,
                       master_id: str | None = None) -> str:
    """Border-Router (HomePod, Nest Hub, Aqara, OTBR …) als Thread-Knoten.

    Gerät und Border-Router sind dasselbe Gerät mit zwei Funkschnittstellen. Der
    Abgleich mit dem Fritz!Box-Client läuft über IP (mDNS), MAC (device_tracker/ARP,
    EUI-64-IPv6), Hostnamen und Gerätenamen.
    """
    merged = created = 0
    for r in routers:
        ext = str(r.extended_address or "").lower()
        if not ext:
            continue
        key = "th:" + ext
        vendor = r.vendor_name or r.brand or ""
        model = r.model_name or ""
        name = " ".join(x for x in (vendor, model) if x) or r.instance_name
        v4 = [a for a in r.addresses if ":" not in a]
        v6_macs = [m for m in (mac_from_ipv6(a) for a in r.addresses if ":" in a) if m]
        host = (r.server or "").rstrip(".").lower()
        names = [x for x in (host, host.split(".")[0] if host else "", r.instance_name) if x]
        target, why = _find_node_for_host(graph, idx, v4, v6_macs, names)
        details = {"thread_role": "Border-Router", "thread_network": r.network_name,
                   "thread_version": r.thread_version, "thread_ext": ext,
                   "border_agent_id": r.border_agent_id,
                   "thread_addresses": ", ".join(r.addresses[:4]), "mdns_host": (r.server or "").rstrip(".")}
        if target:
            graph.merge_into(key, target, [NET_THREAD], manufacturer=vendor, model=model, details=details)
            graph.add_sub_role(target, "thread_br")
            graph.merge_log.append({"keep": graph.nodes[graph.resolve(target)]["name"], "drop": name,
                                    "drop_id": key, "keep_id": graph.resolve(target),
                                    "reason": f"Thread-Border-Router über {why}"})
            merged += 1
        else:
            graph.add(key, [NET_THREAD], name=name, role="thread_br", manufacturer=vendor, model=model,
                      ip=v4[0] if v4 else "", details=details)
            if master_id:
                # Ein Border-Router hängt immer per WLAN/LAN am Heimnetz, auch wenn die Fritz!Box ihn nicht listet
                graph.link(master_id, key, NET_WIFI, band="unknown", assumed=True,
                           desc="Netzwerkanbindung des Border-Routers (angenommen)")
            else:
                graph.link(ha_id, key, NET_HOST, desc="Border-Router im Netzwerk (angenommen)", assumed=True)
            created += 1
    if not routers:
        return "keine Border-Router gefunden"
    return f"{len(routers)} Border-Router ({merged} mit vorhandenem Gerät verknüpft, {created} ohne Zuordnung)"


_MOB_KEYS = ("connection_type", "network_type", "wifi_connection", "ssid", "mobile_data",
             "cellular_technology", "sim_1", "sim_2", "cellular_provider")
_NO_VALUE = {"", "unknown", "unavailable", "none", "<not connected>", "not connected", "not_connected", "off"}


def mobile_mode(vals: dict[str, str]) -> tuple[str | None, str]:
    """Aus den Companion-App-Sensoren: ('mobile'|'wifi'|None, Technik wie '5G'/'LTE')."""
    low = {k: str(v).strip().lower() for k, v in vals.items()}
    ct = low.get("connection_type", "") or low.get("network_type", "")
    wifi = bool(re.search(r"wi-?fi", ct)) or any(low.get(k, "") not in _NO_VALUE for k in ("ssid", "wifi_connection"))
    cell_txt = " ".join(low.get(k, "") for k in ("connection_type", "network_type", "cellular_technology"))
    cell = bool(re.search(r"cell|mobile|lte|gsm|umts|\bnr\b|[2345]g|edge|hspa", cell_txt)) or low.get("mobile_data") == "on"
    tech = ""
    m = re.search(r"(5g|4g|3g|2g|lte|nr|umts|hspa|edge|gsm)", " ".join(low.get(k, "") for k in ("cellular_technology", "network_type", "connection_type")))
    if m:
        tech = {"nr": "5G"}.get(m.group(1), m.group(1).upper())
    if wifi:
        return "wifi", ""
    if cell:
        return "mobile", tech or "Mobilfunk"
    return None, ""


def add_mobile(hass: HomeAssistant, graph: Graph, idx: HaIndex, ha_id: str) -> str:
    """Geräte mit der HA-Companion-App (mobile_app): meldet sich ein Handy per Mobilfunk (also remote,
    nicht im Heimnetz), wird es mit einer Linie 'Mobilfunk' zu Home Assistant dargestellt."""
    ent_reg = er.async_get(hass)
    devs = [d for d in idx.dev_reg.devices.values()
            if not d.disabled_by and any(i[0] == "mobile_app" for i in d.identifiers)]
    n_mobile = 0
    for dev in devs:
        vals: dict[str, str] = {}
        avail = False
        for ent in er.async_entries_for_device(ent_reg, dev.id):
            st = hass.states.get(ent.entity_id)
            if st is None:
                continue
            if st.state != "unavailable":
                avail = True
            eid = ent.entity_id.lower()
            for k in _MOB_KEYS:
                if k not in vals and re.search(rf"_{k}(_\d+)?$", eid):
                    vals[k] = st.state
        mode, tech = mobile_mode(vals)
        if mode != "mobile":
            continue
        desc = idx.describe(dev.id)
        node_id = graph.node_for_ha(dev.id) or ("ha:" + dev.id)
        graph.add(node_id, [NET_MOBILE], name=desc.get("ha_name") or dev.id, role="client",
                  manufacturer=desc.get("manufacturer"), model=desc.get("model"), area=desc.get("area"),
                  ha_device_id=dev.id, active=avail,
                  details={"mobile_tech": tech, "provider": vals.get("cellular_provider") or None,
                           "hint": "Remote über Mobilfunk verbunden (laut HA-Companion-App) – nicht im Heimnetz"})
        graph.link(ha_id, node_id, NET_MOBILE, assumed=False, tech=tech,
                   desc=f"Mobilfunk {tech} – Zugriff von außen (HA-App)")
        n_mobile += 1
    if not devs:
        return "keine Companion-App-Geräte"
    return f"{len(devs)} Companion-App-Geräte, {n_mobile} per Mobilfunk"


def add_matter(hass: HomeAssistant, graph: Graph, idx: HaIndex, ha_id: str) -> str:
    if "matter" not in hass.config.components:
        return "nicht eingerichtet"
    from chip.clusters import Objects as Clusters
    from homeassistant.components.matter.helpers import get_node_from_device_entry

    iface_enum = Clusters.GeneralDiagnostics.Enums.InterfaceTypeEnum
    role_enum = Clusters.ThreadNetworkDiagnostics.Enums.RoutingRoleEnum
    seen: dict[int, str] = {}
    candidates = failed = 0
    last_error = ""
    ext_to_key: dict[str, str] = {}
    neighbors: list[tuple[str, Any]] = []
    route_tables: list[tuple[str, Any]] = []
    thread_name = ""

    for dev in list(idx.dev_reg.devices.values()):
        if not any(i[0] == "matter" for i in dev.identifiers):
            continue
        candidates += 1
        try:
            node = get_node_from_device_entry(hass, dev)
        except Exception as exc:  # noqa: BLE001
            node, last_error = None, str(exc)
            _LOGGER.debug("Matter-Knoten für %s nicht lesbar: %s", dev.name, exc)
        if node is None:
            failed += 1
            continue
        if node.node_id in seen:
            continue
        key = f"mt:{node.node_id}"
        seen[node.node_id] = key
        is_bridge = bool(node.is_bridge_device)

        net, hw = "unknown", ""
        for itf in node.get_attribute_value(
            0, None, Clusters.GeneralDiagnostics.Attributes.NetworkInterfaces) or []:
            if not getattr(itf, "isOperational", False):
                continue
            if itf.type == iface_enum.kThread:
                net = "thread"
            elif itf.type == iface_enum.kWiFi:
                net = "wifi"
            elif itf.type == iface_enum.kEthernet:
                net = "ethernet"
            else:
                continue
            hw = _hw_hex(itf.hardwareAddress)
            break

        role, tcl, ext, extra = "client", None, "", {}
        if net == "thread":
            tcl = node.get_cluster(0, Clusters.ThreadNetworkDiagnostics)
            rr = getattr(tcl, "routingRole", None) if tcl else None
            if rr == role_enum.kLeader:
                role, rr_text = "thread_leader", "Leader"
            elif rr == role_enum.kRouter:
                role, rr_text = "thread_router", "Router"
            elif rr == role_enum.kReed:
                role, rr_text = "thread_end", "Router-fähiges Endgerät (REED)"
            elif rr == role_enum.kSleepyEndDevice:
                role, rr_text = "thread_end", "Schlafendes Endgerät (SED)"
            else:
                role, rr_text = "thread_end", "Endgerät"
            ext_raw = getattr(tcl, "extAddress", None) if tcl else None
            if isinstance(ext_raw, int) and ext_raw:
                ext = f"{ext_raw:016x}"
            extra = {"thread_role": rr_text, "thread_ext": ext,
                     "thread_rloc16": (f"0x{int(tcl.rloc16):04X}" if tcl and getattr(tcl, "rloc16", None) is not None else None),
                     "thread_channel": getattr(tcl, "channel", None) if tcl else None,
                     "thread_partition": getattr(tcl, "partitionId", None) if tcl else None}
            if tcl is not None and isinstance(getattr(tcl, "networkName", None), (str, bytes)):
                nm = tcl.networkName
                thread_name = nm.decode("utf-8", "replace") if isinstance(nm, bytes) else nm
                extra["thread_network"] = thread_name

        if net == "wifi":
            try:
                wcl = node.get_cluster(0, Clusters.WiFiNetworkDiagnostics)
                w_rssi = getattr(wcl, "rssi", None) if wcl else None
                if isinstance(w_rssi, int) and -110 <= w_rssi <= -10:
                    extra["wifi_rssi"] = w_rssi
                ch = getattr(wcl, "channelNumber", None) if wcl else None
                if ch:
                    extra["wifi_channel"] = ch
            except Exception as exc:  # noqa: BLE001
                _LOGGER.debug("Matter-WLAN-Diagnose nicht lesbar: %s", exc)
        desc = idx.describe(dev.id)
        fields = dict(name=desc.get("ha_name") or node.name or key, ha_device_id=dev.id,
                      manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                      area=desc.get("area"), active=bool(node.available),
                      details={"matter_node_id": node.node_id, "matter_network": net,
                               "bridge": bool(node.is_bridge_device), **extra})
        if net in ("wifi", "ethernet"):
            target = graph.node_for_ha(dev.id) or graph.resolve("mac:" + hw)
            if not target:
                ha_dev = idx.find_for_ip_mac(mac=hw)
                target = graph.node_for_ha(ha_dev)
            nets = [NET_WIFI if net == "wifi" else NET_LAN, "matter"]
            if target:
                fields.pop("name")
                graph.merge_into(key, target, nets, **fields)
            else:
                graph.add(key, nets, role="client", mac=fmt_mac(hw), **fields)
            if is_bridge:
                graph.add_sub_role(key, "matter_bridge")
        else:
            nets = [NET_THREAD, "matter"] if net == "thread" else ["matter"]
            graph.add(key, nets, role=role, mac=fmt_mac(hw), **fields)
            for e in {ext, hw} - {""}:
                ext_to_key[e] = key
            if is_bridge:
                graph.add_sub_role(key, "matter_bridge")
            if tcl is not None:
                route_tables.append((key, tcl))
            for nb in (getattr(tcl, "neighborTable", None) or []) if tcl else []:
                neighbors.append((key, nb))

    for key, nb in neighbors:
        ext = f"{int(getattr(nb, 'extAddress', 0) or 0):016x}"
        other = ext_to_key.get(ext) or graph.resolve("th:" + ext)
        child = bool(getattr(nb, "isChild", False))
        if not other:
            other = "th:" + ext
            full = bool(getattr(nb, "fullThreadDevice", True))
            graph.add(other, [NET_THREAD], name=f"Thread-{'Router' if (full and not child) else 'Gerät'} …{ext[-4:].upper()}",
                      role="thread_router" if (full and not child) else "thread_end", mac=fmt_mac(ext),
                      details={"thread_ext": ext, "thread_role": "Router (nicht in Matter bekannt)" if (full and not child) else "Endgerät (nicht in Matter bekannt)",
                               "hint": "Nicht in Matter bekannt – z. B. Border-Router oder Gerät eines anderen Ökosystems"})
            ext_to_key[ext] = other
        graph.link(key, other, NET_THREAD, lqi=_num(getattr(nb, "lqi", None)),
                   rssi=_num(getattr(nb, "averageRssi", None)),
                   relationship="Child" if child else "Neighbor")

    # Router-zu-Router-Verbindungen (Routentabelle) mit LQI in beide Richtungen
    for key, tcl in route_tables:
        for rt in (getattr(tcl, "routeTable", None) or []):
            if not getattr(rt, "linkEstablished", True):
                continue
            ext = f"{int(getattr(rt, 'extAddress', 0) or 0):016x}"
            other = ext_to_key.get(ext) or graph.resolve("th:" + ext)
            if other and other != key:
                lqi = max(int(getattr(rt, "lqiIn", 0) or 0), int(getattr(rt, "lqiOut", 0) or 0)) * 85  # 0..3 → ~0..255
                graph.link(key, other, NET_THREAD, lqi=min(255, lqi) or None, relationship="Router")

    # Unbekannte Thread-Router/-Geräte: Verbindung zu HA nur annehmen, wenn sie sonst nirgends hängen
    for ext, k in ext_to_key.items():
        nid = graph.resolve(k)
        if k.startswith("th:") and nid and not graph.has_link(nid) and NET_THREAD in graph.nodes[nid]["networks"]:
            graph.link(ha_id, k, NET_HOST, desc="Thread-Router (angenommen)", assumed=True)

    # Thread-Geräte ohne Nachbarinformationen an ein Sammel-Netz hängen
    orphans = [k for k in set(ext_to_key.values()) | {v for v in seen.values()}
               if (nid := graph.resolve(k)) and NET_THREAD in graph.nodes[nid]["networks"]
               and not graph.has_link(nid, NET_THREAD)]
    brs = [n for n in graph.nodes.values()
           if (n["role"] == "thread_br" or "thread_br" in n["sub_roles"]) and n["id"] != "thread_net"
           and NET_THREAD in n["networks"]]
    same = [n for n in brs if thread_name and n["details"].get("thread_network") == thread_name]
    brs = same or brs
    br_ids = {b["id"] for b in brs}
    orphans = [k for k in orphans if graph.resolve(k) not in br_ids]
    if orphans and brs:
        # Geräte ohne Nachbartabelle hängen an einem echten Border-Router (angenommen)
        for k in orphans:
            nid = graph.resolve(k)
            if nid and nid != brs[0]["id"]:
                graph.link(brs[0]["id"], nid, NET_THREAD, assumed=True)
    elif orphans:
        tn = "thread_net"
        graph.add(tn, [NET_THREAD], name=f"Thread-Netz {thread_name}".strip(), role="thread_br")
        graph.link(ha_id, tn, NET_HOST, desc="über Matter-Server / Border-Router", assumed=True)
        for k in orphans:
            graph.link(tn, k, NET_THREAD, assumed=True)
    if candidates and not seen:
        return f"Fehler: {candidates} Matter-Geräte, aber keine Knotendaten ({last_error or 'Matter-Server nicht verbunden?'})"
    extra = f", {failed} nicht lesbar" if failed else ""
    return f"{len(seen)} Knoten{extra}"


def _hw_hex(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return value.hex()
    if isinstance(value, str):
        import base64
        try:
            return base64.b64decode(value).hex()
        except Exception:  # noqa: BLE001
            return norm_mac(value)
    return ""


def _num(value: Any) -> int | None:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


async def _read_arp(hass: HomeAssistant) -> dict[str, str]:
    """IP→MAC aus der ARP-Tabelle des HA-Hosts (nur lokales Subnetz, sonst leer)."""
    def _read() -> dict[str, str]:
        out: dict[str, str] = {}
        try:
            with open("/proc/net/arp", encoding="utf-8") as fh:
                next(fh, None)
                for line in fh:
                    parts = line.split()
                    if len(parts) >= 4 and parts[3] != "00:00:00:00:00:00":
                        out[parts[0]] = norm_mac(parts[3])
        except OSError:
            pass
        return out
    return await hass.async_add_executor_job(_read)


# ─────────────────────────────────────────────────────────────────────────────

_SIG_RE = re.compile(r"_(wi_?fi_signal(_strength)?|signal_strength|signal_level|signal|rssi)(_\d+)?$")
_LQI_RE = re.compile(r"_(lqi|link_?quality)(_\d+)?$")
_ZB_PLATFORMS = {"zha", "mqtt", "deconz"}


def apply_ha_signals(hass: HomeAssistant, graph: Graph, idx: HaIndex) -> str:
    """Feldstärke/LQI und Erreichbarkeit aus den HA-Entitäten der Geräte übernehmen.

    * WLAN-Geräte (ESPHome, Shelly, Tasmota, Matter …) melden ihre Signalstärke als Sensor
      (device_class signal_strength, z. B. „WiFi Signal“) – das wird als RSSI an die WLAN-Verbindung geschrieben.
    * Ist ein Gerät in der Fritz!Box „inaktiv“ (z. B. ESP32 im WLAN-Sparmodus), aber seine HA-Entitäten sind
      verfügbar, gilt es als online.
    """
    ent_reg = er.async_get(hass)
    n_sig = n_online = 0
    for node in graph.nodes.values():
        if node["role"] in ("master", "ha"):
            continue
        wifi_dbm = node["details"].get("wifi_rssi")
        zb_dbm = zb_lqi = None
        online = False
        src = ""
        for did in node.get("ha_device_ids") or []:
            for ent in er.async_entries_for_device(ent_reg, did):
                st = hass.states.get(ent.entity_id)
                if st is None:
                    continue
                if st.state != "unavailable":
                    online = True
                if st.state in ("unavailable", "unknown", ""):
                    continue
                eid = ent.entity_id.lower()
                try:
                    val = float(st.state)
                except ValueError:
                    continue
                dc = st.attributes.get("device_class") or ent.device_class or ent.original_device_class
                if ent.entity_id.startswith("sensor.") and (dc == "signal_strength" or _SIG_RE.search(eid)):
                    unit = str(st.attributes.get("unit_of_measurement") or "")
                    dbm = val / 2 - 100 if unit == "%" else (val if val < 0 else None)
                    if dbm is None or not -110 <= dbm <= -10:
                        continue
                    if ent.platform in _ZB_PLATFORMS and node["role"].startswith("zb_"):
                        zb_dbm = dbm
                    elif wifi_dbm is None:
                        wifi_dbm, src = dbm, f"{ent.platform}-Sensor"
                elif ent.entity_id.startswith("sensor.") and _LQI_RE.search(eid) and 0 <= val <= 255:
                    zb_lqi = int(val)
        mine = [l for l in graph.links if node["id"] in (l["source"], l["target"])]
        wl = [l for l in mine if l["net"] == "wifi"]
        if wifi_dbm is not None and wl:
            best = max(wl, key=lambda l: (l.get("speed_rx") or 0) + (l.get("speed_tx") or 0))
            if best.get("rssi") is None:
                best["rssi"] = int(wifi_dbm)
                best["rssi_src"] = src or "Matter-Diagnose"
                n_sig += 1
            node["details"]["wifi_rssi"] = int(wifi_dbm)
        elif wifi_dbm is not None:
            node["details"]["wifi_rssi"] = int(wifi_dbm)
        for l in mine:
            if l["net"] == "zigbee":
                if zb_dbm is not None and l.get("rssi") is None:
                    l["rssi"], l["rssi_src"] = int(zb_dbm), "ZHA-Sensor"
                    n_sig += 1
                if zb_lqi is not None and l.get("lqi") is None:
                    l["lqi"] = zb_lqi
        if online and not node.get("active", True):
            node["active"] = True
            node["details"]["online_note"] = "Fritz!Box meldet das Gerät inaktiv (z. B. WLAN-Sparmodus), seine HA-Entitäten sind aber verfügbar"
            n_online += 1
    return f"{n_sig} Signalwerte, {n_online} Geräte als online erkannt"


async def build_graph(hass: HomeAssistant, fritz: dict | None, fritz_status: str) -> dict:
    graph = Graph()
    idx = HaIndex(hass)
    sources: dict[str, str] = {"fritz": fritz_status}
    try:
        for ip, mac in (await _read_arp(hass)).items():
            idx.ip_to_mac.setdefault(ip, mac)
    except Exception as exc:  # noqa: BLE001
        _LOGGER.debug("ARP-Tabelle nicht lesbar: %s", exc)

    master_id = add_fritz(graph, idx, fritz or {})
    ha_id = await add_ha_host(hass, graph, master_id)

    n_clients = sum(1 for n in graph.nodes.values() if n["role"] == "client")
    if n_clients == 0:
        try:
            added = add_router_trackers(hass, graph, idx, master_id or ha_id)
            if added:
                sources["fritz"] += f" – Ersatz: {added} Geräte aus HA-device_tracker"
        except Exception as exc:  # noqa: BLE001
            _LOGGER.debug("Tracker-Fallback: %s", exc)

    try:
        routers = await read_thread_routers(hass)
        sources["thread"] = add_thread_routers(graph, idx, ha_id, routers, master_id)
    except Exception as exc:  # noqa: BLE001
        _LOGGER.warning("Thread-Border-Router nicht lesbar: %s", exc, exc_info=True)
        sources["thread"] = f"Fehler: {exc}"
    for name, func in (("zha", add_zha), ("bluetooth", add_bluetooth), ("matter", add_matter), ("mobil", add_mobile)):
        try:
            sources[name] = func(hass, graph, idx, ha_id)
        except Exception as exc:  # noqa: BLE001
            _LOGGER.warning("Quelle %s konnte nicht gelesen werden: %s", name, exc, exc_info=True)
            sources[name] = f"Fehler: {exc}"

    from .identity import add_registry_devices, connect_orphans, link_border_routers, resolve_identities
    identity: dict[str, Any] = {}
    skipped_devices: list[dict] = []
    try:
        identity = resolve_identities(graph, idx)
        if identity["merged"]:
            sources["zusammenführung"] = f"{identity['merged']} Geräte aus mehreren Netzen vereint"
        reg = add_registry_devices(graph, idx, master_id, ha_id)
        skipped_devices = reg.get("skipped", [])
        if reg["added"] or reg["attached"]:
            sources["ha_geräteliste"] = f"{reg['added']} Netzwerkgeräte nur in HA gefunden, {reg['attached']} zusätzlichen Geräten zugeordnet"
            second = resolve_identities(graph, idx)          # neue Knoten gegen Seriennummer/Namen abgleichen
            identity["merged"] += second["merged"]
            identity["blocked"] += second["blocked"]
            for k, v in second["passes"].items():
                identity["passes"][k] = identity["passes"].get(k, 0) + v
        link_border_routers(graph)
        identity["verbunden"] = connect_orphans(graph, ha_id, master_id)
        sources["signale"] = apply_ha_signals(hass, graph, idx)
        annotate_links(graph)
    except Exception as exc:  # noqa: BLE001
        _LOGGER.warning("Geräte-Zusammenführung fehlgeschlagen: %s", exc, exc_info=True)

    result = graph.as_dict()
    result["merges"] = graph.merge_log
    result["identity"] = identity
    result["skipped"] = skipped_devices
    result["sources"] = sources
    try:
        result.update(add_spatial(hass, graph))
    except Exception as exc:  # noqa: BLE001
        _LOGGER.debug("Etagen/Bereiche nicht lesbar: %s", exc)
        result.update({"floors": [], "areas": []})
    return result


def add_spatial(hass: HomeAssistant, graph: Graph) -> dict:
    """Etage/Bereich je Knoten (aus der HA-Geräteregistry) + Listen für die Karte."""
    area_reg = ar.async_get(hass)
    floor_reg = fr.async_get(hass)
    dev_reg = dr.async_get(hass)
    areas = {a.id: a for a in area_reg.async_list_areas()}
    for node in graph.nodes.values():
        devs = [d for d in (dev_reg.async_get(i) for i in (node.get("ha_device_ids") or [node.get("ha_device_id")]) if i) if d]
        dev = next((d for d in devs if d.area_id), devs[0] if devs else None)   # Gerät mit Bereich bevorzugen
        area = areas.get(dev.area_id) if dev and dev.area_id else None
        node["area_id"] = area.id if area else ""
        node["floor_id"] = (area.floor_id or "") if area else ""
        if dev:
            det = node["details"]
            floor = floor_reg.async_get_floor(area.floor_id) if area and area.floor_id else None
            extra = {
                "firmware": dev.sw_version, "hw_version": dev.hw_version,
                "floor": floor.name if floor else "",
                "integrations": ", ".join(sorted({i[0] for i in dev.identifiers})),
                "via": (dev_reg.async_get(dev.via_device_id).name or "") if dev.via_device_id and dev_reg.async_get(dev.via_device_id) else "",
            }
            for k, v in extra.items():
                if v and not det.get(k):
                    det[k] = v
    floors = [
        {"id": f.floor_id, "name": f.name, "level": f.level if f.level is not None else 0}
        for f in floor_reg.async_list_floors()
    ]
    floors.sort(key=lambda f: (f["level"], f["name"]))
    return {
        "floors": floors,
        "areas": [{"id": a.id, "name": a.name, "floor_id": a.floor_id or ""} for a in areas.values()],
    }
