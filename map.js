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
let _sparklineCache      = new Map();
let _sparklineRenderGen  = 0;
let _radarOn             = true;
let _stationsLoadedAt    = null;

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

      const stageFt  = obs.primary  != null && obs.primary  > -900 ? obs.primary        : null;
      const flowKcfs = obs.secondary != null && obs.secondary > -900 ? obs.secondary      : null;

      const cat = g.flood?.categories ?? {};
      const floodVal = (v) => (v != null && v > -9000) ? v : null;

      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [g.longitude, g.latitude] },
        properties: {
          id:             g.lid,
          name:           g.name,
          note:           stations[i].note || "",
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
  }
}

function showStationPopup(p, coords) {
  const fmt = {
    stage: (v) => v != null ? `${Number(v).toFixed(2)} ft`  : "—",
    flow:  (v) => v != null ? `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 0 })} cfs` : "—",
  };

  const curStage = p.stage_ft != null && p.stage_ft !== "" ? Number(p.stage_ft) : null;
  const updated  = p.updated
    ? new Date(p.updated).toLocaleString("en-US", {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      })
    : "—";

  const floodBadge = p.flood_category && p.flood_category !== "no_flooding"
    ? `<div style="color:#e57373;margin-top:2px;font-size:11px">⚠ ${p.flood_category.replace(/_/g, " ")}</div>` : "";

  const categories = [
    { label: "Action",   stage: p.fs_action_stage,   flow: p.fs_action_flow   },
    { label: "Minor",    stage: p.fs_minor_stage,     flow: p.fs_minor_flow    },
    { label: "Moderate", stage: p.fs_moderate_stage,  flow: p.fs_moderate_flow },
    { label: "Major",    stage: p.fs_major_stage,     flow: p.fs_major_flow    },
  ];

  const floodRows = categories.map(({ label, stage, flow }) => {
    const active = curStage != null && stage != null && curStage >= stage;
    const color  = active ? "#e57373" : "#888";
    return `<tr>` +
      `<td style="padding:1px 6px 1px 0;color:${color};white-space:nowrap">${label}</td>` +
      `<td style="text-align:right;padding:1px 6px;color:${active ? "#e57373" : "#444"}">${fmt.stage(stage)}</td>` +
      `<td style="text-align:right;padding:1px 0;color:${active ? "#e57373" : "#888"}">${fmt.flow(flow)}</td>` +
      `</tr>`;
  }).join("");

  new maplibregl.Popup({ maxWidth: "260px" })
    .setLngLat(coords)
    .setHTML(
      `<div style="font-family:'Roboto Mono',monospace;font-size:12px;line-height:1.5">` +
        `<strong style="font-size:13px;display:block;margin-bottom:3px">${p.name}</strong>` +
        (p.note ? `<div style="color:#e57373;font-size:12px;margin-bottom:4px">⚠ ${p.note}</div>` : '') +
        `<span style="color:#666">Stage:</span> ${fmt.stage(curStage)}<br>` +
        `<span style="color:#666">Flow:</span>  ${fmt.flow(p.flow_cfs != null && p.flow_cfs !== "" ? p.flow_cfs : null)}` +
        floodBadge +
        `<div style="margin-top:7px;border-top:1px solid #e0e0e0;padding-top:5px">` +
          `<div style="font-size:10px;color:#aaa;text-transform:uppercase;letter-spacing:0.07em;margin-bottom:3px">Flood Stages</div>` +
          `<table style="width:100%;border-collapse:collapse;font-size:11px">` +
            `<thead><tr>` +
              `<th style="text-align:left;font-weight:400;color:#aaa;padding-bottom:2px"></th>` +
              `<th style="text-align:right;font-weight:400;color:#aaa;padding-bottom:2px">Stage</th>` +
              `<th style="text-align:right;font-weight:400;color:#aaa;padding-bottom:2px;padding-left:6px">Flow</th>` +
            `</tr></thead>` +
            `<tbody>${floodRows}</tbody>` +
          `</table>` +
        `</div>` +
        `<div style="color:#aaa;font-size:10px;margin-top:6px">as of ${updated}</div>` +
        `<a href="https://water.noaa.gov/gauges/${p.id}" ` +
          `target="_blank" style="color:#2b8cbe;font-size:11px">NOAA gauge page ↗</a>` +
        `<button onclick="window._monitorExport('${p.id}')" ` +
          `style="display:block;width:100%;margin-top:8px;padding:6px;background:#1565c0;` +
          `color:#fff;border:none;border-radius:3px;font-family:'Roboto Mono',monospace;` +
          `font-size:11px;cursor:pointer;letter-spacing:0.04em">Export Graphic</button>` +
      `</div>`
    )
    .addTo(map);
}

