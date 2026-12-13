<p align="center"><img src="assets/logo.png" width="128" alt="Home Mesh Logo"></p>

# Home Mesh for Home Assistant

> Früher „Fritz Mesh Viz". Der Name wurde geändert, weil das Projekt längst mehr zeigt als die Fritz!Box: WLAN/LAN-Mesh, Zigbee (ZHA), Bluetooth und Matter/Thread in **einer** Ansicht. Der interne Domain-Name `fritz_mesh_viz` bleibt unverändert, damit bestehende Installationen (Einrichtung, gespeicherter Grundriss) weiterlaufen.

[![HACS Custom Repository](https://img.shields.io/badge/HACS-Custom-orange.svg)](https://github.com/hacs/integration)
[![Home Assistant](https://img.shields.io/badge/Home%20Assistant-2024.11%2B-blue.svg)](https://www.home-assistant.io/)
[![FRITZ!OS](https://img.shields.io/badge/FRITZ!OS-8.x-red.svg)](https://avm.de)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A custom Home Assistant integration that visualizes your **AVM Fritz!Box mesh network** as an interactive force-directed graph — similar to the built-in Bluetooth and ZHA Zigbee visualizations. This is my first ever Home Assistant Custom Component and also my first ever contribution using Github. Also, I am no developer, so a lot of "vibe coding" was used to get there. Since I thought it might be helpfull for some of you, please dont be to harsh on me, if things do not work out as you expected.  

Access it directly at:
```
http://<your-ha>:8123/fritz-mesh
```
![Screenshot](screenshot.png)
---

## Features

**One view for all your networks (v2.0):**
- **Fritz!Box mesh** — Fritz!Box, repeaters and clients, color-coded by band (2.4 / 5 / 6 GHz / LAN), MLO multi-band links, TX/RX speeds, inactive devices
- **Zigbee (ZHA)** — coordinator, routers, end devices, neighbor links with LQI
- **Bluetooth** — local adapters and ESPHome Bluetooth proxies as scanners, known BLE devices linked to the scanner that sees them (unknown BLE devices optional)
- **Matter / Thread** — Matter nodes over Wi-Fi/Ethernet/Thread, Thread routers and neighbor links
- **Devices in several networks are merged into one node** (e.g. an ESPHome Bluetooth proxy on Wi-Fi) and shown with a multi-color ring
- Filter chips per network, "active only", search, filters are remembered
- Hover tooltip with area, manufacturer, model, IP/MAC/IEEE, LQI/RSSI; click opens the device in Home Assistant
- Each source is optional: if one fails, the others are still shown (status in the footer)
- D3.js is bundled — works without internet; dark/light theme and mobile layout

---

## Requirements

| Requirement | Details |
|---|---|
| Home Assistant | ≥ 2024.11 |
| FRITZ!OS | 7.x or 8.x (tested on 8.24 Beta) |
| Fritz!Box model | Any mesh-capable model (tested on Fritz!Box 5690 Pro) |
| Network | Home Assistant must be able to reach `http://192.168.178.1` |

---

## Installation

### HACS (Custom Repository) — recommended

1. Open HACS → ⋮ → **Custom repositories**
2. Add `https://github.com/uTZFu/Fritz-Mesh-Viz` (Type: **Integration**)
3. Install **Home Mesh**
4. Restart Home Assistant
5. Go to **Settings → Devices & Services → Add Integration** → search for **Home Mesh**

### Manual

1. Download the repository (or the latest release ZIP)
2. Copy the folder `custom_components/fritz_mesh_viz/` into your HA config folder:
   ```
   config/
   └── custom_components/
       └── fritz_mesh_viz/
           ├── __init__.py
           ├── config_flow.py
           ├── const.py
           ├── fritz_api.py
           ├── graph.py
           ├── frontend/
           ├── manifest.json
           ├── strings.json
           └── translations/
   ```
3. Restart Home Assistant
4. Go to **Settings → Devices & Services → Add Integration** → search for **Home Mesh**

> **Upgrading from 1.0.x:** the panel JavaScript is now served directly from the integration folder.
> Copying `fritz-mesh-panel.js` to `config/www/` is no longer needed — you can delete the old `config/www/fritz-mesh-panel.js`.

---

## Configuration

| Field | Description | Default |
|---|---|---|
| IP Address | Fritz!Box IP address | `192.168.178.1` |
| Username | Fritz!Box user (leave empty if none configured) | _(empty)_ |
| Password | Fritz!Box web interface password | _(required)_ |
| Update interval | Polling interval in seconds | `60` |

**Username note:** If you have not configured a Fritz!Box user under *Settings → Fritz!Box Users*, leave the username field empty and enter the Fritz!Box admin password.

---

## Fritz!Box-Zugriff (TR-064) & Versionierung

**Datenquelle:** Die Integration liest die Mesh-Topologie bevorzugt über TR-064 (`X_AVM-DE_GetMeshListPath`). Das liefert alle Geräte inkl. Band (2,4 / 5 / 6 GHz) und LAN. Voraussetzungen:

- In der Fritz!Box: *Heimnetz → Netzwerk → Netzwerkeinstellungen → „Zugriff für Anwendungen zulassen"* aktivieren.
- Ein Benutzer mit Berechtigung „FRITZ!Box Einstellungen". Bleibt das Benutzerfeld leer, werden `admin` und `dslf-config` probiert.
- Schlägt TR-064 fehl, wird automatisch auf `data.lua` (Heimnetz-Seite) zurückgegriffen; der nächste TR-064-Versuch folgt nach 30 Minuten. Der Grund steht in der Fußzeile des Panels.
- Bei fehlenden Geräten: *Einstellungen → Geräte & Dienste → Home Mesh → Diagnose herunterladen* (enthält nur die Struktur, keine Werte) und als Issue anhängen.

**Versionen:** Start bei 1.0.0. Jeder Merge auf `main` erhöht über GitHub Actions (`.github/workflows/release.yml`) die Minor-Version um 0.1 (1.0 → 1.1 → 1.2 …), setzt Tag und Release. Home Assistant zeigt Updates über die Entität *Home Mesh Update* (Prüfung alle 30 Min; Installation direkt aus dem Release, danach wird der Code **ohne Neustart** neu geladen – siehe unten). HACS prüft in eigenem Rhythmus.

## Räumliche Karte (Etagen, Bereiche, 3D)

Oben im Panel zwischen **Netz** (Kräfte-Graph) und **Karte** umschalten.

- **Etagen und Bereiche** kommen aus Home Assistant (Einstellungen → Bereiche, Zonen & Beschriftungen). Jede Etage ist eine Ebene, jeder Bereich ein Raum; Geräte ohne Bereich landen im Raum „Ohne Bereich“ bzw. auf „Ohne Etage“.
- **3D-Ansicht** ist frei drehbar (Ziehen = drehen, Rechtsklick = verschieben, Mausrad = zoomen); *Draufsicht* zeigt den Grundriss von oben. Über *Etage* lässt sich eine einzelne Etage isolieren. Verbindungen laufen auch zwischen den Etagen.
- **Bearbeiten** (nur Administratoren): Geräte per Drag & Drop an ihren echten Ort ziehen, Räume verschieben (Geräte wandern mit) und über den gelben Griff an der Ecke in der Größe ändern. Ein Klick auf ein Gerät erlaubt, es einer anderen Etage zuzuordnen. Positionen werden dauerhaft in Home Assistant gespeichert (`.storage/fritz_mesh_viz.layout`).
- Alle Filter (Bänder, Zigbee, Bluetooth, Thread/Matter …) gelten auch für die Karte.

**Signalqualität (wie in den HA-Visualisierungen):** Linienstärke nach LQI (Zigbee/Thread: > 200 dick, > 100 mittel) bzw. RSSI (Bluetooth: > −33 dBm dick, > −66 mittel). Der Filter *Signalqualität* färbt Zigbee-/Bluetooth-Linien grün→rot ein. Gepunktete Zigbee-Linien sind Nachbarschaften ohne Eltern/Kind-Beziehung. *ZHA-Scan* stößt das Neueinlesen der Nachbartabellen an.

### Rollen: Master, Router, Endgerät

Alle Netze folgen derselben Logik wie die HA-Visualisierungen. Kreis = Master/Gateway oder Endgerät, **Raute = Router/Proxy**:

| Netz | Master / Gateway | Router / Proxy | Endgerät |
|---|---|---|---|
| WLAN/LAN | Fritz!Box (Mesh-Master) | Mesh-Repeater | Clients |
| Zigbee | Koordinator | Router | Endgerät |
| Bluetooth | **Master** = Adapter von Home Assistant | **Proxy** = entfernter Scanner (ESPHome, Shelly …) | Gerät; jeder Scanner, der es hört, ist eine Verbindung mit RSSI |
| Thread | **Border-Router** (HomePod, Nest Hub, Aqara, OTBR …) | Leader, Router | REED, schlafendes Endgerät |
| Matter | Bridge (Zusatzrolle) | – | Knoten über WLAN, LAN oder Thread |

Bluetooth LE kennt kein Routing; „Router" bedeutet hier Proxy. Border-Router stammen aus dem mDNS-Cache (`_meshcop._udp`, dieselbe Quelle wie die Thread-Seite in HA) und werden über IP/Hostname mit dem Fritz!Box-Client desselben Geräts zu **einem** Knoten zusammengeführt. Ein HomePod ist kein Matter-Knoten in HA (er ist Controller und Border-Router) und zeigt Bluetooth nur mit zufälligen Adressen; er erscheint deshalb als WLAN-Client + Thread-Border-Router, nicht als Matter-/BLE-Gerät.

### Karte: Gebäudeumriss, Wände, Etagen

- **OSM-Umriss laden** (Bearbeiten-Modus, einmalig): holt den Gebäudeumriss am in HA konfigurierten Standort sowie die Nachbargebäude von OpenStreetMap (Overpass-API, vom Browser aus, nach Bestätigung) und rechnet in Meter um. Der Umriss wird mit gespeichert. Gebäude anklicken wählt ein anderes als Haus. Daten © OpenStreetMap-Mitwirkende (ODbL).
- **Etagen** lassen sich als Fläche verschieben (Räume, Geräte und Wände wandern mit) und am blauen Eckgriff skalieren; der Etagenabstand ist einstellbar.
- **Wand zeichnen / löschen**: Etage wählen, Punkte klicken (Raster 25 cm), Doppelklick oder Esc beendet.
- **Geräteliste**: noch nicht platzierte Geräte per Drag & Drop auf die Etage ziehen.
- **Tooltips** zeigen in Netz- und Kartenansicht Rolle, Ort (Etage › Bereich), Hersteller/Modell, Firmware, Integration, Zigbee-/BLE-/Thread-Details (IEEE, LQI, RSSI, Scanner, Ext-Adresse …) und die stärksten Verbindungen. Filter *Matter* blendet Matter-Geräte aus, *Ringlayout* ordnet Master innen, Router mittig, Endgeräte außen an.

### Neu in v2.0: Haus, Ebenenhöhe, Polygone, Gruppierung

- **3D-Haus** (Karte): jede Etage wird als durchscheinender Baukörper über ihrer Grundfläche dargestellt, die oberste mit Dach – auch ohne OSM-Daten. Umgebungsgebäude aus OSM erscheinen als Quader. Der Knopf *3D-Haus* schaltet das ein/aus.
- **Freie Höhe je Ebene** (Bearbeiten → Etage wählen): *Höhe m* (Unterkante, Keller negativ → liegt unter der Karte) und *Geschoss m*; *Reale Höhen* setzt Erdgeschoss = 0 m und je 3,2 m pro Ebene.
- **Polygon-Grundflächen**: *In Polygon umwandeln* → orange Punkte ziehen, grüne Kantenmitte ziehen = Eckpunkt einfügen, Umschalt/Alt + Klick auf einen Punkt = entfernen (min. 3).
- **Netz-Ansicht „Nach Etage/Raum"**: Etagen als Bänder, Bereiche als Zellen; Geräte werden zu ihrem Bereich gezogen. Zigbee-Router-Nachbarschaften (Sibling/Neighbor) sind standardmäßig ausgeblendet (Chip *Zigbee-Nachbarn*).

## Usage

After setup, a **"Home Mesh"** entry appears in the HA sidebar. Click it or navigate directly to:
```
http://<your-ha>:8123/fritz-mesh
```

### Controls

| Control | Action |
|---|---|
| **Scroll / pinch** | Zoom in/out |
| **Drag background** | Pan |
| **Drag node** | Reposition a device |
| **Double-click** | Reset zoom |
| **Hover node** | Show device details tooltip |
| **Fit button** | Auto-fit all nodes into view |
| **Refresh button** | Force immediate data update |
| **Band filter chips** | Show/hide devices by frequency band |
| **Nur aktive** | Show only currently connected devices |

### Reading the graph

| Visual | Meaning |
|---|---|
| Large blue circle | Fritz!Box (mesh master) |
| Medium orange circle | Repeater / mesh slave |
| Small circle | Client device |
| Circle color | Wi-Fi band (orange=2.4, blue=5, green=6, grey=LAN) |
| Faded circle | Inactive / disconnected device |
| Dashed line | LAN (cable) connection |
| Solid colored line | Wi-Fi connection (color = band) |
| Node distance | Speed-based: faster connections = closer to router |

---

## How it works

This integration does **not** use TR-064 SOAP (which is broken in FRITZ!OS 8 Beta for mesh endpoints). Instead it authenticates via Fritz!Box's native session login:

1. `GET /login_sid.lua?version=2` — fetch PBKDF2 or MD5 challenge
2. `POST /login_sid.lua` — compute response, receive SID
3. `POST /data.lua` with `page=homeNet` — fetch complete mesh topology and device list
4. Data is processed by a `DataUpdateCoordinator` and served via a HA WebSocket command to the frontend panel

The frontend is a vanilla Web Component (no framework) using **D3.js v7** for the force-directed simulation.

---

## Troubleshooting

### "Connection failed" during setup
- Verify the IP address is reachable from HA: `ping 192.168.178.1`
- Check username (leave empty if no Fritz!Box user is configured)
- Check HA logs: **Settings → System → Logs** → filter `fritz_mesh_viz`
- Fritz!Box blocks login after repeated failures — wait 5 minutes before retrying

### Panel loads but graph is empty
- Check HA logs for `fritz_mesh_viz` errors
- Try **Settings → Devices & Services → Fritz!Box Mesh Visualization → Reload**

### Devices missing (Wi-Fi, Matter, Thread, …)
1. Look at the **footer of the panel**: every source shows `n devices` or an error text.
2. Download the diagnostics: **Settings → Devices & Services → Fritz!Box Mesh Visualization → ⋮ → Download diagnostics**.
   The file contains only the *structure* of the Fritz!Box answer and the source status — no names, IPs or MAC addresses — and helps to adapt the parser to your FRITZ!OS version.
3. Check the log (`custom_components.fritz_mesh_viz`) for lines starting with `Fritz!Box lieferte kaum Geräte` or `data.lua`.
4. If the Fritz!Box returns no clients, devices of the **AVM FRITZ!Box Tools** integration (`device_tracker`) are shown as a fallback (connection type unknown).

### Panel stays blank / JS file not found
- Make sure the integration folder is at `config/custom_components/fritz_mesh_viz/` (not directly in `custom_components/`)
- Restart Home Assistant, then clear your browser cache and reload

### Offline use (no CDN)
D3.js is loaded from `cdnjs.cloudflare.com`. For offline setups, download `d3.min.js` locally, place it in `config/www/d3.min.js` and change the D3 URL in `fritz-mesh-panel.js` to `/local/d3.min.js`.

---

## Known Limitations

- **No RSSI data** — Fritz!Box does not expose signal strength via the `homeNet` API; node distance is based on link speed instead
- **No MAC address** — MAC is not included in the `homeNet` response; HA device links use IP search instead
- **FRITZ!OS 8 Beta** — AVM may change internal APIs in future releases; open an issue if something breaks after a firmware update
- **TR-064 not used** — The `X_AVM-DE_GetMeshListPath` SOAP action is broken in FRITZ!OS 8.24 Beta

---

## Contributing

Pull requests welcome. Please open an issue first for significant changes.

When reporting bugs, include:
- FRITZ!OS version
- Fritz!Box model
- Relevant HA log entries (filter: `fritz_mesh_viz`)

---

## License

MIT © 2025

---

## Keywords

`home-assistant` `homeassistant` `custom-integration` `hacs` `fritzbox` `fritz-box` `avm` `mesh` `wifi` `network-visualization` `d3js` `force-graph` `smart-home` `home-network` `fritzos` `mesh-network` `network-topology`


## Neu in v1.3

- **Ein Gerät = ein Knoten.** Geräte, die in mehreren Netzen auftauchen (WLAN + Bluetooth + Matter/Thread), werden zu einem Knoten vereint: über die HA-Geräteregistry, Bluetooth-Adresse neben der WLAN-MAC (ESP32: BT = WLAN + 2), IP/MAC (mDNS, device_tracker, ARP, EUI-64-IPv6) und eindeutige Gerätenamen. Was wie zusammengeführt wurde, steht im Tooltip („Zusammengeführt") und in der Diagnose. Nicht eindeutige Treffer werden bewusst *nicht* vereint.
- **Qualitätswerte statt Linienfarben.** In der Mitte jeder Verbindung steht ein Badge mit dem Messwert: LQI (Zigbee/Thread), dBm (Bluetooth), Mbit/s (WLAN/LAN). Der Punkt im Badge zeigt die Qualität (grün → rot). Ein-/Ausblenden über den Chip *Qualitätswerte*; bei sehr vielen Verbindungen blenden sich die Badges beim Herauszoomen bzw. in der 3D-Ansicht „Alle Etagen" automatisch aus.
- **Update ohne Neustart.** Nach „Installieren" werden Einträge entladen, Module und Loader-Cache verworfen und der Code neu importiert. Danach die Browserseite neu laden (F5). Für HACS-Updates: Dienst `fritz_mesh_viz.reload_code` aufrufen. Grenzen: Änderungen an `requirements` oder anderen Python-Paketen brauchen weiterhin einen Neustart; schlägt das Neuladen fehl, erscheint ein Hinweis.


## Neu in v1.4

- **Neuer Geräte-Abgleich („Identitätsauflösung").** Statt Knoten schon beim Anlegen pro Quelle zu verschmelzen, sammelt `identity.py` zu jedem Knoten alle Merkmale – HA-Geräte-ID, MAC- und Bluetooth-Adressen, IPv4, Hostnamen, aber auch alles, was die HA-Geräteregistry über das Gerät weiß (MAC-förmige Identifier wie bei Shelly/HomeKit, Konfigurations-URL, Host bzw. HomeKit-Accessory-IP **aller** zugehörigen Config-Einträge) – und gruppiert danach. Schutzregeln: Ein Gerät hat höchstens einen Knoten je Quelle (Fritz!Box, Bluetooth, Zigbee, Matter, Thread), Hub-/Bridge-Adressen, die viele Geräte teilen, zählen nicht, und Namen werden nur bei genau zwei Kandidaten ohne Herstellerkonflikt verwendet. HA-Geräte mit Netzwerkbezug, die sonst nirgends vorkommen, erscheinen als eigene Knoten.
- **Keine schwebenden Geräte mehr.** Fehlt die echte Verbindung (Bluetooth-Scanner unbekannt, Zigbee-Nachbar unbekannt, kein Router bekannt), wird eine *angenommene* Linie (blass) zum passenden Knoten gezogen.
- **Ein Filterchip „Matter / Thread"** statt zwei.
- **Karte folgt Home Assistant.** Geräte erscheinen in ihrem HA-Bereich/ihrer Etage. Eine von Hand gesetzte Position bleibt nur erhalten, solange sich die HA-Zuordnung nicht geändert hat; wer ein Gerät bewusst auf eine andere Etage legt, wird „gepinnt". *Zuordnung aus HA* im Bearbeiten-Modus setzt alle nicht gepinnten Geräte zurück.
- **Echte Karte.** *Karte: aus → Straße (OpenStreetMap) → Satellit (Esri)* legt Kacheln um den in HA eingestellten Standort unter den Grundriss; mit dem OSM-Umriss passt der Maßstab in Metern. Die Kacheln lädt dein Browser direkt vom Kartendienst (vorher Bestätigung, Quellenangabe unten rechts).

## Neu in v1.5 – v1.7

- **Mehrband-Geräte** (WLAN + BLE + Matter + Thread + Zigbee + HomeKit): Zusammenführung zusätzlich über Seriennummer, 64-Bit-Adressen (Thread-Extended-Address, Zigbee-IEEE) und benachbarte Bluetooth-MACs (z. B. Shelly …D0 / …D2). HomeKit-/HA-Geräte werden an einen eindeutig passenden Netzwerkknoten angehängt statt doppelt angelegt.
- **Karte drehen**: Im Bearbeiten-Modus dreht der Regler „Drehung" Hintergrundkarte und Umgebung gegen den Grundriss (um den Standortpunkt, wird gespeichert). Ein Kompass zeigt Norden.
- **Straßenkarte lädt wieder**: Kacheln werden mit `referrerPolicy="origin"` geladen (HA unterdrückt sonst den Referer, den OpenStreetMap verlangt). Schlägt ein Anbieter komplett fehl, wird automatisch auf CARTO Voyager und danach Esri Street gewechselt; die Quellenangabe passt sich an.
- **3D-Gebäude**: Umgebung aus OSM als Quader mit echter Höhe (`height`, `building:levels`, sonst geschätzt 7 m), eigenes Haus als durchscheinende Hülle, Etagen mit realer Geschosshöhe.

## Neu in v1.8

- **Freitextsuche** (beide Ansichten): das Suchfeld filtert auf Treffer – Name, Raum, Etage, Netz, Hersteller/Modell, IP/MAC. Mehrere Wörter = alle müssen passen („zigbee küche").
- **Netzansicht**: Zigbee-Geräte stehen weiter auseinander. Die **Linienlänge** folgt der Signalqualität (LQI/RSSI/Verbindungsrate) und der Reichweite der Funktechnik (2,4 GHz kommt weiter als 5 GHz, 6 GHz am wenigsten): starkes Signal = kurz, schwach = lang. Schaltbar mit „Abstand nach Signal". Es ist ein Näherungswert, keine Messung.
- **Mobilfunk**: Geräte mit der HA-Companion-App, die sich per 4G/5G/LTE melden (Sensoren *Connection type*, *SSID*, *Cellular technology* usw. müssen in der App aktiv sein), erscheinen mit einer eigenen Linie „Mobilfunk" zu Home Assistant.
- **Apple-Geräte** (HomePod, Apple TV): erscheinen auch dann, wenn HA keine MAC/IP kennt oder sie als untergeordnetes Gerät führt; Border-Router im selben Thread-Netz werden verbunden; nicht zuordenbare Border-Router hängen per WLAN am Router statt an HA.
- **Karte**: Geräte-Symbole werden beim Hineinzoomen auf einen Bruchteil der Bildhöhe begrenzt.

## Neu in v1.9

- **Entfernungsmodell** (`linkmodel.py`): Die Linienlänge ist jetzt eine geschätzte Entfernung in Metern. Grundlage ist die Reichweitentabelle (Schwellen-RSSI und realistische Innenreichweite je Funktechnik/Rolle) mit Pfadverlust-Exponent 3: bei der Schwellen-RSSI liegt ein Gerät in der mittleren Tabellenreichweite, 20 dB mehr Signal heißt etwa ein Viertel der Entfernung. Unplausibel schwache Werte werden gedeckelt und im Tooltip markiert. Eingangswerte in dieser Reihenfolge: gemessene Feldstärke → LQI (≈ −100 + LQI/4 dBm) → WLAN-Verbindungsrate (grobe Schätzung).
- **Signalwerte für alle Netze**: Badges zeigen dBm, sonst LQI, sonst Mbit/s; der Statuspunkt richtet sich bei allen Funknetzen nach der Reserve zur Schwelle. RSSI kommt aus der Fritz!Box (RCPI, falls geliefert), aus HA-Sensoren (ESPHome „WiFi Signal", Shelly, Matter-Diagnose, ZHA-RSSI/LQI) und aus der Matter-WLAN-Diagnose.
- **Online-Erkennung**: Ein Gerät, das die Fritz!Box als inaktiv führt (z. B. ESP32 im WLAN-Sparmodus), dessen HA-Entitäten aber verfügbar sind, gilt als online.
- **Einheitlicher Linienstil**: Kabel durchgezogen, Funk lang gestrichelt, offline/unbekannt kurz gepunktet und blass – in Netz- und Kartenansicht.
- **HomeKit-Geräte**: Geräte mit Pairing-Verbindung „BLE" bzw. „CoAP" (Thread) erscheinen auch ohne MAC/IP; Thread-Geräte hängen am Apple-Border-Router (HomePod/Apple TV), sofern vorhanden. Der Link „n nicht dargestellt" in der Statuszeile listet HA-Geräte, die nicht zugeordnet werden konnten, mit Grund.
- **Skalierung beim Zoomen**: Geräte und Messwerte werden beim Hineinzoomen kleiner (Netz- und Kartenansicht).
