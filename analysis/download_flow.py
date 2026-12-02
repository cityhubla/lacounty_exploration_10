#!/usr/bin/env python3
"""
Download LA County DPW WRD stream flow/stage data.

Data source: https://dpw.lacounty.gov/wrd/rainfall/Home/Flow
Time series: 15-minute stage (ft) and flow (cfs) readings per monitoring station.
Coverage: approximately the last 12 months of data per station.

Usage:
    python download_flow.py --list-stations
    python download_flow.py --save-geojson
    python download_flow.py --year 2026 --month 11
    python download_flow.py --year 2026
    python download_flow.py --year 2026 --month 11 --stations 3343,3344
"""

import requests
import json
import re
import csv
import argparse
import sys
from datetime import datetime
from pathlib import Path

BASE_URL = "https://dpw.lacounty.gov/wrd/rainfall"

_session = requests.Session()
_session.headers.update({"User-Agent": "Mozilla/5.0 (compatible; flow-data-downloader/1.0)"})


def get_stations():
    """
    Scrape the stream flow monitoring stations from the main Flow page.
    Returns list of dicts: {id, name, lat, lng, flow_cfs}

    The main page embeds station metadata and the current flow reading in the
    DrawWRDRainFall() JS function as a series of variable assignments per station.
    """
    print("Fetching station list from DPW WRD Flow page...")
    resp = _session.get(f"{BASE_URL}/Home/Flow", timeout=30)
    resp.raise_for_status()

    # Each station block looks like:
    #   var hrNum = [VALUE];
    #   var siteName = "NAME";
    #   var markerDisplayText = ...
    #   var viewDurationURL = ... "ViewDurationFlow?id=" + "ID" + ...
    #   var Marker = setRainFallMarker1(map, [LAT], [LNG], ...)
    # Stage (stgNum) may appear nearby but its position relative to hrNum varies.
    pattern = re.compile(
        r'var hrNum = \[([^\]]*)\];\s*'
        r'var siteName = "([^"]+)";\s*'
        r'.*?"ViewDurationFlow\?id="\s*\+\s*"(\d+)"'
        r'.*?setRainFallMarker1\(map,\s*\[([^\]]+)\],\s*\[([^\]]+)\]',
        re.DOTALL,
    )
    stg_re = re.compile(r'var stgNum\s*=\s*\[([^\]]*)\]')

    stations = []
    for m in pattern.finditer(resp.text):
        hr_raw, name, station_id, lat, lng = (
            m.group(1).strip(), m.group(2).strip(), m.group(3).strip(),
            m.group(4).strip(), m.group(5).strip(),
        )
        # Search for stgNum in a 500-char window before the hrNum line
        chunk   = resp.text[max(0, m.start() - 500) : m.start() + 50]
        stg_m   = stg_re.search(chunk)
        stg_raw = stg_m.group(1).strip() if stg_m else ""
        try:
            flow_val = float(hr_raw) if hr_raw else None
        except ValueError:
            flow_val = None
        try:
            stage_val = float(stg_raw) if stg_raw else None
        except ValueError:
            stage_val = None
        stations.append({
            "id": int(station_id),
            "name": name,
            "lat": float(lat),
            "lng": float(lng),
            "flow_cfs": flow_val,
            "stage_ft": stage_val,
        })

    return stations


def fetch_timeseries(station_id):
    """
    Fetch the full time-series records for one station from ViewDurationFlow.

    The page returns all available data (~12 months of 15-minute readings) as
    inline JSON inside the Kendo grid initialisation script. Each response is
    roughly 20 MB; allow 30–60 s per station.

    Returns a list of raw record dicts from the Kendo data array.
    """
    url = f"{BASE_URL}/Home/ViewDurationFlow?id={station_id}&duration=1"
    print(f"  Fetching station {station_id}...", end=" ", flush=True)
    resp = _session.get(url, timeout=180)
    resp.raise_for_status()

    match = re.search(
        r'"data":\s*\{"Data":\s*(\[.*?\])\s*,"Total":',
        resp.text,
        re.DOTALL,
    )
    if not match:
        print("no data found")
        return []

    records = json.loads(match.group(1))
    print(f"{len(records):,} records")
    return records


def filter_records(records, year, month=None):
    """
    Filter raw Kendo records to a specific year and optionally month.
    Returns list of dicts: {datetime, stage_ft, flow_cfs}
    """
    result = []
    for rec in records:
        try:
            dt = datetime.strptime(rec["Report_Time"], "%m/%d/%Y %I:%M:%S %p")
        except (ValueError, KeyError):
            continue
        if dt.year != year:
            continue
        if month is not None and dt.month != month:
            continue
        result.append({
            "datetime": dt.strftime("%Y-%m-%d %H:%M"),
            "stage_ft": rec.get("Scaled_Val", "").strip(),
            "flow_cfs": rec.get("Rating1_Val_Flow", "").strip(),
        })
    return result


