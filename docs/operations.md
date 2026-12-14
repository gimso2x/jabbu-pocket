# 운영 안내

[← 사용 설명서](guide.md)

## 운영

```sh
bun src/main.ts status [--json]   # 데몬이 꺼져 있으면 DB를 직접 읽습니다
bun src/main.ts doctor            # home·secrets·omp·bun·Discord 점검·백업 번들 점검·스윕 heartbeat(데몬 생존) 점검, herdr 켜짐이면 herdr --version과 herdr omp 통합, 이어서 dispatchHosts마다 ssh 도달과 herdr omp 통합(`ok`/`fail <사유>`, 통합·호스트 줄은 실패해도 종료 코드는 그대로)
bun src/main.ts gates [--json] [--strict] [--ko]   # 읽기 전용 건강 판정 — 게이트 하나라도 열리면 exit 1, --strict는 판정불가(unknown)도 exit 1, --ko는 마지막 줄을 한국어로
bun src/main.ts gc [--dry-run]    # 보존 기간이 지난 이전 대화 세션, 오래 쉰 채널 스레드 세션, 삭제된 모니터의 세션 정리
bun src/main.ts backup [--keep N] [--max-bundle-bytes N]
bun src/main.ts drain [--wait [--timeout <분>]] # 재시작 전 대기(--wait 없으면 걸기만 하고 바로 끝남)
bun src/main.ts drain --cancel
bun src/main.ts apply [--detach] [--stamp <YYYYMMDD-HHMMSS>] [--timeout <분>] [--cut-after <분>] [--merged-at <ISO>] [--report-origin discord/ch/<ID>|discord/dm/<ID> --report-thread <메시지 ID> [--report-plain]] [--no-code-rollback] [--clear-rollback] [--allow-detached] [--json]
                                  # 머지한 변경을 데몬에 반영(사전 검증→백업→drain→재시작→준비 대기→영수증)
bun src/main.ts restore <백업 db 경로> [--yes]   # 데몬이 꺼진 상태에서 jabbu.db를 백업으로 교체(코드보다 새 스키마의 사본은 `newer_schema`로 거부)
bun src/main.ts check-backup-migrates <백업 db 경로> [--home <dir>]   # 이 체크아웃의 코드가 그 백업을 열 수 있는지(스키마 이행 포함) 사본으로 확인. 열리면 종료 코드 0. apply의 백업 단계가 같은 검사를 합니다
bun src/main.ts freeze [--reason <이유>]  # 킬스위치: ~/.jabbu/FROZEN 작성
bun src/main.ts unfreeze          # FROZEN 삭제, 해제 시각을 ~/.jabbu/unfrozen-at에 기록
bun src/main.ts reload            # 실행 중인 데몬이 config.json을 다시 읽음(SIGHUP과 같음)
bun src/main.ts quota status [--json]            # 프로바이더별 쿼터 보류·수동 해제 상태 조회
bun src/main.ts quota lift [provider] [--minutes N] # 지정 프로바이더(생략 시 전체) 쿼터 보류 한시 해제(기본 60분, 최대 1440분)
bun src/main.ts quota clear [provider]           # 수동 쿼터 해제 삭제
bun src/main.ts daemon            # 데몬 본체(systemd 서비스가 실행)
bun src/main.ts skills rollback <이름>           # 스킬을 직전 개정으로 되돌림
bun src/main.ts skillmap [--days N] [--write]    # 끝난 작업의 등급·워커별 성공률 표(--write: workspace/skill-map.md로도 저장)
bun src/main.ts inject --origin discord/dm/<ID>|discord/ch/<ID> --as-owner --text "…" [--quoted "…"] [--thread <메시지 ID>]
                                  # 로컬 소켓으로 오너 메시지를 주입(시험용·자동 후속, 답은 그 대화의 실제 Discord에 올라감)
                                  # --thread: 표식과 오너 메시지를 그 스레드(루트 ts·Discord 스레드 ID)의 답글로 올림(Discord DM: 그 메시지에 대한 답장)
                                  # 승인·질문 카드 스레드(대기 중·결정 끝 모두)에는 넣지 못함(inject_rejected, 표식만 남음): 카드는 오너가 직접 답함
                                  # --followup-id <id>: `followup arm`이 찍은 대기 행을 접수 시점에 닫음(그 턴 안에서 새로 건 arm은 닫지 않음)
bun src/main.ts notify --origin discord/dm/<ID>|discord/ch/<ID> --text "…" [--thread <메시지 ID>] [--stamp YYYYMMDD-HHMMSS]
                                  # 모델 턴 없이 한 줄을 그 대화·스레드에 올리고 opRef를 한 줄로 찍음(스레드 제목은 안 바꿈)
                                  # --stamp 없이는 부를 때마다 올라가고, 같은 stamp의 반복은 올리지 않음. 데몬이 없으면 2초 간격 최대 3분 재시도 뒤 종료 코드 1
bun src/main.ts followup arm --origin discord/ch/<ID> --thread <메시지 ID> --label "…" [--ttl-min N]
                                  # 백그라운드 작업이 끝날 `inject --followup-id`를 기다리는 대기 행을 만들고 id를 한 줄로 찍음(기본 360분)
                                  # DM·스레드 없는 top-level은 거절(종료 코드 1)
bun src/main.ts followup disarm <id>   # 그 대기 행을 손으로 닫음(백그라운드 기동 실패·취소)
bun src/main.ts followup arm --origin discord/ch/<ID> --thread <메시지 ID> --label "…" (--in 30m | --at <ISO> | --cron '<5필드>' [--zone <IANA>]) --text "…" [--close-on-peer-reply]
                                  # 타이머: 그 시각에 `[자동 후속] 타이머 <라벨> #<n>: <text>`를 그 스레드에 오너 메시지로 올려 세션을 깨우고 id를 찍음(다음 발사 시각은 stderr `next:`)
                                  # --in/--at은 1분~7일 뒤, 셋 중 하나만. 메모 800자·라벨 80자(스레드 안 중복 불가)·대화당 열린 타이머 16개. cron이 걸린 스레드는 disarm까지 [waiting]
                                  # 발사 한 번(회차)당 최대 한 번만 올림. 예정보다 24시간 넘게 늦으면 발사 없이 닫고 경고 한 줄(일회성은 닫음, cron은 한 회차만 건너뛰고 다음 회차에 울린다는 경고 한 줄). 60초 넘게 늦으면 `— N 늦음` 표시
                                  # 재시작 드레인 중에는 발사를 미루고, 올리다 끊긴 회차는 다음 점검에서 경고 한 줄로 닫음(cron은 다음 회차 유지, 일회성은 닫음)
                                  # --close-on-peer-reply: 피어 봇이 그 스레드에 답하면 이 타이머를 닫음
bun src/main.ts followup list [--origin discord/ch/<ID>]   # 열린 타이머: id·라벨·다음 시각·cron/once·발사 횟수·메모 앞부분(없으면 `타이머 없음`)
                                  # 타이머 열은 DB 스키마 18: 0.2.2(스키마 17)로 되돌리려면 이 버전이 만든 백업으로 `jabbu-pocket restore`가 필요함
