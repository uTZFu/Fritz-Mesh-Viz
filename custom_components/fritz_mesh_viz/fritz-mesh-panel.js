/**
 * Fritz!Box Mesh Visualization – FRITZ!OS 8
 * class syntax, no ?. or ??
 */

const BAND = {
  "2.4":     { color: "#ff9800", dash: "8 5", width: 2.5, label: "2,4 GHz" },
  "5":       { color: "#2196f3", dash: "8 5", width: 2.5, label: "5 GHz"   },
  "6":       { color: "#9c27b0", dash: "8 5", width: 2.5, label: "6 GHz"   },
  "LAN":     { color: "#78909c", dash: null,  width: 3,   label: "LAN"      },
  "unknown": { color: "#bdbdbd", dash: "4 4", width: 1.5, label: "?"        },
};
const C = {
  master:   "#1565c0",
  repeater: "#1976d2",
  active:   "#2e7d32",
  inactive: "#c62828",
};
const DIM = 0.07, FULL = 1;

function bc(b) { return (BAND[b] && BAND[b].color) || "#bdbdbd"; }
function bw(b) { return (BAND[b] && BAND[b].width) || 2; }
function bd(b) { var x = BAND[b]; return x ? x.dash : "4 4"; }
function bl(b) { return (BAND[b] && BAND[b].label) || b; }

function nR(d) {
  if (d.type === "master")   return 22;
  if (d.type === "repeater") return 16;
  return 9;
}
function nFill(d) {
  if (d.type === "master")   return C.master;
  if (d.type === "repeater") return C.repeater;
  return d.active ? C.active : C.inactive;
}
function lsrc(l) { return (l.source && l.source.id) ? l.source.id : l.source; }
function ltgt(l) { return (l.target && l.target.id) ? l.target.id : l.target; }

function loadD3() {
  if (window.d3) return Promise.resolve();
  return new Promise(function(res, rej) {
    var s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js";
    s.onload = res;
    s.onerror = function() { rej(new Error("D3 load failed")); };
    document.head.appendChild(s);
  });
}

class FritzMeshPanel extends HTMLElement {
  constructor() {
    super();
    this._hass = null; this._data = null; this._sim = null;
    this._timer = null; this._ready = false;
    this._svg = null; this._g = null; this._zoom = null;
    this._lg = null; this._ng = null; this._savedT = null;
    this._nd = []; this._ld = [];
    this._activeOnly = false;
    this._bf = {"2.4":true,"5":true,"6":true,"LAN":true,"unknown":true};
  }

  set hass(h) {
    this._hass = h;
    if (!this._ready) { this._ready = true; this._boot(); }
  }
  connectedCallback() {
    if (this._hass && !this._ready) { this._ready = true; this._boot(); return; }
    // HA hängt das Panel beim Zurücknavigieren wieder ein → Auto-Refresh neu starten
    if (this._ready && !this._timer && this._svg) {
      this._fetch();
      this._timer = setInterval(() => this._fetch(), 60000);
    }
  }
  disconnectedCallback() {
    clearInterval(this._timer);
    this._timer = null;
    if (this._sim) this._sim.stop();
  }

