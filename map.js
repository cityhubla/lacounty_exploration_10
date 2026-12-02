const BASEMAPS = {
  below:   "./style.json",
  streets: "./style-streets.json",
};

// Register PMTiles protocol once (required before any pmtiles:// source is added)
const _pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", _pmtilesProtocol.tile.bind(_pmtilesProtocol));

let _sdnDebounce         = null;
let _hoveredWatershedId  = null;
let _selectedWatershedId = null;
let _flowStationsData    = null;
let _watershedData       = null;
let _bounceAnimFrame     = null;
let _bounceKey           = null;
let _antPathCancelers    = [];
let _sparklineCache        = new Map();
let _sparklineRenderGen    = 0;
let _popupRenderGen        = 0;
let _radarOn               = true;
let _stationsLoadedAt      = null;
let _genasysData           = null;
let _selectedStationCoords = null;

let activeMode = "streets";

const map = new maplibregl.Map({
  container: "map",
  style: BASEMAPS.streets,
  center: [-118.2998, 33.7399],
  pitch: 30,
  zoom: 12,
  minZoom: 7,
  hash: true,
  logoPosition: "top-right",
  preserveDrawingBuffer: true,
});

// ── Mode switching ───────────────────────────────────────────

function setMode(mode) {
  if (mode === activeMode) return;
  activeMode = mode;

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const networkToggle = document.getElementById("network-toggle");
  if (networkToggle) networkToggle.disabled = mode !== "below";

  map.setStyle(BASEMAPS[mode], { diff: false });
}

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

// ── FGB loading ──────────────────────────────────────────────

async function loadFGB(url, sourceName) {
  if (!map.getSource(sourceName)) return;
  const features = [];
  try {
    const resp = await fetch(url);
    for await (const feature of flatgeobuf.deserialize(resp.body)) {
      features.push(feature);
    }
  } catch (err) {
    console.error("FGB load error", url, err);
  }
  map.getSource(sourceName).setData({ type: "FeatureCollection", features });
}

function loadAll() {
  loadFGB("./data/major-channel-v2.fgb", "majorchannel");
  loadFGB("./data/countyBoundary.fgb", "countyboundary");
}

async function fetchRadarTimestamp() {
  try {
    const r = await fetch(
      "https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows" +
      "?SERVICE=WMS&REQUEST=GetCapabilities"
    );
    if (!r.ok) return;
    const doc = new DOMParser().parseFromString(await r.text(), "text/xml");
    const dimEl = [...doc.querySelectorAll("Dimension")]
      .find(el => el.getAttribute("name")?.toLowerCase() === "time");
    if (!dimEl) return;
    const isoStr = dimEl.getAttribute("default") ||
      dimEl.textContent.trim().split(",").pop().trim();
    if (!isoStr) return;
    const ts = new Date(isoStr);
    if (isNaN(ts)) return;
    const el = document.getElementById("radar-timestamp");
    if (el) el.textContent = "as of " + ts.toLocaleString("en-US", {
      month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    });
  } catch (err) {
    console.warn("[Radar] timestamp fetch error:", err);
  }
}

async function loadGenasysAlerts() {
  const url =
    "https://services.arcgis.com/RmCCgQtiZLDCtblq/ArcGIS/rest/services/" +
    "Public_Emergency_Map_GENASYS_Alert_Warning_Area/FeatureServer/0/query" +
    "?where=1%3D1&outFields=AlertReason%2CAlertMessage%2Cknown_as%2CIncidentNm%2CMapLabel%2Clast_update" +
    "&f=geojson&outSR=4326";
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    _genasysData = await r.json();
    if (map.getSource("genasys-alerts"))
      map.getSource("genasys-alerts").setData(_genasysData);
    const timestamps = _genasysData.features
      .map(f => f.properties.last_update)
      .filter(v => v != null)
      .map(v => typeof v === "number" ? v : Date.parse(v))
      .filter(v => !isNaN(v));
    const el = document.getElementById("genasys-timestamp");
    if (el && timestamps.length) {
      const latest = new Date(Math.max(...timestamps));
      el.textContent = "Updated " + latest.toLocaleString("en-US", {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      });
    }
  } catch (err) {
    console.warn("[Genasys] load error:", err);
  }
}

