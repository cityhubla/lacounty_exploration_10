#!/usr/bin/env python3

import sys
from pathlib import Path

import fiona
import geopandas as gpd
import pandas as pd


def list_layers(gdb_path):
    return fiona.listlayers(str(gdb_path))


def pick_layers(layers):
    for i, name in enumerate(layers):
        print(f"  [{i}] {name}")
    raw = input("\nEnter layer numbers to merge (e.g. 0 2 4): ").strip()
    indices = [int(x) for x in raw.split()]
    return [layers[i] for i in indices]


def fix_geometry(gdf):
    gdf = gdf.copy()
    gdf["geometry"] = gdf["geometry"].buffer(0)
    gdf = gdf[gdf["geometry"].is_valid]
    return gdf


def load_layer(gdb_path, layer_name, repair):
    gdf = gpd.read_file(str(gdb_path), layer=layer_name)
    if repair:
        gdf = fix_geometry(gdf)
    return gdf


def prompt_bool(msg):
    return input(msg).strip().lower() in ("y", "yes")


def main():
    if len(sys.argv) < 2:
        gdb_path = Path(input("Path to geodatabase (.gdb): ").strip())
    else:
        gdb_path = Path(sys.argv[1])

    if not gdb_path.exists():
        sys.exit(f"ERROR: not found: {gdb_path}")

    layers = list_layers(gdb_path)
    if not layers:
        sys.exit("ERROR: no layers found in geodatabase")

    print(f"\nLayers in {gdb_path.name}:")
    selected = pick_layers(layers)
    if not selected:
        sys.exit("No layers selected.")

    print(f"\nSelected: {', '.join(selected)}")
    repair = prompt_bool("Fix geometries? [y/n]: ")

    gdfs = []
    for name in selected:
        print(f"Loading {name} ...", end=" ", flush=True)
        gdf = load_layer(gdb_path, name, repair)
        gdf["_source_layer"] = name
        gdfs.append(gdf)
        print(f"{len(gdf)} features")

    merged = pd.concat(gdfs, ignore_index=True)
    merged = gpd.GeoDataFrame(merged, geometry="geometry", crs=gdfs[0].crs)

    default_out = gdb_path.with_suffix(".parquet")
    raw_out = input(f"\nOutput path [{default_out}]: ").strip()
    out_path = Path(raw_out) if raw_out else default_out

    merged.to_parquet(str(out_path))
    print(f"\nWrote {len(merged)} features → {out_path}")


if __name__ == "__main__":
    main()