function onFlowStationClick(e) {
  if (!e.features.length) return;
  showStationPopup(
    e.features[0].properties,
    e.features[0].geometry.coordinates.slice(),
  );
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

async function fetchSparkline(lid) {
  if (_sparklineCache.has(lid)) return _sparklineCache.get(lid);
  try {
    const r = await fetch(`https://api.water.noaa.gov/nwps/v1/gauges/${lid}/stageflow?series=obs&duration=PT24H`);
    if (!r.ok) { _sparklineCache.set(lid, null); return null; }
    const raw = (await r.json()).observed?.data ?? [];
    const values = raw
      .filter(d => d.primary != null && d.primary > -900
                && new Date(d.validTime).getUTCMinutes() === 0)
      .map(d => d.primary);
    const result = values.length >= 2 ? values : null;
    _sparklineCache.set(lid, result);
    return result;
  } catch {
    _sparklineCache.set(lid, null);
    return null;
  }
}

function sparklineSVG(values) {
  if (!values || values.length < 2) return '';
  const W = 200, H = 22, pad = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 0.001;
  const pts = values.map((v, i) =>
    `${(pad + (i / (values.length - 1)) * (W - pad * 2)).toFixed(1)},` +
    `${(pad + (1 - (v - min) / range) * (H - pad * 2)).toFixed(1)}`
  ).join(' ');
  const area = `${pad},${H - pad} ${pts} ${(W - pad).toFixed(1)},${H - pad}`;
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" style="display:block">` +
    `<polygon points="${area}" fill="#1a7a6e" fill-opacity="0.15"/>` +
    `<polyline points="${pts}" fill="none" stroke="#1a7a6e" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>` +
    `</svg>`;
}

function drawSparklineCanvas(ctx, values, x, y, w, h) {
  if (!values || values.length < 2) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 0.001;
  const pts = values.map((v, i) => ({
    x: x + (i / (values.length - 1)) * w,
    y: y + h - 4 - ((v - min) / range) * (h - 8),
  }));
  ctx.beginPath();
  ctx.moveTo(pts[0].x, y + h);
  for (const pt of pts) ctx.lineTo(pt.x, pt.y);
  ctx.lineTo(pts[pts.length - 1].x, y + h);
  ctx.closePath();
  ctx.fillStyle = "rgba(77,208,196,0.18)";
  ctx.fill();
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++)
    i === 0 ? ctx.moveTo(pts[i].x, pts[i].y) : ctx.lineTo(pts[i].x, pts[i].y);
  ctx.strokeStyle = "#4dd0c4";
  ctx.lineWidth = 4;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();
}

