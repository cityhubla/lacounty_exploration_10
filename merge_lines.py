import geopandas as gpd
from shapely.ops import linemerge

SRC = "data/gravitymain-all-v1.fgb"
DST = "data/gravitymain-all-v2.fgb"

gdf = gpd.read_file(SRC)
print(f"Input:   {len(gdf):,} MultiLineStrings")

# All features are single-part MultiLineStrings — unwrap to plain LineStrings
gdf = gdf.explode(index_parts=False).reset_index(drop=True)
print(f"Exploded: {len(gdf):,} LineStrings")

# Within each DIAMETER_HEIGHT class, merge any segments that share exact endpoints.
# Other attributes (layer, path, WATERSHD) are dropped because they may differ
# across segments that get joined.
out_rows = []
for diam, group in gdf.groupby("DIAMETER_HEIGHT", dropna=False):
    merged = linemerge(group.geometry.values.tolist())
    geoms = list(merged.geoms) if merged.geom_type == "MultiLineString" else [merged]
    for g in geoms:
        out_rows.append({"DIAMETER_HEIGHT": diam, "geometry": g})

result = gpd.GeoDataFrame(out_rows, crs=gdf.crs)
reduction = (1 - len(result) / len(gdf)) * 100
print(f"Output:  {len(result):,} LineStrings  ({reduction:.1f}% reduction)")

result.to_file(DST, driver="FlatGeobuf")
print(f"Written → {DST}")
