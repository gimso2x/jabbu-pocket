# 운영 안내

[← 사용 설명서](guide.md)

## 운영

`jb`·`jabbu-pocket`은 같은 명령이고(`package.json` `bin`), 소스 체크아웃에서는 `bun src/main.ts`입니다. 아래 목록은 `bun src/main.ts` 형태로 적었습니다.

```sh
bun src/main.ts status [--json]   # 데몬이 꺼져 있으면 DB를 직접 읽습니다
bun src/main.ts doctor            # home·secrets·omp·bun·Discord·백업 번들·스윕 heartbeat(데몬 생존) 점검. dispatchHosts마다 ssh 도달과 `ssh-omp` 호스트의 런타임 점검(`ok`/`fail <사유>`, 호스트 줄은 실패해도 종료 코드 그대로)
bun src/main.ts gates [--json] [--strict] [--ko]   # 읽기 전용 건강 판정 — 게이트 하나라도 열리면 exit 1, --strict는 판정불가(unknown)도 exit 1, --ko는 마지막 줄을 한국어로
bun src/main.ts gc [--dry-run]    # `sessionRetentionDays`(기본 30일)가 지난 이전 대화 세션·오래 쉰 채널 스레드 세션·삭제된 모니터와 끝난 레인의 세션, 닫힌 레인 증거(`lanes/<레인>/artifacts`), 90일 지난 끝난 장부 행, 영수증(최근 30개만)·세션 복구 백업(대화마다 최근 5개만) 정리
bun src/main.ts backup [--keep N] [--max-bundle-bytes N]
bun src/main.ts drain [--wait [--timeout <분>]] # 재시작 전 대기(--wait 없으면 걸기만 하고 바로 끝남)
bun src/main.ts drain --cancel
bun src/main.ts apply [--detach] [--stamp <YYYYMMDD-HHMMSS>] [--timeout <분>] [--cut-after <분>] [--merged-at <ISO>] [--report-origin discord/ch/<ID>|discord/dm/<ID> --report-thread <메시지 ID> [--report-plain]] [--no-code-rollback] [--clear-rollback] [--allow-detached] [--json]
                                  # 머지한 변경을 데몬에 반영(사전 검증→백업→drain→재시작→준비 대기→영수증)
bun src/main.ts restore <백업 db 경로> [--yes]   # 데몬이 꺼진 상태에서 jabbu.db를 백업으로 교체(코드보다 새 스키마의 사본은 `newer_schema`로 거부)
bun src/main.ts check-backup-migrates <백업 db 경로> [--home <dir>]   # 이 체크아웃의 코드가 그 백업을 열 수 있는지(스키마 이행 포함) 사본으로 확인, 열리면 종료 코드 0. apply의 백업 단계가 같은 검사를 합니다
bun src/main.ts freeze [--reason <이유>]  # 킬스위치: ~/.jabbu/FROZEN 작성
bun src/main.ts unfreeze          # FROZEN 삭제, 해제 시각을 ~/.jabbu/unfrozen-at에 기록. 홈이 없으면 freeze처럼 1
bun src/main.ts reload            # 실행 중인 데몬이 config.json을 다시 읽음(SIGHUP과 같음)
bun src/main.ts quota status [--json]            # 프로바이더별 쿼터 보류·수동 해제 상태 조회(한도 정보가 60분 넘게 묵었으면 줄 끝에 stale_min=<분>)
bun src/main.ts quota lift [provider] [--minutes N] # 지정 프로바이더(생략 시 전체) 쿼터 보류 한시 해제(기본 60분, 최대 1440분). agy 봇이면 막힌 계정도 푼다(이름을 주면 그 계정만)
bun src/main.ts quota clear [provider]           # 수동 쿼터 해제 삭제
bun src/main.ts daemon            # 데몬 본체(systemd 서비스가 실행)
bun src/main.ts inject --origin discord/dm/<ID>|discord/ch/<ID> --as-owner --text "…" [--quoted "…"] [--thread <메시지 ID>] [--followup-id <id>]
                                  # 로컬 소켓으로 오너 메시지 주입(시험용·자동 후속, 답은 실제 Discord에 올라감). --thread: 그 스레드(루트 ts·Discord 스레드 ID, DM은 그 메시지)의 답글로.
                                  # 승인·질문 카드 스레드에는 못 넣음(inject_rejected, 표식만 남음). --followup-id: `followup arm`의 대기 행을 접수 시점에 닫음(그 턴 안에서 새로 건 arm은 안 닫음).
                                  # 그 id가 타이머이거나 다른 대화·스레드에서 건 대기 행이면 글을 올리지 않고 거절(종료 코드 1). 타이머는 `followup disarm`으로 닫음
bun src/main.ts notify --origin discord/dm/<ID>|discord/ch/<ID> --text "…" [--thread <메시지 ID>] [--stamp YYYYMMDD-HHMMSS]
                                  # 모델 턴 없이 한 줄을 올리고 opRef를 찍음(스레드 제목 불변). --stamp 없이는 부를 때마다 올라가고 같은 stamp 반복은 안 올림. 데몬이 없으면 2초 간격 최대 3분 재시도 뒤 종료 코드 1
bun src/main.ts followup arm --origin discord/ch/<ID> --thread <메시지 ID> --label "…" [--ttl-min N]
                                  # 백그라운드 작업이 끝날 `inject --followup-id`를 기다리는 대기 행을 만들고 id를 찍음(기본 360분). DM·스레드 없는 top-level은 거절(종료 코드 1)
bun src/main.ts followup disarm <id>   # 그 대기 행을 손으로 닫음(백그라운드 기동 실패·취소)
bun src/main.ts followup arm --origin discord/ch/<ID> --thread <메시지 ID> --label "…" (--in 30m | --at <ISO> | --cron '<5필드>' [--zone <IANA>]) --text "…" [--close-on-peer-reply]
                                  # 타이머: 그 시각에 `[자동 후속] 타이머 <라벨> #<n>: <text>`를 그 스레드에 오너 메시지로 올려 세션을 깨우고 id를 찍음(다음 발사 시각은 stderr `next:`)
                                  # --in/--at은 1분~7일 뒤, 셋 중 하나만. 메모 800자·라벨 80자(스레드 안 중복 불가)·대화당 열린 타이머 16개. cron이 걸린 스레드는 disarm까지 ⏳
                                  # 회차마다 한 번만 올림. 60초 넘게 늦으면 `— N 늦음`. 예정보다 24시간 넘게 늦으면 발사 없이 경고 한 줄(일회성은 닫고 cron은 그 회차만 건너뜀). 드레인 중에는 발사를 미루고, 올리다 끊긴 회차는 다음 점검에서 경고 한 줄로 닫음(cron 유지, 일회성 닫음)
                                  # --close-on-peer-reply: 피어 봇이 그 스레드에 답하면 이 타이머를 닫음
