/**
 * Home Mesh für Home Assistant
 * Fritz!Box-Mesh (WLAN/LAN) + Zigbee (ZHA) + Bluetooth + Matter/Thread in einer Ansicht.
 * Kein ?. / ?? – läuft auch in älteren Browsern / Companion-Apps.
 */

var STATIC_BASE = "/home_mesh_static";

// Filter-Schlüssel → Darstellung
var KEYS = {
  "2.4":     { color: "#ff9800", label: "2,4 GHz" },
  "5":       { color: "#2196f3", label: "5 GHz" },
  "6":       { color: "#9c27b0", label: "6 GHz" },
  "unknown": { color: "#9e9e9e", label: "Verbindung ?" },
  "LAN":     { color: "#78909c", label: "LAN" },
  "zigbee":  { color: "#e53935", label: "Zigbee" },
  "ble":     { color: "#00acc1", label: "Bluetooth" },
  "thread":  { color: "#fdd835", label: "Matter / Thread" },
  "mobile":  { color: "#ec407a", label: "Mobilfunk" },
  "host":    { color: "#9e9e9e", label: "intern" }
};
var CHIPS = ["2.4", "5", "6", "LAN", "zigbee", "ble", "thread", "mobile"];
var NET_NAMES = { wifi: "WLAN", lan: "LAN", zigbee: "Zigbee", ble: "Bluetooth", thread: "Thread", matter: "Matter", mobile: "Mobilfunk" };
var ROLE_NAMES = {
  master: "Fritz!Box (Mesh-Master)", repeater: "Mesh-Repeater", client: "Gerät", ha: "Home Assistant",
  zb_coordinator: "Zigbee-Koordinator", zb_router: "Zigbee-Router", zb_end: "Zigbee-Endgerät",
  ble_master: "Bluetooth-Master (lokaler Adapter)", ble_proxy: "Bluetooth-Proxy (entfernter Scanner)",
  bt_scanner: "Bluetooth-Scanner", ble: "Bluetooth-Endgerät",
  thread_br: "Thread-Border-Router", thread_leader: "Thread-Leader (Router)", thread_router: "Thread-Router", thread_end: "Thread-Endgerät"
};
var SUB_NAMES = { ble_master: "Bluetooth-Master", ble_proxy: "Bluetooth-Proxy", thread_br: "Thread-Border-Router", matter_bridge: "Matter-Bridge" };
// Sichtbarkeit: diese Rollen bleiben immer eingeblendet (Rückgrat des Netzes)
var HUB_ROLES = { master: 1, repeater: 1, ha: 1 };
// Stufen wie in den HA-Visualisierungen: 0 = Master/Koordinator/Gateway, 1 = Router/Proxy/Repeater, 2 = Endgerät
var TIER0 = { master: 1, ha: 1, zb_coordinator: 1, ble_master: 1, thread_br: 1 };
var TIER1 = { repeater: 1, zb_router: 1, ble_proxy: 1, bt_scanner: 1, thread_router: 1, thread_leader: 1 };
function nodeTier(n) {
  if (TIER0[n.role]) return 0;
  var sr = n.sub_roles || [];
  if (sr.indexOf("thread_br") >= 0 || sr.indexOf("ble_master") >= 0) return 0;
  if (TIER1[n.role] || sr.length) return 1;
  return 2;
}
function isHub(n) { return nodeTier(n) < 2 || !!HUB_ROLES[n.role]; }
var DIM = 0.08;
var LS_KEY = "fritz_mesh_viz_filters_v3";

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function lsrc(l) { return (l.source && l.source.id) ? l.source.id : l.source; }
function ltgt(l) { return (l.target && l.target.id) ? l.target.id : l.target; }

function wifiKey(band) { return (band === "2.4" || band === "5" || band === "6") ? band : "unknown"; }
function linkKey(l) {
  if (l.net === "wifi") return wifiKey(l.band);
  if (l.net === "lan") return "LAN";
  return l.net;
}
// Zigbee-Router-Nachbarschaft (Sibling/Neighbor): kein Eltern-Kind-Pfad, nur Funkreichweite → macht das Netz unlesbar
function isWeakZb(l) {
  if (l.net !== "zigbee") return false;
  var r = String(l.relationship || "").toLowerCase();
  return r === "neighbor" || r === "sibling" || r === "sibling/none" || r === "none" || r === "previous child";
}
var KEY_ORDER = ["2.4", "5", "6", "LAN", "zigbee", "ble", "thread", "mobile", "unknown"];
var KEYMAP = {};   // Knoten-ID → Liste der Netze, in denen der Knoten Verbindungen hat

function ownNetKeys(n) {
  var out = [];
  (n.networks || []).forEach(function (net) {
    if (net === "zigbee" || net === "ble" || net === "mobile") out.push(net);
    else if (net === "thread" || net === "matter") out.push("thread");
  });
  return out;
}
function nodeKeys(n) { return KEYMAP[n.id] || []; }

// Alle Netze eines Knotens: eigene Funknetze (Zigbee/BLE/Thread) + jede Verbindung
// (WLAN-Band, LAN, …). Home Assistant bekommt zusätzlich die Netze seiner
// angeschlossenen Geräte (Zigbee-Stick, Bluetooth-Adapter, Thread-Border-Router).
function computeKeyMap(nodes, links) {
  var by = {}, sets = {};
  nodes.forEach(function (n) { by[n.id] = n; sets[n.id] = {}; ownNetKeys(n).forEach(function (k) { sets[n.id][k] = 1; }); });
  links.forEach(function (l) {
    var s = lsrc(l), t = ltgt(l);
    if (l.net === "host") {
      [[s, t], [t, s]].forEach(function (p) {
        var a = by[p[0]], b = by[p[1]];
        if (a && b && a.role === "ha") ownNetKeys(b).forEach(function (k) { sets[a.id][k] = 1; });
      });
      return;
    }
    var k = linkKey(l);
    if (sets[s]) sets[s][k] = 1;
    if (sets[t]) sets[t][k] = 1;
  });
  var map = {};
  nodes.forEach(function (n) {
    var set = sets[n.id];
    if (!Object.keys(set).length) {
      (n.networks || []).forEach(function (net) {
        set[net === "wifi" ? wifiKey(n.band) : net === "lan" ? "LAN" : net === "matter" ? "thread" : net] = 1;
      });
    }
    map[n.id] = KEY_ORDER.filter(function (k) { return set[k]; });
  });
  return map;
}
function nodeColor(n) {
  var k = nodeKeys(n);
  if (n.role === "master" || n.role === "repeater") return "#1565c0";
  if (n.role === "ha") return "#03a9f4";
  if (n.role === "zb_coordinator") return KEYS.zigbee.color;
  if (n.role === "ble_master" || n.role === "ble_proxy" || n.role === "bt_scanner") return KEYS.ble.color;
  if (n.role === "thread_br" || n.role === "thread_leader" || n.role === "thread_router") return KEYS.thread.color;
  return k.length ? KEYS[k[0]].color : "#9e9e9e";
}
function nodeR(n) {
  switch (n.role) {
    case "master": return 22;
    case "ha": return 18;
    case "repeater": case "zb_coordinator": case "ble_master": case "thread_br": return 14;
    case "zb_router": case "thread_router": case "thread_leader": case "ble_proxy": case "bt_scanner": return 11;
    default: return nodeTier(n) < 2 ? 12 : (n.unknown ? 6 : 8);
  }
}
function nodeShape(n) { return nodeTier(n) === 1 ? "diamond" : "circle"; }   // Router/Proxy = Raute, Master/Endgerät = Kreis
var SUB_ICON = { ble_proxy: "P", ble_master: "B", thread_br: "T", matter_bridge: "M" };
function nodeIcon(n) {
  switch (n.role) {
    case "master": return "⌂";
    case "repeater": return "⤢";
    case "ha": return "HA";
    case "zb_coordinator": return "Z";
    case "ble_master": return "B";
    case "ble_proxy": case "bt_scanner": return "P";
    case "thread_br": return "T";
    case "thread_leader": return "L";
    case "thread_router": case "zb_router": return "R";
    default: return (n.sub_roles && n.sub_roles.length && SUB_ICON[n.sub_roles[0]]) || "";
  }
}
function loadScript(src) {
  return new Promise(function (res, rej) {
    var s = document.createElement("script");
    s.src = src; s.onload = res;
    s.onerror = function () { rej(new Error("load failed: " + src)); };
    document.head.appendChild(s);
  });
}
// Einheitlicher Linienstil für alle Netze:
//   Kabel = durchgezogen · Funk = lang gestrichelt · offline/verloren/unbekannt = kurz gepunktet und blass
function linkStyle(l, offline) {
  var wired = l.net === "lan" || (l.net === "host" && !l.assumed);
  if (offline || (l.net === "host" && l.assumed)) return { kind: "off", dash: [2, 4], alpha: 0.35 };
  if (wired) return { kind: "wired", dash: null, alpha: 0.85 };
  return { kind: "wireless", dash: [10, 6], alpha: l.assumed ? 0.45 : 0.85 };
}
function linkAlpha(l, offline) { return linkStyle(l, offline).alpha; }
// Messwert einer Verbindung für das Badge in der Linienmitte.
// Anzeige: gemessene Feldstärke (dBm) vor LQI vor Verbindungsrate. Der Statuspunkt richtet sich bei allen Funknetzen
// nach der Reserve zur nutzbaren Schwelle (margin, dB): ≥ +20 sehr gut, ≥ +8 gut, ≥ 0 knapp, darunter schlecht.
function linkMetric(l) {
  var c = function (v) { return Math.max(0, Math.min(1, v)); };
  var hasSig = l.rssi != null || l.lqi != null || l.speed_rx || l.speed_tx;
  if (l.assumed && !hasSig) return null;
  var text, tip = [], q = null;
  if (l.rssi != null) { text = l.rssi + " dBm"; tip.push("Feldstärke " + l.rssi + " dBm" + (l.rssi_src ? " (" + l.rssi_src + ")" : "")); }
  if (l.lqi != null) { if (!text) text = "LQI " + l.lqi; tip.push("LQI " + l.lqi + " / 255"); }
  var v = Math.max(l.speed_rx || 0, l.speed_tx || 0);
  if (v && (l.net === "wifi" || l.net === "lan")) {
    if (!text) text = v + " Mbit/s";
    tip.push("Verbindungsrate ↓" + (l.speed_rx || 0) + " / ↑" + (l.speed_tx || 0) + " Mbit/s");
  }
  if (!text) return null;
  if (l.margin != null) q = l.margin >= 20 ? 1 : l.margin >= 8 ? 0.7 : l.margin >= 0 ? 0.45 : l.margin >= -8 ? 0.25 : 0.1;
  else if (l.net === "lan") q = v >= 1000 ? 1 : v >= 100 ? 0.6 : 0.3;
  else if (v) q = v >= 600 ? 1 : v >= 200 ? 0.7 : v >= 60 ? 0.45 : 0.2;
  else if (l.lqi != null) q = c(l.lqi / 255);
  if (l.dist_m != null && l.net !== "lan") {
    tip.push("≈ " + String(l.dist_m).replace(".", ",") + " m geschätzt (" + (l.dist_basis || "") + ", Profil " + (l.dist_profile || "") + ")"
      + (l.plausible === false ? " – unplausibel schwach, Wert nur grob" : ""));
  }
  return { text: text, q: q == null ? 0.5 : q, tip: tip.join(" · ") };
}
// Linienlänge: geschätzte Entfernung in Metern (Server, Pfadverlustmodell aus der Reichweitentabelle) × Pixel je Meter.
// Zusätzlich ein Aufschlag für Naben mit vielen Kindern, damit sich Geräte nicht stapeln.
var PX_PER_M = 11, MAX_PX = 420;
var TYPICAL_M = { zigbee: 8, thread: 8, ble: 7, wifi: 12 };   // Abstand ohne Signalmodell
function linkDistance(l, a, b, bySignal, crowd) {
  var minD = (a ? nodeR(a) : 8) + (b ? nodeR(b) : 8) + 26;
  if (l.net === "host") return Math.max(50, minD);
  if (l.net === "lan") return Math.max(80, minD);
  if (l.net === "mobile") return 200;
  var m = bySignal && l.dist_m != null ? l.dist_m : (TYPICAL_M[l.net] || 10);
  if (m > 20) m = 20 + Math.sqrt(m - 20) * 3;   // sehr große Schätzwerte stauchen, sonst sprengen sie die Ansicht
  var ring = crowd ? Math.max(crowd[a && a.id] || 0, crowd[b && b.id] || 0) * 5.5 : 0;
  return Math.min(MAX_PX, minD + m * PX_PER_M + ring * 0.6);
}
// Beim Hineinzoomen werden Knoten und Badges kleiner (Bildschirmgröße wächst nur noch langsam bzw. sinkt)
function nodeZoomScale(k) { return k > 1 ? Math.pow(k, -0.8) : 1; }
function badgeZoomScale(k) { return k > 1 ? Math.pow(k, -1.15) : 1; }
function qualDot(q) { return q >= 0.66 ? "#43a047" : q >= 0.4 ? "#fdd835" : q >= 0.2 ? "#fb8c00" : "#e53935"; }
function loadMapLibs() {
  if (window.FmvMap && window.FMV_THREE) return Promise.resolve();
  return loadScript(STATIC_BASE + "/three-fmv.min.js").then(function () {
    return loadScript(STATIC_BASE + "/home-mesh-map.js");
  });
}
function loadD3() {
  if (window.d3 && window.d3.forceSimulation) return Promise.resolve();
  // Lokal mitgeliefert (funktioniert ohne Internet); CDN nur als Rückfall
  return loadScript(STATIC_BASE + "/d3.min.js").catch(function () {
    return loadScript("https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js");
  });
}

