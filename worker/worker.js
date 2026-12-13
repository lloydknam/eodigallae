// 어디갈래 도우미 서버 (Cloudflare Workers, 무료 범위)
// 1) GET  /video?url=<유튜브 링크>  → 영상 속 장소를 찾아 좌표와 함께 돌려준다 (코스 만들기용)
// 2) POST /report                  → 숨은 핫플 제보를 텔레그램으로 전달한다
// 3) GET  /subway                  → 서울 지하철 1~9호선 실시간 열차 위치(서울 열린데이터광장)를 한 번에 돌려준다
//    GET  /subway?station=<역이름>  → 그 역의 다음 열차(양방향) 도착정보만 짧게 돌려준다 (인파지도 팝업용, 30초 캐시)
// 4) GET  /story?mapX=&mapY=&radius= 또는 /story?keyword= → 한국관광공사 오디(Odii) 오디오 가이드 검색 (1시간 캐시)
//
// 비밀값(Settings → Variables and Secrets):
//   YOUTUBE_API_KEY   유튜브 Data API 키
//   KAKAO_REST_KEY    카카오 REST API 키
//   SEOUL_API_KEY     (열차지도용) 서울 열린데이터광장 인증키 — GitHub Secrets에 있는 것과 같은 값
//   TELEGRAM_TOKEN    (제보용) 텔레그램 봇 토큰
//   TELEGRAM_CHAT_ID  (제보용) 제보를 받을 채팅 ID
//   ODII_KEY          한국관광공사 오디(Odii) 오디오 가이드 인증키 (공공데이터포털)
//   GH_TOKEN          (인파지도 실행용) lloydknam/eodigallae 저장소의 actions:write 권한 토큰
//
// 예약 작업(Cron Triggers): */10 * * * *  → 인파지도(live.yml) 워크플로를 10분마다 직접 실행시킨다.
//
// 카카오 정책: 장소 좌표·주소는 저장하지 않고 요청 때마다 실시간으로 조회해 바로 돌려준다.

const SITE = "https://lloydknam.github.io";
const DATA = "https://lloydknam.github.io/eodigallae/data";

const cors = (origin) => ({
  "Access-Control-Allow-Origin": origin && origin.startsWith(SITE) ? origin : SITE,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin",
});
const json = (obj, status, origin) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) } });

const norm = (s) => String(s || "").replace(/\(.*?\)|\[.*?\]/g, "").replace(/[^0-9A-Za-z가-힣]/g, "").toLowerCase();
const cityBase = (n) => n.replace(/(특별자치시|특별자치도|광역시|특별시|시|군)$/, "") || n;
const GENERIC = new Set(["카페", "맛집", "시장", "공원", "해변", "바다", "산책", "야경", "숙소", "호텔", "거리", "골목", "전망대", "박물관", "미술관", "핫플", "여행", "브이로그"]);
const NOT_PLACE = /^(인트로|intro|오프닝|아웃트로|outro|엔딩|ending|마무리|숙소|구독|좋아요|bgm|music|음악|광고|협찬|문의|출처|인스타|타임라인|목차|\d+일차|day\s?\d+|도착|출발|이동)/i;