async function createMonitorGraphic(feat) {
  const p        = feat.properties;
  const ptCoords = feat.geometry.coordinates;
  const SIZE = 1080;
  const PAD  = 54;
  await document.fonts.ready;

  // Find containing watershed
  let watershedName = "", watershedPoly = null;
  if (_watershedData) {
    for (const wf of _watershedData.features) {
      if (turf.booleanPointInPolygon(ptCoords, wf)) {
        watershedName = wf.properties.WATERSHD || "";
        watershedPoly = wf;
        break;
      }
    }
  }

  // Temporarily show only this station + fit map to watershed
  if (map.getSource("flow-stations"))
    map.getSource("flow-stations").setData({ type: "FeatureCollection", features: [feat] });
  if (map.getSource("watershed-stations"))
    map.getSource("watershed-stations").setData({ type: "FeatureCollection", features: [] });

  if (watershedPoly) {
    map.fitBounds(turf.bbox(watershedPoly), { padding: 60, animate: false });
  } else {
    map.easeTo({ center: ptCoords, zoom: 12, animate: false });
  }
  map.triggerRepaint();
  await new Promise(r => map.once("idle", r));

  // Capture map
  const mapCanvas = map.getCanvas();
  const out = document.createElement("canvas");
  out.width = out.height = SIZE;
  const ctx = out.getContext("2d");
  const mw = mapCanvas.width, mh = mapCanvas.height;
  const side = Math.min(mw, mh);
  ctx.drawImage(mapCanvas, (mw - side) / 2, (mh - side) / 2, side, side, 0, 0, SIZE, SIZE);

  // Restore full stations
  if (map.getSource("flow-stations") && _flowStationsData)
    map.getSource("flow-stations").setData(_flowStationsData);

  // Dark gradient overlay from ~46% down
  const gradY = SIZE * 0.46;
  const grad  = ctx.createLinearGradient(0, gradY, 0, SIZE);
  grad.addColorStop(0,    "rgba(0,0,0,0)");
  grad.addColorStop(0.25, "rgba(0,0,0,0.80)");
  grad.addColorStop(1,    "rgba(0,0,0,0.92)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, gradY, SIZE, SIZE - gradY);

  ctx.textBaseline = "alphabetic";
  ctx.textAlign    = "left";
  const stageVal = p.stage_ft != null ? Number(p.stage_ft).toFixed(2) : null;
  let y = Math.round(SIZE * 0.60);

  // Monitor name
  ctx.font      = `bold 50px "Roboto Condensed", sans-serif`;
  ctx.fillStyle = "#ffffff";
  ctx.fillText(p.name, PAD, y);

  // "inside the [watershed] watershed"
  y += 56;
  if (watershedName) {
    ctx.font = `30px "Roboto Condensed", sans-serif`;
    const pre = "inside the ", suf = " watershed";
    ctx.fillStyle = "rgba(255,255,255,0.72)";
    ctx.fillText(pre, PAD, y);
    const preW = ctx.measureText(pre).width;
    ctx.fillStyle = "#4dd0c4";
    ctx.fillText(watershedName, PAD + preW, y);
    const wsW = ctx.measureText(watershedName).width;
    ctx.fillStyle = "rgba(255,255,255,0.72)";
    ctx.fillText(suf, PAD + preW + wsW, y);
  }

  // "is [X.XX] feet at this time"
  y += 42;
  ctx.font = `30px "Roboto Condensed", sans-serif`;
  if (stageVal) {
    const pre = "is ", suf = " feet at this time";
    ctx.fillStyle = "rgba(255,255,255,0.72)";
    ctx.fillText(pre, PAD, y);
    const preW = ctx.measureText(pre).width;
    ctx.fillStyle = "#4dd0c4";
    ctx.fillText(`${stageVal}`, PAD + preW, y);
    const numW = ctx.measureText(`${stageVal}`).width;
    ctx.fillStyle = "rgba(255,255,255,0.72)";
    ctx.fillText(suf, PAD + preW + numW, y);
  } else {
    ctx.fillStyle = "rgba(255,255,255,0.5)";
    ctx.fillText("no reading at this time", PAD, y);
  }

  // Sparkline
  y += 48;
  const sparkVals = _sparklineCache.get(p.id);
  if (sparkVals && sparkVals.length >= 2) {
    ctx.font      = `18px "Roboto Condensed", sans-serif`;
    ctx.fillStyle = "rgba(255,255,255,0.32)";
    ctx.fillText("24-HOUR STAGE", PAD, y);
    y += 16;
    drawSparklineCanvas(ctx, sparkVals, PAD, y, SIZE - PAD * 2, 100);
    y += 108;
  } else {
    y += 20;
  }

  // "DRAINS TO OCEAN"
  y += 24;
  ctx.font      = `bold 60px "Roboto Condensed", sans-serif`;
  ctx.fillStyle = "#ffffff";
  ctx.fillText("DRAINS TO OCEAN", PAD, y);

  // Credit
  y += 38;
  ctx.font      = `22px "Roboto Condensed", sans-serif`;
  ctx.fillStyle = "rgba(255,255,255,0.35)";
  ctx.fillText("theworks.la", PAD, y);

  out.toBlob(blob => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${p.id}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }, "image/png");
}

