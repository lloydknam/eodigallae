#!/usr/bin/env python3
"""
추가 관광 정보 수집기 (한국관광공사 KorService2)

collect.py가 모은 관광지 목록에 두 가지를 더한다.
  1) 소개정보 detailIntro2  → 관광지·문화시설·음식점의 이용시간, 휴무일, 주차, 이용요금
                               결과는 spot["info"] = {"hours", "closed", "parking", "fee"} 로 저장
  2) 숙박 searchStay2        → 도시별 숙소 목록을 city["stays"] 로 저장

두 호출 모두 KorService2 하루 한도(개발계정 1,000회)를 collect.py와 나눠 쓴다.
그래서 호출 상한은 환경변수로 따로 정한다 (워크플로에서 collect는 760회까지만 쓰도록 맞춤).

환경변수
  TOURAPI_KEY           공공데이터포털 일반 인증키(Decoding)  [필수]
  INTRO_MAX_CALLS       소개정보 호출 상한 (기본 150)
  STAY_MAX_CALLS        숙박 호출 상한 (기본 30, 도시당 1회)

사용 예
  python scripts/extras.py
"""
from __future__ import annotations

import datetime as dt
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect  # noqa: E402  TourAPI, 공통 유틸 재사용

DATA = collect.DATA
CITY_DIR = collect.CITY_DIR
CACHE_DIR = collect.CACHE_DIR

INTRO_REFRESH_DAYS = 90
STAY_REFRESH_DAYS = 30
TYPE_STAY = "32"
TYPE_FOOD = "39"

# 콘텐츠 유형별 소개정보 필드 이름 (관광공사 OpenAPI 상세 기능 명세 기준)
INTRO_FIELDS = {
    "12": {"hours": "usetime", "closed": "restdate", "parking": "parking", "fee": "usefee"},
    "14": {"hours": "usetimeculture", "closed": "restdateculture", "parking": "parkingculture", "fee": "usefeeculture"},
    "39": {"hours": "opentimefood", "closed": "restdatefood", "parking": "parkingfood", "menu": "firstmenu"},
    "32": {"checkin": "checkintime", "checkout": "checkouttime", "parking": "parkinglodging"},
}


def now_kst() -> dt.datetime:
    return dt.datetime.now(collect.KST)


def is_stale(at: str | None, days: int) -> bool:
    if not at:
        return True
    try:
        t = dt.datetime.fromisoformat(at)
    except ValueError:
        return True
    return now_kst() - t > dt.timedelta(days=days)


def parse_intro(ctype: str, row: dict) -> dict:
    """소개정보 한 건을 화면에 쓸 짧은 문자열 묶음으로 바꾼다. 비어 있으면 빈 dict."""
    out = {}
    for key, field in INTRO_FIELDS.get(ctype, {}).items():
        val = collect.clean_text(row.get(field), 120)
        if val:
            out[key] = val
    return out


def fetch_intro(api: collect.TourAPI, spot: dict) -> dict:
    rows = api.get("detailIntro2", contentId=spot["id"], contentTypeId=spot.get("type") or None)
    return parse_intro(spot.get("type", ""), rows[0]) if rows else {}


def fetch_stays(api: collect.TourAPI, city: dict) -> list[dict]:
    """도시(법정동 시군구 코드 기준) 숙소 목록. 첫 번째 법정동 코드 하나만 쓴다 (도시당 1회 호출)."""
    codes = city.get("ldong") or []
    if not codes or len(codes[0]) != 5:
        return []
    code = codes[0]
    items = api.get("searchStay2", numOfRows=30, pageNo=1, arrange="P",
                    lDongRegnCd=code[:2], lDongSignguCd=code[2:])
    stays = []
    for it in items:
        try:
            lat, lng = float(it.get("mapy") or 0), float(it.get("mapx") or 0)
        except ValueError:
            lat = lng = 0.0
        stays.append({
            "id": str(it.get("contentid", "")),
            "name": collect.clean_text(it.get("title"), 60),
            "addr": collect.clean_text(f"{it.get('addr1') or ''} {it.get('addr2') or ''}"),
            "lat": round(lat, 6) if lat else None,
            "lng": round(lng, 6) if lng else None,
            "image": (it.get("firstimage") or "").replace("http://", "https://"),
            "thumb": (it.get("firstimage2") or it.get("firstimage") or "").replace("http://", "https://"),
            "tel": collect.clean_text(it.get("tel")),
        })
    return [s for s in stays if s["id"] and s["name"]]


