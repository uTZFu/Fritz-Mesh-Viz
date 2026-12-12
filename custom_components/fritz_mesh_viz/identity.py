"""Identitätsauflösung: ein physisches Gerät = ein Knoten.

Jede Quelle (Fritz!Box, ZHA, Bluetooth, Matter/Thread, HA-Geräteliste) kennt dasselbe
Gerät unter anderem Namen und mit anderer Adresse. Statt Knoten schon beim Anlegen
zu verschmelzen (reihenfolgeabhängig, anfällig), sammelt dieses Modul zu **jedem**
Knoten alle Merkmale und gruppiert danach:

  Merkmale   dev   HA-Geräte-ID (inkl. aller Geräte, die schon zusammengelegt wurden)
             mac   MAC / Bluetooth-Adresse (Knoten, HA-Verbindungen, MAC-förmige Identifier)
             ip    IPv4 (Fritz!Box, mDNS, Config-Eintrag-Host, Konfigurations-URL, HomeKit-IP)
             host  Hostname (mDNS, Config-Eintrag, DHCP-Name der Fritz!Box)
             name  Anzeigename (schwach: nur wenn genau zwei Knoten ihn teilen)

  Regeln     • starke Merkmale (dev, mac, ip, host) vereinen, sofern sie nicht von
               mehr als einer Handvoll Knoten geteilt werden (Hub/Bridge-Schutz)
             • Bluetooth-Adresse direkt neben der WLAN-MAC (ESP32: BT = WLAN + 2)
             • Namen nur eindeutig und ohne Herstellerkonflikt
             • Ein Gerät hat höchstens EINEN Knoten je Quelle (Fritz!Box, BLE, Zigbee,
               Matter, Thread) – das verhindert, dass zwei echte Geräte zusammenfallen
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Any

from .graph import (
    NET_BLE, NET_HOST, NET_LAN, NET_THREAD, NET_WIFI, NET_ZIGBEE,
    Graph, HaIndex, _add_host, is_ipv4, norm_mac, norm_name,
)

_LOGGER = logging.getLogger(__name__)

FAMILY = {"ble": "ble", "bt": "ble", "zb": "zb", "mt": "mt", "th": "th", "ha": "reg"}
SINGLE = ("ip", "ble", "zb", "mt", "th", "reg")      # je Familie höchstens ein Knoten pro Gerät
MAX_SHARE = {"dev": 6, "mac": 4, "ip": 3, "host": 3, "serial": 2}
MAX_REGISTRY_NODES = 200


def family(node: dict) -> str:
    nid = node["id"]
    return FAMILY.get(nid.split(":")[0], "ip") if ":" in nid else "ip"


def keep_score(node: dict) -> int:
    nets = set(node["networks"])
    score = 4 * bool(nets & {NET_WIFI, NET_LAN}) + 2 * (node["role"] in ("master", "repeater", "ha", "client"))
    return score + (family(node) == "ip")


def _mfr_ok(a: dict, b: dict) -> bool:
    x, y = norm_name(a.get("manufacturer")), norm_name(b.get("manufacturer"))
    return not x or not y or x in y or y in x


def _mac12(value: Any) -> str:
    m = norm_mac(value)
    return m if len(m) == 12 else ""


def _hex_id(value: Any) -> str:
    """MAC (12 Hex) oder EUI-64 (16 Hex: Zigbee-IEEE, Thread-Extended-Address)."""
    m = norm_mac(value)
    return m if len(m) in (12, 16) else ""


def node_tokens(graph: Graph, idx: HaIndex, node: dict, aliases: list[str]) -> dict[str, set]:
    t: dict[str, set] = {"dev": set(), "mac": set(), "ip": set(), "host": set(), "name": set(), "serial": set()}
    det = node["details"]
    for m in (node.get("mac"), det.get("bt_source"), det.get("thread_ext")):
        if _hex_id(m):
            t["mac"].add(_hex_id(m))
    for key in aliases:
        kind, _, val = key.partition(":")
        if kind in ("mac", "ble", "bt", "th", "zb") and _hex_id(val):
            t["mac"].add(_hex_id(val))
        elif kind == "ip" and is_ipv4(val):
            t["ip"].add(val)
    for ip in [node.get("ip"), *str(det.get("thread_addresses") or "").split(",")]:
        if ip and is_ipv4(str(ip)):
            t["ip"].add(str(ip).strip())
    mdns = det.get("mdns_host")
    if mdns:
        _add_host(t, mdns)
    if family(node) == "ip" and node["role"] in ("client", "repeater") and node.get("name"):
        _add_host(t, node["name"])           # DHCP-Name der Fritz!Box = Hostname des Geräts
    for dev in node.get("ha_device_ids") or ([node["ha_device_id"]] if node.get("ha_device_id") else []):
        t["dev"].add(dev)
        reg = idx.tokens_for_device(dev)
        t["mac"] |= reg["mac"]
        t["ip"] |= reg["ip"]
        t["host"] |= reg["host"]
        t["serial"] |= reg.get("serial", set())
    for nm in (node.get("name"), det.get("ha_name"), det.get("ble_name")):
        k = norm_name(nm)
        if len(k) >= 5 and k != norm_name(node.get("mac")):
            t["name"].add(k)
    return t


class _Clusters:
    def __init__(self, graph: Graph) -> None:
        self.parent = {n: n for n in graph.nodes}
        self.fams = {n: Counter([family(node)]) for n, node in graph.nodes.items()}
        self.router = {n: node["role"] in ("master", "repeater") for n, node in graph.nodes.items()}
        self.why: dict[str, str] = {}
        self.blocked = 0

    def find(self, a: str) -> str:
        while self.parent[a] != a:
            self.parent[a] = self.parent[self.parent[a]]
            a = self.parent[a]
        return a

    def union(self, a: str, b: str, reason: str) -> bool:
        ra, rb = self.find(a), self.find(b)
        if ra == rb:
            return True
        if any(self.fams[ra][f] and self.fams[rb][f] for f in SINGLE) or (self.router[ra] and self.router[rb]):
            self.blocked += 1
            return False
        self.parent[rb] = ra
        self.fams[ra].update(self.fams[rb])
        self.router[ra] = self.router[ra] or self.router[rb]
        self.why.setdefault(b, reason)
        self.why.setdefault(a, reason)
        return True


def resolve_identities(graph: Graph, idx: HaIndex) -> dict:
    """Knoten, die dasselbe physische Gerät sind, vereinen. Gibt Statistik zurück."""
    alias_by_node: dict[str, list[str]] = {}
    for key, tgt in graph._alias.items():
        r = graph.resolve(tgt)
        if r:
            alias_by_node.setdefault(r, []).append(key)
    tokens = {nid: node_tokens(graph, idx, n, alias_by_node.get(nid, [])) for nid, n in graph.nodes.items()}
    cl = _Clusters(graph)
    passes: Counter = Counter()

    def bucket(kind: str) -> dict[str, list[str]]:
        out: dict[str, list[str]] = {}
        for nid, t in tokens.items():
            for v in t[kind]:
                out.setdefault(v, []).append(nid)
        return out

    labels = {"serial": "gleiche Seriennummer", "dev": "gleiches Gerät in Home Assistant", "mac": "gleiche MAC-/Bluetooth-Adresse",
              "ip": "gleiche IP-Adresse", "host": "gleicher Hostname"}
    for kind in ("dev", "mac", "ip", "host", "serial"):
        for _val, ids in bucket(kind).items():
            if not 2 <= len(ids) <= MAX_SHARE[kind]:
                continue
            ids.sort(key=lambda i: -keep_score(graph.nodes[i]))
            for i, a in enumerate(ids):
                for b in ids[i + 1:]:
                    if cl.find(a) != cl.find(b) and cl.union(a, b, labels[kind]):
                        passes[kind] += 1

    # Bluetooth-Adresse neben der WLAN-MAC (ESP32/Shelly: BT = WLAN + 2). Es zählen ALLE bekannten
    # Adressen eines Knotens (auch BLE-Proxys ohne eigenes mac-Feld und Adressen aus der HA-Registry).
    # Ist das BLE-Gerät in HA über das WLAN-Gerät angebunden (via_device), reicht derselbe Hersteller-Präfix.
    def macs(nid: str) -> set[int]:
        return {int(m, 16) for m in tokens[nid]["mac"] if len(m) == 12}

    ble_ids = [n["id"] for n in graph.nodes.values() if family(n) == "ble"]
    ip_ids = [n["id"] for n in graph.nodes.values() if family(n) == "ip" and n["role"] != "ha"]
    via_of = getattr(idx, "via_device", lambda _d: None)
    cand: dict[str, list[tuple[str, str]]] = {}
    for bid in ble_ids:
        bm = macs(bid)
        parents = {via_of(d) for d in graph.nodes[bid].get("ha_device_ids", [])} - {None}
        for wid in ip_ids:
            wm = macs(wid)
            near = any(x >> 24 == y >> 24 and 0 < abs(x - y) <= 4 for x in bm for y in wm)
            same_oui = any(x >> 24 == y >> 24 for x in bm for y in wm)
            via = bool(parents & set(graph.nodes[wid].get("ha_device_ids", [])))
            if near:
                cand.setdefault(bid, []).append((wid, "Bluetooth-Adresse direkt neben der WLAN-MAC"))
            elif via and same_oui:
                cand.setdefault(bid, []).append((wid, "Bluetooth-Gerät hängt in Home Assistant am WLAN-Gerät (via)"))
    taken = Counter(w for cs in cand.values() for w, _ in cs)
    for bid, cs in cand.items():
        if len(cs) == 1 and taken[cs[0][0]] == 1 and cl.find(bid) != cl.find(cs[0][0]):
            if cl.union(cs[0][0], bid, cs[0][1]):
                passes["mac_nachbar"] += 1

    # Namen (schwach): genau zwei Knoten teilen den Namen, verschiedene Quellen, Hersteller passen
    for val, ids in bucket("name").items():
        if len(ids) == 2 and cl.find(ids[0]) != cl.find(ids[1]):
            a, b = graph.nodes[ids[0]], graph.nodes[ids[1]]
            if family(a) != family(b) and _mfr_ok(a, b):
                if cl.union(ids[0], ids[1], "gleicher Gerätename"):
                    passes["name"] += 1

    clusters: dict[str, list[str]] = {}
    for nid in graph.nodes:
        clusters.setdefault(cl.find(nid), []).append(nid)
    merged = 0
    for members in clusters.values():
        if len(members) < 2:
            continue
        members.sort(key=lambda i: -keep_score(graph.nodes[i]))
        keep = members[0]
        for drop in members[1:]:
            if graph.merge_nodes(keep, drop, cl.why.get(drop) or cl.why.get(keep) or ""):
                merged += 1
    return {"merged": merged, "blocked": cl.blocked, "passes": dict(passes)}


APPLE_DOMAINS = {"apple_tv", "airplay"}
# Modelle, die (bei aktivem Thread) als Border-Router auftreten können – nur als Hinweis, Verbindungen kommen aus echten Daten
APPLE_BR_MODELS = ("homepod", "apple tv")


def is_apple_device(dev: Any) -> bool:
    """HomePod/Apple TV/… : Hersteller Apple oder Apple-TV-/AirPlay-Integration."""
    if "apple" in str(dev.manufacturer or "").lower():
        return True
    return any(i[0] in APPLE_DOMAINS for i in dev.identifiers)


def is_homekit_device(dev: Any) -> bool:
    return any(str(i[0]).startswith("homekit_controller") for i in dev.identifiers)


def homekit_connection(idx: Any, dev: Any) -> str:
    """Wie ein HomeKit-Gerät angebunden ist (aus dem Pairing-Eintrag): 'BLE', 'CoAP' (= Thread) oder 'IP'."""
    hass = getattr(idx, "hass", None)
    if hass is None:
        return ""
    for eid in dev.config_entries:
        entry = hass.config_entries.async_get_entry(eid)
        if entry is not None and entry.domain == "homekit_controller":
            return str((entry.data or {}).get("Connection") or "")
    return ""


_HANDLED_DOMAINS = {"zha", "bluetooth", "matter", "thread", "mobile_app", "homeassistant", "hassio",
                    "otbr", "esphome_bluetooth_proxy", "sun", "backup", "cloud"}


def link_border_routers(graph: Graph) -> int:
    """Border-Router desselben Thread-Netzes bilden zusammen das Netz (HomePods, Apple TV, Nest Hub …):
    gestrichelte Thread-Linien zwischen ihnen. Echte Nachbardaten bleiben unberührt."""
    groups: dict[str, list[str]] = {}
    for n in graph.nodes.values():
        if NET_THREAD in n["networks"] and (n["role"] == "thread_br" or "thread_br" in n["sub_roles"]) and n["id"] != "thread_net":
            groups.setdefault(str(n["details"].get("thread_network") or ""), []).append(n["id"])
    added = 0
    for ids in groups.values():
        ids = sorted(ids, key=lambda i: graph.nodes[i]["name"])[:8]
        if len(ids) < 2:
            continue
        pairs = [(a, b) for i, a in enumerate(ids) for b in ids[i + 1:]] if len(ids) <= 5 else [(ids[0], b) for b in ids[1:]]
        for a, b in pairs:
            graph.link(a, b, NET_THREAD, assumed=True, desc="Border-Router im selben Thread-Netz (angenommen)")
            added += 1
    return added


def add_registry_devices(graph: Graph, idx: HaIndex, master_id: str | None, ha_id: str) -> dict:
    """HA-Geräte mit Netzwerkbezug (MAC/IP) einordnen.

    • passt ein Gerät (MAC/IP) zu genau einem vorhandenen Knoten → es wird diesem Knoten *zugeordnet*
      (z. B. das HomeKit-Gerät und das Matter-Gerät derselben Lampe; Bereich/Namen fließen ein)
    • sonst → eigener Knoten, damit nichts fehlt (verbunden wird später in connect_orphans)
    """
    by_tok: dict[str, set[str]] = {}
    known_dev: set[str] = set()
    for n in graph.nodes.values():
        known_dev.update(n.get("ha_device_ids") or [])
        if _mac12(n.get("mac")):
            by_tok.setdefault("mac:" + _mac12(n["mac"]), set()).add(n["id"])
        if n.get("ip"):
            by_tok.setdefault("ip:" + n["ip"], set()).add(n["id"])
    for key, tgt in graph._alias.items():
        r = graph.resolve(tgt)
        if r:
            by_tok.setdefault(key, set()).add(r)
    added = attached = 0
    skipped: list[dict] = []
    hass = getattr(idx, "hass", None)

    def skip(dev: Any, reason: str) -> None:
        if len(skipped) >= 150 or not (dev.manufacturer or dev.model):
            return
        doms = {i[0] for i in dev.identifiers}
        if doms and doms <= _HANDLED_DOMAINS:
            return
        skipped.append({"name": dev.name_by_user or dev.name or dev.id,
                        "integration": ", ".join(sorted(str(d).split(":")[0] for d in doms)),
                        "manufacturer": dev.manufacturer or "", "model": dev.model or "", "reason": reason})

    for dev in idx.dev_reg.devices.values():
        if dev.id in known_dev:
            continue
        if dev.disabled_by:
            skip(dev, "Gerät in HA deaktiviert")
            continue
        if str(dev.entry_type or "") == "service":
            continue
        apple = is_apple_device(dev)
        hk = is_homekit_device(dev)
        if dev.via_device_id and not (apple or hk):
            skip(dev, "hängt an einem anderen Gerät (via) und liefert keine eigenen Netzwerkangaben")
            continue
        t = idx.tokens_for_device(dev.id)
        if not (t["net_mac"] or t["ip"]) and not (apple or hk):
            skip(dev, "keine MAC/IP bekannt – Verbindungsart nicht ableitbar")
            continue
        hits: set[str] = set()
        for m in t["mac"]:
            for pre in ("mac:", "ble:", "bt:"):
                hits |= by_tok.get(pre + m, set())
        for ip in t["ip"]:
            hits |= by_tok.get("ip:" + ip, set())
        hits = {graph.resolve(h) for h in hits} - {None}
        if len(hits) == 1:
            node = graph.nodes[next(iter(hits))]
            if dev.id not in node["ha_device_ids"]:
                node["ha_device_ids"].append(dev.id)
                graph._by_ha.setdefault(dev.id, node["id"])
                attached += 1
            continue
        if len(hits) > 1:
            skip(dev, "passt zu mehreren Netzwerkgeräten (mehrdeutig)")
            continue
        if added >= MAX_REGISTRY_NODES:
            skip(dev, "Anzeigelimit erreicht")
            continue
        desc = idx.describe(dev.id)
        conn = homekit_connection(idx, dev) if hk else ""
        ip = sorted(t["ip"])[0] if t["ip"] else ""
        mac = sorted(t["net_mac"])[0] if t["net_mac"] else ""
        nid = "ha:" + dev.id
        hint = ("Apple-Gerät aus der HA-Geräteliste (HomeKit/AirPlay) – WLAN/LAN angenommen, genaues Band unbekannt"
                if apple else "Aus der HA-Geräteliste – in der Fritz!Box nicht gefunden (Verbindungsart unbekannt)")
        nets, role = [NET_WIFI], "client"
        if conn == "BLE":
            nets, role = [NET_BLE], "ble"
            hint = "HomeKit-Gerät per Bluetooth (Pairing-Eintrag: Connection=BLE)"
        elif conn == "CoAP":
            nets, role = [NET_THREAD], "thread_end"
            hint = ("HomeKit-Gerät per Thread (Pairing-Eintrag: Connection=CoAP) – läuft über einen Border-Router "
                    "(HomePod, Apple TV …); welcher, ist von HA aus nicht erkennbar")
        graph.add(nid, nets, name=desc.get("ha_name") or dev.id, role=role, ip=ip,
                  mac=":".join(mac[i:i + 2] for i in range(0, 12, 2)).upper() if mac else "",
                  band="unknown" if NET_WIFI in nets else "", manufacturer=desc.get("manufacturer"), model=desc.get("model"),
                  area=desc.get("area"), ha_device_id=dev.id,
                  details={"ha_name": desc.get("ha_name"), "hint": hint, "homekit_connection": conn or None})
        parent = graph.node_for_ha(dev.via_device_id) if dev.via_device_id else None
        if parent:
            graph.link(parent, nid, NET_HOST, assumed=True, desc="über Bridge/Hub (via_device)")
        elif NET_WIFI in nets:
            graph.link(master_id or ha_id, nid, NET_WIFI, band="unknown", assumed=True,
                       desc="Netzwerkanbindung unbekannt (angenommen)")
        added += 1
    return {"added": added, "attached": attached, "skipped": skipped}


def connect_orphans(graph: Graph, ha_id: str, master_id: str | None) -> int:
    """Jedes Gerät braucht eine Linie. Fehlt die echte Verbindung, wird eine angenommene gezeichnet
    (gestrichelt/blass): Bluetooth → lokaler Adapter, Zigbee → Koordinator, sonst Router bzw. HA."""
    def first(pred) -> str | None:
        return next((n["id"] for n in graph.nodes.values() if pred(n)), None)

    ble_hub = first(lambda n: "ble_master" in (n["role"], *n["sub_roles"])) or ha_id
    zb_hub = first(lambda n: n["role"] == "zb_coordinator" or "zb_coordinator" in n["sub_roles"]) or ha_id
    is_br = lambda n: n["role"] == "thread_br" or "thread_br" in n["sub_roles"]  # noqa: E731
    br_hub = (first(lambda n: is_br(n) and "apple" in str(n.get("manufacturer") or "").lower()
                    or is_br(n) and any(w in str(n.get("model") or "").lower() for w in ("homepod", "apple tv")))
              or first(is_br))
    linked: dict[str, set] = {}
    for l in graph.links:
        for end in (l["source"], l["target"]):
            linked.setdefault(end, set()).add(l["net"])
    added = 0
    for n in list(graph.nodes.values()):
        nid, nets, have = n["id"], set(n["networks"]), linked.get(n["id"], set())
        if nid in (ha_id, master_id) or n["role"] in ("master", "ha"):
            continue
        todo: list[tuple[str, str, str]] = []
        if NET_BLE in nets and NET_BLE not in have and "ble_proxy" not in n["sub_roles"] and n["role"] != "ble_proxy":
            todo.append((ble_hub, NET_BLE, "Bluetooth – Scanner unbekannt (angenommen)"))
        if NET_ZIGBEE in nets and NET_ZIGBEE not in have and n["role"] != "zb_coordinator":
            todo.append((zb_hub, NET_ZIGBEE, "Zigbee – Nachbar unbekannt (angenommen)"))
        if not have and not todo:
            if NET_THREAD in nets and br_hub and br_hub != nid:
                todo.append((br_hub, NET_THREAD, "Thread – Border-Router (angenommen)"))
            elif nets & {NET_WIFI, NET_LAN}:
                todo.append((master_id or ha_id, NET_WIFI if NET_WIFI in nets else NET_LAN, "Router (angenommen)"))
            else:
                todo.append((ha_id, NET_HOST, "Verbindung unbekannt (angenommen)"))
        for src, net, desc in todo:
            extra = {"band": "unknown"} if net in (NET_WIFI, NET_LAN) else {}
            graph.link(src, nid, net, assumed=True, desc=desc, **extra)
            added += 1
    return added