function videoId(url) {
  const m = String(url).match(/(?:youtu\.be\/|v=|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : (/^[A-Za-z0-9_-]{11}$/.test(url) ? url : null);
}

// 영상 설명의 타임라인(01:20 장소)·핀(📍장소) 줄에서 장소 이름 후보
function extractNames(text) {
  const out = [];
  for (const line of text.split(/\n/)) {
    const m = line.match(/^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}\s*[-–—|~:]?\s*(.+)$/) || line.match(/^\s*(?:📍|📌|☕|🍽|▶|✔|\d+\.)\s*(.+)$/u);
    if (!m) continue;
    let t = m[1].split(/\s[-–—|/]\s|[:：(]|https?:\/\//)[0].replace(/[^\w\s가-힣&'·.]/g, " ").trim();
    if (t.length < 2 || t.length > 20 || NOT_PLACE.test(t) || GENERIC.has(norm(t))) continue;
    if (!out.some((x) => norm(x) === norm(t))) out.push(t);
  }
  return out.slice(0, 15);
}

async function kakaoSearch(env, query, near) {
  const u = new URL("https://dapi.kakao.com/v2/local/search/keyword.json");
  u.searchParams.set("query", query); u.searchParams.set("size", "5");
  if (near) { u.searchParams.set("x", near.lng); u.searchParams.set("y", near.lat); u.searchParams.set("radius", "20000"); }
  const r = await fetch(u, { headers: { Authorization: `KakaoAK ${env.KAKAO_REST_KEY}` } });
  if (!r.ok) return [];
  return (await r.json()).documents || [];
}

// 카카오 주소("전북특별자치도 전주시 완산구 …", "서울 중구 …")로 우리 도시 찾기
function cityOfAddress(cities, addr) {
  const t = String(addr || "").split(/\s+/);
  if (!t[0]) return null;
  const sameProv = (c) => c.province.slice(0, 2) === t[0].slice(0, 2);
  return cities.find((c) => c.province === c.name && sameProv(c))            // 특별·광역시
      || cities.find((c) => c.name === t[1] && sameProv(c))
      || cities.find((c) => c.name === t[1]) || null;
}

async function handleVideo(env, url) {
  const id = videoId(url);
  if (!id) return { error: "유튜브 영상 링크를 확인해 주세요." };
  const yr = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${id}&key=${env.YOUTUBE_API_KEY}`);
  if (!yr.ok) return { error: "유튜브 정보를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." };
  const v = ((await yr.json()).items || [])[0];
  if (!v) return { error: "영상을 찾지 못했어요. 공개 영상인지 확인해 주세요." };
  const sn = v.snippet || {};
  const text = [sn.title || "", sn.description || "", (sn.tags || []).join(" ")].join("\n");
  const ntext = norm(text);
  let kakaoLeft = 20;
  const kakao = async (q, near) => (kakaoLeft-- > 0 && env.KAKAO_REST_KEY ? kakaoSearch(env, q, near) : []);

  // 1) 영상에 나온 도시 후보: '전주시'처럼 전체 이름은 3점, '전주'처럼 줄인 이름은 1점
  const index = await (await fetch(`${DATA}/cities.json`, { cf: { cacheTtl: 3600 } })).json();
  const all = index.cities;
  const cand = all.map((c) => {
    const b = cityBase(c.name);
    const score = text.includes(c.name) && c.name !== b ? 3 : (b.length >= 2 && text.includes(b) ? 1 : 0);
    return { c, score };
  }).filter((x) => x.score).sort((a, b) => b.score - a.score || b.c.name.length - a.c.name.length).slice(0, 6);

  // 2) 후보 도시의 관광지 중 영상에 나온 곳 (관광공사 공개 데이터라 좌표 포함)
  const found = [];
  for (const x of cand) {
    x.hits = [];
    if (!x.c.hasData) continue;
    const d = await (await fetch(`${DATA}/cities/${x.c.id}.json`, { cf: { cacheTtl: 3600 } })).json();
    for (const s of d.spots) {
      const k = norm(s.name), kb = norm(s.name.split(/\s+/).slice(-1)[0]);
      if ((k.length >= 3 && ntext.includes(k)) || (kb.length >= 3 && !GENERIC.has(kb) && ntext.includes(kb))) x.hits.push(s);
    }
  }
  // '음성'·'진도'처럼 흔한 낱말과 겹치는 도시는 관광지가 실제로 맞을 때만 인정
  let cities = cand.filter((x) => x.hits.length || x.score >= 3)
    .sort((a, b) => (b.hits.length + b.score) - (a.hits.length + a.score)).slice(0, 3);
  if (!cities.length && cand.length) cities = [cand[0]];
  const anchor = cities[0]?.c;
  const near = (c) => (c?.center ? { lat: c.center[0], lng: c.center[1] } : null);

  for (const x of cities) {
    for (const s of x.hits) {
      const base = { name: s.name, cityId: x.c.id, city: x.c.name, spotId: s.id, source: s.kakao && s.lat == null ? "kakao" : "tour" };
      if (s.lat != null) { found.push({ ...base, lat: s.lat, lng: s.lng, kakao: s.kakao || null }); continue; }
      // 카카오에서만 찾은 장소: 위치는 지금 실시간으로 확인
      const docs = await kakao(`${cityBase(x.c.name)} ${s.name}`, near(x.c));
      const doc = docs.find((dd) => dd.id === String(s.kakao)) || docs.find((dd) => norm(dd.place_name) === norm(s.name));
      found.push({ ...base, kakao: s.kakao || doc?.id || null, lat: doc ? +doc.y : null, lng: doc ? +doc.x : null });
    }
  }
  // 3) 설명란 타임라인·핀 이름은 카카오에서 실시간 확인 (좌표는 응답으로만 전달, 저장 안 함)
  const known = found.map((p) => norm(p.name));
  for (const name of extractNames(text)) {
    const n = norm(name);
    if (n.length < 2 || known.some((k) => k.includes(n) || n.includes(k))) continue;
    const docs = await kakao(anchor ? `${cityBase(anchor.name)} ${name}` : name, near(anchor));
    const doc = docs.find((dd) => norm(dd.place_name).includes(n) || n.includes(norm(dd.place_name)));
    if (!doc) continue;
    const c = cityOfAddress(all, doc.address_name) || anchor;
    found.push({ name: doc.place_name, lat: +doc.y, lng: +doc.x, kakao: doc.id, cat: doc.category_group_name || "",
                 cityId: c?.id || null, city: c?.name || "", source: "kakao" });
    known.push(norm(doc.place_name));
  }
  const th = sn.thumbnails || {};
  return {
    video: { id, title: sn.title, channel: sn.channelTitle, views: +(v.statistics?.viewCount || 0),
             thumb: (th.high || th.medium || th.default || {}).url || "" },
    cities: cities.map((x) => ({ id: x.c.id, name: x.c.name })),
    places: found.slice(0, 25),
  };
}

// 인파지도 워크플로를 직접 실행시킨다. GitHub 예약 실행은 몇 시간씩 밀리는 일이 있어서 Cron으로 보완한다.
// 실행 중이거나 대기 중인 실행이 있으면 건너뛴다(같은 concurrency 그룹은 새 실행이 이전 루프를 끊기 때문).
const GH_REPO = "lloydknam/eodigallae";
const LIVE_WF = "live.yml";
async function dispatchLive(env) {
  if (!env.GH_TOKEN) return { skipped: "GH_TOKEN이 없어요." };
  const H = { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "eodigallae-worker" };
  const base = `https://api.github.com/repos/${GH_REPO}/actions/workflows/${LIVE_WF}`;
  // 최근 실행 5건 중 20분 안에 시작했고 아직 안 끝난 것이 있으면 건너뛴다(멈춰 버린 실행이 영영 막지 않도록 20분 제한).
  const lr = await fetch(`${base}/runs?per_page=5`, { headers: H });
  if (!lr.ok) return { error: `실행 목록 조회 실패 ${lr.status}`, body: (await lr.text()).slice(0, 200) };
  const runs = (await lr.json()).workflow_runs || [];
  const busy = runs.find((x) => x.status !== "completed" && Date.now() - Date.parse(x.created_at) < 20 * 60e3);
  if (busy) return { skipped: "이미 실행 중", run: busy.id, status: busy.status, at: busy.created_at };
  const r = await fetch(`${base}/dispatches`, { method: "POST",
    headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ ref: "main" }) });
  return r.status === 204 ? { dispatched: 204 } : { error: `실행 요청 실패 ${r.status}`, body: (await r.text()).slice(0, 200) };
}

async function handleReport(env, body) {
  const clean = (s, n) => String(s || "").replace(/[<>]/g, "").trim().slice(0, n);
  if (body.website) return { ok: true };   // 스팸 봇용 숨은 칸
  const name = clean(body.name, 60), city = clean(body.city, 30), note = clean(body.note, 400), link = clean(body.link, 300);
  if (name.length < 2 || city.length < 2) return { error: "장소 이름과 도시를 적어 주세요." };
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID) return { error: "제보 받는 곳이 아직 설정되지 않았어요." };
  const text = `📮 어디갈래 숨은 핫플 제보\n장소: ${name}\n도시: ${city}${note ? `\n이유: ${note}` : ""}${link ? `\n링크: ${link}` : ""}`;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
  });
  return r.ok ? { ok: true } : { error: "제보를 보내지 못했어요. 잠시 뒤 다시 해 주세요." };
}