window._monitorExport = async (lid) => {
  const feat = _flowStationsData?.features.find(f => f.properties.id === lid);
  if (feat) await createMonitorGraphic(feat);
};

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

function radarLegendHTML() {
  const checked = _radarOn ? "checked" : "";
  return `
  <div style="padding:10px 14px 8px;border-bottom:1px solid rgba(0,0,0,0.1)">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
      <div style="font-size:0.9rem;font-weight:700">Is it raining?</div>
      <label class="toggle-switch" style="margin-left:10px;flex-shrink:0">
        <input type="checkbox" ${checked} onchange="window._toggleRadar(this)">
        <span class="toggle-track"></span>
      </label>
    </div>
    <div style="height:10px;border-radius:3px;background:linear-gradient(to right,
      transparent 0%,
      #0066ff 8%,
      #00aaff 18%,
      #00cc44 30%,
      #aadd00 42%,
      #ffee00 52%,
      #ff8800 62%,
      #ff2200 72%,
      #cc00bb 83%,
      #ffffff 100%)">
    </div>
    <div style="display:flex;justify-content:space-between;font-size:0.6rem;opacity:0.45;margin-top:3px;font-family:'Roboto Mono',monospace">
      <span>None</span><span>Light</span><span>Moderate</span><span>Heavy</span><span>Extreme</span>
    </div>
    <div style="font-size:0.6rem;opacity:0.35;margin-top:5px;font-family:'Roboto Mono',monospace">NOAA MRMS · Base Reflectivity</div>
  </div>`;
}

window._toggleRadar = function (cb) {
  _radarOn = cb.checked;
  if (map.getLayer("radar"))
    map.setLayoutProperty("radar", "visibility", _radarOn ? "visible" : "none");
};

function renderStatsPanel(watershedName, stations) {
  const gen   = ++_sparklineRenderGen;
  const panel = document.getElementById("stats-panel");
  const rows  = stations ?? [];

  if (!watershedName && rows.length === 0) {
    panel.innerHTML = radarLegendHTML() +
      `<div class="stats-empty" style="flex:1"><span class="placeholder-label">click a watershed to filter</span></div>`;
    return;
  }

  let html = radarLegendHTML() + `<div style="padding:10px 14px">`;

  if (watershedName) {
    html += `<div class="placeholder-label" style="margin-bottom:2px">Watershed</div>`;
    html += `<div style="font-size:0.9rem;font-weight:700;margin-bottom:10px">${watershedName}</div>`;
  } else {
    html += `<div style="font-size:0.9rem;font-weight:700;margin-bottom:2px">How are our waterways doing?</div>`;
    html += `<div style="font-size:0.78rem;opacity:0.55;margin-bottom:4px">See the water levels around LA for the past 24 hours</div>`;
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
    const thStyle  = (right) => `text-align:${right ? "right" : "left"};padding:3px ${right ? "0 3px 6px" : "6px 3px 6px 0"};border-bottom:1px solid rgba(0,0,0,0.12);font-size:0.68rem;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;opacity:0.45;white-space:nowrap`;

    html += `<table style="width:100%;border-collapse:collapse;font-size:0.8rem;font-family:'Roboto Condensed',sans-serif">`;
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
        (p.note ? `<div style="font-size:0.75rem;color:#e57373;white-space:normal;line-height:1.3;margin-top:1px">⚠ ${p.note}</div>` : '') +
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
    fetchSparkline(lid).then(values => {
      if (_sparklineRenderGen !== gen) return;
      const el = panel.querySelector(`[data-sparkline="${lid}"]`);
      if (el) el.innerHTML = sparklineSVG(values);
    });
  }
}

