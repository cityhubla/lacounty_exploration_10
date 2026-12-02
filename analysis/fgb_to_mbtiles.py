#!/usr/bin/env python3
"""
Convert a FlatGeobuf (.fgb) file to a vector MBTiles file using ogr2ogr.

Usage:
    python fgb_to_mbtiles.py input.fgb output.mbtiles
    python fgb_to_mbtiles.py input.fgb output.mbtiles --min-zoom 8 --max-zoom 14
    python fgb_to_mbtiles.py input.fgb output.mbtiles --layer-name my_layer
"""

import argparse
import subprocess
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(
        description="Convert FlatGeobuf to vector MBTiles via ogr2ogr",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
examples:
  %(prog)s data/openchannel.fgb data/openchannel.mbtiles
  %(prog)s data/openchannel.fgb data/openchannel.mbtiles --min-zoom 8 --max-zoom 14
  %(prog)s data/input.fgb data/output.mbtiles --layer-name my_layer --overwrite
        """,
    )
    parser.add_argument("input",  help="input .fgb file")
    parser.add_argument("output", help="output .mbtiles file")
    parser.add_argument("--min-zoom",   type=int, default=8,  metavar="Z", help="minimum zoom level (default: 8)")
    parser.add_argument("--max-zoom",   type=int, default=14, metavar="Z", help="maximum zoom level (default: 14)")
    parser.add_argument("--layer-name", metavar="NAME", help="override output layer name (default: input filename stem)")
    parser.add_argument("--overwrite",  action="store_true", help="overwrite output file if it exists")
    args = parser.parse_args()

    src = Path(args.input)
    dst = Path(args.output)

    if not src.exists():
        sys.exit(f"ERROR: input file not found: {src}")

    if dst.exists() and not args.overwrite:
        sys.exit(f"ERROR: output file already exists: {dst}\n       Use --overwrite to replace it.")

    layer_name = args.layer_name or src.stem

    cmd = [
        "ogr2ogr",
        "-f", "MVT",
        str(dst),
        str(src),
        "-nln", layer_name,
        "-dsco", f"MINZOOM={args.min_zoom}",
        "-dsco", f"MAXZOOM={args.max_zoom}",
        "-dsco", "FORMAT=MBTILES",
        "-progress",
    ]

    if args.overwrite:
        cmd.insert(2, "-overwrite")

    print(f"Input:      {src}")
    print(f"Output:     {dst}")
    print(f"Layer name: {layer_name}")
    print(f"Zoom:       {args.min_zoom}–{args.max_zoom}")
    print()
    print("Running:", " ".join(cmd))
    print()

    result = subprocess.run(cmd)
    if result.returncode != 0:
        sys.exit(f"\nERROR: ogr2ogr exited with code {result.returncode}")

    print(f"\nDone → {dst}")


if __name__ == "__main__":
    main()
