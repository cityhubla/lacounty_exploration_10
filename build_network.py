import geopandas as gpd
import pandas as pd
from shapely.ops import unary_union, snap

SNAP_TOLERANCE = 2.0  # meters — increase if gaps persist

gm = gpd.read_file("data/gravitymain-all.fgb")
oc = gpd.read_file("data/openchannel.fgb")

merged = gpd.GeoDataFrame(
    geometry=pd.concat([gm.geometry, oc.geometry], ignore_index=True),
    crs=gm.crs,
).to_crs("EPSG:26911")  # UTM Zone 11N — metric CRS for LA County

print(f"Loaded {len(merged)} features")

# Snap all endpoint gaps within tolerance
reference = unary_union(merged.geometry.values)
snapped = merged.geometry.apply(lambda g: snap(g, reference, SNAP_TOLERANCE))

# unary_union splits every line at its intersections → clean shared nodes
network = unary_union(snapped.values)

geoms = list(network.geoms) if network.geom_type == "MultiLineString" else [network]

result = gpd.GeoDataFrame(geometry=geoms, crs="EPSG:26911").to_crs("EPSG:4326")
result.to_file("data/drains_network.fgb", driver="FlatGeobuf")

print(f"Done: {len(result)} segments → data/drains_network.fgb")