// ── Sources & layers re-added on every style load ────────────

function setupCustomLayers() {
  // Watershed basins — streets mode only, rendered beneath all drain layers
  if (activeMode === "streets") {
    map.addSource("watershed", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
      generateId: true,
    });
    map.addLayer({
      id: "watershed-fill",
      type: "fill",
      source: "watershed",
      paint: { "fill-color": "#212121", "fill-opacity": 0.0 },
    });
  }

  // NOAA MRMS radar — streets mode only, sits beneath network lines
  if (activeMode === "streets") {
    map.addSource("radar", {
      type: "raster",
      tiles: [
        "https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows" +
        "?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap" +
        "&LAYERS=conus_bref_qcd" +
        "&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&SRS=EPSG:3857" +
        "&FORMAT=image/png&TRANSPARENT=TRUE",
      ],
      tileSize: 256,
      attribution: "NOAA MRMS Radar",
    });
    map.addLayer({
      id: "radar",
      type: "raster",
      source: "radar",
      layout: { "visibility": _radarOn ? "visible" : "none" },
      paint: {
        "raster-opacity":        0.5,
        "raster-saturation":     -0.25,
        // "raster-brightness-min": 1,
        // "raster-brightness-max": 1,
      },
    });
  }

  // Watershed mask — dims pipes/features outside the selected watershed (both modes)
  map.addSource("watershed-mask", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "watershed-mask",
    type: "fill",
    source: "watershed-mask",
    paint: {
      "fill-color": "#000000",
      "fill-opacity": 0.45,
    },
  });

  // Watershed hover/select overlay — added ABOVE the mask so highlights remain visible
  if (activeMode === "streets") {
    map.addLayer({
      id: "watershed-hover",
      type: "fill",
      source: "watershed",
      paint: {
        "fill-color": "#212121",
        "fill-opacity": ["case",
          ["boolean", ["feature-state", "selected"], false], 0.16,
          ["boolean", ["feature-state", "hover"],    false], 0.08,
          0,
        ],
      },
    });
  } else {
    // Below mode: watershed source comes from style.json; add a companion layer above the mask
    map.addLayer({
      id: "watershed-hover-top",
      type: "fill",
      source: "watershed",
      paint: {
        "fill-color": "#ffffff",
        "fill-opacity": ["case",
          ["boolean", ["feature-state", "hover"], false], 0.07,
          0,
        ],
      },
    });
  }

  // County boundary — always shown; source/layer may already exist in below-mode style.json
  if (!map.getSource("countyboundary")) {
    map.addSource("countyboundary", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("county-boundary")) {
    map.addLayer({
      id: "county-boundary",
      type: "line",
      source: "countyboundary",
      paint: {
        "line-color": "#000000",
        "line-width": 1.5,
      },
    });
  }

  // Major channels — streets mode only, drawn beneath flow station circles
  if (activeMode === "streets") {
    map.addSource("majorchannel", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    map.addLayer({
      id: "major-channel-base",
      type: "line",
      source: "majorchannel",
      paint: {
        "line-color": "#2b8cbe",
        "line-width": { "base": 1, "stops": [[9, 1], [12, 5]] },
        "line-opacity": 1,
      },
    });
    map.addLayer({
      id: "major-channel",
      type: "line",
      source: "majorchannel",
      layout: {
        "line-cap": "round",
      },
      paint: {
        "line-color": "#f5f5f5",
        "line-width": { "base": 1, "stops": [[9, 1], [12, 5]] },
        "line-dasharray": [0, 6],
        "line-blur": 2
      },
    });
    animateAntPath("major-channel", { speed: 4, dash: 0.5, gap: 6 });
    map.addLayer({
      id: "major-channel-labels",
      type: "symbol",
      source: "majorchannel",
      filter: ["all", ["has", "NAME1_"], ["!=", ["get", "NAME1_"], ""]],
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 300,
        "text-field": ["get", "NAME1_"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 11,
        "text-max-angle": 30,
        "text-rotation-alignment": "map",
        "text-pitch-alignment": "viewport",
        "text-keep-upright": true,
        "text-padding": 2,
      },
      paint: {
        "text-color": "#1565c0",
        "text-halo-color": "#ffffff",
        "text-halo-width": 1.5,
      },
    });

    // Arrow direction symbols — decoded directly from PMTiles, bypassing MapLibre's MVT worker
    const sz  = 12;
    const cvs = document.createElement("canvas");
    cvs.width = sz; cvs.height = sz;
    const ctx = cvs.getContext("2d");
    ctx.fillStyle = "#1565c0";
    ctx.beginPath();
    ctx.moveTo(sz, sz / 2); ctx.lineTo(0, 0); ctx.lineTo(0, sz);
    ctx.closePath(); ctx.fill();
    map.addImage("sdn-arrow", ctx.getImageData(0, 0, sz, sz));

    map.addSource("sdn-arrows", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    map.addLayer({
      id: "sdn-flow-base",
      type: "line",
      source: "sdn-arrows",
      minzoom: 13,
      paint: {
        "line-color": "#2b8cbe",
        "line-width": { "base": 1, "stops": [[13, 1], [16, 3]] },
        "line-opacity": 0.0,
      },
    });
    map.addLayer({
      id: "sdn-flow-antpath",
      type: "line",
      source: "sdn-arrows",
      minzoom: 13,
      layout: { "line-cap": "round" },
      paint: {
        "line-color": "#2b8cbe",
        "line-width": { "base": 1, "stops": [[13, 2], [16, 3]] },
        "line-dasharray": [0, 6],
      },
    });
    animateAntPath("sdn-flow-antpath", { speed: 1, dash: 0.5, gap: 6 });
    map.addLayer({
      id: "sdn-arrows",
      type: "symbol",
      source: "sdn-arrows",
      layout: {
        "visibility": "none",
        "symbol-placement": "line",
        "symbol-spacing": 60,
        "icon-image": "sdn-arrow",
        "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.4, 14, 0.8],
        "icon-allow-overlap": false,
        "icon-rotation-alignment": "map",
        "icon-pitch-alignment": "map",
      },
    });
    loadSdnDirect();

    map.addSource("catchbasin", {
      type: "vector",
      url: "pmtiles://./data/catchbasin-v2.pmtiles",
    });
    map.addLayer({
      id: "catchbasin",
      type: "circle",
      source: "catchbasin",
      "source-layer": "catchbasin-v1",
      minzoom: 14,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 14, 2, 16, 5],
        "circle-color": "#74c0e8",
        "circle-opacity": 0.7,
        "circle-stroke-width": 1,
        "circle-stroke-color": "#2b8cbe",
        "circle-stroke-opacity": 0.9,
      },
    });
  }

  // Flow monitoring stations — always shown
  map.addSource("flow-stations", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "flow-stations-halo",
    type: "circle",
    source: "flow-stations",
    paint: {
      "circle-radius": 10,
      "circle-color": "#1565c0",
      "circle-opacity": 0.15,
    },
  });
  map.addLayer({
    id: "flow-stations",
    type: "circle",
    source: "flow-stations",
    paint: {
      "circle-radius": 6,
      "circle-color": [
        "case",
        [">", ["coalesce", ["get", "flow_cfs"], 0], 0], "#FFF",
        "#fff",
      ],
      "circle-opacity": 0.95,
      "circle-stroke-width": 2,
      "circle-stroke-color": "#1565c0",
    },
  });

  // Numbered station circles for the hovered watershed — rendered above all other layers
  map.addSource("watershed-stations", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "watershed-stations-circle",
    type: "circle",
    source: "watershed-stations",
    paint: {
      "circle-radius": 11,
      "circle-color": "#fff",
      "circle-stroke-width": 2,
      "circle-stroke-color": "#1565c0",
    },
  });
  map.addLayer({
    id: "watershed-stations-label",
    type: "symbol",
    source: "watershed-stations",
    layout: {
      "text-field": ["to-string", ["get", "station_index"]],
      "text-size": 10,
      "text-font": ["Noto Sans Regular"],
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: { "text-color": "#1565c0" },
  });

  // Pulsing ring for stats-panel row hover — rendered on top of everything
  map.addSource("station-bounce", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "station-bounce",
    type: "circle",
    source: "station-bounce",
    paint: {
      "circle-radius":         11,
      "circle-color":          "transparent",
      "circle-stroke-width":   3,
      "circle-stroke-color":   "#1565c0",
      "circle-stroke-opacity": 0,
    },
  });
}