async function loadWatershed() {
  if (!map.getSource("watershed")) return;
  const features = [];
  try {
    const resp = await fetch("./data/watershed-4326.fgb");
    for await (const feature of flatgeobuf.deserialize(resp.body)) {
      features.push(feature);
    }
  } catch (err) {
    console.error("FGB load error watershed", err);
  }
  _watershedData = { type: "FeatureCollection", features };
  map.getSource("watershed").setData(_watershedData);
}

// ── Flow stations (NOAA NWPS) ────────────────────────────────
// Loads station locations from a static list, then fetches the current
// observed reading for each gauge from the NOAA NWPS API in parallel.
// Only stations with a reading within the last 24 hours are shown.

async function loadNoaaStations() {
  try {
    const listResp = await fetch("./data/noaa_stations.json");
    if (!listResp.ok) return;
    const stations = await listResp.json();

    const now = Date.now();
    const MS_24H = 24 * 60 * 60 * 1000;

    const results = await Promise.allSettled(
      stations.map(s =>
        fetch(`https://api.water.noaa.gov/nwps/v1/gauges/${s.lid}`)
          .then(r => r.json())
      )
    );

    const features = [];
    for (let i = 0; i < stations.length; i++) {
      if (results[i].status !== "fulfilled") continue;
      const g   = results[i].value;
      const obs = g.status?.observed;
      if (!obs?.validTime) continue;

      // Drop stale gauges
      if (now - new Date(obs.validTime).getTime() > MS_24H) continue;

      const stageFt  = obs.primary  != null && obs.primary  > -900 ? obs.primary   : null;
      const flowKcfs = obs.secondary != null && obs.secondary > -900 ? obs.secondary : null;

      const cat = g.flood?.categories ?? {};
      const floodVal = (v) => (v != null && v > -9000) ? v : null;

      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [g.longitude, g.latitude] },
        properties: {
          id:             g.lid,
          name:           g.name,
          note:           stations[i].note || "",
          station_id:     stations[i].station_id || null,
          stage_ft:       stageFt,
          flow_cfs:       flowKcfs != null ? flowKcfs * 1000 : null,
          updated:        obs.validTime,
          flood_category: obs.floodCategory || "no_flooding",
          // Flood stage/flow thresholds (null = not defined for this gauge)
          fs_action_stage:   floodVal(cat.action?.stage),
          fs_action_flow:    floodVal(cat.action?.flow),
          fs_minor_stage:    floodVal(cat.minor?.stage),
          fs_minor_flow:     floodVal(cat.minor?.flow),
          fs_moderate_stage: floodVal(cat.moderate?.stage),
          fs_moderate_flow:  floodVal(cat.moderate?.flow),
          fs_major_stage:    floodVal(cat.major?.stage),
          fs_major_flow:     floodVal(cat.major?.flow),
        },
      });
    }

    _flowStationsData = { type: "FeatureCollection", features };
    _stationsLoadedAt = new Date();
    if (map.getSource("flow-stations"))
      map.getSource("flow-stations").setData(_flowStationsData);
    // Populate the stats panel with the full station list by default
    if (_selectedWatershedId === null)
      renderStatsPanel(null, features);
  } catch (err) {
    console.warn("[NOAA] station load error:", err);
  } finally {
    heroReady();
  }
}

// ── Station detail popup ─────────────────────────────────────