bun src/main.ts deliveries list    # 붙잡아 둔(failed_ambiguous) 전달: id·스레드·시각·60자 미리보기
bun src/main.ts deliveries ack <id>     # 도착했으면: confirmed로 닫음(되돌릴 수 없음)
bun src/main.ts deliveries resend <id>  # 안 왔으면: 지금 다시 큐에 넣음(이미 올라간 파트는 다시 안 올림, 중복 가능 머리말; 24시간 지난 행은 거절)
bun src/main.ts tasks …           # [TASK] 상태 문서
bun src/main.ts lanes watch|attach|agents …   # 작업 레인 세션 지켜보기·넘겨받기·하위 에이전트 보기
bun src/main.ts monitors …        # 모니터
bun src/main.ts omp trial|status|sync  # 봇 전용 omp 시험·상태·프로필 동기화
bun src/main.ts onboarding [--reset]   # 첫 실행 온보딩 상태 조회·초기화
bun src/main.ts dashboard [--port N] [--bind 127.0.0.1|::1]   # 읽기 전용 현황판(루프백 HTTP)
journalctl --user -u jabbu -f
```

**DB 스키마 버전**: `jabbu.db`는 `PRAGMA user_version`에 스키마 세대를 기록합니다(코드의 `SCHEMA_VERSION`, 지금은 21). 데몬이 열 때 이행이 끝나면 옛 DB(0)가 현재 버전으로 올라갑니다.

- 버전별 변경은 다음과 같습니다.
  - 버전 10: `tasks.runtime` 열(`herdr`·`headless`)을 더합니다. 버전 11: `inbound.state`가 `sending` 값을 받게 합니다. 버전 12: `web_messages` 표를 더합니다.
  - 버전 13: 아무도 읽지 않는 옛 표 다섯 개(`thread_mutes`·`turn_feedback`·`discord_board_posts`·`delivery_posts`·`turn_snapshots`, 행 포함)를 지웁니다.
  - 버전 14: 웹 대화 기록(`web_messages`)에 `delivery_key` 열을 더합니다. 버전 15: 쓰이지 않는 `conversation_purposes` 표를 지웁니다. 버전 16: 만료 전달(`deliveries`)에 펌프 인계 표시(`expired_handed_at`) 열을 더합니다.
  - 버전 21: 웹 대화 기록 표(`web_messages`)를 지웁니다(행 포함). 버전 13·21 이전 코드로 되돌릴 때는 되돌리기 전 백업 복원이 필요합니다.
- 코드보다 새 버전의 DB는 쓰기 열기(데몬·`gc`·CLI 쓰기)가 `newer_schema`로 거부하고 파일을 건드리지 않습니다. 읽기 전용 열기(`status`·대시보드 등)는 그대로 됩니다.
- `apply` 결과에는 이 오류가 나오지 않습니다. `apply`가 코드를 되돌린 뒤 데몬이 안 뜨면 다음 순서로 복구합니다.
  1. `journalctl --user -u jabbu -n 50`에서 `daemon_fatal`의 `newer_schema`(DB 버전·코드 버전)를 확인합니다.
  2. 데몬이 꺼진 상태에서 그 코드가 만든 백업으로 `bun src/main.ts restore <백업 db 경로> --yes`를 실행합니다.

- **CLI 입력 오류**: 모든 CLI 명령은 모르는 옵션·값 없는 옵션·`--days -1`처럼 `-`로 시작하는 값을 `<명령>: <사유> (jabbu-pocket --help)` 한 줄과 종료 코드 2로 거부합니다(음수는 `--days=-1`).
  - `<명령> --help`(다른 인자 없이)는 usage를 stdout에 내고 종료 코드 0입니다. `skills rollback --help`처럼 하위 명령 뒤의 `--help`는 위처럼 2입니다.
  - `reload`는 데몬이 없으면 `reload: daemon not reachable (…)`와 종료 코드 1, `inject --text`가 비었거나 공백뿐이면 종료 코드 2입니다. `drain --timeout`은 숫자여야 합니다(빈 값 거부).
- **데몬 없을 때 `status`**: 토큰 파일을 읽지 않고 DB로 답하며, config.json이 없는 홈에서는 omp 버전을 `unknown`으로 보입니다. `jabbu.db`가 0바이트·손상·테이블 누락이면 원시 SQLiteError 대신 `ledger_unreadable` 보고를 냅니다([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)). `--json`도 같은 리포트를 JSON으로 냅니다(`jabbu-pocket gates`와 같은 게이트 이름).
- **붙잡아 둔 전달(`failed_ambiguous`)**: 보냈는지 알 수 없는 답은 자동으로 다시 보내지 않고 붙잡아 둡니다. 정리는 오너가 `jabbu-pocket deliveries list`로 보고 `ack`(도착함) 또는 `resend`(안 옴)로 한 건씩 합니다. 스레드 안내·24시간 뒤 `deliveries_ambiguous_stuck` 게이트·재시작 때 큐 제외는 [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)입니다.
  - `jabbu.db`가 없거나 전달 표가 아직 없는 홈(모니터 표만 있는 반쯤 만들어진 장부)에서는 세 명령이 원시 `no such table` 대신 `no ledger at …`·`… has no deliveries table yet (run the daemon once)` 한 줄과 종료 코드 1로 답합니다. 데몬의 첫 열기가 표를 만듭니다.
- **로그**: `~/.jabbu/logs/jabbu.log`(키=값 형식, 10MB씩 최대 5개 파일로 회전). 비밀 마스킹은 [보안 메모](#보안-메모)를 봅니다.
  - 로그 디렉터리에 쓸 수 없으면 데몬이 시작하지 않습니다(`log_dir_unwritable`). `jabbu.log`를 밖에서 지워도 다음 줄부터 새 파일에 이어 쓰고 보관 파일(`.1`~`.4`)은 둡니다.
- **로그 위생**: 반복되는 무의미한 `info` 줄은 세었다가 1시간마다 `log_summary window_s=… total=… <이벤트>=<개수> …` 한 줄로 냅니다. 접힌 줄의 채널·메시지 id는 남지 않고, 데몬이 종료될 때 남은 개수도 한 번 비웁니다.
  - 대상은 `inbound_dropped`의 `reason=bot_message`·`not_addressed`·`not_owner`·`peer_not_mentioned`·`edit_partial`·`subtype`(키 `inbound_dropped_<reason>`)과, 기동 뒤 첫 스윕에서 이미 닫혀 있던 게이트의 `gate_incident_resolved reason=closed_at_boot`(키 `gate_incident_resolved_closed_at_boot`)입니다. `warn`·`error`와 다른 이유의 drop은 한 줄씩 남습니다.
  - 또 1시간마다 `service_alive uptime_s=… origins=… busy=… pending=… dispatched=…`를 남깁니다. 한 시간 넘게 없으면 데몬이 죽었거나 막힌 것입니다(`grep service_alive ~/.jabbu/logs/jabbu.log`).
- **상태 저장**: `~/.jabbu/jabbu.db`(SQLite WAL), 대화별 omp 세션은 `~/.jabbu/sessions/`. 데몬은 단일 인스턴스 잠금(`jabbu.lock`)과 0600 유닉스 소켓(`jabbu.sock`)을 씁니다.
- **봇 전용 omp**: [봇 전용 omp](#봇-전용-omp-프로필과-업데이트-시험) 참고. 시작 때 omp 버전이 바뀌면 `omp_version_changed`를 남깁니다.
- **omp 업그레이드**: `ompExecutable`이 디렉터리·읽을 수 없는 파일이거나 `--version`에 `omp/<버전>`을 내지 않으면, omp를 띄울 때마다 `omp_executable_missing`으로 바로 실패하고 `doctor`·`gates`의 `omp_runtime`에도 같은 이름으로 나옵니다(업데이트 직후 5분 안 자가진단 DM은 [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
  - jabbu-pocket는 omp 패키지 내부 파일을 불러오지 않고 공개 stdio RPC 규약(`negotiate_protocol` v2)으로만 말해서 `dist/cli.js`든 `omp update`가 설치하는 단독 실행 파일이든 그대로 띄웁니다. v2를 내지 않는 omp는 `omp_rpc_unsupported`로 거부합니다.
  - 업그레이드 뒤에는 `bun run smoke-omp`로 호환성을 확인하세요(모델 비용 발생). 임시 세션 디렉터리에서 실제 omp로 RPC 계약과 채팅 명령(모델·thinking·compact·followup·queue·idle 해제·resume)을 돌립니다. 다른 omp는 `JABBU_OMP_EXECUTABLE=/경로/omp`로, 모델은 `JABBU_E2E_OMP_PROVIDER`·`JABBU_E2E_OMP_MODEL`로 고릅니다.
- ops-check 점검 항목 예시(`svc-jabbu.service`, `jabbu-status`, `jabbu-backup-age`, `jabbu-gates`)는 [`examples/ops-check-jabbu.json`](../examples/ops-check-jabbu.json)에 있습니다. `@BUN@`·`@REPO_DIR@`·`@HOME@`·`@HOST@`를 자기 값으로 바꿔 ops-check 설정의 `checks`에 합칩니다.

### 환경변수

운영자가 설정하는 `JABBU_*` 환경변수는 아래 네 개뿐입니다. 앞의 셋은 프로세스를 시작할 때 읽으므로 바꾸면 데몬을 다시 띄워야 합니다. 값은 `config.json`이 아니라 서비스 유닛의 `Environment=`나 명령 앞에 붙입니다.

| 이름 | 뜻 | 기본값 | 읽는 곳 |
| --- | --- | --- | --- |
| `JABBU_HOME` | 봇 홈 디렉터리. 절대경로이거나 `~`·`~/…`(홈 디렉터리로 풀림)여야 하고 상대경로는 `home_relative`로 거부됩니다 | `~/.jabbu` | `config.ts`의 `defaultHomeDir` |
| `JABBU_LOG_LEVEL` | 로그 최소 수준 `debug`·`info`·`warn`·`error`. 다른 값은 무시하고 기본을 씁니다 | `info` | `daemon/run.ts`, `log.ts` |
| `JABBU_SECRET_GUARD_FILES` | 비밀 색인에 더할 파일 목록(콜론으로 구분). 그 값도 마스킹합니다([보안 메모](#보안-메모)) | 없음 | `safety/secret-index.ts` |
| `JABBU_GITLEAKS` | 공개 변경 누출 검사가 쓸 gitleaks 실행 파일 경로 | PATH의 `gitleaks`, 없으면 `~/.local/bin/gitleaks` | `release/leak-check.ts` |

`JABBU_MONITOR_ID`는 설정값이 아니라 script 모니터를 실행할 때 코어가 그 프로세스에 넘기는 모니터 id입니다.

시험·개발 도구용 환경변수(`JABBU_OMP_EXECUTABLE`·`JABBU_E2E_OMP` 등)는 [CONTRIBUTING.md](../CONTRIBUTING.md)를 보세요.

### 봇 전용 omp: 프로필과 업데이트 시험

봇은 전역 omp(`ompExecutable`)를 씁니다. 데몬은 대화마다 omp 자식을 띄우고 유휴 시간이 지나면 내리므로 `omp update`로 전역 omp가 바뀌면 다음에 뜨는 자식부터 새 버전이 되고, 데몬 재시작은 필요 없습니다.

기본으로는 사람이 쓰는 에이전트 폴더(`~/.omp/agent`)도 함께 써서 사람·QA 세션과 봇이 같은 기억(mnemopi)·규칙을 씁니다. 아래 명령으로 omp 업데이트를 시험하고, 필요하면 봇 프로필(`ompProfile`, [설정 파일](install.md#5-설정-파일-jabbuconfigjson))로 떼어 냅니다.

- `jabbu-pocket omp trial [--executable <절대경로>]`: `--executable`(없으면 `ompExecutable`)의 omp를 봇과 같은 env(`ompProfile`, `model`)로 시험 실행합니다. 아무것도 바꾸거나 재시작하지 않고 세 단계를 돌립니다.
  - ① 런타임 점검(`--version`이 `omp/<버전>`).
  - ② 대화 턴과 같은 RPC 드라이버로 "정확히 OK 라고만 답해(다른 글자 없이)" 한 턴(120초)을 돌려 완료되고 답에 `OK`(또는 `네`)가 있는지 봅니다.
  - ③ `omp -p --no-title`로 같은 질문(120초). 종료 코드 0이고 답에 `OK`(또는 `네`)가 있으면 통과입니다.
  - 셋 다 통과하면 종료 코드 0이고, 하나라도 실패하면 실패한 단계와 출력 끝 20줄을 보이며 1입니다. ②·③은 omp가 공유 로그인(`agent.db`)을 읽는지도 확인합니다.
- `jabbu-pocket omp status`: 전역 omp 버전·`ompExecutable`·프로필 폴더, 마지막 sync 시각과 지금 sync하면 바뀔 파일 수, 그 omp가 봇 env로 `models --json`에 모델을 1개 이상 내는지(로그인 판독; 대상은 `ompExecutable`, `config.json`이 없으면 PATH의 `omp`)를 보여 줍니다. 마지막 점검이 실패하면(omp가 `agent.db` 스키마를 올린 경우 등) 종료 코드 1입니다. `jabbu-pocket doctor`의 `omp models` 줄도 `ompProfile`이 있으면 같은 env로 봅니다.
- `jabbu-pocket omp sync [--init]`: 사람 omp의 에이전트 폴더(`PI_CODING_AGENT_DIR`, 없으면 `~/.omp/agent`)를 봇 프로필 `~/.omp/profiles/<ompProfile>/agent`(0700)로 맞춥니다.
  - `RULES.md`·`extensions/`·`skills/`·`models.yml`·`mcp.json`은 미러입니다(원본에 없으면 지움, `*.bak*` 제외). 그 안의 symlink는 원본 기준 실제 경로를 가리키는 절대경로 링크가 됩니다(깨진 링크는 `warn` 한 줄 뒤 건너뜀). `config.yml`은 `~/.omp/agent`·`<HOME>/.omp/agent` 경로를 프로필 폴더로 바꿔 씁니다.
  - 로그인 `agent.db`(`-shm`·`-wal`)는 복사하지 않고 원본을 가리키는 symlink로 둡니다(OAuth 갱신 토큰을 두 사본이 따로 갱신하지 않게).
  - `managed-skills/`는 원본에만 있는 스킬을 더하고, 원본 `SKILL.md`가 다르고 더 새것이면 프로필 쪽 `SKILL.md`를 그 스킬의 `revisions/`에 보존한 뒤 덮습니다. 원본이 다르고 더 오래됐으면 덮지 않고 경고를 남기며, 봇이 만든 스킬은 지우지 않습니다.
  - `--init`이면 managed-skills를 원본과 같게 맞추고, 프로필에 기억이 없을 때 한 번만 `memories/mnemopi`(본 DB와 `banks/`)를 `VACUUM INTO`로 복사합니다. 세션·캐시·`history.db`·`models.db`·백업은 옮기지 않습니다.
  - 바뀐 항목마다 한 줄을 내고, 마지막 줄은 `omp_profile_sync changed=<n>`입니다. 시각은 `<홈>/omp/last-sync`에 남습니다.
- `jabbu-pocket omp update [--target <절대경로>] [--dry-run] [--rollback]`: `ompExecutable`(심볼릭 링크여야 함)을 후보 omp로 바꿉니다. `--target`이 없으면 PATH의 omp가 후보입니다. 순서는 다음과 같습니다.
  - ① 현재 설치점·링크 타깃·버전을 `<홈>/omp-update.json`(0600)에 기록합니다.
  - ② 후보를 `omp trial`로 먼저 검증합니다(실패하면 교체 없이 끝).
  - ③ 링크를 후보로 원자적 교체합니다(예측할 수 없는 임시 이름으로 링크를 만들어 rename).
  - ④ 설치점을 짧게 확인합니다(런타임 점검·`--version`). 실패하면 링크를 즉시 직전 타깃으로 되돌리고 원복 성패까지 보고합니다.
  - `--dry-run`은 아무 파일도 바꾸지 않고 현재·후보 경로와 버전, 수행할 단계만 보입니다. `--rollback`은 저장된 스냅샷의 직전 타깃으로 수동 원복하고 스냅샷을 지웁니다(읽을 스냅샷이 없으면 종료 코드 1).
  - 링크가 이미 후보를 가리키면 교체 없이 trial만 돌립니다. 종료 코드는 0 성공, 1 실패, 2 사용법 오류입니다.
- `jabbu-pocket apply`는 `ompProfile`이 있으면 drain 전에 sync를 돌려 영수증 `omp_sync` 단계에 `changed=<n>`을 남깁니다. sync가 실패하면 drain·재시작 없이 멈춥니다(돌고 있는 봇은 그대로).
- 데몬은 기동마다 `ompExecutable --version`의 출력을 `<홈>/omp-version`(0600)에 기록합니다. 이전 기동이 기록한 값과 다르면 `omp_version_changed`(from·to) 경고를 한 번 남깁니다. 전역 `omp update`가 다음 기동에 닿았다는 신호이니, 그때 `jabbu-pocket omp trial`을 돌려 보세요.

처음 프로필을 쓰는 절차:

```sh
# config.json에 "ompProfile": "jabbu" 추가(재시작 전까지 돌고 있는 봇에는 반영되지 않음)
jabbu-pocket omp sync --init                # 프로필 폴더 채우기(기억은 이때 한 번만 복사)
jabbu-pocket omp trial                      # 시험 실행 세 단계
jabbu-pocket apply                          # sync → drain → 재시작
```

심볼릭 링크 설치라면 위의 `jabbu-pocket omp update [--target <절대경로>]`가 스냅샷 저장·trial·교체·설치점 확인을 처리하고 확인이 실패하면 즉시 직전 타깃으로 되돌리므로 대부분 수동 복원이 필요 없습니다. 심볼릭 링크 설치가 아니면 전역 omp를 되돌립니다.

전역 omp(`omp update`, npm)는 `~/.bun/bin/omp`를 미리 백업해 두면(심링크면 링크, 단독 실행 파일이면 파일 사본) 되돌릴 수 있습니다. 1과 2는 설치 형태에 맞는 하나만, 3은 공통입니다.

1. 단독 실행 파일이었다면 백업 파일을 복원합니다.
2. 링크 설치였다면 `bun install -g --no-cache --minimum-release-age=0 @oh-my-pi/pi-coding-agent@<v> @oh-my-pi/pi-natives@<n> @oh-my-pi/pi-natives-linux-arm64@<n>`(전역 `package.json`에 적힌 이전 버전)을 실행합니다.
3. 그 뒤 `jabbu-pocket omp trial`로 확인합니다.

전역 omp가 아니라 다른 실행 파일을 시험하려면 `jabbu-pocket omp trial --executable <절대경로>`입니다. herdr 워커, agy 드라이버는 이 설정을 쓰지 않습니다.

## 동결(킬스위치)

`jabbu-pocket freeze --reason "…"`는 `~/.jabbu/FROZEN`(JSON: `since`, `reason`, `by`, 0600)을 씁니다. 데몬은 이 파일을 2초 안에 다시 읽어 반영하므로 재시작이 필요 없습니다. 동결 중에는:

- `jabbu_dispatch`가 모든 모드(원격 포함)에서 "동결 중" 오류를 돌려주고 아무 명령도 실행하지 않습니다.
- 모니터가 발사되지 않습니다.
  - 시각이 된 발사는 `skipped` 이벤트(사유 `frozen`)로만 남고 커서가 앞으로 가므로 해제해도 몰아서 쏘지 않습니다. 해제 전에 이미 큐에 있던 이벤트도 `skipped`(`error=frozen`)가 되고 script 점검은 실행되지 않습니다.
  - 시각이 된 한 번짜리 `at` 모니터는 꺼지지 않고 기다렸다가(`monitor_at_held_frozen`, 동결마다 한 번) 해제 뒤 한 번 발사됩니다. 데몬이 동결 중 계속 떠 있으면 24시간이 지나도 그렇고, 동결 중 재시작돼 보류 기록이 사라진 채 24시간이 지났을 때만 `catchup_age`로 건너뛰고 꺼집니다.
  - `monitors test`는 동결 중에도 수동 이벤트를 만들지만 출력에 `"frozen":true`가 붙고, 데몬은 그 이벤트를 `skipped`로 처리합니다.
- 새 작업 레인 시작이 거부되고(`lane_refused_frozen`), 실행 중인 레인에는 not-done 판정 뒤의 자동 재프롬프트를 보내지 않습니다(`lane_send_held_frozen`).
  - 레인이 동결 중에 스스로 완료를 주장하면 판정은 그 도구 응답으로만 돌아가고, 레인은 not-done 그대로 다음 주장을 기다립니다. 코어가 미뤄 둔 완료 주장 재판정(검증을 못 끝내 5분 뒤 다시 보는 것)은 동결 동안 하지 않습니다.
  - 재판정 도중(검증·무결성 승인 대기 중) 동결되면 not-done을 확정하지 않은 채(`lane_verdict_held_frozen`) 주장을 남겨 둡니다. 해제 뒤 첫 점검에서 다시 판정해 not-done이면 그때 재프롬프트합니다.
  - [TASK] 스윕은 에이전트에게 정체 리마인더를 보내지 않습니다(`task_remind_frozen`은 동결마다 task당 한 번; 해제 뒤에도 정체면 그때 전송).
  - `!distill`로 시작한 [스킬 리뷰](monitors.md#스킬-리뷰)도 동결 중에는 돌리지 않습니다(`skill_review_skipped_frozen`).
- 레인 점검(tick)의 자율 부수효과도 멈춥니다. 해제 뒤 첫 점검이 밀린 것을 처리합니다.
  - 예약 시작 카드·만료 알림, PR 추적 폴링·게시, 레인 밖에서 이미 머지된 레인의 정리(worktree·브랜치 삭제), 죽은 `lanes attach` 회수.
- 이미 장부에 `pending`으로 들어온 자율 행은 턴을 돌지 않고 `pending`으로 남습니다.
  - 자율 행은 피어 봇 멘션, `monitor/` 오리진의 행, 레인 자동 지시, `jabbu-pocket inject`로 넣은 글 가운데 `[자동 후속]`으로 시작하는 것입니다.
  - 오너 메시지는 같은 대화에서 그 뒤에 와도 바로 돕니다. 피어 멘션은 기록만 되어 ⏳ 상태 글이 올라가지 않고, 오너의 `!stop`도 이 행을 취소하지 않습니다.
  - 해제하면 첫 스윕이 보류된 행을 순서대로 처리합니다.
- **백그라운드 대기 표시**: 긴 일을 분리 실행하고 턴을 끝낸 일반 대화 스레드는 `followup arm`으로 대기 행(`jabbu.db`의 `followups`, `(thread_ref, id)` 여러 행)을 둡니다.
  - 그 스레드는 턴이 끝나면 `[done]` 대신 `[waiting]`이 되고, 열린 행이 0개가 될 때만 `[done]`이 됩니다.
  - 행은 `inject --followup-id <id>`의 접수 시점, `followup disarm <id>`, 그 스레드의 `/new`·`!stop`, TTL 만료 중 하나로 닫힙니다.
  - 만료하면 그 스레드에 `⚠️ <label> 자동 후속이 <N>분 안에 안 왔습니다` 한 줄이 한 번만 올라가고(재스윕·재시작에도 한 번) 열린 행이 없으면 `[done]`이 됩니다.
  - `[waiting]` 중 오너 글은 `[working]`을 거쳐 턴 끝에 다시 `[waiting]`입니다. 레인·`[TASK]`가 가진 스레드는 그쪽 표시가 우선이며, 마지막 `[TASK]`가 닫혀도 열린 대기 행이 있으면 `[done]`으로 덮지 않고 `[waiting]`을 둡니다.
  - 작업 스크립트는 단계마다 `notify`로 진행 줄을 올릴 수 있습니다(모델 호출 없음).
- 백그라운드 일이 끝나 끼워 넣은 `[자동 후속]` 글은 그 대화의 턴이 돌고 있어도 합류하지 않고 해제까지 기다립니다. 재시작으로 끊겨 이어 가는 턴도 같습니다(`🧪 inject` 표시 글은 그대로 올라와 무엇이 기다리는지 보입니다). 접두 없이 손으로 끼워 넣은 글과 오너가 직접 친 글은 계속 돕니다.
- 오너 메시지에 답하는 대화 턴은 계속 동작합니다. 오너가 봇과 대화하며 원인을 묻고 풀 수 있습니다. 채팅 명령은 없고, 해제는 `jabbu-pocket unfreeze`뿐입니다.
- `frozen` 게이트가 열려 있어(`jabbu-pocket gates` exit 1, 5분 안에 `🚨 [자가진단]` DM) 잊고 지나치지 않습니다. `status`/`!status`에는 `FROZEN · <since> · <by> · <reason>` 줄이 나옵니다([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
- `FROZEN`이 디렉터리면 `jabbu-pocket freeze`는 `FROZEN is not a regular file; run jabbu-pocket unfreeze first`로 실패하고(동결은 유지), `jabbu-pocket unfreeze`는 디렉터리째 지웁니다. 해제가 실패하면 `unfrozen-at`은 이전 값으로 돌아갑니다.

## 재시작과 drain

코드·설정 변경은 `jabbu-pocket apply` 한 줄로 반영합니다. drain으로 진행 중인 턴을 기다려 재시작하고 단계마다 영수증을 남깁니다.

```sh
cd ~/opt/jabbu && bun src/main.ts apply --merged-at <머지 시각 ISO> [--timeout 60]
# 봇과 대화하는 세션(턴 안)에서는 턴이 끝나야 drain이 끝나므로 분리 실행합니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/ch/<채널ID> --report-thread <요청 메시지 ID>
# Discord에서 받은 요청이면 Discord origin과 메시지 ID(snowflake)를 줍니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/dm/<DM ID> --report-thread <메시지 ID>
```

1. **사전 검증** — 아래를 모두 만족해야 진행합니다.
   - 이 체크아웃의 현재 브랜치가 `main`이고 `HEAD == main`입니다.
   - `git status --porcelain -- src`가 비어 있습니다.
   - `systemctl --user is-active <유닛>`(4단계)이 0입니다(user bus가 없어도 어긋남).
   - `bun`을 찾을 수 있습니다(PATH 앞에 `~/.local/bin`, `~/.bun/bin`을 붙여 systemd user PATH에서도 찾음).

   하나라도 어긋나면 변경 없이 SKIP(종료 코드 3)입니다. `--merged-at`을 주면 데몬 `ActiveEnterTimestamp`가 그보다 뒤일 때 이미 반영으로 보고 성공(0)입니다.
2. **백업** — `jabbu-pocket backup`과 같은 스냅샷에 더해 `config.json`을 `config.json.bak-<stamp>-apply`(0600)로 영수증용 복사합니다(롤백 대상 아님).
   - 방금 만든 DB 스냅샷 사본을 임시 디렉터리에서 이 코드로 열어 봅니다(스키마 이행 포함). 열지 못하면 `this code cannot open the ledger snapshot: …`으로 실패(1)하고 drain·재시작 없이 옛 데몬이 그대로 돕니다.
   - config가 가장 최근 `*-apply` 사본과 바이트까지 같으면 새로 만들지 않고 그 경로를 영수증 `configBackup`에 적으며, 새로 만들면 `*-apply` 사본을 최신 10개만 남깁니다. 손으로 만든 다른 `bak` 이름은 건드리지 않고 `config.json.bak-<라벨>` 사본은 보존 규칙이 없어 루트에 쌓이니 `archive/<날짜>-hygiene/` 같은 곳에 MANIFEST(라벨·날짜·이유)와 함께 주기적으로 옮기세요.
3. **drain** — `drain --wait`와 같은 경로입니다(`--timeout` 분, 기본 60).
   - `--cut-after <분>`(기본 5)까지 턴이 남으면 끊고 재시작합니다. 끊긴 턴은 `<홈>/restart-cut.json`에 남겨 새 프로세스가 한 번씩 잇습니다.
   - `--cut-after 0`이면 끊지 않아 시간 초과·소켓 불통은 재시작 없이 실패(1)로 끝나고 시간 초과는 drain을 풉니다.
   - **3b. 의존성** — 재시작 전에 `package.json`·`bun.lock`의 sha256을 설치 마커 `node_modules/.jabbu-deps`와 비교합니다.
     - 다르거나 마커가 없으면 마커를 지우고 `bun install --frozen-lockfile`(5분 상한)을 돌려 성공했을 때만 마커를 새로 씁니다.
     - 같은 체크아웃의 설치본은 `<git dir>/jabbu-install.lock`으로 한 번에 하나만 설치하며 먼저 끝난 설치본이 설치했으면 건너뜁니다.
     - 영수증 `deps` 단계는 설치했거나 실패했을 때만 남고, 실패하면 drain을 풀고 재시작 없이 실패(1)로 끝나며 출력 끝 20줄과 손으로 할 명령을 남깁니다.
4. **재시작** — `systemctl --user restart <유닛>`이며 유닛은 활성 `jabbu*.service` 중 ExecStart가 이 체크아웃의 `src/main.ts daemon`이고 `JABBU_HOME`(없으면 `~/.jabbu`)이 이 홈인 것입니다(못 찾으면 `jabbu`). 1단계 `is-active`도 이 유닛입니다.
5. **준비 대기** — 최대 2분 기다리며, IPC `status`가 응답하고 `jabbu.lock`의 `startedAt`이 재시작 요청 시각보다 뒤인 새 프로세스일 때만 통과합니다.
6. **기록** — `collectGates` 결과와 `doctor` 요약을 영수증에 적고, 열린 게이트·doctor 실패는 보고만 하고 되돌리지 않습니다.
7. **실패 시 롤백** — 재시작 단계 이후 실패하면 `config.json.last-good`에서 `config.json`을 복원하고 한 번 더 재시작합니다.
   - `config.json.last-good`(0600 사본)은 데몬이 `daemon_ready`를 찍은 직후·재시작 필요 필드 없이 `reload`가 전부 적용된 직후·apply가 새 데몬 준비를 확인한 뒤에 원자적으로 남깁니다.
     - 데몬은 검증한 내용만 기록하며, 부팅 때는 `loadConfig` 직전에 읽은 텍스트가 기준이라 그사이 파일이 바뀌었거나(`config_changed_since_boot`) 그 텍스트를 읽지 못했거나(`config_unreadable`) `restart_required`가 있으면 `last_good_config_skipped`만 남깁니다.
   - last-good이 없으면 영수증에 "복원할 정상 config 없음"을 적고 config는 건드리지 않습니다.
   - 새 데몬을 확인하지 못하고 끝나면(재시작·롤백 재시작 실패) IPC `drain_cancel`을 시도해 결과를 영수증에 남깁니다.
   - 롤백 재시작이 성공하면 코드는 두고 영수증에 되돌릴 기준(`head.last-good`이 있으면 그 커밋, 없으면 reflog `HEAD@{1}`)과 되돌리기 명령을 적습니다.
     - 되돌리기 명령은 `git diff --cached --quiet && git read-tree -m -u HEAD <이전> && git commit`입니다. merge 커밋이 있어도 트리째 복원하되 무관한 로컬 수정·미추적 파일은 보존하고, staged 변경이 있으면 실행하지 않습니다.
   - **롤백 재시작도 실패하면 코드를 한 번 되돌립니다**(`code_rollback` 단계). 조건:
     - `<홈>/head.last-good`(0600)이 있습니다. 6단계까지 통과하고 doctor 종료 코드가 0이며 `omp_runtime`·`turns_failing` 게이트가 닫힌 apply만 재시작 때 로드한 커밋을 원자적으로 쓰고, 데몬 기동 때는 쓰지 않습니다.
     - 그 커밋이 지금 HEAD와 다르며 그 조상입니다.
     - 브랜치가 `main`이고 staged 변경·추적 파일 미커밋 변경(루트 포함)이 없습니다.

     모두 만족할 때만 config `apply.codeRollback`대로 되돌리고 하나라도 안 맞으면 롤백 단계 detail에 `code rollback skipped: <이유>`를 남기고 코드는 둡니다.
     - 기본 `detach`: main을 건드리지 않습니다. `<git dir>/jabbu-code-rollback.json`(journal `{lastGood, head, stamp, home}`, `git rev-parse --absolute-git-dir` 아래라 같은 체크아웃의 모든 홈이 봄)을 먼저 쓴 뒤 `git checkout --detach <last-good>`을 합니다. checkout이 실패하면 journal을 지우고 drain을 풀고 끝나며 `autoland.hold`는 안 씁니다.
     - `off`: 되돌리지 않고 `code rollback skipped: apply.codeRollback=off` 한 줄과 되돌리기 명령만 남깁니다.
     - `push`: 위 되돌리기 명령(`git read-tree …`)처럼 `revert(apply): <stamp> 기동 실패로 <last-good 7자> 트리로 복원` 커밋(본문에 되돌린 범위와 영수증 경로)을 main에 만들고 `git push origin main`을 한 번 합니다(push 실패는 기록만 하고 계속).
   - 코드를 되돌린 뒤 그 트리의 의존성이 설치 마커와 다르면 3b단계처럼 `bun install --frozen-lockfile`을 돌리며, 실패하면 재시작 없이 drain을 풀고 출력 끝 20줄과 손으로 할 명령을 남깁니다.
   - 한 번 더 재시작해 준비·채팅 연결을 확인합니다. 성공하면 8단계처럼 다른 설치본도 되돌린 코드로 재시작하고(그 apply는 코드를 되돌리지 않음), 그래도 안 뜨면 추가 롤백 없이 drain을 풀고 끝냅니다.
   - 코드를 되돌리면 `<홈>/autoland.hold`(사유·시각)가 생깁니다. `[TASK]`·작업 레인 자동 머지가 건너뛰며(`task_autoland_held` 로그, 카드에 `자동 머지 안 함: autoland.hold: …`) 오너의 `머지해`·`머지`는 막지 않습니다. 다음 성공한 apply가 지웁니다.
   - 보고 inject에는 `코드 롤백함: main에 revert 커밋 <sha>, 원인 수정 뒤 다시 머지`가 붙습니다(`detach`면 `코드 롤백함: <sha>로 detached checkout(main 그대로)…`). `--no-code-rollback`은 설정과 무관하게 `off`와 같습니다. 종료 코드는 늘 1이며 쓴 방식은 영수증 `codeRollback`과 `preflight` 단계 detail(`codeRollback=<방식>`)에 남습니다.
   - **journal이 있을 때 사전 검증** — HEAD가 detached이고 journal의 `lastGood`이면 통과합니다(다른 설치본·재시도 포함). 이렇게 통과한 apply는 `head.last-good`을 쓰지 않고 journal·`autoland.hold`도 지우지 않습니다.
     - 브랜치가 `main`이고 HEAD가 journal의 `head`(원인 커밋) 그대로면 `원인 커밋 <7자>가 아직 HEAD`로 SKIP(3)입니다. 고친 커밋을 받은 뒤 apply하고, 환경만 고쳤으면 `apply --clear-rollback`을 씁니다.
     - main이 원인 커밋을 지났으면 정상 apply 뒤 `last_good` 단계에서 journal과 hold를 지웁니다. 그 밖의 HEAD(다른 브랜치, 다른 detached 커밋)는 추측 없이 SKIP합니다.
     - `--clear-rollback`은 journal을 먼저 지우고 보통 검사를 돕니다. journal이 있는 동안 `jabbu-pocket doctor`는 `warn code rollback: <last-good 7자>로 되돌린 상태(원인 <7자>, apply <stamp>), 복귀: …`를 냅니다.
   - **`--allow-detached`** — journal 없이 사람이 고른 detached 커밋을 반영합니다(손 롤백). 다른 설치본에도 넘어가고 `head.last-good`을 쓰지 않으며 `autoland.hold`도 지우지 않습니다.
   - **7b. 현황판** — 성공(6단계 기록 뒤)·이미 반영(1단계 판정 직후) 모두, 현황판 유닛이 데몬보다 먼저 떠 있었으면 `systemctl --user restart <그 유닛>`으로 다시 띄웁니다. 현황판은 별도 프로세스라 데몬만 재시작하면 옛 코드(예: 뒤에 머지된 게이트)로 계속 그립니다. 현황판 유닛은 4단계와 같게 찾되 ExecStart가 `src/main.ts dashboard`인 것입니다. 결과는 영수증 `dashboard` 단계에 `restarted <유닛>`·`skipped: <이유>`(현황판 없음, `dashboard newer` 등)·`failed: <이유>`로 남고, 재시작이 실패해도 apply 상태·종료 코드는 그대로입니다.
     - 기다린 apply의 영수증을 그대로 쓰는 `prior_apply` 경로는 앞선 apply가 했으므로 건너뜁니다.
8. **다른 설치본** — 이 설치본이 성공(이미 반영 포함)으로 끝나면 같은 체크아웃으로 도는 다른 활성 설치본(`units render --instance`로 만든 `jabbu-<이름>`)마다 1~7단계를 그 홈·유닛으로 차례로 돌립니다.
   - 같은 `--timeout`·`--merged-at`·stamp를 쓰며 보고 inject는 없습니다. 영수증은 각 홈의 `logs/`에 남고 결과는 이 영수증 `peers` 단계에 `<유닛>=<상태>(<영수증>)`로 적히며, 하나라도 성공·이미 반영이 아니면 전체가 실패(1)입니다.
9. **영수증** — `~/.jabbu/logs/apply-<stamp>.json`에 단계별 `name`·`ok`·`detail`·`ms`, 게이트·doctor 요약, 이전 HEAD, 백업 경로를 남깁니다(0600). 보존 규칙이 없어 쌓이니 최근 N개(예: 30개)만 남기고 주기적 삭제를 권합니다.
   - `--report-origin`(+`--report-thread`)을 주면 성공·실패·SKIP 모두 데몬 IPC `notify`로 결과 한 줄을 그 스레드에 봇 글로 남기고 모델 턴은 열지 않습니다.
     - origin은 `discord/ch/<ID>`·`discord/dm/<ID>`(스레드 origin 불가), 스레드는 메시지 ID(17~20자리 snowflake)입니다.
     - 결과 줄은 `✅ 재시작 완료 · <head 7자리> · gates 이상 없음` 또는 `⚠️ 재시작 <상태> · <실패 단계: 이유>`이고 영수증 경로를 포함합니다.
   - 반영이 실패했으면(`ok`·`already_applied`가 아님) 그 줄 뒤 `[자동 후속] apply 결과 … 영수증 경로`를 그 스레드에 오너 메시지로 넣어 원인을 읽는 턴을 엽니다(결과 줄이 실패해도 넣음). 두 요청 결과는 영수증 `report`에 기록하고 실패해도 종료 코드는 그대로입니다.
   - 데몬 소켓이 연결을 받지 않으면(`Failed to connect`·ECONNREFUSED·ENOENT — 다른 apply·수동 재시작으로 잠깐 내려간 때) 요청마다 5초 간격으로 최대 6번 시도합니다. 데몬이 응답한 거절(`ok:false`)은 재시도하지 않습니다(`notify`는 같은 stamp를 한 번만 올림). 시도 횟수는 `report.detail`의 `attempts=N`입니다.
   - `--report-plain`을 함께 주면(`!restart`가 씀) 실패해도 턴을 열지 않고 결과 줄만 남깁니다(모델이 죽었어도 보고는 받음).

- **한 번에 하나** — 같은 홈의 apply는 `<홈>/apply.lock`(`{pid, stamp, startedAt}`, 다 쓴 임시 파일을 `link`로 걸어 반쯤 쓴 락이 없음)을 잡고 1단계부터 돕니다.
  - 다른 apply가 쥐고 있으면 `wait_apply` 단계로 기다리고 drain·재시작은 하지 않습니다. 상한은 `--timeout` 분 + 2분이고, 넘기면 변경 없이 `failed` `apply <stamp> still running after N min`입니다.
  - 락을 얻으면 1단계 뒤 기다린 apply의 영수증을 보고(`prior_apply` 단계), 끝나 있고 성공·이미 반영이며 `head`가 지금 HEAD와 같으면 재시작·다른 설치본 없이 `already_applied`(`applied by apply-<stamp>`)로 끝냅니다.
  - 그 apply가 실패(다른 설치본 실패 포함)했거나 HEAD가 다르거나 영수증을 못 읽으면 2단계부터 다시 돕니다.
  - 주인 프로세스가 죽었거나 JSON이 깨진 락은 기다리지 않고 회수합니다(`stale lock <stamp> taken over`, 동시에 회수해도 주인은 하나).
  - 락은 마지막 영수증(보고 inject 결과 포함)을 쓴 뒤 풀어 기다리던 apply는 늘 완결된 영수증을 읽으며, 다른 설치본은 각자 홈의 락을 씁니다.
- `--detach`: 같은 인자로 `systemd-run --user --collect --unit=jabbu-apply-<stamp>`를 띄우고 유닛 이름과 영수증 예정 경로(`apply_detached unit=… receipt=…`)를 출력한 뒤 끝납니다(PATH·`JABBU_HOME`을 유닛에 넘김). 영수증이 안 생기거나 `--report-origin` 보고가 안 오면 `journalctl --user -u jabbu-apply-<stamp>`를 보세요.
- `--stamp YYYYMMDD-HHMMSS`: 영수증·백업 이름의 stamp를 고정하며 `--detach`가 자식 유닛에 자기 stamp를 넘길 때 쓰고 직접 줄 일은 드뭅니다(형식이 다르면 사용법 오류 2).
- 종료 코드: 0 성공·이미 반영, 1 실패(롤백 수행), 2 사용법 오류, 3 사전 검증 SKIP. `--json`은 영수증 JSON 한 줄만 냅니다.
- 반영 전 코드 머지·승인은 `apply`의 일이 아니며, 같은 날 변경이 여럿이면 머지를 모아 한 번에 반영하세요(재시작마다 살아 있던 세션의 캐시가 다시 쓰임).
- **묶음 apply 타이머(선택)** — 모아 반영을 자동화하려면 systemd user 타이머(`OnCalendar` 등)로 `apply`를 예약하고, 마지막 반영 시각을 상태 파일(예: `<홈>/apply-state.json`)에 적어 `--merged-at`으로 넘깁니다.
  - 새로 반영한 것이 없으면 데몬 `ActiveEnterTimestamp`가 그 값보다 뒤라 1단계가 "이미 반영" 성공(0)으로 끝나 재시작이 없습니다(마지막 반영 커밋은 영수증의 `head`).

`apply` 없이 손으로 하려면 아래처럼 drain 뒤 재시작하되 봇과 대화하는 세션이면 답이 먼저 나가도록 지연 실행합니다.

```sh
systemd-run --user --on-active=90 --unit=jabbu-restart \
  bash -lc 'cd ~/opt/jabbu && bun src/main.ts drain --wait --timeout 60 && systemctl --user restart jabbu'