// 서울 지하철 실시간 열차 위치: 1~9호선을 한꺼번에 받아 짧게 줄여 돌려준다.
// 호출 수를 아끼려고 20초 동안은 같은 결과를 재사용한다.
// l 호선 · t 열차번호 · s 현재역 · d 종착역 · u 상행/내선(0)·하행/외선(1) · st 0진입 1도착 2출발 3전역출발 · x 급행(1)
async function handleSubway(env) {
  if (!env.SEOUL_API_KEY) return { error: "서울시 인증키(SEOUL_API_KEY)가 아직 등록되지 않았어요." };
  const trains = [];
  let okLines = 0, lastCode = "";
  await Promise.all(Array.from({ length: 9 }, (_, i) => i + 1).map(async (n) => {
    try {
      const r = await fetch(`http://swopenapi.seoul.go.kr/api/subway/${env.SEOUL_API_KEY}/json/realtimePosition/0/200/${encodeURIComponent(n + "호선")}`);
      if (!r.ok) return;
      const j = await r.json();
      const c = (j.errorMessage || {}).code || j.code;
      if (c && c !== "INFO-000") lastCode = c;
      const list = j.realtimePositionList;
      if (!Array.isArray(list)) return;
      okLines++;
      for (const t of list) trains.push({ l: n, t: t.trainNo, s: t.statnNm, d: t.statnTnm, u: +t.updnLine, st: +t.trainSttus, x: +t.directAt || 0 });
    } catch (e) { /* 한 노선이 실패해도 나머지는 돌려준다 */ }
  }));
  if (!okLines) return { error: lastCode === "ERROR-337" ? "오늘 서울시 실시간 지하철 호출 한도를 다 썼어요." : "서울시에서 열차 위치를 받지 못했어요.", code: lastCode };
  return { at: Date.now(), lines: okLines, trains };
}