function showStationPanel(p) {
  const gen = ++_popupRenderGen;
  const fmt = {
    stage: (v) => v != null ? `${Number(v).toFixed(2)} ft` : "—",
    flow:  (v) => v != null ? `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 0 })} cfs` : "—",
  };

  const curStage = p.stage_ft != null && p.stage_ft !== "" ? Number(p.stage_ft) : null;
  const updated  = p.updated
    ? new Date(p.updated).toLocaleString("en-US", {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      })
    : "—";

  const categories = [
    { label: "Action",   stage: p.fs_action_stage,   flow: p.fs_action_flow   },
    { label: "Minor",    stage: p.fs_minor_stage,     flow: p.fs_minor_flow    },
    { label: "Moderate", stage: p.fs_moderate_stage,  flow: p.fs_moderate_flow },
    { label: "Major",    stage: p.fs_major_stage,     flow: p.fs_major_flow    },
  ];
  const hasFlood = categories.some(c => c.stage != null || c.flow != null);

  const floodCells = categories
    .filter(c => c.stage != null || c.flow != null)
    .map(({ label, stage, flow }) => {
      const active = curStage != null && stage != null && curStage >= stage;
      const ink = active ? "#e57373" : "rgba(0,0,0,0.45)";
      return `<span style="font-size:0.75rem;color:${ink}">` +
        `${label}` +
        (stage != null ? ` <span style="font-family:'Roboto Mono',monospace;color:${active ? "#e57373" : "#1a7a6e"}">${fmt.stage(stage)}</span>` : '') +
        (flow  != null ? ` <span style="font-family:'Roboto Mono',monospace;color:${active ? "#e57373" : "#1565c0"}">${fmt.flow(flow)}</span>` : '') +
        `</span>`;
    }).join(`<span style="color:rgba(0,0,0,0.2);margin:0 8px">·</span>`);

  const lbl = (t) =>
    `<div style="font-size:0.62rem;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:rgba(0,0,0,0.35);margin-bottom:2px">${t}</div>`;

  const placeholderSVG =
    `<svg width="38" height="30" viewBox="0 0 38 30" fill="none">` +
    `<path d="M1 29V12Q19 2 37 12V29" stroke="#b8c4cc" stroke-width="1.5" fill="none"/>` +
    `<line x1="1" y1="29" x2="37" y2="29" stroke="#b8c4cc" stroke-width="1.5"/>` +
    `<path d="M1 22Q19 17 37 22" stroke="#2b8cbe" stroke-width="1.2" fill="none" opacity="0.5"/>` +
    `</svg>`;
  const thumbBoxStyle =
    `width:80px;height:60px;flex-shrink:0;border-radius:4px;` +
    `border:1px solid rgba(0,0,0,0.08);background:#eef2f5;overflow:hidden;` +
    `display:flex;align-items:center;justify-content:center`;
  const thumb =
    `<div style="${thumbBoxStyle}">` +
      (p.station_id
        ? `<img src="./data/cross_sections/${p.station_id}.gif" ` +
          `style="width:100%;height:100%;object-fit:contain;cursor:pointer" ` +
          `onclick="window._openCrossSection(this.src)" ` +
          `onerror="this.style.display='none';this.nextElementSibling.style.display='flex';this.onclick=null;this.style.cursor='default'">`
        : '') +
      `<div style="display:${p.station_id ? 'none' : 'flex'};align-items:center;justify-content:center;width:100%;height:100%">` +
        placeholderSVG +
      `</div>` +
    `</div>`;

  const popup = document.getElementById("station-detail-popup");
  popup.innerHTML =
    `<button class="popup-close" onclick="window.closeStationPopup()">×</button>` +

    // Row 1: thumbnail · name · stage · flow
    `<div style="display:flex;gap:14px;align-items:center">` +
      thumb +
      `<div style="display:flex;gap:18px;align-items:flex-end;flex:1;min-width:0">` +
        `<div style="flex:1;min-width:0">` +
          lbl("Flow Station") +
          `<div style="font-size:1rem;font-weight:700;line-height:1.1">${p.name || "—"}</div>` +
          (p.note ? `<div style="color:#e57373;font-size:0.72rem;margin-top:2px">⚠ ${p.note}</div>` : '') +
          (p.flood_category && p.flood_category !== "no_flooding"
            ? `<div style="color:#e57373;font-size:0.68rem;text-transform:uppercase;letter-spacing:0.04em;margin-top:1px">⚠ ${p.flood_category.replace(/_/g, " ")}</div>` : '') +
        `</div>` +
        `<div>` + lbl("Stage") +
          `<div style="font-size:1.3rem;font-weight:700;font-family:'Roboto Mono',monospace;color:#1a7a6e">${fmt.stage(curStage)}</div>` +
        `</div>` +
        `<div>` + lbl("Flow") +
          `<div style="font-size:1.3rem;font-weight:700;font-family:'Roboto Mono',monospace;color:#1565c0">${fmt.flow(p.flow_cfs != null && p.flow_cfs !== "" ? p.flow_cfs : null)}</div>` +
        `</div>` +
      `</div>` +
    `</div>` +

    // Row 2: sparkline
    `<div>` +
      lbl("24-hr Stage") +
      `<div data-sparkline-popup="${p.id || ''}"></div>` +
    `</div>` +

    // Row 3: flood stages
    (hasFlood
      ? `<div>` + lbl("Flood Stages") +
          `<div style="display:flex;align-items:baseline;flex-wrap:wrap">${floodCells}</div>` +
        `</div>` : '') +

    // Row 4: NOAA link
    `<div>` +
      `<a href="https://water.noaa.gov/gauges/${p.id}" target="_blank" style="color:#2b8cbe;font-size:0.78rem">NOAA gauge ↗</a>` +
      `<span style="font-size:0.65rem;color:rgba(0,0,0,0.35);margin-left:10px">as of ${updated}</span>` +
    `</div>`;

  popup.classList.add("visible");

  const stationFeature = _flowStationsData?.features.find(f => f.properties.id === p.id);
  if (stationFeature) {
    _selectedStationCoords = stationFeature.geometry.coordinates;
    startBounce(_selectedStationCoords);
  }

  fetchSparkline(p.id).then(result => {
    if (_popupRenderGen !== gen) return;
    const el = popup.querySelector(`[data-sparkline-popup="${p.id}"]`);
    if (el) el.innerHTML = sparklinePopupHTML(result?.values, result?.times);
  });
}

