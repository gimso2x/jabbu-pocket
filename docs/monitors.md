# 모니터·정기 루틴·건강 게이트

[← 사용 설명서](guide.md)

## 모니터

봇이 묻지 않아도 정해진 때에 omp 턴을 돌려, 오너 DM 최상위에 `⏰ <이름>` 메시지로 알립니다.

CLI나 오너 DM 세션의 host tool `jabbu_monitor_add`/`jabbu_monitor_list`/`jabbu_monitor_remove`("1분 뒤에 …라고 알려줘", "매일 …")로 관리하며 스펙 검증은 같습니다. 서버 스레드·모니터·레인 세션에는 이 도구가 없으므로 모니터가 모니터를 만들 수 없습니다.

```sh
bun src/main.ts monitors add --json '{"name":"아침","trigger":{"kind":"cron","schedule":"30 9 * * *"},"instruction":"오늘 일정 요약"}'
bun src/main.ts monitors add --json '{"name":"한번","trigger":{"kind":"at","at":"2026-12-01T09:00:00"},"instruction":"…"}'
bun src/main.ts monitors add --json '{"name":"디스크","trigger":{"kind":"script","command":["/home/me/.jabbu/scripts/disk.sh"],"intervalMs":300000},"instruction":"…","overlap":"skip"}'
bun src/main.ts monitors list [--json]
bun src/main.ts monitors show <id|이름>   # 모니터 1개 JSON
bun src/main.ts monitors update <id|이름> --json '{"enabled":false}'
bun src/main.ts monitors test <id|이름>   # 지금 한 번 발사(script는 검사부터 실행)
bun src/main.ts monitors remove <id|이름>
bun src/main.ts monitors export --dir <디렉터리> [--with-files]       # 모니터 정의를 이식 가능한 파일로 내보내기
bun src/main.ts monitors apply --dir <디렉터리> [--prune] [--dry-run]  # 내보낸 파일을 이 홈에 적용
```

예시 모니터 [`examples/monitors/weekly-improvement/`](../examples/monitors/weekly-improvement)(주간 개선 회의)는 이렇게 설치합니다.

1. 파일 안의 `@JABBU_HOME@`을 자기 홈으로 바꿉니다.
2. `collect.py`·`meeting.py`·`procedure.md`를 `<홈>/scripts/weekly-improvement-<원래 이름>`으로 둡니다.
3. 바꾼 `monitor.json` 내용을 `monitors add --json`에 넘깁니다.

`procedure.md`의 `@REVIEWER_MODEL@`은 제안자(봇 기본 모델)와 다른 공급자의 검토 모델 id로 바꾸고, 없으면 그 줄을 지웁니다(자세히는 그 디렉터리의 README). 예시 모니터 세 개(`weekly-improvement`·`memory-audit`·`model-review`(주간 모델 점검))는 `model`이 없어 봇 기본 모델로 돕니다.

### 내보내기·적용 (설치본 저장소)

모니터 정의는 DB에만 있으므로 설치본 저장소(예: `hosts/<host>/monitors/`)에는 `export`로 파일을 만들고, 다른 홈에서는 `apply`로 넣습니다.

- `export --dir <d>`: 모니터마다 `<d>/<이름>.json`을 씁니다.
  - 파일 이름: 이름의 `/`·공백·제어문자를 `-`로 바꿉니다.
    - 이름이 같아지거나 그 자리에 모니터 파일이 아닌 오너의 파일·디렉터리가 있으면 이름순으로 `-2`, `-3`을 붙이며, 오너의 파일은 덮어쓰지 않고 경고합니다.
    - 255바이트를 넘는 이름은 잘라 이름 해시를 붙입니다. 기준은 파일 안의 `name`입니다.
  - 파일 하나를 쓰지 못해도 경고만 내고 나머지는 끝냅니다.
  - 내용: 스펙 필드(`name`·`trigger`·`instruction`·`overlap`·`enabled`·`channel`·`copyChannel`·`model`·`thinking`·`deliver`·`procedureFiles`)만 고정 키 순서로 담고, 모니터 id·커서·상태·시각은 넣지 않습니다.
  - 경로 치환: `<홈>/scripts/` 아래 경로는 `@SCRIPTS@/`로, workspaceDir 아래 경로는 `@WORKSPACE@/`로 바꾸고, 그 밖의 절대경로는 두고 stderr에 경고합니다. `..`·`.`을 풀어 정규화한 뒤 판정하므로 `<scripts>/../../x`처럼 루트 밖으로 나가는 인자도 두고 경고합니다.
  - 지원하지 않는 옛 트리거(`webhook`·`watcher`)가 남은 행은 내보내지 않고 stderr에 경고합니다. 디렉터리의 이전 `*.json` 중 지금 DB에 없는 모니터의 파일은 지우고 다른 파일은 둡니다.
  - `--with-files`: `files/scripts/`·`files/workspace/`를 비우고 참조된 script·절차 파일을 `<d>/files/scripts/`·`<d>/files/workspace/`에 실행 비트와 함께 다시 복사합니다. `secrets/` 파일과 같은 inode(하드링크)인 파일은 복사하지 않고 경고하며, `files/` 밖에는 복사하지 않습니다.
  - 출력: `exported=N removed=N`. 쓰기에 실패한 파일이 있으면 ` failed=N`이 붙고 종료 코드는 1입니다.
- `apply --dir <d>`: `<d>/*.json`의 자리표시자를 이 홈의 경로로 풀고 `monitors add`와 같은 규칙으로 모두 검증합니다. 하나라도 검증에 실패하면 실패한 파일과 사유를 stderr에 쓰고 아무것도 바꾸지 않은 채 종료 코드 2로 끝납니다.
  - 이름으로 기존 모니터를 찾아 없으면 추가하고 내용이 다를 때만 고칩니다. 같으면 건드리지 않아 `updated_at`도 그대로입니다. 파일에 없는 필드는 기본값(`overlap` queue, `enabled` true, 옵션 해제)으로 봅니다.
  - 디렉터리에 없는 모니터는 남기고 `--prune`이면 지웁니다(슬롯·이벤트와 함께). `--dry-run`은 같은 출력만 내고 DB를 바꾸지 않습니다.
  - 출력: `added=N updated=N unchanged=N removed=N`.
  - 파일은 복사하지 않으므로 script·절차 파일은 적용 전에 그 홈의 `scripts`·workspace에 먼저 두어야 합니다.

### 트리거

- `cron`: 5필드입니다. 기본 시간대는 설정 `timezone`이고(등록할 때 trigger에 채워 저장), trigger의 `timezone`으로 모니터별로 바꿀 수 있습니다. 재시작 뒤 밀린 발사는 최근 24개·24시간 이내만 다시 돌리고 나머지는 건너뜀으로 기록합니다.
  - `command`(선택): `{"kind":"cron","schedule":"0 8 * * *","command":["/home/…/.jabbu/scripts/brief.sh"],"timeoutMs":900000}`. 슬롯마다 스크립트를 한 번 실행하고 stdout을 턴 없이 그대로 올립니다.
    - `deliver: "verbatim"`이 필수입니다(없거나 `turn`이면 거부). 스크립트 검사와 환경은 `script` 트리거와 같습니다.
    - `timeoutMs`는 정수 1000~1800000(기본 60000)이며, `command` 없이 주면 거부합니다.
    - 0이 아닌 종료·시간 초과는 재시도 없이 바로 `failed_no_retry`가 되고, 오너 DM에 사유(stdout 첫 줄, 시간 초과면 `timed out after <n>s`)를 한 번 알립니다.
    - 종료 코드 0에 빈 출력이거나 마지막 줄이 `{"wakeAgent": false}`면 게시 없이 `no_report`입니다. `[SILENT]`·`NO_REPORT`는 해석하지 않고 글자 그대로 올립니다.
    - 데몬이 멈추면 도는 명령을 끊고 다음 기동에서 다시 실행합니다(글은 한 번만 나갑니다).
    - `update`에서 `command`를 빼면 이전 값을 잇습니다. 턴 모니터로 되돌리려면 `{"trigger":{"command":null},"deliver":"turn"}`을 줍니다. `monitors test`는 이벤트만 넣고 명령은 데몬이 실행합니다.
