# 화면 기능 지도

[← README](../README.md) · [사용 설명서](guide.md) · [설계 코어](architecture.md)

루프백 현황판(`src/dashboard/`)이 보여 주는 경로·요소·동작의 지도다. 화면을 고치는 PR은 이 표와 `bun run ui-smoke`(`scripts/ui-smoke.ts`)의 요소 목록을 같이 고친다.

## 스모크 대상

`scripts/ui-smoke.ts`가 이 표를 읽어 경로를 방문한다. page는 Chrome으로 데스크톱(1280x800)·모바일(390x844)에서 열어 콘솔 오류·미처리 예외·오류 로그·HTTP 4xx 이상이 0건이고 필수 요소가 모두 있어야 통과한다. api는 상태 코드만 본다.

| 경로 | 종류 | 필수 요소 |
| --- | --- | --- |
| `/` | page | `#main[data-board]`, `.topbar`, `nav.sidenav`, `main#view`, `#detail`, `#search` |
| `/?view=turns` | page | `main#view`, `.view-head` |
| `/?view=turns&layout=list` | page | `main#view`, `.view-head` |
| `/?view=flow` | page | `main#view`, `.view-head` |
| `/?view=lanes` | page | `main#view`, `.view-head` |
| `/?view=approvals` | page | `main#view`, `.view-head` |
| `/?view=monitors` | page | `main#view`, `.view-head` |
| `/?view=alerts` | page | `main#view`, `.view-head` |
| `/?view=system` | page | `main#view`, `.view-head`, `section.sys-card[data-card="daemon"]` |
| `/healthz` | api | |
| `/api/snapshot` | api | |

## 현황판 (`jabbu-pocket dashboard`)

페이지(`/` 또는 터널 접두 한 단계)와 GET·HEAD만 받고 쓰기 요청은 405다(`src/dashboard/server.ts`). `Host`가 루프백·`allowedHosts`가 아니면 421이다.

### 라우트

| 경로 | 내용 |
| --- | --- |
| `/` | 현황판 페이지. 쿼리 `view`(`inbox` 기본·`turns`·`flow`·`lanes`·`approvals`·`monitors`·`alerts`·`system`, 모르는 값은 인박스), `card`·`task`·`item`·`diff`(상세 패널을 그 대상으로 연 채 시작), `layout=list`(턴을 표로), `stale=1`(인박스에서 방치 pane만), `q`(검색어)·`sort`(`state`·`title`·`kind`·`turns`·`age`·`updated`)·`desc=1`(정렬 방향) |
| `/api/snapshot` | 스냅샷 JSON(`hidden=1`은 숨은 탭의 폴링). 페이지가 15초마다 다시 읽는다 |
| `/healthz`, `/manifest.webmanifest`, `/icons/<이름>.png` | 상태 한 줄, 웹 앱 매니페스트, 아이콘 |
| `/api/turn/<id>/trace`, `/api/job/trace?name=`, `/api/pane/trace` | 턴·백그라운드 잡·카드의 트레이스 |
| `/api/thread/conversation?origin=`, `/api/thread/live`, `/api/thread/live/events` | 대화의 omp 세션(마스킹)과 실행 중 턴 내용(한 번 읽기·이벤트 스트림) |
| `/api/monitor/detail?id=`, `/api/diff?lane=` `?task=` | 모니터 상세, 병합하려는 변경 |
| `/api/board`, `/api/board/events`, `/api/pane/conversation`, `/api/pane/plan` | `herdrBoard` 설정이 있을 때만(없으면 404 `board_disabled`) |

터널 접두(`/task/…`)가 붙어도 API는 접두 유무와 관계없이 맞는다(`src/dashboard/routes.ts`).

### 화면 골격 (`src/dashboard/html.ts`)