window.closeStationPopup = function () {
  window._closeCrossSection();
  const popup = document.getElementById("station-detail-popup");
  if (popup) popup.classList.remove("visible");
  _selectedStationCoords = null;
  stopBounce();
};

window._openCrossSection = function (src) {
  const lightbox = document.getElementById("cross-section-lightbox");
  const img      = document.getElementById("csl-img");
  const card     = document.getElementById("csl-card");
  const panel    = document.getElementById("station-detail-popup");
  const mapCard  = document.getElementById("map-card");

  img.src = src;

  const panelH  = panel.offsetHeight || 0;
  const mapH    = mapCard.offsetHeight || 400;
  const maxH    = mapH - panelH - 24;
  const maxW    = mapCard.offsetWidth  - 32;

  card.style.bottom    = (panelH + 8) + "px";
  card.style.maxHeight = maxH + "px";
  card.style.maxWidth  = maxW + "px";
  img.style.maxHeight  = maxH + "px";
  img.style.maxWidth   = maxW + "px";

  lightbox.classList.add("visible");
};

window._closeCrossSection = function () {
  document.getElementById("cross-section-lightbox")?.classList.remove("visible");
};

window._toggleAbout = function () {
  document.getElementById("about-modal")?.classList.toggle("visible");
};

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape")
    document.getElementById("about-modal")?.classList.remove("visible");
});

function heroReady() {
  const hero = document.getElementById("hero");
  if (!hero || hero.dataset.ready) return;
  hero.dataset.ready = "1";
  hero.classList.add("loaded"); // bg → blue
  const btn = document.getElementById("hero-enter");
  if (btn) { btn.textContent = "See the map →"; btn.disabled = false; }
}

window._heroEnter = function () {
  const hero = document.getElementById("hero");
  if (!hero || hero.dataset.dismissing) return;
  hero.dataset.dismissing = "1";
  hero.classList.add("fade-out");
  setTimeout(() => { hero.style.display = "none"; }, 750);
};

function onFlowStationClick(e) {
  if (!e.features.length) return;
  showStationPanel(e.features[0].properties);
}

// ── Bounce animation ─────────────────────────────────────────

function startBounce(coords) {
  if (!map.getSource("station-bounce")) return;
  const key = coords.join(",");
  if (key === _bounceKey) return;          // already animating this point
  stopBounce();
  _bounceKey = key;

  map.getSource("station-bounce").setData({
    type: "FeatureCollection",
    features: [{ type: "Feature", geometry: { type: "Point", coordinates: coords }, properties: {} }],
  });

  const start = performance.now();
  function step(now) {
    const phase = ((now - start) % 700) / 700;   // 0→1 every 700 ms
    const t     = Math.max(0, Math.sin(phase * Math.PI));  // 0→1→0 per cycle, clamped ≥ 0
    if (map.getLayer("station-bounce")) {
      map.setPaintProperty("station-bounce", "circle-radius",          11 + 13 * t);
      map.setPaintProperty("station-bounce", "circle-stroke-opacity",  0.85 * t);
    }
    _bounceAnimFrame = requestAnimationFrame(step);
  }
  _bounceAnimFrame = requestAnimationFrame(step);
}

