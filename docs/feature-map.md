# 화면 기능 지도

[← README](../README.md) · [사용 설명서](guide.md) · [설계 코어](architecture.md)

루프백 현황판(`src/dashboard/`)과 오너 웹 대화(`src/web/`, `channels.web`)가 사용자에게 보여 주는 경로·요소·동작의 지도다. 코드에서 확인한 것만 적는다. 화면을 고치는 PR은 이 표와 `bun run ui-smoke`(`scripts/ui-smoke.ts`)의 요소 목록을 같이 고친다.

## 스모크 대상

`scripts/ui-smoke.ts`가 이 표를 읽어 각 경로를 방문한다. page는 Chrome으로 데스크톱(1280x800)·모바일(390x844)에서 열어 콘솔 오류·미처리 예외·오류 로그·HTTP 4xx 이상이 0건이고 필수 요소가 모두 있어야 통과한다. api는 상태 코드만 본다. 인증 `token`은 `Authorization: Bearer <로컬 토큰>`을 붙인다. 경로의 `{conv}`·`{thread}`는 스크립트가 임시 홈에 심은 웹 대화·스레드 ID로 바꾼다.

| 경로 | 종류 | 인증 | 필수 요소 |
| --- | --- | --- | --- |
| `/` | page | none | `#main[data-board]`, `.topbar`, `nav.sidenav`, `main#view`, `#detail`, `#search`, `#cmd-palette`, `#kb-help` |
| `/?view=list` | page | none | `main#view`, `.view-head` |
| `/?view=turns` | page | none | `main#view`, `.view-head` |
| `/?view=turns&layout=list` | page | none | `main#view`, `.view-head` |
| `/?view=flow` | page | none | `main#view`, `.view-head` |
| `/?view=lanes` | page | none | `main#view`, `.view-head` |
| `/?view=approvals` | page | none | `main#view`, `.view-head` |
| `/?view=monitors` | page | none | `main#view`, `.view-head` |
| `/?view=alerts` | page | none | `main#view`, `.view-head` |
| `/?view=system` | page | none | `main#view`, `.view-head`, `section.sys-card[data-card="daemon"]` |
| `/?view=chat` | page | token | `#wc-sidebar`, `#wc-conv-list`, `#wc-messages`, `#wc-input`, `#wc-send`, `#wc-sse-state`, `#wc-init` |
| `/?view=chat&c={conv}` | page | token | `#wc-conv-list .wc-conv-item[data-conv]`, `#wc-messages .wc-row[data-msg-id]`, `#wc-conv-title` |
| `/?view=chat&c={conv}&t={thread}` | page | token | `#wc-thread-pane`, `#wc-thread-messages .wc-row[data-msg-id]` |
| `/healthz` | api | none | |
| `/api/snapshot` | api | none | |
| `/api/web/conversations` | api | token | |

## 현황판 (`jabbu-pocket dashboard`)

루프백에서 읽기 전용이다. 페이지(`/` 또는 터널 접두 한 단계)와 GET·HEAD만 받고 쓰기 요청은 405다(`src/dashboard/server.ts`). `Host`가 루프백·`allowedHosts`가 아니면 421이다.

### 라우트

| 경로 | 내용 |
| --- | --- |
| `/` | 현황판 페이지. 쿼리 `view`(`inbox` 기본·`list`·`turns`·`flow`·`lanes`·`approvals`·`monitors`·`alerts`·`system`), `card`·`task`·`item`·`diff`(상세 패널을 그 대상으로 연 채 시작), `layout=list`(턴을 표로), `stale=1`(인박스·목록에서 방치 pane만). 모르는 `view`는 인박스. `view=chat`은 웹 대화(아래)로 간다 |
| `/api/snapshot` | 스냅샷 JSON(`hidden=1`은 숨은 탭의 폴링). 15초마다 페이지가 다시 읽는다 |
| `/healthz`, `/manifest.webmanifest`, `/icons/<이름>.png` | 상태 한 줄, 웹 앱 매니페스트, 아이콘 |
| `/api/turn/<id>/trace`, `/api/job/trace?name=`, `/api/pane/trace` | 턴·백그라운드 잡·카드의 트레이스 |
| `/api/thread/conversation?origin=`, `/api/thread/live`, `/api/thread/live/events` | 대화의 omp 세션(마스킹)과 실행 중 턴이 쓰는 내용(한 번 읽기·이벤트 스트림) |
| `/api/monitor/detail?id=`, `/api/diff?lane=` `?task=` | 모니터 상세, 병합하려는 변경 |
| `/api/board`, `/api/board/events`, `/api/pane/conversation`, `/api/pane/plan` | `herdrBoard` 설정이 있을 때만(없으면 404 `board_disabled`) |
| `/api/web/*` | 오너 웹 대화 API(아래). 현황판 서버가 같이 받는다 |

접두가 붙은 터널(`/task/…`)에서도 API는 접두 유무와 관계없이 맞는다(`src/dashboard/routes.ts`).