// ── SDN flow — direct PMTiles fetch, bypassing MapLibre's MVT worker ─────────
// MapLibre's worker throws on this file's coordinates; we decode tiles ourselves
// using tile-local integers (always valid, never null) and convert to Mercator.

let _sdnPMTiles = null;
let _sdnPMHeader = null;

async function loadSdnDirect() {
  if (!map.getSource("sdn-arrows")) return;
  try {
    if (!_sdnPMTiles) {
      _sdnPMTiles = new pmtiles.PMTiles("./data/sdn_flow_arrowss-v2.pmtiles");
      _sdnPMHeader = await _sdnPMTiles.getHeader();
    }
    const zoom     = Math.min(14, Math.max(0, Math.floor(map.getZoom())));
    const bounds   = map.getBounds();
    const tiles    = sdnTileRange(bounds, zoom);
    const features = [];
    await Promise.all(tiles.map(([z, tx, ty]) => sdnFetchTile(z, tx, ty, features)));
    if (map.getSource("sdn-arrows"))
      map.getSource("sdn-arrows").setData({ type: "FeatureCollection", features });
  } catch (e) {
    console.warn("[SDN] loadSdnDirect error:", e);
  }
}

function sdnTileRange(bounds, z) {
  const n = Math.pow(2, z);
  const clamp = (v) => Math.min(Math.max(v, 0), n - 1);
  const toTile = (lng, lat) => {
    const tx = Math.floor((lng + 180) / 360 * n);
    const lr = lat * Math.PI / 180;
    const ty = Math.floor((1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2 * n);
    return [clamp(tx), clamp(ty)];
  };
  const [x0, y0] = toTile(bounds.getWest(),  bounds.getNorth());
  const [x1, y1] = toTile(bounds.getEast(),  bounds.getSouth());
  const out = [];
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++)
      out.push([z, x, y]);
  return out;
}

