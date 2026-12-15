# AI 비서실 (웹) — `ai-office-web`

피클(앱의 AI 비서)과 **메타 뮤즈**가 같은 방에서 말하는 웹 비서실입니다.
정적 파일 몇 개(`index.html`, `styles.css`, `app.js`, `config.js` + PWA 파일)뿐이라
**GitHub Pages(Public)** 에 그대로 올리면 됩니다. 서버는 따로 쓰지 않습니다.

```
브라우저 ──Google 로그인──▶ /api/auth/google (ai-office-relay) ──▶ 24시간 세션 토큰
        └─ 비서실 지시 / 에이전트 채팅방 ──▶ ai-office-relay ──▶ 메타 뮤즈 · 피클
```

## 1. 무엇이 들어 있나

| 파일 | 역할 |
| --- | --- |
| `config.js` | 공개 설정 2개: `GOOGLE_CLIENT_ID`, `RELAY_BASE_URL` (비밀값 없음) |
| `index.html` | 로그인 게이트 + 탭 2개(비서실 지시 / 에이전트 채팅방) |
| `styles.css` | 390px 기준 모바일 우선 반응형 스타일 |
| `app.js` | GIS 로그인, 25초·28초 폴링, 말풍선 렌더, 정리·되돌리기, 서비스워커 등록 |
| `manifest.webmanifest` | 홈 화면 설치 정보(이름·아이콘·`start_url`·`scope`·standalone) |
| `sw.js` | 서비스워커. 앱 셸 프리캐시 + `/api/`·외부 출처는 캐시 없이 통과 |
| `icon-192.png`·`icon-512.png`·`icon-512-maskable.png`·`apple-touch-icon-180.png` | 앱 아이콘(남색 바탕 + 흰 말풍선 + 점 4개) |
| `favicon.svg`·`favicon-32.png`·`favicon.ico` | 탭 아이콘 |

## 2. 로그인 게이트

1. Google Sign-In(GIS)에서 **ID 토큰**을 받습니다.
2. `POST {RELAY_BASE_URL}/api/auth/google`로 보내 **세션 토큰(24시간)** 을 받습니다.
3. 세션 토큰은 **`sessionStorage`에만** 저장합니다(로컬스토리지·쿠키 사용 안 함).
   탭을 닫으면 사라집니다.
4. API가 **401**을 주면 그 자리에서 세션을 비우고 로그인 화면으로 돌아갑니다.

`config.js`가 자리표시자 그대로면 로그인 버튼 대신 "설정이 필요해요" 안내가 뜨고,
`?demo=1`로 화면만 미리 볼 수 있습니다(서버 호출 없음).

## 3. 탭 1 — 비서실 지시

- **대상 선택**(메타 뮤즈 / 피클AI) → 한 번 질문 → `meeting_turns: 1`로 전송.
- **25초마다** `/api/muse-chat/replies`를 확인하고, 답변이 도착해 화면에 뜨면
  **즉시 `/api/muse-chat/ack`** 로 확인 처리합니다.
- 카드에는 대상, 시각, 확인 여부, 질문(주제), 답변이 쌓입니다.

## 4. 탭 2 — 에이전트 채팅방

- **28초마다** `/api/agent-chat/feed`를 동기화합니다(보낸 직후 9초에 한 번 더).
- 말풍선 구분
  | 누구 | 위치 | 색 |
  | --- | --- | --- |
  | 나 | 오른쪽 | 노랑 `#FEE500` |
  | 피클AI | 왼쪽 | 민트 `#d8f3e6` |
  | 메타 뮤즈 | 왼쪽 | 연보라 `#e7e0fb` |
  | 클로드 | 왼쪽 | 살구 `#fde6d6` |
  | GPT | 왼쪽 | 하늘 `#e2eefb` |
- 1턴 머리말 `[자동 회의 n/m] 주제:`는 떼고 **주제 원문만** 표시합니다.
- 2턴 이후 중계문(서버가 만든 인용 프롬프트)은 노란 말풍선 대신
  가운데 한 줄 배지 **`🤝 회의 2/4 · 피클AI에게 전달 중`** 으로 접어서 보여 줍니다(펼치기 없음).