### 화면 골격 (`src/dashboard/html.ts`)

- `.topbar`: 위치 `nav.crumbs`, 상태 팝업(`.status-pop`), 모델 한도 팝업(`.limits-pop`), 명령 버튼(`[data-cmd-open]`). 전체 테스트가 돌거나 대기하면 `.heavy-pop`(🧪 칩)이 붙는다.
- `nav.sidenav`: 보기 이동 `a.nav-item[data-view]`. 주 보기는 인박스·턴·흐름·승인 대기, 나머지(레인·모니터·알림·시스템)는 보조 줄. 레인이 0개면 레인 항목을 숨긴다. 항목마다 개수 `.nav-count`(경고면 `.is-warn`).
- `main#view`: 선택한 보기의 본문. 제목 줄은 `.view-head`(`h1.view-title`, 개수 `.count-chip`).
- `#search`: 제목·TASK·머신 검색(`/`로 포커스). 일치하지 않는 행은 `.is-dim`으로 흐려질 뿐 사라지지 않는다.
- `aside#detail`: 상세 패널(`?card=`·`?task=`·`?item=`·`?diff=`로 열림, 닫기 `[data-close]`/`Esc`). 탭 `#detail-tabs`(개요 `#detail-head`, 계획 `#detail-plan`, 대화 `#detail-conv`, 트레이스 `#detail-trace`), 디스코드 답하기 링크 `#detail-discord`.
- `#cmd-palette`(⌘K/Ctrl+K, `#cmd-input`·`#cmd-list`), `#kb-help`(`?`), `#toast`, `#event-stack`, `#stale`(상태 알림 줄, 보일 때 탭 제목에 실패로 표시), 하단 `.hint-bar`.
- 키보드: `j`/`k`·↑↓ 이동, `Enter` 열기, `e`/`u` 확인·안 읽음, `Esc` 닫기, `/` 검색, `g` 뒤 글자로 보기 이동, `1`–`9` 확인 필요 n번째 열기, `r` 다음 줄의 답하기 링크(`src/dashboard/boot-client.ts`).
- 테마는 시스템·라이트·다크(`[data-theme-set]`), 브라우저 localStorage `jabbu-theme`에 저장한다.

### 보기

| `view` | 제목(`h1.view-title`) | 요소·동작 |
| --- | --- | --- |
| `inbox` | 에이전트 인박스 | 그룹 `section.grp#col-mine`(내 차례)·`#col-working`(진행 중)·`#col-read`(읽을 것)·`#col-done`(확인함). 에이전트 패널·TASK뿐 아니라 확인 필요/진행 중 대화(자신·피어 봇, `a[data-conversation]`)도 포함. 그룹별 `더 보기` `details#more-<그룹>`, `details#closed`(최근 닫힘). 확인 필요 개수 `.view-sum`, 다음 할 일 줄, 방치 필터 칩, 보드/목록 전환 `.view-tools` |
| `list` | 에이전트 목록 | 같은 항목을 `table.list`로(항목이 없으면 `.empty-box`). 그룹 합계 `.group-sum` |
| `turns` | 턴 | 채널·대화별 턴 보드, `layout=list`면 표. 대화 상세는 개요·대화·트레이스 탭, 잡 상세는 개요·트레이스 |
| `flow` | 흐름 | 열린 TASK가 있는 요청의 TASK 사슬. 막힌(blocked) TASK가 있으면 탭 경고 |
| `lanes` | 레인 | 레인 목록(레인이 없으면 탭에서 숨김) |
| `approvals` | 승인 대기 | 열린 승인 카드, 최근 결정, 최근 자동 선택(`.list-section`) |
| `monitors` | 모니터 | 모니터별 다음 실행·실패 연속·열린 인시던트 |
| `alerts` | 알림 | 열린 알림(탭 숫자는 열린 것만), 닫힌 게이트 기록 |
| `system` | 시스템 | 영역별 `section.sys-card[data-card]`: `daemon`, `discord`, `peers`, `sweep`, `ledger`, `backup`, `cost`, `resources`, `pool`, `quota`, `gates`, `monitors`(일부는 설정·데이터가 있을 때만; herdr 호스트 상태는 `monitors` 카드에 함께 표시). 카드 머리에 점과 정상/주의/문제 낱말, `.sys-expand`(펼치기) |

### 주요 상태

- 섹션을 읽지 못하면 그 보기 본문이 `.notice.is-danger`("읽기 실패" + 오류 이름 + 다음 행동)로 바뀌고 제목 줄은 남는다. DB가 없는 새 홈에서는 대부분의 섹션이 이 상태다.
- 데몬이 꺼져 있으면 시스템 보기의 `daemon` 카드가 "문제"다.
- `herdrBoard`가 없으면 `#main[data-board="0"]`이고 보드 스트림을 열지 않는다. 있으면 `data-board="1"`과 `script#board-data`.
- 스냅샷을 만들지 못하면 페이지·`/api/snapshot`이 500이다.