- `at`: ISO 시각입니다. 오프셋이 없으면 설정 `timezone`의 벽시계로 읽고, 한 번 발사한 뒤 꺼집니다. 24시간 넘게 지난 시각은 실행하지 않습니다.
- `script`: `~/.jabbu/scripts` 아래의 실행 파일만 허용합니다. `intervalMs`는 60000 이상 366일 이하의 정수이고 실행은 60초로 제한합니다.
  - exit 0이면 조건 성립으로 보고 stdout(8000자까지)을 자료로 전달합니다. stderr는 판정에 쓰지 않고 마지막 2000자를 `monitor_script` 로그에 붙여 실패 원인을 남깁니다.
  - `monitor_script` 로그 줄은 결과가 바뀌었을 때, 성립·오류·시간 초과일 때, stderr가 있을 때만 남습니다.
  - 스크립트는 데몬 환경을 물려받지 않고 `PATH`·`LANG`·`HOME`·`JABBU_HOME`(봇 홈)과 모니터 id인 `JABBU_MONITOR_ID`만 받습니다.
  - `fire`(기본 `"edge"`): 성립하지 않던 상태(exit≠0, 또는 첫 관찰)에서 성립으로 바뀔 때 한 번 발사하고 다시 실패하면 재무장합니다. `"every"`는 성립한 검사마다 발사합니다.
  - `once: true`: 첫 발사 뒤 모니터가 꺼집니다(일회성 "…되면 알려줘"용).
  - `suppressUnchanged: true`: 성립한 실행의 stdout이 직전과 sha256까지 같으면, 에이전트를 깨우지 않고 `no_change:<해시8>` 스킵으로 기록합니다.
    - 해시는 에이전트 호출 전에 저장되므로 omp가 실패해도 같은 변경을 다시 알리지 않습니다. 재무장 뒤(미성립 뒤 다시 성립)는 같은 stdout이어도 다시 발사합니다.
  - **wake gate**: stdout 마지막 줄이 정확히 `{"wakeAgent": false}`면 에이전트 실행과 전달을 모두 건너뜁니다(`wake_gate` 스킵).
    - 건너뛴 검사는 `edge`를 소진하지 않고 `once`도 끄지 않습니다. 소진되는 것은 에이전트가 실제로 본 발사뿐입니다.

### 옵션

| 필드 | 설명 |
| --- | --- |
| `name`, `instruction` | 이름(1~80자), 지시(4000자 이하) |
| `overlap` | `queue`(기본: 앞 실행이 끝나면 이어서) · `skip`(앞 실행 중이면 건너뜀). 같은 발사 시각(슬롯)은 두 번 실행되지 않습니다 |
| `enabled` | 켜기·끄기 |
| `channel` | Discord 채널 id(숫자 17~20자리). 결과를 오너 DM 대신 그 채널 최상위에 올립니다 |
| `copyChannel` | Discord 채널 id(숫자 17~20자리). 끝난 모든 실행의 사본을 그 채널 최상위에 더 올립니다 |
| `model`, `thinking` | 모니터 세션의 모델(`provider/id`)·thinking(`off\|minimal\|low\|medium\|high\|xhigh\|max`)을 고정하며, 필드별로 대화방 선택보다 우선합니다 |
| `deliver` | `turn`(기본) · `verbatim`. 아래 참고 |
| `procedureFiles` | 최대 5개 파일 경로(절대, 또는 workspaceDir 기준 상대). 긴 절차를 4000자 지시 밖에 두는 용도입니다 |

`monitors update`에서 `channel`·`copyChannel`·`model`·`thinking`·`procedureFiles`를 `null`로 주면 해제합니다. 모니터는 최대 100개입니다.

#### 옵션 상세

- `channel`: 긴 답의 나머지는 그 메시지 스레드에 답고 `<@사용자 ID>`는 실제 멘션이 됩니다. 정하지 않으면 등록한 Discord DM ID가 `channel`로 저장되고 결과는 그 DM에 새 글로 옵니다.
- `copyChannel`: 조용히 넘어간 실행은 마커 줄을 뺀 답(남는 것이 없으면 `알릴 내용 없음`)으로 올리고, 실패 알림은 복사하지 않습니다.
- `procedureFiles`: workspaceDir 또는 `~/.jabbu/scripts` 안의 일반 파일만 허용하며(심볼릭 링크는 실제 경로로 판정) 밖이면 거부합니다.
  - 발사마다 디스크에서 다시 읽어 파일별 `[절차 파일 <경로>]` 블록으로 지시 뒤에 붙입니다.
  - 합계 64KiB까지이고 넘으면 잘림 표시를 하며, 못 읽는 파일은 `읽기 실패` 줄로 남기고 발사는 계속합니다.

`monitors list`는 cron 명령(`command=`·`timeout=`)과 설정한 옵션(`channel=`·`copyChannel=`·`model=`·`thinking=`·`fire=`·`once`·`state=`·`deliver=verbatim`)을 보여 주고, `monitors list --json`과 `jabbu_monitor_list`는 `deliver`를 늘 보여 줍니다.

장부가 없는 홈(데몬을 한 번도 띄우지 않은 새 설치)에서는 `list`·`show`·`update`·`remove`·`test`·`export`와 `apply --dry-run`이 장부 파일을 만들지 않고 빈 결과(`no monitors`, `monitor not found`)로 답합니다. `add`와 실제 `apply`가 장부를 만듭니다.

### 실행과 전달

- **매 발사 새 세션**: 모니터가 쉬고 있으면 발사마다 새 세션으로 시작합니다(`!new`(또는 `/new-jabbu`)와 같은 방식). 쌓인 컨텍스트를 다시 내지 않으려는 것이며 모니터의 상태는 파일과 스크립트 출력에 둡니다. 앞 턴이 도는 중 대기열로 들어온 발사는 그 세션을 이어 씁니다.
- **응답 억제**: 답의 첫 줄이나 마지막 줄(한 줄짜리 답이면 답 전체)이 `NO_REPORT` 또는 `[SILENT]`면, 게시하지 않고 결과만 저장합니다.
- **`deliver: "verbatim"`**(script 트리거, 또는 `command` 있는 cron 트리거 — 이쪽은 필수): 이벤트 payload(스크립트 stdout 그대로)를 omp 턴 없이 `⏰ <이름>\n<payload>`로 올리므로 모델·provider 장애가 전달을 막지 않습니다.
  - 채널·사본·재시도·전달 확인은 턴 모니터와 같고, 쌓인 이벤트는 한 점검 주기에 차례로 모두 나갑니다.
  - `NO_REPORT`·`[SILENT]`는 해석하지 않습니다(빈 payload만 `no_report`).
  - `instruction`은 필수이지만 설명으로만 남고 `model`·`thinking`은 저장만 됩니다.
  - trigger를 script가 아닌 것으로 바꾸려면 같은 update에 `"deliver":"turn"`을 함께 줍니다.
- **실패**: 10분·1시간·4시간 뒤 재시도하고(`command` 있는 cron은 첫 실패에서 멈춤), 그래도 실패하면 알림을 한 번 보내고 멈춥니다(`failed_no_retry`). 빈 답도 실패입니다.
  - 같은 모니터가 같은 오류로 다시 실패하면 24시간 안에는 조용합니다.
  - 같은 오류인지는 지속시간과 4자리 이상 숫자를 정규화하고 3자리 코드는 그대로 두고 비교합니다.
  - 성공 실행이 인시던트를 해소하면 다음 실패부터 다시 알립니다.
- `!status`와 `jabbu-pocket status`는 모니터 개수와 다음 발사(이름·봇 시간대 시각)에 이어 7일 가용성 두 줄을 보여 줍니다(`status --json`은 `slo` 객체: `availabilityPct`·`unplannedGaps`·`maxGapMs`·`restarts`·`failedTurnsByCause`).
  - 기록: 데몬이 스윕 때 5분마다 살아 있음 행을 `~/.jabbu/slo.db`(`jabbu.db`와 따로)에 한 번의 동기 쓰기로 남기고, 시작할 때 `boot`와 진행 중이거나 30분 안에 시작한 `apply`의 재시작 창을 기록합니다.
  - 공백: 15분을 넘게 비면 공백입니다. 재시작 창 안의 공백은 세지 않고, 그 밖은 계획 밖 공백입니다. 15분 안에 끝난 재시작은 공백이 아니라 재시작 수에만 들어갑니다.
  - 실패 턴: 7일 `failed_notified` 입수 행의 알림 글로 한도·루프·재시작·기타를 나눕니다. 알림 없는 TASK 워커 턴은 기타입니다.
  - 기록이 없으면 가용성은 `기록 없음`(null)입니다.
