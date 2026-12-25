# 어디갈래 도우미 서버 (Cloudflare Workers)

앱의 **영상 그대로 여행**(유튜브 링크 → 코스)과 **숨은 핫플 제보**를 처리하는 작은 서버예요. 무료 범위(하루 10만 요청)로 충분해요.

1. dash.cloudflare.com 가입 → Workers & Pages → Create → Worker → 이름 `eodigallae` → Deploy
2. Edit code → `worker.js` 내용을 통째로 붙여넣기 → Deploy
3. Settings → Variables and Secrets → Add (Type: Secret)
   - `YOUTUBE_API_KEY`, `KAKAO_REST_KEY` (GitHub Secrets에 넣은 것과 같은 값)
   - `SEOUL_API_KEY` (열차지도 실시간용, GitHub Secrets에 넣은 서울 열린데이터광장 인증키와 같은 값)
   - `TELEGRAM_TOKEN`, `TELEGRAM_CHAT_ID` (제보를 받을 텔레그램 봇)
   - `ODII_KEY` (오디오 가이드용, GitHub Secrets에 넣은 오디(Odii) 인증키와 같은 값)
4. 주소(`https://eodigallae.<내아이디>.workers.dev`)를 index.html의 `const WORKER = ""`에 넣기

카카오 정책에 따라 장소 좌표·주소는 저장하지 않고, 요청마다 실시간으로 조회해 돌려줘요.

## 열차지도 실시간 연결

1. 위 3번에서 `SEOUL_API_KEY`를 등록하고 Deploy
2. `https://eodigallae.<내아이디>.workers.dev/subway` 를 열어 `{"at":…,"trains":[…]}` 가 나오는지 확인
3. `subway-map.html` 위쪽의 `var WORKER = ""` 에 워커 주소를 넣고 커밋 → 지하철 지도의 **실시간** 버튼이 켜져요

호출은 55초 동안 한 번만 하도록 묶어 두었어요(노선 9개 = 요청 9건). 하루 한도가 모자라면 지하철 전용 인증키를 `SEOUL_SUBWAY_KEY`로 등록해 주세요. 역 도착정보와 한도를 나눠 쓰게 돼요.

## 오디오 가이드(오디) 연결

1. 위 3번에서 `ODII_KEY`를 등록하고 Deploy
2. `https://eodigallae.<내아이디>.workers.dev/story?keyword=경복궁` 을 열어 `{"items":[…]}` 가 나오는지 확인
3. 도시 페이지의 관광지 카드와 국가유산 방문코스에 있는 '🎧 오디오 가이드' 버튼이 켜져요

좌표(`mapX`,`mapY`)로 찾은 결과는 1시간 동안 같은 응답을 재사용해요. 음성·대본의 저작권은 한국관광공사에 있어요.

## 인파지도 (페이지를 열 때 받기)

예약 실행 없이, 누군가 인파지도를 열면 `/crowd?part=0~3` 이 서울시에서 바로 받아 와요. 같은 결과는 5분 동안 다시 써요.
`SEOUL_API_KEY`만 있으면 돼요. 예전에 쓰던 `GH_TOKEN`과 Cron Trigger(`*/10 * * * *`)는 지워도 돼요.
'오늘 추이'는 사람들이 열어 본 시각의 값만 이어서 그려요(아무도 안 본 시간은 비어요).
