/**
 * Räumliche Karte (2D-Draufsicht / drehbares 3D) für Home Mesh.
 * Etagen und Bereiche stammen aus Home Assistant; Räume und Geräte lassen sich im
 * Bearbeiten-Modus per Drag & Drop verschieben. Gespeichert wird über den Aufrufer
 * (cb.onChange). Kein ?. / ?? – läuft auch in älteren Browsern.
 *
 * Koordinaten: x/z liegen in der Etagenebene (gleiche Werte = gleiche Stelle auf jeder
 * Etage), y ist die Höhe (Etagen-Index * GAP).
 */
(function () {
  "use strict";

  var DEF_H = 2.8, REAL_GAP = 3.2;
  var GAP = 10;          // Abstand zwischen den Etagen
  var SPACING = 1.25;    // Raster für automatisch platzierte Geräte
  var ROW_MAX = 26;      // maximale Breite einer Raumreihe
  var MIN_W = 4.5, MIN_D = 3.5;

  function hashHue(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 360;
  }
  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  function FmvMap(host, cb) {
    var F = window.FMV_THREE, T = F.THREE;
    this.F = F; this.T = T; this.host = host; this.cb = cb;
    this.data = { nodes: [], links: [], floors: [], areas: [] };
    this.layout = { rooms: {}, nodes: {} };
    this.floorSel = "all";
    this.view = "3d";
    this.edit = false;
    this.floors = [];          // [{key, name, idx, y, bounds}]
    this.rooms = {};           // key → {key, floor, area, name, x, z, w, d}
    this.pos = {};             // node id → {x, z, floor, y}
    this._texCache = {};
    this._sprites = []; this._roomMeshes = []; this._handles = [];
    this._running = false; this._drag = null; this._changeTimer = null;
    this.tool = "move"; this.gap = GAP; this.bld = null; this.fb = null;
    this._plateMeshes = []; this._floorHandles = []; this._wallMeshes = []; this._ctxMeshes = [];
    this._wallStart = null; this._preview = null;

    var w = host.clientWidth || 800, h = host.clientHeight || 500;
    this.scene = new T.Scene();
    this.camera = new T.PerspectiveCamera(45, w / h, 0.1, 2000);
    this.renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.domElement.style.cssText = "display:block;width:100%;height:100%;touch-action:none;";
    host.appendChild(this.renderer.domElement);
    this.labels = new F.CSS2DRenderer();
    this.labels.setSize(w, h);
    this.labels.domElement.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden;";
    host.appendChild(this.labels.domElement);

    this.controls = new F.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.maxDistance = 600;

    this.world = new T.Group();
    this.scene.add(this.world);
    // Hintergrund (Kacheln + Umgebungsgebäude) hängt an einem Drehpunkt, damit er gegen den Grundriss gedreht werden kann
    this._pivot = new T.Group(); this._bd = new T.Group(); this._pivot.add(this._bd); this.scene.add(this._pivot);
    this.scene.add(new T.AmbientLight(0xffffff, 0.85));
    var sun = new T.DirectionalLight(0xffffff, 0.55); sun.position.set(-40, 80, 60); this.scene.add(sun);
    this.ray = new T.Raycaster();
    this.ndc = new T.Vector2();

    var self = this;
    this._onDown = function (e) { self._pointerDown(e); };
    this._onMove = function (e) { self._pointerMove(e); };
    this._onUp = function (e) { self._pointerUp(e); };
    var cv = this.renderer.domElement;
    cv.addEventListener("pointerdown", this._onDown);
    // Hover am Canvas selbst (in HAs Shadow-DOM wird e.target an window umgeschrieben),
    // Ziehen am window, damit es auch außerhalb des Canvas weiterläuft.
    cv.addEventListener("pointermove", this._onMove);
    window.addEventListener("pointermove", this._onMove);
    window.addEventListener("pointerup", this._onUp);
    cv.addEventListener("pointerleave", function () { if (!self._drag && cb.onOut) cb.onOut(); });
    this._onKey = function (e) { if (e.key === "Escape") self._endWall(); };
    window.addEventListener("keydown", this._onKey);
    cv.addEventListener("dblclick", function () { self._endWall(); });
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(function () { self.resize(); });
      this._ro.observe(host);
    }
  }

  var P = FmvMap.prototype;

  P.resize = function () {
    var w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
  };

  P.start = function () {
    if (this._running) return;
    this._running = true;
    var self = this;
    (function loop() {
      if (!self._running) return;
      self.controls.update();
      if (self.cb.onView) {
        var dx = self.camera.position.x - self.controls.target.x, dz = self.camera.position.z - self.controls.target.z;
        var az = Math.round(Math.atan2(dx, dz) * 180 / Math.PI);
        if (az !== self._az) { self._az = az; self.cb.onView(az); }
      }
      self._scaleSprites();
      self.renderer.render(self.scene, self.camera);
      self.labels.render(self.scene, self.camera);
      self._raf = requestAnimationFrame(loop);
    })();
  };
  // Geräte-Symbole behalten ihre Größe in der Übersicht, werden beim Hineinzoomen aber auf einen
  // Bruchteil der Bildhöhe begrenzt – sonst wären sie bei starkem Zoom so groß wie ein ganzer Raum.
  var SPRITE_MAX_FRAC = 0.03;
  P._scaleSprites = function () {
    var sp = this._sprites, cam = this.camera, k = 2 * Math.tan(cam.fov * Math.PI / 360) * SPRITE_MAX_FRAC, i, o, d, cap, want;
    for (i = 0; i < sp.length; i++) {
      o = sp[i]; if (!o.userData.base) continue;
      d = cam.position.distanceTo(o.position);   // Etagengruppen liegen im Ursprung, y steckt in der Position
      cap = Math.max(0.12, d * k);
      want = Math.min(o.userData.base, cap);
      if (Math.abs(o.scale.x - want) > want * 0.01) o.scale.set(want, want, 1);
    }
    // Messwert-Badges und Beschriftungen schrumpfen mit der Kameranähe (weit weg: Normalgröße)
    var ref = this._refDist || 60, tgt = this.controls.target, dd = cam.position.distanceTo(tgt);
    var f = Math.max(0.4, Math.min(1, Math.pow(dd / ref, 0.8)));
    f = Math.round(f * 20) / 20;
    if (f !== this._tf) {
      this._tf = f;
      (this._badges || []).forEach(function (b) { b.obj.element.style.zoom = f; });
      (this._labels || []).forEach(function (l) { l.element.style.zoom = f; });
    }
  };
  P.stop = function () { this._running = false; if (this._raf) cancelAnimationFrame(this._raf); };

  P.dispose = function () {
    this.stop();
    this.renderer.domElement.removeEventListener("pointermove", this._onMove);
    window.removeEventListener("pointermove", this._onMove);
    window.removeEventListener("pointerup", this._onUp);
    window.removeEventListener("keydown", this._onKey);
    if (this._ro) this._ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode) this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    if (this.labels.domElement.parentNode) this.labels.domElement.parentNode.removeChild(this.labels.domElement);
  };

  // ── Daten & Layout ────────────────────────────────────────────────────────

  P.setData = function (data, layout, keepCamera) {
    this.data = data;
    this.layout = layout || this.layout;
    if (!this.layout.rooms) this.layout.rooms = {};
    if (!this.layout.nodes) this.layout.nodes = {};
    if (!this.layout.floors) this.layout.floors = {};
    if (!this.layout.walls) this.layout.walls = {};
    if (!this.layout.context) this.layout.context = [];
    if (!this.layout.context_h) this.layout.context_h = [];
    this._compute();
    this._build();
    if (this.geoStyle() !== "off" && !this._geoGroup) this._buildGeo();
    if (!keepCamera || !this._fitted) { this._fitted = true; this.fit(); }
  };
  P.setFloor = function (sel) { this.floorSel = sel || "all"; this._applyFloorVisibility(); this._buildVerts(); this.fit(); };
  P.setEdit = function (on) {
    this.edit = !!on;
    var i;
    for (i = 0; i < this._handles.length; i++) this._handles[i].visible = this.edit;
    for (i = 0; i < this._floorHandles.length; i++) this._floorHandles[i].visible = this.edit;
    if (!this.edit) this._endWall();
    this._buildVerts();
    this._cursor();
  };
  P.setTool = function (t) { this.tool = t; this._endWall(); this._cursor(); };
  P._cursor = function () {
    this.renderer.domElement.style.cursor = !this.edit ? "" : (this.tool === "wall" ? "crosshair" : this.tool === "erase" ? "not-allowed" : "move");
  };
  P.setGap = function (g) { this.layout.gap = g; this._emitChange(); this.setData(this.data, this.layout, true); };
  P.floorList = function () { return this.floors.map(function (f) { return { key: f.key, name: f.name }; }); };

  P._compute = function () {
    var d = this.data, lay = this.layout, self = this;
    var floorMeta = {}, areaMeta = {};
    (d.floors || []).forEach(function (f) { floorMeta[f.id] = f; });
    (d.areas || []).forEach(function (a) { areaMeta[a.id] = a; });
    var nodes = d.nodes || [];

    // Standard-Zuordnung je Knoten: Etage + Bereich
    var def = {};   // id → {fk, ak}
    var counts = {}; // roomKey → [nodes]
    var floorKeys = {};
    nodes.forEach(function (n) {
      var fk = n.floor_id && floorMeta[n.floor_id] ? n.floor_id : "";
      var ak = n.area_id || "";
      def[n.id] = { fk: fk, ak: ak };
      floorKeys[fk] = 1;
      var rk = fk + "/" + ak;
      (counts[rk] = counts[rk] || []).push(n);
    });
    (d.floors || []).forEach(function (f) { floorKeys[f.id] = 1; });   // auch leere Etagen anbieten
    // Gespeicherte Platzierungen: nur gültig, wenn die HA-Zuordnung (Etage/Bereich) seitdem unverändert ist
    // oder das Gerät bewusst auf eine andere Etage gelegt wurde (pin). Sonst folgt es wieder Home Assistant.
    this._def = def;
    var eff = {};
    nodes.forEach(function (n) {
      var s = lay.nodes[n.id], d0 = def[n.id];
      if (!s) return;
      if (s.pin) { if (s.floor === "" || floorMeta[s.floor]) { eff[n.id] = s; floorKeys[s.floor] = 1; } return; }
      if (s.fa !== undefined && (s.fa !== d0.fk || s.aa !== d0.ak)) return;      // HA-Zuordnung geändert → veraltet
      eff[n.id] = s;
    });
    this._eff = eff;
    var keys = Object.keys(floorKeys).sort(function (a, b) {
      var la = a === "" ? -1e9 : floorMeta[a].level, lb = b === "" ? -1e9 : floorMeta[b].level;
      return la - lb;
    });
    this.bld = lay.building && lay.building.points && lay.building.points.length >= 3 ? lay.building : null;
    var fb = null;
    if (this.bld) {
      fb = { minX: 1e9, minZ: 1e9, maxX: -1e9, maxZ: -1e9 };
      this.bld.points.forEach(function (q) {
        fb.minX = Math.min(fb.minX, q[0]); fb.maxX = Math.max(fb.maxX, q[0]);
        fb.minZ = Math.min(fb.minZ, q[1]); fb.maxZ = Math.max(fb.maxZ, q[1]);
      });
    }
    this.fb = fb;
    // Standard: realistische Geschosshöhe; Erdgeschoss (Ebene 0) liegt auf Höhe 0, Keller darunter
    this.gap = lay.gap && lay.gap >= 2 ? lay.gap : (lay.house !== false ? REAL_GAP : GAP);
    var gap = this.gap, base = 0, bi = -1;
    keys.forEach(function (k, i) { if (bi < 0 && k !== "" && floorMeta[k].level >= 0) bi = i; });
    if (bi >= 0) base = bi;
    this.floors = keys.map(function (k, i) {
      var st = lay.floors && lay.floors[k];
      return { key: k, name: k === "" ? "Ohne Etage" : floorMeta[k].name, idx: i, level: k === "" ? null : floorMeta[k].level,
        y: st && typeof st.elev === "number" ? st.elev : (i - base) * gap,
        h: st && st.h > 0 ? st.h : DEF_H, bounds: null, poly: null };
    });
    var topY = -1e9;
    this.floors.forEach(function (f) { topY = Math.max(topY, f.y + f.h); });
    this.floors.forEach(function (f) { f.top = f.y + f.h >= topY - 1e-6; });
    var floorByKey = {};
    this.floors.forEach(function (f) { floorByKey[f.key] = f; });

    // Räume: je Etage Regalpackung, Größe nach Geräteanzahl
    this.rooms = {};
    this.floors.forEach(function (f) {
      var rk = Object.keys(counts).filter(function (k) { return k.split("/")[0] === f.key; });
      rk.sort(function (a, b) {
        var aa = a.split("/")[1], bb = b.split("/")[1];
        if (!aa) return 1; if (!bb) return -1;
        var na = areaMeta[aa] ? areaMeta[aa].name : aa, nb = areaMeta[bb] ? areaMeta[bb].name : bb;
        return na.localeCompare(nb);
      });
      var x0 = fb ? fb.minX + 0.8 : 0, z0 = fb ? fb.minZ + 0.8 : 0;
      var rowMax = fb ? Math.max(8, fb.maxX - fb.minX - 1.6) : ROW_MAX;
      var cx = x0, cz = z0, rowD = 0;
      rk.forEach(function (key) {
        var ak = key.split("/")[1], n = counts[key].length;
        var cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.4)));
        var rows = Math.ceil(n / cols);
        var w = Math.max(MIN_W, cols * SPACING + 1.2), dd = Math.max(MIN_D, rows * SPACING + 1.2);
        if (cx > x0 && cx + w > x0 + rowMax) { cx = x0; cz += rowD + 1.5; rowD = 0; }
        var room = { key: key, floor: f.key, area: ak, x: cx, z: cz, w: w, d: dd,
          name: ak ? (areaMeta[ak] ? areaMeta[ak].name : ak) : "Ohne Bereich" };
        cx += w + 1.5; rowD = Math.max(rowD, dd);
        var s = lay.rooms[key];
        if (s) { room.x = s.x; room.z = s.z; room.w = s.w; room.d = s.d; }
        self.rooms[key] = room;
      });
    });

    // Geräte-Positionen: gespeichert oder Raster im Raum
    this.pos = {};
    Object.keys(counts).forEach(function (rk) {
      var room = self.rooms[rk];
      var list = counts[rk].filter(function (n) { return !eff[n.id]; });
      // Reihenfolge: Hubs zuerst, dann Name
      list.sort(function (a, b) {
        var ha = self.cb.isHub(a) ? 0 : 1, hb = self.cb.isHub(b) ? 0 : 1;
        return ha - hb || String(a.name || a.id).localeCompare(String(b.name || b.id));
      });
      var cols = Math.max(1, Math.floor((room.w - 0.8) / SPACING));
      list.forEach(function (n, i) {
        var f = floorByKey[room.floor];
        self.pos[n.id] = { x: room.x + 0.9 + (i % cols) * SPACING, z: room.z + 0.9 + Math.floor(i / cols) * SPACING,
          floor: f.key, y: f.y, auto: true };
      });
    });
    nodes.forEach(function (n) {
      var s = eff[n.id];
      if (!s) return;
      var fk = (s.pin && s.floor != null && floorByKey[s.floor]) ? s.floor : def[n.id].fk;
      var f = floorByKey[fk];
      if (!f) return;
      self.pos[n.id] = { x: s.x, z: s.z, floor: fk, y: f.y, auto: false };
    });

    // Etagen-Grenzen
    this.floors.forEach(function (f) {
      var minX = 1e9, minZ = 1e9, maxX = -1e9, maxZ = -1e9;
      Object.keys(self.rooms).forEach(function (k) {
        var r = self.rooms[k]; if (r.floor !== f.key) return;
        minX = Math.min(minX, r.x); minZ = Math.min(minZ, r.z);
        maxX = Math.max(maxX, r.x + r.w); maxZ = Math.max(maxZ, r.z + r.d);
      });
      Object.keys(self.pos).forEach(function (id) {
        var p = self.pos[id]; if (p.floor !== f.key) return;
        minX = Math.min(minX, p.x - 1); minZ = Math.min(minZ, p.z - 1);
        maxX = Math.max(maxX, p.x + 1); maxZ = Math.max(maxZ, p.z + 1);
      });
      if (minX > maxX) { minX = 0; minZ = 0; maxX = 6; maxZ = 5; }
      f.bounds = { minX: minX - 1.5, minZ: minZ - 1.5, maxX: maxX + 1.5, maxZ: maxZ + 1.5 };
      var sr = lay.floors[f.key];
      if (sr && sr.poly && sr.poly.length >= 3) {
        f.poly = sr.poly.map(function (q) { return [q[0], q[1]]; });
        var bx = { minX: 1e9, minZ: 1e9, maxX: -1e9, maxZ: -1e9 };
        f.poly.forEach(function (q) { bx.minX = Math.min(bx.minX, q[0]); bx.maxX = Math.max(bx.maxX, q[0]); bx.minZ = Math.min(bx.minZ, q[1]); bx.maxZ = Math.max(bx.maxZ, q[1]); });
        f.bounds = bx; f.stored = true;
      }
      else if (sr) { f.bounds = { minX: sr.x, minZ: sr.z, maxX: sr.x + sr.w, maxZ: sr.z + sr.d }; f.stored = true; }
      else if (fb) { f.bounds = { minX: fb.minX, minZ: fb.minZ, maxX: fb.maxX, maxZ: fb.maxZ }; f.stored = false; }
      else f.stored = false;
    });
  };

  // ── Szene aufbauen ────────────────────────────────────────────────────────

  P._clear = function () {
    var w = this.world, T = this.T;
    for (var i = w.children.length - 1; i >= 0; i--) {
      var c = w.children[i];
      w.remove(c);
      c.traverse(function (o) {
        if (o.element && o.element.parentNode) o.element.parentNode.removeChild(o.element);
        if (o.geometry) o.geometry.dispose();
        if (o.material && !(o instanceof T.Sprite)) o.material.dispose();
        if (o.material && (o instanceof T.Sprite)) o.material.dispose();
      });
    }
    this._sprites = []; this._roomMeshes = []; this._handles = [];
    this._plateMeshes = []; this._floorHandles = []; this._wallMeshes = []; this._ctxMeshes = [];
    this._preview = null; this._labels = [];
  };

  P._label = function (text, css) {
    var o = this._label0(text, css);
    (this._labels = this._labels || []).push(o);
    return o;
  };
  P._label0 = function (text, css) {
    return new this.F.CSS2DObject(el("div", "font:600 12px Roboto,sans-serif;white-space:nowrap;color:var(--primary-text-color,#333);text-shadow:0 0 3px var(--card-background-color,#fff),0 0 3px var(--card-background-color,#fff);" + (css || ""), text));
  };

  P._texture = function (n) {
    var T = this.T, cb = this.cb;
    var keys = cb.keys(n), r = cb.radius(n), hub = cb.isHub(n);
    var ring = keys.length > 1 || (hub && keys.length >= 1);
    var shape = cb.shape ? cb.shape(n) : "circle";
    var id = [cb.color(n), keys.join(","), n.active ? 1 : 0, cb.icon(n), ring ? 1 : 0, shape].join("|");
    if (this._texCache[id]) return this._texCache[id];
    var S = 128, c = document.createElement("canvas"); c.width = c.height = S;
    var g = c.getContext("2d"), m = S / 2, rr = 34;
    if (ring) {
      var step = Math.PI * 2 / keys.length, gap = keys.length > 1 ? 0.12 : 0;
      keys.forEach(function (k, i) {
        g.beginPath();
        g.arc(m, m, rr + 8, -Math.PI / 2 + i * step + gap, -Math.PI / 2 + (i + 1) * step - gap - (keys.length === 1 ? 0.0001 : 0));
        g.strokeStyle = cb.keyColor(k); g.lineWidth = 10; g.stroke();
      });
    }
    g.globalAlpha = n.active ? 1 : 0.4;
    g.beginPath();
    if (shape === "diamond") { var q = rr * 1.2; g.moveTo(m, m - q); g.lineTo(m + q, m); g.lineTo(m, m + q); g.lineTo(m - q, m); g.closePath(); }
    else g.arc(m, m, rr, 0, Math.PI * 2);
    g.fillStyle = cb.color(n); g.fill();
    g.globalAlpha = 1;
    g.lineWidth = n.active ? 3 : 4; g.strokeStyle = n.active ? "rgba(255,255,255,.7)" : "#c62828";
    if (!n.active) g.setLineDash([8, 6]);
    g.stroke(); g.setLineDash([]);
    var ic = cb.icon(n);
    if (ic) {
      g.fillStyle = "#fff"; g.font = "600 " + (r > 16 ? 34 : 28) + "px sans-serif";
      g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(ic, m, m + 2);
    }
    var tex = new T.CanvasTexture(c);
    tex.colorSpace = T.SRGBColorSpace;
    this._texCache[id] = tex;
    return tex;
  };

  P._build = function () {
    this._clear();
    var T = this.T, self = this, cb = this.cb;
    var matLine = function (c, o) { return new T.LineBasicMaterial({ color: c, transparent: true, opacity: o }); };

    // Etagenplatten + Räume
    this.floors.forEach(function (f) {
      var grp = new T.Group(); grp.userData.floor = f.key; f.group = grp;
      f._plateObjs = null; f._fh = null;
      f._fl = self._label(f.name, "font-size:14px;font-weight:700;opacity:.8");
      grp.add(f._fl);
      self.world.add(grp);
      self._buildPlate(f);
    });
    this._buildContext();
    Object.keys(this.rooms).forEach(function (k) { self._buildRoom(self.rooms[k]); });

    // Knoten
    this._nodeObj = {};
    (this.data.nodes || []).forEach(function (n) {
      var p = self.pos[n.id]; if (!p) return;
      var sp = new T.Sprite(new T.SpriteMaterial({ map: self._texture(n), transparent: true, depthWrite: false }));
      var s = cb.radius(n) * 0.15;
      sp.scale.set(s, s, 1); sp.userData.base = s;
      sp.position.set(p.x, p.y + 0.55, p.z);
      sp.userData.node = n;
      sp.renderOrder = 5;
      self.floors.forEach(function (f) { if (f.key === p.floor) f.group.add(sp); });
      self._sprites.push(sp);
      self._nodeObj[n.id] = sp;
      if (cb.isHub(n)) {
        var lb = self._label(n.name || n.id, "font-weight:500;font-size:11px");
        lb.position.set(0, -0.6 - s * 0.05, 0);
        sp.add(lb);
      }
    });

    this._buildWalls();
    this._buildLinks();
    this._applyFloorVisibility();
    this._buildVerts();
    this.setEdit(this.edit);
  };

  // Etagenplatte: Rechteck oder (mit OSM-Umriss) das Gebäudepolygon, auf das Plattenrechteck skaliert
  P._buildPlate = function (f) {
    var T = this.T, b = f.bounds, w = b.maxX - b.minX, d = b.maxZ - b.minZ, grp = f.group, self = this, fb = this.fb;
    if (f._plateObjs) f._plateObjs.forEach(function (o) {
      grp.remove(o); if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose();
      self._plateMeshes = self._plateMeshes.filter(function (m) { return m !== o; });
    });
    var plate, edge, pts = null, extras = [];
    if (f.poly) pts = f.poly;
    else if (this.bld && fb) {
      var fw = Math.max(0.01, fb.maxX - fb.minX), fd = Math.max(0.01, fb.maxZ - fb.minZ);
      pts = this.bld.points.map(function (q) { return [b.minX + (q[0] - fb.minX) / fw * w, b.minZ + (q[1] - fb.minZ) / fd * d]; });
    }
    var mat = new T.MeshBasicMaterial({ color: 0x90a4ae, transparent: true, opacity: pts ? 0.18 : 0.1, side: T.DoubleSide, depthWrite: false });
    if (pts) {
      var shape = new T.Shape(pts.map(function (q) { return new T.Vector2(q[0], -q[1]); }));
      plate = new T.Mesh(new T.ShapeGeometry(shape), mat);
      plate.rotation.x = -Math.PI / 2; plate.position.set(0, f.y, 0);
      var loop = pts.concat([pts[0]]).map(function (q) { return new T.Vector3(q[0], f.y + 0.01, q[1]); });
      edge = new T.Line(new T.BufferGeometry().setFromPoints(loop), new T.LineBasicMaterial({ color: 0x455a64, transparent: true, opacity: 0.95 }));
    } else {
      plate = new T.Mesh(new T.PlaneGeometry(w, d), mat);
      plate.rotation.x = -Math.PI / 2; plate.position.set(b.minX + w / 2, f.y, b.minZ + d / 2);
      edge = new T.LineSegments(new T.EdgesGeometry(new T.PlaneGeometry(w, d)), new T.LineBasicMaterial({ color: 0x78909c, transparent: true, opacity: 0.7 }));
      edge.rotation.x = -Math.PI / 2; edge.position.copy(plate.position);
    }
    plate.userData.plate = f.key;
    grp.add(plate); grp.add(edge);
    f._pts = pts ? pts.map(function (q) { return [q[0], q[1]]; }) : [[b.minX, b.minZ], [b.maxX, b.minZ], [b.maxX, b.maxZ], [b.minX, b.maxZ]];
    if (this.layout.house !== false) {   // Haus: jede Ebene als durchscheinender Baukörper, oberste Ebene mit Dach
      var hs = new T.Shape(f._pts.map(function (q) { return new T.Vector2(q[0], -q[1]); }));
      var hg = new T.ExtrudeGeometry(hs, { depth: f.h, bevelEnabled: false });
      var vol = new T.Mesh(hg, new T.MeshLambertMaterial({ color: 0xb0bec5, transparent: true, opacity: 0.16, depthWrite: false, side: T.DoubleSide }));
      vol.rotation.x = -Math.PI / 2; vol.position.set(0, f.y, 0); vol.renderOrder = 1;
      var veg = new T.LineSegments(new T.EdgesGeometry(hg, 25), new T.LineBasicMaterial({ color: 0x546e7a, transparent: true, opacity: 0.6 }));
      veg.rotation.x = -Math.PI / 2; veg.position.set(0, f.y, 0);
      extras.push(vol, veg); grp.add(vol); grp.add(veg);
      if (f.top) {
        var roof = new T.Mesh(new T.ShapeGeometry(hs), new T.MeshLambertMaterial({ color: 0x8d6e63, transparent: true, opacity: 0.3, depthWrite: false, side: T.DoubleSide }));
        roof.rotation.x = -Math.PI / 2; roof.position.set(0, f.y + f.h, 0); roof.renderOrder = 1;
        extras.push(roof); grp.add(roof);
      }
    }
    f._plateObjs = [plate, edge].concat(extras); f.plate = plate;
    this._plateMeshes.push(plate);
    if (!f._fh) {
      f._fh = new T.Mesh(new T.BoxGeometry(0.7, 0.3, 0.7), new T.MeshBasicMaterial({ color: 0x1e88e5 }));
      f._fh.userData.fhandle = f.key;
      grp.add(f._fh); this._floorHandles.push(f._fh);
    }
    f._fh.position.set(b.maxX, f.y + 0.2, b.maxZ);
    f._fh.visible = this.edit;
    f._fl.position.set(b.minX, f.y, b.maxZ + 0.2);
  };

  // Wände: je Etage Liste [x1,z1,x2,z2], als flache Quader (3D) bzw. Striche (Draufsicht)
  P._buildWalls = function () {
    var T = this.T, self = this;
    this._wallMeshes.forEach(function (m) { if (m.parent) m.parent.remove(m); m.geometry.dispose(); m.material.dispose(); });
    this._wallMeshes = [];
    var mat = new T.MeshBasicMaterial({ color: 0x8d6e63, transparent: true, opacity: 0.9 });
    Object.keys(this.layout.walls || {}).forEach(function (fk) {
      var f = self._floorOf(fk); if (!f) return;
      (self.layout.walls[fk] || []).forEach(function (w, i) {
        var dx = w[2] - w[0], dz = w[3] - w[1], len = Math.sqrt(dx * dx + dz * dz);
        if (len < 0.05) return;
        var m = new T.Mesh(new T.BoxGeometry(len, 1.8, 0.15), mat.clone());
        m.position.set((w[0] + w[2]) / 2, f.y + 0.9, (w[1] + w[3]) / 2);
        m.rotation.y = -Math.atan2(dz, dx);
        m.userData.wall = { floor: fk, i: i };
        f.group.add(m); self._wallMeshes.push(m);
      });
    });
  };

  // Geschosshöhe im 3D-Modus (echte Höhen): aus OSM-Höhe/Geschosszahl, sonst 3 m
  P.storeyHeight = function () { return 0; };
  // Höhe eines Umgebungsgebäudes in Metern (OSM-Tag, sonst Schätzung 7 m)
  P._ctxHeight = function (i) {
    var h = (this.layout.context_h || [])[i];
    return h > 0 ? h : 7;
  };

  // Umgebung aus OSM: flach (Standard) oder – im 3D-Modus – als Quader mit echter Höhe
  P._buildContext = function () {
    var T = this.T, self = this, h3 = this.layout.house !== false;
    var gy = 0; this.floors.forEach(function (f) { if (f.level === 0 || (f.level != null && f.level >= 0 && gy === 0 && f.y === 0)) gy = f.y; });
    var base = h3 ? gy : gy - 0.4;
    if (this._ctxGrp) { this._bd.remove(this._ctxGrp); this._disposeTree(this._ctxGrp); }
    var grp = this._ctxGrp = new T.Group(); this._bd.add(grp);
    this._ctxMeshes = [];
    (this.layout.context || []).forEach(function (pts, i) {
      var shape = new T.Shape(pts.map(function (q) { return new T.Vector2(q[0], -q[1]); }));
      var m;
      if (h3) {
        var hh = self._ctxHeight(i);
        var geo = new T.ExtrudeGeometry(shape, { depth: hh, bevelEnabled: false });
        m = new T.Mesh(geo, new T.MeshLambertMaterial({ color: 0xc9c4bb, transparent: true, opacity: 0.92 }));
        var eg = new T.LineSegments(new T.EdgesGeometry(geo, 25), new T.LineBasicMaterial({ color: 0x8a847a }));
        eg.rotation.x = -Math.PI / 2; eg.position.y = base; grp.add(eg);
      } else {
        m = new T.Mesh(new T.ShapeGeometry(shape), new T.MeshBasicMaterial({ color: 0x9e9e9e, transparent: true, opacity: 0.28, side: T.DoubleSide, depthWrite: false }));
        var loop = pts.concat([pts[0]]).map(function (q) { return new T.Vector3(q[0], base + 0.01, q[1]); });
        grp.add(new T.Line(new T.BufferGeometry().setFromPoints(loop), new T.LineBasicMaterial({ color: 0x757575, transparent: true, opacity: 0.8 })));
      }
      m.rotation.x = -Math.PI / 2; m.position.y = base; m.userData.ctx = i;
      grp.add(m); self._ctxMeshes.push(m);
    });
    this._applyRot();
  };

  P._disposeTree = function (o) {
    o.traverse(function (c) {
      if (c.geometry) c.geometry.dispose();
      if (c.material) { if (c.material.map) c.material.map.dispose(); c.material.dispose(); }
    });
  };

  // Drehung des Hintergrunds (Kacheln + Umgebung) um den Standortpunkt; Winkel im Uhrzeigersinn, von oben gesehen
  P._pivotXZ = function () {
    var g = this.layout.geo;
    if (g) return [g.ox || 0, g.oz || 0];
    if (this.fb) return [(this.fb.minX + this.fb.maxX) / 2, (this.fb.minZ + this.fb.maxZ) / 2];
    return [0, 0];
  };
  P._applyRot = function () {
    var p = this._pivotXZ();
    this._pivot.position.set(p[0], 0, p[1]);
    this._bd.position.set(-p[0], 0, -p[1]);
    this._pivot.rotation.y = -(this.layout.rot || 0) * Math.PI / 180;
  };
  P.getRot = function () { return this.layout.rot || 0; };
  P.setRot = function (deg, final) {
    deg = Math.round((((+deg || 0) + 180) % 360 + 360) % 360 - 180) ; 
    this.layout.rot = deg; this._applyRot();
    if (final !== false) this._emitChange();
  };
  P.setHouse = function (on) {
    this.layout.house = !!on; this._emitChange();
    this.setData(this.data, this.layout, true);
  };
  P.house = function () { return this.layout.house !== false; };

  P._buildRoom = function (r) {
    var T = this.T, f = this.floors.filter(function (x) { return x.key === r.floor; })[0];
    if (!f) return;
    var hue = hashHue(r.name);
    var color = new T.Color("hsl(" + hue + ",45%,55%)");
    var mesh = new T.Mesh(new T.PlaneGeometry(1, 1), new T.MeshBasicMaterial({ color: color, transparent: true, opacity: r.area ? 0.22 : 0.12, side: T.DoubleSide, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.userData.room = r.key;
    var outline = new T.LineSegments(new T.EdgesGeometry(new T.PlaneGeometry(1, 1)), new T.LineBasicMaterial({ color: color, transparent: true, opacity: 0.9 }));
    outline.rotation.x = -Math.PI / 2;
    var lab = this._label(r.name, "font-size:12px");
    var handle = new T.Mesh(new T.BoxGeometry(0.6, 0.25, 0.6), new T.MeshBasicMaterial({ color: 0xffb300 }));
    handle.userData.handle = r.key;
    var grp = new T.Group(); grp.userData.roomKey = r.key;
    grp.add(mesh); grp.add(outline); grp.add(lab); grp.add(handle);
    r._o = { grp: grp, mesh: mesh, outline: outline, label: lab, handle: handle };
    this._layoutRoomObjects(r, f);
    f.group.add(grp);
    this._roomMeshes.push(mesh); this._handles.push(handle);
  };

  P._layoutRoomObjects = function (r, f) {
    var o = r._o;
    o.mesh.scale.set(r.w, r.d, 1);
    o.mesh.position.set(r.x + r.w / 2, f.y + 0.02, r.z + r.d / 2);
    o.outline.scale.set(r.w, r.d, 1);
    o.outline.position.set(r.x + r.w / 2, f.y + 0.03, r.z + r.d / 2);
    o.label.position.set(r.x + 0.1, f.y + 0.05, r.z + r.d - 0.1);
    o.label.element.style.transform = "";
    o.handle.position.set(r.x + r.w, f.y + 0.15, r.z + r.d);
  };

  P._floorOf = function (key) { for (var i = 0; i < this.floors.length; i++) if (this.floors[i].key === key) return this.floors[i]; return null; };

  P._buildLinks = function () {
    var T = this.T, cb = this.cb, self = this;
    if (this._lines) { this.world.remove(this._lines); this._lines.geometry.dispose(); this._lines.material.dispose(); }
    var pairs = {};
    this._linkList = [];
    (this.data.links || []).forEach(function (l) {
      var s = l.source && l.source.id ? l.source.id : l.source, t = l.target && l.target.id ? l.target.id : l.target;
      if (!self.pos[s] || !self.pos[t]) return;
      var k = [s, t].sort().join("|");
      (pairs[k] = pairs[k] || []).push({ l: l, s: s, t: t });
    });
    Object.keys(pairs).forEach(function (k) {
      var arr = pairs[k];
      arr.forEach(function (it, i) { it.bi = i; it.bt = arr.length; self._linkList.push(it); });
    });
    var n = this._linkList.length;
    var pos = new Float32Array(n * 6), col = new Float32Array(n * 8), pat = new Float32Array(n * 4), len = new Float32Array(n * 2);
    this._linkList.forEach(function (it, i) {
      var c = new T.Color(cb.keyColor(cb.linkKey(it.l)));
      var off = cb.offlineLink ? cb.offlineLink(it.l) : false;
      it.off = off;
      var st = cb.linkStyle ? cb.linkStyle(it.l, off) : { dash: null, alpha: 0.8 };
      // Strichmuster in Szeneneinheiten (Meter): Funk lang gestrichelt, offline kurz gepunktet, Kabel durchgezogen
      var dp = !st.dash ? [0, 0] : st.kind === "off" ? [0.12, 0.24] : [0.55, 0.32];
      it.alpha = st.alpha;
      for (var q = 0; q < 2; q++) { pat[i * 4 + q * 2] = dp[0]; pat[i * 4 + q * 2 + 1] = dp[1]; }
      var a = st.alpha;
      for (var j = 0; j < 2; j++) { col[i * 8 + j * 4] = c.r; col[i * 8 + j * 4 + 1] = c.g; col[i * 8 + j * 4 + 2] = c.b; col[i * 8 + j * 4 + 3] = a; }
    });
    var geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(pos, 3));
    geo.setAttribute("lcol", new T.BufferAttribute(col, 4));
    geo.setAttribute("pat", new T.BufferAttribute(pat, 2));
    geo.setAttribute("ldist", new T.BufferAttribute(len, 1));
    this._lines = new T.LineSegments(geo, new T.ShaderMaterial({
      transparent: true, depthWrite: false,
      vertexShader: "attribute vec4 lcol; attribute vec2 pat; attribute float ldist; varying vec4 vC; varying vec2 vP; varying float vD;" +
        "void main(){ vC=lcol; vP=pat; vD=ldist; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }",
      fragmentShader: "varying vec4 vC; varying vec2 vP; varying float vD;" +
        "void main(){ if (vP.x>0.0 && mod(vD, vP.x+vP.y) > vP.x) discard; gl_FragColor=vC; }"
    }));
    this._lines.frustumCulled = false;
    this._lines.renderOrder = 2;
    this.world.add(this._lines);
    this._buildBadges();
    this._updateLinks();
  };

  // Messwert-Badge in der Linienmitte (LQI / RSSI / Mbit/s) – als CSS2D-Label, höchstens 250 Stück
  P._buildBadges = function () {
    var self = this, cb = this.cb;
    (this._badges || []).forEach(function (b) { self.world.remove(b.obj); });
    this._badges = [];
    if (!cb.metric) return;
    this._linkList.forEach(function (it, i) {
      if (self._badges.length >= 250) return;
      var m = cb.metric(it.l);
      if (!m) return;
      var d = document.createElement("div");
      d.style.cssText = "display:flex;align-items:center;gap:4px;padding:1px 6px 1px 4px;border-radius:9px;font:600 10px Roboto,sans-serif;"
        + "white-space:nowrap;pointer-events:none;background:var(--card-background-color,#fff);color:var(--primary-text-color,#333);"
        + "border:1.5px solid " + cb.keyColor(cb.linkKey(it.l)) + ";box-shadow:0 1px 2px rgba(0,0,0,.25);";
      var dot = document.createElement("span");
      dot.style.cssText = "width:7px;height:7px;border-radius:50%;background:" + cb.dotColor(m.q) + ";";
      var t = document.createElement("span"); t.textContent = m.text;
      d.appendChild(dot); d.appendChild(t);
      var obj = new self.F.CSS2DObject(d);
      self.world.add(obj);
      self._badges.push({ obj: obj, idx: i, it: it });
    });
    this.setBadges(cb.showBadges ? cb.showBadges() : true);
  };

  P.setBadges = function (on) {
    this._badgesOn = on !== false;
    this._applyBadgeVisibility();
  };

  P._applyBadgeVisibility = function () {
    var sel = this.floorSel, self = this;
    // Bei „Alle Etagen“ und vielen Verbindungen wird es unleserlich → nur mit gewählter Etage anzeigen
    var crowded = sel === "all" && (this._badges || []).length > 40;
    (this._badges || []).forEach(function (b) {
      var vis = self._badgesOn !== false && !crowded && (sel === "all" || (self.pos[b.it.s].floor === sel && self.pos[b.it.t].floor === sel));
      b.obj.visible = vis;
      b.obj.element.style.display = vis ? "" : "none";
    });
  };

  P._updateLinks = function () {
    if (!this._lines) return;
    var arr = this._lines.geometry.attributes.position.array, self = this;
    this._linkList.forEach(function (it, i) {
      var a = self.pos[it.s], b = self.pos[it.t];
      var dx = b.x - a.x, dz = b.z - a.z, len = Math.sqrt(dx * dx + dz * dz) || 1;
      var off = (it.bi - (it.bt - 1) / 2) * 0.14, ox = -dz / len * off, oz = dx / len * off;
      var h = 0.55;
      arr[i * 6] = a.x + ox; arr[i * 6 + 1] = a.y + h; arr[i * 6 + 2] = a.z + oz;
      arr[i * 6 + 3] = b.x + ox; arr[i * 6 + 4] = b.y + h; arr[i * 6 + 5] = b.z + oz;
      var ld = self._lines.geometry.attributes.ldist.array;
      ld[i * 2] = 0; ld[i * 2 + 1] = Math.sqrt(dx * dx + dz * dz + (b.y - a.y) * (b.y - a.y));
    });
    this._lines.geometry.attributes.ldist.needsUpdate = true;
    (this._badges || []).forEach(function (bg) {
      var it = bg.it, a = self.pos[it.s], b = self.pos[it.t];
      var dx = b.x - a.x, dz = b.z - a.z, len = Math.sqrt(dx * dx + dz * dz) || 1;
      var off = (it.bi - (it.bt - 1) / 2) * 0.14;
      bg.obj.position.set((a.x + b.x) / 2 - dz / len * off, (a.y + b.y) / 2 + 0.55, (a.z + b.z) / 2 + dx / len * off);
    });
    this._lines.geometry.attributes.position.needsUpdate = true;
    this._lines.geometry.computeBoundingSphere();
  };

  P._applyFloorVisibility = function () {
    var sel = this.floorSel, self = this;
    if (sel !== "all" && !this._floorOf(sel)) sel = this.floorSel = "all";
    this.floors.forEach(function (f) { if (f.group) f.group.visible = (sel === "all" || sel === f.key); });
    // Linien: nur zwischen sichtbaren Etagen (Rest per Alpha 0 ausblenden)
    if (this._lines) {
      var colA = this._lines.geometry.attributes.lcol.array, cb = this.cb;
      this._linkList.forEach(function (it, i) {
        var vis = sel === "all" || (self.pos[it.s].floor === sel && self.pos[it.t].floor === sel);
        var a = vis ? (it.alpha != null ? it.alpha : 0.8) : 0;
        colA[i * 8 + 3] = a; colA[i * 8 + 7] = a;
      });
      this._lines.geometry.attributes.lcol.needsUpdate = true;
    }
    this._applyBadgeVisibility();
  };

  // ── Kamera ────────────────────────────────────────────────────────────────

  P.setView = function (v) { this.view = v; this.fit(); };

  P.fit = function () {
    var T = this.T, sel = this.floorSel;
    var fl = this.floors.filter(function (f) { return sel === "all" || f.key === sel; });
    if (!fl.length) return;
    var minX = 1e9, minZ = 1e9, maxX = -1e9, maxZ = -1e9, minY = 1e9, maxY = -1e9;
    fl.forEach(function (f) {
      minX = Math.min(minX, f.bounds.minX); minZ = Math.min(minZ, f.bounds.minZ);
      maxX = Math.max(maxX, f.bounds.maxX); maxZ = Math.max(maxZ, f.bounds.maxZ);
      minY = Math.min(minY, f.y); maxY = Math.max(maxY, f.y);
    });
    var cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2, cy = (minY + maxY) / 2;
    var w = maxX - minX, d = maxZ - minZ, h = maxY - minY;
    var aspect = this.camera.aspect || 1.6, tan = Math.tan(this.camera.fov * Math.PI / 360);
    this.controls.target.set(cx, cy, cz);
    if (this.view === "top" || sel !== "all" && this.view === "top") {
      var dist = Math.max(d / 2, w / 2 / aspect) / tan * 1.1 + h / 2;
      this.camera.position.set(cx, cy + dist, cz + 0.001);
    } else {
      var r = Math.sqrt(w * w + d * d + h * h) / 2;
      var dist3 = r / Math.sin(this.camera.fov * Math.PI / 360 * Math.min(1, aspect)) * 0.8;
      this.camera.position.set(cx + dist3 * 0.45, cy + dist3 * 0.6, cz + dist3 * 0.75);
    }
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this._refDist = this.camera.position.distanceTo(this.controls.target); this._tf = 0;
  };

  // ── Interaktion ───────────────────────────────────────────────────────────

  P._setRay = function (e) {
    var r = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
  };
  P._visibleSprites = function () { return this._sprites.filter(function (s) { return s.parent && s.parent.visible; }); };
  P._hitNode = function (e) {
    this._setRay(e);
    var hits = this.ray.intersectObjects(this._visibleSprites(), false);
    return hits.length ? hits[0].object : null;
  };
  P._planePoint = function (y) {
    var T = this.T, pl = new T.Plane(new T.Vector3(0, 1, 0), -y), out = new T.Vector3();
    return this.ray.ray.intersectPlane(pl, out) ? out : null;
  };

  P._pointerDown = function (e) {
    if (e.button !== 0) return;
    this._down = { x: e.clientX, y: e.clientY, moved: false };
    var sp = this._hitNode(e);
    if (this.edit && this.tool !== "move") { this._clickNode = null; return; }   // Wand-/Radiergummi-Werkzeug: Klick wird beim Loslassen ausgewertet
    if (this.edit) {
      if (sp) {
        var n = sp.userData.node, p = this.pos[n.id], pt = this._planePoint(p.y + 0.55);
        this._drag = { type: "node", id: n.id, ox: pt ? pt.x - p.x : 0, oz: pt ? pt.z - p.z : 0 };
        this.controls.enabled = false; return;
      }
      var hs = this.ray.intersectObjects(this._handles.filter(function (h) { return h.parent && h.parent.parent && h.parent.parent.visible; }), false);
      if (hs.length) {
        this._freeze();
        this._drag = { type: "resize", key: hs[0].object.userData.handle };
        this.controls.enabled = false; return;
      }
      var vh = this.ray.intersectObjects(this._vh || [], false);
      if (vh.length) {
        var vo = vh[0].object.userData, vf = this._floorOf(vo.key);
        this._freezeAll();
        if (vo.mid != null) {   // Kantenmitte: neuen Eckpunkt einfügen und gleich ziehen
          var a = vf.poly[vo.mid], b = vf.poly[(vo.mid + 1) % vf.poly.length];
          vf.poly.splice(vo.mid + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
          this._drag = { type: "vtx", key: vo.key, i: vo.mid + 1 };
        } else if (e.shiftKey || e.altKey) {   // Umschalt/Alt + Klick: Eckpunkt entfernen
          if (vf.poly.length > 3) { vf.poly.splice(vo.i, 1); this._polyChanged(vf); }
          else if (this.cb.onNotice) this.cb.onNotice("Ein Polygon braucht mindestens 3 Eckpunkte.");
          return;
        } else this._drag = { type: "vtx", key: vo.key, i: vo.i };
        this._buildPlate(vf); this._buildVerts();
        this.controls.enabled = false; return;
      }
      var fhs = this.ray.intersectObjects(this._floorHandles.filter(function (h) { return h.parent && h.parent.visible; }), false);
      if (fhs.length) {
        this._freezeAll();
        this._drag = { type: "fresize", key: fhs[0].object.userData.fhandle };
        this.controls.enabled = false; return;
      }
      var rm = this.ray.intersectObjects(this._roomMeshes.filter(function (m) { return m.parent && m.parent.parent && m.parent.parent.visible; }), false);
      if (rm.length) {
        this._freeze();
        var key = rm[0].object.userData.room, room = this.rooms[key], f = this._floorOf(room.floor);
        var pt2 = this._planePoint(f.y + 0.02);
        var inside = [], self = this;
        Object.keys(this.pos).forEach(function (id) {
          var q = self.pos[id];
          if (q.floor === room.floor && q.x >= room.x && q.x <= room.x + room.w && q.z >= room.z && q.z <= room.z + room.d) inside.push(id);
        });
        this._drag = { type: "room", key: key, ox: pt2 ? pt2.x - room.x : 0, oz: pt2 ? pt2.z - room.z : 0, inside: inside, last: { x: room.x, z: room.z } };
        this.controls.enabled = false; return;
      }
      // Etagenplatte: ganze Etage (Räume, Geräte, Wände) verschieben
      var pl = this.ray.intersectObjects(this._plateMeshes.filter(function (m) { return m.parent && m.parent.visible; }), false);
      if (pl.length) {
        var fk = pl[0].object.userData.plate, fl = this._floorOf(fk), pt5 = this._planePoint(fl.y), self2 = this, orig = {};
        this._freezeAll();
        Object.keys(this.pos).forEach(function (id) { if (self2.pos[id].floor === fk) orig[id] = { x: self2.pos[id].x, z: self2.pos[id].z }; });
        this._drag = { type: "floor", key: fk, ox: pt5 ? pt5.x : 0, oz: pt5 ? pt5.z : 0, dx: 0, dz: 0, orig: orig };
        this.controls.enabled = false; return;
      }
      var cx = this.ray.intersectObjects(this._ctxMeshes, false);
      if (cx.length) { this._clickCtx = cx[0].object.userData.ctx; return; }
    }
    this._clickNode = sp ? sp.userData.node : null;
  };

  P._pointerMove = function (e) {
    if (this._down && (Math.abs(e.clientX - this._down.x) + Math.abs(e.clientY - this._down.y)) > 4) this._down.moved = true;
    var d = this._drag;
    if (d && e.currentTarget === this.renderer.domElement) return;   // Ziehen nur über window
    if (!d) {
      if (e.currentTarget !== this.renderer.domElement) return;   // window-Aufruf ignorieren, Canvas-Aufruf behandelt Hover
      this._updatePreview(e);
      var sp = this._hitNode(e);
      if (sp) { if (this.cb.onHover) this.cb.onHover(e, sp.userData.node); }
      else if (this.cb.onOut) this.cb.onOut();
      return;
    }
    this._setRay(e);
    if (d.type === "node") {
      var p = this.pos[d.id], pt = this._planePoint(p.y + 0.55);
      if (!pt) return;
      p.x = pt.x - d.ox; p.z = pt.z - d.oz; p.auto = false;
      var sp2 = this._nodeObj[d.id]; sp2.position.x = p.x; sp2.position.z = p.z;
      this._updateLinks();
    } else if (d.type === "room") {
      var r = this.rooms[d.key], f = this._floorOf(r.floor), pt3 = this._planePoint(f.y + 0.02);
      if (!pt3) return;
      var nx = pt3.x - d.ox, nz = pt3.z - d.oz, dx = nx - d.last.x, dz = nz - d.last.z;
      r.x = nx; r.z = nz; d.last = { x: nx, z: nz };
      this._layoutRoomObjects(r, f);
      var self = this;
      d.inside.forEach(function (id) {
        var q = self.pos[id]; q.x += dx; q.z += dz; q.auto = false;
        self._nodeObj[id].position.x = q.x; self._nodeObj[id].position.z = q.z;
      });
      this._updateLinks();
    } else if (d.type === "floor") {
      var ff = this._floorOf(d.key), pt6 = this._planePoint(ff.y);
      if (!pt6) return;
      d.dx = pt6.x - d.ox; d.dz = pt6.z - d.oz;
      ff.group.position.set(d.dx, 0, d.dz);
      var self3 = this;
      Object.keys(d.orig).forEach(function (id) { self3.pos[id].x = d.orig[id].x + d.dx; self3.pos[id].z = d.orig[id].z + d.dz; });
      this._updateLinks();
    } else if (d.type === "vtx") {
      var vf2 = this._floorOf(d.key), pv = this._planePoint(vf2.y);
      if (!pv) return;
      vf2.poly[d.i] = [this._snap(pv.x), this._snap(pv.z)];
      this._buildPlate(vf2); this._buildVerts(true);
    } else if (d.type === "fresize") {
      var fr = this._floorOf(d.key), pt7 = this._planePoint(fr.y);
      if (!pt7) return;
      if (fr.poly) {
        if (!d.p0) d.p0 = { poly: fr.poly.map(function (q) { return [q[0], q[1]]; }), b: { minX: fr.bounds.minX, minZ: fr.bounds.minZ, maxX: fr.bounds.maxX, maxZ: fr.bounds.maxZ } };
        var w0 = d.p0.b.maxX - d.p0.b.minX, d0 = d.p0.b.maxZ - d.p0.b.minZ;
        var sx = Math.max(3, pt7.x - d.p0.b.minX) / w0, sz = Math.max(3, pt7.z - d.p0.b.minZ) / d0;
        fr.poly = d.p0.poly.map(function (q) { return [d.p0.b.minX + (q[0] - d.p0.b.minX) * sx, d.p0.b.minZ + (q[1] - d.p0.b.minZ) * sz]; });
        fr.bounds.maxX = d.p0.b.minX + w0 * sx; fr.bounds.maxZ = d.p0.b.minZ + d0 * sz;
      } else {
        fr.bounds.maxX = Math.max(fr.bounds.minX + 3, pt7.x); fr.bounds.maxZ = Math.max(fr.bounds.minZ + 3, pt7.z);
      }
      this._buildPlate(fr); this._buildVerts();
    } else if (d.type === "resize") {
      var r2 = this.rooms[d.key], f2 = this._floorOf(r2.floor), pt4 = this._planePoint(f2.y + 0.02);
      if (!pt4) return;
      r2.w = Math.max(2, pt4.x - r2.x); r2.d = Math.max(2, pt4.z - r2.z);
      this._layoutRoomObjects(r2, f2);
    }
  };

  P._pointerUp = function (e) {
    var d = this._drag, dn = this._down, clicked = this._clickNode, ctx = this._clickCtx;
    this._drag = null; this._down = null; this._clickNode = null; this._clickCtx = null;
    this.controls.enabled = true;
    if (!d && this.edit && this.tool !== "move" && dn && !dn.moved && e && (e.composedPath ? e.composedPath()[0] : e.target) === this.renderer.domElement) {
      this._toolClick(e); return;
    }
    if (!d && ctx != null && dn && !dn.moved) { this.selectBuilding(ctx); return; }
    if (d && d.type === "floor") {
      if (Math.abs(d.dx) + Math.abs(d.dz) > 0.01) this._commitFloorMove(d);
      else this._floorOf(d.key).group.position.set(0, 0, 0);
      return;
    }
    if (d && d.type === "fresize") { this._commitFloors(); this._emitChange(); return; }
    if (d && d.type === "vtx") { this._polyChanged(this._floorOf(d.key)); return; }
    if (d) {
      if (d.type === "room") d.inside.forEach(this._commitNode, this), this._commitRoom(d.key);
      else if (d.type === "resize") this._commitRoom(d.key);
      else if (d.type === "node") {
        if (dn && !dn.moved) { if (this.cb.onSelect) this.cb.onSelect(this._nodeObj[d.id].userData.node); return; }
        this._commitNode(d.id);
      }
      this._emitChange();
      return;
    }
    if (clicked && dn && !dn.moved && this.cb.onClick) this.cb.onClick(clicked);
  };

  // Beim ersten Bearbeiten alle Räume festschreiben, damit die automatische
  // Anordnung später nicht unter gespeicherte Räume rutscht.
  P._freeze = function () {
    var self = this;
    Object.keys(this.rooms).forEach(function (k) {
      if (!self.layout.rooms[k]) { var r = self.rooms[k]; self.layout.rooms[k] = { x: r.x, z: r.z, w: r.w, d: r.d }; }
    });
  };
  P._commitRoom = function (key) { var r = this.rooms[key]; this.layout.rooms[key] = { x: r.x, z: r.z, w: r.w, d: r.d }; };
  P._nodeRecord = function (id, x, z, floor) {
    var d0 = (this._def && this._def[id]) || { fk: "", ak: "" };
    return { x: x, z: z, floor: floor, fa: d0.fk, aa: d0.ak, pin: floor !== d0.fk };
  };
  P._commitNode = function (id) { var p = this.pos[id]; this.layout.nodes[id] = this._nodeRecord(id, p.x, p.z, p.floor); };
  P._emitChange = function () {
    var self = this;
    clearTimeout(this._changeTimer);
    this._changeTimer = setTimeout(function () { if (self.cb.onChange) self.cb.onChange(self.layout); }, 500);
  };

  P._freezeAll = function () {
    this._freeze();
    var self = this;
    this.floors.forEach(function (f) {
      if (!self.layout.floors[f.key]) self.layout.floors[f.key] = { x: f.bounds.minX, z: f.bounds.minZ, w: f.bounds.maxX - f.bounds.minX, d: f.bounds.maxZ - f.bounds.minZ };
      if (f.poly && !self.layout.floors[f.key].poly) self.layout.floors[f.key].poly = f.poly.map(function (q) { return [q[0], q[1]]; });
    });
  };
  P._commitFloors = function () {
    var self = this;
    this.floors.forEach(function (f) {
      var o = self.layout.floors[f.key] = Object.assign({}, self.layout.floors[f.key] || {},
        { x: f.bounds.minX, z: f.bounds.minZ, w: f.bounds.maxX - f.bounds.minX, d: f.bounds.maxZ - f.bounds.minZ });
      if (f.poly) o.poly = f.poly.map(function (q) { return [Math.round(q[0] * 100) / 100, Math.round(q[1] * 100) / 100]; });
      else delete o.poly;
    });
  };
  P._commitFloorMove = function (d) {
    var self = this, f = this._floorOf(d.key), lay = this.layout;
    Object.keys(this.rooms).forEach(function (k) {
      var r = self.rooms[k]; if (r.floor !== d.key) return;
      r.x += d.dx; r.z += d.dz; self._commitRoom(k);
    });
    Object.keys(d.orig).forEach(function (id) { self._commitNode(id); });
    (lay.walls[d.key] || []).forEach(function (w) { w[0] += d.dx; w[2] += d.dx; w[1] += d.dz; w[3] += d.dz; });
    f.bounds = { minX: f.bounds.minX + d.dx, maxX: f.bounds.maxX + d.dx, minZ: f.bounds.minZ + d.dz, maxZ: f.bounds.maxZ + d.dz };
    if (f.poly) f.poly = f.poly.map(function (q) { return [q[0] + d.dx, q[1] + d.dz]; });
    this._commitFloors();
    this._emitChange();
    this.setData(this.data, lay, true);
  };

  // ── Ebenen: Eckpunkte (Polygon), Höhe, Geschosshöhe ───────────────────────
  P._bboxOf = function (poly) {
    var b = { minX: 1e9, minZ: 1e9, maxX: -1e9, maxZ: -1e9 };
    poly.forEach(function (q) { b.minX = Math.min(b.minX, q[0]); b.maxX = Math.max(b.maxX, q[0]); b.minZ = Math.min(b.minZ, q[1]); b.maxZ = Math.max(b.maxZ, q[1]); });
    return b;
  };
  P._polyChanged = function (f) {
    f.bounds = this._bboxOf(f.poly);
    this._commitFloors(); this._emitChange();
    this._buildPlate(f); this._buildVerts();
  };
  // Griffe für die gewählte Ebene: Eckpunkte (rund) und Kantenmitten zum Einfügen (klein, durchscheinend)
  P._buildVerts = function (keep) {
    var T = this.T, self = this;
    (this._vh || []).forEach(function (h) { if (h.parent) h.parent.remove(h); h.geometry.dispose(); h.material.dispose(); });
    this._vh = [];
    if (!this.edit || this.floorSel === "all") return;
    var f = this._floorOf(this.floorSel);
    if (!f || !f.poly) return;
    var n = f.poly.length;
    f.poly.forEach(function (q, i) {
      var h = new T.Mesh(new T.SphereGeometry(0.3, 12, 8), new T.MeshBasicMaterial({ color: 0xff7043, depthTest: false, transparent: true }));
      h.position.set(q[0], f.y + 0.25, q[1]); h.renderOrder = 20; h.userData = { key: f.key, i: i };
      f.group.add(h); self._vh.push(h);
      var r = f.poly[(i + 1) % n];
      var m = new T.Mesh(new T.SphereGeometry(0.2, 10, 6), new T.MeshBasicMaterial({ color: 0x4caf50, depthTest: false, transparent: true, opacity: 0.75 }));
      m.position.set((q[0] + r[0]) / 2, f.y + 0.25, (q[1] + r[1]) / 2); m.renderOrder = 20; m.userData = { key: f.key, mid: i };
      f.group.add(m); self._vh.push(m);
    });
  };
  P.floorProps = function (key) {
    var f = this._floorOf(key); if (!f) return null;
    var st = this.layout.floors[key] || {};
    return { key: key, name: f.name, elev: f.y, h: f.h, poly: !!f.poly, autoElev: typeof st.elev !== "number" };
  };
  P.setFloorProps = function (key, p) {
    var f = this._floorOf(key); if (!f) return;
    this._freezeAll();
    var o = this.layout.floors[key];
    if (p.elev != null && isFinite(p.elev)) o.elev = Math.max(-200, Math.min(500, p.elev));
    if (p.h != null && isFinite(p.h) && p.h > 0) o.h = Math.max(1, Math.min(30, p.h));
    this._emitChange(); this.setData(this.data, this.layout, true);
  };
  P.floorToPolygon = function (key) {
    var f = this._floorOf(key); if (!f) return;
    this._freezeAll();
    this.layout.floors[key].poly = (f.poly || f._pts).map(function (q) { return [Math.round(q[0] * 4) / 4, Math.round(q[1] * 4) / 4]; });
    this._emitChange(); this.setData(this.data, this.layout, true);
  };
  P.floorToRect = function (key) {
    var f = this._floorOf(key); if (!f) return;
    this._freezeAll(); delete this.layout.floors[key].poly;
    this._emitChange(); this.setData(this.data, this.layout, true);
  };
  // Alle Ebenen auf realistische Höhen setzen: Erdgeschoss (Ebene 0) auf 0, Keller darunter, je 3,2 m
  P.autoHeights = function () {
    this._freezeAll();
    var self = this, base = 0, bi = -1;
    this.floors.forEach(function (f, i) { if (bi < 0 && f.level != null && f.level >= 0) bi = i; });
    if (bi >= 0) base = bi;
    this.floors.forEach(function (f, i) {
      var o = self.layout.floors[f.key]; o.elev = (i - base) * REAL_GAP; o.h = DEF_H;
    });
    this.layout.gap = null;
    this._emitChange(); this.setData(this.data, this.layout, true);
  };

  // ── Wände zeichnen / löschen, Gebäude wählen, Drop aus der Geräteliste ─────
  P._snap = function (v) { return Math.round(v * 4) / 4; };
  P._wallFloor = function () {
    var f = this.floorSel !== "all" ? this._floorOf(this.floorSel) : null;
    if (!f && this.cb.onNotice) this.cb.onNotice("Zum Zeichnen von Wänden zuerst oben eine Etage wählen.");
    return f;
  };
  P._toolClick = function (e) {
    this._setRay(e);
    var self = this;
    if (this.tool === "erase") {
      var hs = this.ray.intersectObjects(this._wallMeshes.filter(function (m) { return m.parent && m.parent.visible; }), false);
      if (hs.length) {
        var w = hs[0].object.userData.wall;
        this.layout.walls[w.floor].splice(w.i, 1);
        if (!this.layout.walls[w.floor].length) delete this.layout.walls[w.floor];
        this._emitChange(); this._buildWalls(); this._applyFloorVisibility();
      }
      return;
    }
    var f = this._wallFloor(); if (!f) return;
    var pt = this._planePoint(f.y); if (!pt) return;
    var x = this._snap(pt.x), z = this._snap(pt.z);
    if (!this._wallStart) { this._wallStart = { x: x, z: z, floor: f.key }; return; }
    if (this._wallStart.floor === f.key && (x !== this._wallStart.x || z !== this._wallStart.z)) {
      (this.layout.walls[f.key] = this.layout.walls[f.key] || []).push([this._wallStart.x, this._wallStart.z, x, z]);
      this._wallStart = { x: x, z: z, floor: f.key };
      this._emitChange(); this._buildWalls(); this._applyFloorVisibility();
    }
  };
  P._endWall = function () {
    this._wallStart = null;
    if (this._preview) { this.world.remove(this._preview); this._preview.geometry.dispose(); this._preview = null; }
  };
  P._updatePreview = function (e) {
    if (!(this.edit && this.tool === "wall" && this._wallStart)) return;
    var f = this._floorOf(this._wallStart.floor); if (!f) return;
    this._setRay(e);
    var pt = this._planePoint(f.y); if (!pt) return;
    var T = this.T;
    var a = new T.Vector3(this._wallStart.x, f.y + 0.1, this._wallStart.z), b = new T.Vector3(this._snap(pt.x), f.y + 0.1, this._snap(pt.z));
    if (!this._preview) {
      this._preview = new T.Line(new T.BufferGeometry(), new T.LineBasicMaterial({ color: 0xff7043 }));
      this.world.add(this._preview);
    }
    this._preview.geometry.setFromPoints([a, b]);
  };

  // OSM: Gebäude + Umgebung setzen (Koordinaten in Metern)
  P.setBuilding = function (building, context, geo, ctxH) {
    if (geo) this.layout.geo = Object.assign({ style: (this.layout.geo && this.layout.geo.style) || "off" }, geo);
    this.layout.building = building || null;
    this.layout.context = context || [];
    this.layout.context_h = ctxH || [];
    this.layout.floors = {};          // Etagenplatten folgen wieder dem Umriss
    this._emitChange();
    this.setData(this.data, this.layout, false);
    if (geo && this.geoStyle() !== "off") this._buildGeo();
  };
  P.selectBuilding = function (i) {
    var ctx = (this.layout.context || []).slice(), pts = ctx[i];
    if (!pts) return;
    var old = this.layout.building, hs = (this.layout.context_h || []).slice(), nh = hs[i];
    ctx.splice(i, 1); hs.splice(i, 1);
    if (old && old.points) { ctx.push(old.points); hs.push(old.height || null); }
    this.layout.building = { points: pts, name: "", levels: null, osm_id: "", height: nh || null };
    this.layout.context = ctx; this.layout.context_h = hs;
    this.layout.floors = {};
    this._emitChange();
    this.setData(this.data, this.layout, true);
  };
  // ── Echte Karte (OSM-/Satelliten-Kacheln) als Boden unter den Etagen ───────
  // Je Stil eine Kette von Anbietern: schlägt der erste komplett fehl (z. B. OSM verlangt einen Referer,
  // den HA per Referrer-Policy unterdrückt, oder blockiert), wird automatisch der nächste benutzt.
  var TILE_Z = 19, TILE_R = 2, TILE_SRC = {
    osm: [
      { url: function (z, x, y) { return "https://tile.openstreetmap.org/" + z + "/" + x + "/" + y + ".png"; }, attr: "© OpenStreetMap-Mitwirkende" },
      { url: function (z, x, y) { return "https://" + "abcd"[(x + y) % 4] + ".basemaps.cartocdn.com/rastertiles/voyager/" + z + "/" + x + "/" + y + ".png"; }, attr: "© OpenStreetMap-Mitwirkende © CARTO" },
      { url: function (z, x, y) { return "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/" + z + "/" + y + "/" + x; }, attr: "Karte © Esri, HERE, Garmin, OpenStreetMap-Mitwirkende" }
    ],
    sat: [
      { url: function (z, x, y) { return "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/" + z + "/" + y + "/" + x; }, attr: "Bilder © Esri, Maxar, Earthstar Geographics" }
    ]
  };
  FmvMap.TILE_SRC = TILE_SRC;
  function lon2x(lon, z) { return (lon + 180) / 360 * Math.pow(2, z); }
  function lat2y(lat, z) { var r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z); }
  function x2lon(x, z) { return x / Math.pow(2, z) * 360 - 180; }
  function y2lat(y, z) { var n = Math.PI - 2 * Math.PI * y / Math.pow(2, z); return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); }

  P.geoOrigin = function () { return this.layout.geo || this.defaultGeo || null; };
  P.setDefaultGeo = function (lat, lon) { this.defaultGeo = { lat: lat, lon: lon, ox: 0, oz: 0, style: "off" }; };
  P.geoStyle = function () { var g = this.layout.geo; return g && g.style ? g.style : "off"; };
  P.setGeoStyle = function (style) {
    var g = this.layout.geo || (this.defaultGeo ? Object.assign({}, this.defaultGeo) : null);
    if (!g) return false;
    g.style = style; this.layout.geo = g;
    this._emitChange(); this._buildGeo();
    return true;
  };
  P.localToGeo = function (x, z) {
    var g = this.geoOrigin(); if (!g) return null;
    var kx = Math.cos(g.lat * Math.PI / 180) * 111320, kz = 110540;
    return { lat: g.lat - (z - g.oz) / kz, lon: g.lon + (x - g.ox) / kx };
  };
  P._buildGeo = function (prov) {
    var self = this, T = this.T, g = this.geoOrigin(), style = this.geoStyle();
    if (this._geoGroup) { this._bd.remove(this._geoGroup); this._disposeTree(this._geoGroup); this._geoGroup = null; }
    var chain = TILE_SRC[style];
    if (prov === undefined) this._prov = 0; else this._prov = prov;
    if (!g || style === "off" || !chain) { if (this.cb.onGeo) this.cb.onGeo(""); return; }
    var src = chain[Math.min(this._prov, chain.length - 1)];
    if (this.cb.onGeo) this.cb.onGeo(src.attr);
    var kx = Math.cos(g.lat * Math.PI / 180) * 111320, kz = 110540;
    var cx = Math.floor(lon2x(g.lon, TILE_Z)), cy = Math.floor(lat2y(g.lat, TILE_Z));
    var grp = new T.Group(); this._geoGroup = grp; this._bd.add(grp);
    var total = (2 * TILE_R + 1) * (2 * TILE_R + 1), ok = 0, bad = 0;
    var done = function () {
      if (ok + bad < total || self._geoGroup !== grp || ok > 0) return;
      if (self._prov + 1 < chain.length) {   // alle Kacheln dieses Anbieters fehlgeschlagen → nächster Anbieter
        if (self.cb.onNotice) self.cb.onNotice("Kartenkacheln nicht ladbar – wechsle zu " + chain[self._prov + 1].attr.replace(/^.*© /, ""));
        self._buildGeo(self._prov + 1);
      } else if (self.cb.onNotice) self.cb.onNotice("Kartenkacheln konnten nicht geladen werden (Internetzugang des Browsers prüfen).");
    };
    for (var dx = -TILE_R; dx <= TILE_R; dx++) for (var dy = -TILE_R; dy <= TILE_R; dy++) (function (tx, ty) {
      var x0 = (x2lon(tx, TILE_Z) - g.lon) * kx + g.ox, x1 = (x2lon(tx + 1, TILE_Z) - g.lon) * kx + g.ox;
      var z0 = -(y2lat(ty, TILE_Z) - g.lat) * kz + g.oz, z1 = -(y2lat(ty + 1, TILE_Z) - g.lat) * kz + g.oz;
      // Eigenes <img> mit referrerPolicy: HA setzt "no-referrer"/"same-origin", OSM lehnt Anfragen ohne Referer ab (403).
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.referrerPolicy = "origin";
      img.onload = function () {
        if (self._geoGroup !== grp) return;
        var tex = new T.Texture(img); tex.needsUpdate = true;
        tex.colorSpace = T.SRGBColorSpace || tex.colorSpace;
        var m = new T.Mesh(new T.PlaneGeometry(Math.abs(x1 - x0), Math.abs(z1 - z0)),
          new T.MeshBasicMaterial({ map: tex, depthWrite: false }));
        m.rotation.x = -Math.PI / 2; m.position.set((x0 + x1) / 2, -0.12, (z0 + z1) / 2); m.renderOrder = -10;
        grp.add(m); ok++; done();
      };
      img.onerror = function () { bad++; done(); };
      img.src = src.url(TILE_Z, tx, ty);
    })(cx + dx, cy + dy);
    this._applyRot();
  };

  P.buildingInfo = function () {
    if (!this.fb) return null;
    var pts = this.bld.points, a = 0;
    for (var i = 0; i < pts.length; i++) { var q = pts[i], r = pts[(i + 1) % pts.length]; a += q[0] * r[1] - r[0] * q[1]; }
    return { area: Math.abs(a) / 2, w: this.fb.maxX - this.fb.minX, d: this.fb.maxZ - this.fb.minZ, levels: this.bld.levels, name: this.bld.name };
  };

  // Drop eines Geräts aus der Liste auf die Karte
  P.dropNode = function (id, clientX, clientY) {
    if (!this.pos[id]) return false;
    var T = this.T, best = null, self = this;
    this._setRay({ clientX: clientX, clientY: clientY });
    var cands = this.floors.filter(function (f) { return self.floorSel === "all" || self.floorSel === f.key; });
    cands.forEach(function (f) {
      var pt = self._planePoint(f.y + 0.55); if (!pt) return;
      var b = f.bounds, inside = pt.x >= b.minX - 2 && pt.x <= b.maxX + 2 && pt.z >= b.minZ - 2 && pt.z <= b.maxZ + 2;
      var dist = pt.distanceTo(self.camera.position);
      if (inside && (!best || dist < best.dist)) best = { f: f, pt: pt, dist: dist };
    });
    if (!best) return false;
    this._freeze();
    this.layout.nodes[id] = this._nodeRecord(id, best.pt.x, best.pt.z, best.f.key);
    this._emitChange();
    this.setData(this.data, this.layout, true);
    return true;
  };

  // API für Bearbeiten-Dialog
  P.setNodeFloor = function (id, floorKey) {
    var p = this.pos[id], f = this._floorOf(floorKey);
    if (!p || !f) return;
    this._freeze();
    this.layout.nodes[id] = this._nodeRecord(id, p.x, p.z, floorKey);
    this._emitChange();
    this.setData(this.data, this.layout, true);
  };
  // Zuordnung aus Home Assistant neu übernehmen: alle Geräte ohne bewusst gesetzte Etage zurück in ihren Bereich
  P.syncFromHa = function () {
    var self = this, n = 0;
    Object.keys(this.layout.nodes).forEach(function (id) {
      if (!self.layout.nodes[id].pin) { delete self.layout.nodes[id]; n++; }
    });
    this._emitChange(); this.setData(this.data, this.layout, true);
    return n;
  };
  P.resetNode = function (id) { delete this.layout.nodes[id]; this._emitChange(); this.setData(this.data, this.layout, true); };
  P.resetLayout = function () {
    var l = this.layout;   // OSM-Umriss und Abstand bleiben, alles andere wird zurückgesetzt
    this.layout = { rooms: {}, nodes: {}, floors: {}, walls: {}, building: l.building || null, context: l.context || [], context_h: l.context_h || [], gap: l.gap || null, geo: l.geo || null, rot: l.rot || 0, house: l.house !== false };
    this._emitChange(); this.setData(this.data, this.layout, true);
  };
  P.clearBuilding = function () { this.layout.building = null; this.layout.context = []; this.layout.context_h = []; this.layout.floors = {}; this._emitChange(); this.setData(this.data, this.layout, true); };
  P.placedIds = function () {
    var self = this;
    return Object.keys(this.pos).filter(function (id) { return !self.pos[id].auto; });
  };

  // ── OpenStreetMap / Overpass ───────────────────────────────────────────────
  function polyArea(pts) {
    var a = 0;
    for (var i = 0; i < pts.length; i++) { var q = pts[i], r = pts[(i + 1) % pts.length]; a += q[0] * r[1] - r[0] * q[1]; }
    return Math.abs(a) / 2;
  }
  function inPoly(pt, poly) {
    var inside = false;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], zi = poly[i][1], xj = poly[j][0], zj = poly[j][1];
      if (((zi > pt[1]) !== (zj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - zi) / (zj - zi) + xi)) inside = !inside;
    }
    return inside;
  }
  function distToPoly(pt, poly) {
    var best = 1e9;
    for (var i = 0; i < poly.length; i++) {
      var a = poly[i], b = poly[(i + 1) % poly.length], dx = b[0] - a[0], dz = b[1] - a[1];
      var t = dx || dz ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dz) / (dx * dx + dz * dz))) : 0;
      var ex = a[0] + t * dx - pt[0], ez = a[1] + t * dz - pt[1];
      best = Math.min(best, Math.sqrt(ex * ex + ez * ez));
    }
    return best;
  }
  function simplify(pts, tol) {   // Douglas-Peucker für geschlossene Ringe (ohne Wiederholpunkt)
    if (pts.length <= 4) return pts;
    function dp(arr) {
      if (arr.length < 3) return arr;
      var A = arr[0], B = arr[arr.length - 1], dx = B[0] - A[0], dz = B[1] - A[1], len = Math.sqrt(dx * dx + dz * dz) || 1, mx = -1, mi = 0;
      for (var i = 1; i < arr.length - 1; i++) {
        var d = Math.abs((arr[i][0] - A[0]) * dz - (arr[i][1] - A[1]) * dx) / len;
        if (d > mx) { mx = d; mi = i; }
      }
      if (mx > tol) return dp(arr.slice(0, mi + 1)).slice(0, -1).concat(dp(arr.slice(mi)));
      return [A, B];
    }
    var far = 0, fd = -1;
    for (var i = 1; i < pts.length; i++) {
      var d2 = Math.pow(pts[i][0] - pts[0][0], 2) + Math.pow(pts[i][1] - pts[0][1], 2);
      if (d2 > fd) { fd = d2; far = i; }
    }
    var a = dp(pts.slice(0, far + 1)), b = dp(pts.slice(far).concat([pts[0]]));
    var r = a.slice(0, -1).concat(b.slice(0, -1));
    return r.length >= 3 ? r : pts;
  }

  /** Overpass-JSON ("out geom") → {building, context} in Metern, Norden = oben (−z), Ursprung = Gebäude-Ecke. */
  function osmHeight(t) {
    var h = parseFloat(String(t.height || t["building:height"] || "").replace(",", "."));
    if (!(h > 0)) {
      var lv = parseFloat(t["building:levels"]);
      if (lv > 0) h = lv * 3 + (parseFloat(t["roof:levels"]) > 0 ? 2 : 0);
    }
    return h > 0 && h < 400 ? Math.round(h * 10) / 10 : null;
  }
  FmvMap.parseOsm = function (json, lat0, lon0) {
    var kx = Math.cos(lat0 * Math.PI / 180) * 111320, kz = 110540, polys = [];
    ((json && json.elements) || []).forEach(function (el) {
      var rings = [];
      if (el.type === "way" && el.geometry) rings.push(el.geometry);
      else if (el.type === "relation" && el.members) el.members.forEach(function (m) { if (m.role === "outer" && m.geometry) rings.push(m.geometry); });
      rings.forEach(function (g) {
        var pts = g.map(function (q) { return [(q.lon - lon0) * kx, -(q.lat - lat0) * kz]; });
        if (pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
        if (pts.length < 3) return;
        polys.push({ pts: simplify(pts, 0.15), tags: el.tags || {}, id: el.type + "/" + el.id });
      });
    });
    var home = null, home0 = [0, 0];
    polys.forEach(function (p) { p.area = polyArea(p.pts); });
    polys.filter(function (p) { return inPoly(home0, p.pts); }).forEach(function (p) { if (!home || p.area > home.area) home = p; });
    if (!home) {
      var bd = 40;
      polys.forEach(function (p) { var d = distToPoly(home0, p.pts); if (d < bd) { bd = d; home = p; } });
    }
    if (!home) return { building: null, context: [], context_h: [], found: polys.length };
    var minX = 1e9, minZ = 1e9;
    home.pts.forEach(function (q) { minX = Math.min(minX, q[0]); minZ = Math.min(minZ, q[1]); });
    var ox = 1.5 - minX, oz = 1.5 - minZ;
    var shift = function (pts) { return pts.map(function (q) { return [Math.round((q[0] + ox) * 100) / 100, Math.round((q[1] + oz) * 100) / 100]; }); };
    var t = home.tags, addr = [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" ");
    var lv = parseFloat(t["building:levels"]);
    var building = { points: shift(home.pts), name: t.name || addr || "", levels: isNaN(lv) ? null : lv, osm_id: home.id, height: osmHeight(t) };
    var ctxP = polys.filter(function (p) { return p !== home && p.area > 4 && distToPoly(home0, p.pts) < 150; })
      .sort(function (a, b) { return distToPoly(home0, a.pts) - distToPoly(home0, b.pts); }).slice(0, 60);
    var ctx = ctxP.map(function (p) { return shift(p.pts); }), ctxH = ctxP.map(function (p) { return osmHeight(p.tags); });
    return { building: building, context: ctx, context_h: ctxH, found: polys.length, geo: { lat: lat0, lon: lon0, ox: Math.round(ox * 100) / 100, oz: Math.round(oz * 100) / 100 } };
  };

  window.FmvMap = FmvMap;
})();
