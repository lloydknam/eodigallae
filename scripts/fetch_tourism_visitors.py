#!/usr/bin/env python3
"""Fetch Korea Tourism Organization regional visitor statistics into public daily JSON files."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
from urllib.parse import unquote, urlencode
from urllib.request import Request, urlopen

BASE = "https://apis.data.go.kr/B551011/DataLabService"
OUT = Path("data/visitor")

def ymd(d):
    return d.strftime("%Y%m%d")

def fetch(endpoint, start, end, key):
    rows = []
    page = 1
    while page <= 100:
        params = {
            "serviceKey": unquote(key),
            "numOfRows": 1000,
            "pageNo": page,
            "MobileOS": "ETC",
            "MobileApp": "EodigallaeLab",
            "startYmd": start,
            "endYmd": end,
            "_type": "json",
        }
        url = f"{BASE}/{endpoint}?{urlencode(params)}"
        req = Request(url, headers={"User-Agent": "EodigallaeLab/1.0"})
        with urlopen(req, timeout=60) as response:
            payload = json.loads(response.read().decode("utf-8-sig"))
        header = payload.get("response", {}).get("header", {})
        code = str(header.get("resultCode", "0000"))
        if code not in ("0000", "00"):
            raise RuntimeError(f"{endpoint}: API {code} {header.get('resultMsg', '')}")
        body = payload.get("response", {}).get("body", {})
        items = body.get("items", {})
        batch = items.get("item", []) if isinstance(items, dict) else items
        if isinstance(batch, dict):
            batch = [batch]
        if not batch:
            break
        rows.extend(batch)
        total = int(body.get("totalCount", len(rows)) or len(rows))
        if len(rows) >= total or len(batch) < 1000:
            break
        page += 1
    return rows

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", required=True)
    parser.add_argument("--end", required=True)
    args = parser.parse_args()
    key = os.environ.get("TOUR_API_KEY", "").strip()
    if not key:
        raise SystemExit("Missing GitHub Actions secret: TOUR_API_KEY")
    start = dt.datetime.strptime(args.start, "%Y%m%d").date()
    end = dt.datetime.strptime(args.end, "%Y%m%d").date()
    if end < start or (end - start).days > 30:
        raise SystemExit("Date range must be chronological and no longer than 31 days.")
    OUT.mkdir(parents=True, exist_ok=True)
    for level, endpoint in (("district", "locgoRegnVisitrDDList"), ("metro", "metcoRegnVisitrDDList")):
        records = fetch(endpoint, ymd(start), ymd(end), key)
        grouped = {}
        for row in records:
            day = str(row.get("baseYmd", row.get("baseymd", ""))).replace("-", "")
            if len(day) != 8:
                continue
            grouped.setdefault(day, []).append(row)
        for offset in range((end - start).days + 1):
            day = ymd(start + dt.timedelta(days=offset))
            target = OUT / f"{day}-{level}.json"
            data = {
                "date": day,
                "level": level,
                "fetchedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                "items": grouped.get(day, []),
            }
            target.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
            print(f"{target}: {len(data['items'])} rows")

if __name__ == "__main__":
    main()