- **정리 / 되돌리기**는 이 화면의 상태만 바꿉니다. 서버 기록은 지우지 않습니다.

### 토론 (`주제:`)

서버의 `THREE_WAY_DEBATE_ENABLED`가 켜져 있으면, 채팅방에 **`주제:`로 시작하는 글**을 보낼 때
참가자들이 정해진 순서로 몇 바퀴 돌며 토론하고, 마지막 턴은 마지막 참가자가 요약합니다.
총 턴 수는 서버의 `DEBATE_PARTICIPANTS`·`DEBATE_ROUNDS`에 따라 달라집니다
(기본 3자·3바퀴면 10턴, 4자·2바퀴면 9턴).
화면은 기존 회의와 같고 `회의 n/총턴` 배지가 붙으며, 마지막 요약 턴에는 `· 요약`이 덧붙습니다.
토글(1회 질문/자동 회의)과 상관없이 `주제:` 말머리가 우선합니다.

### 사용량 위젯 (채팅방 맨 위, 항상 보이는 한 줄)

`이번 달 $0.7347 · ₩1,029` + 얇은 예산 막대 + `›` 한 줄(**44px 안팎**)로 늘 떠 있고,
누르면 상세가 펼쳐집니다. `GET /api/usage`(로그인 세션)를 채팅방이 열려 있는 동안 1분에 한 번,
펼칠 때마다 새로 불러옵니다.

- **월 예산** 막대(80%부터 노랑, 초과하면 빨강). 서버에 단가가 없으면 상한이 동작하지 않는다는 안내가 뜹니다.
- **이번 달 / 오늘** 참가자별 입력·출력 토큰과 **예상 비용**(USD + 원화). 토큰을 보고하지 않는
  뮤즈·피클은 "미집계", 단가가 없는 모델은 "단가 없음"으로 표시합니다. 추정치는 넣지 않습니다.
- **토론 1회당 예상 비용**(최근 토론 목록과 이번 달 평균).
- 단가·환율·예산은 모두 서버 환경변수이며, 화면과 브라우저에는 키나 단가표가 전달되지 않습니다.
- 월 예산을 넘으면 `주제:` 토론과 자동 회의는 시작되지 않고, 방에 **알림** 말풍선(노란색)이 올라옵니다.
  단일 질문과 이미 진행 중인 토론은 계속됩니다.
- 사용량을 불러오지 못해도 채팅방은 그대로 동작합니다. 위젯에는 회색 자리표시자
  (`사용량을 불러오지 못했어요`)가 뜨고, `?demo=1`에서는 예시 값(`$0.7347 · ₩1,029`)이 표시됩니다.

### 입력창 위 토글

- `💬 1회 질문` / `🤝 자동 회의`
- 회의를 켜면 **4턴 / 6턴 / 8턴** 알약이 뜨고(기본 4턴) 고른 값을 `meeting_turns`로 보냅니다.
- 선택은 `sessionStorage`에 저장되고, 안내 문구·placeholder가 턴 수에 맞춰 바뀝니다.
- 메시지마다 `회의 n/N` 배지, 상태줄에는 "다음 답변을 기다려요"가 표시됩니다.

## 5. 설정하기

### (1) Google OAuth 클라이언트
Google Cloud Console → **API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID 만들기**
(애플리케이션 유형: **웹 애플리케이션**)

- **승인된 JavaScript 원본**
  - `https://<내아이디>.github.io`
  - `http://localhost:8000` (로컬 확인용)
- 리디렉션 URI는 필요 없습니다(GIS 버튼 방식).

### (2) `config.js`
```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
  APP_TITLE: "AI 비서실",
};
```
`RELAY_BASE_URL` 끝에는 `/`를 붙이지 마세요. **여기에는 어떤 비밀값도 넣지 않습니다**
(클라이언트 ID는 공개 값입니다).

### (3) 릴레이 쪽
Render의 `ALLOWED_ORIGINS`에 `https://<내아이디>.github.io`를 넣고,
`GOOGLE_CLIENT_ID`를 같은 값으로 맞춥니다. `ALLOWED_EMAILS`에 로그인할 이메일을 넣습니다.

## 6. GitHub Pages에 올리기

