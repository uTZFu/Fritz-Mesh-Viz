/**
 * Räumliche Karte (2D-Draufsicht / drehbares 3D) für Fritz Mesh Viz.
 * Etagen und Bereiche stammen aus Home Assistant; Räume und Geräte lassen sich im
 * Bearbeiten-Modus per Drag & Drop verschieben. Gespeichert wird über den Aufrufer
 * (cb.onChange). Kein ?. / ?? – läuft auch in älteren Browsern.
 *
 * Koordinaten: x/z liegen in der Etagenebene (gleiche Werte = gleiche Stelle auf jeder
 * Etage), y ist die Höhe (Etagen-Index * GAP).
 */
(function () {
  "use strict";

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
    this.ray = new T.Raycaster();
    this.ndc = new T.Vector2();

    var self = this;
    this._onDown = function (e) { self._pointerDown(e); };
    this._onMove = function (e) { self._pointerMove(e); };
    this._onUp = function (e) { self._pointerUp(e); };
    var cv = this.renderer.domElement;
    cv.addEventListener("pointerdown", this._onDown);
    window.addEventListener("pointermove", this._onMove);
    window.addEventListener("pointerup", this._onUp);
    cv.addEventListener("pointerleave", function () { if (!self._drag && cb.onOut) cb.onOut(); });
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
      self.renderer.render(self.scene, self.camera);
      self.labels.render(self.scene, self.camera);
      self._raf = requestAnimationFrame(loop);
    })();
  };
  P.stop = function () { this._running = false; if (this._raf) cancelAnimationFrame(this._raf); };

  P.dispose = function () {
    this.stop();
    window.removeEventListener("pointermove", this._onMove);
    window.removeEventListener("pointerup", this._onUp);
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
    this._compute();
    this._build();
    if (!keepCamera || !this._fitted) { this._fitted = true; this.fit(); }
  };
  P.setFloor = function (sel) { this.floorSel = sel || "all"; this._applyFloorVisibility(); this.fit(); };
  P.setEdit = function (on) {
    this.edit = !!on;
    var i; for (i = 0; i < this._handles.length; i++) this._handles[i].visible = this.edit;
    this.renderer.domElement.style.cursor = this.edit ? "move" : "";
  };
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
    // Gespeicherte Etagen-Überschreibungen berücksichtigen
    nodes.forEach(function (n) {
      var s = lay.nodes[n.id];
      if (s && s.floor != null && (s.floor === "" || floorMeta[s.floor])) floorKeys[s.floor] = 1;
    });
    var keys = Object.keys(floorKeys).sort(function (a, b) {
      var la = a === "" ? -1e9 : floorMeta[a].level, lb = b === "" ? -1e9 : floorMeta[b].level;
      return la - lb;
    });
    this.floors = keys.map(function (k, i) {
      return { key: k, name: k === "" ? "Ohne Etage" : floorMeta[k].name, idx: i, y: i * GAP, bounds: null };
    });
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
      var cx = 0, cz = 0, rowD = 0;
      rk.forEach(function (key) {
        var ak = key.split("/")[1], n = counts[key].length;
        var cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.4)));
        var rows = Math.ceil(n / cols);
        var w = Math.max(MIN_W, cols * SPACING + 1.2), dd = Math.max(MIN_D, rows * SPACING + 1.2);
        if (cx > 0 && cx + w > ROW_MAX) { cx = 0; cz += rowD + 1.5; rowD = 0; }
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
      var list = counts[rk].filter(function (n) { return !lay.nodes[n.id]; });
      // Reihenfolge: Hubs zuerst, dann Name
      list.sort(function (a, b) {
        var ha = (a.role === "master" || a.role === "repeater" || a.role === "ha" || a.role === "zb_coordinator") ? 0 : 1;
        var hb = (b.role === "master" || b.role === "repeater" || b.role === "ha" || b.role === "zb_coordinator") ? 0 : 1;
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
      var s = lay.nodes[n.id];
      if (!s) return;
      var fk = (s.floor != null && floorByKey[s.floor]) ? s.floor : def[n.id].fk;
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
  };

  P._label = function (text, css) {
    return new this.F.CSS2DObject(el("div", "font:600 12px Roboto,sans-serif;white-space:nowrap;color:var(--primary-text-color,#333);text-shadow:0 0 3px var(--card-background-color,#fff),0 0 3px var(--card-background-color,#fff);" + (css || ""), text));
  };

  P._texture = function (n) {
    var T = this.T, cb = this.cb;
    var keys = cb.keys(n), r = cb.radius(n), hub = cb.isHub(n);
    var ring = keys.length > 1 || (hub && keys.length >= 1);
    var id = [cb.color(n), keys.join(","), n.active ? 1 : 0, cb.icon(n), ring ? 1 : 0].join("|");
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
    g.beginPath(); g.arc(m, m, rr, 0, Math.PI * 2); g.fillStyle = cb.color(n); g.fill();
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
      var b = f.bounds, w = b.maxX - b.minX, d = b.maxZ - b.minZ;
      var grp = new T.Group(); grp.userData.floor = f.key; f.group = grp;
      var plate = new T.Mesh(new T.PlaneGeometry(w, d), new T.MeshBasicMaterial({ color: 0x90a4ae, transparent: true, opacity: 0.1, side: T.DoubleSide, depthWrite: false }));
      plate.rotation.x = -Math.PI / 2;
      plate.position.set(b.minX + w / 2, f.y, b.minZ + d / 2);
      grp.add(plate);
      var edge = new T.LineSegments(new T.EdgesGeometry(new T.PlaneGeometry(w, d)), matLine(0x78909c, 0.7));
      edge.rotation.x = -Math.PI / 2; edge.position.copy(plate.position);
      grp.add(edge);
      var fl = self._label(f.name, "font-size:14px;font-weight:700;opacity:.8");
      fl.position.set(b.minX, f.y, b.maxZ + 0.2);
      grp.add(fl);
      f.plate = plate;
      self.world.add(grp);
    });
    Object.keys(this.rooms).forEach(function (k) { self._buildRoom(self.rooms[k]); });

    // Knoten
    this._nodeObj = {};
    (this.data.nodes || []).forEach(function (n) {
      var p = self.pos[n.id]; if (!p) return;
      var sp = new T.Sprite(new T.SpriteMaterial({ map: self._texture(n), transparent: true, depthWrite: false }));
      var s = cb.radius(n) * 0.15;
      sp.scale.set(s, s, 1);
      sp.position.set(p.x, p.y + 0.55, p.z);
      sp.userData.node = n;
      sp.renderOrder = 5;
      self.floors.forEach(function (f) { if (f.key === p.floor) f.group.add(sp); });
      self._sprites.push(sp);
      self._nodeObj[n.id] = sp;
      if (cb.isHub(n) || n.role === "zb_coordinator" || n.role === "bt_scanner") {
        var lb = self._label(n.name || n.id, "font-weight:500;font-size:11px");
        lb.position.set(0, -0.6 - s * 0.05, 0);
        sp.add(lb);
      }
    });

    this._buildLinks();
    this._applyFloorVisibility();
    this.setEdit(this.edit);
  };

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
    var pos = new Float32Array(n * 6), col = new Float32Array(n * 8);
    this._linkList.forEach(function (it, i) {
      var c = new T.Color(cb.keyColor(cb.linkKey(it.l)));
      var a = cb.linkAlpha(it.l);
      for (var j = 0; j < 2; j++) { col[i * 8 + j * 4] = c.r; col[i * 8 + j * 4 + 1] = c.g; col[i * 8 + j * 4 + 2] = c.b; col[i * 8 + j * 4 + 3] = a; }
    });
    var geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(pos, 3));
    geo.setAttribute("color", new T.BufferAttribute(col, 4));
    this._lines = new T.LineSegments(geo, new T.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
    this._lines.frustumCulled = false;
    this._lines.renderOrder = 2;
    this.world.add(this._lines);
    this._updateLinks();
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
      var colA = this._lines.geometry.attributes.color.array, cb = this.cb;
      this._linkList.forEach(function (it, i) {
        var vis = sel === "all" || (self.pos[it.s].floor === sel && self.pos[it.t].floor === sel);
        var a = vis ? cb.linkAlpha(it.l) : 0;
        colA[i * 8 + 3] = a; colA[i * 8 + 7] = a;
      });
      this._lines.geometry.attributes.color.needsUpdate = true;
    }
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
    }
    this._clickNode = sp ? sp.userData.node : null;
  };

  P._pointerMove = function (e) {
    if (this._down && (Math.abs(e.clientX - this._down.x) + Math.abs(e.clientY - this._down.y)) > 4) this._down.moved = true;
    var d = this._drag;
    if (!d) {
      if (e.target !== this.renderer.domElement) return;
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
    } else if (d.type === "resize") {
      var r2 = this.rooms[d.key], f2 = this._floorOf(r2.floor), pt4 = this._planePoint(f2.y + 0.02);
      if (!pt4) return;
      r2.w = Math.max(2, pt4.x - r2.x); r2.d = Math.max(2, pt4.z - r2.z);
      this._layoutRoomObjects(r2, f2);
    }
  };

  P._pointerUp = function () {
    var d = this._drag, dn = this._down, clicked = this._clickNode;
    this._drag = null; this._down = null; this._clickNode = null;
    this.controls.enabled = true;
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
  P._commitNode = function (id) { var p = this.pos[id]; this.layout.nodes[id] = { x: p.x, z: p.z, floor: p.floor }; };
  P._emitChange = function () {
    var self = this;
    clearTimeout(this._changeTimer);
    this._changeTimer = setTimeout(function () { if (self.cb.onChange) self.cb.onChange(self.layout); }, 500);
  };

  // API für Bearbeiten-Dialog
  P.setNodeFloor = function (id, floorKey) {
    var p = this.pos[id], f = this._floorOf(floorKey);
    if (!p || !f) return;
    this._freeze();
    this.layout.nodes[id] = { x: p.x, z: p.z, floor: floorKey };
    this._emitChange();
    this.setData(this.data, this.layout, true);
  };
  P.resetNode = function (id) { delete this.layout.nodes[id]; this._emitChange(); this.setData(this.data, this.layout, true); };
  P.resetLayout = function () { this.layout = { rooms: {}, nodes: {} }; this._emitChange(); this.setData(this.data, this.layout, true); };

  window.FmvMap = FmvMap;
})();