- 회상 블록(`저번에 말한 …`)이 3건·1200바이트 상한 때문에 맞는 기록을 뺐으면 끝에 `(관련 기록 N건 중 M건만 표시)` 한 줄이 붙습니다.
- 실제 omp E2E: `JABBU_E2E_OMP=1 bun test test/monitor.e2e.test.ts`(토큰 소모).

## 건강 게이트와 자가 보고

`jabbu-pocket gates`는 다음을 읽기 전용으로 판정하며 상태는 셋 중 하나입니다.

- **열림**(`open`): 아래 표의 조건에 걸렸습니다(하나라도 있으면 exit 1).
- **닫힘**(`closed`): 판정했고 문제가 없습니다.
- **판정불가**(`unknown`): 판정 근거가 없습니다.
  - 하트비트 스탬프(`~/.jabbu/sweep-heartbeat`)가 없으면 `sweep_stalled`·`monitors_stalled`가 판정불가입니다(detail `stamp=missing`).
  - `jabbu.db`가 없으면 원장 게이트 8개(`inbound_starved`·`origin_silent`·`deliveries_overdue`·`deliveries_ambiguous_stuck`·`lanes_stuck`·`monitors_failed`·`monitors_stalled`·`turns_failing`)가 판정불가입니다(detail `db=missing`).
  - `costCap.dailyUsd`가 설정돼 있으면 `cost_cap`도 판정불가(같은 detail `db=missing`)입니다.
  - 데몬이 한 번도 돌지 않은 새 설치가 이 상태입니다. 기본은 exit 코드에 영향이 없고 `--strict`면 판정불가가 하나라도 있을 때 exit 1입니다. 데몬이 떠 있는지까지 보려면 `--strict`를 씁니다("아픈 봇을 건강으로 오판하지 않는다"는 계약은 판정할 수 있는 게이트에만 걸립니다).

출력 형식:

- 마지막 줄은 `gates_done open=N unknown=M total=T`이며 열린 게이트가 있으면 ` opened=이름(detail),…`, 판정불가가 있으면 ` unknown_gates=이름,…`이 붙습니다.
- 사람이 읽는 경보용 `--ko`는 마지막 줄을 현황판과 같은 한국어 이름으로 냅니다(`게이트 1/21개 열림 — 레인이 24시간 넘게 멈춤·머지 대기(…) · 할 일: …`, 모두 닫히면 `게이트 N개 모두 정상`). 숫자는 `src/ops/gates.ts` 상수에서 만들고 이름표에 없는 게이트는 이름 그대로 보이며 종료 코드는 같습니다.
- `--json`은 `{ open, unknown, gates }`입니다.

| 게이트 | 열리는 조건 |
| --- | --- |
| `backup_age` | 백업 성공 도장이 없거나 36시간(`BACKUP_MAX_AGE_MS`) 넘었습니다. 기동 때 도장이 없으면 데몬이 첫 점검 전에 `jabbu-pocket backup`과 같은 로컬 백업을 한 번 만듭니다(`boot_backup_done`, 오프사이트 복제 안 함). 실패(`boot_backup_failed`)하면 열리고 알림(`stamp=missing`)에 `jabbu-pocket backup`을 돌리고 백업 타이머를 켜라는 안내가 붙습니다 |
| `offsite_age` | config에 `offsite`가 있을 때만 존재하며 `backups/offsite.ok`가 없거나 36시간 넘으면(복제 멈춤) 열립니다. `ts=`는 원격 내용의 나이(로컬 도장의 시각, 없으면 스냅샷 파일의 mtime)라서 원격에 이미 있는 옛 백업을 다시 확인(`present`)해도 갱신되지 않습니다 |
| `sweep_stalled` | 스윕 하트비트가 3회 스윕(기본 45초, `SWEEP_STALLED_MS`) 넘게 갱신되지 않았습니다(이벤트 루프가 막혔거나 스윕 체인이 죽음) |
| `inbound_starved` | omp 이벤트(없으면 dispatch 시각)부터 10분 넘은 dispatched 턴입니다. 오래 걸려도 이벤트가 이어지면 닫히며 만료 전 승인 카드(`expires_at`이 지나지 않은 pending)를 기다리는 대화는 제외합니다 |
| `origin_silent` | omp에 넘어가지 못하고 `pending`으로 15분 넘은 오너 메시지입니다. 이벤트가 이어지는 턴 뒤에 줄 선 메시지, 만료 전 승인 카드를 기다리는 대화, drain 중에는 닫힙니다. 열리면 다른 게이트처럼 `🚨 [자가진단]` DM이 갑니다 |
| `deliveries_overdue` | 다음 전송 시각이 10분 넘게 지난 pending·inflight 배달입니다(멈춘 `failed_ambiguous` 제외). 답 하나를 보내다 예외가 나면 그 답만 '보냈는지 모름'(`failed_ambiguous`)으로 기록하고 같은 묶음의 나머지는 계속 보냅니다 |
| `deliveries_ambiguous_stuck` | 24시간(`FRESHNESS_MS`, 오너가 `resend`로 되돌릴 수 있는 창) 넘게 붙잡힌 `failed_ambiguous` 배달입니다. 더 새것은 오너를 기다리는 정상 상태라 열지 않습니다. 아래 상세 참고 |
| `lanes_stuck` | 연결 끊긴 레인입니다. 마지막 레인 활동이 24시간 넘은 working 레인 중 실행 중인 턴도 만료 전 승인 카드도 없는 레인을 셉니다. 아래 상세 참고 |
| `discord_disconnected` | `channels.discord`가 있을 때만 존재하며 Discord 게이트웨이가 10분 넘게 끊기면 열립니다(`discord_since`가 미래 시각이면 `ts_in_future`로 열림). 스탬프나 그 `discord` 필드가 없으면 판정불가(`stamp=missing`·`discord=missing`)입니다 |
| `frozen` | `~/.jabbu/FROZEN`이 있습니다(`jabbu-pocket freeze` 상태, detail `since=… reason=…`). `jabbu-pocket status`/`!status`에는 `FROZEN · <since> · <by> · <reason>` 줄이 나옵니다 |
| `herdr_unreachable` | herdr가 켜진 데몬이 5분마다 로컬 `herdr status server`를 확인해 `~/.jabbu/herdr-health`에 남기며 연속 실패 3회 이상이면 열립니다(detail `fails=N since=…`). 스탬프가 없으면(herdr 꺼짐·옛 데몬) 게이트가 없고 15분 넘은 스탬프는 `stamp=stale`로 닫힙니다(데몬 정지는 `sweep_stalled`가 봄). 원격 호스트는 제외입니다 |
| `omp_runtime` | `ompExecutable`이 없거나 디렉터리·읽을 수 없는 파일이거나 실행되지 않거나 `--version`에 `omp/<버전>`이 없습니다. `doctor`·`gates`에는 `omp_executable_missing`으로 나오고 RPC 규약 v2를 내지 않는 omp는 `omp_rpc_unsupported`입니다. 업데이트 직후 5분 안에 자가진단 DM이 가며, `agent: omp`이고 `config.json`이 있을 때만 판정합니다 |
| `disk_low` | 아래 경로가 있는 디스크의 여유가 5GiB 미만이거나 10% 미만이면(먼저 걸리는 쪽) 열립니다. 경로는 봇 홈(`~/.jabbu`), `~/.omp/agent`, `ompProfile`의 `~/.omp/profiles/<이름>/agent`(있을 때), 열린 레인의 저장소(`meta.repo`, 없으면 `cwd`)이며 같은 디스크는 한 번만 판정합니다. detail은 가장 부족한 경로의 `path=… free_gib=… pct=…`, 둘 다 읽지 못하면 닫힘 `statfs=unavailable`입니다 |
| `host_pressure` | 15분 평균 부하가 CPU 수의 2배 이상이거나, `/proc/meminfo`의 MemAvailable이 MemTotal의 5% 미만이거나, cgroup 메모리 예산 여유가 10% 미만이면 열립니다. 알림만 하고 작업 시작은 미루지 않습니다. 아래 `host_pressure` 상세 참고 |
| `monitors_stalled` | 켜진 모니터의 다음 발사 시각이 15분 넘게 지났습니다. drain 중, 동결 중(detail `frozen`, 동결은 `frozen` 게이트가 알림), 구버전 데몬의 하트비트면 닫힙니다. 동결 동안 밀린 발사는 해제 시각(`~/.jabbu/unfrozen-at`)에 예정된 것으로 쳐서 해제 뒤 15분 안에 발사되면 열리지 않습니다. 앞선 이벤트가 끝나기를 기다리는 `overlap=skip` 일회성(`at`) 모니터도 의도된 대기라 세지 않습니다 |
| `monitors_failed` | 최근 24시간 켜진 모니터에 `failed_no_retry`가 있습니다 |
| `turns_failing` | 최근 1시간에 `[turn failed]` 알림이 3건 이상입니다 |
| `inbound_identity_conflicts` | 보고용입니다(열리지 않음). 이미 받은 입수 번호가 다른 신원으로 다시 들어와 `inbound_conflicts`에 기록된 최근 24시간 건수가 detail `last24h=N`입니다(첫 행 유지) |
| `drain_orphaned` | 하트비트가 draining인데 `apply.lock`이 가리키는 apply가 더는 돌지 않습니다(drain을 쥔 쪽이 죽어 메시지를 조용히 붙듦). drain·apply 락이 있을 때만 판정하며 락 없는 손 `jabbu-pocket drain`은 판정하지 않습니다 |
| `cost_cap` | `costCap.dailyUsd`가 있을 때만 존재하며 오늘(봇 시간대) `usage_daily` 합계가 상한 이상이면 열리고 자정에 닫힙니다. 경고일 뿐 모니터는 멈추지 않고 detail은 `today=… cap=…`입니다 |
| `ledger_unreadable` | `jabbu.db`를 읽을 수 없습니다(테이블 없음·손상). DB 게이트 대신 이 게이트만 열리고 `status`는 집계 0과 `자가진단 게이트 … ledger_unreadable error=…` 줄을 냅니다 |