class HomeMeshPanel extends HTMLElement {
  constructor() {
    super();
    this._hass = null; this._data = null; this._sim = null; this._timer = null;
    this._ready = false; this._svg = null; this._g = null; this._zoom = null;
    this._lg = null; this._ng = null; this._savedT = null; this._fitted = false;
    this._nd = []; this._ld = []; this._pos = {}; this._narrow = false; this._search = "";
    this._f = { activeOnly: false, unknownBle: false, badges: true, radial: false, sigdist: true, group: true, zbnb: false };
    this._tool = "move"; this._mode = "graph"; this._map = null; this._layout = null; this._floorSel = "all"; this._view = "3d"; this._edit = false;
    var self = this;
    CHIPS.forEach(function (k) { self._f[k] = true; });
    this._f.unknown = true;
    try {
      var saved = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (saved) Object.keys(saved).forEach(function (k) { if (k in self._f) self._f[k] = !!saved[k]; });
    } catch (e) { /* kein Speicher verfügbar */ }
  }

  set hass(h) {
    this._hass = h;
    if (!this._ready && this.isConnected) { this._ready = true; this._boot(); }
  }
  set narrow(v) {
    this._narrow = !!v;
    var b = this.querySelector("#menu");
    if (b) b.style.display = this._narrow ? "flex" : "none";
    var pr = this.querySelector(".pr");
    if (pr) pr.classList.toggle("narrow", this._narrow);
  }
  set panel(p) { this._panel = p; }
  set route(r) { this._route = r; }

  connectedCallback() {
    if (this._hass && !this._ready) { this._ready = true; this._boot(); return; }
    if (this._ready && !this._timer && this._svg) {
      if (this._onResize) window.addEventListener("resize", this._onResize);
      this._resize();
      this._fetch();
      this._timer = setInterval(() => this._fetch(), 60000);
    }
  }
  disconnectedCallback() {
    if (this._onResize) window.removeEventListener("resize", this._onResize);
    clearInterval(this._timer); this._timer = null;
    if (this._sim) this._sim.stop();
  }

  // HA gibt Custom-Panels keine feste Höhe → height:100% ergab nur ~150px.
  _resize() {
    var top = Math.max(0, this.getBoundingClientRect().top);
    var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    this.style.height = Math.max(420, vh - top) + "px";
    var gw = this.querySelector("#gw");
    if (gw) this.title = "Ansicht " + Math.round(this.clientWidth) + "x" + Math.round(this.clientHeight) + ", Graph " + Math.round(gw.clientHeight) + "px";
  }