bun src/main.ts followup list [--origin discord/ch/<ID>]   # 열린 타이머: id·라벨·다음 시각·cron/once·발사 횟수·메모 앞부분(없으면 `타이머 없음`). 타이머 열은 DB 스키마 18이라 0.2.2(스키마 17)로 되돌리려면 이 버전의 백업으로 `jabbu-pocket restore`
bun src/main.ts deliveries list    # 붙잡아 둔(failed_ambiguous) 전달: id·스레드·시각·60자 미리보기
bun src/main.ts deliveries ack <id>     # 도착했으면: confirmed로 닫음(되돌릴 수 없음)
bun src/main.ts deliveries resend <id>  # 안 왔으면: 지금 다시 큐에 넣음(이미 올라간 파트는 다시 안 올림, 이번에 올리는 첫 파트에 중복 가능 머리말; 24시간 지난 행은 거절)
bun src/main.ts lanes watch|attach|agents …   # 작업 레인 세션 지켜보기·넘겨받기·하위 에이전트 보기
bun src/main.ts monitors …        # 모니터
bun src/main.ts omp trial|status|sync  # 봇 전용 omp 시험·상태·프로필 동기화
bun src/main.ts onboarding [--reset]   # 첫 실행 온보딩 상태 조회·초기화
bun src/main.ts dashboard [--port N] [--bind 127.0.0.1|::1]   # 읽기 전용 현황판(루프백 HTTP)
journalctl --user -u jabbu -f
```

**DB 스키마 버전**: `jabbu.db`는 `PRAGMA user_version`에 스키마 세대를 기록합니다(코드의 `SCHEMA_VERSION`, 지금은 26). 데몬이 열 때 이행이 끝나면 옛 DB(0)가 현재 버전으로 올라갑니다.

- 표를 지운 버전 7(Teams 표 두 개)·13(옛 표 다섯 개)·15(`conversation_purposes`)·21(`web_messages`) 이전 코드로 되돌릴 때는 그 전 백업 복원이 필요합니다.
- 코드보다 새 버전의 DB는 쓰기 열기(데몬·`gc`·CLI 쓰기)가 `newer_schema`로 거부하고 파일을 건드리지 않습니다. 읽기 전용 열기(`status`·대시보드 등)는 됩니다.
- `apply`의 코드 롤백은 DB가 되돌릴 코드의 `SCHEMA_VERSION`보다 새로우면 재시작 전에 데몬을 멈추고 영수증의 백업 스냅샷으로 `jabbu.db`를 복원합니다(`code_rollback` 단계 detail `ledger schema vN > rolled-back code vM: db restore first`). 백업이 영수증에 없거나 멈춤·복원이 실패하면 detail에 손으로 할 `jabbu-pocket restore <백업>` 명령이 남습니다.
- 손으로 코드를 되돌렸거나(`git checkout`·`apply --allow-detached`) 위 복원이 안 돼 데몬이 안 뜨면:
  1. `journalctl --user -u jabbu -n 50`에서 `daemon_fatal`의 `newer_schema`(DB 버전·코드 버전)를 확인합니다.
  2. 데몬이 꺼진 상태에서 그 코드가 만든 백업으로 `bun src/main.ts restore <백업 db 경로> --yes`를 실행합니다.

- **CLI 입력 오류**: 모르는 옵션·값 없는 옵션·`--days -1`처럼 `-`로 시작하는 값은 `<명령>: <사유> (jabbu-pocket --help)` 한 줄과 종료 코드 2로 거부됩니다(음수는 `--days=-1`).
  - `<명령> --help`(다른 인자 없이)는 usage를 stdout에 내고 0, `quota lift --help`처럼 하위 명령 뒤의 `--help`는 2입니다.
  - `reload`는 데몬이 없으면 `reload: daemon not reachable (…)`와 1, `inject --text`가 비었거나 공백뿐이면 2입니다. `drain --timeout`은 숫자여야 합니다(빈 값 거부).
- **데몬 없을 때 `status`**: 토큰 파일을 읽지 않고 DB로 답하며, config.json이 없는 홈에서는 omp 버전이 `unknown`입니다. `jabbu.db`가 0바이트·손상·테이블 누락이면 `ledger_unreadable` 보고를 냅니다(`--json`도 같음, [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
- **붙잡아 둔 전달(`failed_ambiguous`)**: 보냈는지 알 수 없는 Discord 답은 붙잡기 전에 채널 이력에서 시도 시각 뒤에 올라온 이 봇의 같은 본문·embed·답글 대상 메시지를 찾습니다. 정확히 하나면 확정하고, 0건이고 범위를 끝까지 읽었으면 원장에 표지를 먼저 쓴 뒤 한 번만 다시 보냅니다. 중복·같은 본문의 앞 파트·읽기 실패·빈 페이지·범위 부족·순서 이상·봇 계정 불일치처럼 확정할 수 없는 답과 다른 플랫폼의 불확실한 답은 자동 재전송하지 않고 붙잡습니다. 오너가 `deliveries list`로 보고 `ack`(도착함)·`resend`(안 옴)로 한 건씩 정리합니다. 스레드 안내·24시간 뒤 `deliveries_ambiguous_stuck` 게이트·재시작 때 큐 제외는 [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)를 봅니다.
  - `jabbu.db`가 없거나 전달 표가 아직 없는 홈에서는 세 명령이 `no ledger at …`·`… has no deliveries table yet (run the daemon once)`(원시 `no such table` 아님)와 종료 코드 1로 답합니다. 데몬의 첫 열기가 표를 만듭니다.
- **로그**: `~/.jabbu/logs/jabbu.log`(키=값 형식, 10MB씩 최대 5개 파일로 회전: `LOG_MAX_BYTES`·`LOG_FILES`, `src/ops/logfile.ts`). 비밀 마스킹은 [보안 메모](#보안-메모)를 봅니다.
  - 로그 디렉터리에 쓸 수 없으면 데몬이 시작하지 않습니다(`log_dir_unwritable`). `jabbu.log`를 밖에서 지워도 다음 줄부터 새 파일에 이어 쓰고 보관 파일(`.1`~`.4`)은 둡니다.
  - **로그 위생**: 반복되는 무의미한 `info` 줄은 세었다가 1시간마다와 종료 때 `log_summary window_s=… total=… <이벤트>=<개수> …` 한 줄로 냅니다(채널·메시지 id는 남지 않음). 대상은 `inbound_dropped`의 `reason=bot_message`·`not_addressed`·`not_owner`·`peer_not_mentioned`·`edit_partial`·`subtype`(키 `inbound_dropped_<reason>`)과, 기동 뒤 첫 스윕에서 이미 닫혀 있던 게이트의 `gate_incident_resolved reason=closed_at_boot`(키
    `gate_incident_resolved_closed_at_boot`)입니다. `warn`·`error`와 다른 이유의 drop은 한 줄씩 남습니다.
  - 1시간마다 `service_alive uptime_s=… origins=… busy=… pending=… dispatched=…`도 남깁니다. 한 시간 넘게 없으면 데몬이 죽었거나 막힌 것입니다(`grep service_alive ~/.jabbu/logs/jabbu.log`).
- **상태 저장**: `~/.jabbu/jabbu.db`(SQLite WAL), 대화별 omp 세션은 `~/.jabbu/sessions/`. 데몬은 단일 인스턴스 잠금(`jabbu.lock`)과 0600 유닉스 소켓(`jabbu.sock`)을 씁니다.
- **봇 전용 omp**: [봇 전용 omp](#봇-전용-omp-프로필과-업데이트-시험) 참고. 시작 때 omp 버전이 바뀌면 `omp_version_changed`를 남깁니다.
- **omp 업그레이드**: `ompExecutable`이 디렉터리·읽을 수 없는 파일이거나 `--version`에 `omp/<버전>`을 내지 않으면 omp를 띄울 때마다 `omp_executable_missing`으로 실패하고 `doctor`·`gates`의 `omp_runtime`에도 같은 이름으로 나옵니다(업데이트 직후 5분 안 자가진단 DM은 [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
  - jabbu-pocket는 omp 내부 파일을 불러오지 않고 공개 stdio RPC 규약(`negotiate_protocol` v2)으로만 말하므로 `dist/cli.js`든 omp 자체 업데이트로 받은 단독 실행 파일이든 띄웁니다. v2를 내지 않는 omp는 `omp_rpc_unsupported`로 거부합니다.
  - 업그레이드 뒤 `bun run smoke-omp`로 호환성을 확인합니다(모델 비용 발생). 임시 세션 디렉터리에서 실제 omp로 RPC 계약과 채팅 명령(모델·thinking·compact·followup·queue·idle 해제·resume)을 돌립니다. 다른 omp는 `JABBU_OMP_EXECUTABLE=/경로/omp`, 모델은 `JABBU_E2E_OMP_PROVIDER`·`JABBU_E2E_OMP_MODEL`로 고릅니다.
- ops-check 점검 항목 예시(`svc-jabbu.service`, `jabbu-status`, `jabbu-backup-age`, `jabbu-gates`)는 [`examples/ops-check-jabbu.json`](../examples/ops-check-jabbu.json)에 있습니다. `@BUN@`·`@REPO_DIR@`·`@HOME@`·`@HOST@`를 바꿔 ops-check 설정의 `checks`에 합칩니다.

### 환경변수

운영자가 설정하는 `JABBU_*`는 아래 네 개뿐이며 앞의 셋은 시작 때 읽으므로 바꾸면 데몬을 다시 띄웁니다. 값은 `config.json`이 아니라 서비스 유닛의 `Environment=`나 명령 앞에 붙입니다.

| 이름 | 뜻 | 기본값 | 읽는 곳 |
| --- | --- | --- | --- |
| `JABBU_HOME` | 봇 홈 디렉터리. 절대경로이거나 `~`·`~/…`여야 하고 상대경로는 `home_relative`로 거부 | `~/.jabbu` | `config.ts`의 `defaultHomeDir` |
| `JABBU_LOG_LEVEL` | 로그 최소 수준 `debug`·`info`·`warn`·`error`. 다른 값은 무시 | `info` | `daemon/run.ts`, `log.ts` |
| `JABBU_SECRET_GUARD_FILES` | 비밀 색인에 더할 파일 목록(콜론 구분). 그 값도 마스킹([보안 메모](#보안-메모)) | 없음 | `safety/secret-index.ts` |
| `JABBU_GITLEAKS` | 공개 변경 누출 검사가 쓸 gitleaks 실행 파일 경로 | PATH의 `gitleaks`, 없으면 `~/.local/bin/gitleaks` | `release/leak-check.ts` |

`JABBU_MONITOR_ID`는 설정값이 아니라 script 모니터 실행 때 코어가 넘기는 모니터 id입니다(`refreshButton`으로 발사한 실행에는 `JABBU_MONITOR_REFRESH=1`도 더해집니다). 시험·개발용(`JABBU_OMP_EXECUTABLE`·`JABBU_E2E_OMP` 등)은 [CONTRIBUTING.md](../CONTRIBUTING.md)를 봅니다.

### 봇 전용 omp: 프로필과 업데이트 시험

봇은 전역 omp(`ompExecutable`)를 씁니다. 데몬은 대화마다 omp 자식을 띄우고 유휴 시간이 지나면 내리므로 전역 omp를 업데이트하면 다음에 뜨는 자식부터 새 버전이며 데몬 재시작은 필요 없습니다. 기본으로는 사람의 에이전트 폴더(`~/.omp/agent`)도 함께 써서 사람·QA 세션과 봇이 같은 기억(mnemopi)·규칙을 씁니다. 아래 명령으로 시험하고, 필요하면 봇 프로필(`ompProfile`, [설정 파일](install.md#5-설정-파일-jabbuconfigjson))로 떼어 냅니다.

- `jabbu-pocket omp trial [--executable <절대경로>]`: `--executable`(없으면 `ompExecutable`)의 omp를 봇과 같은 env(`ompProfile`, `model`)로 시험합니다. 아무것도 바꾸거나 재시작하지 않고 세 단계를 돌립니다.
  - ① 런타임 점검(`--version`이 `omp/<버전>`).
  - ② 대화 턴과 같은 RPC 드라이버로 "정확히 OK 라고만 답해(다른 글자 없이)" 한 턴(120초): 완료되고 답에 `OK`(또는 `네`)가 있어야 합니다.
  - ③ `omp -p --no-title`로 같은 질문(120초): 종료 코드 0에 답에 `OK`(또는 `네`).
  - 셋 다 통과하면 0, 하나라도 실패하면 실패한 단계와 출력 끝 20줄을 보이며 1입니다. ②·③은 omp가 공유 로그인(`agent.db`)을 읽는지도 확인합니다.
- `jabbu-pocket omp sync [--init]`: 사람 omp의 에이전트 폴더(`PI_CODING_AGENT_DIR`, 없으면 `~/.omp/agent`)를 봇 프로필 `~/.omp/profiles/<ompProfile>/agent`(0700)로 맞춥니다.
  - `RULES.md`·`extensions/`·`skills/`·`models.yml`·`mcp.json`은 미러입니다(원본에 없으면 지움, `*.bak*` 제외, symlink는 원본 기준 실제 경로의 절대경로 링크, 깨진 링크는 `warn` 뒤 건너뜀). `config.yml`은 `~/.omp/agent`·`<HOME>/.omp/agent` 경로를 프로필 폴더로 바꿔 씁니다. 로그인 `agent.db`(`-shm`·`-wal`)는 복사하지 않고 원본을 가리키는 symlink입니다(OAuth 갱신 토큰을 두 사본이 따로 갱신하지 않게).
  - `managed-skills/`는 원본에만 있는 스킬을 더하고, 원본 `SKILL.md`가 다르고 더 새것이면 프로필 쪽을 그 스킬의 `revisions/`에 보존한 뒤 덮고, 더 오래됐으면 덮지 않고 경고합니다(봇이 만든 스킬은 안 지움). `--init`이면 원본에 있는 스킬은 원본이 더 오래됐어도 맞추고(덮기 전 `revisions/`에 보존), 원본에서 지운 `SKILL.md`(스킬 폴더 바로 아래 하나)도 `revisions/`에 남긴 뒤 프로필에서 지웁니다(남기지 못하면 지우지 않고 경고). 봇만 가진 스킬은 남고, `SKILL.md`를 덮거나 지운 스킬에서는 봇이 더한 파일도 남습니다(`SKILL.md`가 같은 스킬의 원본에 없는 파일은 `revisions/deleted-*`로 옮깁니다). `--init`은 또 프로필에 기억이 없을 때 한 번만 `memories/mnemopi`(본 DB와 `banks/`)를 `VACUUM INTO`로 복사합니다(세션·캐시·`history.db`·`models.db`·백업은 안 옮김).
  - 바뀐 항목마다 한 줄, 마지막 줄은 `omp_profile_sync changed=<n>`이며 시각은 `<홈>/omp/last-sync`에 남습니다.
- `jabbu-pocket omp embedding setup|status|backfill`: 봇 omp 기억(mnemopi)의 선택형 임베딩을 켜고(로컬 docker 서버 또는 이미 있는 주소), 상태를 보고, 벡터가 없는 기억을 다시 임베딩합니다. 봇과 같은 env의 omp 설정에 `omp config set`으로 씁니다([메모리 임베딩(선택)](install.md#8-메모리-임베딩선택)). `ompProfile`을 쓰면 `omp sync`(와 sync를 돌리는 `apply`)가 프로필 `config.yml`을 사람 쪽 원본으로 다시 쓰므로, 임베딩 설정이 사라지지 않게 사람 쪽 `~/.omp/agent`에도 같은 `mnemopi.*` 값을 두거나 sync 뒤에 `setup --url … --no-backfill`을 다시 돌립니다.
- `jabbu-pocket apply`는 `ompProfile`이 있으면 drain 전에 sync를 돌려 영수증 `omp_sync` 단계에 `changed=<n>`을 남깁니다. sync가 실패하면 drain·재시작 없이 멈춥니다(돌고 있는 봇은 그대로).
- 데몬은 기동마다 `ompExecutable --version` 출력을 `<홈>/omp-version`(0600)에 기록하고, 이전 값과 다르면 `omp_version_changed`(from·to) 경고를 한 번 남깁니다. 전역 omp 업데이트가 다음 기동에 닿았다는 신호입니다.
- 그렇게 값이 달라진 기동(이전 기록이 없거나 비었으면 제외, 앞뒤 값 중 하나가 `omp/x.y.z` 꼴이 아니면(버전을 읽지 못한 `unknown` 등) 제외, `agent: "agy"`는 제외)에서는 봇이 뜬 뒤 백그라운드에서 연결을 한 번 확인합니다. 대화와 같은 실행 파일·`ompProfile`·모델·설정 덮어쓰기로 omp를 띄워 RPC 연결까지만 하고 끕니다(모델 호출 없음, 작업 폴더와 세션 폴더만 임시 폴더). 확장·규칙·MCP 설정은 실제 것을 읽습니다. 결과는 오너 알림 자리([`alertChannelId`](discord.md), 없으면 오너 대화)에 한 번 옵니다. 60초 안에 연결되지 않거나 omp가 죽으면 실패 알림이며 데몬은 그대로 돕니다. 한 턴이 도는지까지는 보지 않으니 필요하면 `jabbu-pocket omp trial`을 돌립니다.
- omp 확장이 오류를 내면(`extension_error`) 대화 자식·미리 띄운 자식·위 확인 자식 모두(`agent: "agy"`의 omp 폴백 자식은 제외) `omp_extension_error` 경고(extension·event·error, 마스킹)를 남깁니다. 같은 확장 파일 이름·이벤트의 오류는 데몬이 도는 동안 한 번만 오너에게 알립니다(게시에 실패하면 다음 같은 오류에서 다시, 종류는 100개까지 기억하고 넘으면 로그만). 턴은 실패로 만들지 않습니다.

처음 프로필을 쓰는 절차:

```sh
# config.json에 "ompProfile": "jabbu" 추가(재시작 전까지 돌고 있는 봇에는 반영되지 않음)
jabbu-pocket omp sync --init                # 프로필 폴더 채우기(기억은 이때 한 번만 복사)
jabbu-pocket omp trial                      # 시험 실행 세 단계
jabbu-pocket apply                          # sync → drain → 재시작
```

새 전역 omp가 시험을 통과하지 못하면 직접 되돌립니다(`~/.bun/bin/omp`를 미리 백업: 심링크면 링크, 단독 실행 파일이면 파일 사본). 1·2는 설치 형태에 맞는 하나만, 3은 공통입니다.

1. 단독 실행 파일이었다면 백업 파일을 복원합니다.
2. 링크 설치였다면 `bun install -g --no-cache --minimum-release-age=0 @oh-my-pi/pi-coding-agent@<v> @oh-my-pi/pi-natives@<n> @oh-my-pi/pi-natives-linux-arm64@<n>`(전역 `package.json`의 이전 버전)을 실행합니다.
3. `jabbu-pocket omp trial`로 확인합니다.

agy 드라이버는 이 설정을 쓰지 않습니다.

## 외부 대화형 omp 공존과 세션 handoff

외부에서 띄운 대화형 `omp`가 같은 세션 파일을 잡고 있을 때 잡부가 그 파일을 덮어쓰지 않도록 세션 소유권을 먼저 확인합니다.

- **세션 소유권(lease)**: `omp session lease --json`으로 세션 파일의 소유를 읽기 전용으로 확인합니다(`src/omp/session-lease.ts`). 외부 대화형 `omp`와 잡부 `omp --mode rpc-ui` 자식 모두 `held`로 감지하며, 확신할 수 없으면(`unknown`·`timed_out`·조회 실패) fail-closed로 멈춥니다. omp의 데몬이 새로 뜨면 살아 있는 세션도 `free`로 답하므로, `free`일 때는 `/proc`에서 그 파일을 쓰기로 연 프로세스를 찾아 있으면 `held`(`open_for_write_by_pid_<pid>`)로 봅니다(Linux만). `src/core/mailbox-session-guard.ts`·`src/core/mailbox-boot-proof.ts`·`src/daemon/recovery.ts`가 이 판정으로 세션을 재개하지 않거나 턴을 보류합니다.
- **attach 중 모델 heal 차단**: 세션에서 사라진 모델을 대체 모델로 고치는 `healSessionFileFor`는 `.jsonl` 파일을 쓰기 전에 같은 lease를 확인합니다. `status`가 `free`가 아니거나 확인이 예외를 내면 세션 파일과 백업을 건드리지 않고 `model_file_heal_skipped_lease`(`status`·`detail`) 경고를 남긴 뒤 건너뜁니다. `session lease`를 모르는 구버전 `omp`는 파일을 쓰기로 연 프로세스가 없으면 `unsupported_subcommand`로 `free`를 내므로 기존처럼 heal합니다. 모델 기록(`model_change`)이 하나도 없는 세션은 기존 줄을 그대로 두고 끝에 대체 모델 기록 하나를 덧붙입니다.
- **handoff**: `jabbu-pocket lanes attach <레인 ID>`는 데몬이 그 레인의 턴과 omp 자식을 멈춘 뒤 터미널의 `omp --resume`에 세션 파일을 넘깁니다. 터미널 omp를 끝내면 레인이 돌아와 이어 갑니다(`--keep-paused`면 멈춘 채). 넘겨준 동안 잡부는 그 세션의 lease가 잡혀 있어 재개·heal을 하지 않습니다.
- **호스트 세션 상한(`hostSessionCeiling`)**: `/proc` argv를 1차로 `omp`와 `--mode`가 들어 있는지 거른 뒤(`realProcCmdlines`), 2차로 인자 하나의 basename이 `omp`이면서 공백으로 분리된 인자 쌍 `--mode rpc`·`--mode rpc-ui`인지 확인합니다(`isOmpRpcArgv`). 대화형 `omp --resume`은 집계하지 않고, 실제 호스트 자원을 쓰는 다른 도구의 rpc 자식(`--mode rpc --no-session`·`--mode rpc --no-tools` 등)은 상한에 포함합니다. 새 대화용으로 미리 띄운 omp(`standbyOmp`)도 셉니다. `0`이면 이 검사를 끕니다.

## 동결(킬스위치)

`jabbu-pocket freeze --reason "…"`는 `~/.jabbu/FROZEN`(JSON: `since`, `reason`, `by`, 0600)을 씁니다. 데몬이 2초 안에 다시 읽어 재시작이 필요 없습니다. 동결 중:

- `jabbu_dispatch`는 모든 모드(원격 포함)에서 "동결 중" 오류를 내고 아무것도 실행하지 않습니다.
- 모니터가 발사되지 않습니다. 시각이 된 발사는 `skipped`(사유 `frozen`)로만 남고 커서가 앞으로 가 해제해도 몰아서 쏘지 않으며, 큐에 있던 이벤트도 `skipped`(`error=frozen`)가 되고 script 점검은 안 돕니다. 한 번짜리 `at` 모니터는 기다렸다가(`monitor_at_held_frozen`) 해제 뒤 한 번 발사됩니다(동결 중 재시작으로 보류 기록이 사라진 채 24시간이 지났을 때만 `catchup_age`로 꺼짐). `monitors test`는 출력에 `"frozen":true`가 붙고 데몬이 `skipped`로 처리합니다.
- 약속 감시는 깨우거나 닫지 않고 해제 뒤 첫 스윕이 밀린 약속을 한 번씩 처리합니다. 스킬맵도 다시 쓰지 않습니다.
- 새 작업 레인 시작은 거부(`lane_refused_frozen`), 실행 중 레인에는 not-done 뒤 자동 재프롬프트를 안 보냅니다(`lane_send_held_frozen`). 재판정 도중 동결되면 not-done을 확정하지 않고(`lane_verdict_held_frozen`) 해제 뒤 첫 점검에서 다시 판정합니다. 오너가 시킨 머지가 기준 브랜치 앞섬이나 PR의 CI 빨강으로 레인을 되돌려야 하면 닫힌 채 두고 스레드에 한 번 알린 뒤(`lane_land_rework_held_frozen`) 해제 뒤 첫 점검에서 한 번만 되돌려 지시합니다. 레인 점검의 자율 부수효과(예약 시작 카드·만료 알림, PR 추적, 머지된 레인 정리, 죽은 `lanes attach` 회수)도 멈추고 해제 뒤 첫 점검이 처리합니다.
- 이미 `pending`인 자율 행(피어 봇 멘션, `monitor/` 오리진 행, 레인 자동 지시, `inject`로 넣은 `[자동 후속]` 글)은 턴을 안 돌고 해제 뒤 첫 스윕이 순서대로 처리합니다. 오너 메시지는 바로 돕니다(피어 멘션은 기록만 되어 ⏳ 글이 안 올라가고 오너의 `!stop`도 이 행을 취소하지 않음). 백그라운드 일이 끝나 끼워 넣은 `[자동 후속]` 글은 턴이 돌고 있어도 합류하지 않고 해제까지 기다립니다(`🧪 inject` 표시 글·접두 없이 손으로 넣은 글·오너 글은 계속 돎).
- 오너 메시지에 답하는 대화 턴은 계속 동작해 오너가 원인을 묻고 풀 수 있습니다. 해제는 `jabbu-pocket unfreeze`뿐이고 채팅 명령은 없습니다.
- `frozen` 게이트가 열려 있어(`gates` exit 1, 5분 안에 `🚨 [자가진단]` DM) 잊지 않습니다. `status`/`!status`에는 `FROZEN · <since> · <by> · <reason>` 줄이 나옵니다([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
- `FROZEN`이 디렉터리면 `freeze`는 `FROZEN is not a regular file; run jabbu-pocket unfreeze first`로 실패하고(동결 유지) `unfreeze`는 디렉터리째 지웁니다. 해제가 실패하면 `unfrozen-at`은 이전 값으로 돌아갑니다.
- **백그라운드 대기 표시**: 긴 일을 분리 실행하고 턴을 끝낸 일반 대화 스레드는 `followup arm`으로 대기 행(`jabbu.db`의 `followups`)을 둡니다. 열린 행이 있으면 턴이 끝나도 `✅` 대신 `⏳`이고 0개가 될 때만 `✅`입니다.
  - 행은 `inject --followup-id <id>` 접수, `followup disarm <id>`, 그 스레드의 `/new`·`!stop`, TTL 만료 중 하나로 닫힙니다. 만료하면 `⚠️ <label> 자동 후속이 <N>분 안에 안 왔습니다`가 한 번만(재스윕·재시작에도) 올라갑니다.
  - `⏳` 중 오너 글은 `🔄`를 거쳐 턴 끝에 다시 `⏳`입니다. 레인이 가진 스레드는 레인 표시가 우선입니다. 작업 스크립트는 단계마다 `notify`로 진행 줄을 올릴 수 있습니다(모델 호출 없음).

## 재시작과 drain

코드·설정 변경은 `jabbu-pocket apply` 한 줄로 반영합니다. drain으로 진행 중인 턴을 기다려 재시작하고 단계마다 영수증을 남깁니다.

```sh
cd ~/opt/jabbu && bun src/main.ts apply --merged-at <머지 시각 ISO> [--timeout 60]
# 봇과 대화하는 세션(턴 안)에서는 턴이 끝나야 drain이 끝나므로 분리 실행합니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/ch/<채널ID> --report-thread <요청 메시지 ID>
# Discord에서 받은 요청이면 Discord origin과 메시지 ID(snowflake)를 줍니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/dm/<DM ID> --report-thread <메시지 ID>
```

1. **사전 검증** — 현재 브랜치가 `main`이고 `HEAD == main`, `git status --porcelain -- src package.json bun.lock`이 비어 있음(`src/`·`package.json`·`bun.lock`에 미커밋 변경 없음), `systemctl --user is-active <유닛>`(4단계)이 0(user bus가 없어도 어긋남), `bun`이 PATH(앞에 `~/.local/bin`, `~/.bun/bin`)에 있음. 하나라도 어긋나면 변경 없이 SKIP(종료 코드 3)입니다. `--merged-at`을 주면 데몬 `ActiveEnterTimestamp`가 그보다 뒤일 때 이미 반영으로 보고 성공(0)입니다.
2. **백업** — `jabbu-pocket backup`과 같은 스냅샷에 더해 `config.json`을 `config.json.bak-<stamp>-apply`(0600)로 복사합니다(롤백 대상 아님).
   - DB 스냅샷 사본을 임시 디렉터리에서 이 코드로 열어 봅니다(스키마 이행 포함). 못 열면 `this code cannot open the ledger snapshot: …`으로 실패(1)하고 drain·재시작 없이 옛 데몬이 그대로 돕니다.
   - config가 가장 최근 `*-apply` 사본과 같으면 새로 만들지 않고 그 경로를 영수증 `configBackup`에 적고, 새로 만들면 `*-apply` 사본을 최신 10개만 남깁니다. 손으로 만든 `config.json.bak-<라벨>`은 보존 규칙이 없어 쌓이니 `archive/<날짜>-hygiene/` 같은 곳에 MANIFEST(라벨·날짜·이유)와 옮깁니다.
3. **drain** — `drain --wait`와 같은 경로(`--timeout` 분, 기본 60)입니다. `--cut-after <분>`(기본 15)까지 턴이 남으면 끊고 재시작하며 끊긴 턴은 `<홈>/restart-cut.json`에 남겨 새 프로세스가 한 번씩 잇습니다. 다만 끊긴 턴 뒤에 온 `!stop`·`!new`가 같은 스레드에서 기다리고 있으면 잇지 않고 원래 메시지를 취소로 닫습니다(`recovery_cancelled`, "이어서 진행합니다" 안내 없음. 세션을 읽지 못한 턴도 같고, 다른 스레드의 명령은 세지 않음). `--cut-after 0`이면 끊지 않아 시간 초과·소켓 불통은 재시작 없이 실패(1)이고 시간 초과는 drain을 풉니다.
   - **3b. 의존성** — `package.json`·`bun.lock`의 sha256이 설치 마커 `node_modules/.jabbu-deps`와 다르거나 마커가 없으면 마커를 지우고 `bun install --frozen-lockfile`(5분 상한)을 돌려 성공했을 때만 마커를 새로 씁니다. 같은 체크아웃의 설치본은 `<git dir>/jabbu-install.lock`으로 한 번에 하나만 설치하고 먼저 끝난 설치본이 설치했으면 건너뜁니다. 영수증 `deps` 단계는 설치했거나 실패했을 때만 남고, 실패하면 drain을 풀고 재시작 없이 실패(1)하며 출력 끝 20줄과 손으로 할 명령을 남깁니다.
4. **재시작** — 의존성 설치 전(3b)과 재시작 바로 앞에서 1단계의 브랜치·미커밋 변경 검사를 다시 합니다(drain이 오래 걸리는 동안 체크아웃이 바뀌었을 수 있음). `main`이 앞으로 나간 것만 받아들여 새 커밋으로 원장 스냅샷과 의존성을 다시 확인하고, 그 밖의 변화(다른 브랜치, 미커밋 변경, 뒤로 가거나 갈라진 `main`, 다른 커밋으로 옮긴 detached HEAD)면 `checkout changed after preflight: <이유>`로 재시작 없이 실패(1)하고 drain을 풀어 옛 데몬이 계속 돕니다. 7단계의 롤백 재시작에는 이 검사를 하지 않습니다(데몬이 이미 내려가 있음). 이어 `systemctl --user restart <유닛>`. 유닛은 활성 `jabbu*.service` 중 ExecStart가 이 체크아웃의 `src/main.ts daemon`이고 `JABBU_HOME`(없으면 `~/.jabbu`)이 이 홈인 것입니다(못 찾으면 `jabbu`).
5. **준비 대기** — `ready`: 최대 2분. IPC `status`가 응답하고 `jabbu.lock`의 `startedAt`이 재시작 요청 시각보다 뒤인 새 프로세스일 때만 통과합니다. 이어 `transports`: 재시작 뒤에 쓴 스윕 하트비트가 나오고 Discord 연결이 `down`이 아닐 때까지 최대 2분(IPC `status`의 `phase`가 `boot_backup`이면 부팅 백업 시간만큼 마감이 밀림) 기다립니다.
6. **기록** — `collectGates` 결과와 `doctor` 요약을 영수증에 적습니다(열린 게이트·doctor 실패는 보고만, 되돌리지 않음). `doctor`의 `warn units` 줄(설치 유닛이 `packaging/`과 다름)은 영수증 `doctor.units`·`verify` 단계의 `units_differ=`·결과 알림의 `⚠️ 설치 유닛이 저장소 판과 다름` 줄로 나가고, 경고라서 `head.last-good` 기록을 막지 않습니다.
7. **실패 시 롤백** — 재시작 이후 실패하면 `config.json.last-good`에서 `config.json`을 복원하고 한 번 더 재시작합니다.
   - last-good에 적힌 상대 경로 오버레이(`ompConfigOverlay`, 프리셋 포함)는 이 홈 기준으로 풀어 검사하고, 복원하는 글자는 적힌 그대로입니다. 오버레이 파일이 없으면 복원하지 않습니다.
   - `config.json.last-good`(0600)은 데몬이 `daemon_ready`를 찍은 직후·`reload`가 전부 적용된 직후·apply가 새 데몬 준비를 확인한 뒤에 원자적으로 남습니다. 부팅 때는 `loadConfig` 직전에 읽은 텍스트가 기준이라 그사이 파일이 바뀌었거나(`config_changed_since_boot`) 못 읽었거나(`config_unreadable`) `restart_required`가 있으면 `last_good_config_skipped`만 남깁니다. last-good이 없으면 영수증에 "복원할 정상 config 없음"만 적습니다.
   - 새 데몬을 확인하지 못하고 끝나면 IPC `drain_cancel`을 시도해 결과를 영수증에 남깁니다.
   - 롤백 재시작이 성공하면 코드는 두고 영수증에 되돌릴 기준(`head.last-good` 커밋, 없으면 reflog `HEAD@{1}`)과 명령 `git diff --cached --quiet && git read-tree -m -u HEAD <이전> && git commit`을 적습니다(merge 커밋이 있어도 트리째 복원, 무관한 로컬 수정·미추적 파일 보존, staged 변경이 있으면 실행 안 함).
   - **롤백 재시작도 실패하면 코드를 한 번 되돌립니다**(`code_rollback` 단계). 조건은 모두 만족해야 합니다: `<홈>/head.last-good`(0600)이 있음(6단계까지 통과하고 doctor 종료 코드 0이며 `omp_runtime`·`turns_failing` 게이트가 닫힌 apply만 재시작 때 로드한 커밋을 원자적으로 쓰고 데몬 기동 때는 안 씀), 그 커밋이 지금 HEAD와 다른 조상, 브랜치가 `main`이고 staged 변경·추적 파일 미커밋 변경(루트 포함) 없음. 하나라도 안 맞으면 롤백 단계 detail에 `code rollback skipped: <이유>`를 남기고 코드는 둡니다. 원장(`jabbu.db`) 스키마가 되돌릴 커밋의 것보다 새것인데 이번 apply의 백업도 더 새것이거나 없으면 그 코드는 뜰 수 없으므로 역시 되돌리지 않습니다. 이때는 `원장 스키마 v<N>가 되돌릴 코드 …보다 새것…`을 이유로 적고 되돌리기 명령은 안내하지 않으니(설정 롤백만으로 데몬이 뜬 경우도 같음), 고친 커밋을 받은 뒤 다시 apply합니다(스키마 번호를 읽지 못하면 막지 않음). 모두 맞으면 config `apply.codeRollback`대로 합니다.
     - 기본 `detach`: main은 그대로 두고 `<git dir>/jabbu-code-rollback.json`(journal `{lastGood, head, stamp, home}`, `git rev-parse --absolute-git-dir` 아래라 같은 체크아웃의 모든 홈이 봄)을 먼저 쓴 뒤 `git checkout --detach <last-good>`을 합니다. checkout이 실패하면 journal을 지우고 drain을 풀고 끝나며 `autoland.hold`는 안 씁니다.
     - `off`: `code rollback skipped: apply.codeRollback=off` 한 줄과 되돌리기 명령만 남깁니다.
     - `push`: `revert(apply): <stamp> 기동 실패로 <last-good 7자> 트리로 복원` 커밋(본문에 되돌린 범위와 영수증 경로)을 main에 만들고 `git push origin main`을 한 번 합니다(push 실패는 기록만 하고 계속).
   - 되돌린 트리의 의존성이 설치 마커와 다르면 3b처럼 설치하고(실패하면 재시작 없이 drain을 풀고 손으로 할 명령을 남김) 한 번 더 재시작해 준비·채팅 연결을 확인합니다. 성공하면 다른 설치본도 되돌린 코드로 재시작하고(그 apply는 코드를 되돌리지 않음), 그래도 안 뜨면 추가 롤백 없이 drain을 풀고 끝냅니다.
   - 코드를 되돌리면 `<홈>/autoland.hold`(사유·시각)가 생겨 작업 레인 자동 머지가 건너뛰며(CI를 기다리던 자동 머지 PR도 열린 채 보류)(`task_autoland_held` 로그, 카드에 `자동 머지 안 함: autoland.hold: …`) 오너의 `머지해`·`머지`는 막지 않습니다. 다음 성공한 apply가 지웁니다.
   - 보고 inject에는 `코드 롤백함: main에 revert 커밋 <sha>, 원인 수정 뒤 다시 머지`(`detach`면 `코드 롤백함: <sha>로 detached checkout(main 그대로)…`)가 붙습니다. `--no-code-rollback`은 설정과 무관하게 `off`와 같습니다. 종료 코드는 늘 1이고 쓴 방식은 영수증 `codeRollback`과 `preflight` 단계 detail(`codeRollback=<방식>`)에 남습니다.
   - **journal이 있을 때 사전 검증** — HEAD가 detached이고 journal의 `lastGood`이면 통과합니다(다른 설치본·재시도 포함). 이 apply는 `head.last-good`을 쓰지 않고 journal·`autoland.hold`도 지우지 않습니다. 브랜치가 `main`이고 HEAD가 journal의 `head`(원인 커밋) 그대로면 `원인 커밋 <7자>가 아직 HEAD`로 SKIP(3)이니 고친 커밋을 받은 뒤 apply하고, 환경만 고쳤으면 `--clear-rollback`(journal을 먼저 지우고 보통 검사)을 씁니다.
     main이 원인 커밋을 지났으면 정상 apply 뒤 `last_good` 단계에서 journal과 hold를 지우고, 그 밖의 HEAD는 SKIP합니다. journal이 있는 동안 `jabbu-pocket doctor`는 `warn code rollback: <last-good 7자>로 되돌린 상태(원인 <7자>, apply <stamp>), 복귀: …`를 냅니다.
   - **`--allow-detached`** — journal 없이 사람이 고른 detached 커밋을 반영합니다(손 롤백). 다른 설치본에도 넘어가고 `head.last-good`·`autoland.hold`는 건드리지 않습니다.
   - **7b. 현황판** — 성공(6단계 뒤)·이미 반영 모두 현황판 유닛이 데몬보다 먼저 떠 있었으면 `systemctl --user restart <그 유닛>`으로 다시 띄웁니다(별도 프로세스라 안 하면 옛 코드로 그림). 유닛은 ExecStart가 `src/main.ts dashboard`인 것이며 결과는 영수증 `dashboard` 단계에 `restarted <유닛>`·`skipped: <이유>`(현황판 없음, `dashboard newer` 등)·`failed: <이유>`로 남고 실패해도 apply 상태·종료 코드는 그대로입니다. `prior_apply` 경로는 앞선 apply가 했으므로 건너뜁니다.
8. **다른 설치본** — 성공(이미 반영 포함)하면 같은 체크아웃으로 도는 다른 활성 설치본(`units render --instance`로 만든 `jabbu-<이름>`)마다 1~7단계를 그 홈·유닛으로 차례로 돕니다(같은 `--timeout`·`--merged-at`·stamp, 보고 inject 없음). 영수증은 각 홈의 `logs/`에 남고 이 영수증 `peers` 단계에 `<유닛>=<상태>(<영수증>)`로 적힙니다. 영수증을 만들기 전에 오류가 난 설치본(읽을 수 없는 config 등)은 `<유닛>=failed(<이유>)`로 적고 나머지를 계속하며, 하나라도 성공·이미 반영이 아니면 전체가 실패(1)입니다.
9. **영수증** — `~/.jabbu/logs/apply-<stamp>.json`(0600)에 단계별 `name`·`ok`·`detail`·`ms`, 게이트·doctor 요약, 이전 HEAD, 백업 경로를 남깁니다. `jabbu-pocket gc`가 최근 30개만 남기고 지웁니다.
   - `--report-origin`(+`--report-thread`)을 주면 성공·실패·SKIP 모두 데몬 IPC `notify`로 결과 한 줄을 그 스레드에 봇 글로 남기고 모델 턴은 열지 않습니다. origin은 `discord/ch/<ID>`·`discord/dm/<ID>`(스레드 origin 불가), 스레드는 메시지 ID(17~20자리 snowflake)이고 줄은 `✅ 재시작 완료 · <head 7자리> · gates 이상 없음`(게이트를 읽어 열린 것이 없을 때. 열렸으면 `gates 열림 <n>/<전체> (…)`, 읽지 않았거나 못 읽었으면 `gates 확인 안 함`, 일부만 판정하지 못했으면 그 이름을 함께 적음) 또는 `⚠️ 재시작 <상태> · <실패 단계: 이유>`와 영수증 경로입니다.
   - 반영이 실패했으면(`ok`·`already_applied`가 아님) 그 줄 뒤 `[자동 후속] apply 결과 … 영수증 경로`를 오너 메시지로 넣어 원인을 읽는 턴을 엽니다(결과 줄이 실패해도 넣음). 두 요청 결과는 영수증 `report`에 기록되고 실패해도 종료 코드는 그대로입니다. 데몬 소켓이 연결을 안 받으면(`Failed to connect`·ECONNREFUSED·ENOENT) 요청마다 5초 간격 최대 6번 시도하고(횟수는 `report.detail`의 `attempts=N`) 데몬이 응답한 거절(`ok:false`)은 재시도하지 않습니다(`notify`는 같은 stamp를 한 번만 올림).
   - `--report-plain`(`!restart`가 씀)이면 실패해도 턴을 열지 않고 결과 줄만 남깁니다.

- **한 번에 하나** — 같은 홈의 apply는 `<홈>/apply.lock`(`{pid, stamp, startedAt}`)을 잡고 돕니다. 다른 apply가 쥐고 있으면 `wait_apply`로 기다리고(drain·재시작 없음, 상한 `--timeout` 분 + 2분, 넘기면 변경 없이 `failed` `apply <stamp> still running after N min`), 락을 얻으면 기다린 apply의 영수증을 봅니다(`prior_apply`): 성공·이미 반영이고 `head`가 지금 HEAD와 같으면 재시작 없이 `already_applied`(`applied by apply-<stamp>`),
  아니면 2단계부터 다시 돕니다. 주인이 죽었거나 JSON이 깨진 락은 회수합니다(`stale lock <stamp> taken over`). 락은 마지막 영수증을 쓴 뒤 풀고, 다른 설치본은 각자 홈의 락을 씁니다.
- `--detach`: 같은 인자로 `systemd-run --user --collect --unit=jabbu-apply-<stamp>-<16진 4자리>`를 띄우고 유닛 이름과 영수증 예정 경로(`apply_detached unit=… receipt=…`)를 출력한 뒤 끝납니다(PATH·`JABBU_HOME`을 넘김). 영수증이 안 생기거나 `--report-origin` 보고가 안 오면 `journalctl --user -u jabbu-apply-<stamp>-<16진 4자리>`를 봅니다.
- `--stamp YYYYMMDD-HHMMSS`는 영수증·백업 이름의 stamp를 고정합니다(`--detach`가 자식에 넘김, 형식이 다르면 2).
- 종료 코드: 0 성공·이미 반영, 1 실패(롤백 수행), 2 사용법 오류, 3 사전 검증 SKIP. 재시작 요청 전에 SIGINT·SIGTERM·SIGHUP을 받으면 쥐고 있던 drain을 풀고 128+신호 번호로 끝납니다(재시작을 요청한 뒤에는 apply가 계속 돕니다). `systemctl`·`git` 명령은 120초(로컬 git은 60초)를 넘기면 프로세스 그룹을 끊고 그 단계를 실패로 칩니다. `--json`은 영수증 JSON 한 줄만 냅니다.
- 코드 머지·승인은 `apply`의 일이 아닙니다. 같은 날 변경이 여럿이면 머지를 모아 한 번에 반영합니다(재시작마다 살아 있던 세션의 캐시가 다시 쓰임).
- **묶음 apply 타이머(선택)** — systemd user 타이머(`OnCalendar` 등)로 `apply`를 예약하고 마지막 반영 시각을 상태 파일(예: `<홈>/apply-state.json`)에 적어 `--merged-at`으로 넘깁니다. 새로 반영한 것이 없으면 데몬 `ActiveEnterTimestamp`가 더 뒤라 1단계가 "이미 반영" 성공(0)으로 끝나 재시작이 없습니다(마지막 반영 커밋은 영수증의 `head`).

`apply` 없이 손으로 하려면 drain 뒤 재시작하되, 봇과 대화하는 세션이면 답이 먼저 나가도록 지연 실행합니다.

```sh
systemd-run --user --on-active=90 --unit=jabbu-restart \
  bash -lc 'cd ~/opt/jabbu && bun src/main.ts drain --wait --timeout 60 && systemctl --user restart jabbu'
