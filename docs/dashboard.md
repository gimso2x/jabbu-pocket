# 현황판

[← 사용 설명서](guide.md)

`jabbu-pocket dashboard`는 데몬과 따로 도는 읽기 전용 서버입니다. 브라우저로 `/`를 열면 한 페이지짜리 현황 화면이, 그 밖의 클라이언트에는 JSON API가 나옵니다. 데몬이 죽어도 "데몬 꺼짐"과 DB에 남은 상태를 답합니다. 경로 지도는 [feature-map.md](feature-map.md)에 있습니다.

```sh
bun src/main.ts dashboard --port 7331          # http://127.0.0.1:7331/
bun src/main.ts dashboard                      # config "dashboard": {"port": 7331}를 씀
```

- **실행**: 포트는 `--port` > config `dashboard.port` 순이고 둘 다 없으면 usage와 종료 코드 2입니다. 주소는 `--bind` > `dashboard.bind` > `127.0.0.1` 순이며 `127.0.0.1`·`::1`만 받습니다([설정](install.md#5-설정-파일-jabbuconfigjson) `dashboard` 행).
  - 뜨면 `dashboard listening url=…` 한 줄을 내고 SIGTERM·SIGINT까지 돕니다. config.json은 읽지만 토큰 파일은 읽지 않습니다(채팅 API 호출 없음).
  - 응답 마스킹 색인은 데몬과 같은 비밀 이름 환경변수·`JABBU_SECRET_GUARD_FILES` 파일로만 채웁니다(토큰 값은 패턴 마스킹이 가림).
  - 스냅샷 한 번이 30초 안에 안 끝나면 그 요청은 500이고 다음 요청이 새로 만듭니다.
  - 서비스(`jabbu-dashboard.service`) 등록은 [7. 서비스 등록](install.md#7-서비스-등록)을 봅니다. 현황판은 시작할 때만 config.json을 읽으므로 `dashboard` 값을 바꾸면 `systemctl --user restart jabbu-dashboard`입니다(`jabbu-pocket reload`는 `restart_required=dashboard`로만 보고, [재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영)).
- **밖에서 쓰기**: 루프백에만 열고 자체 인증이 없습니다. 다른 컴퓨터에서는 `ssh -L 7331:127.0.0.1:7331 <서버>` 뒤 `http://127.0.0.1:7331/`가 가장 간단하고, 그 밖의 경로는 로그인을 앞에 둔 터널·리버스 프록시로만 엽니다(**보안**).
- **경로**(GET·HEAD만, 그 밖의 메서드 405, 모르는 경로 404, `Host`가 루프백·`allowedHosts`가 아니면 421):
  - `/`: `Accept`에 `text/html`이 있으면(브라우저) 현황 화면(`src/dashboard/page.html` 파일 하나, 빌드 없음)입니다. 위에서부터 개수 줄(진행·확인 필요·하루 새 끝난 일·다음 예약), 확인 필요(있을 때만), 고른 일의 흐름, 같이 도는 일 카드, 최근 끝난 일·다음 예약·비용과 서버(7일 비용·모델 남은 양·봇·서버는 접힌 줄)를 `api/snapshot?view=page`에서 15초마다 읽어 그립니다(화면 색은 항상 다크). 카드를 누르면 그 일의 흐름이 위에 펼쳐지고, 고른 일과 펼친 줄은 다시 그려도 유지되며 고른 일이 끝나면 처음 고르는 규칙(하위가 도는 레인 → 작업 중 레인 → 검사·반영 중 레인 → 대화)으로 돌아갑니다. 대화 제목은 디스코드 스레드(채널 본문 대화는 그 채널)로 연결됩니다. 색·글꼴·배치 규칙은 [dashboard-design.md](dashboard-design.md)에 있습니다. 그 밖의 요청에는 API 색인 JSON `{ "ok": true, "mode": "api", "endpoints": [...] }`. `endpoints`는 `healthz`, `api/snapshot`, `api/turn/:id/trace`, `api/job/trace`, `api/thread/conversation`, `api/thread/live`, `api/thread/live/events`, `api/monitor/detail`, `api/diff`입니다.
  - `/healthz`: 텍스트 `ok`.
  - `/api/snapshot`: 스냅샷 JSON. 숨은 탭 같은 저빈도 폴링은 `?hidden=1`을 붙이고, 사용 기록 분류용으로 `?view=<이름>`을 붙일 수 있습니다(응답 내용은 같음).
  - `/api/diff?lane=<레인 이름>`: 머지 전에 훑는 변경입니다. [작업 레인](delegation.md#작업-레인) `변경 칸`과 같은 범위(merge-base~클레임 커밋)이고 파일별 +/−와 헝크를 마스킹해 내며 전체 400 KB·파일당 60 KB를 넘으면 잘라 `truncated: true`입니다. 클레임 전 레인은 404 `no_claim`입니다.
  - `/api/turn/<입수 번호>/trace`: 턴 트레이스 JSON(대기 중이거나 없는 턴은 404 `{ ok: false, error }`). `/api/job/trace?name=<이름>`은 백그라운드 작업의 트레이스입니다.
  - `/api/thread/conversation?origin=<대화 키>[&before=<cursor>]`: 그 대화의 omp·agy acp 세션. 장부에 없으면 404 `{"error":"unknown_origin"}`, 세션 파일이 없으면 404 `{"error":"no_session"}`.
  - `/api/thread/live?origin=<대화 키>`·`/api/thread/live/events?origin=<대화 키>`: 진행 중 턴의 `생성 중` 블록 JSON·SSE.
  - `/api/monitor/detail?id=<모니터 id>`: 지시 원문·절차 파일 앞 2000자·최근 실행 10개. 빈 id는 400 `{"error":"invalid_id"}`, 없으면 404 `{"error":"unknown_monitor"}`. `ssh` 피어의 모니터·대화는 이 호스트의 파일을 읽지 않고 `unknown_monitor`·`unknown_origin`(라이브는 빈 응답)으로 답합니다.
  - 없는 경로: `/manifest.webmanifest`, `/icons/*`, `app-<해시>.js`·`app-<해시>.css`, `/favicon.ico`는 모두 404입니다(별도 정적 파일·PWA는 없음).
  - 접두사가 붙어도(`/<접두사>/api/snapshot`) API는 같은 응답이고, 색인 `/`는 `/`와 한 단계 접두 `/<접두사>/`에서만 200입니다(`/api/`·`/healthz/`·`/a/b/`는 404). 접두 없이 쓰는 것을 권장하고, 전용 호스트의 루트가 가장 단순합니다.
- **압축·캐시·사용 기록**: JSON은 `Accept-Encoding`이 gzip을 허용하면 gzip입니다(1KB 미만·SSE 제외). `/api/snapshot`은 ETag를 달고 같은 ETag로 다시 물으면 304입니다. 색인 응답은 `cache-control: no-store`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`를 답니다. SSE는 그대로 스트림입니다.
  - 상세 읽기는 `dashboard_request kind=<trace|conversation|monitor_detail|diff>`로 한 줄씩 남습니다(`kind=page`는 없어졌습니다). 몇 초마다 오는 `api/snapshot` 폴링(`?hidden=1`은 `snapshot_hidden`)은 1시간마다와 종료 때 `dashboard_request_summary window_s=<초> snapshot:<view>=<횟수> snapshot_hidden:<view>=<횟수>` 한 줄로 모입니다(`view`는 `?view=`를 준 경우만 붙고, kind와 view 이름만 남음). `/`·`/healthz`는 기록하지 않습니다.
- **읽기 전용**: 스냅샷은 10초 재사용합니다(그동안 데몬 소켓·ssh·git을 다시 안 부름). 가진 스냅샷을 바로 답하고 홈이 바뀌었거나 60초가 지났으면 뒤에서 한 번만 다시 만들며(`generatedAt`이 만든 시각), 새 계산을 기다리는 경우는 첫 요청과 홈이 바뀐 뒤 30초(안 바뀐 홈은 90초)가 넘은 스냅샷뿐입니다. 뒤 계산이 실패하면 `dashboard snapshot_failed`를 남기고 묵은 값을 답합니다.
  - DB는 매번 읽기 전용 핸들로만 엽니다. 섹션마다 `{ ok: true, … }` 또는 `{ ok: false, error }`라서 원격 호스트 하나가 꺼져 있어도 그 항목만 실패입니다. `gates`는 게이트별 `name`·`state`·`detail`(`collectGates`를 스냅샷당 한 번, 실패하면 `gates`만 `ok:false`), `backup`은 `local`·`offsite`의 시각과 나이(오프사이트 미설정은 `null`)입니다.
  - 제한시간: 데몬 소켓 10초.
- **스냅샷 자료**: 클라이언트가 그릴 재료는 모두 `/api/snapshot`에 있습니다.
  - **턴**: `turns.threads`는 대화(= 스레드 = omp 세션) 하나당 한 항목이고 최대 200개입니다. 열린 턴(`pending`·`sending`·`dispatched`·`uncertain`)이 있는 대화 전부, 마지막 활동(`COALESCE(last_event_at, dispatched_at, created_at)` 최신)이 24시간 안인 대화, 같은 `threadRef`의 `running`(`ok`·`stale`) 백그라운드 작업이 있는 대화가 들어갑니다. 열린 턴 행 그대로인 `turns.items`도 남습니다.
    - 분류는 처음 맞는 것: 확인 필요(열린 턴 중 `정체`가 있거나 열린 턴 없이 마지막 턴이 실패, `정체`는 `inbound_starved` 게이트와 같은 기준: [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)) → 진행 중(열린 턴 또는 `running` 작업) → 완료(`dead`·`failed` 작업은 분류를 안 바꿈). 제목은 대화 첫 턴의 요청 한 줄(마스킹, 80자 넘으면 79자+`…`)이고 요약에 대기 이유(`재시작 대기`·`동결 중`·`팔로업 대기`·`앞 턴 대기`·`전달 대기`)가 붙습니다.
    - 대화 내용은 `api/thread/conversation`이 그 대화의 omp·`agy acp` 세션(`sessions/<대화>/e<n>/` 최신 파일, `!resume`으로 고른 파일이 있으면 그 파일, agy는 `agy-conversation.json`이 가리키는 `transcript.jsonl`)을 마스킹해 줍니다. 도구 결과는 앞 4000자이고 최근 대화 턴 20개씩 `before` 커서로 이전 쪽을 읽습니다. 턴이 도는 동안 `생성 중` 블록이 `api/thread/live/events`로 흐릅니다.
    - **턴 트레이스**: 그 턴의 omp 세션 기록(`sessions/<대화>/e<n>/` 최신 파일, `!resume` 선택 파일 우선)에서 턴 시작 뒤 다음 턴 전까지의 모델 호출·도구 호출·하위 에이전트(`<세션 파일 이름>/<이름>.jsonl`, 2단계까지)를 시간·비용과 함께 냅니다. 한 기록당 최근 400개 호출까지만 담고, 세션 기록이 없는 모델 호출은 단계 기록이 없다고 표시합니다.
    - **모델**: 대화의 omp 세션 모델(공급자 뺀 이름)과 thinking을 `claude-opus-5-5 · high` 꼴로 냅니다. 세션 파일은 `origins.session_file`, 없으면 `session_dir` 바로 아래 가장 최근 `*.jsonl`이며 앞 64KB와 끝 256KB에서 읽고 이 대화에 정해 둔 모델·thinking 값이 있으면 그것을 씁니다. 마지막 `model_change`의 `resolvedModelIsFallback`이 참일 때만 폴백입니다.
  - **작업 흐름**: `flows.items`는 도는 일마다 단계·할 일·하위 작업·보통 걸리는 시간·마지막 중간 보고를 담고, 화면의 흐름과 카드가 이것으로 그려집니다(`flows.flowsTotal`은 자르기 전 개수이고, `flows.cut`은 12개 상한에 잘린 일의 `originKey`·`threadRef`라 화면이 같은 일을 다시 세지 않게 합니다).
    - 대상은 이 설치본의 레인(`closed`가 아니거나 반영이 안 끝난 것, `lanes.items`와 같은 조건)과 `dispatched` 열린 턴이 있는 대화입니다. 레인의 대화는 레인 하나로 합치고, 피어 봇의 일은 흐름 없이 제목과 시간만 보입니다. 순서는 열린 턴이 있는 레인 → 그 밖의 `working`·`not-done` → `done-claimed` → 반영 중 → `paused` → 대화(같은 순위는 최근 시작 먼저)이고 최대 12개입니다.
    - 단계(레인만)는 맡김 → 작업 → 검사 → 반영입니다. `working`은 작업, `not-done`은 작업(`고칠 것 있음`), `done-claimed`는 검사, `closed`의 `land.state`가 `pending`이면 반영(`머지 기다림`, `requestedBy`가 있으면 `반영 중`), `pr-open`이면 `PR 검사·머지 기다림`, `blocked`면 `머지 확인 필요`, `merged-not-pushed`면 `확인 필요`, `paused`는 `pausedFrom`의 단계(없으면 작업)에 `멈춰 둠`입니다. `landed`·`discarded`는 나오지 않습니다. 흐름에 남은 일(상한에 잘린 것 포함)은 `최근 끝난 일`과 `하루 새 끝난 일` 개수에서 빠지고, 반영이 끝나면 끝난 일로 옮겨 갑니다. 카드 한 줄은 검사 단계면 `검사 중`, 반영 단계와 `멈춰 둠`이면 위의 덧붙는 말, 그 밖에는 지금 하는 할 일입니다. 할 일의 `AC-1: ` 같은 앞머리는 겹친 것까지 모두 떼고 보입니다.
    - 할 일은 세션 파일 끝에서 마지막 `todo` 결과를 읽습니다(최대 4MB, 대화는 이번 턴 안에서만). 하위 작업은 `<세션 파일 이름>/<이름>.jsonl` 바로 아래만 보고(대화는 이번 턴에 메시지가 있는 것만) 최대 6개입니다. 마지막 assistant 메시지가 `stop`이면 끝남, `error`·`aborted`면 중단됨, 그 밖에는 열린 턴이 있으면 진행 중이며 `stop` 뒤 새 글을 받은 하위는 다시 진행 중입니다. 중간 보고는 레인 기록의 `progress`·`needs_owner` 중 나중 것입니다.
    - 보통 걸리는 시간(작업 단계)은 최근 30일에 닫힌 같은 위험 등급 레인의 생성부터 첫 완료 주장까지 p20~p80입니다(등급 없음은 `L3`, 폐기 제외, 10건 미만이면 없음). 끝나는 시각이나 남은 시간은 말하지 않습니다.
    - 읽기 상한은 본 세션 4MB, 하위 하나 1MB, 스냅샷 전체 32MB이며 넘으면 그 항목만 비웁니다. 안 바뀐 파일(경로·inode·크기·mtime)은 다시 읽지 않습니다. 세션 파일이 바뀌어도 스냅샷은 새로 만들지 않으므로 할 일·하위 상태는 최대 60초 늦을 수 있습니다. 세션 파일이 없거나 깨진 일(agy 등)은 단계와 시간만 나옵니다.
  - **백그라운드 작업**: 데몬·DB 밖에서 오래 도는 작업(예: `setsid nohup bun …`)은 `<jabbu 홈>/jobs/<이름>.json`에 진행 상태를 쓰면 스냅샷에 나옵니다. `<이름>`은 `^[a-z0-9][a-z0-9._-]{0,63}$`이고 `.json`만 읽습니다.
    - 필수 `state`(`running`|`done`|`stopped`|`failed`, `stopped`는 일부러 멈춤)·`updatedAt`(ISO 8601). 선택 `title`·`done`·`total`·`unit`·`startedAt`·`pid`·`thread`·`detail`·`log`·`progress`·`cwd`. `thread`는 작업을 띄운 대화 `<채널>:<ts>`(같은 `threadRef` 스레드가 있으면 `running`·`ok`/`stale` 작업이 그 스레드를 진행 중으로 올림), `log`는 경로만 내고 읽지 않으며, `progress`는 진행 파일 경로, `cwd`는 작업 디렉터리입니다.
    - `progress`·`cwd`는 `<jabbu 홈>`·`$HOME/work`·`$HOME/.jabbu-*` 아래이고 경로에 `secrets` 구성 요소가 없을 때만 엽니다(밖이거나 심볼릭 링크로 벗어나면 글자만 나감). `progress`는 `realpathSync`로 정규 파일을 확인한 뒤 끝 64KiB를 마스킹해 마지막 40줄을 내고, `cwd`는 omp 세션 폴더를 고르는 데만 씁니다.
    - 예: `{"title":"oh-my-pi 코드 지도","state":"running","done":290,"total":10254,"unit":"조각","updatedAt":"2026-11-04T22:48:44+09:00","pid":494313}`. 쓰는 쪽은 임시 파일(예: `<이름>.json.tmp`)에 쓴 뒤 `rename`합니다. `done`·`total`이 0 이상 정수이고 `done ≤ total`일 때만 진행 수치가 계산됩니다.
    - 판정: `state=failed`는 실패, `running`인데 `pid`가 있고 프로세스가 없으면 멈춤(프로세스 없음), `running`인데 `updatedAt`이 10분 넘게 지났으면 갱신 끊김, JSON이 깨졌거나 `state`·`updatedAt`이 없으면 파일 오류(제목은 파일 이름)입니다.
    - 완료·중단·멈춤(프로세스 없음)은 `updatedAt` 뒤 24시간까지, 실패(`failed`)는 7일까지 남고 전체는 최대 50개 최근순입니다. `title`·`detail`은 마스킹 뒤 120자·200자로 자릅니다. 다 끝난 파일은 쓰는 쪽이 지웁니다.
    - `api/job/trace?name=<이름>`은 `cwd`의 최신 omp 세션 트레이스를 줍니다.
    - 진행 파일이 없어도 `systemd-run --user --unit=jabbu-<이름> …`으로 띄운 작업은 도는 동안 진행 중 항목으로 나옵니다(`systemctl --user show 'jabbu-*.service'`의 `Transient=yes`·`ActiveState=active` 유닛, 제목은 `--description="<제목>"`). 같은 이름·pid의 진행 파일이 있으면 파일 항목만, `jabbu-job-*` 유닛은 안 나옵니다. 유닛은 끝나면 빠지므로 완료·실패를 남기려면 진행 파일을 씁니다. `systemctl`이 없는 호스트는 목록이 비고, 다른 이유로 실패하면 "systemd 유닛 목록" 파일 오류 항목 하나가 나옵니다.
  - **모니터**: 켜진 모니터는 다음 실행 순으로 일정·지시 첫 문장(마스킹 80자)·보내는 곳·최근 7회 결과를 냅니다. 실행 중·최근 실패(연속 실패 N회, 최근 7회 안)·열린 사건 수도 함께 나갑니다. 열린 대화 타이머(`followup arm --in`·`--at`·`--cron`, `peerHomes`의 로컬 설치본 것 포함)는 `monitors.timers`(없으면 키 없음)에 다음 시각 순으로 `#<id> <라벨>`·주기·깨울 글 첫 줄(마스킹 80자)·다음 시각·울린 횟수로 나옵니다.
  - **승인**: 대기 중인 [승인](usage.md#승인)마다 남은 시간·되돌릴 수 없음 여부가 나오고, 세부 항목·링크는 승인 장부의 `detail_json`·`card_url`·`origin_url`에서 옵니다(`detail_json`의 `kind`는 만료 처리용 카드 종류라 내지 않음; 칼럼이 생기기 전 행은 요약만). 최근 7일 승인·거절·답장·만료 횟수도 담깁니다. `dashboard.peerHomes`의 다른 봇은 승인 내용 없이 대기 수만 `peerHealth.items[].pendingApprovals`로 냅니다(기한이 지난 것은 세지 않고, 장부를 읽지 못하면 키가 없음). 1건 이상이면 화면의 확인 필요에 `<봇> 승인 N건` 한 줄이 나오고 그 봇의 점이 경고색이 됩니다.
  - **알림**: 아직 정리 안 된(`alerted`) 인시던트마다 하나이며 `gate:<이름>`이면 [게이트 이름표](monitors.md#건강-게이트와-자가-보고), `turns:<대화>`면 대화 턴 연속 실패, `dispatch:<대화>`면 턴 전달 실패입니다. 게이트 판정에 따라 지금 열림·지금은 닫힘(기록만 남음)·상태 모름이 붙습니다.
  - **시스템**: 데몬·Discord 게이트웨이·스윕/하트비트·전달 장부·백업·7일 비용·호스트 리소스·워커 풀·계정 한도·모니터·게이트가 각 섹션에 정상·주의·문제 판정과 함께 담깁니다. `sweep_stalled` 기준 초과, 전달 장부의 모호·만료, `backup_age` 기준(36시간) 초과([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고))가 주의이고 게이트는 `jabbu-pocket gates`와 같습니다. 데몬이 꺼져 있으면 데몬 섹션이 문제입니다.
- **보안**: 메시지 본문(입수 원문, 전달 본문, 모니터 답·payload·지시, 승인 답글)은 스냅샷에 넣지 않습니다. 예외: 턴 대화의 요청 한 줄과 모니터 지시 첫 문장(마스킹 뒤 80자, 모니터 턴은 제외), 예약 라벨과 깨울 글 첫 줄(마스킹, 80자), 막히거나 끝난 로컬 omp 패널의 `ask` 질문·선택지(각 400자)와 막힌 이유·마지막 답 첫 문장(120자), 작업 흐름의 할 일 내용(80자)·하위 작업 이름(파일 이름, 60자)·중간 보고(300자). 작업 흐름의 글은 비밀과 개인정보를 가린 뒤에 자르고, 하위 작업에 준 지시문은 읽지도 내보내지도 않습니다.
  - 요청할 때만 내보내는 것: 모니터 지시·절차 파일 전문(`api/monitor/detail`, 마스킹, 모니터 답·payload는 어디에도 없음), omp 세션 본문(`api/thread/conversation`, 모든 글 마스킹: 세션 내용이 보이므로 루프백 밖 노출은 아래 Cloudflare Access 뒤에서만).
  - 턴 트레이스(`api/turn/<입수 번호>/trace`)는 도구·모델 이름·시각·토큰·비용과 마스킹한 도구 의도 한 줄(60자)·실패한 도구 출력 첫 부분(160자)·실패한 모델 호출 오류(160자)만 내보냅니다. 제목·요약·요청 한 줄 같은 자유 문자열은 마스킹을 거칩니다.
  - 위 응답과 스냅샷의 사람·모델이 쓴 글(승인·자동 선택, 제목·요청 한 줄, 모니터·타이머, 게이트·동결 사유, 작업·알림·점검·오류 글, 라이브 블록)은 비밀뿐 아니라 이메일·전화번호·주민등록번호도 `[PII]`로 가립니다. ID·스레드 참조·경로·시각은 그대로이고, 채팅에 보내는 글은 바뀌지 않습니다.
  - 앱 자체 인증은 없습니다. 루프백 밖으로는 전용 호스트의 루트로 Cloudflare Access를 앞에 두고서만 엽니다. 예: Cloudflare Tunnel ingress에 `hostname: jabbu.example.com`, `service: http://127.0.0.1:<port>`를 catch-all보다 위에 넣고 같은 호스트에 Access 애플리케이션·정책을 걸어 로그인한 사용자만 통과시킵니다.
- **호스트 점검**: config에 `"dashboard": {"port": 7331, "opsStatus": {"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}}`를 넣으면 스냅샷에 호스트 점검 섹션이 생깁니다(형식은 [설정 표](install.md#5-설정-파일-jabbuconfigjson)). 명령은 5초 안에 다음 모양의 JSON을 stdout으로 내야 합니다(시각은 epoch 초).

  ```json
  {"generated": 1794559823.5, "hosts": [{"host": "oci", "label": "OCI", "ts": 1794559822.4, "online": true,
    "checks": [{"id": "dashboard-http", "label": "dashboard(:7331)", "ok": true, "detail": "HTTP 200",
                "severity": "alert", "state": "ok", "requires_host": null}]}]}
  ```

  `state`는 `ok`·`fail`·`stale`·`skipped`, `severity`는 `alert`·`notice`·`info`입니다.
  - 호스트마다 정상 수 n/m·보고 나이·건너뜀 수와 `fail`·`stale` 점검(라벨·detail)이 담기고 `skipped`는 수만 셉니다. `online:false` 호스트는 보고 끊김과 나이로 표시되고 그 호스트의 `stale` 점검은 판정 보류로 묶입니다.
  - 읽기 실패·alert `fail`은 문제, 오프라인 호스트와 그 밖의 `fail`·`stale`은 주의입니다(오래 꺼진 호스트 알림은 ops-check가 보냄). `data.repos`가 있는 점검은 `detail`·`data`를 버리고 안 올림·미커밋·stash 수만 남깁니다. `url`이 있으면 그 링크가 함께 담깁니다.
  - 같은 명령은 성공·실패 모두 60초에 한 번만 돕니다. 알림 개수·게이트에는 넣지 않습니다.
- **agy 계정·차단 표시**: 설치마다 `config.json`에 `agyAccounts`가 있으면 데몬이 쓰는 상태 파일을 읽어 지금 계정과 차단된 계정을 담습니다. `statePath`를 생략했으면 데몬의 기본값인 `<홈>/agy-quota-state.json`입니다.
- **모델 한도**: config에 `"dashboard": {"port": 7331, "usageLimits": {"omp": [["omp","usage","--json","-r","-p","anthropic"],["omp","usage","--json","-r","-p","zai"]], "agy": ["agy","-p","/usage","--print-timeout","25s"], "agyAccountsDir": "/home/me/.agy-accounts"}}`를 넣으면 스냅샷에 소스마다 한도 자료가 담깁니다. `omp`는 provider마다 명령 하나(Claude·GLM), `agy`는 Antigravity입니다.
  - agy 출력에는 계정 이름이 없으므로 첫 줄에 계정 이름을 찍는 명령을 `"agyAccount": ["cat","/home/me/.agy-accounts/current"]`처럼 줍니다(실패하면 `계정 확인 실패`). `agyAccountsDir`를 함께 주면 그 디렉터리의 `order` 파일에 적힌 계정(`<이름>.token` 존재분, 최대 32개)을 임시 `HOME`으로 한 번에 4개까지 병렬 조회해 계정별 `5시간`·`주간`·`초기화` 값을 냅니다(소스 대표값은 현재 활성 계정). `order`가 없거나 비면 현재 계정 하나입니다.
  - 5시간·주간 창만 남은 양과 초기화까지 시간(`1h46m`)으로 담고 다른 창(월간 등)은 뺍니다. 한 소스·계정이 실패해도 나머지는 담기고, 결과는 15분 캐시됩니다(현황판 서비스만 명령을 실행).
