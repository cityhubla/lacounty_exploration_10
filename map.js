const map = new maplibregl.Map({
  container: "map",
  style: "./style.json",
  center: [-118.2998, 33.7399],
  pitch: 30,
  zoom: 12,
  minZoom: 9,
  hash: true,
  logoPosition: "top-right",
});

// --- FGB loading ---

function getRect() {
  const b = map.getBounds();
  return { minX: b.getWest(), minY: b.getSouth(), maxX: b.getEast(), maxY: b.getNorth() };
}

async function loadFGB(url, sourceName) {
  const features = [];
  try {
    for await (const feature of flatgeobuf.deserialize(url, getRect())) {
      features.push(feature);
    }
  } catch (err) {
    console.error("FGB load error", url, err);
  }
  map.getSource(sourceName).setData({ type: "FeatureCollection", features });
}

function reloadAll() {
  loadFGB("./data/gravitymain-all-v2.fgb", "gravitymain");
  loadFGB("./data/openchannel-v2.fgb", "openchannel");
}

async function loadWatershed() {
  const features = [];
  try {
    const response = await fetch("./data/watershed-4326.fgb");
    for await (const feature of flatgeobuf.deserialize(response.body)) {
      features.push(feature);
    }
  } catch (err) {
    console.error("FGB load error watershed", err);
  }
  map.getSource("watershed").setData({ type: "FeatureCollection", features });
}

// --- Flow stations ---

async function loadFlowStations() {
  try {
    const resp = await fetch("./data/flow_stations.geojson");
    if (!resp.ok) return;
    const data = await resp.json();
    map.getSource("flow-stations").setData(data);
  } catch (err) {
    console.warn("flow_stations.geojson not found — run: python download_flow.py --save-geojson");
  }
}

function onFlowStationClick(e) {
  if (!e.features.length) return;
  const p = e.features[0].properties;
  const coords = e.features[0].geometry.coordinates.slice();

  const flow =
    p.flow_cfs !== null && p.flow_cfs !== ""
      ? `${Number(p.flow_cfs).toLocaleString(undefined, { maximumFractionDigits: 1 })} cfs`
      : "—";
  const updated = p.updated
    ? new Date(p.updated).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "—";

  new maplibregl.Popup({ maxWidth: "220px" })
    .setLngLat(coords)
    .setHTML(
      `<div style="font-family:'Roboto Mono',monospace;font-size:12px;line-height:1.6">` +
        `<strong style="font-size:13px">${p.name}</strong><br>` +
        `<span style="color:#666">Flow:</span> ${flow}<br>` +
        `<span style="color:#aaa;font-size:10px">as of ${updated}</span><br>` +
        `<a href="https://dpw.lacounty.gov/wrd/rainfall/Home/ViewDurationFlow?id=${p.id}&duration=1" ` +
        `target="_blank" style="color:#2b8cbe;font-size:11px">Full time series ↗</a>` +
      `</div>`
    )
    .addTo(map);
}

// --- Watershed hover ---

let hoveredWatershedId = null;

function onWatershedMove(e) {
  if (!e.features.length) return;
  if (hoveredWatershedId !== null) {
    map.setFeatureState({ source: "watershed", id: hoveredWatershedId }, { hover: false });
  }
  hoveredWatershedId = e.features[0].id;
  map.setFeatureState({ source: "watershed", id: hoveredWatershedId }, { hover: true });
}

function onWatershedLeave() {
  if (hoveredWatershedId !== null) {
    map.setFeatureState({ source: "watershed", id: hoveredWatershedId }, { hover: false });
  }
  hoveredWatershedId = null;
}

// --- Setup on load ---

map.on("load", () => {
  // Stream flow monitoring stations (data/flow_stations.geojson)
  // Generate/refresh with: python download_flow.py --save-geojson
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
        [">", ["coalesce", ["get", "flow_cfs"], 0], 0], "#1565c0",
        "#fff",
      ],
      "circle-opacity": 0.95,
      "circle-stroke-width": 2,
      "circle-stroke-color": "#1565c0",
    },
  });

  map.on("click", "flow-stations", onFlowStationClick);
  map.on("mouseenter", "flow-stations", () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", "flow-stations", () => { map.getCanvas().style.cursor = ""; });

  map.on("mousemove", "watershed-hover", onWatershedMove);
  map.on("mouseleave", "watershed-hover", onWatershedLeave);

  loadWatershed();
  loadFlowStations();
  reloadAll();
  map.on("moveend", reloadAll);
});