def save_csv(records, path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=["datetime", "stage_ft", "flow_cfs"])
        writer.writeheader()
        writer.writerows(records)
    print(f"    → {path} ({len(records):,} rows)")


def save_geojson(stations, path="data/flow_stations.geojson"):
    """
    Save station point locations with current flow readings as GeoJSON.
    The 'flow_cfs' property is the value shown on the DPW map (current reading).
    Re-run with --save-geojson to refresh.
    """
    updated = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    features = [
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [s["lng"], s["lat"]]},
            "properties": {
                "id": s["id"],
                "name": s["name"],
                "flow_cfs": s["flow_cfs"],
                "stage_ft": s["stage_ft"],
                "updated": updated,
            },
        }
        for s in stations
    ]
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f, indent=2)
    print(f"Saved {len(features)} stations → {path}")
    print("  Refresh anytime by re-running: python download_flow.py --save-geojson")


def main():
    parser = argparse.ArgumentParser(
        description="Download LA County DPW WRD stream flow/stage data",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
examples:
  %(prog)s --list-stations
      List all 43 monitoring stations with current readings.

  %(prog)s --save-geojson
      Write data/flow_stations.geojson for the web map (current readings).

  %(prog)s --year 2026 --month 11
      Download November 2026 data for all stations.

  %(prog)s --year 2026
      Download all available 2026 data for all stations.

  %(prog)s --year 2026 --month 11 --stations 3343,3344
      Download November 2026 for two specific stations only.

notes:
  Each station page is ~20 MB. With all 43 stations and --year/--month,
  expect roughly 30-60 s per station and ~1 GB of network traffic.
  Use --stations to limit the download to stations of interest.
        """,
    )
    parser.add_argument("--year", type=int, help="year to download (e.g. 2026)")
    parser.add_argument(
        "--month", type=int, choices=range(1, 13), metavar="1-12",
        help="month to download (1=Jan … 12=Dec); omit for the full year",
    )
    parser.add_argument(
        "--stations", metavar="ID[,ID…]",
        help="comma-separated station IDs to process; default: all stations",
    )
    parser.add_argument(
        "--output", default="data/flow",
        help="output directory for CSVs (default: data/flow)",
    )
    parser.add_argument(
        "--list-stations", action="store_true",
        help="print all available stations and exit",
    )
    parser.add_argument(
        "--save-geojson", action="store_true",
        help="write data/flow_stations.geojson with current readings for the map",
    )
    args = parser.parse_args()

    stations = get_stations()
    if not stations:
        sys.exit("ERROR: could not parse any stations from the Flow page.")

    if args.list_stations:
        print(f"\n{'ID':<12} {'Name':<35} {'Lat':>10} {'Lng':>12}  {'Stage (ft)':>12}  Flow (cfs)")
        print("─" * 95)
        for s in sorted(stations, key=lambda x: x["name"]):
            flow  = f"{s['flow_cfs']:.2f}"  if s["flow_cfs"]  is not None else "—"
            stage = f"{s['stage_ft']:.2f}"  if s["stage_ft"]  is not None else "—"
            print(f"{s['id']:<12} {s['name']:<35} {s['lat']:>10.6f} {s['lng']:>12.6f}  {stage:>12}  {flow}")
        print(f"\n{len(stations)} stations total")
        return

    if args.save_geojson:
        save_geojson(stations)
        return

    if not args.year:
        parser.error("--year is required (unless using --list-stations or --save-geojson)")

    # Apply optional station filter
    if args.stations:
        wanted = {int(x.strip()) for x in args.stations.split(",")}
        stations = [s for s in stations if s["id"] in wanted]
        if not stations:
            sys.exit("ERROR: no stations matched the given IDs")

    label = (
        datetime(args.year, args.month, 1).strftime("%B %Y")
        if args.month
        else str(args.year)
    )
    subdir = f"{args.year}-{args.month:02d}" if args.month else str(args.year)
    out_dir = Path(args.output) / subdir

    print(f"\nDownloading {label} data for {len(stations)} station(s)...")
    print(f"Output: {out_dir}/")
    print("(~20 MB per station, ~30-60 s each)\n")

    total_rows = 0
    for s in stations:
        raw = fetch_timeseries(s["id"])
        if not raw:
            continue
        filtered = filter_records(raw, args.year, args.month)
        if not filtered:
            print(f"    no {label} records found")
            continue
        safe_name = re.sub(r"[^\w\-]", "_", s["name"])
        save_csv(filtered, out_dir / f"{s['id']}_{safe_name}.csv")
        total_rows += len(filtered)

    print(f"\nDone — {total_rows:,} total rows across {len(stations)} station(s)")


if __name__ == "__main__":
    main()