  _boot() {
    this.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--primary-background-color);";
    this.innerHTML = this._tpl();
    this._bindCtrl();
    loadD3().then(() => {
      this._initSvg();
      this._fetch();
      this._timer = setInterval(() => this._fetch(), 60000);
    }).catch(() => this._status("D3 Ladefehler"));
  }

  _fetch() {
    if (!this._hass) return;
    this._status("Lade...");
    this._hass.connection.sendMessagePromise({ type: "fritz_mesh_viz/get_mesh_data" })
      .then(data => {
        this._data = data;
        this._render();
        var el = this.querySelector("#lu");
        if (el) el.textContent = new Date().toLocaleTimeString("de-DE");
      })
      .catch(err => this._status("Fehler: " + (err.message || String(err))));
  }

  _initSvg() {
    var wrap = this.querySelector("#gw");
    if (!wrap || !window.d3) return;
    var svg  = d3.select(wrap).append("svg").attr("width","100%").attr("height","100%").style("display","block");
    var g    = svg.append("g").attr("class","zl");
    var zoom = d3.zoom().scaleExtent([0.1,8]).on("zoom", ev => {
      g.attr("transform", ev.transform);
      this._savedT = ev.transform;
    });
    svg.call(zoom);
    svg.on("dblclick.zoom", null);
    svg.on("dblclick", () => { this._savedT=null; svg.transition().duration(400).call(zoom.transform, d3.zoomIdentity); });
    svg.on("click", () => this._undim());
    this._svg=svg; this._g=g; this._zoom=zoom;
    this._lg = g.append("g").attr("class","links");
    this._ng = g.append("g").attr("class","nodes");
  }

  _render() {
    if (!this._data || !this._g) return;
    var raw  = this._data.nodes || [];
    var rawL = this._data.links || [];
    if (!raw.length) { this._status("Keine Geräte"); return; }

    // ── filter nodes ─────────────────────────────────────────────────────
    var nodes = raw.filter(n => {
      if (n.type === "master" || n.type === "repeater") return true;
      if (this._activeOnly && !n.active) return false;
      // For inactive nodes: show regardless of band filter (they have no band)
      if (!n.active) return !this._activeOnly;
      return !!this._bf[n.band];
    });

    var nids = {};
    nodes.forEach(n => { nids[n.id] = true; });

    // ── build visual links from backend pre-expanded links ────────────────
    // Each link entry already has _band_index and _band_total from backend.
    // We need a UNIQUE key per source→target→band combination.
    // Problem was: same source/target appear multiple times for multi-band,
    // and D3 data join needs unique keys.
    var links = [];
    var perTarget = {};  // target uid → count of links pointing to it

    rawL.forEach(l => {
      var s = lsrc(l), t = ltgt(l);
      if (!nids[s] || !nids[t]) return;
      // No link for inactive clients
      var tn = null;
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].id === t) { tn = nodes[i]; break; }
      }
      if (!tn || (tn.type === "client" && !tn.active)) return;
      if (!this._bf[l.band]) return;
      if (!perTarget[t]) perTarget[t] = [];
      perTarget[t].push(l);
    });

    // Now flatten with correct _bi/_bt per target
    Object.keys(perTarget).forEach(t => {
      var arr = perTarget[t];
      arr.forEach((l, i) => {
        var lCopy = Object.assign({}, l);
        lCopy._bi  = i;
        lCopy._bt  = arr.length;
        // Unique key: source + target + band + index (handles same band twice)
        lCopy._key = lsrc(l) + "->" + t + ":" + l.band + ":" + i;
        links.push(lCopy);
      });
    });

    var total  = raw.filter(n => n.type === "client").length;
    var active = raw.filter(n => n.type === "client" && n.active).length;
    this._status(active + "/" + total + " aktiv · " + nodes.length + " angezeigt · " + links.length + " Verbindungen");

    var lo = this.querySelector("#lo");
    if (lo) lo.style.display = "none";

    var wrap = this.querySelector("#gw");
    var W = wrap.clientWidth || 900, H = wrap.clientHeight || 600;

    var nd = nodes.map(n => Object.assign({}, n));
    var ld = links.map(l => Object.assign({}, l));
    this._nd = nd; this._ld = ld;

    nd.forEach(n => { if (n.type === "master") { n.fx = W/2; n.fy = H/2; } });
    if (this._sim) this._sim.stop();

    var byId = {};
    nd.forEach(n => { byId[n.id] = n; });

    var dist = lk => {
      var t = byId[ltgt(lk)];
      if (!t) return 140;
      var sp = (t.tx || 0) + (t.rx || 0);
      return sp > 1000 ? 80 : sp > 300 ? 110 : sp > 50 ? 140 : 170;
    };

    // Physics: deduplicate links (one per source→target pair)
    var sl = [], ss = {};
    ld.forEach(l => {
      var k = lsrc(l) + "->" + ltgt(l);
      if (!ss[k]) { ss[k]=true; sl.push(l); }
    });

    this._sim = d3.forceSimulation(nd)
      .force("link", d3.forceLink(sl).id(d => d.id).distance(dist).strength(0.85))
      .force("charge", d3.forceManyBody().strength(d =>
        d.type==="master" ? -1800 : d.type==="repeater" ? -1000 : -250))
      .force("center", d3.forceCenter(W/2, H/2).strength(0.04))
      .force("collide", d3.forceCollide().radius(d => nR(d) + 22))
      .alphaDecay(0.025);

    // ── links ─────────────────────────────────────────────────────────────
    var lSel = this._lg.selectAll("line.link").data(ld, d => d._key);
    lSel.exit().remove();
    var allL = lSel.enter().append("line").attr("class","link").merge(lSel)
      .attr("stroke",          d => bc(d.band))
      .attr("stroke-width",    d => bw(d.band))
      .attr("stroke-opacity",  0.82)
      .attr("stroke-dasharray",d => bd(d.band))
      .attr("stroke-linecap",  "round");

    // ── nodes ─────────────────────────────────────────────────────────────
    var nSel = this._ng.selectAll("g.node").data(nd, d => d.id);
    nSel.exit().remove();
    var nEnt = nSel.enter().append("g").attr("class","node").style("cursor","pointer")
      .call(d3.drag()
        .on("start",(ev,d) => { if(!ev.active) this._sim.alphaTarget(0.3).restart(); d.fx=d.x; d.fy=d.y; })
        .on("drag", (ev,d) => { d.fx=ev.x; d.fy=ev.y; })
        .on("end",  (ev,d) => { if(!ev.active) this._sim.alphaTarget(0); if(d.type!=="master"){d.fx=null;d.fy=null;} })
      )
      .on("click",     (ev,d) => { ev.stopPropagation(); this._click(d); })
      .on("mouseover", (ev,d) => { this._dim(d); this._showTip(ev,d); })
      .on("mousemove", (ev)   => { this._moveTip(ev); })
      .on("mouseout",  ()     => { this._undim(); });

    nEnt.each(function(d) {
      var g = d3.select(this);
      if (d.type === "master") g.append("rect").attr("class","body");
      else                     g.append("circle").attr("class","body");
    });
    nEnt.append("text").attr("class","icon").attr("text-anchor","middle")
      .attr("dominant-baseline","central").attr("pointer-events","none")
      .attr("fill","white").style("user-select","none");
    nEnt.append("text").attr("class","lbl").attr("text-anchor","middle")
      .attr("pointer-events","none").attr("fill","var(--primary-text-color)")
      .style("font-size","10px").style("user-select","none");

    var allN = nEnt.merge(nSel);

    allN.each(function(d) {
      var r=nR(d), f=nFill(d);
      var body = d3.select(this).select(".body");
      if (d.type === "master") {
        body.attr("x",-r).attr("y",-r).attr("width",r*2).attr("height",r*2)
            .attr("rx",7).attr("ry",7).attr("fill",f)
            .attr("stroke","rgba(255,255,255,0.35)").attr("stroke-width",2.5);
      } else {
        body.attr("r",r).attr("fill",f)
            .attr("stroke","rgba(255,255,255,0.35)")
            .attr("stroke-width", d.type==="repeater" ? 2.5 : 1.5);
      }
    });

    allN.select("text.icon")
      .attr("font-size", d => d.type==="master"?"14px":d.type==="repeater"?"10px":"0")
      .text(d => d.type==="master"?"⌂":d.type==="repeater"?"⤢":"");

    allN.select("text.lbl")
      .attr("dy", d => nR(d)+14)
      .text(d => { var n=d.name||d.id; return n.length>18?n.slice(0,16)+"...":n; });

    // ── tick ──────────────────────────────────────────────────────────────
    this._sim.on("tick", () => {
      allL.each(function(d) {
        var sx=d.source.x||0, sy=d.source.y||0, tx=d.target.x||0, ty=d.target.y||0;
        var dx=tx-sx, dy=ty-sy, len=Math.sqrt(dx*dx+dy*dy)||1;
        var off = (d._bi - (d._bt - 1) / 2) * 5;
        var ox=-dy/len*off, oy=dx/len*off;
        d3.select(this).attr("x1",sx+ox).attr("y1",sy+oy).attr("x2",tx+ox).attr("y2",ty+oy);
      });
      allN.attr("transform", d => "translate("+(d.x||0)+","+(d.y||0)+")");
    });

    this._sim.on("end", () => {
      if (this._savedT) this._svg.call(this._zoom.transform, this._savedT);
      else this._fit(W, H);
    });
  }

  // ── hover dim ────────────────────────────────────────────────────────────

  _dim(hov) {
    var hid = hov.id, conn = {};
    conn[hid] = true;
    this._ld.forEach(l => {
      var s=lsrc(l), t=ltgt(l);
      if (s===hid) conn[t]=true;
      if (t===hid) conn[s]=true;
    });
    this._ng.selectAll("g.node").attr("opacity", d => conn[d.id] ? FULL : DIM);
    this._lg.selectAll("line.link").attr("opacity", d => (lsrc(d)===hid||ltgt(d)===hid) ? FULL : DIM);
  }

  _undim() {
    this._hideTip();
    if (this._ng) this._ng.selectAll("g.node").attr("opacity", FULL);
    if (this._lg) this._lg.selectAll("line.link").attr("opacity", FULL);
  }

  // ── click → HA device page ───────────────────────────────────────────────

  _click(d) {
    if (!this._hass) return;
    // Query HA device registry and find best match
    this._hass.connection.sendMessagePromise({ type: "config/device_registry/list" })
      .then(devices => {
        var match = null;
        var mac   = (d.mac || "").toLowerCase().replace(/:/g,"");
        var name  = (d.name || "").toLowerCase();
        var ip    = d.ip || "";

        for (var i = 0; i < devices.length; i++) {
          var dev = devices[i];
          // Check identifiers array for MAC match (Fritz integration stores MAC here)
          var ids = dev.identifiers || [];
          for (var j = 0; j < ids.length; j++) {
            var idstr = String(ids[j]).toLowerCase().replace(/:/g,"").replace(/-/g,"");
            if (mac && idstr.indexOf(mac) >= 0) { match = dev; break; }
          }
          if (match) break;
          // Fallback: name match
          var dname = ((dev.name || "") + " " + (dev.name_by_user||"")).toLowerCase();
          if (name && name.length > 2 && dname.indexOf(name) >= 0) { match = dev; break; }
        }

        var url = match
          ? "/config/devices/device/" + match.id
          : "/config/devices/dashboard?search=" + encodeURIComponent(ip || name || d.id);

        window.history.pushState({}, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      })
      .catch(() => {
        var q = d.ip || d.name || d.id;
        window.history.pushState({}, "", "/config/devices/dashboard?search=" + encodeURIComponent(q));
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
  }

  // ── tooltip ──────────────────────────────────────────────────────────────

  _showTip(ev, d) {
    var tt = this.querySelector("#tt"); if (!tt) return;
    var row = (l,v) => '<div class="tr"><span class="tl">'+l+'</span><span class="tv">'+v+'</span></div>';
    var sec = t     => '<div class="ts">'+t+'</div>';
    var types = {master:"Fritz!Box (Master)", repeater:"Repeater", client:"Client"};

    var h = '<div class="tn">'+(d.name||d.id)+'</div>';
    h += sec("Ger&auml;t");
    h += row("Typ", types[d.type]||d.type);
    h += row("Status", d.active
      ? '<span style="color:#2e7d32">&#9679; Verbunden</span>'
      : '<span style="color:#c62828">&#9679; Getrennt</span>');
    if (d.model)    h += row("Modell", d.model);
    if (d.firmware) h += row("Firmware", d.firmware);
    if (d.ip)       h += row("IP", d.ip);
    if (d.mac)      h += row("MAC", "<code>"+d.mac+"</code>");
    if (d.category && d.category !== "wlan" && d.category !== "lan" && d.category !== "")
                    h += row("Kategorie", d.category);

    if (d.active) {
      var bands = d.all_bands || [];
      if (bands.length > 0) {
        h += sec("Verbindung");
        bands.forEach(b => {
          var col = bc(b.band);
          h += '<div class="tr">'
             + '<span class="tl" style="color:'+col+'">&#9679; '+(b.desc||b.band)+'</span>'
             + '<span class="tv">&#8595;'+b.speed_rx+' &#8593;'+b.speed_tx+' Mbit/s</span>'
             + '</div>';
        });
      }
    }

    h += '<div class="tk">Klicken &#8594; In Home Assistant &#246;ffnen</div>';
    tt.innerHTML = h;
    tt.style.display = "block";
    this._moveTip(ev);
  }

  _moveTip(ev) {
    var tt=this.querySelector("#tt"); if(!tt) return;
    var r=this.querySelector("#gw").getBoundingClientRect();
    var x=ev.clientX-r.left+16, y=ev.clientY-r.top-10;
    if (x+262>r.width)  x=ev.clientX-r.left-278;
    if (y+320>r.height) y=Math.max(4,ev.clientY-r.top-320);
    tt.style.left=x+"px"; tt.style.top=y+"px";
  }

  _hideTip() { var tt=this.querySelector("#tt"); if(tt) tt.style.display="none"; }

  _fit(W,H) {
    if(!this._g||!this._svg||!this._zoom) return;
    try {
      var b=this._g.node().getBBox();
      if(!b.width||!b.height) return;
      var s=0.82/Math.max(b.width/W,b.height/H);
      var tx=W/2-s*(b.x+b.width/2), ty=H/2-s*(b.y+b.height/2);
      var t=d3.zoomIdentity.translate(tx,ty).scale(s);
      this._savedT=t;
      this._svg.transition().duration(600).call(this._zoom.transform,t);
    } catch(e){}
  }

  _bindCtrl() {
    var q=(id)=>this.querySelector(id);
    var btn=(id,fn)=>{var el=q(id);if(el)el.addEventListener("click",fn);};
    btn("#br",()=>this._fetch());
    btn("#bfit",()=>{this._savedT=null;var w=q("#gw");this._fit(w.clientWidth,w.clientHeight);});
    btn("#ca",ev=>{
      this._activeOnly=!this._activeOnly;
      ev.currentTarget.classList.toggle("chip-on",this._activeOnly);
      this._render();
    });
    [["#c24","2.4"],["#c5","5"],["#c6","6"],["#cL","LAN"]].forEach(([id,band])=>{
      btn(id,ev=>{
        this._bf[band]=!this._bf[band];
        ev.currentTarget.classList.toggle("chip-on",this._bf[band]);
        this._render();
      });
    });
  }

  _status(t){var el=this.querySelector("#st");if(el)el.textContent=t;}

  _tpl(){return `<style>
.pr{display:flex;flex-direction:column;height:100%;font-family:var(--paper-font-body1_-_font-family,Roboto,sans-serif);background:var(--primary-background-color);color:var(--primary-text-color);overflow:hidden}
.tb{display:flex;align-items:center;gap:10px;padding:0 16px;height:56px;background:var(--app-header-background-color,var(--primary-color));color:var(--app-header-text-color,#fff);box-shadow:0 2px 6px rgba(0,0,0,.3);flex-shrink:0;z-index:10}
.tt2{flex:1;font-size:20px;font-weight:400}
.tbb{background:rgba(255,255,255,.15);border:none;border-radius:4px;color:inherit;padding:6px 12px;cursor:pointer;font-size:13px;display:flex;align-items:center;gap:5px}
.tbb:hover{background:rgba(255,255,255,.28)}
.fb{display:flex;align-items:center;gap:8px;padding:7px 16px;background:var(--card-background-color);border-bottom:1px solid var(--divider-color,#e0e0e0);flex-shrink:0;flex-wrap:wrap}
.fl{font-size:12px;color:var(--secondary-text-color)}
.chip{display:flex;align-items:center;gap:5px;padding:4px 10px;border-radius:16px;border:1px solid var(--divider-color,#e0e0e0);font-size:12px;cursor:pointer;background:transparent;color:var(--primary-text-color)}
.chip.chip-on{background:var(--primary-color);border-color:var(--primary-color);color:#fff}
.cd{width:8px;height:8px;border-radius:50%}
#gw{flex:1;position:relative;overflow:hidden;background:var(--primary-background-color)}
#lo{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:16px;color:var(--secondary-text-color);background:var(--primary-background-color);z-index:5}
#tt{position:absolute;display:none;background:var(--card-background-color,#fff);border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:0;pointer-events:none;box-shadow:0 4px 20px rgba(0,0,0,.2);width:255px;z-index:50;overflow:hidden;font-size:12.5px;line-height:1.5}
.tn{padding:10px 12px 6px;font-size:15px;font-weight:600;border-bottom:1px solid var(--divider-color,#eee)}
.ts{padding:5px 12px 3px;font-size:10px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--secondary-text-color);background:rgba(0,0,0,.03);border-top:1px solid var(--divider-color,#eee)}
.tr{display:flex;justify-content:space-between;align-items:center;padding:4px 12px;gap:8px}
.tl{color:var(--secondary-text-color);font-size:12px;white-space:nowrap}
.tv{font-weight:500;font-size:12px;text-align:right;word-break:break-all}
.tv code{font-size:10px;font-family:monospace}
.tk{padding:7px 12px;border-top:1px solid var(--divider-color,#eee);text-align:center;font-size:11.5px;color:var(--primary-color);font-weight:500}
.sb{display:flex;justify-content:space-between;align-items:center;padding:5px 16px;font-size:11.5px;color:var(--secondary-text-color);border-top:1px solid var(--divider-color,#e0e0e0);background:var(--card-background-color);flex-shrink:0}
</style>
<div class="pr">
  <div class="tb">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M1 9l2 2c4.97-4.97 13.03-4.97 18 0l2-2C16.93 2.93 7.08 2.93 1 9zm8 8l3 3 3-3a4.237 4.237 0 00-6 0zm-4-4l2 2a7.074 7.074 0 0110 0l2-2C15.14 9.14 8.87 9.14 5 13z"/></svg>
    <span class="tt2">Fritz!Box Mesh Netzwerk</span>
    <button class="tbb" id="bfit"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M3 3h6v2H5v4H3V3zm12 0h6v6h-2V5h-4V3zM3 15h2v4h4v2H3v-6zm16 4h-4v2h6v-6h-2v4z"/></svg>Einpassen</button>
    <button class="tbb" id="br"><svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35A7.96 7.96 0 0012 4c-4.42 0-8 3.58-8 8s3.58 8 8 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>Aktualisieren</button>
  </div>
  <div class="fb">
    <span class="fl">Filter:</span>
    <button class="chip" id="ca">Nur aktive</button>
    <button class="chip chip-on" id="c24"><span class="cd" style="background:#ff9800"></span>2,4 GHz</button>
    <button class="chip chip-on" id="c5"><span class="cd" style="background:#2196f3"></span>5 GHz</button>
    <button class="chip chip-on" id="c6"><span class="cd" style="background:#9c27b0"></span>6 GHz</button>
    <button class="chip chip-on" id="cL"><span class="cd" style="background:#78909c"></span>LAN</button>
  </div>
  <div id="gw" style="flex:1">
    <div id="lo">Verbinde mit Fritz!Box...</div>
    <div id="tt"></div>
  </div>
  <div class="sb"><span id="st">Initialisiere...</span><span id="lu"></span></div>
</div>`;}
}

// Guard: bei erneutem Laden (z.B. nach Update/Reload) nicht doppelt registrieren
if (!customElements.get("fritz-mesh-visualization")) {
  customElements.define("fritz-mesh-visualization", FritzMeshPanel);
}