#### 게이트 상세

- `deliveries_ambiguous_stuck`: 24시간을 넘으면 `jabbu-pocket deliveries ack`만 정리하므로 열립니다. 24시간 지난 행은 `resend`가 거절되고, 다시 큐에 넣어도 다음 스윕이 먼저 만료 처리합니다.
  - 붙잡을 때 스레드에 안내를 한 번 올리며(재통지 없음) 재시작해도 다시 큐에 넣지 않습니다.
- `lanes_stuck`: 마지막 레인 활동은 생성·진행 보고·오너 답글·완료 주장·재개 등 history 항목입니다. 15분마다 상태 메시지를 다시 그리는 것은 활동이 아닙니다.
  - 실행 중인 턴은 그 24시간 안에 dispatched된 레인 대화 메시지이며, 먼저 시작해 이벤트만 내는 턴은 아닙니다.
  - detail은 `working_old=<연결 끊김> running=<실행 중> approval_wait=<승인 대기>`이고 실행 중·승인 대기는 열지 않습니다.
- `host_pressure`: cgroup 예산은 보이는 `memory.high`·`memory.max` 중 가장 빠듯한 것입니다.
  - detail: `load15=… cpus=… mem_avail_pct=… cgroup=<v1|v2|none|absent> cgroup_high_free_pct=… cgroup_hard_free_pct=…`.
  - meminfo를 못 읽으면 `mem_avail_pct=unknown`이고, 읽지 못한 입력은 그 조건만 판정하지 않습니다.
  - cgroup 계층을 다 보지 못하면 ` cgroup_incomplete=1`이 붙고 압박으로 치지 않습니다.

게이트 판정 밖의 자가 보고 동작:

- **스윕 하트비트**:
  - 매 스윕(기본 15초) `~/.jabbu/sweep-heartbeat`을 원자적으로 갱신하며 `monitorEventLoopDelay`로 잰 최대 루프 지연을 함께 기록합니다(5초 초과 시 `event_loop_blocked` 경고).
  - 스윕 단계가 예외를 던지면 데몬은 죽지 않고 `sweep_failed`(error)를 남긴 채 하트비트 갱신 없이 그 스윕을 끝냅니다. 실패가 이어지면 스탬프가 늙어 `sweep_stalled`가 열리고 데몬 밖의 `jabbu-pocket gates`(ops-check 등)가 잡습니다.
- **watchdog**: 기동 중에도 메인 스레드가 2분 넘게 멈추면(동기 호출·무한 루프) 별도 워커 스레드가 `watchdog_kill`(JSON 한 줄, `stalled_ms`·`pid`)을 journal·`jabbu.log`에 남기고 프로세스를 SIGKILL합니다.
  - systemd(`Restart=on-failure`)가 5초 뒤 다시 띄우고, 락은 죽은 pid라 교체되며 진행 중이던 턴은 재시작 복구가 처리합니다. `sweep_stalled`(45초)는 알림이고 watchdog은 훨씬 긴 정지에서만 죽입니다.
- **종료 원인 기록**: 처리되지 않은 예외·거부(unhandled rejection)는 `jabbu.log`에 `daemon_fatal kind=uncaughtException|unhandledRejection error=… stack=…` 한 줄을 남기고 exit 1로 끝납니다. SIGKILL(watchdog 포함)이 아닌 종료는 마지막에 `daemon_exit code=N`을 남깁니다.
- **게이트 알림**: 데몬이 5분마다 게이트를 산정해 닫힘→열림 전이를 오너 DM(`🚨 [자가진단]`)으로 알립니다.
  - 판정불가(`unknown`)는 이전 상태를 두어 알림·회복 알림·인시던트 기록·해소를 하지 않고 다음 열림·닫힘 판정 때 그 전이를 이어 처리합니다.
  - 같은 게이트는 24시간 안엔 조용하고 계속 열려 있으면 하루마다 다시 알립니다.
  - 알림이 나갔던 게이트가 닫히면 `✅` 회복 알림을 보냅니다(`discord_disconnected`·`monitors_stalled` 포함). 시간 창이 지나 닫히는 `turns_failing`·`monitors_failed`는 회복 알림이 없습니다.
  - `!status`·`jabbu-pocket status` 마지막 줄에 열린 게이트 요약이 나옵니다.
- **연속 실패**: 한 대화에서 턴이 3번 연속 실패하면 오너 DM `🚨 [자가보고] … N번 연속 실패`를 한 번 보냅니다(같은 사인 24시간 억제, 성공 1턴으로 해소). 사인이 모델 소멸이면 살아 있는 omp 자식의 모델을 고칩니다.
- **세션 복원 모델 실패 자동 치유**: 세션 파일의 활성 모델이 브로커에서 사라져 세션 복원이 `Could not restore model`로 실패하면(2026-10-27 사고) 자동 치유합니다.
  - 세션 파일에서 omp가 복원에 쓰는 `model_change`를 대화의 모델 설정(모니터 핀 → 오리진 → 스레드 상속 → `defaultModel`)으로 교정합니다. 대상은 마지막 레코드이되 재시도 폴백이 남긴 `role: "fallback"`이면 role이 없거나 `default`인 마지막 레코드입니다.
  - 교정 뒤 같은 메시지로 턴을 1회 다시 시작하고 교정 직전 원본은 `~/.jabbu/session-backups/<대화>/<UTC 타임스탬프>.jsonl`에 남습니다.
  - 폴백이 없거나 이미 폴백 모델이면 파일은 그대로 두고 기존 실패 경로가 돕니다. 치유하면 스레드에 한 줄 알리고 복구 뒤에도 모델이 고정값과 다르면 대화를 멈추고 묻습니다.
- **세션 이어받기 검증**: 이어받을 파일(`!resume` 핀, 없으면 시작 전 에포크 디렉터리의 최신 `*.jsonl`)과 omp 자식이 세션을 열며 보고한 파일이 다르면 `session_resume_mismatch`(warn, `expected`·`actual`)를 남깁니다.
  - 그 스레드에 `⚠️ 이전 세션을 잇지 못하고…`(파일 이름만)를 대화·에포크당 한 번 올립니다(재시작 복구 경로는 로그만). 턴은 막지 않고 하나라도 모르면(빈 디렉터리) 판정하지 않습니다.
