#!/usr/bin/env python3
"""Fetch Korea Tourism Organization regional visitor statistics into public daily JSON files."""
import argparse
import datetime as dt
import json
import os
import time
from pathlib import Path
from urllib.parse import unquote, urlencode
from urllib.error import URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

BASE = "https://apis.data.go.kr/B551011/DataLabService"
OUT = Path("data/visitor")
PAGE_SIZE = 1000
MAX_PAGES = 100
KST = ZoneInfo("Asia/Seoul")


def ymd(day):
    return day.strftime("%Y%m%d")


def date_chunks(start, end):
    """Yield inclusive chunks of at most 31 calendar days."""
    cursor = start
    while cursor <= end:
        chunk_end = min(cursor + dt.timedelta(days=30), end)
        yield cursor, chunk_end
        cursor = chunk_end + dt.timedelta(days=1)


def fetch_chunk(endpoint, start, end, key):
    rows = []
    page = 1
    total = None
    while page <= MAX_PAGES:
        params = {
            "serviceKey": unquote(key),
            "numOfRows": PAGE_SIZE,
            "pageNo": page,
            "MobileOS": "ETC",
            "MobileApp": "EodigallaeLab",
            "startYmd": start,
            "endYmd": end,
            "_type": "json",
        }
        url = f"{BASE}/{endpoint}?{urlencode(params)}"
        req = Request(url, headers={"User-Agent": "EodigallaeLab/1.0"})
        # Public-data endpoints can be intermittently slow; retry connection/timeouts.
        for attempt in range(1, 6):
            try:
                with urlopen(req, timeout=120) as response:
                    payload = json.loads(response.read().decode("utf-8-sig"))
                break
            except (TimeoutError, URLError) as exc:
                if attempt == 5:
                    raise RuntimeError(
                        f"{endpoint} {start}~{end}: connection failed after "
                        f"{attempt} attempts: {exc}"
                    ) from exc
                wait = min(15 * attempt, 60)
                print(
                    f"  Connection attempt {attempt}/5 failed: {exc}; "
                    f"retrying in {wait}s",
                    flush=True,
                )
                time.sleep(wait)

        response_data = payload.get("response")
        if not isinstance(response_data, dict):
            raise RuntimeError(f"{endpoint} {start}~{end}: response object missing: {payload}")
        header = response_data.get("header", {})
        code = str(header.get("resultCode", ""))
        if code not in ("0000", "00"):
            raise RuntimeError(
                f"{endpoint} {start}~{end}: API {code or 'UNKNOWN'} "
                f"{header.get('resultMsg', 'No result message')}"
            )

        body = response_data.get("body", {})
        if not isinstance(body, dict):
            raise RuntimeError(f"{endpoint} {start}~{end}: response body missing")
        items = body.get("items", {})
        if items is None or items == "":
            batch = []
        elif isinstance(items, dict):
            batch = items.get("item", [])
        else:
            batch = items
        if batch is None or batch == "":
            batch = []
        if isinstance(batch, dict):
            batch = [batch]
        if not isinstance(batch, list):
            raise RuntimeError(
                f"{endpoint} {start}~{end}: unexpected items format "
                f"(items type={type(items).__name__}, value={str(items)[:300]!r})"
            )

        if total is None:
            total = int(body.get("totalCount", 0) or 0)
        rows.extend(batch)
        print(
            f"  {endpoint} {start}~{end}: page {page}, "
            f"{len(batch)} rows (totalCount={total})"
        )

        if not batch or len(rows) >= total or len(batch) < PAGE_SIZE:
            break
        page += 1
    else:
        raise RuntimeError(f"{endpoint} {start}~{end}: exceeded {MAX_PAGES} pages")

    if total and len(rows) < total:
        raise RuntimeError(
            f"{endpoint} {start}~{end}: incomplete pagination "
            f"({len(rows)} of {total} rows)"
        )
    return rows


def fetch(endpoint, start, end, key):
    all_rows = []
    for chunk_start, chunk_end in date_chunks(start, end):
        print(f"Fetching {endpoint}: {ymd(chunk_start)}~{ymd(chunk_end)}")
        all_rows.extend(fetch_chunk(endpoint, ymd(chunk_start), ymd(chunk_end), key))
    return all_rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", required=True)
    parser.add_argument("--end", required=True)
    args = parser.parse_args()

    key = os.environ.get("TOUR_API_KEY", "").strip()
    if not key:
        raise SystemExit("Missing GitHub Actions secret: TOUR_API_KEY")

    try:
        start = dt.datetime.strptime(args.start, "%Y%m%d").date()
        end = dt.datetime.strptime(args.end, "%Y%m%d").date()
    except ValueError as exc:
        raise SystemExit(f"Dates must use YYYYMMDD format: {exc}")

    today_kst = dt.datetime.now(KST).date()
    if end < start:
        raise SystemExit("End date must not be earlier than start date.")
    if end > today_kst:
        raise SystemExit(f"End date cannot be in the future (KST today: {ymd(today_kst)}).")

    day_count = (end - start).days + 1
    print(f"Requested range: {ymd(start)}~{ymd(end)} ({day_count} days)")
    OUT.mkdir(parents=True, exist_ok=True)

    for level, endpoint in (
        ("district", "locgoRegnVisitrDDList"),
        ("metro", "metcoRegnVisitrDDList"),
    ):
        records = fetch(endpoint, start, end, key)
        grouped = {}
        for row in records:
            day = str(row.get("baseYmd", row.get("baseymd", ""))).replace("-", "")
            if len(day) == 8 and day.isdigit():
                grouped.setdefault(day, []).append(row)

        written_rows = 0
        for offset in range(day_count):
            day = ymd(start + dt.timedelta(days=offset))
            items = grouped.get(day, [])
            target = OUT / f"{day}-{level}.json"
            if not items:          # 자료가 없는 날은 파일을 만들지 않는다(빈 날짜가 선택지에 뜨지 않게)
                continue
            data = {
                "date": day,
                "level": level,
                "fetchedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                "items": items,
            }
            target.write_text(
                json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n",
                encoding="utf-8",
            )
            written_rows += len(items)
        print(
            f"Completed {level}: {day_count} files, "
            f"{written_rows} rows across {len(grouped)} dates"
        )


def update_index():
    """실제 자료가 있는 날짜 목록을 data/visitor/index.json으로 남긴다(실험실 날짜 선택용)."""
    dates = set()
    for f in OUT.glob("*-district.json"):
        try:
            if json.loads(f.read_text(encoding="utf-8")).get("items"):
                dates.add(f.name.split("-")[0])
        except (OSError, ValueError):
            continue
    payload = {"dates": sorted(dates), "updatedAt": dt.datetime.now(dt.timezone.utc).isoformat()}
    (OUT / "index.json").write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
    update_index()
