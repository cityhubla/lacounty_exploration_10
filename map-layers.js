// ── Sources & layers re-added on every style load ────────────
// Depends on globals from map.js: map, activeMode, _radarOn, animateAntPath
// Depends on map-sdn.js: loadSdnDirect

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

  // FEMA Special Flood Hazard Areas — streets mode only, beneath radar and network
  if (activeMode === "streets") {
    map.addSource("fema-hazard", {
      type: "vector",
      url: "pmtiles://./data/fema-special-hazard-areas.pmtiles",
    });
    map.addLayer({
      id: "fema-hazard-fill",
      type: "fill",
      source: "fema-hazard",
      "source-layer": "fema-special-hazard-areas",
      layout: { "visibility": "none" },
      paint: {
        "fill-color": ["match", ["get", "ZONE_SUBTY"],
          "FLOODWAY",                                              "#7a1500",
          "1 PCT ANNUAL CHANCE FLOOD HAZARD CONTAINED IN CHANNEL", "#e05000",
          "1 PCT DEPTH LESS THAN 1 FOOT",                         "#ef7020",
          "0.2 PCT ANNUAL CHANCE FLOOD HAZARD",                   "#f49540",
          "AREA WITH REDUCED FLOOD RISK DUE TO LEVEE",            "#f8b868",
          "AREA OF MINIMAL FLOOD HAZARD",                         "#fbd98e",
          "#c03a00",  // default: blank " " = general SFHA (AE, A, AH, AO, V, VE)
        ],
        "fill-opacity": 0.55,
      },
    });
    map.addLayer({
      id: "fema-hazard-outline",
      type: "line",
      source: "fema-hazard",
      "source-layer": "fema-special-hazard-areas",
      layout: { "visibility": "none" },
      paint: {
        "line-color": "#5a1000",
        "line-width": 0.5,
        "line-opacity": 0.3,
      },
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
        "raster-opacity":    0.5,
        "raster-saturation": -0.25,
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
      "fill-color": "#c8d4d4",
      "fill-opacity": .8,
      "fill-antialias": false,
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
        "fill-antialias": false,
        "fill-opacity": ["case",
          ["boolean", ["feature-state", "selected"], false], 0.0,
          ["boolean", ["feature-state", "hover"],    false], 0.15,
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
      layout: { "line-cap": "round" },
      paint: {
        "line-color": "#f5f5f5",
        "line-width": { "base": 1, "stops": [[9, 1], [12, 5]] },
        "line-dasharray": [0, 6],
        "line-blur": 2,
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

  // Genasys emergency alert/evacuation zones — always shown
  map.addSource("genasys-alerts", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "genasys-fill",
    type: "fill",
    source: "genasys-alerts",
    paint: {
      "fill-color": ["match", ["get", "AlertReason"],
        "Evacuation Order",   "#ff0000",
        "Evacuation Warning", "#ffff00",
        "Shelter in Place",   "#e2cde2",
        "Advisory",           "#94dceb",
        "#cccccc",
      ],
      "fill-opacity": ["match", ["get", "AlertReason"],
        "Evacuation Order",   0.5,
        "Evacuation Warning", 0.5,
        "Shelter in Place",   1.0,
        "Advisory",           1.0,
        0.3,
      ],
    },
  });
  map.addLayer({
    id: "genasys-outline",
    type: "line",
    source: "genasys-alerts",
    paint: {
      "line-color": ["match", ["get", "AlertReason"],
        "Evacuation Order",   "#cc0000",
        "Evacuation Warning", "#b3a800",
        "Shelter in Place",   "#9e7d9e",
        "Advisory",           "#4a9db0",
        "#999999",
      ],
      "line-width": 2,
      "line-opacity": 0.9,
    },
  });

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
      "circle-color": "#fff",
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