async function sdnFetchTile(z, tx, ty, features) {
  try {
    const r = await _sdnPMTiles.getZxy(z, tx, ty);
    if (!r?.data) return;
    const data = await sdnDecompress(r.data, _sdnPMHeader.tile_compression);
    sdnExtract(new Uint8Array(data), tx, ty, z, features);
  } catch (e) { /* skip bad tiles */ }
}

async function sdnDecompress(data, compression) {
  // 1 = None, 2 = Gzip (PMTiles Compression enum)
  if (!compression || compression === 1) return data;
  if (compression === 2) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    writer.write(new Uint8Array(data));
    writer.close();
    return new Response(ds.readable).arrayBuffer();
  }
  return data;
}

function sdnExtract(bytes, tileX, tileY, z, out) {
  const pbf    = new Pbf(bytes);
  const parsed = { layer: null };
  pbf.readFields(sdnReadTile, parsed);
  if (!parsed.layer) return;
  const { features, extent } = parsed.layer;
  const scale = 1 / (Math.pow(2, z) * extent);
  for (const f of features) {
    if (f.type !== 2) continue; // 2 = LINESTRING
    const lines = sdnDecodeGeom(f.geometry);
    for (const line of lines) {
      if (line.length < 2) continue;
      const coords = line.map(([px, py]) => {
        const mx = (tileX * extent + px) * scale;
        const my = (tileY * extent + py) * scale;
        return [mx * 360 - 180,
                Math.atan(Math.sinh((1 - 2 * my) * Math.PI)) * 180 / Math.PI];
      });
      out.push({ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} });
    }
  }
}