```

- `drain`은 데몬 메모리에만 걸리고(재시작하면 풀림) 걸린 동안 새 턴 시작·끼워 넣기·명령 실행·모니터 발사를 하지 않습니다. 줄 서 있던 모니터 실행(cron `command` 포함)은 남겨 두었다가 재시작 뒤 한 번 돌고, 🔄 새로고침 버튼은 재시작 중이라고 답합니다. 그동안 온 메시지는 👀만 달리고(상태 글 없음. drain이 취소돼 이 데몬에서 돌아도 ⏳ 글은 안 생김) `pending`으로 기록돼 재시작한 데몬이 시작하자마자 처리합니다. 다만 열린 질문 카드가 받을 수 있는 메시지는 바로 카드 답이 됩니다. `!` 명령(`!status` 제외)도 같은 길이며 응답 `재시작 준비 중이라 재시작 뒤에 처리합니다. 다시 보내지 않아도 됩니다.`가 바로 옵니다.
- 진행 중 턴·실행 중 호스트 도구(승인 대기·업로드·dispatch)·대기 중 승인이 모두 0이면 `drain --wait`가 0으로 끝납니다. 시간 초과(기본 60분)면 drain을 풀고 1로 끝나므로 위 명령은 재시작하지 않습니다. SIGINT·SIGTERM·SIGHUP을 받아도 drain을 풀고 128+신호 번호로 끝납니다.
  - `drain --cancel`로 풀면 쌓인 pending 메시지를 바로 처리합니다. drain 중에는 멈춘 대기 메시지 재시도 스윕도 쉬어, 일부러 붙잡아 둔 메시지가 자가보고로 잘못 알려지지 않습니다.
  - drain 중 `작업: …` 레인 요청은 시작하지 않고 '재시작이 끝난 뒤 같은 메시지를 다시 보내 주세요'로 답하며, `jabbu-pocket status`·`!status`에 `재시작 대기(drain) 중 · 진행 턴 N · 호스트 도구 N · 승인 대기 N`이 보입니다.
- **재시작 알림**: drain을 걸면 진행 중이거나 최근 30분 안 오너 메시지가 있던 대화(최대 10곳)의 마지막 스레드에 `🔄 jabbu를 곧 재시작합니다…`를 올리고 목록을 `~/.jabbu/restart-notice.json`에 남깁니다. 재시작한 데몬은 기동하자마자 같은 스레드에 `✅ … 다시 연결됐습니다`를 올리고 파일을 지웁니다. 취소·시간 초과로 drain이 풀리면 `↩️ … 재시작이 취소됐습니다`를 올립니다. 3시간 넘은 파일은 알림 없이 버립니다(`restart_notice_dropped`). drain 없이 재시작하면 알림이 없고, 알림은 장부에 남지 않는 최선 노력 게시이며 config `restartNotice: false`로 끕니다.
- SIGTERM을 받으면 진행 중 턴이 끝나기를 최대 20초 기다린 뒤 omp 자식을 내리며, 그사이 끝난 턴의 답은 기록돼 다음 기동에서 전달됩니다.
- 재시작 중 끊긴 턴(drain 없이 재시작했거나 프로세스가 죽은 경우)은 세션 기록으로 답을 복구하고 못 하면 "다시 보내 주세요" 알림을 한 번 보내며 같은 요청은 자동 재실행하지 않습니다. 전달 중이던 답은 재전송 머리말을 붙여 재전송합니다.
- **남은 상태 글** — 올린 `⏳` 글의 ID를 장부에 적어 두고, 턴 도중 프로세스가 바뀌면 새 데몬이 자기 글이 아닌 것만 지웁니다. 최종 라벨(`✅`·`🚫`)로 남긴 글은 지우지 않습니다. Discord가 429를 주면 다음 주기에, 네트워크 오류·5xx면 다음 기동 때 다시 지웁니다. 권한 없음 같은 거절은 `status_leftover_failed` 경고만 남기고 그만둡니다. 글을 올린 직후 ID를 적기 전에 프로세스가 죽는 짧은 틈의 글은 남을 수 있습니다.
- 데몬이 SIGKILL·OOM·전원 차단으로 비정상 종료하면 omp 자식(대화·레인·모니터 턴)과 그 후손이 남습니다. 다음 데몬 시작 때 SIGTERM을 받고 30초 뒤에도 살아 있으면 1분 주기 점검에서 SIGKILL을 받습니다.
  - 대상은 부모 관계가 아니라 데몬이 봇 RPC 자식 env에 심는 `OMP_HOST_HOME`(홈 실경로) 표지로 가려내므로 다른 설치본의 omp·사람이 띄운 omp·agy 자식·이 기능 이전에 띄운 omp는 건드리지 않습니다.
  - 정리되면 로그 `orphan_reaped`에 대상 수와 신호를 보낸 pid·시작 시각이 남고, 아직 남아 있으면(데몬이 죽은 채여도) `doctor`가 `warn orphan omp`로 알립니다.

## 새 버전 받기와 되돌리기

**새 버전 받기** — `jb update`(= `jabbu-pocket update`) 한 줄이 원격 main에서 닿는 가장 새 안정 릴리즈 태그(`vX.Y.Z`)로 이 체크아웃의 로컬 main을 fast-forward하고 의존성을 설치한 뒤 새 코드의 `apply`를 자식 프로세스로 돌립니다. 종료 코드는 그 `apply`의 것입니다.

```sh
cd ~/opt/jabbu && jb update
jb update --tag v0.2.3          # 특정 릴리즈로(프리릴리즈 태그도 지정하면 됩니다)
jb update --no-restart          # fast-forward와 의존성 설치까지만. 재시작하지 않음(systemd 없는 호스트는 위 수동 절차로 재기동)
jb update --detach --timeout 60 # 봇 대화 안에서: apply를 분리 실행(출력에 started)
jb update --json                # stdout에 JSON 하나(result·apply·rc·fromTag·toTag …)
```

`apply`에 넘기는 인자: `--detach`·`--timeout`·`--cut-after`·`--merged-at`·`--stamp`·`--no-code-rollback`·`--report-origin`·`--report-thread`·`--report-plain`.

체크아웃을 바꾸기 전 다음을 확인하고, 하나라도 어긋나면 변경 없이 이유 한 줄과 종료 코드 3으로 멈춥니다: `apply.lock`을 쥔 apply가 없음 / tracked 파일(`docs/` 포함)에 미커밋 변경이 없음 / main 브랜치 위(코드 롤백 상태면 아래) / 로컬 main이 대상 태그의 조상(갈라졌거나 현재보다 오래된 태그면 거부).

- 이미 그 릴리즈면 `이미 최신`으로 끝납니다. 없는 태그·원격에 안정 태그 없음·fetch 실패는 1, 잘못된 인자는 2입니다.
- 코드 롤백 상태(`jabbu-code-rollback.json`)에서는 대상이 롤백 원인 커밋이면 거부하고, 더 새 릴리즈면 main으로 돌아가 fast-forward하며 다음 `apply`가 롤백 기록을 지웁니다.

**새 버전 알림** — 데몬이 뜨고 10분 뒤, 그 뒤로 하루 한 번 이 체크아웃의 `origin`에 안정 릴리즈 태그를 묻습니다(`git ls-remote --tags`). 돌고 있는 버전(`package.json`)보다 새 태그가 있고 아직 알리지 않았으면 오너 알림 대상(`channels.discord.alertChannelId`, 없으면 `!home`으로 정한 대화, 그것도 없으면 최근 DM)에 모델 턴 없이 `🆕 새 버전이 나왔습니다: v0.2.19 → v0.2.21`, 릴리즈 페이지, `⬆️ 업데이트` 버튼을 한 번 올립니다. 알린 태그는 `<홈>/release-notice.json`에 남아 같은 버전을 다시 알리지 않고, 코드 롤백의 원인 커밋인 태그는 알리지 않습니다. 원격 조회나 게시가 실패하면 1시간 뒤 다시 봅니다. 버튼은 오너만 누를 수 있고, 누르면 `!restart`와 같은 분리 실행(`jabbu-apply-*` 유닛)으로 `update`를 돌려 결과를 그 알림 밑에 알립니다. 접수되면 알림에서 버튼이 빠지고, 이미 다른 반영이 돌고 있으면 이유만 오너에게 보입니다. `update`가 apply까지 가지 못하면(이미 최신·거부·실패) 그 줄도 같은 자리에 올립니다. config `releaseNotice: false`면 원격에 묻지 않습니다.

**되돌리기** — 새 버전이 안 뜨면 apply가 config를, 그래도 안 되면 `apply.codeRollback`(기본 `detach`)대로 직전에 검증된 커밋(`head.last-good`)을 detached로 checkout해 띄웁니다([재시작과 drain](#재시작과-drain) 7단계). main 이력이 그대로라 다음 `jb update`가 깨지지 않고 `doctor`가 복귀 방법을 알려 줍니다. 직접 할 방법은 세 가지입니다.

- 고친 릴리즈가 나오면 위 `jb update`.
- 같은 버전을 환경만 고쳐 다시 올릴 때: `git checkout main && bun src/main.ts apply --clear-rollback`.
- 손으로 이전 릴리스로 내리기:

```sh
git checkout --detach <이전 릴리스 커밋> && bun src/main.ts apply --allow-detached
```

봇이 직접 머지하는 오너 저장소는 config에 `"apply": {"codeRollback": "push"}`를 두어 revert 커밋을 main에 남기고 push합니다(설정 표의 `apply` 참고).

## 재시작 없이 설정 반영

`config.json`을 저장하거나(파일 감시) `bun src/main.ts reload`·`kill -HUP <데몬 pid>`를 보내면 데몬이 다시 읽어 결과를 `config_reloaded changed=… restart_required=… cli=…` 한 줄로 CLI 출력과 로그에 남깁니다.

- **바로 반영(`changed`)**: 다음 메시지·승인 카드·답·스윕부터 새 값을 씁니다.
  - 키: `idStart`, `dispatchPool`, `dispatchHosts`, `recordsRepo`, `agyAccounts`, `taskAutoLand`, `lanes`, `restartNotice`, `releaseNotice`, `recallEnabled`, `peerHopLimit`, `peerSilenceAlert`, `hostTools`, `wikiNotes`, `costCap`, `turnTimeouts`, `coldResumeRotateTokens`, `quotaGate`, `morningBrief`, `council`, `presets`, 그리고
    Discord 접속 정책 `channels.discord.guildIds`·`channels.discord.mentionFreeChannels`·`channels.discord.requireMention`·`channels.discord.idleThreadArchive`(보관은 다음 점검부터).
  - `dispatchHosts`는 이미 떠 있는 omp 자식의 도구에는 안 들어가고 다음에 뜨는 자식부터 적용됩니다.
  - `presets`에서 대화가 쓰는 프리셋(채널에서 물려받은 것 포함)의 `ompProfile`·`ompConfigOverlay` 경로가 바뀌거나 프리셋이 없어지면 그 대화의 omp 자식을 새로 띄웁니다. 도는 턴은 끊지 않고 끝난 뒤에 바꿉니다. 다른 대화의 자식은 그대로이고, 같은 경로의 overlay 내용만 고친 것은 알아채지 못합니다.
- **재시작 필요(`restart_required`)**: 알리기만 하고 적용하지 않습니다.
  - 키: `channels`(위 네 Discord 접속 정책 키는 제외), `ompExecutable`, `ompProfile`, `ompConfigOverlay`, `workspaceDir`, `timezone`, `promptLanguage`, `model`, `thinking`, `idleTimeoutMinutes`, `approvalTimeoutMinutes`, `idleKeepResident`, `standbyOmp`, `hostSessionCeiling`, `agent`, `agyExecutable`, `offsite`, `dashboard`.
  - `channels`는 통째로 기다립니다. 위 네 접속 정책 키를 `channels`의 다른 키와 함께 고치면 그 네 키도 재시작 때 반영되고, `reload`와 `status`가 그렇다고 알립니다. 바로 반영하려면 네 키만 고쳐 저장합니다.
  - `dashboard`는 현황판 서비스가 시작할 때만 읽습니다. 데몬은 `offsite`를 `offsite_age` 게이트가 있을지 정할 때만 읽고, 복제는 CLI가 실행할 때마다 다시 읽습니다.
- **CLI 전용(`cli`)**: `sessionRetentionDays`, `maxBundleBytes`는 `gc`·`backup`이 실행할 때마다 읽습니다(데몬은 `maxBundleBytes`를 첫 부팅 백업 때 한 번만 읽어 바뀐 값은 재시작 뒤 그 백업에 닿음). `apply`도 실행할 때마다 읽습니다.
- 파일이 없거나 JSON·검증 오류가 있으면 변경 없이 `config_reload_failed`를 남기며 `reload`는 1로 끝납니다. 최상위 `ompConfigOverlay`나 `channels.discord.botTokenFile`이 가리키는 파일이 없어도 같습니다(토큰 내용은 읽지 않음). 프리셋 overlay·저장소·작업 폴더가 없는 것은 `reload`를 막지 않습니다. 다만 이런 기동 검사에 걸리는 설정은 되돌릴 설정(`config.json.last-good`)으로 남기지 않고 `last_good_config_skipped reason=boot_check_failed error=…` 경고를 남깁니다. 반영 중 일부만 적용됐으면 `reload partially applied`와 1이고, 경고가 있으면 `config_reloaded` 줄 뒤에 `config_warnings: <필드> (<이유>)` 줄이 붙습니다.

## 놓친 메시지 백필

봇이 꺼졌거나 Gateway가 끊긴 동안 오너가 보낸 메시지는 이벤트로 오지 않으므로, 데몬은 시작할 때·Gateway가 새 세션으로 다시 붙을 때(resume이면 Discord가 재전송)·받은 메시지 처리가 실패했을 때 Discord 대화가 있던 DM·채널·스레드의 놓친 메시지를 `dc:<채널 ID>` 기준점 뒤로 읽어 와 처리합니다.

- 워터마크(`dc:<채널 ID>` 키, 공용 키·값 테이블 `slack_cursors`: 옛 이름 그대로)가 없는 처음 패스는 최대 24시간(`BOOTSTRAP_LOOKBACK_MS`, `src/channel/backfill.ts`)까지만 거슬러 올라갑니다. 페이지당 100건(`PAGE_LIMIT`, `src/discord/backfill.ts`), 패스당 최대 10페이지(`MAX_PAGES`)입니다.
- 워터마크는 처리가 끝난 최신 메시지 ID로 전진합니다. 페이지 한도에 걸리면 멈춘 지점의 워터마크가 남아 다음 패스가 그 뒤부터 읽고, 살아있는 트래픽은 워터마크를 올리지 않습니다.
- 중복은 `inbound`의 `<채널>:<메시지 ID>` UNIQUE가 막아 백필과 실시간이 겹쳐도 한 번만 처리됩니다. 새로 기록된 메시지(스레드를 연 피어 봇 글 포함)가 있으면 그 방에 `⏬ 봇이 응답하지 못한 동안 도착한 메시지 N건을 처리합니다`를 한 번 올립니다. 이미 있던 스레드에서 복구한 글에는 이 안내가 없고 답만 그 스레드에 옵니다.
- 메시지별로 일시적이지 않은 오류가 3번 쌓이면(`MAX_MESSAGE_ATTEMPTS`, 3번째 실패에 넘김) dead-letter로 넘깁니다. 시도 횟수는 `bfa:dc:<채널 ID>:<메시지 ID>` 커서로 저장돼 재시작 뒤에도 이어지며 로그는 `backfill_dead_letter`입니다. ledger의 busy·locked·full·io 오류는 예산을 쓰지 않습니다.
- Discord 요청 제한(429)이나 일시 오류로 읽기가 멈추면 재시작 없이 스스로 다시 읽습니다. 429는 Discord가 알려 준 시간 뒤에 멈춘 채널과 남은 채널을 이어 읽고, 그 밖의 오류는 못 읽은 채널만 5초부터 두 배씩 최대 5분 간격으로 다시 읽습니다.
- 실시간으로 받아 처리하지 않기로 한 글(봇을 부르지 않은 글, 모르는 스레드의 글, 상한에 걸린 피어 글, 열린 카드가 거절한 답장)은 `bfs:dc:<채널 ID>:<메시지 ID>` 키로 표시해 두고 백필이 다시 실행하지 않습니다. 표시는 워터마크가 지나가면 지웁니다(워터마크가 없으면 하루 뒤).
- 봇이 꺼진 사이 오너가 새로 연 스레드는 장부에 없으므로, 연결할 때 오는 서버 정보(`GUILD_CREATE`)의 활성 스레드 가운데 오너가 만들었고, 연 지 24시간 이내이고, 워터마크가 없는 것을 대상에 올려 바로 읽습니다(`guildIds` 허용 목록이 있으면 그 서버만, 스레드 목록을 따로 조회하지 않음). 꺼진 사이 열었다가 보관까지 된 스레드는 이 목록에 없어 읽지 않습니다.
- 읽을 수 없는 채널(Unknown Channel·Missing Access)은 격리 시각을 장부(`bfq:dc:<채널 ID>` 키)에 남겨 재시작 뒤에도 건너뛰고 하루 한 번(`QUARANTINE_RETRY_MS`, 24시간)만 다시 읽습니다(로그 `backfill_quarantined`). 실시간 글(오너 글·피어 봇 멘션)로 처음 본 채널은 바로 격리하지 않고 5초·10초 뒤에 다시 읽어 봅니다. 두 번 모두 못 읽을 때만 격리하며, 그 사이 글이 더 와도 횟수에 넣지 않습니다.
- 놓친 메시지는 살아있는 메시지와 같은 경로(steer/큐)로 들어가 자기 대화방에서 처리·답하고 같은 방의 여러 건은 한 턴에 모입니다. 평시 한 줄 로그는 `discord_backfill …`입니다.

## 백업

`jabbu-pocket backup`은 라이브 DB를 `VACUUM INTO`로 단일 파일 사본(`~/.jabbu/backups/jabbu-YYYYMMDD-HHMMSS.db`)으로 만들고 `quick_check`가 `ok`일 때만 정식 이름으로 옮깁니다. 데몬이 꺼져 있어도 됩니다.

- 검증을 통과하면 세션 원본·설정·페르소나·수집기 스크립트 번들 `jabbu-bundle-같은타임스탬프.tar.gz`(`sessions/`+`config.json`+`workspace/`+`scripts/` 중 존재하는 것, 기본 상한 512MB)도 남깁니다. 만들기·검증 실패는 백업 전체 실패입니다.
  - `sessions/<대화>/<에포크>/<세션>/` 아래 omp 임시 폴더 `blobs/`·`local/`은 크기 합산에서도 tar에서도 빠집니다. 묶기(`tar -czf`)는 10분, 검증 목록 확인은 5분을 넘기면 실패입니다.
  - `~/.jabbu/secrets/`는 안 들어가며, 소스 안 파일이 `secrets/` 파일의 하드링크(같은 inode)면 `bundle_failed: <경로> is a hard link to a secrets/ file`로 전체 실패합니다.
  - `secrets/` 안의 심링크가 가리키는 실제 파일이 소스 안에 있어도 `bundle_failed: secrets/<링크> links to a file inside a bundled directory`로 전체 실패합니다(링크 경로만 알림). `doctor`는 다음 백업 전에 같은 이유를 `fail backup bundle`로 냅니다. 그 파일을 `secrets/` 안으로 옮기면 됩니다.
  - 만드는 도중 파일이 지워지면(이름이 바뀐 것도 포함) 최대 세 번까지 다시 묶습니다(오래 걸린 번들은 다시 묶지 않음). 지워진 파일은 건너뛰고 나머지를 담으며, 건너뛴 이름마다 `backup skipped path=<경로> reason=deleted_while_reading`을 stderr(데몬의 첫 백업은 데몬 로그)에 남깁니다. 권한·읽기 오류는 전처럼 전체 실패입니다.
  - `sessions`·`workspace`·`scripts`·`config.json`이 심링크면 실제 내용을 원래 이름으로 담습니다(최상위 링크만 따라가고 안의 링크는 그대로). 링크가 `secrets/` 안(또는 품은 곳)을 가리키거나, 디렉터리여야 할 소스가 파일을 가리키거나, 깨졌거나 순환하면 `bundle_failed`로 전체 실패하고 성공 도장도 없습니다. 링크 대상이 홈 밖 다른 디스크여도 정상이며 `workspaceDir`을 홈 밖으로 바꾼 설치는 그 폴더가 번들에 안 들어갑니다.
- 번들 복구(db는 `jabbu-pocket restore`): `systemctl --user stop jabbu && tar -xzf ~/.jabbu/backups/jabbu-bundle-<타임스탬프>.tar.gz -C ~/.jabbu workspace scripts && systemctl --user start jabbu`. 이 변경 전 번들엔 `workspace`·`scripts`가 없어 tar가 `Not found in archive`로 실패하니 더 최근 번들을 씁니다.
- 성공 도장(`backups/last-backup.ok`)은 성공 맨 끝에만 갱신하며 `bundle=`·`bundle_sha256=`까지 기록합니다.
- 보존은 타임스탬프 이름의 일일 파일을 날짜 기준으로 정리하며 .db·번들에 같은 정책을 따로 적용합니다. 최근 `--keep`(기본 14)개 날짜를 남기되 이번 실행 날짜는 그날 파일 모두(하루 여러 번 도는 `jabbu-pocket apply` 백업 포함), 다른 날짜는 가장 늦은 파일 하나만입니다. 성공 도장이 가리키는 db와 번들은 날짜와 상관없이 남깁니다(번들 없이 도는 `apply` 백업이 밀어내지 않음). 날짜는 파일 이름의 `YYYYMMDD`이며, 시계가 뒤로 가 미래 날짜 파일이 있어도 기준은 이번 실행 날짜입니다. `jabbu-pre-upgrade-*.db` 같은 수동 사본은 대상 밖입니다. `restore`가 만든 `backups/pre-restore-<stamp>/` 디렉터리(`-2`, `-3`…)는 이 날짜 규칙과 별개로 `backup`·`restore`가 가장 새 5개(`PRE_RESTORE_KEEP`)만 남깁니다.
- 매일 자동 실행은 [`packaging/jabbu-backup.service`](../packaging/jabbu-backup.service)·[.timer](../packaging/jabbu-backup.timer)(매일 04:30, `Persistent=true`)입니다. [서비스 등록](install.md#7-서비스-등록)에서 켰고, 다시 켜려면 `systemctl --user enable --now jabbu-backup.timer`입니다.
- 보존 기간이 지난 세션을 정리하는 `jabbu-pocket gc`는 [`packaging/jabbu-gc.service`](../packaging/jabbu-gc.service)·[.timer](../packaging/jabbu-gc.timer)로 매일 04:45, 백업이 끝난 뒤 실행하며 서비스 등록에서 `jabbu-gc.timer`를 이미 켰습니다.
  - 서비스는 `gc --after-backup`으로 돕니다. 성공 도장이 1시간 이내이고 도장에 적힌 파일이 남아 있으면 백업을 다시 만들지 않고 정리합니다. 아니면 백업부터 만들고(오프사이트 복제 포함), 그 백업이 실패하면 아무것도 지우지 않고 백업의 종료 코드로 끝납니다. 04:30에 오프사이트만 실패한 날은 로컬 백업이 있으므로 다시 올리지 않고 정리합니다.
  - 손으로 부르는 `jabbu-pocket gc`는 백업을 보지 않고 바로 정리합니다. `--dry-run`은 `--after-backup`과 함께 써도 백업을 만들지 않습니다.
- **오프사이트 복제**: config에 `offsite`가 있으면 `jabbu-pocket backup`이 로컬 백업 성공 뒤 가장 최근 스냅샷·번들을 `ssh -o BatchMode=yes`(키 인증만)로 `remoteDir`(0700)에 올립니다. 순서: ① 보낼 파일의 해시가 도장의 sha와 다르면 `local_drift`로 실패 → ② `scp -B -p`로 `<이름>.part`에 올림 → ③ 원격 `sha256sum`이 같을 때만 `mv`로 정식 이름(다르면 `.part`를 지우고 이름·도장 그대로) →
  ④ 원격 보존 정리(엄격한 일일 이름 패턴만, 로컬과 같은 날짜 규칙으로 종류별 `keep`개 날짜, `.part`·수동 사본·낯선 파일은 불변) → ⑤ 로컬 `backups/offsite.ok`(`ts= file= sha256= bundle= bundle_sha256= ssh= dir=`, `ts=`는 복사한 내용의 시각)를 맨 끝에 원자적으로 기록. 원격에 이미 같은 내용이 있으면 다시 올리지 않습니다.
  - 오프사이트가 실패해도 로컬 백업과 `last-backup.ok`는 그대로이며 `offsite failed: <코드>: <사유>`를 stderr에 쓰고 종료 코드 4로 끝납니다(로컬 백업 실패는 1). 코드는 `ssh_failed`, `copy_failed`, `sha_mismatch`, `local_drift`, `no_local_backup`, `stamp_failed`입니다.
  - 재시도는 `jabbu-pocket backup` 재실행입니다(로컬 백업을 한 번 더 만든 뒤 복제). 성공 줄은 `offsite uploaded|present file=… sha256=…`과 `offsite_done files=… removed=… stamp=…`입니다. `offsite.ok`가 36시간 넘으면 `offsite_age` 게이트가 열립니다([건강 게이트](monitors.md#건강-게이트와-자가-보고)).
  - 받는 호스트에 `sha256sum`·`mkdir`·`mv`·`ls`·`rm`과 미리 등록한 ssh 키가 필요합니다(`ssh -o BatchMode=yes <ssh> true`로 확인).
- **복구** — `jabbu-pocket restore <백업 db 경로> [--yes]`. 데몬을 먼저 멈춥니다(`systemctl --user stop jabbu`). 소켓에 응답하는 데몬이나 `jabbu.lock`을 쥔 프로세스가 있으면 1, 원본 옆에 `-wal`이 있거나(심링크면 실제 경로 옆도) 원본이 하드링크(링크 수 2 이상)여도 2로 거부합니다. 원본은 `~/.jabbu/backups/` 안의 `jabbu-YYYYMMDD-HHMMSS.db`(이름만 줘도 됨)나 절대경로 파일이며 그 밖은 2입니다.
  - 순서: ⓪ 원본이 마지막 백업 도장(`last-backup.ok`)이 가리키는 파일이면 도장의 sha256과 같아야 함(다르면 `integrity_check_failed`, `no longer matches its backup stamp`) → ① 임시 사본의 `PRAGMA quick_check`=`ok` → ② `origins`·`inbound`·`deliveries` 테이블 확인(없으면 `integrity_check_failed`) → ③ 지금 코드로 임시 사본을 열어 스키마 이행 확인(못 열면 `migration_failed`) → ④ 현재 `jabbu.db`와 `-wal`/`-shm`을 `backups/pre-restore-<stamp>/`로 이동(같은 초에 있으면 `-2`, `-3`…, `backups/`가 다른 디스크면 복사) → ⑤ rename 교체와 fsync. 교체 중 실패하면 원위치로 돌립니다. `--yes`가 없으면 할 일만 출력하고 3으로 끝납니다. 최신 스키마 백업은 구버전 바이너리로 열지 못합니다.
  - 세션·설정 번들은 자동으로 풀지 않습니다. 같은 타임스탬프 번들로 `tar -xzf ~/.jabbu/backups/jabbu-bundle-YYYYMMDD-HHMMSS.tar.gz -C ~/.jabbu sessions config.json`(원본을 덮어씀) 뒤 데몬을 다시 시작합니다.

## 보안 메모

- 오너가 아닌 사용자의 메시지·버튼 클릭·파일은 무시하거나 "권한 없음"으로 답합니다.
- 마스킹은 두 겹이며 둘 다 로그·DB 저장·채팅 전송 경로 전부(나가는 메시지의 버튼 라벨·값 포함)에 적용되고 끌 수 없습니다.
  1. 토큰 모양 형식 패턴은 항상 적용됩니다. 대상은 `xox?-`(`xoxb-`·`xoxp-`·`xoxc-`·`xoxd-` 등), `xapp-`, `sk-*`, `gh*_`, `github_pat_`, Discord 봇 토큰, Google OAuth 토큰(`ya29.`), Entra 시크릿, 주요 클라우드·API 키(`AKIA`·`AIza`·`glpat-`·`npm_`·`sk_live_`/`rk_live_`·`hf_`·`SG.`·`gsk_`·`dop_v1_`·`xai-`), Slack·Discord webhook URL, PEM 개인키입니다.
  2. 데몬 기동 때 실제 비밀 값을 메모리에 색인합니다(기동 때만 다시 읽음). 대상은 Discord 봇 토큰, agy OAuth 파일(`~/.gemini/oauth_creds.json`·`~/.gemini/antigravity-cli/antigravity-oauth-token`), 봇 홈 `secrets/` 바로 아래의 일반 파일(하위 폴더·심링크 제외), 비밀 이름의 환경 변수, `JABBU_SECRET_GUARD_FILES`의 콜론 구분 파일입니다(JSON은 비밀 이름 필드만). 16자 미만 값은 색인하지 않고, 그 이상은 값의 16자 조각과 역순·hex·base64 변형까지 `[REDACTED]`로 바꿉니다.
  - 도구 인자를 한 줄 JSON으로 보이는 자리(현황판 대화·agy 대화·턴 트레이스·실행 중 도구, `lanes watch`, 같은 호출 반복 경고)는 JSON으로 바꾸기 전에 문자열과 키마다 마스킹합니다. 이름이 `password`·`passwd`·`secret`·`api_key`·`client_secret`·`access_token`·`refresh_token`·`id_token`인 칸의 8자 이상 값과 `authorization` 칸의 16자 이상 값은 통째로 가립니다.
  - 글(답·로그·명령)에서도 같은 이름 뒤 값을 같은 길이 기준으로 가립니다. 따옴표로 연 값은 `&`·`,`·`}`·공백이나 이스케이프된 따옴표가 들어 있어도 닫는 따옴표까지(닫히지 않았으면 그 줄 끝까지), 따옴표 없는 값은 구분자까지 가립니다. `redis://:<암호>@host`처럼 사용자 이름이 빈 주소의 암호도 가립니다.
