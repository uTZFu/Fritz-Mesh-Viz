"""Diagnose-Download: Struktur der Fritz!Box-Antwort und Quellenstatus – ohne Namen, IPs, MACs."""

from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import DOMAIN, VERSION
from .fritz_api import summarize
from .graph import build_graph


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: ConfigEntry) -> dict:
    coordinator = hass.data.get(DOMAIN, {}).get(entry.entry_id)
    client = getattr(coordinator, "client", None)
    status = "ok" if coordinator and coordinator.last_update_success else f"Fehler: {getattr(coordinator, 'last_exception', None)}"
    graph = await build_graph(hass, getattr(coordinator, "data", None), status)
    roles: dict[str, int] = {}
    for n in graph["nodes"]:
        roles[n["role"]] = roles.get(n["role"], 0) + 1
    return {
        "version": VERSION,
        "fritz_last_update_success": bool(coordinator and coordinator.last_update_success),
        "fritz_last_exception": str(getattr(coordinator, "last_exception", "") or ""),
        "fritz_homeNet_structure": summarize(getattr((client or object()), "last_home_net", None)),
        "fritz_tr064_error": getattr(client, "tr064_error", ""),
        "fritz_mesh_structure": summarize(getattr(client, "last_mesh", None)),
        "fritz_hostlist_structure": summarize(getattr((client or object()), "last_host_list", None)),
        "sources": graph["sources"],
        "nodes_by_role": roles,
        "links": len(graph["links"]),
        "merges": [{"reason": m["reason"], "from_source": m["drop_id"].split(":")[0],
                    "into_role": next((n["role"] for n in graph["nodes"] if n["id"] == m["keep_id"]), "")}
                   for m in graph.get("merges", [])],
        "components": {c: c in hass.config.components for c in ("zha", "bluetooth", "matter", "thread")},
    }