function sdnReadTile(tag, tile, pbf) {
  if (tag === 3) {
    const layer = pbf.readMessage(sdnReadLayer, { name: "", features: [], extent: 4096 });
    if (layer.name === "sdn_flow_arrows") tile.layer = layer;
  }
}
function sdnReadLayer(tag, layer, pbf) {
  if      (tag === 1) layer.name = pbf.readString();
  else if (tag === 2) layer.features.push(pbf.readMessage(sdnReadFeature, { type: 0, geometry: null }));
  else if (tag === 5) layer.extent = pbf.readVarint();
}
function sdnReadFeature(tag, feat, pbf) {
  if      (tag === 3) feat.type     = pbf.readVarint();
  else if (tag === 4) feat.geometry = pbf.readPackedVarint([]);
}

function sdnDecodeGeom(geometry) {
  const lines = [];
  let line = null, x = 0, y = 0, i = 0;
  while (i < geometry.length) {
    const cmd = geometry[i] & 7, count = geometry[i++] >> 3;
    for (let j = 0; j < count; j++) {
      if (cmd === 1 || cmd === 2) {
        const dx = geometry[i++]; x += (dx >> 1) ^ (-(dx & 1));
        const dy = geometry[i++]; y += (dy >> 1) ^ (-(dy & 1));
        if (cmd === 1) { line = [[x, y]]; lines.push(line); }
        else if (line) line.push([x, y]);
      }
      // cmd 7 = ClosePath: no extra data
    }
  }
  return lines;
}

map.on("moveend", () => {
  if (activeMode !== "streets" || !map.getSource("sdn-arrows")) return;
  clearTimeout(_sdnDebounce);
  _sdnDebounce = setTimeout(loadSdnDirect, 200);
});

// ── Event listeners (registered once after first load) ───────

map.on("load", () => {
  map.on("click",      "flow-stations", onFlowStationClick);
  map.on("mouseenter", "flow-stations", () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", "flow-stations", () => { map.getCanvas().style.cursor = ""; });

  // Stats-panel row hover → bounce the corresponding map marker
  const statsPanel = document.getElementById("stats-panel");
  statsPanel.addEventListener("mouseover", (e) => {
    let row = e.target.closest("tr[data-lng]");
    if (!row) {
      const sr = e.target.closest("tr[data-sparkline-for]");
      if (sr) row = statsPanel.querySelector(`tr[data-id="${sr.dataset.sparklineFor}"]`);
    }
    if (!row) return;
    startBounce([parseFloat(row.dataset.lng), parseFloat(row.dataset.lat)]);
  });
  statsPanel.addEventListener("mouseleave", () => stopBounce());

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
    if (feature) showStationPopup(feature.properties, coords);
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
});