- `discord_send_file`은 다음 파일을 올리지 않습니다.
  - `~/.jabbu/secrets`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.omp/agent`, `~/.agy-accounts`, `~/.gemini`, `~/.git-credentials`, `~/.netrc`, `~/.config/gh`, `~/.config/gcloud`, `~/.npmrc`, `~/.kube`, `~/.docker` 아래 파일. 링크는 실제 경로로 판정하고, 하드링크는 링크 수 2 이상일 때 이 디렉터리들의 파일과 inode를 대조합니다.
  - 토큰 모양 내용·개인키(`-----BEGIN … PRIVATE KEY-----`)·알려진 비밀 값이 든 파일. 내용 검사는 크기와 무관하게 50MB 상한까지 파일 전체를 1MB 조각(경계 4096자 겹침)으로 읽습니다.
- 설정 `"hostTools": { "extraForbiddenPaths": ["~/my-private", "/srv/keys"] }`로 금지 경로를 더할 수 있습니다(`~/…` 또는 절대경로, 같은 방식으로 판정). `jabbu-pocket reload`로 재시작 없이 반영됩니다.
- omp 자식 프로세스와 `omp`·`agy` `--version` 확인(데몬 시작·`doctor`·`status`·현황판)은 환경 변수 중 이름이 `JABBU_`·`SLACK_`·`LD_`·`DYLD_`로 시작하는 것을 지우고 시작합니다(`omp/env.ts`). 시스템 프롬프트에는 위험 명령 금지 규칙과 `~/.jabbu/secrets` 읽기 금지가 붙습니다.
- omp는 jabbu-pocket와 같은 유닉스 사용자로 실행돼 OS 권한으로는 토큰 파일 접근을 막지 못하니, 더 강하게 격리하려면 별도 사용자로 실행합니다.
- omp 확장 `wiki-session-note`가 설치돼 있으면 봇 세션에서는 `OMP_WIKI_NOTE_DISABLE=1`로 끕니다.