  _saveFilters() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(this._f)); } catch (e) { /* egal */ }
  }

  _boot() {
    // Basis über Viewport-Einheiten – unabhängig davon, ob HA-Container eine Höhe haben
    this.style.cssText = "display:block;position:relative;overflow:hidden;height:100vh;height:100dvh;min-height:420px;background:var(--primary-background-color);";
    this.innerHTML = this._tpl();
    this._resize();
    this._onResize = () => { this._resize(); clearTimeout(this._rt); this._rt = setTimeout(() => this._fitNow(), 250); };
    window.addEventListener("resize", this._onResize);
    // HA legt Header/Sidebar teils erst nach dem ersten Rendern fest → mehrfach nachmessen
    [150, 600, 1500, 4000].forEach(t => setTimeout(() => { if (this.isConnected) this._resize(); }, t));
    this.narrow = this._narrow;
    this._bindCtrl();
    loadD3().then(() => {
      this._initSvg();
      this._fetch();
      this._timer = setInterval(() => this._fetch(), 60000);
    }).catch(err => this._showError("D3 konnte nicht geladen werden: " + err.message));
  }

  _showError(t) {
    this._status(t);
    var lo = this.querySelector("#lo");
    if (lo) { lo.style.display = "flex"; lo.textContent = t; }
  }

  _fetch() {
    if (!this._hass) return;
    this._hass.connection.sendMessagePromise({ type: "fritz_mesh_viz/get_mesh_data" })
      .then(data => {
        this._data = data; this._byId = null;
        KEYMAP = computeKeyMap(data.nodes || [], data.links || []);
        this._render();
        var el = this.querySelector("#lu");
        if (el) el.textContent = "Stand " + new Date().toLocaleTimeString("de-DE");
      })
      .catch(err => this._showError("Fehler: " + ((err && (err.message || err.code)) || String(err))));
  }

  _initSvg() {
    var wrap = this.querySelector("#gw");
    var svg = d3.select(wrap).append("svg").attr("width", "100%").attr("height", "100%").style("display", "block");
    var g = svg.append("g");
    var zoom = d3.zoom().scaleExtent([0.05, 8]).on("zoom", ev => {
      g.attr("transform", ev.transform);
      this._savedT = ev.transform; this._k = ev.transform.k;
      if (this._ng && this._tfN) { this._ng.selectAll("g.node").attr("transform", this._tfN); this._bg.selectAll("g.badge").attr("transform", this._tfB); }
      this._labelVis(); this._badgeVis();
    });
    svg.call(zoom).on("dblclick.zoom", null);
    svg.on("dblclick", () => this._fitNow());
    svg.on("click", () => this._undim());
    this._svg = svg; this._g = g; this._zoom = zoom;
    this._gg = g.append("g");
    this._lg = g.append("g");
    this._bg = g.append("g");
    this._ng = g.append("g");
  }

  // Suchtext eines Knotens: Name, IDs, Adressen, Hersteller/Modell, Bereich, Etage, Netze, Rolle
  _hay(n) {
    if (n._hay && n._hayD === this._data) return n._hay;
    var d = this._data || {}, parts = [];
    var area = (d.areas || []).filter(a => a.id === n.area_id)[0];
    var fl = (d.floors || []).filter(f => f.id === (n.floor_id || (area && area.floor_id)))[0];
    Object.keys(n).forEach(k => { var v = n[k]; if (typeof v === "string" || typeof v === "number") parts.push(String(v)); });
    Object.keys(n.details || {}).forEach(k => { var v = n.details[k]; if (typeof v === "string" || typeof v === "number") parts.push(String(v)); });
    if (area) parts.push(area.name);
    if (fl) parts.push(fl.name);
    nodeKeys(n).forEach(k => { parts.push(k); if (KEYS[k]) parts.push(KEYS[k].label || ""); });
    if (n.role) parts.push(n.role);
    n._hay = parts.join(" ").toLowerCase(); n._hayD = this._data;
    return n._hay;
  }

  // Zellen je Etage/Bereich berechnen. Hubs (Master, Koordinator, HA, Border Router) bleiben frei.
  _groupLayout(nd, W, H) {
    var d = this._data || {}, areas = {}, floors = {};
    (d.areas || []).forEach(a => { areas[a.id] = a; });
    (d.floors || []).forEach(f => { floors[f.id] = f; });
    var by = {};   // floorKey → areaKey → [nodes]
    nd.forEach(n => {
      if (HUB_ROLES[n.role] || TIER0[n.role]) return;
      var a = areas[n.area_id], fid = n.floor_id || (a && a.floor_id) || "";
      var ak = a ? a.id : "";
      ((by[fid] = by[fid] || {})[ak] = by[fid][ak] || []).push(n);
    });
    var fkeys = Object.keys(by).sort((x, y) => {
      if (x === "") return 1; if (y === "") return -1;   // "Ohne Etage" ganz unten
      return ((floors[y] || {}).level || 0) - ((floors[x] || {}).level || 0);   // höchste Etage oben
    });
    var cells = [], of = {};
    if (!fkeys.length) return { cells: cells, of: of };
    var pad = 14, total = 0, rowsInfo = [];
    fkeys.forEach(fk => {
      var aks = Object.keys(by[fk]).sort((x, y) => by[fk][y].length - by[fk][x].length);
      var cnt = aks.reduce((s, k) => s + by[fk][k].length, 0);
      var cellW = {}; aks.forEach(k => { cellW[k] = Math.max(150, Math.sqrt(by[fk][k].length) * 64); });
      // Bereiche in Zeilen umbrechen
      var maxW = Math.max(520, W - 80), rows = [[]], rw = 0;
      aks.forEach(k => { if (rw + cellW[k] > maxW && rows[rows.length - 1].length) { rows.push([]); rw = 0; } rows[rows.length - 1].push(k); rw += cellW[k] + pad; });
      var rowH = rows.map(r => Math.max.apply(null, r.map(k => Math.max(120, Math.sqrt(by[fk][k].length) * 64))));
      var h = rowH.reduce((s, x) => s + x + pad, 0) + 34;
      rowsInfo.push({ fk: fk, aks: aks, rows: rows, rowH: rowH, cellW: cellW, h: h });
      total += h + 26;
    });
    var y0 = H / 2 - total / 2;
    rowsInfo.forEach(ri => {
      var fl = floors[ri.fk], top = y0, y = y0 + 34;
      ri.rows.forEach((r, i) => {
        var rowW = r.reduce((s, k) => s + ri.cellW[k] + pad, -pad), x = W / 2 - rowW / 2;
        r.forEach(k => {
          var c = { floor: ri.fk, area: k, fname: fl ? fl.name : "Ohne Etage", aname: k ? (areas[k] || {}).name || k : "Ohne Bereich",
            x: x, y: y, w: ri.cellW[k], h: ri.rowH[i], cx: x + ri.cellW[k] / 2, cy: y + ri.rowH[i] / 2, n: by[ri.fk][k].length };
          cells.push(c); by[ri.fk][k].forEach(n => { of[n.id] = c; });
          x += ri.cellW[k] + pad;
        });
        y += ri.rowH[i] + pad;
      });
      cells.push({ band: true, floor: ri.fk, fname: fl ? fl.name : "Ohne Etage", x: W / 2 - Math.max(520, W - 80) / 2 - 10, y: top, w: Math.max(520, W - 80) + 20, h: ri.h });
      y0 += ri.h + 26;
    });
    return { cells: cells, of: of };
  }

  _drawGroups() {
    if (!this._gg) return;
    var cells = this._groups ? this._groups.cells : [];
    var sel = this._gg.selectAll("g.grp").data(cells, c => c.floor + "|" + (c.area == null ? "#band" : c.area));
    sel.exit().remove();
    var ent = sel.enter().append("g").attr("class", "grp").attr("pointer-events", "none");
    ent.append("rect"); ent.append("text");
    var all = ent.merge(sel);
    all.select("rect").attr("x", c => c.x).attr("y", c => c.y).attr("width", c => c.w).attr("height", c => c.h)
      .attr("rx", c => c.band ? 16 : 10).attr("fill", c => c.band ? "rgba(120,144,156,0.07)" : "rgba(120,144,156,0.10)")
      .attr("stroke", "rgba(120,144,156,0.45)").attr("stroke-dasharray", c => c.band ? "6 4" : null);
    all.select("text").attr("x", c => c.x + 10).attr("y", c => c.y + (c.band ? 20 : 15)).attr("font-size", c => c.band ? 15 : 11)
      .attr("font-weight", c => c.band ? 700 : 600).attr("fill", "var(--secondary-text-color,#667)")
      .text(c => c.band ? c.fname : c.aname + " (" + c.n + ")");
  }

  _visible() {
    var f = this._f;
    var raw = (this._data && this._data.nodes) || [];
    var nodes = raw.filter(n => {
      if (HUB_ROLES[n.role]) return true;
      if (f.activeOnly && !n.active) return false;
      if (n.unknown && !f.unknownBle) return false;
      var keys = nodeKeys(n);
      if (!keys.length) return true;
      for (var i = 0; i < keys.length; i++) if (f[keys[i]] !== false) return true;
      return false;
    });
    if (this._search) {   // Freitextsuche: nur Treffer anzeigen (alle Wörter müssen vorkommen)
      var words = this._search.split(/\s+/).filter(Boolean);
      nodes = nodes.filter(n => { var h = this._hay(n); return words.every(w => h.indexOf(w) >= 0); });
    }
    var ids = {};
    nodes.forEach(n => { ids[n.id] = true; });
    var links = ((this._data && this._data.links) || []).filter(l =>
      ids[lsrc(l)] && ids[ltgt(l)] && (l.net === "host" || f[linkKey(l)] !== false) && (f.zbnb || !isWeakZb(l)));
    return { nodes: nodes, links: links };
  }

  _render() {
    if (this._mode === "map") { this._renderMap(); return; }
    if (!this._data || !this._g) return;
    var vis = this._visible();
    var lo = this.querySelector("#lo");
    if (!vis.nodes.length) { this._showError(this._search ? "Keine Treffer für „" + this._search + "“" : "Keine Geräte gefunden"); return; }
    if (lo) lo.style.display = "none";

    // Parallele Verbindungen zwischen demselben Paar nebeneinander zeichnen
    var pairs = {};
    vis.links.forEach(l => {
      var k = [lsrc(l), ltgt(l)].sort().join("|");
      (pairs[k] = pairs[k] || []).push(l);
    });
    var ld = [];
    Object.keys(pairs).forEach(k => {
      pairs[k].forEach((l, i) => {
        var c = Object.assign({}, l);
        c._bi = i; c._bt = pairs[k].length;
        c._key = k + "|" + l.net + "|" + (l.band || "") + "|" + i;
        ld.push(c);
      });
    });

    var wrap = this.querySelector("#gw");
    var W = wrap.clientWidth || 900, H = wrap.clientHeight || 600;
    var old = this._pos;
    var nd = vis.nodes.map(n => {
      var c = Object.assign({}, n), p = old[n.id];
      if (p) { c.x = p.x; c.y = p.y; }
      return c;
    });
    nd.forEach(n => { if (n.role === "master") { n.fx = W / 2; n.fy = H / 2; } });
    this._nd = nd; this._ld = ld;
    var byId = {};
    nd.forEach(n => { byId[n.id] = n; });

    this._updateStatus(vis);

    if (this._sim) this._sim.stop();
    var bySig = this._f.sigdist !== false;
    var crowd = {};
    ld.forEach(l => { var a = byId[lsrc(l)], b = byId[ltgt(l)]; if (!a || !b || l.net === "host") return;
      if (nodeTier(b) > nodeTier(a)) crowd[a.id] = (crowd[a.id] || 0) + 1; else if (nodeTier(a) > nodeTier(b)) crowd[b.id] = (crowd[b.id] || 0) + 1; });
    var dist = l => linkDistance(l, byId[lsrc(l)], byId[ltgt(l)], bySig, crowd);
    var phys = [], seen = {};
    ld.forEach(l => { var k = [lsrc(l), ltgt(l)].sort().join("|"); if (!seen[k]) { seen[k] = 1; phys.push(l); } });
    var warm = Object.keys(old).length > 0;
    this._sim = d3.forceSimulation(nd)
      .force("link", d3.forceLink(phys).id(d => d.id).distance(dist).strength(l => l.assumed ? 0.35 : 0.95).iterations(2))
      .force("charge", d3.forceManyBody().strength(d =>
        d.role === "master" ? -1500 : nodeTier(d) === 0 ? -800 : nodeTier(d) === 1 ? -420 : -230).distanceMax(300))
      .force("center", d3.forceCenter(W / 2, H / 2).strength(0.03))
      .force("x", d3.forceX(W / 2).strength(0.025))
      .force("y", d3.forceY(H / 2).strength(0.025))
      .force("collide", d3.forceCollide().radius(d => nodeR(d) + (nodeTier(d) === 2 ? 20 : 16)).strength(1).iterations(2))
      .alphaDecay(0.03);
    if (this._f.radial) {   // Ringlayout wie in den HA-Visualisierungen: Master innen, Router mittig, Endgeräte außen
      var R = Math.min(W, H) / 2 - 40;
      this._sim.force("radial", d3.forceRadial(d => nodeTier(d) === 0 ? 0 : nodeTier(d) === 1 ? R * 0.45 : R * 0.9, W / 2, H / 2).strength(0.12));
    }
    // Gruppierung: Etagen als Bänder, Bereiche als Zellen; Endgeräte werden zu ihrer Zelle gezogen
    this._groups = null;
    var grouped = this._f.group !== false && !this._f.radial;
    if (grouped) {
      var gr = this._groupLayout(nd, W, H);
      this._groups = gr;
      if (gr.cells.length > 1) {
        this._sim.force("link", d3.forceLink(phys).id(d => d.id).distance(l => Math.min(dist(l), 90)).strength(l => l.assumed ? 0.02 : 0.05).iterations(1))
          .force("x", d3.forceX(d => (gr.of[d.id] || { cx: W / 2 }).cx).strength(d => (gr.of[d.id] ? 0.75 : 0.02)))
          .force("y", d3.forceY(d => (gr.of[d.id] || { cy: H / 2 }).cy).strength(d => (gr.of[d.id] ? 0.75 : 0.02)))
          .force("center", null).force("charge", d3.forceManyBody().strength(d => gr.of[d.id] ? -60 : -600).distanceMax(200));
      }
    }
    this._drawGroups();
    if (warm) this._sim.alpha(0.3);

    // ── Links ────────────────────────────────────────────────────────────
    var off = l => (byId[lsrc(l)] && byId[lsrc(l)].active === false) || (byId[ltgt(l)] && byId[ltgt(l)].active === false);
    var lSel = this._lg.selectAll("line").data(ld, d => d._key);
    lSel.exit().remove();
    var allL = lSel.enter().append("line").attr("stroke-linecap", "round").merge(lSel)
      .attr("stroke", d => (KEYS[linkKey(d)] || KEYS.host).color)
      .attr("stroke-width", d => d.net === "lan" ? 3 : d.net === "wifi" ? 2.5 : d.net === "host" ? 1.5 : 2)
      .attr("stroke-opacity", d => linkStyle(d, off(d)).alpha)
      .attr("stroke-dasharray", d => { var st = linkStyle(d, off(d)); return st.dash ? st.dash.join(" ") : null; });
    lSel.select("title").remove();
    allL.append("title").text(d => {
      var a = byId[lsrc(d)], b = byId[ltgt(d)];
      var t = ((a && a.name) || lsrc(d)) + " ↔ " + ((b && b.name) || ltgt(d));
      if (d.lqi != null) t += " · LQI " + d.lqi;
      if (d.rssi != null) t += " · RSSI " + d.rssi + " dBm";
      if (d.band) t += " · " + d.band + " GHz";
      if (d.tech) t += " · " + d.tech;
      var mt = linkMetric(d); if (mt) t += "\n" + mt.tip;
      return t;
    });

    // ── Qualitäts-Badges in der Linienmitte ────────────────────────────────
    var bd = ld.filter(d => linkMetric(d));
    var bSel = this._bg.selectAll("g.badge").data(bd, d => d._key);
    bSel.exit().remove();
    var bEnt = bSel.enter().append("g").attr("class", "badge").attr("pointer-events", "none");
    bEnt.append("rect").attr("rx", 7).attr("height", 14).attr("y", -7)
      .attr("fill", "var(--card-background-color,#fff)").attr("stroke-width", 1.2);
    bEnt.append("circle").attr("r", 3).attr("cy", 0);
    bEnt.append("text").attr("dominant-baseline", "central").attr("font-size", "9.5px").attr("font-weight", "600")
      .attr("fill", "var(--primary-text-color)").style("user-select", "none");
    var allB = bEnt.merge(bSel);
    allB.each(function (d) {
      var m = linkMetric(d), w = m.text.length * 5.4 + 18, g = d3.select(this);
      g.select("rect").attr("x", -w / 2).attr("width", w).attr("stroke", (KEYS[linkKey(d)] || KEYS.host).color);
      g.select("circle").attr("cx", -w / 2 + 7).attr("fill", qualDot(m.q));
      g.select("text").attr("x", -w / 2 + 13).text(m.text);
    });
    allB.select("title").remove();
    this._allB = allB;

    // ── Knoten ───────────────────────────────────────────────────────────
    var nSel = this._ng.selectAll("g.node").data(nd, d => d.id);
    nSel.exit().remove();
    var nEnt = nSel.enter().append("g").attr("class", "node").style("cursor", "pointer")
      .call(d3.drag()
        .on("start", (ev, d) => { if (!ev.active) this._sim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
        .on("drag", (ev, d) => { d.fx = ev.x; d.fy = ev.y; })
        .on("end", (ev, d) => { if (!ev.active) this._sim.alphaTarget(0); if (d.role !== "master") { d.fx = null; d.fy = null; } }))
      .on("click", (ev, d) => { ev.stopPropagation(); this._click(d); })
      .on("mouseover", (ev, d) => { this._dim(d); this._showTip(ev, d); })
      .on("mousemove", ev => this._moveTip(ev))
      .on("mouseout", () => this._undim());
    nEnt.append("g").attr("class", "ring");
    nEnt.append("path").attr("class", "body");
    nEnt.append("text").attr("class", "icon").attr("text-anchor", "middle").attr("dominant-baseline", "central")
      .attr("pointer-events", "none").attr("fill", "#fff").style("font-weight", "600").style("user-select", "none");
    nEnt.append("text").attr("class", "lbl").attr("text-anchor", "middle").attr("pointer-events", "none")
      .attr("fill", "var(--primary-text-color)").style("font-size", "10px").style("user-select", "none");

    var allN = nEnt.merge(nSel);
    var search = this._search;
    allN.each(function (d) {
      var g = d3.select(this), r = nodeR(d);
      var shape = d3.symbol().type(nodeShape(d) === "diamond" ? d3.symbolDiamond : d3.symbolCircle).size(Math.PI * r * r * (nodeShape(d) === "diamond" ? 1.5 : 1))();
      g.select("path.body").attr("d", shape).attr("fill", nodeColor(d))
        .attr("fill-opacity", d.active ? 1 : 0.35)
        .attr("stroke", d.active ? "rgba(255,255,255,0.6)" : "#c62828")
        .attr("stroke-width", d.active ? 1.5 : 2)
        .attr("stroke-dasharray", d.active ? null : "3 2");
      // Ring: ein Segment je Netz (Multi-Standard-Geräte)
      var keys = nodeKeys(d).filter(function (k, i, a) { return a.indexOf(k) === i; });
      var ring = g.select("g.ring");
      ring.selectAll("*").remove();
      if (keys.length > 1 || (isHub(d) && keys.length >= 1)) {
        var arc = d3.arc().innerRadius(r + 2).outerRadius(r + 6);
        var step = 2 * Math.PI / keys.length, gap = keys.length > 1 ? 0.06 : 0;
        keys.forEach(function (k, i) {
          ring.append("path").attr("d", arc({ startAngle: i * step + gap, endAngle: (i + 1) * step - gap - (keys.length === 1 ? 0.0001 : 0) }))
            .attr("fill", (KEYS[k] || KEYS.host).color);
        });
      }
      g.select("text.icon").text(nodeIcon(d)).attr("font-size", r > 16 ? "13px" : "10px");
      var nm = d.name || d.id;
      g.select("text.lbl").attr("dy", r + 15 + (keys.length > 1 || isHub(d) ? 4 : 0))
        .text(nm.length > 20 ? nm.slice(0, 18) + "…" : nm)
        .style("font-weight", search && nm.toLowerCase().indexOf(search) >= 0 ? "700" : "400");
      g.attr("opacity", search && nm.toLowerCase().indexOf(search) < 0 ? 0.2 : 1);
    });

    // Nur die deduplizierten Links gehen in die Physik – für die übrigen
    // (parallele Bänder) Endpunkte selbst auflösen.
    ld.forEach(l => {
      if (typeof l.source !== "object") l.source = byId[l.source];
      if (typeof l.target !== "object") l.target = byId[l.target];
    });
    this._labelVis(); this._badgeVis();
    var self = this;
    // Geräte und Messwerte schrumpfen beim Hineinzoomen (Gegenskalierung), damit man tief hineinschauen kann
    this._tfN = d => "translate(" + (d.x || 0) + "," + (d.y || 0) + ") scale(" + nodeZoomScale(self._k) + ")";
    this._tfB = d => {
      var sx = d.source.x || 0, sy = d.source.y || 0, tx = d.target.x || 0, ty = d.target.y || 0;
      var dx = tx - sx, dy = ty - sy, len = Math.sqrt(dx * dx + dy * dy) || 1;
      var off = (d._bi - (d._bt - 1) / 2) * 15 * badgeZoomScale(self._k);
      return "translate(" + ((sx + tx) / 2 - dy / len * off) + "," + ((sy + ty) / 2 + dx / len * off) + ") scale(" + badgeZoomScale(self._k) + ")";
    };
    this._sim.on("tick", () => {
      allL.each(function (d) {
        var sx = d.source.x || 0, sy = d.source.y || 0, tx = d.target.x || 0, ty = d.target.y || 0;
        var dx = tx - sx, dy = ty - sy, len = Math.sqrt(dx * dx + dy * dy) || 1;
        var off = (d._bi - (d._bt - 1) / 2) * 5;
        var ox = -dy / len * off, oy = dx / len * off;
        d3.select(this).attr("x1", sx + ox).attr("y1", sy + oy).attr("x2", tx + ox).attr("y2", ty + oy);
      });
      allB.attr("transform", self._tfB);
      allN.attr("transform", self._tfN);
    });
    this._sim.on("end", () => {
      var pos = {};
      nd.forEach(n => { pos[n.id] = { x: n.x, y: n.y }; });
      this._pos = pos;
      if (!this._fitted) { this._fitted = true; this._fitNow(); }
    });
  }

  // ── Räumliche Karte (Etagen / Bereiche / 3D) ────────────────────────────
  _setMode(mode) {
    if (mode === this._mode) return;
    this._mode = mode;
    var q = id => this.querySelector(id);
    q("#mg").classList.toggle("on", mode === "graph");
    q("#mm").classList.toggle("on", mode === "map");
    q("#mb").style.display = mode === "map" ? "flex" : "none";
    var svg = this._svg ? this._svg.node() : null;
    if (svg) svg.style.display = mode === "map" ? "none" : "block";
    q("#bfit").style.display = "";
    if (mode === "map") {
      q("#mw").style.display = "block";
      this._hideTip();
      loadMapLibs().then(() => this._loadLayout()).then(() => {
        if (this._mode !== "map") return;
        if (!this._map) this._map = new window.FmvMap(q("#mw"), this._mapCallbacks());
        this._map.start(); this._map.resize();
        this._renderMap(true);
      }).catch(err => this._showError("Karte konnte nicht geladen werden: " + (err && err.message || err)));
    } else {
      q("#mw").style.display = "none";
      if (this._map) this._map.stop();
      this._render();
    }
  }

  _loadLayout() {
    if (this._layout) return Promise.resolve();
    return this._hass.connection.sendMessagePromise({ type: "fritz_mesh_viz/get_layout" })
      .then(l => { this._layout = l || { rooms: {}, nodes: {} }; })
      .catch(() => { this._layout = { rooms: {}, nodes: {} }; });
  }

  _saveLayout(layout) {
    this._layout = layout;
    this._hass.connection.sendMessagePromise({ type: "fritz_mesh_viz/set_layout", layout: layout })
      .then(() => this._status2("Layout gespeichert"))
      .catch(err => this._status2("Speichern fehlgeschlagen: " + ((err && (err.message || err.code)) || err)));
  }
  _status2(t) { var el = this.querySelector("#lu"); if (el) el.textContent = t; }

  _mapCallbacks() {
    var self = this;
    return {
      keys: n => nodeKeys(n),
      color: nodeColor, icon: nodeIcon, radius: nodeR,
      isHub: isHub, shape: nodeShape,
      keyColor: k => (KEYS[k] || KEYS.host).color,
      linkKey: linkKey, linkAlpha: linkAlpha, linkStyle: linkStyle, offlineLink: l => {
        if (this._inactFor !== this._data) { this._inactFor = this._data; this._inact = {}; (this._data.nodes || []).forEach(n => { if (n.active === false) this._inact[n.id] = 1; }); }
        return !!(this._inact[lsrc(l)] || this._inact[ltgt(l)]);
      }, metric: linkMetric, dotColor: qualDot,
      showBadges: function () { return self._f.badges !== false; },
      onHover: (ev, d) => self._showTip(ev, d),
      onOut: () => self._hideTip(),
      onClick: d => self._click(d),
      onSelect: d => self._selectNode(d),
      onNotice: t => self._status2(t),
      onView: az => { var c = self.querySelector("#cmpa"); if (c) c.style.transform = "rotate(" + az + "deg)"; },
      onGeo: t => { self._attrGeo = t; self._attrRefresh(); },
      onChange: layout => { self._saveLayout(layout); if (self.querySelector("#dl").style.display === "flex") self._renderDevList(); }
    };
  }

  _renderMap(fresh) {
    if (!this._data || !this._map || this._map._drag) return;
    var vis = this._visible();
    var lo = this.querySelector("#lo");
    if (!vis.nodes.length) { this._showError(this._search ? "Keine Treffer für „" + this._search + "“" : "Keine Geräte gefunden"); return; }
    if (lo) lo.style.display = "none";
    this._updateStatus(vis);
    var cfg = (this._hass && this._hass.config) || {};
    if (typeof cfg.latitude === "number" && typeof cfg.longitude === "number") this._map.setDefaultGeo(cfg.latitude, cfg.longitude);
    if (this._layout && this._layout.geo && this._layout.geo.style !== "off") this._geoOk = true;   // einmal bestätigt
    this._map.setData({ nodes: vis.nodes, links: vis.links, floors: this._data.floors || [], areas: this._data.areas || [] },
      this._layout, !fresh);
    this._geoButton(); this._h3dButton();
    var sel = this.querySelector("#mf");
    var cur = this._floorSel;
    var opts = '<option value="all">Alle Etagen</option>' + this._map.floorList().map(f =>
      '<option value="' + esc(f.key) + '">' + esc(f.name) + "</option>").join("");
    sel.innerHTML = opts;
    sel.value = this._map.floorList().some(f => f.key === cur) ? cur : "all";
    this._floorSel = sel.value;
    this._map.setFloor(this._floorSel);
    this._map.setView(this._view);
    this._map.setEdit(this._edit);
    this._map.setTool(this._tool || "move");
    var gap = this.querySelector("#mgap"); if (gap && this._layout && this._layout.gap) gap.value = this._layout.gap;
    this._osmInfo();
    if (this._edit && this.querySelector("#dl").style.display === "flex") this._renderDevList();
  }

  _selectNode(d) {
    var box = this.querySelector("#sel"); if (!box) return;
    var fl = this._map.floorList();
    var cur = this._map.pos[d.id] ? this._map.pos[d.id].floor : "";
    box.innerHTML = "<b>" + esc(d.name || d.id) + '</b><div class="sr">Etage: <select id="sf">' +
      fl.map(f => '<option value="' + esc(f.key) + '"' + (f.key === cur ? " selected" : "") + ">" + esc(f.name) + "</option>").join("") +
      '</select></div><div class="sr"><button class="tbb2" id="sr">Position zurücksetzen</button> <button class="tbb2" id="sc">Schließen</button></div>';
    box.style.display = "block";
    box.querySelector("#sf").addEventListener("change", e => { this._map.setNodeFloor(d.id, e.target.value); });
    box.querySelector("#sr").addEventListener("click", () => { this._map.resetNode(d.id); box.style.display = "none"; });
    box.querySelector("#sc").addEventListener("click", () => { box.style.display = "none"; });
  }

  _hint() {
    var el = this.querySelector("#mhint"); if (!el) return;
    el.textContent = !this._edit ? "Ziehen = drehen, Rechtsklick = verschieben, Mausrad = zoomen"
      : this._tool === "wall" ? "Wand: Klick setzt Punkte (Raster 0,25 m), Doppelklick oder Esc beendet · Etage muss gewählt sein"
      : this._tool === "erase" ? "Wand anklicken zum Löschen"
      : "Gerät/Raum ziehen · gelber Griff = Raum skalieren · blauer Griff = Etage skalieren · Etagenfläche ziehen = Etage verschieben";
  }

  _attrRefresh() {
    var el = this.querySelector("#attr"); if (!el) return;
    var parts = [];
    if (this._attrOsm) parts.push("Gebäudeumriss © OpenStreetMap-Mitwirkende (ODbL)");
    if (this._attrGeo) parts.push(this._attrGeo);
    el.textContent = parts.join(" · ");
    el.style.display = parts.length ? "block" : "none";
  }

  _h3dButton() {
    var b = this.querySelector("#mh3d"); if (!b || !this._map) return;
    var on = this._map.house();
    b.classList.toggle("on", on);
    this._floorEdit();
    var gs = this.querySelector("#mgap"); if (gs && this._map.gap) gs.value = this._map.gap;
    var r = this.querySelector("#mrot"); if (r) { r.value = this._map.getRot(); var rv = this.querySelector("#mrotv"); if (rv) rv.textContent = r.value + "°"; }
    var c = this.querySelector("#cmp"); if (c) c.style.display = "block";
  }

  // Ebenen-Eigenschaften (Höhe, Geschosshöhe, Polygon) – nur im Bearbeiten-Modus mit gewählter Etage
  _floorEdit() {
    var box = this.querySelector("#mfe"); if (!box || !this._map) return;
    var key = this._floorSel, p = key && key !== "all" ? this._map.floorProps(key) : null;
    box.style.display = this._edit && p ? "flex" : "none";
    if (!p) return;
    var q = id => this.querySelector(id);
    if (document.activeElement !== q("#mfelev")) q("#mfelev").value = Math.round(p.elev * 100) / 100;
    if (document.activeElement !== q("#mfeh")) q("#mfeh").value = p.h;
    q("#mfpoly").classList.toggle("on", p.poly);
    q("#mfrect").style.display = p.poly ? "" : "none";
    q("#mfpoly").textContent = p.poly ? "Eckpunkte aktiv" : "In Polygon umwandeln";
  }

  _geoButton() {
    var b = this.querySelector("#mgeo"); if (!b || !this._map) return;
    var st = this._map.geoStyle();
    b.textContent = "Karte: " + (st === "osm" ? "Straße" : st === "sat" ? "Satellit" : "aus");
    b.classList.toggle("on", st !== "off");
  }

  _geoCycle() {
    if (!this._map) return;
    var cur = this._map.geoStyle(), next = cur === "off" ? "osm" : cur === "osm" ? "sat" : "off";
    if (cur === "off" && !this._geoOk) {
      if (!window.confirm("Für die Hintergrundkarte lädt dein Browser Kartenkacheln von tile.openstreetmap.org bzw. server.arcgisonline.com (Satellit) für die Umgebung deines in Home Assistant eingestellten Standorts. Dabei erfährt der Kartendienst ungefähr, wo du wohnst.\n\nFortfahren?")) return;
      this._geoOk = true;
    }
    if (!this._map.setGeoStyle(next)) { this._status2("In Home Assistant ist kein Standort konfiguriert."); return; }
    this._geoButton(); this._h3dButton();
  }

  _osmInfo() {
    var q = id => this.querySelector(id), inf = this._map && this._map.buildingInfo();
    this._attrOsm = !!inf; this._attrRefresh();
    q("#mosmx").style.display = inf ? "" : "none";
    q("#mosm").textContent = inf ? "OSM-Umriss neu laden" : "OSM-Umriss laden";
    if (inf) this._status2("Gebäude" + (inf.name ? " " + inf.name : "") + ": " + inf.w.toFixed(1) + " × " + inf.d.toFixed(1) + " m, " +
      Math.round(inf.area) + " m²" + (inf.levels ? ", " + inf.levels + " Geschosse (OSM)" : ""));
  }

  _loadOsm() {
    var cfg = (this._hass && this._hass.config) || {}, lat = cfg.latitude, lon = cfg.longitude;
    if (typeof lat !== "number" || typeof lon !== "number") { this._status2("In Home Assistant ist kein Standort konfiguriert."); return; }
    if (!window.confirm("Für den Gebäudeumriss werden die Koordinaten deines Zuhauses (aus Home Assistant) einmalig an den OpenStreetMap-Dienst overpass-api.de gesendet.\n\nFortfahren?")) return;
    var query = "[out:json][timeout:25];(way[\"building\"](around:150," + lat + "," + lon + ");relation[\"building\"](around:150," + lat + "," + lon + "););out geom tags;";
    var urls = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
    this._status2("Lade Gebäudeumriss von OpenStreetMap…");
    var tryNext = i => {
      if (i >= urls.length) { this._status2("OSM nicht erreichbar – Internetzugang des Browsers prüfen."); return Promise.resolve(); }
      var ctl = window.AbortController ? new AbortController() : null, t = setTimeout(() => { if (ctl) ctl.abort(); }, 30000);
      return fetch(urls[i], { method: "POST", body: "data=" + encodeURIComponent(query), headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: ctl ? ctl.signal : undefined })
        .then(r => { clearTimeout(t); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(j => {
          var res = window.FmvMap.parseOsm(j, lat, lon);
          if (!res.building) { this._status2("Kein Gebäude am HA-Standort gefunden (" + res.found + " Gebäude in der Nähe). Standort in HA prüfen."); return; }
          this._map.setBuilding(res.building, res.context, res.geo, res.context_h);
          this._osmInfo();
        })
        .catch(() => { clearTimeout(t); return tryNext(i + 1); });
    };
    tryNext(0);
  }

  _renderDevList() {
    var box = this.querySelector("#dll"); if (!box || !this._map) return;
    var q = (this.querySelector("#dls").value || "").trim().toLowerCase();
    var placed = {}; this._map.placedIds().forEach(id => { placed[id] = 1; });
    var vis = this._visible().nodes.filter(n => !q || (n.name || n.id).toLowerCase().indexOf(q) >= 0);
    vis.sort((a, b) => (placed[a.id] ? 1 : 0) - (placed[b.id] ? 1 : 0) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
    var html = "", lastPlaced = null, count = 0;
    vis.forEach(n => {
      if (count++ > 400) return;
      var pl = !!placed[n.id];
      if (pl !== lastPlaced) { html += '<div class="dh">' + (pl ? "Platziert" : "Noch nicht platziert (ziehen)") + "</div>"; lastPlaced = pl; }
      html += '<div class="di" draggable="true" data-id="' + esc(n.id) + '"><span class="dd" style="background:' + nodeColor(n) + '"></span><span class="dn">' + esc(n.name || n.id) + '</span><span class="dp">' + esc(n.area || "") + "</span></div>";
    });
    box.innerHTML = html || '<div class="dh">Keine Geräte</div>';
    box.querySelectorAll(".di").forEach(el => el.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", el.getAttribute("data-id")); e.dataTransfer.effectAllowed = "move"; }));
  }

  _zhaScan() {
    this._hass.callWS({ type: "zha/topology/update" })
      .then(() => this._status2("ZHA-Topologie wird aktualisiert – in ca. 1 Minute neu laden"))
      .catch(err => this._status2("ZHA-Scan nicht möglich: " + ((err && (err.message || err.code)) || err)));
  }

  _labelVis() {
    if (!this._ng) return;
    var k = this._savedT ? this._savedT.k : 1, many = this._nd.length > 40;
    this._ng.selectAll("text.lbl").attr("display", d =>
      (!many || k >= 0.9 || isHub(d)) ? null : "none");
  }

  _badgeVis() {
    if (!this._bg) return;
    var k = this._savedT ? this._savedT.k : 1, n = this._ld ? this._ld.length : 0;
    var show = this._f.badges !== false && k >= 0.55 && (n <= 120 || k >= 0.9);
    this._bg.attr("display", show ? null : "none");
  }

  _showSkipped() {
    var rows = (this._data.skipped || []).map(d => "<tr><td>" + esc(d.name) + "</td><td>" + esc(d.integration) + "</td><td>" + esc([d.manufacturer, d.model].filter(Boolean).join(" ")) + "</td><td>" + esc(d.reason) + "</td></tr>").join("");
    var old = this.querySelector("#skd"); if (old) old.remove();
    var el = document.createElement("div"); el.id = "skd";
    el.style.cssText = "position:fixed;inset:6% 8%;z-index:60;background:var(--card-background-color,#fff);color:var(--primary-text-color);border:1px solid var(--divider-color,#ccc);border-radius:10px;box-shadow:0 6px 30px rgba(0,0,0,.35);padding:14px 18px;overflow:auto;font-size:13px";
    el.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b>Nicht dargestellte HA-Geräte (' + (this._data.skipped || []).length + ')</b><button class="chip" id="skx">Schließen</button></div>'
      + '<div style="color:var(--secondary-text-color);margin-bottom:8px">Diese Geräte kennt Home Assistant, aber es gibt keine Netzwerkangabe (MAC/IP/Verbindungsart), mit der sie einer Verbindung zugeordnet werden könnten.</div>'
      + '<table style="border-collapse:collapse;width:100%"><thead><tr style="text-align:left"><th>Gerät</th><th>Integration</th><th>Hersteller / Modell</th><th>Grund</th></tr></thead><tbody>' + rows + "</tbody></table>"
      + '<style>#skd td,#skd th{padding:4px 8px;border-bottom:1px solid var(--divider-color,#eee);vertical-align:top}</style>';
    this.appendChild(el);
    el.querySelector("#skx").onclick = () => el.remove();
  }

  _updateStatus(vis) {
    var all = this._data.nodes || [];
    var src = this._data.sources || {};
    var names = { fritz: "Fritz!Box", zha: "Zigbee", bluetooth: "Bluetooth", matter: "Matter" };
    var parts = Object.keys(names).filter(k => src[k]).map(k => {
      var bad = String(src[k]).indexOf("Fehler") === 0;
      return '<span class="src' + (bad ? " bad" : "") + '" title="' + esc(src[k]) + '">' + names[k] + ": " + esc(src[k]) + "</span>";
    });
    var zb = this.querySelector("#zscan");
    if (zb) zb.style.display = (src.zha && String(src.zha).indexOf("nicht") !== 0 && String(src.zha).indexOf("Fehler") !== 0) ? "" : "none";
    var el = this.querySelector("#st");
    var sk = (this._data.skipped || []).length;
    var lg = '<svg width="92" height="10" style="vertical-align:middle" title="Linienstil"><line x1="0" y1="5" x2="22" y2="5" stroke="#888" stroke-width="2.5"/><line x1="30" y1="5" x2="56" y2="5" stroke="#888" stroke-width="2" stroke-dasharray="10 6"/><line x1="64" y1="5" x2="92" y2="5" stroke="#888" stroke-width="2" stroke-dasharray="2 4" opacity=".5"/></svg>';
    if (el) el.innerHTML = vis.nodes.length + " von " + all.length + " Knoten · " + vis.links.length + " Verbindungen &nbsp; " + parts.join(" ")
      + ' &nbsp; <span title="Durchgezogen = Kabel · lang gestrichelt = Funk · kurz gepunktet/blass = offline oder unbekannt">' + lg + "</span>"
      + (sk ? ' &nbsp; <a href="#" id="skp" style="color:var(--primary-color)" title="HA-Geräte, die keiner Verbindung zugeordnet werden konnten – mit Begründung">' + sk + " nicht dargestellt</a>" : "");
    var sl = this.querySelector("#skp");
    if (sl) sl.onclick = ev => { ev.preventDefault(); this._showSkipped(); };
  }

  _dim(hov) {
    var conn = {}; conn[hov.id] = true;
    this._ld.forEach(l => {
      if (lsrc(l) === hov.id) conn[ltgt(l)] = true;
      if (ltgt(l) === hov.id) conn[lsrc(l)] = true;
    });
    this._ng.selectAll("g.node").attr("opacity", d => conn[d.id] ? 1 : DIM);
    this._lg.selectAll("line").attr("opacity", d => (lsrc(d) === hov.id || ltgt(d) === hov.id) ? 1 : DIM);
    if (this._bg) this._bg.selectAll("g.badge").attr("opacity", d => (lsrc(d) === hov.id || ltgt(d) === hov.id) ? 1 : DIM);
  }
  _undim() {
    this._hideTip();
    var s = this._search;
    if (this._ng) this._ng.selectAll("g.node").attr("opacity", d =>
      s && (d.name || d.id).toLowerCase().indexOf(s) < 0 ? 0.2 : 1);
    if (this._lg) this._lg.selectAll("line").attr("opacity", 1);
    if (this._bg) this._bg.selectAll("g.badge").attr("opacity", 1);
  }

  _navigate(url) {
    window.history.pushState(null, "", url);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  }

  _click(d) {
    if (d.ha_device_id) { this._navigate("/config/devices/device/" + d.ha_device_id); return; }
    var q = d.ip || d.name || d.id;
    this._navigate("/config/devices/dashboard?search=" + encodeURIComponent(q));
  }

  // Verbindungen eines Knotens: je Netz Anzahl + die stärksten Partner (wie die HA-Tooltips für Nachbarn/Scanner)
  _neighbors(d) {
    var byId = this._byId || {};
    if (!this._byId) { this._byId = {}; ((this._data && this._data.nodes) || []).forEach(n => { this._byId[n.id] = n; }); byId = this._byId; }
    var out = [];
    ((this._data && this._data.links) || []).forEach(l => {
      var a = lsrc(l), b = ltgt(l);
      if (a !== d.id && b !== d.id) return;
      var o = byId[a === d.id ? b : a]; if (!o || l.net === "host" && l.assumed) return;
      out.push({ name: o.name || o.id, net: linkKey(l), l: l, q: l.lqi != null ? l.lqi / 255 : l.rssi != null ? (l.rssi + 100) / 60 : 0.5 });
    });
    out.sort((x, y) => y.q - x.q);
    return out;
  }

  _showTip(ev, d) {
    var tt = this.querySelector("#tt"); if (!tt) return;
    var row = (l, v) => '<div class="tr"><span class="tl">' + l + '</span><span class="tv">' + v + "</span></div>";
    var sec = t => '<div class="ts">' + t + "</div>";
    var det = d.details || {};
    var h = '<div class="tn">' + esc(d.name || d.id) + "</div>";
    var nets = nodeKeys(d).map(k =>
      '<span class="nb" style="background:' + (KEYS[k] || KEYS.host).color + '">' + esc((KEYS[k] || KEYS.host).label) + "</span>").join("");
    if ((d.networks || []).indexOf("matter") >= 0) nets += '<span class="nb" style="background:#43a047">Matter</span>';
    var subs = (d.sub_roles || []).map(r => SUB_NAMES[r]).filter(Boolean);
    h += sec("Ger&auml;t");
    h += row("Typ", esc(ROLE_NAMES[d.role] || d.role) + (subs.length ? "<br><span style='font-weight:400'>+ " + esc(subs.join(", ")) + "</span>" : ""));
    if (nets) h += row("Netze", nets);
    h += row("Status", d.active ? '<span style="color:#2e7d32">&#9679; verbunden</span>' : '<span style="color:#c62828">&#9679; getrennt / nicht verf&uuml;gbar</span>');
    if (det.ha_name && det.ha_name !== d.name) h += row("In HA", esc(det.ha_name));
    if (det.floor || d.area) h += row("Ort", esc([det.floor, d.area].filter(Boolean).join(" › ")));
    if (d.manufacturer) h += row("Hersteller", esc(d.manufacturer));
    if (d.model) h += row("Modell", esc(d.model));
    if (det.firmware) h += row("Firmware", esc(det.firmware));
    if (det.hw_version) h += row("Hardware", esc(det.hw_version));
    if (det.integrations) h += row("Integration", esc(det.integrations));
    if (det.via) h += row("&Uuml;ber Ger&auml;t", esc(det.via));
    if (d.ip) h += row("IP", esc(d.ip));
    if (d.mac) h += row("MAC", "<code>" + esc(d.mac) + "</code>");
    // Zigbee
    if (det.ieee) {
      h += sec("Zigbee");
      h += row("IEEE", "<code>" + esc(det.ieee) + "</code>");
      if (det.nwk) h += row("NWK", "<code>" + esc(det.nwk) + "</code>");
      if (det.power_source) h += row("Strom", esc(det.power_source));
      if (d.lqi != null) h += row("LQI", esc(d.lqi) + " / 255");
      if (d.rssi != null) h += row("RSSI", esc(d.rssi) + " dBm");
    }
    // Bluetooth
    if (det.bt_scanner || det.heard_by || det.ble_name !== undefined) {
      h += sec("Bluetooth");
      if (det.ble_role) h += row("Rolle", esc(det.ble_role));
      if (det.bt_source) h += row("Adresse", "<code>" + esc(det.bt_source) + "</code>");
      if (det.bt_adapter) h += row("Adapter", esc(det.bt_adapter));
      if (det.scan_mode) h += row("Scan-Modus", esc(det.scan_mode));
      if (det.ble_heard != null) h += row("H&ouml;rt Ger&auml;te", esc(det.ble_heard));
      if (det.connectable != null) h += row("Verbindbar", det.connectable ? "ja" : "nein (nur Advertising)");
      if (det.ble_companies) h += row("BLE-Hersteller", esc(det.ble_companies));
      if (d.rssi != null && !det.ieee) h += row("Bester RSSI", esc(d.rssi) + " dBm");
      if (det.last_seen_s != null) h += row("Zuletzt gesehen", det.last_seen_s < 90 ? "vor " + det.last_seen_s + " s" : "vor " + Math.round(det.last_seen_s / 60) + " min");
      (det.heard_by || []).slice(0, 4).forEach(hb => { h += row("&#8627; " + esc(hb.scanner), hb.rssi != null ? esc(hb.rssi) + " dBm" : "&ndash;"); });
    }
    // Thread / Matter
    if (det.thread_role || det.matter_node_id != null) {
      h += sec("Thread / Matter");
      if (det.thread_role) h += row("Thread-Rolle", esc(det.thread_role));
      if (det.matter_node_id != null) h += row("Matter-Node", esc(det.matter_node_id) + " (" + esc(det.matter_network || "?") + ")");
      if (det.bridge) h += row("Bridge", "ja");
      if (det.thread_network) h += row("Netzwerk", esc(det.thread_network));
      if (det.thread_version) h += row("Thread-Version", esc(det.thread_version));
      if (det.thread_ext) h += row("Ext-Adresse", "<code>" + esc(det.thread_ext) + "</code>");
      if (det.thread_rloc16) h += row("RLOC16", "<code>" + esc(det.thread_rloc16) + "</code>");
      if (det.thread_channel != null) h += row("Kanal", esc(det.thread_channel));
      if (det.mdns_host) h += row("mDNS-Host", esc(det.mdns_host));
    }
    if (det.hint) h += row("Hinweis", esc(det.hint));
    if (det.merged && det.merged.length) h += row("Zusammengef&uuml;hrt", det.merged.map(esc).join("<br>"));
    if (d.active && d.all_bands && d.all_bands.length) {
      h += sec("WLAN / LAN");
      d.all_bands.forEach(b => {
        var k = b.band === "LAN" ? "LAN" : wifiKey(b.band);
        h += '<div class="tr"><span class="tl" style="color:' + KEYS[k].color + '">&#9679; ' + esc(b.desc || b.band) + "</span>"
          + '<span class="tv">&#8595;' + b.speed_rx + " &#8593;" + b.speed_tx + " Mbit/s</span></div>";
      });
    }
    var nb = this._neighbors(d);
    if (nb.length) {
      h += sec("Verbindungen (" + nb.length + ")");
      nb.slice(0, 6).forEach(x => {
        var q = [];
        if (x.l.lqi != null) q.push("LQI " + x.l.lqi);
        if (x.l.rssi != null) q.push(x.l.rssi + " dBm");
        if (x.l.band) q.push(x.l.band === "LAN" ? "LAN" : x.l.band + " GHz");
        h += '<div class="tr"><span class="tl" style="color:' + (KEYS[x.net] || KEYS.host).color + ';overflow:hidden;text-overflow:ellipsis;max-width:150px">&#9679; ' + esc(x.name) + "</span>"
          + '<span class="tv">' + esc(q.join(" · ") || (KEYS[x.net] || KEYS.host).label) + "</span></div>";
      });
      if (nb.length > 6) h += row("&hellip;", "+" + (nb.length - 6) + " weitere");
    }
    h += '<div class="tk">' + (d.ha_device_id ? "Klicken &#8594; Ger&auml;t in Home Assistant &ouml;ffnen" : "Klicken &#8594; in Home Assistant suchen") + "</div>";
    tt.innerHTML = h;
    tt.style.display = "block";
    this._moveTip(ev);
  }
  _moveTip(ev) {
    var tt = this.querySelector("#tt"); if (!tt) return;
    var r = this.querySelector("#gw").getBoundingClientRect();
    var x = ev.clientX - r.left + 16, y = ev.clientY - r.top - 10;
    if (x + 310 > r.width) x = Math.max(4, ev.clientX - r.left - 320);
    if (y + tt.offsetHeight > r.height) y = Math.max(4, r.height - tt.offsetHeight - 4);
    tt.style.left = x + "px"; tt.style.top = y + "px";
  }
  _hideTip() { var tt = this.querySelector("#tt"); if (tt) tt.style.display = "none"; }

  _fitNow() {
    if (this._mode === "map" && this._map) { this._map.fit(); return; }
    if (!this._g || !this._svg) return;
    var w = this.querySelector("#gw");
    var W = w.clientWidth, H = w.clientHeight;
    try {
      var b = this._g.node().getBBox();
      if (!b.width || !b.height || !W || !H) return;
      var s = Math.min(2, 0.9 / Math.max(b.width / W, b.height / H));
      var t = d3.zoomIdentity.translate(W / 2 - s * (b.x + b.width / 2), H / 2 - s * (b.y + b.height / 2)).scale(s);
      this._svg.transition().duration(500).call(this._zoom.transform, t);
    } catch (e) { /* noch nicht gerendert */ }
  }

  _bindCtrl() {
    var q = id => this.querySelector(id);
    var on = (id, fn) => { var el = q(id); if (el) el.addEventListener("click", fn); };
    on("#br", () => this._fetch());
    on("#bfit", () => this._fitNow());
    on("#menu", () => this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true })));
    var chip = (id, key) => {
      var el = q(id); if (!el) return;
      el.classList.toggle("on", !!this._f[key]);
      el.addEventListener("click", () => {
        this._f[key] = !this._f[key];
        if (key === "2.4") this._f.unknown = this._f[key];
        el.classList.toggle("on", this._f[key]);
        this._saveFilters();
        this._render();
      });
    };
    chip("#ca", "activeOnly");
    chip("#cu", "unknownBle");
    CHIPS.forEach(k => chip("#c-" + k.replace(".", ""), k));
    on("#mg", () => this._setMode("graph"));
    on("#mm", () => this._setMode("map"));
    on("#cq", () => {
      this._f.badges = !this._f.badges; q("#cq").classList.toggle("on", this._f.badges);
      this._badgeVis(); if (this._map) this._map.setBadges(this._f.badges);
      this._saveFilters(); this._render();
    });
    if (q("#cq")) q("#cq").classList.toggle("on", this._f.badges !== false);
    on("#cd", () => {
      this._f.sigdist = this._f.sigdist === false; q("#cd").classList.toggle("on", this._f.sigdist !== false); this._saveFilters();
      this._render();
    });
    q("#cd").classList.toggle("on", this._f.sigdist !== false);
    on("#cr", () => {
      this._f.radial = !this._f.radial; q("#cr").classList.toggle("on", this._f.radial); this._saveFilters();
      this._fitted = false; this._render();
    });
    q("#cr").classList.toggle("on", !!this._f.radial);
    on("#cg", () => { this._f.group = this._f.group === false; q("#cg").classList.toggle("on", this._f.group !== false); this._saveFilters(); this._fitted = false; this._render(); });
    q("#cg").classList.toggle("on", this._f.group !== false);
    on("#czn", () => { this._f.zbnb = !this._f.zbnb; q("#czn").classList.toggle("on", !!this._f.zbnb); this._saveFilters(); this._render(); });
    q("#czn").classList.toggle("on", !!this._f.zbnb);
    on("#mv", () => {
      this._view = this._view === "3d" ? "top" : "3d";
      q("#mv").textContent = this._view === "3d" ? "Draufsicht" : "3D-Ansicht";
      if (this._map) this._map.setView(this._view);
    });
    var mf = q("#mf");
    if (mf) mf.addEventListener("change", () => { this._floorSel = mf.value; if (this._map) this._map.setFloor(mf.value); this._floorEdit(); });
    var admin = !(this._hass && this._hass.user && this._hass.user.is_admin === false);
    on("#me", () => {
      this._edit = !this._edit;
      q("#me").classList.toggle("on", this._edit);
      q("#mtools").style.display = this._edit ? "flex" : "none";
      q("#sel").style.display = "none";
      if (!this._edit) { q("#dl").style.display = "none"; q("#mdl").classList.remove("on"); }
      if (this._map) this._map.setEdit(this._edit);
      this._floorEdit();
      if (this._edit && this._view !== "top") { this._view = "top"; q("#mv").textContent = "3D-Ansicht"; if (this._map) this._map.setView("top"); }
      this._hint();
    });
    if (!admin && q("#me")) q("#me").style.display = "none";
    ["move", "wall", "erase"].forEach(t => on("#t-" + t, () => {
      this._tool = t;
      ["move", "wall", "erase"].forEach(x => q("#t-" + x).classList.toggle("on", x === t));
      if (this._map) this._map.setTool(t);
      this._hint();
    }));
    var gap = q("#mgap");
    if (gap) gap.addEventListener("change", () => { if (this._map) this._map.setGap(parseFloat(gap.value)); });
    on("#mdl", () => {
      var dl = q("#dl"), open = dl.style.display !== "flex";
      dl.style.display = open ? "flex" : "none"; q("#mdl").classList.toggle("on", open);
      if (open) this._renderDevList();
    });
    var dls = q("#dls");
    if (dls) dls.addEventListener("input", () => this._renderDevList());
    on("#mosm", () => this._loadOsm());
    on("#mgeo", () => this._geoCycle());
    on("#mh3d", () => { if (this._map) { this._map.setHouse(!this._map.house()); this._h3dButton(); } });
    var fk = () => this._floorSel;
    var num = (id, k) => { var e = q(id); if (e) e.addEventListener("change", () => { var v = parseFloat(String(e.value).replace(",", ".")); if (this._map && isFinite(v) && fk() && fk() !== "all") { var o = {}; o[k] = v; this._map.setFloorProps(fk(), o); this._floorEdit(); } }); };
    num("#mfelev", "elev"); num("#mfeh", "h");
    on("#mfpoly", () => { if (this._map && fk() !== "all") { this._map.floorToPolygon(fk()); this._floorEdit(); this._hint(); } });
    on("#mfrect", () => { if (this._map && fk() !== "all") { this._map.floorToRect(fk()); this._floorEdit(); } });
    on("#mfreal", () => { if (this._map) { this._map.autoHeights(); this._floorEdit(); this._status2("Ebenen auf reale Höhen gesetzt (Erdgeschoss = 0 m, Keller darunter)"); } });
    var rot = q("#mrot");
    if (rot) {
      var rv = () => { q("#mrotv").textContent = rot.value + "°"; };
      rot.addEventListener("input", () => { if (this._map) this._map.setRot(parseFloat(rot.value), false); rv(); });
      rot.addEventListener("change", () => { if (this._map) this._map.setRot(parseFloat(rot.value), true); rv(); });
      on("#mrot0", () => { rot.value = 0; if (this._map) this._map.setRot(0, true); rv(); });
    }
    on("#mhasync", () => { if (this._map) { var n = this._map.syncFromHa(); this._status2(n + " Geräte folgen wieder ihrem Home-Assistant-Bereich"); this._renderDevList(); } });
    on("#mosmx", () => { if (this._map && window.confirm("OSM-Umriss und Umgebung entfernen?")) { this._map.clearBuilding(); this._osmInfo(); } });
    on("#mrst", () => { if (window.confirm("Räume, Etagen, Wände und Geräte-Positionen zurücksetzen? (OSM-Umriss bleibt)") && this._map) this._map.resetLayout(); });
    var mw = q("#mw");
    if (mw) {
      mw.addEventListener("dragover", e => { if (this._edit) e.preventDefault(); });
      mw.addEventListener("drop", e => {
        e.preventDefault();
        var id = e.dataTransfer && e.dataTransfer.getData("text/plain");
        if (id && this._map && !this._map.dropNode(id, e.clientX, e.clientY)) this._status2("Bitte auf eine Etage ablegen");
        else this._renderDevList();
      });
    }
    on("#zscan", () => this._zhaScan());
    var s = q("#search");
    if (s) s.addEventListener("input", () => { this._search = s.value.trim().toLowerCase(); this._render(); if (this._mode === "graph") setTimeout(() => this._fitNow(), 700); else if (this._map) setTimeout(() => this._map.fit(), 50); });
  }

  _status(t) { var el = this.querySelector("#st"); if (el) el.textContent = t; }

  _tpl() {
    var chips = CHIPS.map(k => '<button class="chip" id="c-' + k.replace(".", "") + '"><span class="cd" style="background:' + KEYS[k].color + '"></span>' + KEYS[k].label + "</button>").join("");
    return `<style>
.pr{display:flex;flex-direction:column;height:100%;font-family:var(--paper-font-body1_-_font-family,Roboto,sans-serif);background:var(--primary-background-color);color:var(--primary-text-color);overflow:hidden}
.tb{display:flex;align-items:center;gap:8px;padding:0 12px;height:56px;background:var(--app-header-background-color,var(--primary-color));color:var(--app-header-text-color,#fff);flex-shrink:0;z-index:10;border-bottom:var(--app-header-border-bottom,none)}
.tt2{flex:1;font-size:20px;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tbb{background:rgba(255,255,255,.15);border:none;border-radius:4px;color:inherit;padding:6px 10px;cursor:pointer;font-size:13px;display:flex;align-items:center;gap:5px}
.tbb:hover{background:rgba(255,255,255,.28)}
#menu{display:none;background:none;padding:8px}
.narrow .tbb .bl{display:none}
.narrow #search{margin-left:0;flex:1}
.fb{display:flex;align-items:center;gap:6px;padding:7px 12px;background:var(--card-background-color);border-bottom:1px solid var(--divider-color,#e0e0e0);flex-shrink:0;flex-wrap:wrap}
.chip{display:flex;align-items:center;gap:5px;padding:4px 10px;border-radius:16px;border:1px solid var(--divider-color,#e0e0e0);font-size:12px;cursor:pointer;background:transparent;color:var(--primary-text-color);opacity:.55}
.chip.on{opacity:1;background:var(--secondary-background-color,rgba(0,0,0,.06));border-color:var(--primary-color)}
.cd{width:9px;height:9px;border-radius:50%}
.sep{width:1px;height:20px;background:var(--divider-color,#e0e0e0);margin:0 4px}
#search{margin-left:auto;padding:5px 10px;border-radius:16px;border:1px solid var(--divider-color,#e0e0e0);background:var(--primary-background-color);color:var(--primary-text-color);font-size:12px;min-width:120px;width:230px}
#gw{flex:1;min-height:200px;position:relative;overflow:hidden;background:var(--primary-background-color)}
#lo{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:15px;color:var(--secondary-text-color);z-index:5;padding:20px;text-align:center}
#tt{position:absolute;display:none;background:var(--card-background-color,#fff);border:1px solid var(--divider-color,#ddd);border-radius:8px;pointer-events:none;box-shadow:0 4px 20px rgba(0,0,0,.2);width:300px;z-index:50;overflow:hidden;font-size:12.5px;line-height:1.5}
.tn{padding:10px 12px 6px;font-size:15px;font-weight:600;border-bottom:1px solid var(--divider-color,#eee);word-break:break-word}
.ts{padding:5px 12px 3px;font-size:10px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--secondary-text-color);border-top:1px solid var(--divider-color,#eee)}
.tr{display:flex;justify-content:space-between;align-items:center;padding:3px 12px;gap:8px}
.tl{color:var(--secondary-text-color);font-size:12px;white-space:nowrap}
.tv{font-weight:500;font-size:12px;text-align:right;word-break:break-all}
.tv code{font-size:10px}
.nb{display:inline-block;color:#fff;border-radius:8px;padding:0 6px;margin-left:3px;font-size:10.5px}
.tk{padding:7px 12px;border-top:1px solid var(--divider-color,#eee);text-align:center;font-size:11.5px;color:var(--primary-color);font-weight:500}
.sb{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:5px 12px;font-size:11.5px;color:var(--secondary-text-color);border-top:1px solid var(--divider-color,#e0e0e0);background:var(--card-background-color);flex-shrink:0}
#dl{position:absolute;right:0;top:0;bottom:0;width:250px;background:var(--card-background-color,#fff);border-left:1px solid var(--divider-color,#ddd);z-index:30;display:none;flex-direction:column}
#dl input{margin:8px;padding:5px 10px;border-radius:14px;border:1px solid var(--divider-color,#ddd);background:var(--primary-background-color);color:var(--primary-text-color);font-size:12px}
#dll{flex:1;overflow:auto;padding:0 6px 8px}
.di{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:6px;cursor:grab;font-size:12px;user-select:none}
.di:hover{background:var(--secondary-background-color,rgba(0,0,0,.06))}
.di .dd{width:9px;height:9px;border-radius:50%;flex-shrink:0}
.di .dn{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.di .dp{font-size:10px;color:var(--secondary-text-color)}
.dh{padding:4px 8px;font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--secondary-text-color)}
#cmp{position:absolute;left:8px;bottom:8px;z-index:25;pointer-events:none;display:none}
#cmpa{display:flex;flex-direction:column;align-items:center;font-size:10px;line-height:1;color:var(--secondary-text-color);transition:transform .08s}
#attr{position:absolute;right:6px;bottom:4px;z-index:25;font-size:10px;color:var(--secondary-text-color);display:none;pointer-events:none;background:rgba(255,255,255,.6);padding:0 4px;border-radius:3px}
.seg{display:flex;gap:2px}
.seg .tbb.on{background:rgba(255,255,255,.4);font-weight:600}
#mf{padding:3px 6px;border-radius:8px;border:1px solid var(--divider-color,#e0e0e0);background:var(--primary-background-color);color:var(--primary-text-color)}
#sel{position:absolute;left:12px;bottom:12px;z-index:20;display:none;background:var(--card-background-color,#fff);border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:10px 12px;box-shadow:0 4px 16px rgba(0,0,0,.2);font-size:12.5px;max-width:260px}
.sr{margin-top:6px}
.tbb2{border:1px solid var(--divider-color,#ddd);background:transparent;color:var(--primary-text-color);border-radius:6px;padding:3px 8px;cursor:pointer;font-size:12px}
.src{margin-left:8px;white-space:nowrap}
.src.bad{color:var(--error-color,#db4437)}
</style>
<div class="pr">
  <div class="tb">
    <button class="tbb" id="menu" title="Menü"><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z"/></svg></button>
    <span class="tt2">Home Mesh</span>
    <span class="seg"><button class="tbb on" id="mg">Netz</button><button class="tbb" id="mm">Karte</button></span>
    <button class="tbb" id="bfit" title="Alles einpassen"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M3 3h6v2H5v4H3V3zm12 0h6v6h-2V5h-4V3zM3 15h2v4h4v2H3v-6zm16 4h-4v2h6v-6h-2v4z"/></svg><span class="bl">Einpassen</span></button>
    <button class="tbb" id="br" title="Neu laden"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.96 7.96 0 0012 4c-4.42 0-8 3.58-8 8s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg><span class="bl">Aktualisieren</span></button>
  </div>
  <div class="fb">
    <button class="chip" id="ca">Nur aktive</button>
    <span class="sep"></span>
    ${chips}
    <button class="chip" id="cu">Unbekannte BLE</button>
    <button class="chip" id="cd" title="Linienl&auml;nge zeigt die Signalqualit&auml;t: starkes Signal = kurz, schwach = lang (2,4&nbsp;GHz reicht weiter als 5/6&nbsp;GHz). N&auml;herungswert f&uuml;r die Entfernung.">Abstand nach Signal</button>
    <button class="chip on" id="cg" title="Ger&auml;te nach Etage und Bereich (Raum) gruppieren: Etagen als B&auml;nder, Bereiche als Zellen. Ger&auml;te ohne Bereich landen unten.">Nach Etage/Raum</button>
    <button class="chip" id="czn" title="Zigbee-Router-Nachbarschaft (Sibling/Neighbor) zus&auml;tzlich zu den Eltern-Kind-Pfaden anzeigen. Standard: aus, weil sie das Netz unlesbar machen.">Zigbee-Nachbarn</button>
    <button class="chip" id="cr" title="Ringlayout: Master innen, Router mittig, Endger&auml;te au&szlig;en (wie die HA-Visualisierungen)">Ringlayout</button>
    <button class="chip" id="cq" title="Messwert in der Mitte jeder Verbindung anzeigen: LQI (Zigbee/Thread), RSSI (Bluetooth), Verbindungsrate (WLAN/LAN)">Qualit&auml;tswerte</button>
    <button class="chip on" id="zscan" title="ZHA-Nachbartabellen neu einlesen (wie in der ZHA-Visualisierung)" style="opacity:1">ZHA-Scan</button>
    <input id="search" type="search" placeholder="Suchen: Name, Raum, Etage, Netz…">
  </div>
  <div class="fb" id="mb" style="display:none">
    <label style="font-size:12px">Etage <select id="mf"><option value="all">Alle Etagen</option></select></label>
    <button class="chip on" id="mv" style="opacity:1">Draufsicht</button>
    <button class="chip" id="mh3d" title="Haus anzeigen: jede Etage als durchscheinender Baukörper über ihrer Grundfläche (mit Dach auf der obersten), Umgebungsgebäude aus OSM als Quader">3D-Haus</button>
    <button class="chip" id="mgeo" title="Echte Karte unter dem Grundriss: aus → Stra&szlig;enkarte (OpenStreetMap) → Satellit (Esri)">Karte: aus</button>
    <button class="chip" id="me" title="R&auml;ume, Etagen und Ger&auml;te per Drag &amp; Drop verschieben und skalieren">Bearbeiten</button>
    <span id="mtools" style="display:none;align-items:center;gap:6px;flex-wrap:wrap">
      <span class="sep"></span>
      <button class="chip on" id="t-move" style="opacity:1" title="Ger&auml;te, R&auml;ume (gelber Griff) und Etagen (blauer Griff, Fl&auml;che ziehen) verschieben/skalieren">Verschieben</button>
      <button class="chip" id="t-wall" title="Klick = Wandpunkt, Doppelklick/Esc = beenden (Etage w&auml;hlen)">Wand zeichnen</button>
      <button class="chip" id="t-erase" title="Wand anklicken zum L&ouml;schen">Wand l&ouml;schen</button>
      <label style="font-size:12px" title="Hintergrundkarte und Umgebung gegen den Grundriss drehen (Ausrichtung/Norden korrigieren). Gedreht wird um den Standortpunkt.">Drehung <input type="range" id="mrot" min="-180" max="180" step="1" value="0" style="vertical-align:middle;width:110px"> <span id="mrotv" style="display:inline-block;min-width:34px">0&deg;</span></label>
      <button class="chip" id="mrot0" title="Drehung zur&uuml;cksetzen">0&deg;</button>
      <span id="mfe" style="display:none;align-items:center;gap:6px;flex-wrap:wrap">
        <label style="font-size:12px" title="Höhe der Unterkante dieser Etage über dem Erdboden in Metern (Keller negativ)">Höhe m <input type="number" id="mfelev" step="0.1" style="width:64px"></label>
        <label style="font-size:12px" title="Geschosshöhe in Metern">Geschoss m <input type="number" id="mfeh" step="0.1" min="1" max="30" style="width:54px"></label>
        <button class="chip" id="mfpoly" title="Grundfläche in Eckpunkte umwandeln: orange Punkt ziehen = verschieben, grüne Kantenmitte ziehen = Punkt einfügen, Umschalt/Alt + Klick auf Punkt = entfernen">In Polygon umwandeln</button>
        <button class="chip" id="mfrect" title="Zurück zum Rechteck" style="display:none">Rechteck</button>
        <button class="chip" id="mfreal" title="Alle Etagen: Erdgeschoss auf 0 m, jede Ebene 3,2 m höher bzw. tiefer">Reale Höhen</button>
        <span class="sep"></span>
      </span>
      <label style="font-size:12px" title="Abstand zwischen den Etagen in der 3D-Ansicht">Abstand <input type="range" id="mgap" min="2.4" max="24" step="0.2" value="10" style="vertical-align:middle;width:80px"></label>
      <button class="chip" id="mdl">Ger&auml;teliste</button>
      <button class="chip" id="mosm" title="Geb&auml;udeumriss aus OpenStreetMap (nach Best&auml;tigung)">OSM-Umriss laden</button>
      <button class="chip" id="mosmx" style="display:none">Umriss entfernen</button>
      <button class="chip" id="mhasync" title="Alle Ger&auml;te ohne bewusst gesetzte Etage zur&uuml;ck in ihren Home-Assistant-Bereich legen">Zuordnung aus HA</button>
      <button class="chip" id="mrst">Layout zur&uuml;cksetzen</button>
    </span>
    <span id="mhint" style="font-size:11.5px;color:var(--secondary-text-color)">Ziehen = drehen, Rechtsklick = verschieben, Mausrad = zoomen</span>
  </div>
  <div id="gw">
    <div id="mw" style="display:none;position:absolute;inset:0"></div>
    <div id="dl"><input id="dls" type="search" placeholder="Ger&auml;t suchen…"><div id="dll"></div></div>
    <div id="cmp" title="Himmelsrichtung (N = Norden der Hintergrundkarte)"><div id="cmpa"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 2 L17 14 L12 11.5 L7 14 Z" fill="#e53935"/><path d="M12 22 L17 14 L12 11.5 L7 14 Z" fill="#9e9e9e"/></svg><b>N</b></div></div>
    <div id="attr"></div>
    <div id="sel"></div>
    <div id="lo">Lade Netzwerkdaten…</div>
    <div id="tt"></div>
  </div>
  <div class="sb"><span id="st">Initialisiere…</span><span id="lu"></span></div>
</div>`;
  }
}

if (!customElements.get("home-mesh-panel")) {
  customElements.define("home-mesh-panel", HomeMeshPanel);
}
