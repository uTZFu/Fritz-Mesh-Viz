"""Update-Anzeige in Home Assistant (Einstellungen → System → Updates).

Prüft alle 30 Minuten das neueste GitHub-Release. Ist es neuer als die
installierte Version, erscheint ein Update samt Release-Notes; „Installieren“
lädt die Dateien und legt sie nach ``custom_components/fritz_mesh_viz``.
Danach wird der Integrationscode ohne Neustart neu geladen (hotreload.py);
schlägt das fehl, erscheint ein Hinweis zum Neustart.

Wird die Integration zusätzlich über HACS verwaltet, zeigt HACS ebenfalls ein
Update an – beide Wege liefern dieselben Dateien.
"""

from __future__ import annotations

import asyncio
import io
import logging
import shutil
import zipfile
from datetime import timedelta
from pathlib import Path

from awesomeversion import AwesomeVersion, AwesomeVersionException
from homeassistant.components.update import UpdateEntity, UpdateEntityFeature
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN, GITHUB_REPO, VERSION
from .hotreload import async_hot_reload

_LOGGER = logging.getLogger(__name__)

SCAN_INTERVAL = timedelta(minutes=30)
API_LATEST = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
RAW_MANIFEST = f"https://raw.githubusercontent.com/{GITHUB_REPO}/main/custom_components/{DOMAIN}/manifest.json"
MAIN_ZIP = f"https://github.com/{GITHUB_REPO}/archive/refs/heads/main.zip"
MAX_ZIP_BYTES = 20 * 1024 * 1024


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry,
                            async_add_entities: AddEntitiesCallback) -> None:
    async_add_entities([HomeMeshUpdate(entry)], True)


def _newer(latest: str, installed: str) -> bool:
    try:
        return AwesomeVersion(latest) > AwesomeVersion(installed)
    except AwesomeVersionException:
        return latest != installed


def _install_zip(data: bytes, target: Path, expect_version: str) -> None:
    """Zip entpacken (blockierend → im Executor). Wirft bei Problemen, ohne das Original anzufassen."""
    prefix_re = f"custom_components/{DOMAIN}/"
    staging = target.with_name(target.name + ".new")
    backup = target.with_name(target.name + ".old")
    for p in (staging, backup):
        shutil.rmtree(p, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            count = 0
            for info in zf.infolist():
                if info.is_dir() or prefix_re not in info.filename:
                    continue
                rel = info.filename.split(prefix_re, 1)[1]
                dest = (staging / rel).resolve()
                if not rel or not str(dest).startswith(str(staging.resolve()) + "/"):
                    raise ValueError(f"Unsicherer Pfad im Archiv: {info.filename}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(zf.read(info))
                count += 1
        manifest = staging / "manifest.json"
        if not count or not manifest.exists():
            raise ValueError("Archiv enthält keine Integration")
        if expect_version and f'"{expect_version}"' not in manifest.read_text():
            raise ValueError(f"Archiv enthält nicht die erwartete Version {expect_version}")
        if target.exists():
            target.rename(backup)
        staging.rename(target)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        if not target.exists() and backup.exists():
            backup.rename(target)
        raise
    shutil.rmtree(backup, ignore_errors=True)


class HomeMeshUpdate(UpdateEntity):
    _attr_has_entity_name = True
    _attr_name = "Update"
    _attr_title = "Home Mesh"
    _attr_supported_features = UpdateEntityFeature.INSTALL | UpdateEntityFeature.RELEASE_NOTES
    _attr_should_poll = True

    def __init__(self, entry: ConfigEntry) -> None:
        self._attr_unique_id = f"{entry.entry_id}_update"
        self._attr_installed_version = VERSION
        self._attr_latest_version = VERSION
        self._attr_release_url = f"https://github.com/{GITHUB_REPO}/releases"
        self._zip_url = ""
        self._notes = ""
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)}, name="Home Mesh",
            manufacturer="uTZFu", entry_type=None)

    async def async_update(self) -> None:
        session = async_get_clientsession(self.hass)
        try:
            async with session.get(API_LATEST, headers={"Accept": "application/vnd.github+json"}) as r:
                if r.status == 200:
                    rel = await r.json()
                    self._attr_latest_version = str(rel.get("tag_name", "")).lstrip("vV") or VERSION
                    self._attr_release_url = rel.get("html_url") or self._attr_release_url
                    self._zip_url = rel.get("zipball_url") or ""
                    self._notes = rel.get("body") or ""
                    return
                if r.status != 404:
                    _LOGGER.debug("GitHub Releases: HTTP %s", r.status)
                    return
            # Noch kein Release → Version aus dem main-Zweig lesen
            async with session.get(RAW_MANIFEST) as r:
                if r.status == 200:
                    manifest = await r.json(content_type=None)
                    self._attr_latest_version = str(manifest.get("version") or VERSION)
                    self._zip_url, self._notes = MAIN_ZIP, ""
        except Exception as exc:  # noqa: BLE001 – offline o.ä. ist kein Fehler der Integration
            _LOGGER.debug("Update-Prüfung fehlgeschlagen: %s", exc)

    async def async_release_notes(self) -> str | None:
        return self._notes or None

    async def async_install(self, version: str | None, backup: bool, **kwargs) -> None:
        if not self._zip_url:
            raise RuntimeError("Keine Download-Adresse bekannt – bitte später erneut versuchen")
        session = async_get_clientsession(self.hass)
        async with session.get(self._zip_url) as r:
            r.raise_for_status()
            data = await r.content.read(MAX_ZIP_BYTES + 1)
        if len(data) > MAX_ZIP_BYTES:
            raise RuntimeError("Update-Archiv ist ungewöhnlich groß – abgebrochen")
        target = Path(self.hass.config.path("custom_components", DOMAIN))
        expect = self._attr_latest_version if self._zip_url != MAIN_ZIP else ""
        await self.hass.async_add_executor_job(_install_zip, data, target, expect)
        # Code im laufenden Betrieb neu laden (Entität wird dabei ersetzt → in eigener Aufgabe, nach Rückkehr)
        async def _reload() -> None:
            await asyncio.sleep(1)
            await async_hot_reload(hass)

        hass = self.hass
        hass.async_create_background_task(_reload(), f"{DOMAIN}_hot_reload")