function stopBounce() {
  if (_bounceAnimFrame) { cancelAnimationFrame(_bounceAnimFrame); _bounceAnimFrame = null; }
  _bounceKey = null;
  if (map.getSource("station-bounce"))
    map.getSource("station-bounce").setData({ type: "FeatureCollection", features: [] });
}

// ── Ant-path animation ────────────────────────────────────────

function animateAntPath(layerId, options = {}) {
  // speed = cycles per second (negative = reverse direction)
  const { speed = 1, dash = .5, gap = 15, frames = 20 } = options;
  const precision = (dash + gap) / frames;
  const dashArraySequence = [];
  let step = -1;

  for (let i = 0; i <= dash; i += precision)
    dashArraySequence.push([i, gap, dash - i]);
  for (let i = precision; i <= gap; i += precision)
    dashArraySequence.push([0, i, dash, gap - i]);

  const n = dashArraySequence.length;
  const cycleDuration = 3000 / Math.abs(speed); // ms per full cycle
  const reversed = speed < 0;

  let frame;
  function animateDashArray(timestamp) {
    const newStep = Math.floor((timestamp % cycleDuration) / cycleDuration * n);
    const idx = reversed ? (n - 1 - newStep) : newStep;
    if (idx !== step) {
      if (map.getLayer(layerId))
        map.setPaintProperty(layerId, "line-dasharray", dashArraySequence[idx]);
      step = idx;
    }
    frame = requestAnimationFrame(animateDashArray);
  }

  frame = requestAnimationFrame(animateDashArray);
  _antPathCancelers.push(() => cancelAnimationFrame(frame));
}

function stopAntPath() {
  _antPathCancelers.forEach(c => c());
  _antPathCancelers = [];
}

// ── Sparklines ───────────────────────────────────────────────

async function fetchSparkline(lid) {
  if (_sparklineCache.has(lid)) return _sparklineCache.get(lid);
  try {
    const r = await fetch(`https://api.water.noaa.gov/nwps/v1/gauges/${lid}/stageflow?series=obs&duration=PT24H`);
    if (!r.ok) { _sparklineCache.set(lid, null); return null; }
    const raw = (await r.json()).observed?.data ?? [];
    const filtered = raw.filter(d => d.primary != null && d.primary > -900
                                  && new Date(d.validTime).getUTCMinutes() === 0);
    const result = filtered.length >= 2
      ? { values: filtered.map(d => d.primary), times: filtered.map(d => d.validTime) }
      : null;
    _sparklineCache.set(lid, result);
    return result;
  } catch {
    _sparklineCache.set(lid, null);
    return null;
  }
}

function sparklineSVG(values) {
  if (!values || values.length < 2) return '';
  const W = 200, H = 26, pad = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 0.001;
  const pts = values.map((v, i) =>
    `${(pad + (i / (values.length - 1)) * (W - pad * 2)).toFixed(1)},` +
    `${(pad + (1 - (v - min) / range) * (H - pad * 2)).toFixed(1)}`
  ).join(' ');
  const area = `${pad},${H - pad} ${pts} ${(W - pad).toFixed(1)},${H - pad}`;
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" style="display:block">` +
    `<polygon points="${area}" fill="#2b8cbe" fill-opacity="0.15"/>` +
    `<polyline points="${pts}" fill="none" stroke="#206c92" stroke-width="1" stroke-linejoin="round" stroke-linecap="round"/>` +
    `</svg>`;
}

function sparklinePopupHTML(values, times) {
  if (!values || values.length < 2) return '';
  const fracs = [0, 0.25, 0.5, 0.75, 1.0];
  const labels = `<div style="display:flex;justify-content:space-between;font-size:0.6rem;opacity:0.35;margin-top:3px;font-family:'Roboto Mono',monospace">` +
    fracs.map(frac => {
      if (!times) return `<span></span>`;
      const idx = Math.round(frac * (times.length - 1));
      const label = frac === 1.0 ? "now"
        : new Date(times[idx]).toLocaleString("en-US", { hour: "numeric", hour12: true })
            .toLowerCase().replace(/ /g, "");
      return `<span>${label}</span>`;
    }).join("") +
    `</div>`;
  return sparklineSVG(values) + labels;
}

// ── Watershed mask ───────────────────────────────────────────