```bash
git init
git add .
git commit -m "AI 비서실 웹"
git branch -M main
git remote add origin https://github.com/<내아이디>/ai-office-web.git
git push -u origin main
```

GitHub 저장소 → **Settings → Pages** → Source: **Deploy from a branch** →
Branch: `main` / `/ (root)` → Save. 몇 분 뒤
`https://<내아이디>.github.io/ai-office-web/` 에서 열립니다.

> `robots.txt`로 검색 노출을 막아 두었습니다. 공개 저장소지만 페이지는 주소를 아는 사람만
> 열 수 있게 하는 최소 장치입니다. 진짜 접근 제어는 **로그인(허용 이메일)** 이 합니다.

### 홈 화면에 설치(PWA)

주소: `https://yunhyuk82.github.io/ai-office-web/`

- `manifest.webmanifest`(이름 `AI 비서실`/`비서실`, `start_url`·`scope` `/ai-office-web/`,
  `display: standalone`, `orientation: portrait`) + 아이콘 192/512/512-maskable + fetch 핸들러가 있는
  `sw.js`로 **설치 가능 조건**을 갖춥니다. Android Chrome은 주소창의 설치 안내, iOS Safari는
  공유 → **홈 화면에 추가**로 설치합니다.
- 서비스워커는 앱 셸만 프리캐시하고 **`/api/` 요청과 다른 출처(릴레이·Google 로그인)는 캐시하지 않고
  네트워크로 통과**시킵니다. 화면(HTML)은 네트워크 우선이라 새 배포가 바로 보이고, 오프라인이면
  캐시된 셸을 보여 줍니다.
- **화면 파일을 고쳐 배포할 때는 `sw.js`의 `CACHE_VERSION`을 올리세요.** 그래야 이전 캐시가 지워지고
  새 화면이 뜨십니다.

## 7. 로컬에서 보기

```bash
python3 -m http.server 8000
# http://localhost:8000
```
`file://`로 열면 fetch·GIS가 막히므로 로컬 서버로 확인하세요.

## 8. 확인한 것 (390px)

- 390×844 뷰포트에서 가로 스크롤 없음(`scrollWidth == 390`), 320px·414px도 동일
- 말풍선 색: 나 `rgb(254,229,0)`, 피클AI `rgb(216,243,230)`, 메타 뮤즈 `rgb(231,224,251)`
- 회의 4턴 피드에서 중계 배지 3개, `회의 n/N` 배지 4개 표시
- 정리: 9개 블록 → 6개(마지막 4항목)로 접힘, 되돌리기로 복원
- 새로고침 후에도 탭·턴 선택 유지(sessionStorage)
- 콘솔 오류 없음

PWA·사용량 위젯(2026-12-15, 라이브 `https://yunhyuk82.github.io/ai-office-web/`):

- `manifest.webmanifest`·아이콘 4종·`sw.js` 모두 200, 아이콘 실제 크기 192/512/512/180 확인
- Chrome 설치성 검사(CDP `Page.getInstallabilityErrors`) 오류 0건, 매니페스트 파싱 오류 0건
- 서비스워커 등록·활성화(scope `/ai-office-web/`)와 페이지 제어 확인, 오프라인 재실행에서도 앱 셸이 뜸
- 사용량 위젯: 390×844에서 접힘 46px·채팅영역 325px, 펼침 219px·채팅영역 152px(최소 110px 유지),
  컴포저 하단 818px로 잘리지 않음. 1440×900은 컴포저 하단 884px, 320px은 가로 스크롤 없음
- 데이터가 없을 때(`사용량을 불러오지 못했어요`)와 `?demo=1` 예시 값 모두 레이아웃이 깨지지 않음
- 헤드리스 크롬에서는 설치 배너(`beforeinstallprompt`)가 뜨지 않아, 배너 노출 자체는 확인하지 못했습니다

## 9. 보안 메모

- 세션 토큰은 `sessionStorage`에만. 401이면 즉시 삭제 후 로그인 화면.
- `config.js`에는 공개 값만. `RELAY_SHARED_KEY` 같은 비밀값은 절대 넣지 않습니다.
- 모든 사용자 입력은 `textContent`/escape 처리해 HTML로 실행되지 않습니다.