- `.topbar`: 위치 `nav.crumbs`, 상태 팝업 `.status-pop`, 모델 한도 팝업 `.limits-pop`. 전체 테스트가 돌거나 대기하면 `.heavy-pop`(🧪 칩).
- `nav.sidenav`: `a.nav-item[data-view]`. 주 보기는 인박스·턴·흐름·승인 대기, 나머지(레인·모니터·알림·시스템)는 보조 줄. 레인이 0개면 레인 항목을, 문제 있는 모니터(연속 실패·열린 사건)도 열린 예약도 없으면 모니터 항목을 숨긴다(그 보기를 연 동안은 보인다). 개수 `.nav-count`(경고면 `.is-warn`).
- `main#view`: 선택한 보기 본문. 제목 줄 `.view-head`(`h1.view-title`, 개수 `.count-chip`).
- `#search`: 제목·TASK·머신 검색. 일치하지 않는 행은 `.is-dim`으로 흐려질 뿐 사라지지 않는다.
- `aside#detail`: 상세 패널(`?card=`·`?task=`·`?item=`·`?diff=`로 열림, 닫기 `[data-close]`/`Esc`). 탭 `#detail-tabs`(개요 `#detail-head`, 계획 `#detail-plan`, 대화 `#detail-conv`, 트레이스 `#detail-trace`), 디스코드 답하기 링크 `#detail-discord`.
- `#toast`, `#event-stack`, `#stale`(상태 알림 줄, 보일 때 탭 제목에 실패 표시).
- 키보드는 `Esc`(열린 메뉴·팝오버·상세 패널·트레이스 span 상세 닫기, 검색어 비우기)만 지원한다(`src/dashboard/boot-client.ts`).
- 테마는 시스템·라이트·다크(`[data-theme-set]`), localStorage `jabbu-theme`에 저장한다.

### 보기

| `view` | 제목(`h1.view-title`) | 요소·동작 |
| --- | --- | --- |
| `inbox` | 에이전트 인박스 | 그룹 `section.grp#col-mine`(내 차례)·`#col-working`(진행 중)·`#col-read`(읽을 것)·`#col-done`(확인함). 에이전트 패널·TASK와 확인 필요/진행 중 대화(자신·피어 봇, `a[data-conversation]`) 포함. 그룹별 `details#more-<그룹>`, `details#closed`(최근 닫힘). 확인 필요 개수 `.view-sum`, 다음 할 일 줄, 방치 필터 칩. herdr 머신 옆 봇 상태 줄 `a.bot-pill`(봇 상태 자료가 있을 때만. 점·처리 중 턴 수는 시스템 `peers` 카드와 같은 판정이고, 누르면 시스템 보기) |
| `turns` | 턴 | 채널·대화별 턴 보드, `layout=list`면 표. 대화 상세는 개요·대화·트레이스 탭, 잡 상세는 개요·트레이스 |
| `flow` | 흐름 | 열린 TASK가 있는 요청의 TASK 사슬. 열린 카드 제목에 진행률 막대 `.meter`와 `완료 수/전체`. 막힌(blocked) TASK가 있으면 탭 경고 |
| `lanes` | 레인 | 레인 목록(없으면 탭 숨김) |
| `approvals` | 승인 대기 | 열린 승인 카드, 최근 결정, 최근 자동 선택(`.list-section`) |
| `monitors` | 모니터 | 모니터별 다음 실행·실패 연속·열린 인시던트, 아래 `예약` 칸에 열린 대화 타이머(문제 있는 모니터도 예약도 없으면 탭 숨김) |
| `alerts` | 알림 | 열린 알림(탭 숫자는 열린 것만), 닫힌 게이트 기록 |
| `system` | 시스템 | `section.sys-card[data-card]`: `daemon`, `discord`, `peers`, `sweep`, `ledger`, `backup`, `cost`, `resources`, `pool`, `quota`, `gates`, `monitors`, `hosts`(호스트 점검)(일부는 설정·데이터가 있을 때만이고 `hosts`는 `dashboard.opsStatus`를 설정했을 때만. herdr 호스트 상태는 `monitors` 카드). 카드 머리에 점과 정상/주의/문제 낱말, `.sys-expand`(펼치기) |

### 주요 상태

- 섹션을 읽지 못하면 그 보기 본문이 `.notice.is-danger`("읽기 실패" + 오류 이름 + 다음 행동)로 바뀌고 제목 줄은 남는다. DB가 없는 새 홈에서는 대부분의 섹션이 이 상태다.
- 데몬이 꺼져 있으면 시스템 보기의 `daemon` 카드가 "문제"다.
- `herdrBoard`가 없으면 `#main[data-board="0"]`이고 보드 스트림을 열지 않는다. 있으면 `data-board="1"`과 `script#board-data`.
- 스냅샷을 만들지 못하면 페이지·`/api/snapshot`이 500이다.