function updateWatershedMask(polygon) {
  if (!map.getSource("watershed-mask")) return;
  if (!polygon) {
    map.getSource("watershed-mask").setData({ type: "FeatureCollection", features: [] });
    return;
  }
  const outer = turf.bboxPolygon([-130, 25, -105, 50]);
  const mask  = turf.difference(outer, polygon);
  if (mask)
    map.getSource("watershed-mask").setData({ type: "FeatureCollection", features: [mask] });
}

// ── Stats panel ──────────────────────────────────────────────

window._toggleRadar = function (cb) {
  _radarOn = cb.checked;
  if (map.getLayer("radar"))
    map.setLayoutProperty("radar", "visibility", _radarOn ? "visible" : "none");
  const key = document.getElementById("radar-key");
  if (key) key.style.display = _radarOn ? "" : "none";
};

window._toggleLayerGroup = function (cb) {
  const ids = (cb.dataset.layers || "").split(" ").filter(Boolean);
  const vis = cb.checked ? "visible" : "none";
  ids.forEach(id => { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis); });
  const keyEl = cb.dataset.key ? document.getElementById(cb.dataset.key) : null;
  if (keyEl) keyEl.style.display = cb.checked ? "" : "none";
};

window._toggleNetworkLayers = function (cb) {
  const vis = cb.checked ? "visible" : "none";
  // Streets mode: animated SDN flow layers
  ["sdn-flow-base", "sdn-flow-antpath", "sdn-arrows"].forEach(id => {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis);
  });
  // Below mode: GravityMain pipe and open-channel layers (IDs contain spaces)
  ["GravityMain 100", "GravityMain 50-100", "GravityMain 0-50", "GravityMain NODATA",
   "OpenChannel-100", "OpenChannel copy"].forEach(id => {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis);
  });
  const keyEl = document.getElementById("storm-drain-key");
  if (keyEl) keyEl.style.display = cb.checked ? "" : "none";
};

// Tab switching
document.querySelectorAll(".stats-tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".stats-tab").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".stats-tab-pane").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(btn.dataset.pane).classList.add("active");
  });
});

