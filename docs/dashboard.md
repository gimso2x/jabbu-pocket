# 현황판

[← 사용 설명서](guide.md)

`jabbu-pocket dashboard`는 데몬과 따로 도는 읽기 전용 HTTP 현황판입니다. 데몬이 죽어도 "데몬 꺼짐"과 DB에 남은 상태를 보여 줍니다. 화면 요소의 지도는 [feature-map.md](feature-map.md)에 있습니다.

```sh
bun src/main.ts dashboard --port 7331          # http://127.0.0.1:7331/
bun src/main.ts dashboard                      # config "dashboard": {"port": 7331}를 씀
```

- **실행**: 포트는 `--port` > config `dashboard.port` 순이고 둘 다 없으면 usage와 종료 코드 2입니다. 주소는 `--bind` > `dashboard.bind` > `127.0.0.1` 순이며 `127.0.0.1`·`::1`만 받습니다([설정](install.md#5-설정-파일-jabbuconfigjson) `dashboard` 행).
  - 뜨면 `dashboard listening url=…` 한 줄을 내고 SIGTERM·SIGINT까지 돕니다. config.json은 읽지만 토큰 파일은 읽지 않습니다(채팅 API 호출 없음).
  - 화면 마스킹 색인은 데몬과 같은 비밀 이름 환경변수·`JABBU_SECRET_GUARD_FILES` 파일로만 채웁니다(토큰 값은 패턴 마스킹이 가림).
  - 스냅샷 한 번이 30초 안에 안 끝나면 그 요청은 500이고 다음 요청이 새로 만듭니다.
  - 서비스(`jabbu-dashboard.service`) 등록은 [7. 서비스 등록](install.md#7-서비스-등록)을 봅니다. 현황판은 시작할 때만 config.json을 읽으므로 `dashboard` 값을 바꾸면 `systemctl --user restart jabbu-dashboard`입니다(`jabbu-pocket reload`는 `restart_required=dashboard`로만 보고, [재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영)).
- **밖에서 보기**: 루프백에만 열고 자체 인증이 없습니다. 다른 컴퓨터에서는 `ssh -L 7331:127.0.0.1:7331 <서버>` 뒤 `http://127.0.0.1:7331/`가 가장 간단하고, 휴대폰 등은 로그인을 앞에 둔 터널·리버스 프록시로만 엽니다(**보안**).
- **경로**(GET·HEAD만, 그 밖의 메서드 405, 모르는 경로 404):
  - `/`(HTML)와 `/api/snapshot`(JSON). 페이지는 `?view=<보기>`·`?card=<key>`·`?task=<TASK ID>`·`?view=<보기>&item=<id>`·`?diff=lane:<이름>`·`?diff=task:<ID>`·`?q=<검색어>`·`?sort=<열>[&desc=1]`(턴 표)에 따라 그 보기·상세가 열린 채 그려집니다. 보기: 인박스·턴·흐름(`?view=flow`)·승인 대기·레인·모니터·알림·시스템, 모르는 이름은 인박스로 돌아갑니다. 레인이 없으면 레인 탭을, 문제 있는 모니터도 열린 예약도 없으면 모니터 탭을 내비에서 숨깁니다(그 보기를 연 동안은 보임).
  - `/api/diff?lane=<레인 이름>` 또는 `?task=<TASK ID>`: 머지 전에 훑는 변경입니다. 레인은 [작업 레인](delegation.md#작업-레인) `변경 칸`과 같은 범위(merge-base~클레임 커밋), TASK는 브랜치 끝까지에서 `docs/tasks`를 뺀 것입니다. 파일별 +/−와 헝크를 마스킹해 내고 전체 400 KB·파일당 60 KB를 넘으면 잘라 `truncated: true`입니다. 클레임 전 레인은 404 `no_claim`, 브랜치 없는 TASK는 404 `gone`, 원격 TASK는 404 `remote_unsupported`입니다.
    `herdrBoard.url`이 있으면 레인 Outcome 카드와 `[TASK]` 도달 카드에 `변경 보기:` 링크가 붙습니다.
  - `/api/turn/<입수 번호>/trace`: 턴 트레이스 JSON(대기 중이거나 없는 턴은 404 `{ ok: false, error }`).
  - `/api/thread/conversation?origin=<대화 키>[&before=<cursor>]`: 그 대화의 omp·agy acp 세션. 장부에 없으면 404 `{"error":"unknown_origin"}`, 세션 파일이 없으면 404 `{"error":"no_session"}`.
  - `/api/thread/live?origin=<대화 키>`·`/api/thread/live/events?origin=<대화 키>`: 진행 중 턴의 `생성 중` 블록 JSON·SSE.
  - `/api/monitor/detail?id=<모니터 id>`: 지시 원문·절차 파일 앞 2000자·최근 실행 10개. 빈 id는 400 `{"error":"invalid_id"}`, 없으면 404 `{"error":"unknown_monitor"}`.
  - `/healthz`(`ok`), `/manifest.webmanifest`, `/icons/{icon-192,icon-512,icon-maskable-512,apple-touch-icon}.png`. 보드가 있으면 아래 보드 경로.
  - 접두사가 붙어도(`/<접두사>/`, `/<접두사>/api/snapshot`) 같은 응답이고 페이지 HTML은 `/`와 한 단계 접두 `/<접두사>/`뿐입니다(`/api/`·`/healthz/`·`/a/b/`는 404). 페이지 안 요청은 상대 경로라 접두 아래에서도 되며, 접두로 열 때는 끝의 `/`까지 붙이고 권장은 전용 호스트의 루트입니다.
- **압축·캐시·사용 기록**: 페이지·`api/*` JSON·스크립트·스타일은 `Accept-Encoding`이 gzip을 허용하면 gzip입니다(1KB 미만·SSE·아이콘 제외). 스크립트·스타일은 `app-<해시>.js`·`app-<해시>.css`(현재 해시만 200, `immutable` 1년 캐시, 그 밖은 404)이고 HTML은 `no-store`(CSP `script-src 'self'`)입니다.
  - 페이지·상세 읽기는 `dashboard_request kind=<종류> view=<탭>`으로 한 줄씩 남습니다. 몇 초마다 오는 `api/snapshot?view=<탭>` 폴링(숨은 탭의 60초 호출은 `snapshot_hidden`)은 1시간마다와 종료 때 `dashboard_request_summary window_s=<초> snapshot:<탭>=<횟수> snapshot_hidden:<탭>=<횟수>` 한 줄로 모입니다(kind와 탭 이름만 남음).
- **화면**: 1024px 이상은 앱 셸(상단 바: 위치·상태 칩·모델 한도·검색, 왼쪽 내비와 그 아래 테마 `시스템`·`라이트`·`다크`(`localStorage`), 가운데 보기, 오른쪽 상세)이고 미만이면 칩 줄·세로 열·전체 화면 상세입니다. `Esc`가 메뉴·상세·검색어를 닫는 것 말고 단축키는 없습니다. 첫 화면은 서버가 그리고(자바스크립트 없이도 읽힘) 15초마다 `api/snapshot`을 다시 받습니다. 외부 CDN·폰트·스크립트는 없습니다. 상세는 카드·행을 누르면 열리고 주소에 `card=`·`task=`·`item=`이 붙으며, 새 탭은 "herdr에서 답하기"·"디스코드에서 답하기"·대화 속 외부 링크만 엽니다.
  - **인박스**(기본): 그룹 `내 차례`·`진행 중`·`읽을 것`·`확인함`. 카드 하나는 herdr 패널(+짝지어진 TASK)이며 확인 필요 순번은 ① 실패(문서 판정·워커 확인 실패·워커 사라짐·알 수 없는 상태) ② 막힘 ③ 그 밖 ④ 답변 도착이고 무리 안은 오래 기다린 순입니다. 패널 없는 열린 TASK는 TASK 단독 카드이고, 닫힌 지 7일 안 된 TASK는 "최근 닫힘"에만 있습니다. 보드가 없는 설치본은 인박스 아래에 `herdr agent list` 결과(로컬과 `dispatchHosts` 호스트별)가 나옵니다.
    - `다음` 줄은 지금 먼저 볼 확인 필요 항목 하나이며 확인 필요가 없으면 `다음 · 기다리는 항목 없음`, 갱신 실패·데몬 꺼짐·보드 끊김이면 `다음 · 상태 모름 — 갱신 끊김`입니다.
    - **방치 필터**(`?stale=1`): TASK에 안 묶인 채 완료·대기 상태로 24시간 넘게(또는 시각을 모르게) 남은 herdr 패널만 보이고 `방치` 배지가 붙습니다. 보기만 하며 패널은 닫지 않습니다. 데몬 재시작 직후에는 시각을 모르는 카드가 많아 `방치 N`이 잠시 부풀 수 있습니다.
    - **안 읽음**: 마지막으로 상세를 연 뒤 상태가 바뀐 카드에 파란 점이 붙습니다(`확인 필요`는 읽은 뒤 30분이 지나도 그대로면 다시 안 읽음). 읽음 기록은 이 브라우저 `localStorage`(`jabbu-inbox-seen`)에만 있어 기기마다 따로이며 처음 열면 보이는 전부를 읽음으로 시작합니다.
    - 카드 `since`(그 상태가 된 시각)는 `<jabbu 홈>/dashboard-board-since.json`(0600)에 상태가 바뀔 때만 임시 파일 뒤 rename으로 남아 `jabbu-dashboard` 재시작에도 이어지고, 보드에서 사라진 카드는 7일 뒤 지웁니다. 파일이 없거나 깨졌거나 저장 상태와 다르면 재시작 직후 처음 본 카드는 `since` 0(경과 `-`, 같은 무리에서 뒤로 밀려 `다음`으로 안 뽑힘)입니다.
  - **턴**(`?view=turns`, 표 보기는 `?view=turns&layout=list`): 대화(= 스레드 = omp 세션) 하나가 카드 하나이고 열은 `확인 필요`·`진행 중`·`완료`입니다. 나오는 대화는 최대 200개이며 열린 턴(`pending`·`sending`·`dispatched`·`uncertain`)이 있는 대화 전부, 마지막 활동(`COALESCE(last_event_at, dispatched_at, created_at)` 최신)이 24시간 안인 대화, 같은 `threadRef`의 `running`(`ok`·`stale`) 백그라운드 작업이 있는 대화입니다.
    - 열은 처음 맞는 것: `확인 필요`(열린 턴 중 `정체`가 있거나 열린 턴 없이 마지막 턴이 실패, `정체`는 `inbound_starved` 게이트와 같은 기준: [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)) → `진행 중`(열린 턴 또는 `running` 작업) → `완료`(`dead`·`failed` 작업은 칸을 안 바꿈).
    - 카드 제목은 대화 첫 턴의 요청 한 줄(마스킹, 80자 넘으면 79자+`…`)이고 요약에 대기 이유(`재시작 대기`·`동결 중`·`팔로업 대기`·`앞 턴 대기`·`전달 대기`)가 붙습니다. drain 중이면 보드 위에 `진행 중인 턴 N개가 끝나면 재시작합니다 (가장 오래된 턴 경과 X). 그동안 들어온 요청은 재시작 뒤 처리됩니다.`가 뜹니다. 내비 "턴" 개수는 열린 턴 있는 대화 수 + `running` 작업 수이고 스냅샷 `turns.threads`가 재료입니다(열린 턴 행 그대로인 `turns.items`도 남음).
    - 카드를 누르면(`?view=turns&item=<대화 키>`) 탭 `개요 / 대화 / 트레이스`가 뜨고 `대화`가 먼저입니다. 옛 주소 `?view=turns&item=<입수 번호>`는 그 턴이 든 대화의 `트레이스` 탭입니다. `디스코드에서 답하기`는 DM은 늘, 서버 채널·스레드·Discord 작업 레인은 `channels.discord.guildIds`에 서버가 정확히 하나일 때만 보입니다(턴 기록에 서버 ID가 없음).
    - `대화`는 그 대화의 omp·`agy acp` 세션(`sessions/<대화>/e<n>/` 최신 파일, `!resume`으로 고른 파일이 있으면 그 파일, agy는 `agy-conversation.json`이 가리키는 `transcript.jsonl`)을 마스킹해 보입니다. 도구 결과는 앞 4000자(실패면 `실패`, 아직 없으면 `진행 중`), 최근 대화 턴 20개씩 "이전 대화 더 보기"로 읽습니다. 턴이 도는 동안 `생성 중` 블록이 `api/thread/live/events`로 1초 안팎 지연으로 따라옵니다.
    - **턴 트레이스**(`트레이스` 탭, 기본은 마지막 턴): 그 턴의 omp 세션 기록(`sessions/<대화>/e<n>/` 최신 파일, `!resume` 선택 파일 우선)에서 턴 시작 뒤 다음 턴 전까지의 모델 호출·도구 호출·하위 에이전트(`<세션 파일 이름>/<이름>.jsonl`, 2단계까지)를 시간축 막대로 그립니다. 행마다 시간·비용이 붙고 가장 오래 걸린 호출에 "가장 느림"이 붙으며 `타임라인`·`흐름도` 보기와 필터 `전체`·`모델만`·`오류만`·`도구만`·`느린 순`이 있습니다. 턴이 도는 동안 1초마다 막대가, 5초마다 기록이 갱신되고 한 기록당 최근 400개 호출까지만 보입니다. 위임한 워커는 자식 행으로, 세션 기록이 없는 모델 호출은 `단계 기록 없음`으로 보입니다.
  - **백그라운드 작업**(턴 보드 아래): 데몬·DB·herdr 밖에서 오래 도는 작업(예: `setsid nohup bun …`)은 `<jabbu 홈>/jobs/<이름>.json`에 진행 상태를 쓰면 행으로 나옵니다. `<이름>`은 `^[a-z0-9][a-z0-9._-]{0,63}$`이고 `.json`만 읽습니다.
    - 필수 `state`(`running`|`done`|`stopped`|`failed`, `stopped`는 일부러 멈춤)·`updatedAt`(ISO 8601). 선택 `title`·`done`·`total`·`unit`·`startedAt`·`pid`·`thread`·`detail`·`log`·`progress`·`cwd`. `thread`는 작업을 띄운 대화 `<채널>:<ts>`(같은 `threadRef` 스레드가 있으면 `running`·`ok`/`stale` 작업이 그 스레드를 `진행 중`에 올림), `log`는 경로만 보이고 읽지 않으며, `progress`는 진행 파일 경로, `cwd`는 작업 디렉터리입니다.
    - `progress`·`cwd`는 `<jabbu 홈>`·`$HOME/work`·`$HOME/.jabbu-*` 아래이고 경로에 `secrets` 구성 요소가 없을 때만 엽니다(밖이거나 심볼릭 링크로 벗어나면 글자만 보임). `progress`는 `realpathSync`로 정규 파일을 확인한 뒤 끝 64KiB를 마스킹해 마지막 40줄을 상세에 보이고, `cwd`는 omp 세션 폴더를 고르는 데만 씁니다.
    - 예: `{"title":"oh-my-pi 코드 지도","state":"running","done":290,"total":10254,"unit":"조각","updatedAt":"2026-11-04T22:48:44+09:00","pid":494313}`. 쓰는 쪽은 임시 파일(예: `<이름>.json.tmp`)에 쓴 뒤 `rename`합니다. `done`·`total`이 0 이상 정수이고 `done ≤ total`일 때만 진행 막대와 `done/total unit (pct%)`가 나옵니다.
    - 판정: `state=failed`는 실패, `running`인데 `pid`가 있고 프로세스가 없으면 멈춤(프로세스 없음), `running`인데 `updatedAt`이 10분 넘게 지났으면 갱신 끊김, JSON이 깨졌거나 `state`·`updatedAt`이 없으면 파일 오류(제목은 파일 이름)입니다. 실패·멈춤·갱신 끊김·파일 오류가 있으면 내비 "턴"에 경고가 켜집니다.
    - 완료·중단·멈춤(프로세스 없음)은 "끝난 백그라운드 작업"에 접혀 `updatedAt` 뒤 24시간까지, 실패(`failed`)는 7일까지 남고 전체는 최대 50개 최근순입니다. `title`·`detail`은 마스킹 뒤 120자·200자로 자릅니다. 다 끝난 파일은 쓰는 쪽이 지웁니다.
    - 행을 누르면(`?view=turns&item=job:<이름>`) `개요`(상태·진행·시작·갱신·pid·스레드·로그·진행 파일·cwd·설명·진행 기록 40줄)와 `트레이스`(`api/job/trace?name=<이름>`: `cwd`의 최신 omp 세션, `running`이고 `dead`가 아니면 5초마다 재읽음)가 열립니다.
    - 진행 파일이 없어도 `systemd-run --user --unit=jabbu-<이름> …`으로 띄운 작업은 도는 동안 `<이름>` 진행 중 행이 나옵니다(`systemctl --user show 'jabbu-*.service'`의 `Transient=yes`·`ActiveState=active` 유닛, 제목은 `--description="<제목>"`). 같은 이름·pid의 진행 파일이 있으면 파일 행만, `jabbu-job-*` 유닛은 안 나옵니다. 유닛은 끝나면 빠지므로 완료·실패를 남기려면 진행 파일을 씁니다. `systemctl`이 없는 호스트는 목록이 비고, 다른 이유로 실패하면 "systemd 유닛 목록" 파일 오류 행 하나가 나옵니다.
  - **모니터**(`?view=monitors`): 켜진 모니터를 다음 실행 순으로 한 행씩 보이며 일정·지시 첫 문장(마스킹 80자)·보내는 곳·최근 7회 결과 점이 있고, `실행 중`·`최근 실패`(연속 실패 N회, 최근 7회 안)·`사건 N` 배지가 붙습니다. 연속 실패나 열린 사건이 있으면 내비·시스템 보기의 모니터 카드가 주의입니다. 상세는 `item=<모니터 id>`입니다.
    - **예약**: 모니터 묶음 아래 `예약` 칸에 열린 대화 타이머(`followup arm --in`·`--at`·`--cron`, `peerHomes`의 로컬 설치본 것 포함)가 다음 시각 순으로 나옵니다. 행은 `#<id> <라벨>`·주기(`한 번 · MM-DD HH:MM` 또는 모니터와 같은 cron 말)·깨울 글 첫 줄(마스킹 80자)·다음 시각·울린 횟수이고 상세는 없습니다. 내비 모니터 개수에 예약 수가 더해집니다. 스냅샷은 `monitors.timers`(없으면 키 없음)입니다.
  - **승인 대기**: 대기 중인 [승인](usage.md#승인) 카드마다 행 하나이고 `N분 남음`(10분 이하 경고, 지나면 `만료 처리 중`)·`되돌릴 수 없음` 배지가 붙습니다. 승인·거절은 채팅 카드에서 하며 세부 항목·링크는 승인 장부의 `detail_json`·`card_url`·`origin_url`에서 옵니다(칼럼이 생기기 전 행은 `세부 내용 없음(요약만 받은 요청)`). 위에 최근 7일 `승인`·`거절`·`답장`·`만료` 횟수가, 아래 `최근 결정`에 끝난 요청 20개가 나옵니다.
  - **알림**: 아직 정리 안 된(`alerted`) 인시던트마다 카드 하나입니다. 제목은 `gate:<이름>`이면 [게이트 이름표](monitors.md#건강-게이트와-자가-보고), `turns:<대화>`면 "대화 턴 연속 실패 · <대화>", `dispatch:<대화>`면 "턴 전달 실패 · <대화>"이고 배지는 게이트 판정을 따라 `지금 열림`·`지금은 닫힘 · 기록만 남음`·`상태 모름`(열린 것이 먼저)입니다. 내비 숫자는 지금 열린 알림만 셉니다.
  - **시스템**: 데몬·Discord 게이트웨이·스윕/하트비트·전달 장부·백업·7일 비용·호스트 리소스·워커 풀·계정 한도·모니터·herdr 머신·게이트 카드에 `정상`·`주의`·`문제`가 붙습니다. `sweep_stalled` 기준 초과, 전달 장부의 모호·만료, `backup_age` 기준(36시간) 초과([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고))가 주의이고 게이트 카드는 `jabbu-pocket gates`와 같습니다.
  - **흐름 고리**(`?view=flow`): 요청 스레드가 어떤 `[TASK]`를 거쳐 어디까지 왔는지를 `요청` 상자 → 병렬 묶음 상자들로 그립니다. 대상은 최근 7일 안에 등록됐거나 열린(working·blocked·review) TASK가 있는 스레드이고, 열린 TASK 중 막힌 첫 TASK(없으면 가장 먼저 등록된 것)에 `지금 여기`가 붙습니다. `요청` 제목은 첫 입수 글에서 인용 감싸기(`[인용·전달된 자료]` 안내 줄과 `<<<quoted-…>>>` 블록)를 뺀 오너 글이고, 남은 글이 없거나 첨부뿐이면 `[첨부] <첫 TASK 제목>`입니다. 상자는 `?view=flow&item=<TASK ID>`에서 TASK 상세를 엽니다.
    - **병렬 묶음**: TASK를 등록 순으로 놓고 지금 묶음이 끝나기 전에 등록된 TASK는 같은 묶음에 쌓습니다(묶음 끝은 닫힌 시각 중 가장 늦은 것, 열린 TASK는 등록 뒤 10분). 등록 시각을 모르는 TASK는 맨 끝에 혼자 묶음이고, 묶음 사이 노란 `대기 N분`은 앞 묶음이 끝난 뒤 다음 등록까지의 시간입니다(앞 묶음에 열린 TASK가 있거나 1분 미만이면 없음).
    - TASK 상세에는 ID·위험 등급·브랜치·머신, AC 충족 수/전체, 단계 띠(`스펙 → S1…Sn → 판정 a/b → 리뷰 → 머지·반영`: 단계가 9개를 넘으면 앞쪽은 `S1–Sk 완료`, 뒤쪽은 `+m 남음`으로 접음, 막히면 `막힘 <이유>`), PROGRESS status·updated·막힌 이유·워커 상태, 스냅샷 열린 TASK의 `acceptance`(`{ id, text, checked }`)·`steps`(`{ id, text, done }`) 목록(마스킹)이 나옵니다. 헤드리스 `[TASK]`(`runtime='headless'`)는 워커 세션(`jabbu/task/<에이전트>`)의 대화와 실시간 턴이 TASK 상세·흐름 항목에만 붙고 `turns.threads`에는 없습니다.
  - **묻는 말·마지막 말**: 이 머신(local)의 omp 패널이 막혔거나(blocked) 끝났으면(done) 세션 파일에서 마지막 assistant 메시지를 찾습니다. 세션 파일은 `herdr agent list`의 `agent_session` 경로(절대경로 `.jsonl`만)이고 끝에서부터 256KB씩(`TAIL_SCAN_CHUNK_BYTES`, `src/omp/tail-scan.ts`) 줄 단위로 거꾸로 최대 4MB(`SESSION_TAIL_MAX_BYTES`, `src/omp/session-tail.ts`) 읽습니다.
    - 막힌 패널은 `ask` 질문을 `묻는 말: <질문>`(여러 개면 `외 N개`)과 선택지로, 결과 없는 다른 도구 호출이면 `도구 실행 승인 대기: <도구>`, 오류로 끝났으면 `프로바이더 오류: <첫 줄>`로 보입니다. TASK 없이 끝난 패널은 마지막 답 첫 문장(120자)을 `답변 도착 · <첫 문장>`으로 보입니다. 모두 마스킹합니다.
    - 한 스냅샷에서 패널 12개(막힌 패널 먼저), 읽기 전체 1.5초가 한도이며 안 바뀐 파일(경로·수정 시각·크기 같음)은 다시 안 읽고 깨진 줄은 건너뜁니다. 파일이 없거나 못 읽으면 그 패널만 비고, 다른 호스트(`dispatchHosts`) 패널의 세션 파일은 읽지 않습니다.
  - **모델 칩**: 턴 카드·대화 `개요`에 그 대화 omp 세션의 모델(공급자 뺀 이름)과 thinking을 `claude-opus-5-5 · high`로 보입니다. 세션 파일은 `origins.session_file`, 없으면 `session_dir` 바로 아래 가장 최근 `*.jsonl`이며 앞 64KB와 끝 256KB에서 읽고 `!model`·`!thinking` 값이 있으면 그것을 씁니다. 마지막 `model_change`의 `resolvedModelIsFallback`이 참일 때만 `폴백`(경고색)입니다.
  - **마지막 지시**(`마지막 지시`): herdr 에이전트에 지시를 넣을 때마다(위임 새 시작·후속, `[TASK]` 시작·재개, 스위퍼 리마인더) 마스킹한 120자 미리보기와 시각을 `herdr_prompts` 표에 남기고(herdr가 받았을 때만, 에이전트당 최근 20개, 30일 뒤 삭제, 원문 없음) 보드 카드에 한 줄로 붙입니다. 다른 머신 카드는 원격 기록을 이름으로만 찾아 이름이 겹치면 가장 최근 것이 보입니다.
  - **탭 신호**: 탭 제목은 확인 필요 개수 `(2) 확인 필요 · jabbu 현황판`(없으면 `jabbu 현황판`, 갱신 실패·데몬 꺼짐·보드 끊김이면 `(!) jabbu 현황판`)이고 숨은 탭도 60초마다 스냅샷을 받으며 요청이 8초 안에 답이 없으면 갱신 실패입니다.
- **읽기 전용**: 스냅샷은 10초 재사용합니다(그동안 데몬 소켓·herdr·ssh·git을 다시 안 부름). 가진 스냅샷을 바로 답하고 홈이 바뀌었거나 60초가 지났으면 뒤에서 한 번만 다시 만들며(`generatedAt`이 만든 시각), 새 계산을 기다리는 경우는 첫 요청과 홈이 바뀐 뒤 30초(안 바뀐 홈은 90초)가 넘은 스냅샷뿐입니다. 뒤 계산이 실패하면 `dashboard snapshot_failed`를 남기고 묵은 값을 답합니다.
  - DB는 매번 읽기 전용 핸들로만 엽니다. 섹션마다 `{ ok: true, … }` 또는 `{ ok: false, error }`라서 herdr 호스트 하나가 꺼져 있어도 그 항목만 실패입니다. `gates`는 게이트별 `name`·`state`·`detail`(`collectGates`를 스냅샷당 한 번, 실패하면 `gates`만 `ok:false`이고 알림 카드는 `상태 모름`), `backup`은 `local`·`offsite`의 시각과 나이(오프사이트 미설정은 `null`)입니다.
  - 제한시간: 데몬 소켓 10초, `herdr agent list` 로컬 10초·ssh 15초, TASK 문서 평가 행당 15초.
- **보안**: 메시지 본문(입수 원문, 전달 본문, 모니터 답·payload·지시, 승인 답글)은 스냅샷에 넣지 않습니다. 예외: 턴 보드 대화의 요청 한 줄과 모니터 지시 첫 문장(마스킹 뒤 80자, 모니터 턴은 제외), 예약 라벨과 깨울 글 첫 줄(마스킹, 80자), 막히거나 끝난 로컬 omp 패널의 `ask` 질문·선택지(각 400자)와 막힌 이유·마지막 답 첫 문장(120자).
  - 요청할 때만 내보내는 것: 모니터 지시·절차 파일 전문(`api/monitor/detail`, 마스킹, 모니터 답·payload는 어디에도 없음), omp 세션 본문(`api/thread/conversation`, 모든 글 마스킹: 세션 내용이 보이므로 루프백 밖 노출은 아래 Cloudflare Access 뒤에서만).
  - 턴 트레이스(`api/turn/<입수 번호>/trace`)는 도구·모델 이름·시각·토큰·비용과 마스킹한 도구 의도 한 줄(60자)·실패한 도구 출력 첫 부분(160자)·실패한 모델 호출 오류(160자)만 내보냅니다. 제목·요약·요청 한 줄 같은 자유 문자열은 마스킹 뒤 HTML escape됩니다.
  - 앱 자체 인증은 없습니다. 루프백 밖으로는 전용 호스트의 루트로 Cloudflare Access를 앞에 두고서만 엽니다. 예: Cloudflare Tunnel ingress에 `hostname: jabbu.example.com`, `service: http://127.0.0.1:<port>`를 catch-all보다 위에 넣고 같은 호스트에 Access 애플리케이션·정책을 걸어 로그인한 사용자만 통과시킵니다.
- **에이전트 보드(herdr 작업 보드 대체)**: config에 `herdrBoard`가 있으면 herdr-web-ui(`herdrBoard.api`, 기본 `http://127.0.0.1:7317`)의 `/api/machines/events`를 읽기 전용 GET 한 줄기로 붙잡습니다. 끊기거나 45초 동안 heartbeat 주석 줄조차 없으면 스스로 다시 붙습니다.
  - 연결된 모든 머신의 에이전트 패널이 인박스 카드로 나옵니다. 열: 확인 필요(blocked·모르는 상태, 짝지어진 TASK가 blocked이거나 판정 실패, TASK 없이 done인 답변 도착)·진행 중(working)·완료·대기(idle·TASK가 있는 done). 카드에 머신·워크스페이스·탭 이름, 상태 배지, 상태가 된 뒤 지난 시간(모르면 `-`)이 붙고, `tasks.agent`가 패널의 에이전트 이름과 같거나 TASK worktree가 패널 cwd와 같으면 TASK가 카드에 합쳐집니다.
  - 보드는 `api/board/events`(변경마다 스냅샷, 15초 keep-alive)로 실시간이고 나머지는 15초마다 갱신됩니다. `herdrBoard`가 없으면 보드 없이 `herdr agent list` 블록 그대로입니다.
  - 카드 상세(`?card=<key>`)는 개요(`dashboard.herdrWebUrl`이 있으면 "herdr에서 답하기" 링크)·대화·plan·트레이스(로컬 omp 워커 카드만: 마지막 턴을 모델·도구·하위 에이전트 폭포로)입니다. 카드 key는 로컬 머신이면 `<pane>`, 다른 머신이면 `<machine id>:<pane>`입니다. 본문은 마스킹 뒤 제한된 마크다운으로만 그리며(원격 이미지·스크립트·iframe 없음) 입력 보내기·패널 조작은 없습니다.
  - 경로: `api/board`(`{ ok, generatedAt, machines, cards }`, 첫 목록 전이나 끊긴 동안 503 `{"error":"herdr_unreachable"}`, 보드가 꺼진 설치본은 404 `board_disabled`), `api/board/events`(SSE `event: snapshot`),
    `api/pane/conversation?card=<key>[&before=…]`·`api/pane/plan?card=<key>`(herdr-web-ui `/api/pane/<종류>` 또는 `/api/machines/<id>/pane/<종류>`로 GET만 전달, 상류 10초, 보드에 없는 key는 404 `unknown_pane`(`pane/*` 공통), 상류 실패는 502 `upstream`·`herdr_unreachable`),
    `api/pane/trace?card=<key>`(트레이스를 켜지 않은 현황판은 404 `trace_disabled`, 로컬 omp 카드가 아니면 404 `unsupported_card`, 세션 파일이 없거나 턴이 없으면 404 `no_session`), `api/job/trace?name=<name>`(`trace_disabled` 404, 이름 형식이 틀리면 400 `invalid_name`, 없는 작업 404 `unknown_job`, `cwd`가 없거나 허용 루트 밖이거나 세션이 없으면 404 `no_session`).
  - herdr 작업 보드(`~/repos/herdr-board`, 7330)에서 옮겨 오기:
    1. config에 `"dashboard": {"port": 7331, "herdrWebUrl": "<herdr-web-ui 공개 주소>"}`를 넣고 `herdrBoard.url`을 현황판 공개 주소(예: `https://jabbu.example.com/`)로 바꾼 뒤 `jabbu-pocket reload`를 실행합니다. "진행 보기" 링크가 `<현황판>?card=<key>`로 바뀝니다(키 형식이 같아 코드 변경 없음).
    2. 이미 보낸 메시지의 옛 `https://<host>/task/?card=…` 링크는 터널(예: cloudflared ingress)에서 그 호스트의 `path: ^/task(/|$)` 규칙 서비스를 `http://127.0.0.1:<현황판 포트>`로 바꾸면 열립니다(현황판은 `/task/` 같은 접두와 `?card=`를 받음). 같은 Access 정책을 유지하고 설정 파일은 `.bak`을 남긴 뒤 바꿉니다.
    3. 옛 링크가 현황판으로 열리는 것을 확인한 뒤 herdr 작업 보드 플러그인을 멈추고 걷어냅니다.
- **호스트 점검**: config에 `"dashboard": {"port": 7331, "opsStatus": {"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}}`를 넣으면 시스템 화면에 "호스트 점검" 카드가 생깁니다(형식은 [설정 표](install.md#5-설정-파일-jabbuconfigjson)). 명령은 5초 안에 다음 모양의 JSON을 stdout으로 내야 합니다(시각은 epoch 초).

  ```json
  {"generated": 1794559823.5, "hosts": [{"host": "oci", "label": "OCI", "ts": 1794559822.4, "online": true,
    "checks": [{"id": "board-http", "label": "board(:7317)", "ok": true, "detail": "HTTP 200",
                "severity": "alert", "state": "ok", "requires_host": null}]}]}
  ```

  `state`는 `ok`·`fail`·`stale`·`skipped`, `severity`는 `alert`·`notice`·`info`입니다.
  - 호스트마다 `정상 n/m · 보고 나이 · 건너뜀 k` 한 줄과 `fail`·`stale` 점검(❌ alert·🆕 notice·ℹ info, 라벨·detail)이 나오고 `skipped`는 수만 셉니다. `online:false` 호스트는 `보고 끊김 · <나이> 전`이고 그 호스트의 `stale` 점검은 `점검 m개 판정 보류`로 묶습니다.
  - 읽기 실패·alert `fail`은 문제, 오프라인 호스트와 그 밖의 `fail`·`stale`은 주의입니다(오래 꺼진 호스트 알림은 ops-check가 보냄). `data.repos`가 있는 점검은 `detail`·`data`를 버리고 `안 올림 a · 미커밋 b · stash c` 수만 보입니다. `url`이 있으면 `전체 보기` 링크가 붙습니다.
  - 같은 명령은 성공·실패 모두 60초에 한 번만 돕니다. 알림 탭·메뉴 숫자·게이트에는 넣지 않습니다.
- **모델 한도**: config에 `"dashboard": {"port": 7331, "usageLimits": {"omp": [["omp","usage","--json","-r","-p","anthropic"],["omp","usage","--json","-r","-p","zai"]], "agy": ["agy","-p","/usage","--print-timeout","25s"], "agyAccountsDir": "/home/me/.agy-accounts"}}`를 넣으면 모든 화면 위 막대에 소스마다 한도 칩이 붙습니다. `omp`는 provider마다 명령 하나(Claude·GLM), `agy`는 Antigravity입니다.
  - 칩은 폭에 따라 1440px 이상 `5h`·`주` 남은 %, 1280~1439px과 휴대폰은 소스마다 가장 적게 남은 % 하나, 1024~1279px은 소스별 색 점과 전체 최저 %이며 마우스를 올리거나 포커스하면 소스별 타일이 펼쳐집니다.
  - agy 출력에는 계정 이름이 없으므로 첫 줄에 계정 이름을 찍는 명령을 `"agyAccount": ["cat","/home/me/.agy-accounts/current"]`처럼 줍니다(실패하면 `계정 확인 실패`). `agyAccountsDir`를 함께 주면 그 디렉터리의 `order` 파일에 적힌 계정(`<이름>.token` 존재분, 최대 32개)을 임시 `HOME`으로 한 번에 4개까지 병렬 조회해 팝오버에 계정별 `5시간`·`주간`·`초기화` 표를 보입니다(상단 칩은 현재 활성 계정). `order`가 없거나 비면 현재 계정 하나입니다.
  - 5시간·주간 창만 남은 양과 초기화까지 시간(`1h46m`)으로 보이고 다른 창(월간 등)은 뺍니다. 20% 미만은 경고, 5% 미만은 위험 색입니다. 한 소스·계정이 실패해도 나머지는 그려지고, 결과는 15분 캐시됩니다(현황판 서비스만 명령을 실행).