// 서울 지하철 실시간 도착정보(역 이름 기준, 양방향 다음 열차). 위치 정보는 쓰지 않고 역 이름만 보낸다.
async function handleSubwayStation(env, station) {
  const name = String(station || "").replace(/역$/, "").trim();
  if (name.length < 2) return { error: "지하철역 이름을 확인해 주세요." };
  if (!env.SEOUL_API_KEY) return { error: "서울시 인증키(SEOUL_API_KEY)가 아직 등록되지 않았어요." };
  let r;
  try { r = await fetch(`http://swopenapi.seoul.go.kr/api/subway/${env.SEOUL_API_KEY}/json/realtimeStationArrival/0/30/${encodeURIComponent(name)}`); }
  catch { return { error: "열차 정보를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." }; }
  if (!r.ok) return { error: "열차 정보를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." };
  let js; try { js = await r.json(); } catch { return { error: "열차 정보를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." }; }
  // 서울시는 인증 오류·호출 한도 초과를 errorMessage가 아닌 최상위 code/message로 돌려준다.
  const code = (js.errorMessage || {}).code || js.code || (js.RESULT || {}).CODE;
  if (code === "ERROR-337") return { error: "오늘 서울시 실시간 지하철 호출 한도를 다 썼어요. 자정이 지나면 다시 보여요.", code };
  if (code && code !== "INFO-000" && code !== "INFO-200") return { error: `열차 정보를 가져오지 못했어요 (${code}).`, code };
  const list = js.realtimeArrivalList || [];
  const lines = new Map();
  for (const t of list) {
    if (!lines.has(t.subwayId)) lines.set(t.subwayId, new Map());
    const dirs = lines.get(t.subwayId);
    const dname = t.updnLine || t.trainLineNm || "방향";
    if (!dirs.has(dname)) dirs.set(dname, []);
    dirs.get(dname).push({ sec: +t.barvlDt || 0, msg: t.arvlMsg2 || "", dest: t.bstatnNm || "", cur: t.arvlMsg3 || "", cd: t.arvlCd ?? "" });
  }
  const out = [...lines].map(([id, dirs]) => ({
    id,
    dirs: [...dirs].map(([name, trains]) => ({ name, trains: trains.sort((a, b) => a.sec - b.sec).slice(0, 3) })).slice(0, 2),
  }));
  const rec = (list[0] && list[0].recptnDt) || "";
  const updated = rec ? rec.slice(11, 19) : new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 19);
  const emsg = (js.errorMessage || {});
  return { station: name, updated, code: emsg.code || '', msg: emsg.message || '', count: list.length, lines: out };
}