function renderStatsPanel(watershedName, stations) {
  const gen   = ++_sparklineRenderGen;
  const panel = document.getElementById("stats-content");
  const rows  = stations ?? [];

  if (!watershedName && rows.length === 0) {
    panel.innerHTML = `<div class="stats-empty" style="flex:1"><span class="placeholder-label">click a watershed to filter</span></div>`;
    return;
  }

  let html = `<div style="padding:10px 14px">`;

  if (watershedName) {
    html += `<div class="placeholder-label" style="margin-bottom:2px">Watershed</div>`;
    html += `<div style="font-size:0.9rem;font-weight:700;margin-bottom:10px">${watershedName}</div>`;
  } else {
    html += `<div style="font-size:1.2rem;font-weight:700;margin-bottom:2px">How are our waterways doing?</div>`;
    html += `<div style="font-size:0.85rem;opacity:0.55;margin-bottom:4px">See the water levels around LA for the past 24 hours</div>`;
    const loadedStr = _stationsLoadedAt
      ? _stationsLoadedAt.toLocaleString("en-US", { weekday:"short", month:"short", day:"numeric", hour:"numeric", minute:"2-digit" })
      : "loading…";
    html += `<div style="font-size:0.7rem;opacity:0.4;margin-bottom:10px">Updated ${loadedStr}</div>`;
    html += `<div class="placeholder-label" style="margin-bottom:10px">Monitoring Stations</div>`;
  }

  if (rows.length === 0) {
    html += `<div style="opacity:0.5;font-size:0.8rem">No monitoring stations in this watershed</div>`;
  } else {
    const numbered = !!watershedName;
    const thStyle  = (right) => `text-align:${right ? "right" : "left"};padding:3px ${right ? "0 3px 6px" : "6px 3px 6px 0"};border-bottom:1px solid rgba(0,0,0,0.12);font-size:0.83rem;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;opacity:0.45;white-space:nowrap`;

    html += `<table style="width:100%;border-collapse:collapse;font-size:0.95rem;font-family:'Roboto Condensed',sans-serif">`;
    html += `<thead><tr>`;
    if (numbered) html += `<th style="${thStyle(false)}">#</th>`;
    html += `<th style="${thStyle(false)}">Monitor</th>`;
    html += `<th style="${thStyle(true)}">Stage ft</th>`;
    html += `<th style="${thStyle(true)}">Flow cfs</th>`;
    html += `</tr></thead><tbody>`;

    for (const f of rows) {
      const p     = f.properties;
      const [lng, lat] = f.geometry?.coordinates ?? [0, 0];
      const stage = p.stage_ft != null && p.stage_ft !== ""
        ? Number(p.stage_ft).toFixed(2) : "—";
      const flow  = p.flow_cfs != null && p.flow_cfs !== ""
        ? Number(p.flow_cfs).toLocaleString(undefined, { maximumFractionDigits: 1 }) : "—";
      html += `<tr data-lng="${lng}" data-lat="${lat}" data-id="${p.id ?? ""}" style="cursor:pointer">`;
      if (numbered) {
        html += `<td style="padding:4px 6px 4px 0;white-space:nowrap">` +
          `<span style="display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;border-radius:50%;background:#fff;border:2px solid #1565c0;font-size:0.6rem;font-weight:700;color:#1565c0;font-family:'Roboto Mono',monospace">${p.station_index}</span>` +
          `</td>`;
      }
      html += `<td style="padding:4px 6px 4px 0;max-width:140px">` +
        `<div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${p.name || ""}">${p.name || "—"}</div>` +
        (p.note ? `<div style="font-size:0.9rem;color:#e57373;white-space:normal;line-height:1.3;margin-top:1px">⚠ ${p.note}</div>` : '') +
        `</td>`;
      html += `<td style="text-align:right;padding:4px 6px;font-family:'Roboto Mono',monospace;color:#1a7a6e;white-space:nowrap">${stage}</td>`;
      html += `<td style="text-align:right;padding:4px 0 4px 6px;font-family:'Roboto Mono',monospace;color:#1565c0;white-space:nowrap">${flow}</td>`;
      html += `</tr>`;
      html += `<tr data-sparkline-for="${p.id ?? ''}">` +
        `<td colspan="${numbered ? 4 : 3}" style="padding:0 2px 4px;line-height:0;border-bottom:1px solid rgba(0,0,0,0.05)">` +
        `<div data-sparkline="${p.id ?? ''}"></div>` +
        `</td></tr>`;
    }
    html += `</tbody></table>`;
  }
  html += `</div>`;
  panel.innerHTML = html;
  for (const f of rows) {
    const lid = f.properties.id;
    fetchSparkline(lid).then(result => {
      if (_sparklineRenderGen !== gen) return;
      const el = panel.querySelector(`[data-sparkline="${lid}"]`);
      if (el) el.innerHTML = sparklineSVG(result?.values);
    });
  }
}

// ── Event listeners (registered once after first load) ───────