- **멈춘 대기 메시지**: 디스패치에 실패해 `pending`에 남은 메시지는 그 대화가 쉬는 중이면 스윕이 1분마다 다시 디스패치하고 3번 연속 그대로일 때 오너 DM `🚨 [자가보고] <대화>의 메시지를 N분째 보내지 못하고 있습니다`를 한 번 보냅니다(24시간 억제). 메시지가 빠지면 인시던트를 해소합니다.
- **반복되는 뒤편 실패**: 로그만 남기던 자체 재시도 실패가 3시간 안에 3번 쌓이면 알립니다(대상 `wiki_note_failed`(위키 세션 노트)·`records_commit_failed`([TASK] 기록 저장소 커밋)).
  - 알림 채널(없으면 오너 DM)에 `⚠️ [자가보고] … 최근 3시간에 N번 실패`와 마지막 오류를 한 번 보냅니다(이벤트별 `repeat:<이벤트>` 인시던트, 24시간 억제). 3시간 조용했다 다시 쌓이면 새로 알립니다.
- **멈춤 알림**: 진행 중 턴의 무이벤트 시간이 기준을 넘으면 첫 번째만 `stall_alert`(info)를 남기고 상태 메시지에 표시합니다.
  - 기준은 첫 모델·도구 출력 전에는 기본 60초(`FIRST_EVENT_STALL_MS`, `turnTimeouts.firstEventSeconds`로 10~600초 조정), 출력 뒤에는 2분(`STALL_MS`)입니다.
  - 호스트 도구(승인 대기 등)가 도는 동안과 만료 전 승인 카드를 기다리는 턴은 판정하지 않고 도구가 끝난 시각부터 다시 잽니다.
  - 같은 턴이 되풀이해 멈추면 합칩니다(실측 2026-10-30: DM 턴이 침묵하다 10분 도구 타임아웃 때 이벤트 1건을 내고 3분 뒤 다시 침묵하기를 5번 되풀이함).
  - 두 번째부터는 `stall_repeat`(info, `count`·`totalSilentMs`)만 남기고 상태 표시는 첫 멈춤 표시를 유지합니다.
  - 마지막 멈춤이 끝난 뒤 5분(`STALL_RELEASE_MS`, 되풀이 간격 3분보다 길다) 동안 다시 멈추지 않으면 `stall_released`와 함께 풀립니다.
  - **대화 오리진(DM·채널·스레드)**: 한 턴의 멈춤이 3회(`STALL_NOTIFY_COUNT`)이거나 누적 침묵이 30분(`STALL_NOTIFY_MS`)이면 `stall_escalated` 로그와 오너 DM `⚠️ [자가보고] … 응답 없이 N분째`를 턴당 한 번 보냅니다. 턴은 자동으로 끊지 않고 끊으려면 `!new`을 보냅니다.
  - **모니터 오리진(`monitor/…`)**: 무인 실행이라 자동 중단하고 멈춘 자식도 함께 종료해 다음 발사가 새 세션으로 시작하며, 오너 DM `🚨 [자가보고] … 중단했습니다`를 한 번 보냅니다.
    - 첫 출력 없이 기본 180초(`turnTimeouts.monitorFirstEventAbortSeconds`로 30~1200초 조정)를 넘기면 세션 검증(probe) 뒤 조기 중단합니다.
    - 출력이 나온 뒤에도 누적 침묵이 20분(`MONITOR_STALL_ABORT_MS`)이면 omp 턴을 abort하고 모니터 이벤트를 `failed`(재시도·최종 알림은 기존 규칙)로 남깁니다.
  - 임계값 상수는 `src/core/types.ts`에 있습니다. 데몬 재시작 뒤 카운터는 0부터라 같은 턴 알림이 한 번 더 갈 수 있습니다.
- **모델 공급자 한도**: 공급자 한도(429·rate limit·usage limit)가 omp 재시도 이벤트(`auto_retry_start`, `auto_retry_end`)로 감지되면 오너 DM `⚠️ 모델 공급자 한도 소진(<origin>): <오류 요약> — omp가 재시도·폴백 중…`를 24시간에 1회 보냅니다(모니터 턴 포함).
  - 폴백 적용은 로그 `retry_fallback_applied`로 남고, omp가 폴백 체인으로 모델을 바꾸면 모델 이름(원래→폴백)을 스레드에 한 번 알립니다.
- **OAuth 자격증명 비활성**: `omp usage --json`의 `disabledCredentials`에 없던 프로바이더가 나타나면 알림 대상에 `🔑 OMP OAuth 자격증명 비활성: <프로바이더>`를 한 번 보냅니다.
  - 계정 이름은 쓰지 않고 프로바이더 표시 이름만 씁니다. 같은 프로바이더가 목록에 남아 있는 동안은 다시 보내지 않고, 목록에서 사라졌다가 다시 나타나면 또 한 번 보냅니다.
  - 데몬이 처음 본 목록은 기록만 하고 알리지 않습니다(이미 있던 비활성을 새 장애로 오인하지 않도록). `quotaGate`가 켜져 `omp usage` 조회가 도는 곳에서 판정합니다.

## 아침 브리핑

밤사이 일어난 일과 오너가 정할 일을 모델 턴 없이 모읍니다(장부는 읽기 전용, 출력은 비밀 마스킹).

```
jabbu-pocket brief [--since <기간, 예: 12h>] [--json]
```

- `--since`는 `30m`·`12h`·`2d` 형식(기본 `24h`)이며 틀리면 exit 2입니다.
- `--json`은 같은 내용을 `{version, since, until, sections:[{id, title, items:[{text, lane?, taskId?, link?, at?, data?}]}]}` 객체로 냅니다.
- 빈 절은 생략하고 모두 비면 `밤사이 특이사항 없음` 한 줄만 나옵니다.
  - **작업 레인**: 기간 안에 반영·폐기·보류된 레인.
  - **[TASK]**: 완료·취소·실패·rework.
  - **승인·질문 카드 처리 결과**: 승인·거부·시간 초과·답변.
  - **지금 결정이 필요한 것**: 열린 카드, 머지·폐기 결정 대기·머지 막힘·PR 게시 대기, 멈춘 TASK PR 반영, `failed_ambiguous` 전달, `uncertain` 입력(기간과 무관하게 지금 열린 것).
  - **열린 건강 게이트**: `jabbu-pocket gates`와 같은 판정.
- 항목마다 레인 이름·TASK ID와 스레드 링크(서버가 하나로 정해졌거나 카드에 permalink가 있을 때)가 붙습니다.
- `morningBrief` 설정이 있으면 데몬이 cron 시각에 같은 내용을 알림 대상으로 보냅니다.
  - 마지막 처리 회차는 `<홈>/morning-brief.stamp`에 적고(장부 스키마는 건드리지 않음) 처음 켠 때는 지난 회차를 소급하지 않습니다. 보내기에 실패하면 1시간 안에서 다음 스윕이 다시 시도하고 그 시간을 넘긴 회차는 건너뜁니다.
- **자리비움 다이제스트**: 오너(Discord)의 직전 메시지 시각을 장부 커서 `away:owner-last`에 둡니다.
  - 다음 메시지가 `channels.discord`의 `awayAfter`(기본 `3h`, `10m`~`30d`) 이상 뒤에 오면 그 사이의 같은 절들과 `awayChannelIds`(서버 텍스트 채널 ID, 최대 20개) 방의 집계를 모델 턴 없이 알림 대상에 한 번 보냅니다. 두 키는 재시작 때 반영합니다.
  - 집계는 남 N건·오너 M건과 마지막 타인 메시지 160자이고 방당 500건·호출 20회·30초 상한이 있으며 못 읽은 방은 한 줄로 적습니다.
  - 첫 메시지, 자율·피어·주입 행, `!stop` 같은 명령 글은 복귀가 아니며 보낼 내용이 없으면 보내지 않습니다.

## 내장 정기 루틴

`routines` 설정으로 정해진 시각에 도는 정기 작업 세 가지를 등록합니다. 기본은 꺼짐이고, 최상위 `routines` 아래에 켤 루틴 블록만 둡니다.

```json
{
  "routines": {
    "ownerDistill": { "cron": "15 23 * * *", "hours": 24 },
    "selfRetro": { "cron": "30 23 * * *", "repos": ["/home/<user>/work/jabbu-pocket"] },
    "memoryAudit": { "cron": "0 5 * * 0", "limit": 30, "keepSnapshots": 4 }
  }
}
```