def main() -> None:
    key = os.environ.get("TOURAPI_KEY", "").strip()
    if not key:
        sys.exit("TOURAPI_KEY 환경변수가 필요합니다.")
    intro_max = int(os.environ.get("INTRO_MAX_CALLS", "150"))
    stay_max = int(os.environ.get("STAY_MAX_CALLS", "30"))

    index = collect.load_json(DATA / "cities.json", {"cities": []})
    cache_path = CACHE_DIR / "intro.json"
    intro_cache = collect.load_json(cache_path, {})   # contentId -> {"info": {...}, "at": iso}
    intro_api = collect.TourAPI(key, intro_max)
    stay_api = collect.TourAPI(key, stay_max)

    intro_done = intro_used = stay_done = stay_used = 0
    stay_budget = stay_max
    stop_intro = False

    for city in index["cities"]:
        if not city.get("hasData"):
            continue
        path = CITY_DIR / f"{city['id']}.json"
        data = collect.load_json(path, None)
        if not data:
            continue
        changed = False

        # ── 1) 소개정보: 순위 높은 곳부터 (spots는 이미 순위순)
        if not stop_intro:
            for spot in data.get("spots", []):
                sid = str(spot.get("id", ""))
                if not sid.isdigit() or spot.get("type") not in INTRO_FIELDS:
                    continue
                cached = intro_cache.get(sid)
                if cached and not is_stale(cached.get("at"), INTRO_REFRESH_DAYS):
                    if cached.get("info"):
                        spot["info"] = cached["info"]
                        changed = True
                    continue
                if intro_used >= intro_max:
                    stop_intro = True
                    break
                intro_used += 1
                try:
                    info = fetch_intro(intro_api, spot)
                except collect.QuotaError as e:
                    collect.log("소개정보 중단:", e)
                    stop_intro = True
                    break
                except RuntimeError as e:
                    collect.log(f"  소개정보 실패 {spot.get('name')}: {str(e)[:120]}")
                    continue
                intro_cache[sid] = {"info": info, "at": now_kst().isoformat(timespec="seconds")}
                intro_done += 1
                if info:
                    spot["info"] = info
                    changed = True

        # ── 2) 숙박: 도시당 1회, 30일 지나면 다시
        if stay_budget > 0 and is_stale(data.get("staysAt"), STAY_REFRESH_DAYS):
            try:
                data["stays"] = fetch_stays(stay_api, city)
                data["staysAt"] = now_kst().isoformat(timespec="seconds")
                stay_budget -= 1
                stay_used += 1
                stay_done += 1
                changed = True
            except collect.QuotaError as e:
                collect.log("숙박 중단:", e)
                stay_budget = 0
            except RuntimeError as e:
                collect.log(f"  숙박 실패 {city.get('name')}: {str(e)[:120]}")
                data["staysAt"] = now_kst().isoformat(timespec="seconds")   # 실패해도 다음 실행까지 기다림
                stay_budget -= 1
                stay_used += 1
                changed = True

        if changed:
            collect.save_json(path, data, compact=True)
        if stop_intro and stay_budget <= 0:
            break

    collect.save_json(cache_path, intro_cache, compact=True)
    collect.log(f"완료 · 소개정보 {intro_done}곳 (호출 {intro_used}/{intro_max}) · 숙박 {stay_done}곳 (호출 {stay_used}/{stay_max})")


if __name__ == "__main__":
    main()