map.on("load", () => {
  map.on("click",      "flow-stations", onFlowStationClick);
  map.on("mouseenter", "flow-stations", (e) => {
    map.getCanvas().style.cursor = "pointer";
    if (e.features.length) startBounce(e.features[0].geometry.coordinates);
  });
  map.on("mouseleave", "flow-stations", () => {
    map.getCanvas().style.cursor = "";
    if (_selectedStationCoords) startBounce(_selectedStationCoords);
    else stopBounce();
  });

  // Stats-panel row hover → bounce the corresponding map marker
  const statsPanel = document.getElementById("stats-content");
  statsPanel.addEventListener("mouseover", (e) => {
    let row = e.target.closest("tr[data-lng]");
    if (!row) {
      const sr = e.target.closest("tr[data-sparkline-for]");
      if (sr) row = statsPanel.querySelector(`tr[data-id="${sr.dataset.sparklineFor}"]`);
    }
    if (!row) return;
    startBounce([parseFloat(row.dataset.lng), parseFloat(row.dataset.lat)]);
  });
  statsPanel.addEventListener("mouseleave", () => {
    if (_selectedStationCoords) startBounce(_selectedStationCoords);
    else stopBounce();
  });

  statsPanel.addEventListener("click", (e) => {
    let row = e.target.closest("tr[data-lng]");
    if (!row) {
      const sr = e.target.closest("tr[data-sparkline-for]");
      if (sr) row = statsPanel.querySelector(`tr[data-id="${sr.dataset.sparklineFor}"]`);
    }
    if (!row) return;
    const coords = [parseFloat(row.dataset.lng), parseFloat(row.dataset.lat)];
    map.flyTo({ center: coords, zoom: 11, duration: 900 });
    const feature = _flowStationsData?.features.find(f => f.properties.id === row.dataset.id);
    if (feature) showStationPanel(feature.properties);
  });

  // Hover — visual highlight only, stats panel unchanged
  map.on("mousemove", "watershed-fill", (e) => {
    if (!e.features.length) return;
    if (_hoveredWatershedId !== null)
      map.setFeatureState({ source: "watershed", id: _hoveredWatershedId }, { hover: false });
    _hoveredWatershedId = e.features[0].id;
    map.setFeatureState({ source: "watershed", id: _hoveredWatershedId }, { hover: true });
    map.getCanvas().style.cursor = "pointer";
  });

  map.on("mouseleave", "watershed-fill", () => {
    if (_hoveredWatershedId !== null)
      map.setFeatureState({ source: "watershed", id: _hoveredWatershedId }, { hover: false });
    _hoveredWatershedId = null;
    map.getCanvas().style.cursor = "";
  });

  // Click — select watershed and filter stats panel
  map.on("click", "watershed-fill", (e) => {
    if (map.queryRenderedFeatures(e.point, { layers: ["flow-stations"] }).length) return;
    if (!e.features.length) return;
    const clickedId = e.features[0].id;

    // Toggle off if same watershed clicked again
    if (_selectedWatershedId === clickedId) {
      map.setFeatureState({ source: "watershed", id: _selectedWatershedId }, { selected: false });
      _selectedWatershedId = null;
      if (map.getSource("watershed-stations"))
        map.getSource("watershed-stations").setData({ type: "FeatureCollection", features: [] });
      updateWatershedMask(null);
      renderStatsPanel(null, _flowStationsData?.features ?? []);
      return;
    }

    // Deselect previous
    if (_selectedWatershedId !== null)
      map.setFeatureState({ source: "watershed", id: _selectedWatershedId }, { selected: false });

    _selectedWatershedId = clickedId;
    map.setFeatureState({ source: "watershed", id: _selectedWatershedId }, { selected: true });

    const name     = e.features[0].properties.WATERSHD || "—";
    const poly     = _watershedData?.features[_selectedWatershedId];
    const inPoly   = (poly && _flowStationsData)
      ? turf.pointsWithinPolygon(_flowStationsData, poly).features : [];
    const numbered = inPoly.map((f, i) => ({
      ...f, properties: { ...f.properties, station_index: i + 1 },
    }));

    if (map.getSource("watershed-stations"))
      map.getSource("watershed-stations").setData({ type: "FeatureCollection", features: numbered });

    updateWatershedMask(poly);
    renderStatsPanel(name, numbered);
  });

  // Click outside the selected watershed → deselect
  map.on("click", (e) => {
    if (map.queryRenderedFeatures(e.point, { layers: ["flow-stations"] }).length) return;
    if (_selectedWatershedId === null) return;

    // Fast path: rendered watershed polygon is directly under the click
    if (map.queryRenderedFeatures(e.point, { layers: ["watershed-fill"] }).length) return;

    // Fallback: circle layers can obscure watershed-fill in queryRenderedFeatures,
    // so verify geometrically against the full stored polygon
    const poly = _watershedData?.features[_selectedWatershedId];
    if (poly && turf.booleanPointInPolygon([e.lngLat.lng, e.lngLat.lat], poly)) return;

    map.setFeatureState({ source: "watershed", id: _selectedWatershedId }, { selected: false });
    _selectedWatershedId = null;
    if (map.getSource("watershed-stations"))
      map.getSource("watershed-stations").setData({ type: "FeatureCollection", features: [] });
    updateWatershedMask(null);
    renderStatsPanel(null, _flowStationsData?.features ?? []);
  });
});

// ── Re-add sources/layers and reload data on every style load ─

map.on("style.load", () => {
  stopBounce();
  stopAntPath();
  _selectedWatershedId = null;
  _hoveredWatershedId  = null;
  setupCustomLayers();
  loadNoaaStations();
  loadWatershed();
  loadAll();
  loadGenasysAlerts();
  if (activeMode === "streets") fetchRadarTimestamp();
});

// Safety valve: show enter button after 12 s even if NOAA APIs are slow
setTimeout(heroReady, 12000);
