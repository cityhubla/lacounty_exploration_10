#!/usr/bin/env python3
"""Export LA County stream-gaging station details and cross-section images.

Usage:
    python scrape_stream_gaging_stations.py

The script writes data/stream_gaging_stations.csv and downloads available
cross-section images into data/cross_sections/.
"""

import argparse
import csv
import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import requests


INDEX_URL = "https://dpw.lacounty.gov/wrd/runoff/index.cfm"
USER_AGENT = "Mozilla/5.0 (compatible; stream-gaging-station-export/1.0)"


class TableParser(HTMLParser):
    """Collect table rows and links without requiring an HTML parser package."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows = []
        self._row = None
        self._cell = None
        self._anchor = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tr":
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = {"text": [], "links": []}
        elif tag == "a" and self._cell is not None:
            self._anchor = {"href": attrs.get("href", ""), "text": []}

    def handle_data(self, data):
        if self._cell is not None:
            self._cell["text"].append(data)
        if self._anchor is not None:
            self._anchor["text"].append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self._anchor is not None:
            self._cell["links"].append({
                "href": self._anchor["href"],
                "text": " ".join(" ".join(self._anchor["text"]).split()),
            })
            self._anchor = None
        elif tag in ("td", "th") and self._cell is not None:
            self._cell["text"] = " ".join(" ".join(self._cell["text"]).split())
            self._row.append(self._cell)
            self._cell = None
        elif tag == "tr" and self._row is not None:
            self.rows.append(self._row)
            self._row = None


class LinkParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links = []
        self.images = []
        self._anchor = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "a":
            self._anchor = {"href": attrs.get("href", ""), "text": []}
        elif tag == "img" and attrs.get("src"):
            self.images.append({"src": attrs["src"], "alt": attrs.get("alt", "")})

    def handle_data(self, data):
        if self._anchor is not None:
            self._anchor["text"].append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self._anchor is not None:
            self.links.append({
                "href": self._anchor["href"],
                "text": " ".join(" ".join(self._anchor["text"]).split()),
            })
            self._anchor = None


def fetch(session, url):
    response = session.get(url, timeout=30)
    response.raise_for_status()
    return response


def scrape_index(session):
    parser = TableParser()
    parser.feed(fetch(session, INDEX_URL).text)
    stations = []

    for row in parser.rows:
        if len(row) < 3:
            continue
        station_link = next(
            (link for cell in row for link in cell["links"]
             if "generalinfo.cfm" in link["href"].lower()),
            None,
        )
        if station_link is None:
            continue

        station_url = urljoin(INDEX_URL, station_link["href"])
        station_id = parse_qs(urlparse(station_url).query).get("facinit", [""])[0]
        if not station_id:
            continue

        location = re.sub(
            rf"^{re.escape(station_id)}\s+", "", station_link["text"]
        ).strip()
        stations.append({
            "station_id": station_id,
            "station_location": location,
            "regulated": row[1]["text"],
            "drainage_area_sq_mi": row[2]["text"],
            "station_url": station_url,
        })

    if not stations:
        raise RuntimeError("No station rows were found on the index page.")
    return stations


def download_cross_section(session, station):
    detail = fetch(session, station["station_url"])
    links = LinkParser()
    links.feed(detail.text)
    drawing_link = next(
        (link["href"] for link in links.links
         if "cross-section" in link["text"].lower()),
        None,
    )
    if not drawing_link:
        return None

    drawing_url = urljoin(station["station_url"], drawing_link)
    drawing = fetch(session, drawing_url)
    images = LinkParser()
    images.feed(drawing.text)
    image_src = next(
        (image["src"] for image in images.images
         if "cross-section" in image["alt"].lower()),
        None,
    )
    if not image_src:
        return None

    image_url = urljoin(drawing_url, image_src)
    response = fetch(session, image_url)
    extension = Path(unquote(urlparse(image_url).path)).suffix or ".img"
    return response.content, extension, image_url


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output-csv",
        default="data/stream_gaging_stations.csv",
        help="CSV output path (default: data/stream_gaging_stations.csv)",
    )
    parser.add_argument(
        "--images-dir",
        default="data/cross_sections",
        help="image directory (default: data/cross_sections)",
    )
    args = parser.parse_args()

    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    stations = scrape_index(session)
    images_dir = Path(args.images_dir)
    images_dir.mkdir(parents=True, exist_ok=True)
    missing_images = []

    for index, station in enumerate(stations, start=1):
        image = download_cross_section(session, station)
        if image is None:
            missing_images.append(station["station_id"])
            station["cross_section_url"] = ""
            station["cross_section_image"] = ""
            print(f"[{index}/{len(stations)}] No cross-section available for {station['station_id']}")
            continue

        content, extension, image_url = image
        filename = f"{station['station_id']}{extension}"
        image_path = images_dir / filename
        image_path.write_bytes(content)
        station["cross_section_url"] = image_url
        station["cross_section_image"] = str(image_path)
        print(f"[{index}/{len(stations)}] Downloaded {filename}")

    output_path = Path(args.output_csv)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "station_id",
        "station_location",
        "regulated",
        "drainage_area_sq_mi",
        "station_url",
        "cross_section_url",
        "cross_section_image",
    ]
    with output_path.open("w", newline="", encoding="utf-8-sig") as csv_file:
        writer = csv.DictWriter(csv_file, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(stations)

    print(f"Saved {len(stations)} stations to {output_path}")
    if missing_images:
        print(
            f"No cross-section image was listed for {len(missing_images)} station(s): "
            + ", ".join(missing_images)
        )


if __name__ == "__main__":
    try:
        main()
    except requests.RequestException as error:
        sys.exit(f"Request failed: {error}")
    except RuntimeError as error:
        sys.exit(f"Scrape failed: {error}")
