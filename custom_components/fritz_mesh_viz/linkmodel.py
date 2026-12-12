"""Signal → geschätzte Entfernung.

Grundlage ist die Reichweitentabelle (realistische Reichweite in Gebäuden mit 1–2 Wänden und
nutzbarer RSSI-Schwelle je Funktechnik/Rolle). Aus der Tabelle wird je Profil ein Referenzpunkt
(Schwelle, mittlere Reichweite) abgeleitet und mit dem Log-Distanz-Pfadverlustmodell
(Exponent n = 3 für Innenräume mit Wänden) auf andere Signalstärken umgerechnet:

    d = R_mitte * 10 ** ((RSSI_schwelle - RSSI) / (10 * n))

Bei genau der Schwellen-RSSI liegt der Sender also in der mittleren Reichweite der Tabelle,
20 dB mehr Signal bedeutet etwa ein Viertel der Entfernung.

Das ist eine Schätzung (Wände, Antennen, Störungen, Sendeleistung bleiben unbekannt) und dient
nur der relativen Anordnung im Netzplan.
"""
from __future__ import annotations

import math
from typing import Any

PATHLOSS_N = 3.0

# Profil: (RSSI-Schwelle dBm, Reichweite min m, Reichweite max m, Anzeigename)
PROFILES: dict[str, tuple[float, float, float, str]] = {
    "ble_end":     (-80.0, 5.0, 12.0, "Bluetooth (Batteriegerät)"),
    "ble_proxy":   (-80.0, 10.0, 18.0, "Bluetooth (Netzgerät/Proxy)"),
    "zb_end":      (-75.0, 7.0, 12.0, "Zigbee (Endgerät)"),
    "zb_router":   (-75.0, 12.0, 20.0, "Zigbee (Router)"),
    "th_end":      (-78.0, 7.0, 12.0, "Thread (Endgerät)"),
    "th_router":   (-78.0, 12.0, 20.0, "Thread (Router/Border-Router)"),
    "wifi24":      (-72.0, 20.0, 35.0, "WLAN 2,4 GHz"),
    "wifi5":       (-70.0, 10.0, 20.0, "WLAN 5 GHz"),
    "wifi6":       (-67.0, 5.0, 12.0, "WLAN 6 GHz"),
}
WIFI_PROFILE = {"2.4": "wifi24", "5": "wifi5", "6": "wifi6"}
# Typische maximale Verbindungsrate je Band (zur groben RSSI-Schätzung, wenn nur die Rate bekannt ist)
WIFI_MAX_RATE = {"2.4": 300.0, "5": 1200.0, "6": 2400.0}

MIN_DIST = 0.8          # m
CAP_FACTOR = 2.2        # Obergrenze = 2,2 × Tabellen-Maximum
PLAUSIBLE_FACTOR = 1.6  # darüber: Signal/Entfernung unplausibel


def lqi_to_rssi(lqi: float) -> float:
    """Zigbee/Thread-LQI (0..255) → grobe RSSI. Tabelle: LQI 100 ≈ −75 dBm."""
    return -100.0 + max(0.0, min(255.0, lqi)) / 4.0


def rate_to_rssi(rate: float, band: str) -> float:
    """WLAN-Verbindungsrate → grobe RSSI (nur Notbehelf, wenn keine Feldstärke vorliegt)."""
    r = max(0.0, min(1.0, rate / WIFI_MAX_RATE.get(band, 600.0)))
    return -88.0 + 40.0 * math.sqrt(r)


def valid_dbm(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if -110.0 <= f <= -10.0 else None


def profile_for(link: dict, a: dict | None, b: dict | None) -> str | None:
    net = link.get("net")
    roles = {(a or {}).get("role"), (b or {}).get("role")}
    if net == "wifi":
        return WIFI_PROFILE.get(str(link.get("band")), "wifi5")
    if net == "zigbee":
        return "zb_end" if "zb_end" in roles else "zb_router"
    if net == "thread":
        return "th_end" if "thread_end" in roles else "th_router"
    if net == "ble":
        return "ble_proxy" if (a or {}).get("role") in ("ble_proxy",) and (b or {}).get("role") == "ble_proxy" else "ble_end"
    return None


def estimate(link: dict, a: dict | None, b: dict | None) -> dict | None:
    """Entfernungsschätzung für eine Verbindung oder None (Kabel, intern, Mobilfunk)."""
    prof = profile_for(link, a, b)
    if prof is None:
        return None
    thr, rmin, rmax, label = PROFILES[prof]
    rmid = (rmin + rmax) / 2
    rssi = valid_dbm(link.get("rssi"))
    basis = "gemessene Feldstärke"
    if rssi is None and link.get("lqi") is not None and link.get("net") in ("zigbee", "thread"):
        rssi, basis = lqi_to_rssi(float(link["lqi"])), "aus LQI geschätzt"
    if rssi is None and link.get("net") == "wifi":
        rate = max(link.get("speed_rx") or 0, link.get("speed_tx") or 0)
        if rate:
            rssi, basis = rate_to_rssi(float(rate), str(link.get("band"))), "aus Verbindungsrate geschätzt"
    if rssi is None:
        # keine Messung: mittlere Reichweite, etwas darunter, damit unbekannte nicht am weitesten außen liegen
        return {"dist_m": round(rmid * 0.7, 1), "profile": prof, "basis": "keine Messung (Annahme)",
                "rssi_used": None, "margin": None, "plausible": True, "label": label}
    raw = rmid * 10 ** ((thr - rssi) / (10 * PATHLOSS_N))
    dist = max(MIN_DIST, min(raw, rmax * CAP_FACTOR))
    return {"dist_m": round(dist, 1), "profile": prof, "basis": basis, "rssi_used": round(rssi, 1),
            "margin": round(rssi - thr, 1), "plausible": raw <= rmax * PLAUSIBLE_FACTOR, "label": label}


def annotate(graph: Any) -> int:
    """Schreibt dist_m/dist_basis/margin/plausible an jede Funkverbindung."""
    n = 0
    for l in graph.links:
        est = estimate(l, graph.nodes.get(l["source"]), graph.nodes.get(l["target"]))
        if not est:
            continue
        l["dist_m"] = est["dist_m"]
        l["dist_basis"] = est["basis"]
        l["dist_profile"] = est["label"]
        l["margin"] = est["margin"]
        l["rssi_used"] = est["rssi_used"]
        l["plausible"] = est["plausible"]
        n += 1
    return n
