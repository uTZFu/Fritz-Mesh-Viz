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
from homeassistant.helpers import floor_registry as fr

_LOGGER = logging.getLogger(__name__)

# Netze (für Filter/Farben im Frontend)
NET_WIFI = "wifi"
NET_LAN = "lan"
NET_ZIGBEE = "zigbee"
NET_BLE = "ble"
NET_THREAD = "thread"
NET_HOST = "host"  # interne Verbindung (USB-Stick, lokaler BT-Adapter, Matter-Server)

MAX_UNKNOWN_BLE = 150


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
                "area": "", "ha_device_id": None, "details": {},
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
        return node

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
            return
        lnk = {"source": s, "target": t, "net": net, "assumed": False, **fields}
        self._link_idx[key] = lnk
        self.links.append(lnk)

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

        # device_tracker liefern IP ↔ MAC (z.B. AVM FRITZ!Box Tools, Nmap, …)
        for state in hass.states.async_all("device_tracker"):
            ip = state.attributes.get("ip")
            mac = norm_mac(state.attributes.get("mac"))
            if ip and mac:
                self.ip_to_mac.setdefault(str(ip), mac)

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


def add_bluetooth(hass: HomeAssistant, graph: Graph, idx: HaIndex, ha_id: str) -> str:
    if "bluetooth" not in hass.config.components:
        return "nicht eingerichtet"
    from homeassistant.components import bluetooth

    scanners = bluetooth.async_current_scanners(hass)
    scanner_ids: dict[str, str] = {}
    for sc in scanners:
        source = norm_mac(sc.source)
        key = "bt:" + source
        ha_dev = idx.by_bt.get(source) or idx.by_mac.get(source)
        local = str(getattr(sc, "adapter", "")).startswith("hci")
        desc = idx.describe(ha_dev)
        target = graph.node_for_ha(ha_dev) or graph.resolve("mac:" + source)
        fields = dict(name=sc.name, manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                      area=desc.get("area"), ha_device_id=ha_dev,
                      details={"bt_scanner": True, "bt_adapter": getattr(sc, "adapter", ""),
                               "bt_source": fmt_mac(source), "connectable": sc.connectable})
        if target:
            graph.merge_into(key, target, [NET_BLE], **fields)
        else:
            graph.add(key, [NET_BLE], role="bt_scanner", **fields)
        if local:
            graph.link(ha_id, key, NET_HOST, desc="lokaler Bluetooth-Adapter")
        scanner_ids[source] = key

    infos = list(bluetooth.async_discovered_service_info(hass, connectable=False))
    known, unknown = [], []
    for si in infos:
        addr = norm_mac(si.address)
        if addr in scanner_ids:
            continue
        ha_dev = idx.by_bt.get(addr) or idx.by_mac.get(addr)
        (known if ha_dev else unknown).append((si, ha_dev))
    unknown.sort(key=lambda x: x[0].rssi or -200, reverse=True)

    for si, ha_dev in known + [(s, None) for s, _ in unknown[:MAX_UNKNOWN_BLE]]:
        addr = norm_mac(si.address)
        key = "ble:" + addr
        desc = idx.describe(ha_dev)
        fields = dict(name=desc.get("ha_name") or si.name or fmt_mac(addr), mac=fmt_mac(addr),
                      manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                      area=desc.get("area"), ha_device_id=ha_dev, rssi=_num(si.rssi),
                      unknown=ha_dev is None, details={"ble_name": si.name})
        target = graph.node_for_ha(ha_dev)
        if target:
            graph.merge_into(key, target, [NET_BLE], **fields)
        else:
            graph.add(key, [NET_BLE], role="ble", **fields)
        graph.link(scanner_ids.get(norm_mac(si.source)), key, NET_BLE, rssi=_num(si.rssi))
    return f"{len(scanners)} Scanner, {len(known)} bekannte + {len(unknown)} unbekannte Geräte"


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

        role, tcl = "client", None
        if net == "thread":
            tcl = node.get_cluster(0, Clusters.ThreadNetworkDiagnostics)
            rr = getattr(tcl, "routingRole", None) if tcl else None
            role = "thread_router" if rr in (role_enum.kLeader, role_enum.kRouter) else "thread_end"
            if tcl is not None and isinstance(getattr(tcl, "networkName", None), (str, bytes)):
                nm = tcl.networkName
                thread_name = nm.decode("utf-8", "replace") if isinstance(nm, bytes) else nm

        desc = idx.describe(dev.id)
        fields = dict(name=desc.get("ha_name") or node.name or key, ha_device_id=dev.id,
                      manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                      area=desc.get("area"), active=bool(node.available),
                      details={"matter_node_id": node.node_id, "matter_network": net,
                               "bridge": bool(node.is_bridge_device)})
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
        else:
            nets = [NET_THREAD, "matter"] if net == "thread" else ["matter"]
            graph.add(key, nets, role=role, mac=fmt_mac(hw), **fields)
            if hw:
                ext_to_key[hw] = key
            for nb in (getattr(tcl, "neighborTable", None) or []) if tcl else []:
                neighbors.append((key, nb))

    for key, nb in neighbors:
        ext = f"{int(getattr(nb, 'extAddress', 0) or 0):016x}"
        other = ext_to_key.get(ext)
        if not other:
            other = "th:" + ext
            graph.add(other, [NET_THREAD], name=f"Thread-Router …{ext[-4:].upper()}",
                      role="thread_br", mac=fmt_mac(ext),
                      details={"hint": "Nicht in Matter bekannt – vermutlich Border-Router"})
            ext_to_key[ext] = other
        graph.link(key, other, NET_THREAD, lqi=_num(getattr(nb, "lqi", None)),
                   rssi=_num(getattr(nb, "averageRssi", None)),
                   relationship="Child" if getattr(nb, "isChild", False) else "Neighbor")

    # Unbekannte Thread-Router sind meist Border-Router → Verbindung zu HA (angenommen)
    for ext, k in ext_to_key.items():
        if k.startswith("th:"):
            graph.link(ha_id, k, NET_HOST, desc="Border-Router (angenommen)", assumed=True)

    # Thread-Geräte ohne Nachbarinformationen an ein Sammel-Netz hängen
    orphans = [k for k in set(ext_to_key.values()) | {v for v in seen.values()}
               if (nid := graph.resolve(k)) and NET_THREAD in graph.nodes[nid]["networks"]
               and not graph.has_link(nid, NET_THREAD)]
    if orphans:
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