// 한국관광공사 오디(Odii) 오디오 가이드: 좌표 근처 또는 검색어로 찾아 필요한 항목만 돌려준다.
async function handleStory(env, { mapX, mapY, radius, keyword }) {
  if (!env.ODII_KEY) return { error: "오디 인증키(ODII_KEY)가 아직 등록되지 않았어요." };
  const op = keyword ? "storySearchList" : "storyLocationBasedList";
  const q = new URLSearchParams({ serviceKey: env.ODII_KEY, MobileOS: "ETC", MobileApp: "eodigallae", _type: "json",
    numOfRows: "10", pageNo: "1", langCode: "ko" });
  if (keyword) q.set("keyword", keyword);
  else { q.set("mapX", mapX); q.set("mapY", mapY); q.set("radius", radius || "300"); }
  let r;
  try { r = await fetch(`https://apis.data.go.kr/B551011/Odii/${op}?${q}`); }
  catch { return { error: "오디 서버에 연결하지 못했어요. 잠시 뒤 다시 해 주세요." }; }
  if (!r.ok) return { error: "오디오 가이드를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." };
  let js; try { js = await r.json(); } catch { return { error: "오디오 가이드를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." }; }
  const code = js?.response?.header?.resultCode;
  if (code && code !== "0000") return { error: "오디오 가이드를 가져오지 못했어요. 잠시 뒤 다시 해 주세요." };
  const raw = js?.response?.body?.items?.item;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const items = list.filter((it) => it.audioUrl).map((it) => ({
    title: it.title, audioTitle: it.audioTitle, script: (it.script || "").trim().slice(0, 1200),
    playTime: +it.playTime || null, audioUrl: it.audioUrl, imageUrl: it.imageUrl || null,
    mapX: +it.mapX || null, mapY: +it.mapY || null,
  }));
  return { items };
}

export default {
  // Cron Triggers: 10분마다 인파지도 실행
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchLive(env).then((r) => console.log("live dispatch", JSON.stringify(r))));
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/video" && request.method === "GET") {
        const id = videoId(url.searchParams.get("url") || "");
        const cacheKey = new Request(`https://cache.eodigallae/video/${id}`);
        const hit = id && await caches.default.match(cacheKey);
        if (hit) return json(await hit.json(), 200, origin);
        const res = await handleVideo(env, id || "");
        if (!res.error) ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(res), { headers: { "Cache-Control": "max-age=3600" } })));
        return json(res, res.error ? 400 : 200, origin);
      }
      if (url.pathname === "/subway" && request.method === "GET") {
        const st = (url.searchParams.get("station") || "").slice(0, 20);
        if (st) {
          const cacheKey = new Request(`https://cache.eodigallae/subway/station/${encodeURIComponent(st)}`);
          const hit = await caches.default.match(cacheKey);
          if (hit) return json(await hit.json(), 200, origin);
          const res = await handleSubwayStation(env, st);
          if (!res.error) ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(res), { headers: { "Cache-Control": "max-age=30" } })));
          return json(res, res.error ? 400 : 200, origin);
        }
        const cacheKey = new Request("https://cache.eodigallae/subway");
        const hit = await caches.default.match(cacheKey);
        if (hit) return json(await hit.json(), 200, origin);
        const res = await handleSubway(env);
        if (!res.error) ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(res), { headers: { "Cache-Control": "max-age=20" } })));
        return json(res, res.error ? 502 : 200, origin);
      }
      if (url.pathname === "/story" && request.method === "GET") {
        const keyword = (url.searchParams.get("keyword") || "").slice(0, 30);
        const mapX = url.searchParams.get("mapX") || "", mapY = url.searchParams.get("mapY") || "";
        const radius = (url.searchParams.get("radius") || "300").slice(0, 6);
        if (!keyword && (!mapX || !mapY)) return json({ error: "위치나 검색어를 알려 주세요." }, 400, origin);
        const cacheKey = new Request(`https://cache.eodigallae/story/${keyword || `${mapX},${mapY},${radius}`}`);
        const hit = await caches.default.match(cacheKey);
        if (hit) return json(await hit.json(), 200, origin);
        const res = await handleStory(env, { mapX, mapY, radius, keyword });
        if (!res.error) ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(res), { headers: { "Cache-Control": "max-age=3600" } })));
        return json(res, res.error ? 400 : 200, origin);
      }
      if (url.pathname === "/report" && request.method === "POST") {
        const res = await handleReport(env, await request.json().catch(() => ({})));
        return json(res, res.error ? 400 : 200, origin);
      }
      if (url.pathname === "/") return json({ ok: true, service: "어디갈래 도우미" }, 200, origin);
      return json({ error: "없는 주소예요." }, 404, origin);
    } catch (e) {
      return json({ error: "잠시 문제가 생겼어요. 다시 해 주세요." }, 500, origin);
    }
  },
};