- `ownerDistill`(관찰지 증류): 오너 발화·전달 기록을 관찰지(`owner.md`)와 교정 장부로 증류합니다. `hours`(훑을 기간)·`maxBytes`·`maxDecisions`(한 번에 쓰는 양)를 받습니다.
- `selfRetro`(자체회고): 로그·장부·세션 비용·실험 결과를 모아 회고를 씁니다. `hours`(훑을 기간, 기본 24)와 `repos`(대상 저장소, 없으면 `저장소 미설정` 한 줄)를 받습니다.
- `memoryAudit`(기억 교정): Mnemopi 기억의 잡음과 미검증 claim을 감사해 교정합니다. `limit`(한 번에 볼 claim 수, 기본 30·최대 40)·`keepSnapshots`(같은 은행 스냅샷을 남길 수, 기본 4)를 받습니다.
  - 은행은 `--bank`로 지정하거나 `--banks-root`(기본 `~/.omp/agent/memories/mnemopi/banks`) 아래 `*/mnemopi.db` 가운데 `working_memory.metadata_json`의 cwd가 설정 `workspaceDir`과 같은 행이 가장 많은 은행을 자동으로 고릅니다. 단계 명령 모두 `--bank`·`--banks-root`를 받고 `--now <ISO8601>`로 기준 시각을 덮어쓰며(시간대가 없으면 설정 `timezone`), 은행 DB는 읽기 전용으로만 엽니다.
  - 스냅샷은 `<홈>/backups/memory-audit/<은행>-<YYYYmmdd-HHMMSS>.db`에 남기고 같은 은행의 최신 `keepSnapshots`개만 유지합니다. 판정 파일은 `<워크스페이스>/memory-audit/<YYYY-MM-DD>.md`, 검사 이력은 `<워크스페이스>/memory-audit/state.json`(`{id: {audited_at, sha256, verdict}}`, 같은 id·같은 내용 30일 쿨다운)입니다.
  - 기억을 고치기 전에 스냅샷을 뜨고, 은행을 못 찾거나 못 열어 실패하면 기억을 하나도 고치지 않습니다. claim `무효`+`교체`가 0이면(잡음 무효화만 있었던 주) 답을 `[SILENT]`로 끝냅니다.

세 블록 모두 `enabled`·`cron`·`channel`·`copyChannel`·`model`·`thinking`을 받습니다. 기본 cron은 위 예시와 같고 설정 시간대(`timezone`)를 따르며, 값은 재시작 없이 `reload`로 반영됩니다. 세 루틴 모두 내장 구현이 있어 `routine list`의 implemented가 `yes`입니다.

```sh
jabbu-pocket routine list [--json]
jabbu-pocket routine run ownerDistill
jabbu-pocket routine collect ownerDistill --hours 6
jabbu-pocket routine collect ownerDistill --after-id 12345
jabbu-pocket routine snapshot ownerDistill
jabbu-pocket routine check ownerDistill --max-bytes 12288 --max-decisions 12
jabbu-pocket routine collect selfRetro --hours 24
jabbu-pocket routine check selfRetro
jabbu-pocket routine verify ownerDistill
jabbu-pocket routine corrections validate
jabbu-pocket routine corrections report --days 14 --min 1 --json
jabbu-pocket routine collect memoryAudit --limit 30
jabbu-pocket routine snapshot memoryAudit
jabbu-pocket routine check memoryAudit
jabbu-pocket routine find memoryAudit --since 2026-11-15T05:02:00+09:00
jabbu-pocket routine verify memoryAudit --record
```

`collect`·`snapshot`·`check`·`find`·`verify`는 이 프로세스에서 바로 돌고 성공이면 stdout·종료 코드 0, 실패(문제 발견·`jabbu.db`나 은행 없음)면 stderr·1입니다.

- `collect <이름>`: 내장 수집기가 `jabbu.db`를 읽기 전용으로 열어 최근 오너 inbound와 그 답변 기록을 모읍니다.
  - 오너 발화는 2000자, 전체는 24KiB에서 자르고, 잘렸으면 마지막 inbound id를 알려 주므로 `--after-id <그 id>`로 이어서 받습니다.
  - 비밀 모양(토큰·키)은 마스킹하고, 시각은 설정 시간대의 `MM-DD HH:MM`으로 적습니다.
  - 훑을 기간은 `--hours`(기본 24)로 덮어씁니다. `jabbu.db`가 없으면 그 이유를 stderr에 쓰고 1로 끝납니다.
  - `selfRetro`는 로그·장부·세션 비용·교정 재발·실험과 `repos`의 git 기록(커밋·Revert/hotfix)을 한 장으로 모읍니다. 전체는 24KiB에서 자르고, `--json`은 `{ok, hours, truncated, text, alerts}` 한 줄을 냅니다.
  - `memoryAudit`는 은행 DB를 읽기 전용으로 열어 네 절을 씁니다.
    - `## 소스 상태`: 은행 이름·경로, state ok/missing/error.
    - `## 지표`: working·episodic 전체·유효·무효화 수와 분류별 유효 수.
    - `## 잡음`: 유효한 모니터 턴 기록, 최대 10개.
    - `## 후보`: 아직 검사하지 않은 claim, 회상순.
    - 후보 미리보기는 1500자, 전체 출력은 50000자에서 자르고 비밀 모양은 가립니다. `--limit`(기본 30·최대 40)와 `--now`로 덮어쓰며, 은행을 못 찾아도 절만 쓰고 0으로 끝납니다.
- `snapshot <이름>`: `owner.md`를 `owner-history/YYYY-MM-DD.md`로 하루 한 장 남깁니다. 같은 날 파일이 이미 있으면 덮어쓰지 않고 그대로 둡니다. `owner.md`가 없으면 실패입니다.
  - `memoryAudit`는 은행 파일을 위에 적은 스냅샷 경로로 복사해 그 경로를 냅니다. 최신 `--keep-snapshots`(기본 4)개만 남기고, 은행을 못 찾거나 복사가 실패하면 1로 끝납니다.
- `check <이름>`: `owner.md`의 다섯 절(선호·말투, 지금 관심사, 결정 기록, 피할 것, 관찰 갱신 기록) 존재와 순서, 항목 날짜 `(MM-DD)` 형식, 12KB 크기, 결정 기록 개수(`--max-decisions`, 기본 12), `지금 관심사` 14일 경과, 그날 스냅샷 대비 결정 사실 유실을 본 뒤 교정 장부 형식까지 검사합니다.
  - 통과하면 `OWNER_OK` 한 줄, 문제가 있으면 문제마다 `OWNER_PROBLEM <코드>` 한 줄과 장부 문제 `LEDGER_PROBLEM <사유>` 줄을 냅니다. 크기 상한은 `--max-bytes`(기본 12288)로 덮어씁니다.
  - `selfRetro`는 `reflections/<날짜>.md`의 존재·비어 있지 않음·비밀 모양 없음과 `candidates.jsonl` 줄마다 JSON 1건인지·비밀 없음을 봅니다. 통과는 `SELF_OK` 한 줄, 문제는 `SELF_PROBLEM <코드>` 줄입니다.
  - `memoryAudit`는 판정 파일(기본 `<워크스페이스>/memory-audit/<YYYY-MM-DD>.md`, 위치 인자나 `--file`로 바꿈)의 머리 줄(`# 기억 교정 YYYY-MM-DD`)·`은행:`·`스냅샷:`·`## 판정` 표를 검사합니다. 표는 1~50행·6열이고 ID는 중복 없는 16자리 소문자 16진수이며, 분류·회상·판정 값과 `교체` 행의 교체 id, 근거 출처 태그를 봅니다. 통과하면 아무것도 쓰지 않고 0으로 끝나며, 문제가 있으면 stderr에 `줄 <n>: <사유>`를 쓰고 1로 끝납니다.