# ─────────────────────────────────────────────────────────────────────────────

async def build_graph(hass: HomeAssistant, fritz: dict | None, fritz_status: str) -> dict:
    graph = Graph()
    idx = HaIndex(hass)
    sources: dict[str, str] = {"fritz": fritz_status}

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

    for name, func in (("zha", add_zha), ("bluetooth", add_bluetooth), ("matter", add_matter)):
        try:
            sources[name] = func(hass, graph, idx, ha_id)
        except Exception as exc:  # noqa: BLE001
            _LOGGER.warning("Quelle %s konnte nicht gelesen werden: %s", name, exc, exc_info=True)
            sources[name] = f"Fehler: {exc}"

    result = graph.as_dict()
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
        dev = dev_reg.async_get(node["ha_device_id"]) if node.get("ha_device_id") else None
        area = areas.get(dev.area_id) if dev and dev.area_id else None
        node["area_id"] = area.id if area else ""
        node["floor_id"] = (area.floor_id or "") if area else ""
    floors = [
        {"id": f.floor_id, "name": f.name, "level": f.level if f.level is not None else 0}
        for f in floor_reg.async_list_floors()
    ]
    floors.sort(key=lambda f: (f["level"], f["name"]))
    return {
        "floors": floors,
        "areas": [{"id": a.id, "name": a.name, "floor_id": a.floor_id or ""} for a in areas.values()],
    }