## 오너 웹 대화 (`channels.web`)

`channels.web.enabled`가 아니면 `?view=chat`과 `/api/web/*`는 404 `web_disabled`다. 인증은 로컬 토큰(`state/web-local.token`, 0600 파일, `Authorization: Bearer`) 또는 Cloudflare Access JWT이며 루프백 우회는 없다(`src/web/auth.ts`). POST는 같은 출처(`Sec-Fetch-Site: same-origin`)와 서명된 CSRF 쿠키 `jabbu_csrf` + 헤더 `X-Jabbu-Csrf`가 필요하다.

### 라우트

| 경로 | 내용 |
| --- | --- |
| `/?view=chat` | 서버가 그려 주는 3열 대화 페이지. 쿼리 `bot`(여러 봇일 때), `c`(대화 ID, 없거나 모르면 첫 대화), `t`(스레드 ID), `theme=light|dark`. 모르는 `bot`은 400 `invalid_bot`. CSRF 쿠키와 `<meta name="jabbu-csrf">`를 함께 준다 |
| `GET /api/web/conversations` | 봇 목록·대화 목록·CSRF 토큰(`x-jabbu-csrf` 헤더) |
| `GET /api/web/messages?c=&t=&after=` | 대화(또는 스레드)의 메시지와 렌더된 HTML, 대화일 때 스레드 요약 |
| `GET /api/web/stream` | 변경 알림 SSE |
| `GET /api/web/file?msg=&i=` | 첨부 파일(항상 내려받기) |
| `POST /api/web/send`·`action`·`new`·`upload` | 보내기, 카드 버튼 누르기, 새 대화, 업로드 |
| `POST /api/web/task/<TASK-ID>/followup`·`pause`·`resume` | 현황판 작업 내역 패널의 TASK 조작(주 봇의 TASK만) |

### 화면 (`src/web/chat-page.ts`)

- 상단 `.wc-topbar`: 메뉴 `#wc-menu`(좁은 화면에서 목록 열기), 신호 요약 `#wc-sig-summary`(내 차례·진행 중), 연결 상태 `#wc-sse-state`(처음 "연결 중"), 이동 팔레트 `#wc-cmdk`(⌘K), 현황판 링크, 테마 `#wc-theme`.
- 왼쪽 `aside#wc-sidebar`: 에이전트 목록 `#wc-bot-list`(`data-bot`), 검색 `#wc-search`, 새 대화 `#wc-new`, 대화 목록 `#wc-conv-list`(`.wc-conv-item[data-conv]`, 대화가 없으면 "대화가 없습니다"). 대화는 내 차례·진행 중 같은 그룹 머리 `.wc-grp-head` 아래 놓이고 스레드 수 칩 `.wc-tchip`을 단다.
- 가운데 `main#wc-main`: 대화 제목 `#wc-conv-title`, 봇 표시 `#wc-chan-bot`, 스레드 토글 `#wc-threads-toggle`(스레드가 있을 때만), 메시지 `#wc-messages`(`.wc-row.wc-msg-<역할>[data-msg-id]`; 상태 줄 `.wc-msg-status`, 시스템 줄 `.wc-msg-system`), 카드 버튼 `.wc-act-btn[data-action-id]`, 스레드 막대 `[data-open-thread]`. 입력 `#wc-input`, 전송 `#wc-send`, 첨부 `#wc-attach`·`#wc-file-input`·`#wc-pending-files`, 오류 `#wc-error`.
- 오른쪽 `aside#wc-thread-pane`: 스레드 제목 `#wc-thread-title`, 원글 `#wc-thread-parent`, 답글 `#wc-thread-messages`, 입력 `#wc-thread-input`·`#wc-thread-send`·`#wc-thread-attach`, 닫기 `#wc-thread-close`. `t`가 있으면 `#wc-body.has-thread`.
- 모달: 빠른 이동 `#wc-pal-modal`(`#wc-pal-input`·`#wc-pal-list`), 이미지 확대 `#wc-lb-modal`(`#wc-lb-img`·`#wc-lb-close`).
- 초기 데이터는 `script#wc-init`(JSON)이고, 스타일·스크립트는 `chat-<해시>.{css,js}`로 웹이 켜졌을 때만 내려간다.

### 주요 상태

- 인증 실패는 JSON 401(`auth_required`·`invalid_token`) 또는 403이다. 페이지가 아니라 오류 JSON이 온다.
- 대화가 하나도 없으면 목록에 "대화가 없습니다"가 나오고 `#wc-messages`는 비어 있다.
- 처음에는 `#wc-sse-state`가 "연결 중"이고, 대화의 변경은 `api/web/stream`으로 이어진다.
- 봇이 여러 개면 `?bot=<id>`로 고르고 `#wc-bot-list`에 봇마다 한 줄(내 차례 `!` 표시 포함)이 나온다.