- `verify <이름>`: `ownerDistill`·`selfRetro`의 verify 단계는 아직 없습니다. 그 역할은 `check`(와 관찰지 증류에서는 `corrections validate`)가 맡습니다.
  - `memoryAudit`는 verify가 있습니다. 판정 파일을 먼저 형식 검사한 뒤 은행과 대조해 `무효`·`교체` 행이 실제로 무효화됐는지(교체면 `superseded_by`와 교체 메모의 유효성까지)와 `유지` 행이 무효화되지 않았는지 봅니다. 같은 파일의 무효·교체로 설명되는 episodic 파생 행은 `연쇄 <id>` 줄로 알립니다.
  - 통과는 `검증 통과 <n>행`, 불일치는 줄마다 사유를 stderr에 쓰고 1로 끝납니다. `--record`면 판정 결과(`audited_at`·`sha256`·`verdict`)를 state.json에 합칩니다. 형식이 틀리면 은행은 고치지 않습니다.
- `find <이름>`: `memoryAudit` 전용입니다. `--since <ISO8601>` 뒤에 남긴 교체 메모(`source`가 `coding-agent-retain`이고 본문이 `기억 교정 `로 시작하는 기억) 가운데 가장 최근 것의 id 한 줄을 냅니다. 없으면 1로 끝납니다.

`routine corrections`는 `corrections/`의 규칙 표 `rules.tsv`(`id`·`text`·`source` 세 열)와 기록 `ledger.jsonl`(한 줄 한 JSON)을 다룹니다.

```sh
jabbu-pocket routine corrections rule-add --id r-tone-short --text "답은 짧게" --source owner.md
jabbu-pocket routine corrections add --inbound-id 12345 --rule r-tone-short --miss "장황하게 답함"
jabbu-pocket routine corrections validate
jabbu-pocket routine corrections report --days 14 --min 1 --json
```

- `rule-add`: `--id`(`r-`로 시작하는 kebab), `--text`(한 줄), `--source`(`owner.md`·`persona`·`soul`·`RULES §n`·`new`)로 규칙을 추가합니다. 같은 id가 있으면 거부합니다.
- `add`: `--inbound-id`·`--rule`·`--miss`(한 줄)로 오너 발화 하나의 규칙 위반을 기록합니다. 없는 규칙·중복 inbound·피어봇 발화·비밀 모양은 거부하고, 기록에는 날짜·스레드·인용(200자)이 함께 남습니다.
- `validate`: 두 파일의 머리글·열 수·id 형식·중복·날짜·없는 규칙·비밀 모양을 검사합니다. 파일이 없으면 빈 장부로 보고 정상입니다.
- `report`: 최근 `--days`(기본 14)일 기록을 규칙별로 세어 `--min`(기본 1) 이상만 보여 줍니다. `--json`이면 한 줄 JSON으로 냅니다.

`jabbu-pocket doctor`는 `routines`가 설정돼 있을 때 두 가지를 경고합니다.

- `routine_manual_monitor_overlap`: 켜 둔 루틴과 같은 일을 하는 활성 모니터가 있습니다.
- `routine_order_inverted`: `ownerDistill`과 `selfRetro`가 같은 날 도는데 `ownerDistill`이 더 늦게 도는 하루 한 번 cron입니다.

경고는 안내일 뿐이라 수동 모니터를 지우지 않습니다. 옮길지는 오너가 정합니다.

## 프롬프트 캐시 감시와 TASK 파일 겹침 알림

- **캐시 미스**: omp 호출(assistant `message_end`의 `usage`)마다 직전 호출의 접두(`cacheRead + cacheWrite`)를 이번 호출이 얼마나 다시 읽었는지 봅니다.
  - 직전 접두·못 읽은 양이 모두 2만 토큰 이상이면 로그 `cache_miss`(`reason`·`missed`·`cacheWrite`·`costCacheWrite`·`gapSec`·`model`)를 남깁니다.
  - 원인은 다음 순서로 정합니다: `model_switch`(공급자·모델 변경) → `compaction`(자동 압축·`!compact`) → `expired`(anthropic 1시간 초과) → `compaction`(이번 프롬프트 전체가 직전 접두보다 2만 토큰 이상 짧음: 압축 이벤트가 호출보다 늦게 와도 이력이 다시 쓰인 것) → `child_restart`(omp 자식이 새로 뜸) → `unexplained`.
  - 세 사용량(`input`·`cacheRead`·`cacheWrite`)이 모두 0인 응답(중단·오류로 요청이 모델에 닿지 않음)은 호출로 세지 않습니다. 데몬이 재시작해도 세션의 마지막 assistant 기록으로 기준을 다시 잡아 재시작 뒤 첫 호출도 판정합니다.
- 대화 턴에서 `child_restart`·`unexplained` 미스가 15만 토큰 이상이면 그 턴 스레드에 `⚠️ 프롬프트 캐시 재작성 312k 토큰(≈$2.51) — 원인 child_restart`를 대화방마다 24시간에 1회 올립니다. 그 호출의 캐시 신규 기록이 0이면 `⚠️ 프롬프트 캐시 미스 302k 토큰 — 원인 unexplained`처럼 읽지 못한 양을 적습니다. agy 응답은 한 턴의 모델 호출을 합산한 사용량이라 뺍니다.
- `child_restart` 로그에는 원인 필드가 붙습니다.
  - `jabbu_prompt_changed`는 이번 스폰 프롬프트 해시를 직전 스폰의 것과 견줍니다(세션 디렉터리의 `.jabbu-spawn-prompt.sha256`에 보관해 데몬 재시작 뒤에도 비교).
  - `omp_digest_changed`는 자식이 뜬 뒤 omp가 세션 파일에 쓴 `system-prompt-digest`를 그 전 마지막 것과 견줍니다.
  - 값은 `true`·`false`·`unknown`이며 다른 `reason` 줄에는 붙지 않습니다.
- **식은 캐시 회전**: 접두가 `coldResumeRotateTokens`(기본 150000, 0이면 끔, 설정 reload 즉시 반영) 이상이고 마지막 호출 뒤 캐시 보존 시간을 넘겨 새 턴이 오면 그 턴은 새 epoch(새 세션)에서 시작합니다.
  - 채팅 대화에만 적용하며 모니터·TASK·레인과 agy 봇은 제외합니다.
  - 받은 요청은 새 epoch로 옮기고 첫 프롬프트에 이전 epoch의 문답과 이전 세션 파일 경로를 8000자 안으로 붙입니다.
  - 스레드에 `-# 오래 쉰 대화라 새 세션으로 이어 갑니다`를 한 줄 올립니다. 로그는 `epoch_new reason=cold_resume`이고 회전한 턴에는 아래 식은 캐시 알림을 내지 않습니다.
  - 세션 파일을 못 읽으면 회전하지 않고 `cold_resume_baseline_failed` 경고만 남깁니다.
- **식은 캐시**: 20만 토큰 이상 대화가 마지막 호출 뒤 캐시 보존 시간(anthropic 1시간)을 넘겨 새 턴을 시작하면 그 턴 스레드에 `ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k, 마지막 호출 3시간 전). 이번 턴에 약 $2.50 재작성 — 새로 시작하려면 /new-jabbu`를 한 번 올립니다(같은 기준에서는 다시 내지 않고 단가를 모르면 금액은 뺌).
- **TASK 파일 겹침**: TASK 스윕(1분)마다 같은 저장소(경로 또는 git common dir)의 로컬 활성 TASK 둘이 `docs/tasks/**` 밖의 같은 파일을 고치는지 봅니다. 대상은 베이스 `origin/HEAD`→`main`→`master`와의 merge-base 이후 diff와 미커밋·추적 안 된 파일입니다.
  - 겹치면 두 TASK 스레드에 `⚠️ 파일 겹침: T-A와 T-B가 <경로>를 함께 고칩니다. 먼저 끝나는 쪽을 랜딩한 뒤 다른 쪽을 rebase하세요.`를 겹친 경로 묶음마다 한 번 올리고 두 워커에 범위를 최소로 하라는 프롬프트를 한 번 보냅니다.
  - 워커가 일하는 중·대기 중이거나 동결 중이거나 같은 스윕에 다른 프롬프트를 받았거나 전송이 실패하면 기록하지 않고 다음 스윕에 다시 봅니다(`task_overlap_remind_deferred`).
  - 원격 TASK는 판정하지 않고 경로를 읽지 못한 TASK는 그 스윕에서 빠집니다(`task_overlap_skipped`).
- 캐시 알림은 모니터 오리진에 내지 않고(캐시 미스는 로그만) 끄는 설정이 없습니다. "24시간 1회"·"같은 기준 1회" 상태는 메모리에만 있어 데몬 재시작 직후 한 번 더 나갈 수 있습니다.

