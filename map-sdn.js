// ── SDN flow — direct PMTiles fetch, bypassing MapLibre's MVT worker ─────────
// MapLibre's worker throws on this file's coordinates; we decode tiles ourselves
// using tile-local integers (always valid, never null) and convert to Mercator.
// Depends on globals from map.js: map, activeMode, _sdnDebounce, _antPathCancelers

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
