"""Konstanten für Home Mesh."""

DOMAIN = "fritz_mesh_viz"
VERSION = "1.10.0"

CONF_FRITZ_HOST     = "fritz_host"
CONF_FRITZ_USER     = "fritz_user"
CONF_FRITZ_PASSWORD = "fritz_password"
CONF_UPDATE_INTERVAL = "update_interval"

DEFAULT_HOST            = "192.168.178.1"
DEFAULT_UPDATE_INTERVAL = 60  # Sekunden

PANEL_URL    = "home-mesh"
OLD_PANEL_URL = "fritz-mesh"   # bis v1.2 – wird beim Start entfernt
PANEL_TITLE  = "Home Mesh"
PANEL_ICON   = "mdi:lan"

# Die JS-Datei wird direkt aus dem Integrationsordner ausgeliefert –
# ein manuelles Kopieren nach /config/www ist nicht mehr nötig.
FRONTEND_DIR = "frontend"
PANEL_JS_FILE = "home-mesh-panel.js"
PANEL_STATIC_URL = "/home_mesh_static"
PANEL_JS_URL = f"{PANEL_STATIC_URL}/{PANEL_JS_FILE}?v={VERSION}"

# Update-Prüfung gegen GitHub (Releases werden bei jedem Merge automatisch erzeugt)
GITHUB_REPO = "uTZFu/Fritz-Mesh-Viz"