## 스킬 리뷰

`!distill`은 지금 대화의 세션 내용을 바로 리뷰합니다. 별도 omp 자식이 최근 대화를 읽고 재사용할 절차나 오너가 고친 반복 행동 규율을 스킬로 제안합니다.

- 리뷰가 돌고 있으면("이미 리뷰 중") 새로 시작하지 않고, 동결 중에도 하지 않습니다("동결 중이라 하지 않았습니다", `skill_review_skipped_frozen`, `trigger=distill`). 세션 내용이 없는 대화방(예: 채널 최상위 — 채널 대화는 스레드마다 따로 세션)에서는 스레드 안에서 보내라고 답합니다. 피어 봇 글에 든 `!distill`은 명령이 아닙니다.
- 승인 카드는 `!distill`을 친 대화방에 오며 제안이 없어도 "제안할 만한 절차가 없었어요" 안내가 같은 방에 옵니다.
- 제안은 `~/.jabbu/skills-pending/`에 0600으로 저장됩니다. 승인 버튼을 눌러야만 `~/.omp/agent/managed-skills/<이름>/SKILL.md`로 설치되며 거부·무응답이면 설치하지 않습니다. omp가 `learn`·`manage_skill`로 만드는 스킬과 같은 폴더라 판 보관·주간 보고·90일 미사용 보관(omp-skill-curator)이 같이 적용됩니다.
- 채택 게이트: 모든 제안은 `evidence`(이 대화에서 그 절차가 실제로 통했다는 근거)와 `checks`(발동해야 할 상황·발동하면 안 되는 상황 짝 2~4개)를 갖춰야 하고, 없으면 승인 카드까지 못 가고 폐기됩니다.
- 승인 카드에 근거와 검증 짝 수가 보이고 설치되는 SKILL.md의 `## 채택 검증` 절에 짝·롤백 안내와 다른 모델 경로(GLM 크론 모니터 등)로 이식하기 전 재검증 규칙이 기록됩니다.
- 덮어쓰기 설치는 먼저 직전 내용을 `<스킬>/revisions/<타임스탬프>.md`로 보존합니다. `jabbu-pocket skills rollback <이름>`으로 되돌리며 현재 내용은 개정 슬롯에 남아 다시 되돌릴 수도 있습니다.
- 리뷰 1회는 모델 토큰을 소모합니다.

## 개선 후보 장부

자체회고가 찾은 문제가 여러 날 되풀이되면 데몬이 개선 후보로 올립니다. 모델 없이 장부를 정해진 규칙으로 접기만 하고 규칙·페르소나 파일은 고치지 않습니다(승인은 실험 등록까지, 수선은 따로).

- 장부 `<workspaceDir>/candidates.jsonl`은 한 줄이 한 이벤트(덧붙이기만)이고 회고는 문제마다 `seen` 한 줄을 남깁니다.

  ```json
  {"v":1,"ts":"2026-11-13T14:30:00Z","key":"backfill-dead-origin","event":"seen","day":"2026-11-11","kind":"fix","evidence":"reflections/2026-11-11.md#문제1","summary":"죽은 origin 커서 백필 실패 60건"}
  ```

  - `key`는 원인 클래스 1개=1키 kebab-case, `kind`는 `rule`·`fix`·`persona`입니다.
  - 파서는 일회성 사건 조각인 날짜(`2026-12-07`·`20261207`)와 작업·PR·이슈 번호(`t-YYYYMMDD-NN`·`l-…`·`pr-N`·`issue-N`)를 떼어 내 정규화하며 원인 클래스가 안 남거나 `v`가 1이 아니거나 깨진 줄은 건너뜁니다.
  - 데몬이 `proposed`(`via` `log`·`card`)·`approved`(`experiment` E-ID)·`rejected` 줄을 덧붙입니다.
- 관찰지 증류(교정 장부 기록) 모니터를 자체회고보다 앞 시각에 두면 당일 교정이 당일 회고에 반영됩니다.
- 데몬은 5분마다 장부를 접어, 최근 `windowDays`일 안에 서로 다른 날 `minDays`일 이상 `seen`된 key를 후보로 봅니다(같은 날은 1일, 창 밖 날짜는 세지 않음). 반복 일수가 많은 순으로 1장까지 올리되, 동결·drain 중이거나 앞서 띄운 카드가 아직 열려 있으면 올리지 않습니다.
- 후보는 오너 DM에 승인 카드로 올라가며 카드 문구는 토큰 모양을 가립니다.
  - 승인하면 `approved`와 함께 `<workspaceDir>/experiments.md` 끝에 `## E-YYYYMMDD-NN` 골격(판정일 +7일, `판정: 대기`)을 덧붙입니다.
  - 거부하면 `rejected`를 남기고 무응답 만료면 장부를 그대로 둡니다.
- 데몬은 한 시간마다 실험 장부(`<workspaceDir>/experiments.md`)에서 종결된 항목(`효과`·`미달`·`반증`·`보류(종결)`)을 판정 날짜 7일 뒤 월별 보관 파일 `experiments-archive-YYYY-MM.md`(같은 폴더, 판정 날짜의 달)로 옮겨 장부에 진행 중인 실험만 남깁니다.
  - 장부가 100KiB를 넘으면 30일 넘은 항목도 판정과 상관없이 원문 그대로 옮기며, 보관 파일을 먼저 쓰고 장부를 원자적으로 다시 씁니다. 예전 단일 보관 파일 `experiments-archive.md`는 둡니다.
  - 기준 날짜는 판정이 `효과`·`미달`·`반증`·`보류(종결)`이면 판정 날짜, 그 밖(`대기`·`보류`·판정 없음)이면 항목 id의 날짜이고, 이런 항목은 보관 사본 머리에 ` (판정 없음)` 표지가 붙습니다.
  - 30일 이하 항목은 상한을 넘어도 옮기지 않습니다. 그래도 넘으면 로그 `experiments_over_cap`을 하루 한 번 남기고 `doctor`가 상한의 90%부터 경고합니다.
- **운영 변경 자동 기록**: 오너 승인 카드로 스킬을 설치(`create`)·갱신(`patch`)하면 데몬이 `experiments.md` 끝의 `## 운영 변경 기록` 절에 한 줄을 남깁니다.
  - 줄 형식은 ``- YYYY-MM-DD 스킬 신설|갱신 `<이름>` — 승인 카드 설치(자동 기록, 실험 아님)``입니다. 실험이 아니라 가설·지표·판정 줄이 없고 회전은 `## ` 경계에서 항목을 끊으므로 보관 대상이 아닙니다.
  - 같은 날 같은 줄은 다시 쓰지 않고, 쓰기가 실패하면 로그 `ops_change_record_failed`만 남기고 설치는 유지합니다.
  - **자동 갱신 예외 기준**: `apply` 영수증(`apply-*.json`)·`omp` 업데이트·`omp-superkit` 갱신·설정 `reload`처럼 설치를 따라 도는 정기 자동 갱신은 기록하지 않습니다(쌓이면 없애려는 잡음이 돌아옵니다).
- **주간 Top-1 수선 초안**: 데몬이 한 시간마다 후보 장부를 최근 14일 창으로 접어 `rule`·`fix` 후보 중 반복 일수가 가장 많은 1건을 고릅니다(동률이면 key 순, 이미 승인된 key 제외).
  - 그 ISO 주에 초안이 없으면 `<workspaceDir>/weekly-repair-draft-YYYY-Www.md`를 만들고 있으면 다시 쓰지 않습니다.
  - 초안에는 후보 key·종류·반복 일수·근거, 수선 범위 제안, 검증 명령, 반증 기준이 들어가고 모델은 부르지 않습니다. 글일 뿐 자동 실행·규칙 수정은 없고(D21) 착수는 오너가 `[TASK]`로 등록합니다.
- 한 번 올린 후보(만료된 카드)·한 번 거부한 후보는 7일(`snoozeDays`) 뒤 다시 후보가 됩니다. 승인한 후보와 두 번 거부한 후보는 다시 올리지 않고 이후 `seen`이 와도 되돌아가지 않습니다.
- 값은 코드 상수 `DEFAULT_CANDIDATES`(3일 이상 반복, 14일 창, 카드 1장, 7일 스누즈)이고 설정 키는 없습니다.