```

- `drain`은 데몬 메모리에만 걸리고(재시작하면 풀림) 걸린 동안 새 턴 시작·끼워 넣기·명령 실행·모니터 발사·스킬 리뷰를 하지 않습니다.
  - 그동안 온 메시지는 👀만 달리고 `pending`으로 기록돼 재시작한 데몬이 시작하자마자 처리합니다. `!` 명령(`!status` 제외)도 같은 길로 기록되며 응답 `재시작 준비 중이라 재시작 뒤에 처리합니다. 다시 보내지 않아도 됩니다.`가 바로 옵니다.
- 진행 중 턴·실행 중 호스트 도구(승인 대기·업로드·dispatch)·대기 중 승인이 모두 0이면 `drain --wait`가 0으로 끝납니다. 시간 초과(기본 60분)면 drain을 풀고 1로 끝나므로 위 명령은 재시작하지 않습니다.
  - `drain --cancel`로 풀면 쌓인 pending 메시지를 바로 처리합니다. drain 중에는 멈춘 대기 메시지 재시도 스윕도 쉬어 일부러 붙잡아 둔 메시지가 자가보고로 잘못 알려지지 않습니다.
  - drain 중 `작업: …` 레인 요청은 시작하지 않고 '재시작이 끝난 뒤 같은 메시지를 다시 보내 주세요'로 답하고 `jabbu-pocket status`·`!status`에 `재시작 대기(drain) 중 · 진행 턴 N · 호스트 도구 N · 승인 대기 N`이 보입니다.
- **재시작 알림**: drain을 걸면 진행 중이거나 최근 30분 안 오너 메시지가 있던 대화(최대 10곳)의 마지막 스레드에 `🔄 jabbu를 곧 재시작합니다…`를 올리고 목록을 `~/.jabbu/restart-notice.json`에 남깁니다.
  - 재시작한 데몬은 기동하자마자 같은 스레드에 `✅ … 다시 연결됐습니다`를 올리고 파일을 지웁니다. 취소·시간 초과로 drain이 풀리면 `↩️ … 재시작이 취소됐습니다`를 올립니다.
  - 3시간 넘게 지난 파일은 알림 없이 버립니다(`restart_notice_dropped`). drain 없이 재시작하면 알림이 없으며, 알림은 장부에 남지 않는 최선 노력 게시이고 config `restartNotice: false`로 끕니다.
- SIGTERM을 받으면 진행 중 턴이 끝나기를 최대 20초 기다린 뒤 omp 자식을 내리며, 그사이 끝난 턴의 답은 기록돼 다음 기동에서 전달됩니다.
- 재시작 중 끊긴 턴(drain 없이 재시작했거나 프로세스가 죽은 경우)은 세션 기록으로 답을 복구하고 못 하면 "다시 보내 주세요" 알림을 한 번 보내며 같은 요청은 자동 재실행하지 않습니다. 전달 중이던 답은 재전송 머리말을 붙여 재전송합니다.
- 데몬이 SIGKILL·OOM·전원 차단으로 비정상 종료하면 omp 자식(대화·레인·모니터·`[TASK]` 워커 턴)과 그 후손이 남습니다.
  - 다음 데몬 시작 때 SIGTERM을 받고 30초 뒤에도 살아 있으면 1분 주기 점검에서 SIGKILL을 받습니다.
  - 대상은 부모 관계가 아니라 데몬이 봇 RPC 자식 env에 심는 `OMP_HOST_HOME`(홈 실경로) 표지로 가려내므로 다른 설치본의 omp·사람이 띄운 omp·agy 자식·이 기능 이전에 띄운 omp는 건드리지 않습니다.
  - 정리되면 로그 `orphan_reaped`에 대상 수와 신호를 보낸 pid·시작 시각이 남고 아직 남아 있으면(데몬이 죽은 채여도) `doctor`가 `warn orphan omp`로 알립니다.

## 새 버전 받기와 되돌리기

**새 버전 받기** — `jb update`(= `jabbu-pocket update`) 한 줄로, 원격 main에서 닿는 가장 새 안정 릴리즈 태그(`vX.Y.Z`)로 이 체크아웃의 로컬 main을 fast-forward하고 의존성을 설치한 뒤 새 코드의 `apply`를 자식 프로세스로 돌리며, 종료 코드는 그 `apply`의 것입니다.

```sh
cd ~/opt/jabbu && jb update
jb update --tag v0.2.3          # 특정 릴리즈로(프리릴리즈 태그도 지정하면 됩니다)
jb update --no-restart          # fast-forward와 의존성 설치까지만. 재시작하지 않음(systemd 없는 호스트는 위 수동 절차로 재기동)
jb update --detach --timeout 60 # 봇 대화 안에서: apply를 분리 실행(출력에 started)
jb update --json                # stdout에 JSON 하나(result·apply·rc·fromTag·toTag …)
```

`apply`에 넘기는 인자: `--detach`·`--timeout`·`--cut-after`·`--merged-at`·`--stamp`·`--no-code-rollback`·`--report-origin`·`--report-thread`·`--report-plain`.

체크아웃을 바꾸기 전 다음을 확인하고, 하나라도 어긋나면 변경 없이 이유 한 줄과 종료 코드 3으로 멈춥니다.

- `apply.lock`을 쥔 apply가 없습니다.
- tracked 파일(`docs/` 포함)에 미커밋 변경이 없습니다.
- main 브랜치 위에 있습니다(코드 롤백 상태면 아래).
- 로컬 main이 대상 태그의 조상입니다(갈라졌거나 현재보다 오래된 태그면 거부).

그 밖의 결과:

- 이미 그 릴리즈면 `이미 최신`으로 끝납니다. 없는 태그·원격에 안정 태그 없음·fetch 실패는 종료 코드 1, 잘못된 인자는 2입니다.
- 코드 롤백 상태(`jabbu-code-rollback.json`)에서는 대상이 롤백 원인 커밋이면 거부하고, 더 새 릴리즈면 main으로 돌아가 fast-forward하며 다음 `apply`가 롤백 기록을 지웁니다.

**되돌리기** — 새 버전이 안 뜨면 apply가 config를, 그래도 안 되면 `apply.codeRollback`(기본 `detach`)대로 직전에 검증된 커밋(`head.last-good`)을 detached로 checkout해 되돌려 띄웁니다. main 이력이 그대로라 다음 `jb update`가 깨지지 않습니다. 그 상태에서 `jabbu-pocket doctor`가 복귀 방법을 알려 줍니다. 직접 할 방법은 세 가지입니다.

- 고친 릴리즈가 나오면 위 "새 버전 받기"(`jb update`)를 합니다.
- 같은 버전을 환경만 고쳐 다시 올릴 때: `git checkout main && bun src/main.ts apply --clear-rollback`.
- 손으로 이전 릴리스로 내리려면:

```sh
git checkout --detach <이전 릴리스 커밋> && bun src/main.ts apply --allow-detached
```

봇이 직접 머지하는 오너 저장소는 config에 `"apply": {"codeRollback": "push"}`를 두어 revert 커밋을 main에 남기고 push합니다(설정 표의 `apply` 참고).

## 재시작 없이 설정 반영

`config.json`을 저장하거나(파일 감시) `bun src/main.ts reload`·`kill -HUP <데몬 pid>`를 보내면 데몬이 `config.json`을 다시 읽어 결과를 `config_reloaded changed=… restart_required=… cli=…` 한 줄로 CLI 출력과 로그에 남깁니다.

- **바로 반영(`changed`)**: `idStart`, `dispatchPool`, `dispatchHosts`, `recordsRepo`, `workerOmpArgs`, `workerAgy`, `agyAccounts`, `herdrBoard`, `taskAutoLand`, `lanes`, `restartNotice`, `recallEnabled`, `peerHopLimit`, `peerSilenceAlert`, `hostTools`, `wikiNotes`, `costCap`, `turnTimeouts`, `coldResumeRotateTokens`, `quotaGate`, `morningBrief`, `routines`, `council`, `channels.discord.guildIds`·`channels.discord.mentionFreeChannels`·`channels.discord.requireMention`.
  - 다음 메시지·승인 카드·답·스윕부터 새 값을 씁니다. `dispatchHosts`·`workerOmpArgs`·`herdrBoard`는 이미 떠 있는 omp 자식의 도구에는 들어가지 않고 다음에 뜨는 자식부터 적용됩니다(스윕 알림의 보드 링크는 바로 반영).
- **재시작 필요(`restart_required`)**: `channels`(위 세 Discord 접속 정책 키는 제외), `ompExecutable`, `ompProfile`, `ompConfigOverlay`, `workspaceDir`, `timezone`, `promptLanguage`, `model`, `thinking`, `idleTimeoutMinutes`, `approvalTimeoutMinutes`, `idleKeepResident`, `hostSessionCeiling`, `agent`, `agyExecutable`, `herdr`(도구 스키마와 `[TASK]` 스윕을 시작 때 정함), `dashboard`(현황판 서비스가 시작할 때만 읽음), `offsite`(복제는 CLI가 실행할 때마다 다시 읽음). 알리기만 하고 적용하지 않습니다.
- **CLI 전용(`cli`)**: `sessionRetentionDays`, `maxBundleBytes`는 `gc`·`backup`이 실행할 때마다 읽습니다. `apply`도 실행할 때마다 읽습니다.
- 파일이 없거나 JSON·검증 오류가 있으면 변경 없이 `config_reload_failed`를 남기며 `reload`는 1로 끝납니다.

## 놓친 메시지 백필

봇이 꺼졌거나 Gateway가 끊긴 동안 오너가 보낸 메시지는 이벤트로 오지 않습니다. 그래서 데몬은 시작할 때·Gateway가 새 세션으로 다시 붙을 때(resume이면 Discord가 재전송)·받은 메시지 처리가 실패했을 때 Discord 대화가 있던 DM·채널·스레드의 놓친 메시지를 `dc:<채널 ID>` 기준점 뒤로 읽어 와 처리합니다.

- 대화마다 워터마크(`dc:<채널 ID>` 키)를 두고 처음 패스는 최대 24시간까지만 거슬러 올라갑니다(페이지당 100건, 패스당 최대 10페이지). 워터마크는 공용 키·값 테이블 `slack_cursors`(옛 이름 그대로)에 있습니다.
- 워터마크는 처리가 끝난 최신 메시지 ID로 전진합니다. 패스당 페이지 한도에 걸리면 멈춘 지점의 워터마크가 남아 다음 패스가 그 뒤부터 읽으며, 살아있는 트래픽은 워터마크를 올리지 않습니다.
- 중복은 `inbound`의 `<채널>:<메시지 ID>` UNIQUE가 최종 방어선이라 백필과 실시간이 겹쳐도 한 번만 처리됩니다. 새로 기록된 메시지가 있으면 그 방에 `⏬ 봇이 응답하지 못한 동안 도착한 메시지 N건을 처리합니다`를 한 번 올립니다.
- 메시지별로 일시적이지 않은 오류는 3번 패스 뒤 dead-letter로 넘깁니다.
  - 시도 횟수는 `bfa:dc:<채널 ID>:<메시지 ID>` 커서로 저장돼 재시작 뒤에도 이어지며 로그는 `backfill_dead_letter`입니다. ledger의 busy·locked·full·io 오류는 예산을 쓰지 않습니다.
  - 읽을 수 없는 채널(Unknown Channel·Missing Access)은 격리 시각을 장부(`bfq:dc:<채널 ID>` 키)에 남겨 재시작 뒤에도 건너뛰고 하루 한 번만 다시 읽습니다(로그 `backfill_quarantined`).
- 놓친 메시지는 살아있는 메시지와 같은 경로(steer/큐)로 들어가 자기 대화방에서 처리·답하고 같은 방의 여러 건은 한 턴에 모입니다. 평시 한 줄 로그는 `discord_backfill …`입니다.

## 백업

`jabbu-pocket backup`은 라이브 DB를 `VACUUM INTO`로 단일 파일 사본(`~/.jabbu/backups/jabbu-YYYYMMDD-HHMMSS.db`)으로 만들고 `quick_check`가 `ok`일 때만 정식 이름으로 옮깁니다. 데몬이 꺼져 있어도 됩니다.

- 검증을 통과하면 세션 원본·설정·페르소나·수집기 스크립트 번들도 남깁니다.
  - 이름은 `jabbu-bundle-같은타임스탬프.tar.gz`, 내용은 `sessions/`+`config.json`+`workspace/`+`scripts/` 중 존재하는 것입니다. 기본 상한 512MB, 만들기·검증 실패는 백업 전체 실패입니다.
  - `~/.jabbu/secrets/`는 절대 안 들어가며, 소스 안 파일이 `secrets/` 파일의 하드링크(같은 inode)면 `bundle_failed: <경로> is a hard link to a secrets/ file`로 백업 전체가 실패합니다.
  - `sessions`·`workspace`·`scripts`·`config.json`이 심링크면 실제 내용을 원래 이름(`sessions/…`)으로 담습니다. 따라가는 링크는 이 최상위 링크뿐, 안의 링크는 그대로 담습니다.
  - 링크가 `secrets/` 안(또는 `secrets/`를 품은 곳)을 가리키거나, 디렉터리여야 할 소스가 파일을 가리키거나, 깨졌거나 순환하면 `bundle_failed`로 백업 전체가 실패하고 성공 도장도 없습니다.
  - 링크 대상이 홈 밖 다른 디스크여도 정상이며 `workspaceDir`을 홈 밖으로 바꾼 설치는 그 폴더가 번들에 안 들어갑니다.
- 번들 복구(db는 `jabbu-pocket restore`)는 다음 명령입니다. 이 변경 전 번들엔 `workspace`·`scripts`가 없어 tar가 `Not found in archive`로 실패하니 더 최근 번들을 쓰세요.
  - `systemctl --user stop jabbu && tar -xzf ~/.jabbu/backups/jabbu-bundle-<타임스탬프>.tar.gz -C ~/.jabbu workspace scripts && systemctl --user start jabbu`
- 성공 도장(`backups/last-backup.ok`)은 성공 맨 끝에만 갱신하며 `bundle=`·`bundle_sha256=`까지 기록합니다.
- 보존은 타임스탬프 이름의 일일 파일을 날짜 기준으로 정리하고 .db·번들에 같은 정책을 따로 적용합니다.
  - 최근 `--keep`(기본 14)개 날짜를 남기되 이번 실행 날짜는 그날 파일 모두(하루 여러 번 도는 `jabbu-pocket apply` 백업 포함), 다른 날짜는 가장 늦은 파일 하나만입니다.
  - 날짜는 파일 이름의 `YYYYMMDD`이며, 시계가 뒤로 가 미래 날짜 파일이 있어도 기준은 이번 실행 날짜입니다. `jabbu-pre-upgrade-*.db` 같은 수동 사본은 대상 밖입니다.
- 매일 자동 실행은 [`packaging/jabbu-backup.service`](../packaging/jabbu-backup.service)·[.timer](../packaging/jabbu-backup.timer)(매일 04:30, `Persistent=true`)입니다. [서비스 등록](install.md#7-서비스-등록)에서 이미 켰고 다시 켜려면 `systemctl --user enable --now jabbu-backup.timer`입니다.

- **오프사이트 복제**: config에 `offsite`가 있으면 `jabbu-pocket backup`이 로컬 백업 성공 뒤 가장 최근 스냅샷·번들을 `ssh -o BatchMode=yes`(키 인증만)로 `remoteDir`(0700)에 올립니다. 순서:
  1. 보낼 파일을 해시해 도장의 sha와 다르면 로컬 변질 `local_drift`로 실패합니다.
  2. `scp -B -p`로 `<이름>.part`에 올립니다.
  3. 원격 `sha256sum`이 실측 sha와 같을 때만 정식 이름으로 바꿉니다(`mv`). 다르면 `.part`를 지우고 이름·도장은 그대로 둡니다.
  4. 원격 보존 정리: 엄격한 일일 이름 패턴만 대상이며 로컬과 같은 날짜 규칙으로 종류별 `keep`개 날짜를 남기고 `.part`·수동 사본·낯선 파일은 건드리지 않습니다.
  5. 로컬 `backups/offsite.ok`(`ts= file= sha256= bundle= bundle_sha256= ssh= dir=`)를 맨 끝에 원자적으로 기록합니다. `ts=`는 복사한 내용의 시각(로컬 도장의 시각, 없으면 스냅샷 파일 mtime)입니다.

  원격에 이미 같은 내용이 있으면 다시 올리지 않습니다.
  - 오프사이트가 실패해도 로컬 백업과 `last-backup.ok`는 그대로이며 `offsite failed: <코드>: <사유>`를 stderr에 쓰고 종료 코드 4로 끝납니다(로컬 백업 실패는 1). 코드는 `ssh_failed`, `copy_failed`, `sha_mismatch`, `local_drift`, `no_local_backup`, `stamp_failed`입니다.
  - 재시도는 `jabbu-pocket backup` 재실행입니다(로컬 백업을 한 번 더 만든 뒤 복제). 성공 줄은 `offsite uploaded|present file=… sha256=…`과 `offsite_done files=… removed=… stamp=…`입니다.
  - `offsite.ok`가 36시간 넘으면 `offsite_age` 게이트가 열립니다([건강 게이트](monitors.md#건강-게이트와-자가-보고)).
  - 받는 호스트에 `sha256sum`·`mkdir`·`mv`·`ls`·`rm`과 미리 등록한 ssh 키가 있어야 합니다(`ssh -o BatchMode=yes <ssh> true`로 확인).
- 보존 기간이 지난 세션을 정리하는 `jabbu-pocket gc`는 [`packaging/jabbu-gc.service`](../packaging/jabbu-gc.service)·[.timer](../packaging/jabbu-gc.timer)로 매일 04:45, 백업이 끝난 뒤 실행하며 서비스 등록에서 `jabbu-gc.timer`를 이미 켰습니다.

- **복구** — `jabbu-pocket restore <백업 db 경로> [--yes]`. 데몬을 먼저 멈춥니다(`systemctl --user stop jabbu`).
  - 소켓에 응답하는 데몬이나 `jabbu.lock`을 쥔 프로세스가 있으면 거부합니다(종료 코드 1). 원본 옆에 `-wal`이 있거나(심링크면 실제 경로 옆도 봄) 원본이 하드링크(링크 수 2 이상)여도 거부합니다(종료 코드 2).
  - 원본은 `~/.jabbu/backups/` 안의 `jabbu-YYYYMMDD-HHMMSS.db`(이름만 줘도 됨)나 절대경로 파일입니다(그 밖은 종료 코드 2).
  - 순서:
    1. 임시 사본을 만들어 `PRAGMA quick_check`=`ok`를 확인합니다.
    2. `origins`·`inbound`·`deliveries` 테이블을 확인하고 없으면 빈 파일·다른 sqlite로 보아 `integrity_check_failed`입니다.
    3. 지금 설치된 jabbu-pocket 코드로 임시 사본을 열어 스키마 이행까지 확인합니다. 못 열면 `migration_failed`입니다.
    4. 현재 `jabbu.db`와 `-wal`/`-shm`을 `backups/pre-restore-<stamp>/`로 이동합니다(같은 초에 이미 있으면 `-2`, `-3`…).
    5. rename으로 교체하고 fsync합니다.
  - 교체 중 실패하면 이동한 파일을 원위치로 돌립니다. `--yes`가 없으면 할 일만 출력하고 종료 코드 3으로 끝납니다.
  - 세션·설정 번들은 자동으로 풀지 않습니다. 같은 타임스탬프 번들이 있으면 `tar -xzf ~/.jabbu/backups/jabbu-bundle-YYYYMMDD-HHMMSS.tar.gz -C ~/.jabbu sessions config.json`(원본을 덮어씀)로 복구하고 데몬을 다시 시작하세요.
  - 최신 스키마 백업은 구버전 바이너리로 열지 못합니다.

## 보안 메모

- 오너가 아닌 사용자의 메시지·버튼 클릭·파일은 무시하거나 "권한 없음"으로 답합니다.
- 마스킹은 두 겹이며 둘 다 로그·DB 저장·채팅 전송 경로 전부(나가는 메시지의 버튼 라벨·값 포함)에 적용되고 끌 수 없습니다.
  1. 토큰 모양 형식 패턴은 항상 적용되고 대상은 `xox?-`(`xoxb-`·`xoxp-`·`xoxc-`·`xoxd-` 등), `xapp-`, `sk-*`, `gh*_`, `github_pat_`, Discord 봇 토큰, Entra 시크릿, 주요 클라우드·API 키(`AKIA`·`AIza`·`glpat-`·`npm_`·`sk_live_`/`rk_live_`·`hf_`·`SG.`·`gsk_`·`dop_v1_`·`xai-`), Slack·Discord webhook URL, PEM 개인키입니다.
  2. 데몬 기동 때 실제 비밀 값을 메모리에 색인합니다. 대상은 봇 토큰 파일, 비밀 이름의 환경 변수, `JABBU_SECRET_GUARD_FILES`의 콜론 구분 파일입니다(JSON은 비밀 이름 필드만). 값의 16자 조각과 역순·hex·base64 변형까지 `[REDACTED]`로 바꾸며 색인은 기동 때만 다시 읽습니다.
- `discord_send_file`은 다음 파일을 올리지 않습니다.
  - `~/.jabbu/secrets`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.omp/agent`, `~/.agy-accounts`, `~/.gemini`, `~/.git-credentials`, `~/.netrc`, `~/.config/gh`, `~/.config/gcloud`, `~/.npmrc`, `~/.kube`, `~/.docker` 아래 파일. 링크는 실제 경로로 판정하고, 하드링크는 링크 수 2 이상일 때 이 디렉터리들의 파일과 inode를 대조합니다.
  - 토큰 모양 내용·개인키(`-----BEGIN … PRIVATE KEY-----`)·알려진 비밀 값이 든 파일.
- 설정 `"hostTools": { "extraForbiddenPaths": ["~/my-private", "/srv/keys"] }`로 금지 경로를 더할 수 있습니다(`~/…` 또는 절대경로, 실제 경로·하드링크를 같은 방식으로 판정). `jabbu-pocket reload`로 재시작 없이 반영됩니다.
- `discord_send_file`의 내용 검사는 크기와 무관하게 50MB 상한까지 파일 전체를 1MB 조각(경계 4096자 겹침)으로 읽습니다.
- omp 자식 프로세스와 `omp`·`agy` `--version` 확인(데몬 시작·`doctor`·`status`·현황판)은 환경 변수 `JABBU_*`를 지우고 시작합니다. 시스템 프롬프트에는 위험 명령 금지 규칙과 `~/.jabbu/secrets` 읽기 금지가 붙습니다.
- omp는 jabbu-pocket와 같은 유닉스 사용자로 실행돼 OS 권한으로는 토큰 파일 접근을 막지 못하니, 더 강하게 격리하려면 별도 사용자로 실행해야 합니다.
- omp 확장 `wiki-session-note`가 설치돼 있으면 봇 세션에서는 `OMP_WIKI_NOTE_DISABLE=1`로 끕니다.
