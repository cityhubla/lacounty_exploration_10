import geopandas as gpd
from shapely.ops import linemerge

SRC = "data/openchannel-v1.fgb"
DST = "data/openchannel-v2.fgb"

gdf = gpd.read_file(SRC)
print(f"Input:    {len(gdf):,} features")

gdf = gdf.explode(index_parts=False).reset_index(drop=True)
print(f"Exploded: {len(gdf):,} LineStrings")

# Group by watershed and merge connected segments within each.
# OWNER, ASBDATE, NAME are dropped — they differ across joined segments.
out_rows = []
for watershd, group in gdf.groupby("WATERSHD", dropna=False):
    merged = linemerge(group.geometry.values.tolist())
    geoms = list(merged.geoms) if merged.geom_type == "MultiLineString" else [merged]
    for g in geoms:
        out_rows.append({"WATERSHD": watershd, "geometry": g})

result = gpd.GeoDataFrame(out_rows, crs=gdf.crs)
reduction = (1 - len(result) / len(gdf)) * 100
print(f"Output:   {len(result):,} LineStrings  ({reduction:.1f}% reduction)")

result.to_file(DST, driver="FlatGeobuf")
print(f"Written → {DST}")
