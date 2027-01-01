# 모니터·정기 루틴·건강 게이트

[← 사용 설명서](guide.md)

## 모니터

봇이 묻지 않아도 정해진 때에 omp 턴을 돌려 오너 DM 최상위에 `⏰ <이름>` 메시지로 알립니다. CLI나 오너 DM 세션의 host tool `jabbu_monitor_add`/`jabbu_monitor_list`/`jabbu_monitor_remove`("1분 뒤에 …라고 알려줘", "매일 …")로 관리하며 스펙 검증은 같습니다. 서버 스레드·모니터·레인 세션에는 이 도구가 없어 모니터가 모니터를 만들 수 없습니다.

```sh
bun src/main.ts monitors add --json '{"name":"아침","trigger":{"kind":"cron","schedule":"30 9 * * *"},"instruction":"오늘 일정 요약"}'
bun src/main.ts monitors add --json '{"name":"한번","trigger":{"kind":"at","at":"2026-12-01T09:00:00"},"instruction":"…"}'
bun src/main.ts monitors add --json '{"name":"디스크","trigger":{"kind":"script","command":["/home/me/.jabbu/scripts/disk.sh"],"intervalMs":300000},"instruction":"…","overlap":"skip"}'
bun src/main.ts monitors list [--json]
bun src/main.ts monitors show <id|이름>   # 모니터 1개 JSON
bun src/main.ts monitors update <id|이름> --json '{"enabled":false}'
bun src/main.ts monitors test <id|이름>   # 지금 한 번 발사(script는 검사부터 실행하고 상태·해시도 예약 점검처럼 기록. 도는 동안 모니터가 바뀌면 `"dropped":"monitor_changed"`와 종료 코드 1)
bun src/main.ts monitors remove <id|이름>
```

예시 모니터 [`examples/monitors/weekly-improvement/`](../examples/monitors/weekly-improvement)(주간 개선 회의) 설치: ① 파일 안 `@JABBU_HOME@`을 자기 홈으로 바꾸고, ② `collect.py`·`meeting.py`·`procedure.md`를 `<홈>/scripts/weekly-improvement-<원래 이름>`에 두고, ③ 바꾼 `monitor.json`을 `monitors add --json`에 넘깁니다.
  - `procedure.md`의 `@REVIEWER_MODEL@`은 제안자(봇 기본 모델)와 다른 공급자의 검토 모델 id로 바꾸고 없으면 그 줄을 지웁니다(자세히는 그 디렉터리 README). 예시 모니터 셋(`weekly-improvement`·`memory-audit`·`model-review`(주간 모델 점검))은 `model`이 없어 봇 기본 모델로 돕니다.

### 트리거

- `cron`: 5필드. 기본 시간대는 설정 `timezone`(등록 때 trigger에 채워 저장), trigger `timezone`으로 모니터별 변경. 재시작 뒤 밀린 발사는 최근 24개·24시간 이내만 다시 돌리고 나머지는 건너뜀으로 기록합니다.
  - 게이트(`command`) 없는 cron은 하루 최대 4회(시 슬롯 × 분 슬롯)까지이며 넘으면 거부합니다. 예: `0 */6 * * *`. 더 자주 돌리려면 `command` + `deliver:"verbatim"` 또는 `kind:"script"`를 씁니다.
  - `command`(선택): `{"kind":"cron","schedule":"0 8 * * *","command":["/home/…/.jabbu/scripts/brief.sh"],"timeoutMs":900000}`. 슬롯마다 스크립트를 한 번 실행해 stdout을 턴 없이 그대로 올립니다.
    - `deliver: "verbatim"` 필수(없거나 `turn`이면 거부). 스크립트 검사·환경은 `script` 트리거와 같습니다. `timeoutMs`는 정수 1000~1800000(기본 60000)이고 `command` 없이 주면 거부합니다.
    - 0이 아닌 종료·시간 초과는 재시도 없이 `failed_no_retry`가 되고 오너 DM에 사유(stdout 첫 줄, 시간 초과면 `timed out after <n>s`)를 한 번 알립니다.
    - 종료 코드 0에 빈 출력이거나 마지막 줄이 `{"wakeAgent": false}`면 게시 없이 `no_report`. `[SILENT]`·`NO_REPORT`는 해석하지 않고 그대로 올립니다.
    - 성공한 명령은 다시 실행하지 않습니다. 결과 글이 만료되거나(24시간 안에 못 보냄) 올릴 곳이 없으면 `failed_no_retry`로 닫고 실패 알림을 한 번 보냅니다. 만든 결과를 다시 올리지는 않습니다.
    - 데몬이 멈추면 도는 명령을 끊고 다음 기동에서 다시 실행합니다(글은 한 번만 나감). 그 사이 모니터를 껐으면 다시 실행하지 않습니다.
    - `update`에서 `command`를 빼면 이전 값을 잇습니다. 턴 모니터로 되돌리려면 `{"trigger":{"command":null},"deliver":"turn"}`. `monitors test`는 이벤트만 넣고 명령은 데몬이 실행합니다.
- `at`: ISO 시각. 오프셋이 없으면 설정 `timezone` 벽시계로 읽고 한 번 발사 뒤 꺼집니다. 24시간 넘게 지난 시각은 실행하지 않습니다. 발사 시각에 밀린 실행이 24개면(`overlap=skip`은 앞 실행이 남아 있으면) 꺼지지 않고 자리가 날 때까지 기다렸다가 한 번 발사합니다. 기다린 시간이 24시간을 넘거나 데몬이 재시작해도 같고, 기다리기 시작할 때 `monitor_at_held_backlog`를 한 번 남깁니다.
- `script`: `~/.jabbu/scripts` 아래 실행 파일만. `intervalMs`는 60000 이상 366일 이하 정수, 실행은 60초 제한입니다.
  - exit 0이면 조건 성립으로 보고 stdout(8000자까지)을 자료로 전달합니다. stderr는 판정에 안 쓰고 마지막 2000자를 `monitor_script` 로그에 붙입니다(로그 줄은 결과가 바뀔 때·성립·오류·시간 초과·stderr가 있을 때만).
  - 스크립트는 데몬 환경을 물려받지 않고 `PATH`·`LANG`·`HOME`·`JABBU_HOME`(봇 홈)·`JABBU_MONITOR_ID`(모니터 id)만 받습니다. 🔄 새로고침 버튼(`refreshButton`)으로 발사한 실행에만 `JABBU_MONITOR_REFRESH=1`이 더해집니다(스크립트가 이 값을 보고 자기 '바뀐 게 없으면 건너뜀' 판정을 건너뛰게 하는 용도이며, 예약 실행·`monitors test`에는 없습니다).
  - `fire`(기본 `"edge"`): 성립하지 않던 상태(exit≠0 또는 첫 관찰)에서 성립으로 바뀔 때 한 번 발사하고 다시 실패하면 재무장합니다. `"every"`는 성립한 검사마다 발사합니다.
  - `once: true`: 첫 발사 뒤 꺼집니다(일회성 "…되면 알려줘").
  - `suppressUnchanged: true`: 성립한 실행의 stdout이 직전과 sha256까지 같으면 에이전트를 깨우지 않고 `no_change:<해시8>`로 기록합니다. 해시는 호출 전에 저장되어 omp가 실패해도 같은 변경을 다시 알리지 않고, 재무장 뒤(미성립 뒤 성립)는 같은 stdout이어도 다시 발사합니다.
  - **wake gate**: stdout 마지막 줄이 정확히 `{"wakeAgent": false}`면 에이전트 실행·전달을 모두 건너뜁니다(`wake_gate`). 건너뛴 검사는 `edge`를 소진하지 않고 `once`도 끄지 않으며 소진되는 것은 에이전트가 실제로 본 발사뿐입니다.
  - 결과를 보낼 곳이 없으면(`channel`도 없고 오너가 아직 말을 건 적도 없음) 발사를 쌓지 않고 cron처럼 `unroutable`로 건너뛰며 상태·해시만 갱신합니다(경고 `monitor_slots_skipped`는 모니터마다 한 번). `once: true`는 한 번뿐인 발사를 잃지 않게 보낼 곳이 생길 때까지 기다립니다.

### 옵션

| 필드 | 설명 |
| --- | --- |
| `name`, `instruction` | 이름(1~80자), 지시(4000자 이하) |
| `overlap` | `queue`(기본: 앞 실행이 끝나면 이어서, 24개가 밀리면 그 뒤 발사는 건너뜀. 한 번짜리 `at`은 기다림) · `skip`(앞 실행 중이면 건너뜀). 같은 발사 시각(슬롯)은 두 번 실행되지 않습니다 |
| `enabled` | 켜기·끄기. 켜진 모니터를 끄면 대기 중인 발사·재시도와, 한도 보류·동결·재시작 대기로 아직 보내지 않은 프롬프트를 버립니다(명령줄에서 꺼도, 모니터를 지워도 같음). 이미 보낸 실행은 끝까지 두되 실패하거나 재시작해도 다시 돌리지 않습니다. 다시 켜도 끄기 전 발사는 되살아나지 않습니다. 발사 뒤 저절로 꺼진 한 번짜리 모니터는 지시문을 고쳐도 남은 재시도를 그대로 합니다 |
| `channel` | Discord 채널 id(숫자 17~20자리). 결과를 오너 DM 대신 그 채널 최상위에 올립니다 |
| `copyChannel` | Discord 채널 id(숫자 17~20자리). 끝난 모든 실행의 사본을 그 채널 최상위에 더 올립니다 |
| `model`, `thinking` | 모니터 세션의 모델(`provider/id`)·thinking(`off\|minimal\|low\|medium\|high\|xhigh\|max`) 고정. 필드별로 대화방 선택보다 우선 |
| `deliver` | `turn`(기본) · `verbatim`. 아래 참고 |
| `procedureFiles` | 최대 5개 파일 경로(절대, 또는 workspaceDir 기준 상대). 긴 절차를 4000자 지시 밖에 두는 용도 |
| `refreshButton` | `true`면 verbatim 글 맨 아래에 오너 전용 🔄 새로고침 버튼을 답니다(기본 꺼짐). `deliver: "verbatim"`일 때만 허용 |

`monitors update`에서 `channel`·`copyChannel`·`model`·`thinking`·`procedureFiles`·`refreshButton`을 `null`로 주면 해제합니다. 모니터는 최대 100개입니다.

#### 옵션 상세

- `channel`: 긴 답의 나머지는 그 메시지 스레드에 달고 `<@사용자 ID>`는 실제 멘션이 됩니다. 안 정하면 등록한 Discord DM ID가 `channel`로 저장되어 결과가 그 DM에 새 글로 옵니다.
- `copyChannel`: 조용히 넘어간 실행은 마커 줄을 뺀 답(남는 게 없으면 `알릴 내용 없음`)으로 올리고 실패 알림은 복사하지 않습니다.
- `procedureFiles`: workspaceDir 또는 `~/.jabbu/scripts` 안의 일반 파일만(심볼릭 링크는 실제 경로로 판정, 밖이면 거부). 발사마다 디스크에서 다시 읽어 `[절차 파일 <경로>]` 블록으로 지시 뒤에 붙이고, 합계 64KiB까지(넘으면 잘림 표시)이며 못 읽는 파일은 `읽기 실패` 줄로 남기고 발사는 계속합니다.

`monitors list`는 cron 명령(`command=`·`timeout=`)과 설정한 옵션(`channel=`·`copyChannel=`·`model=`·`thinking=`·`procedureFiles=<개수>`·`refreshButton`·`fire=`·`once`·`state=`·`deliver=verbatim`)을 보이고 `monitors list --json`·`jabbu_monitor_list`는 `deliver`를 늘 보입니다. 장부가 없는 홈(데몬을 한 번도 안 띄운 새 설치)에서는 `list`·`show`·`update`·`remove`·`test`가 장부를 만들지 않고 빈 결과(`no monitors`, `monitor not found`)를 답하며 `add`가 장부를 만듭니다.

### 실행과 전달

- **매 발사 새 세션**: 쉬고 있던 모니터는 발사마다 새 세션으로 시작합니다(`!new`와 같음). 상태는 파일·스크립트 출력에 둡니다. 앞 턴이 도는 중 대기열로 들어온 발사는 그 세션을 이어 씁니다. 아직 못 보낸 발사가 대기 중이면 새 세션을 미루고, 가장 오래된 것이 1시간을 넘기면 새 세션을 열며 대기 행은 버립니다.
- **응답 억제**: 답의 첫 줄이나 마지막 줄(한 줄 답이면 전체)이 `NO_REPORT` 또는 `[SILENT]`면 게시하지 않고 결과만 저장합니다.
- **`deliver: "verbatim"`**(script 트리거, 또는 `command` 있는 cron — 이쪽은 필수): payload(스크립트 stdout 그대로)를 omp 턴 없이 `⏰ <이름>\n<payload>`로 올려 모델·provider 장애가 전달을 막지 않습니다. 채널·사본·재시도·전달 확인은 턴 모니터와 같고 쌓인 이벤트는 한 점검 주기에 모두 나갑니다. `NO_REPORT`·`[SILENT]`는 해석하지 않고(빈 payload만 `no_report`), `instruction`은 필수이나 설명으로만 남고 `model`·`thinking`은 저장만 됩니다. trigger를 script가 아닌 것으로 바꾸려면 같은 update에 `"deliver":"turn"`을 줍니다.
- **`refreshButton: true`**(verbatim만, 켜진 채 `deliver`를 `turn`으로 바꾸면 거부 — 같은 update에 `"refreshButton":null`을 함께): 글이 카드 여러 장으로 나뉘어도 **마지막 메시지 하나**에만 `🔄 새로고침` 버튼이 붙습니다(사본 채널의 글에는 없음). 오너가 누르면 그 모니터를 `monitors test`와 같은 수동 이벤트로 바로 발사하므로 overlap·`fire=edge`·`suppressUnchanged`에 막히지 않고, script는 `JABBU_MONITOR_REFRESH=1`을 받아 자기 비교를 건너뛴 채 결과를 올립니다(`{"wakeAgent": false}`로 끝나면 올리지 않음). script 새로고침이 올린 출력은 예약 점검이 본 것으로 기록돼, 다음 점검이 같은 출력을 또 올리지 않습니다(`suppressUnchanged`는 `no_change`, `fire=edge`는 이미 충족 상태). 조건 미충족이면 `edge`가 재무장되고, 끝까지 돈 점검은 연속 점검 오류 횟수도 지웁니다. 도는 동안 모니터가 꺼지거나 트리거가 바뀌면 결과를 버리고 그렇다고 답하며, 출력이 비었으면 올릴 내용이 없다고 답합니다. 누른 사람에게만 보이는 답이 접수·이미 실행 중(이벤트가 아직 남았거나 점검이 도는 중이면 새 이벤트를 넣지 않음)·앞선 실행이 재시도 대기 중(그 이벤트가 `failed`로 다음 재시도를 기다리는 중)·동결·꺼진 모니터(`enabled=false`면 발사하지 않음)·재시작 중(데몬 종료로 점검이 끊김)·조건 미충족(script가 0이 아닌 코드로 깔끔히 끝남 — 게시 안 함)·점검 실패(시간 초과·실행 오류)를 알려 줍니다. 오너가 아니면 다른 버튼과 같이 거절합니다. 새로 올라온 글에도 버튼이 다시 붙습니다.
- **실패**: 10분·1시간·4시간 뒤 재시도(`command` 있는 cron은 첫 실패에서 멈춤)하고 그래도 실패하면 알림 한 번 뒤 멈춥니다(`failed_no_retry`). 빈 답도 실패입니다. 데몬 재시작으로 끊긴 턴 실행은 도구를 호출했거나 세션 기록을 읽어 판정할 수 없으면(agy 대화 포함) 다시 돌리지 않고 바로 `failed_no_retry`가 됩니다. 도구를 안 썼거나 세션 기록이 아예 없으면 같은 간격으로 재시도합니다. 전송 결과를 알 수 없게 끝난 턴(`uncertain`)은 세션 기록으로 도구 호출 없이 실패했다고 확인될 때만 다시 돌리고, 기록이 없거나 못 읽거나 턴이 안 끝났으면 바로 `failed_no_retry`가 됩니다. 도구를 쓴 턴의 빈 답도 다시 돌리지 않습니다. 같은 모니터가 같은 오류(지속시간·4자리 이상 숫자를 정규화, 3자리 코드는 그대로 비교)로 다시 실패하면 24시간은 조용하고, 성공 실행이 인시던트를 해소하거나 모니터를 껐다 켜면 다음 실패부터 다시 알립니다.
- `!status`·`jabbu-pocket status`는 모니터 개수와 다음 발사(이름·봇 시간대 시각), 이어 7일 가용성 두 줄을 보입니다(`status --json`의 `slo`: `availabilityPct`·`unplannedGaps`·`maxGapMs`·`restarts`·`failedTurnsByCause`). `status --json`의 `inboundFailures24h`는 최근 24시간에 실패로 끝난 대화 턴을 실패 사유 코드별로 셉니다(기록된 사유가 없으면 `unknown`). 오너가 할 일이 있으면 `내 차례: 승인 대기 N건 · 다시 볼 레인 N건 · 머지 기다리는 레인 N건` 한 줄이 붙습니다(0건인 항목은 빠지고, 모두 0이면 줄이 없음; `status --json`의 `ownerAttention`). 봇이 판정 중인 레인과 CI를 기다리는 PR은 세지 않습니다.
  - 기록: 데몬이 스윕 때 5분마다 살아 있음 행을 `~/.jabbu/slo.db`(`jabbu.db`와 별개)에 남기고 시작 때 `boot`와 진행 중이거나 30분 안에 시작한 `apply`의 재시작 창을 기록합니다.
  - `slo.db`를 못 읽으면 상태에서 가용성 두 줄(`slo`)만 빠지고 나머지는 그대로 나옵니다. 데몬은 같은 오류를 로그 `slo_read_failed`에 한 번만 남깁니다.
  - 15분을 넘게 비면 공백이고, 재시작 창 안 공백은 안 세며 그 밖은 계획 밖 공백입니다. 15분 안에 끝난 재시작은 재시작 수에만 들어갑니다.
  - 실패 턴은 7일 `failed_notified` 입수 행의 알림 글로 한도·루프·재시작·기타를 나눕니다. 기록이 없으면 가용성은 `기록 없음`(null).
- 회상 블록(`저번에 말한 …`)이 3건·1200바이트 상한으로 맞는 기록을 뺐으면 끝에 `(관련 기록 N건 중 M건만 표시)`가 붙습니다.
- 실제 omp E2E: `JABBU_E2E_OMP=1 bun test test/monitor.e2e.test.ts`(토큰 소모).

## 약속 감시

모델이 오너에게 보낸 답에서 시각이 있는 약속("30분 뒤에 결과 알려드릴게요", "내일 9시에 다시 확인할게요", "I'll get back to you at 3pm")을 하고 턴을 끝냈는데 기한 + 5분까지 같은 대화에 아무 소식이 없으면, 데몬이 그 대화에 `[자동 후속] 약속 감시 #<id> …` 턴을 **한 번** 넣어 약속을 지키거나 못 지킨 이유를 알리게 합니다. 설정 키·명령은 없고 늘 켜져 있습니다. 약속은 `jabbu.db`의 `promises` 표에 남습니다.

- **읽는 때:** 오너 대화(DM·채널·스레드)의 턴 답이 전달 장부에서 `confirmed`가 된 순간입니다. 보내는 중이거나 실패한 글은 읽지 않고, 코어 공지·채팅 명령의 답·모니터·레인·`[자동 후속]`·피어 봇이 연 턴의 답도 읽지 않습니다. 같은 답을 두 번 읽어도(재시작) 약속은 한 번만 저장됩니다.
- **읽는 규칙(모델 없음):** 놓치는 것보다 엉뚱하게 깨우는 것이 나쁘므로 정해 둔 꼴 하나만 읽고 나머지는 모두 버립니다. 한 문장 안에 아래 셋이 다 있어야 합니다.
  - **봇 자신의 약속 말:** 알리기·답하기·보고하기·다시 확인하기의 `-ㄹ게요`·`-겠습니다`("알려드릴게요", "다시 확인하겠습니다"), `I'll`/`I will` + "let you know"·"get back to you"·"report back"·"check again" 같은 정해 둔 말. `예정입니다`·`거예요`·`겁니다`는 `드릴` 뒤에서만 칩니다. 남의 예정("CI가 3시에 끝날 예정입니다")은 약속이 아닙니다.
  - **끝까지 적은 기한:** "N분/시간/일 뒤·후", `에`·`까지`·`쯤`이 붙은 시각("오후 3시에", "15:00까지", "자정에")과 그 바로 앞의 날짜("내일", "토요일", "12/29", "29일"), "in N minutes/hours/days", "at/by 3pm"과 앞뒤의 날짜. "30분 안에"·"3시 전까지"·"3시 이후"·"within 30 minutes"는 읽지 않습니다.
  - **기한이 그 말을 바로 꾸밈:** 한국어는 기한이 절 맨 앞에 있거나("30분 뒤에 PR 확인하고 결과 알려드릴게요") 약속 말 바로 앞에 있을 때("결과는 30분 뒤에 알려드릴게요"), 영어는 약속 말 바로 뒤나 절 맨 앞에 있을 때입니다. 조회 범위("14:00-15:00 로그를", "3시까지의 내역을"), 지난 일의 시각("3시에 실패한 작업을"), 반복("매일 9시에", "30분마다")은 기한이 아닙니다. 시각 앞뒤에 다른 날("다음 주에 확인해서 3시에")이나 다른 시간대("UTC 기준으로")가 적혀 있거나 "N분 뒤"를 다른 일부터 세면("5시에 시작해서 30분 뒤에") 버립니다. 기한이 아닌 다른 말에 붙은 `마다`·`매일`("30분 뒤에 서버마다 확인해서 알려드릴게요")은 상관없습니다.
  - 숫자와 시각은 코드가 `timezone` 기준으로 계산하고 확정된 시각을 기준으로 잽니다. 문장당 하나(가장 이른 기한), 답 하나에 최대 4개입니다. 질문·제안("원하시면…")·부정·조건문("…면", "if")·과거형·코드 블록·인용·이미 지난 시각·7일을 넘는 기한·시각 없는 "끝나면 알려드릴게요"는 읽지 않습니다.
- **조용히 닫는 경우:** 기한 + 5분에 ① 같은 대화에서 그 답 뒤로 다른 오너 턴의 답이나 `[자동 후속]`으로 넣은 턴의 답(약속 감시·타이머가 연 턴과 피어 봇이 연 턴은 제외)이 전달됨(`followed`), ② 그 턴이 시작된 뒤로 그 스레드에 대기 행·타이머가 새로 걸렸거나 모니터가 만들어짐(`covered`. 그 대화의 스레드에 걸린 타이머·대기 행(해제·만료·재설정된 것은 제외, 이미 발사한 것은 포함)과 그 채널로 글을 올리는 모니터만 셉니다. 켜져 있거나 이미 발사한 모니터가 대상이고, 다른 대화의 모니터·타이머와 꺼진 채 한 번도 안 돈 모니터는 세지 않습니다), ③ `!new`로 대화가 새로 시작됐거나 `!stop`으로 멈췄거나 대화 기록이 없어짐(`!new`·`!stop`은 기한을 기다리지 않고 그 대화의 열린 약속을 바로 닫고, 그 뒤에 전달이 확정된 앞선 턴의 답도 약속으로 올리지 않습니다. 다른 스레드의 약속은 그대로입니다), ④ 스레드가 없어짐입니다. 약속한 그 턴이 이미 타이머·모니터를 걸었으면 처음부터 저장하지 않습니다.
- **깨우기:** 닫히지 않았으면 `[자동 후속] 약속 감시 #<id> — 기한 <시각>: 이 대화에서 "<약속한 문장, 마스킹 후 160자>"라고 약속했는데 …` 턴을 약속마다 한 번 넣습니다. 약속한 턴이 아직 돌고 있으면 깨우지 않고, 끝난 뒤 다음 점검에서 다시 봅니다. 재시작·점검으로 기한 여러 개가 밀렸어도 각각 한 번이고, 글을 올리지 못하면 다음 스윕에 다시 시도하되 5번까지만 합니다. 깨우는 글은 올라갔는데 아직 받은 글로 기록되지 않았으면 10분까지 기다린 뒤에 다시 시도하므로 같은 약속을 두 번 깨우지 않습니다. 같은 턴의 중간 답과 최종 답이 같은 약속을 되풀이하면 약속 하나로 두고 기한은 나중 것을 따릅니다. 동결(`freeze`) 중에는 다른 `[자동 후속]`처럼 풀릴 때까지 기다립니다.
- **기록:** 로그 이벤트 `promise_registered`·`promise_skipped`·`promise_closed`(사유 포함)·`promise_woken`에는 약속 문장을 남기지 않습니다.

## 건강 게이트와 자가 보고

`jabbu-pocket gates`는 아래를 읽기 전용으로 판정하며 상태는 셋 중 하나입니다.

- **열림**(`open`): 표의 조건에 걸림(하나라도 있으면 exit 1).
- **닫힘**(`closed`): 판정했고 문제 없음.
- **판정불가**(`unknown`): 판정 근거 없음.
  - 하트비트 스탬프(`~/.jabbu/sweep-heartbeat`)가 없으면 `sweep_stalled`·`monitors_stalled`가 판정불가(detail `stamp=missing`).
  - `jabbu.db`가 없으면 원장 게이트 8개(`inbound_starved`·`origin_silent`·`deliveries_overdue`·`deliveries_ambiguous_stuck`·`lanes_stuck`·`monitors_failed`·`monitors_stalled`·`turns_failing`)와 `channels.discord` 설정 채널 ID가 있을 때의 `discord_channels_unreadable`, `costCap.dailyUsd`가 있을 때의 `cost_cap`이 판정불가(detail `db=missing`).
  - 데몬이 한 번도 안 돈 새 설치가 이 상태입니다. 기본은 exit 코드에 영향이 없고 `--strict`면 판정불가가 하나라도 있을 때 exit 1입니다(데몬이 떠 있는지까지 보려면 `--strict`).

출력: 마지막 줄 `gates_done open=N unknown=M total=T`(열린 게이트가 있으면 ` opened=이름(detail),…`, 판정불가가 있으면 ` unknown_gates=이름,…`). `--ko`는 마지막 줄을 현황판과 같은 한국어 이름으로 냅니다(`게이트 1/21개 열림 — 레인이 24시간 넘게 멈춤·머지 대기(…) · 할 일: …`, 모두 닫히면 `게이트 N개 모두 정상`; 숫자는 `src/ops/gate-thresholds.ts` 상수에서 만들고 이름표에 없는 게이트는 이름 그대로, 판정불가가 있으면 ` · 판정 못 한 게이트 N개 — …`가 이어지며 종료 코드는 같음). `--json`은 `{ open, unknown, gates }`이며 `--json`과 `--ko`를 함께 주면 거부(2)합니다. `config.json`이 있는데 읽지 못하면 게이트를 하나도 판정하지 않고 종료 코드 2입니다(마지막 줄 `gates_done error=<코드> detail=…`, `--json`은 `{error, message, gates: []}`). 줄마다 `gate=<이름> state=<상태> detail=<상세>`가 먼저 나옵니다.

| 게이트 | 열리는 조건 |
| --- | --- |
| `backup_age` | 백업 성공 도장이 없거나 36시간(`BACKUP_MAX_AGE_MS`) 넘음. 기동 때 도장이 없으면 데몬이 첫 점검 전에 `jabbu-pocket backup`과 같은 로컬 백업을 한 번 만들고(`boot_backup_done`, 오프사이트 복제 안 함) 실패(`boot_backup_failed`)하면 열리며 알림(`stamp=missing`)에 `jabbu-pocket backup`과 백업 타이머를 켜라는 안내가 붙음 |
| `offsite_age` | config `offsite`가 있을 때만. `backups/offsite.ok`가 없거나 36시간 넘음(복제 멈춤). `ts=`는 원격 내용의 나이(로컬 도장 시각, 없으면 스냅샷 mtime)라 원격에 이미 있는 옛 백업을 다시 확인(`present`)해도 갱신되지 않음 |
| `sweep_stalled` | 스윕 하트비트가 3회 스윕(기본 45초, `SWEEP_STALLED_MS`) 넘게 갱신 안 됨(이벤트 루프 막힘·스윕 체인 사망) |
| `inbound_starved` | omp 이벤트(없으면 dispatch 시각)부터 10분 넘은 dispatched 턴. 이벤트가 이어지면 닫히고 만료 전 승인 카드(`expires_at` 안 지난 pending)를 기다리는 대화는 제외 |
| `origin_silent` | omp에 못 넘어가고 `pending`으로 15분 넘은 오너 메시지. 이벤트가 이어지는 턴 뒤 줄 선 메시지·만료 전 승인 카드 대기 대화·drain 중에는 닫힘. 열리면 `🚨 [자가진단]` DM |
| `deliveries_overdue` | 다음 전송 시각이 10분 넘게 지난 pending·inflight 배달(멈춘 `failed_ambiguous` 제외). 답 하나를 보내다 예외가 나고 채널 이력으로 확정하지 못하면 그 답만 `failed_ambiguous`('보냈는지 모름')로 기록하고 같은 묶음의 나머지는 계속 보냄 |
| `deliveries_ambiguous_stuck` | 24시간(`FRESHNESS_MS`, 오너가 `resend`로 되돌릴 수 있는 창) 넘게 붙잡힌 `failed_ambiguous` 배달(더 새것은 오너를 기다리는 정상 상태). 상세 아래 |
| `lanes_stuck` | 연결 끊긴 레인: 마지막 레인 활동이 24시간 넘은 working 레인 중 실행 중인 턴도 만료 전 승인 카드도 없는 것, 또는 활동 없이 24시간 넘게 머지가 대기(`pending`)·막힘(`blocked`)인 닫힌 레인(`unlanded`). 상세 아래 |
| `discord_disconnected` | `channels.discord`가 있을 때만. 게이트웨이가 10분 넘게 끊김(`discord_since`가 미래면 `ts_in_future`로 열림). 스탬프나 `discord` 필드가 없으면 판정불가(`stamp=missing`·`discord=missing`) |
| `discord_channels_unreadable` | `channels.discord`에 설정 채널 ID(`mentionFreeChannels`·`inlineReplyChannels`·`laneChannelId`·`escalationChannelId`·`logChannelId`·`alertChannelId`)가 있을 때만. 읽기 불가로 백필 격리된 설정 채널이 24시간 안에 있으면 열림(`unreadable=N channels=…`). `jabbu-pocket reload`가 격리를 풀고 즉시 다시 읽음 |
| `frozen` | `~/.jabbu/FROZEN`이 있음(`jabbu-pocket freeze`, detail `since=… reason=…`). `status`/`!status`에 `FROZEN · <since> · <by> · <reason>` 줄 |
| `omp_runtime` | `ompExecutable`이 없거나 디렉터리·읽을 수 없는 파일·실행 불가·`--version`에 `omp/<버전>` 없음(`doctor`·`gates`에는 `omp_executable_missing`, RPC 규약 v2를 못 내는 omp는 `omp_rpc_unsupported`). 업데이트 직후 5분 안에 자가진단 DM. `agent: omp`이고 `config.json`이 있을 때만 판정 |
| `disk_low` | 아래 경로의 디스크 여유가 5GiB 미만이거나 10% 미만(먼저 걸리는 쪽). 경로: 봇 홈(`~/.jabbu`), `~/.omp/agent`, `ompProfile`의 `~/.omp/profiles/<이름>/agent`(있을 때), 열린 레인 저장소(`meta.repo`, 없으면 `cwd`)이며 같은 디스크는 한 번만. detail은 가장 부족한 경로의 `path=… free_gib=… pct=…`, 둘 다 못 읽으면 닫힘 `statfs=unavailable` |
| `host_pressure` | 15분 평균 부하가 CPU 수의 2배 이상, 또는 `/proc/meminfo` MemAvailable이 MemTotal의 5% 미만, 또는 cgroup 메모리 예산 여유 10% 미만. 알림만 하고 작업 시작은 미루지 않음. 상세 아래 |
| `monitors_stalled` | 켜진 모니터의 다음 발사 시각이 15분 넘게 지남. drain 중·동결 중(detail `frozen`, 알림은 `frozen` 게이트)·구버전 데몬 하트비트면 닫힘. 동결 동안 밀린 발사는 해제 시각(`~/.jabbu/unfrozen-at`)에 예정된 것으로 쳐 해제 뒤 15분 안에 발사되면 안 열림. 앞선 이벤트(`overlap=skip`)나 가득 찬 대기열(24개)을 기다리는 일회성(`at`) 모니터도 세지 않음 |
| `monitors_failed` | 최근 24시간 켜진 모니터에 `failed_no_retry`가 있음(그 뒤 같은 모니터가 전달 또는 `no_report`로 끝난 실행이 있으면 회복으로 보아 세지 않음) |
| `turns_failing` | 최근 1시간에 `[turn failed]` 알림 3건 이상 |
| `inbound_identity_conflicts` | 보고용(열리지 않음). 이미 받은 입수 번호가 다른 신원으로 다시 들어와 `inbound_conflicts`에 기록된 최근 24시간 건수 detail `last24h=N`(첫 행 유지) |
| `drain_orphaned` | 하트비트가 draining인데 `apply.lock`이 가리키는 apply가 더는 안 돌고 그 apply가 시작된 지 10분(`DRAIN_ORPHANED_MS`) 넘음(drain을 쥔 쪽이 죽어 메시지를 조용히 붙듦). drain·apply 락이 있을 때만 판정하며 락 없는 손 `jabbu-pocket drain`은 판정 안 함 |
| `cost_cap` | `costCap.dailyUsd`가 있을 때만. 오늘(봇 시간대) `usage_daily` 합계가 상한 이상이면 열리고 자정에 닫힘. 경고일 뿐 모니터는 안 멈추며 detail `today=… cap=…` |
| `ledger_unreadable` | `jabbu.db`를 읽을 수 없음(테이블 없음·손상). DB 게이트 대신 이것만 열리고 `status`는 집계 0과 `자가진단 게이트 … ledger_unreadable error=…` 줄 |

#### 게이트 상세

- `deliveries_ambiguous_stuck`: 24시간을 넘으면 `jabbu-pocket deliveries ack`만 정리할 수 있어 열립니다(24시간 지난 행은 `resend`가 거절되고 큐에 다시 넣어도 다음 스윕이 먼저 만료 처리). 붙잡을 때 스레드에 안내를 한 번 올리며(재통지 없음) 재시작해도 큐에 다시 넣지 않습니다.
- `lanes_stuck`: 마지막 레인 활동은 생성·진행 보고·오너 답글·완료 주장·재개 등 history 항목입니다(15분마다 상태 메시지를 다시 그리는 것은 활동 아님). 실행 중인 턴은 그 24시간 안에 dispatched된 레인 대화 메시지입니다(먼저 시작해 이벤트만 내는 턴은 아님). detail `working_old=<연결 끊김> running=<실행 중> approval_wait=<승인 대기> unlanded=<머지 대기·막힘 닫힌 레인>`이며 실행 중·승인 대기는 열지 않습니다.
- `host_pressure`: cgroup 예산은 보이는 `memory.high`·`memory.max` 중 가장 빠듯한 것. detail `load15=… cpus=… mem_avail_pct=… cgroup=<v1|v2|none|absent> cgroup_high_free_pct=… cgroup_hard_free_pct=…`. meminfo를 못 읽으면 `mem_avail_pct=unknown`이고 못 읽은 입력은 그 조건만 판정하지 않으며, cgroup 계층을 다 못 보면 ` cgroup_incomplete=1`이 붙고 압박으로 치지 않습니다.

게이트 판정 밖의 자가 보고 동작:

- **스윕 하트비트**: 매 스윕(기본 15초) `~/.jabbu/sweep-heartbeat`을 원자적으로 갱신하고 `monitorEventLoopDelay` 최대 지연을 함께 기록합니다(5초 초과 시 `event_loop_blocked` 경고). 스윕 단계가 예외를 던지면 데몬은 죽지 않고 `sweep_failed`(error)를 남긴 채 하트비트 없이 그 스윕을 끝내며, 실패가 이어지면 스탬프가 늙어 `sweep_stalled`가 열려 데몬 밖의 `jabbu-pocket gates`(ops-check 등)가 잡습니다.
- **watchdog**: 메인 스레드가 2분 넘게 멈추면(동기 호출·무한 루프) 별도 워커 스레드가 `watchdog_kill`(JSON 한 줄, `stalled_ms`·`pid`)을 journal·`jabbu.log`에 남기고 SIGKILL합니다. systemd(`Restart=on-failure`)가 5초 뒤 다시 띄우고 락은 죽은 pid라 교체되며 진행 중 턴은 재시작 복구가 처리합니다(`sweep_stalled` 45초는 알림, watchdog은 훨씬 긴 정지에서만).
- **종료 원인 기록**: 처리되지 않은 예외·거부는 `jabbu.log`에 `daemon_fatal kind=uncaughtException|unhandledRejection error=… stack=…`을 남기고 exit 1. SIGKILL(watchdog 포함)이 아닌 종료는 마지막에 `daemon_exit code=N`.
- **게이트 알림**: 데몬이 5분마다 게이트를 산정해 닫힘→열림 전이를 오너 DM(`🚨 [자가진단]`)으로 알립니다. 판정불가는 이전 상태를 두어 알림·회복·인시던트 기록·해소를 하지 않고 다음 열림·닫힘 판정 때 전이를 이어 처리합니다. 같은 게이트는 24시간 조용하고 계속 열려 있으면 하루마다 다시 알립니다. 알림이 나갔던 게이트가 닫히면 `✅` 회복 알림(`discord_disconnected`·`monitors_stalled` 포함; 시간 창으로 닫히는 `turns_failing`·`monitors_failed`·`discord_channels_unreadable`·`cost_cap`은 없음). 알림이 나간 게이트가 연속 3번의 스윕(15분) 내내 닫혀 있어야 인시던트가 해소되어 그 뒤 재발이 다시 알려지고, 한 시간 안에 알림이 나간 열림→닫힘이 3번 쌓이면(`GATE_FLAP_CYCLES`·`GATE_FLAP_WINDOW_MS`) 게이트가 들락거린다고 보아 그 3번째 닫힘에 회복 알림 대신 흔들림 알림 한 번만 보내고 열림 알림을 멈추며, 한 시간 동안 새 닫힘이 없으면 `✅` 한 번으로 끝냅니다(재시작하면 이 횟수는 잊음). `!status`·`status` 마지막 줄에 열린 게이트 요약.
- **연속 실패**: 한 대화에서 턴이 3번 연속 실패하면 오너 DM `🚨 [자가보고] … N번 연속 실패`를 한 번(같은 사인 24시간 억제, 성공 1턴으로 해소). 사인이 모델 소멸이면 살아 있는 omp 자식의 모델을 고칩니다.
- **세션 복원 모델 실패 자동 치유**: 세션 파일의 활성 모델이 브로커에서 사라져 복원이 `Could not restore model`로 실패하면 omp가 복원에 쓰는 `model_change`를 대화의 모델 설정(모니터 핀 → 오리진 → 스레드 상속 → `defaultModel`)으로 교정합니다. 방금 복원에 실패한 모델은 후보에서 빼고, 죽은 세션에 `!model provider/id`를 치면 그 모델이 먼저입니다. 그 이름이 omp에 없으면 평소 후보로 되살린 뒤 모델 목록에서 고릅니다. 앞서 없어진 것으로 확인한 고정 모델은 맨 나중에 씁니다. 고정한 모델 대신 다른 모델을 쓰면 스레드에 알리고 고정은 풀지 않으며, 실패 문구의 모델이 세션 파일의 모델과 다르면 파일을 고치지 않습니다(대상은 마지막 레코드, 재시도 폴백이 남긴 `role: "fallback"`이면 role이 없거나 `default`인 마지막 레코드). 그런 레코드가 없는 세션(`model_change`가 아예 없거나 `role: "fallback"`뿐)은 omp가 마지막 어시스턴트 메시지의 모델을 되살리므로, 그 모델이 대체 모델과 다르면 앞 내용은 그대로 두고 `role: "default"` 레코드 한 줄을 덧붙입니다. 교정 뒤 같은 메시지로 턴을 1회 다시 시작하고 교정 직전 원본은 `~/.jabbu/session-backups/<대화>/<UTC 타임스탬프>.jsonl`에 남고 `jabbu-pocket gc`가 대화마다 최근 5개만 둡니다.
    - 폴백이 없거나 이미 폴백 모델이면 파일은 그대로 두고 기존 실패 경로가 돕니다.
    - 치유하면 스레드에 한 줄 알리고 복구 뒤에도 모델이 고정값과 다르면 대화를 멈추고 묻습니다.
- **세션 이어받기 검증**: 이어받을 파일(`!resume` 핀, 없으면 시작 전 에포크 디렉터리의 최신 `*.jsonl`)과 omp 자식이 보고한 파일이 다르면 `session_resume_mismatch`(warn, `expected`·`actual`)를 남기고 스레드에 `⚠️ 이전 세션을 잇지 못하고…`(파일 이름만)를 대화·에포크당 한 번 올립니다(재시작 복구 경로는 로그만, 턴은 막지 않고 하나라도 모르면 판정 안 함).
- **멈춘 대기 메시지**: 디스패치에 실패해 `pending`에 남은 메시지는 그 대화가 쉬는 중이면 스윕이 1분마다 다시 디스패치하고 3번 연속 그대로면 오너 DM `🚨 [자가보고] <대화>의 메시지를 N분째 보내지 못하고 있습니다`를 한 번(24시간 억제, 메시지가 빠지면 해소).
- **반복되는 뒤편 실패**: 로그만 남기던 자체 재시도 실패가 3시간 안에 3번 쌓이면(대상 `wiki_note_failed`(위키 세션 노트)) 알림 채널(없으면 오너 DM)에 `⚠️ [자가보고] … 최근 3시간에 N번 실패`와 마지막 오류를 한 번 보냅니다(이벤트별 `repeat:<이벤트>` 인시던트, 24시간 억제, 3시간 조용했다 다시 쌓이면 새로 알림).
- **멈춤 알림**: 진행 중 턴의 무이벤트 시간이 기준을 넘으면 첫 번째만 `stall_alert`(info)를 남기고 상태 메시지에 표시합니다. 기준은 첫 모델·도구 출력 전 기본 60초(`FIRST_EVENT_STALL_MS`, `turnTimeouts.firstEventSeconds`로 10~600초), 출력 뒤 2분(`STALL_MS`)입니다. 호스트 도구(승인 대기 등)가 도는 동안·만료 전 승인 카드를 기다리는 턴은 판정하지 않고 도구가 끝난 시각부터 다시 잽니다.
  - 같은 턴이 되풀이해 멈추면 두 번째부터 `stall_repeat`(info, `count`·`totalSilentMs`)만 남기고 상태 표시는 첫 표시를 유지하며, 마지막 멈춤 뒤 5분(`STALL_RELEASE_MS`) 동안 다시 안 멈추면 `stall_released`로 풀립니다.
  - **대화 오리진(DM·채널·스레드)**: 한 턴의 멈춤이 3회(`STALL_NOTIFY_COUNT`)이거나 누적 침묵 30분(`STALL_NOTIFY_MS`)이면 `stall_escalated` 로그와 오너 DM `⚠️ [자가보고] … 응답 없이 N분째`를 턴당 한 번 보냅니다. 턴은 자동으로 끊지 않으며 끊으려면 `!new`.
  - **모니터 오리진(`monitor/…`)**: 무인 실행이라 자동 중단하고 멈춘 자식도 종료해 다음 발사가 새 세션으로 시작하며 오너 DM `🚨 [자가보고] … 중단했습니다`를 한 번 보냅니다. 첫 출력 없이 기본 180초(`turnTimeouts.monitorFirstEventAbortSeconds`로 30~1200초)를 넘기면 세션 검증(probe) 뒤 조기 중단하고, 출력 뒤에도 누적 침묵이 20분(`MONITOR_STALL_ABORT_MS`)이면 omp 턴을 abort해 모니터 이벤트를 `failed`(재시도·최종 알림은 기존 규칙)로 남깁니다.
  - 임계값 상수는 `src/core/types.ts`. 데몬 재시작 뒤 카운터는 0부터라 같은 턴 알림이 한 번 더 갈 수 있습니다.
- **모델 공급자 한도**: 공급자 한도(429·rate limit·usage limit)가 omp 재시도 이벤트(`auto_retry_start`, `auto_retry_end`)로 감지되면 오너 DM `⚠️ 모델 공급자 한도 소진(<origin>): <오류 요약> — omp가 재시도·폴백 중…`를 24시간에 1회 보냅니다(모니터 턴 포함). 폴백 적용은 `retry_fallback_applied`로 남고 omp가 폴백 체인으로 모델을 바꾸면 모델 이름(원래→폴백)을 스레드에 한 번 알립니다.
- **OAuth 자격증명 비활성**: `omp usage --json`의 `disabledCredentials`에 없던 프로바이더가 나타나면 알림 대상에 `🔑 OMP OAuth 자격증명 비활성: <프로바이더>`를 한 번 보냅니다(계정 이름 없이 프로바이더 표시 이름만, 목록에 남아 있는 동안은 재전송 없고 사라졌다 다시 나타나면 또 보냄, 데몬이 처음 본 목록은 기록만). 외부 도구(MCP) 로그인(`mcp_oauth:…`)은 모델 계정과 나눠 `🔌 외부 도구(MCP) 로그인 끊김: <호스트>`로 보내고 `/mcp reauth <서버 이름>`을 안내합니다. `quotaGate`가 켜져 `omp usage` 조회가 도는 곳에서 판정합니다.
  - **agy 로그인 만료**: `agent: "agy"` 이고 `agyAccounts` 가 설정된 데몬은 `quotaGate` 와 무관하게 `quotaGate.pollMinutes`(기본 `DEFAULT_QUOTA_POLL_MINUTES`) 주기로 계정별 `agy -p /usage` 를 조회해, 새로 만료된 계정과 복구된 계정을 각각 한 번씩 오너 알림(`🔑 agy 로그인 만료`·`✅ agy 로그인 복구`)으로 보내고 커서 `agy_login_expired` 에 현재 만료 계정만 남긴다(첫 조회는 기록만, 403 소프트 스로틀·WAF·타임아웃 같은 비로그인 오류는 판정 보류).

## 아침 브리핑

밤사이 일어난 일과 오너가 정할 일을 모델 턴 없이 모읍니다(장부 읽기 전용, 출력은 비밀 마스킹).

- 빈 절은 생략하고 모두 비면 `밤사이 특이사항 없음` 한 줄입니다.
- 절: **작업 레인**(기간 안 반영·폐기·보류) · **승인·질문 카드 처리 결과**(승인·거부·시간 초과·답변) · **지금 결정이 필요한 것**(기간과 무관하게 지금 열린 카드, 머지·폐기 결정 대기·머지 막힘·PR 게시 대기, `failed_ambiguous` 전달, `uncertain` 입력) · **열린 건강 게이트**(`gates`와 같은 판정). 항목마다 레인 이름과 스레드 링크(서버가 하나로 정해졌거나 카드에 permalink가 있을 때)가 붙습니다.
- `morningBrief` 설정(`cron` 기본 `0 9 * * *`(설정 시간대), `since` `30m`·`12h`·`2d` 형식에 기본 `24h`, `channel`: 숫자 id, 없으면 오너 알림 대상)이 있으면 데몬이 cron 시각에 같은 내용을 알림 대상으로 보냅니다(`reload`로 반영). 마지막 처리 회차는 `<홈>/morning-brief.stamp`에 적고(장부 스키마 불변) 처음 켠 때는 지난 회차를 소급하지 않으며, 보내기에 실패하면 1시간 안에서 다음 스윕이 다시 시도하고(여러 조각이면 이미 올라간 조각은 빼고 남은 조각만) 넘긴 회차는 건너뜁니다.

## 프롬프트 캐시 감시

- **캐시 미스**: omp 호출(assistant `message_end`의 `usage`)마다 직전 호출의 접두(`cacheRead + cacheWrite`)를 이번 호출이 얼마나 다시 읽었는지 봅니다. 직전 접두·못 읽은 양이 모두 2만 토큰 이상이면 로그 `cache_miss`(`reason`·`missed`·`cacheWrite`·`costCacheWrite`·`gapSec`·`model`)를 남깁니다.
  - 원인 순서: `model_switch`(공급자·모델 변경) → `compaction`(자동 압축·`!compact`) → `expired`(anthropic 1시간 초과) → `compaction`(이번 프롬프트 전체가 직전 접두보다 2만 토큰 이상 짧음: 압축 이벤트가 호출보다 늦게 와도 이력이 다시 쓰인 것) → `child_restart`(omp 자식이 새로 뜸) → `unexplained`.
  - `input`·`cacheRead`·`cacheWrite`가 모두 0인 응답(요청이 모델에 안 닿음)은 호출로 안 세며 데몬이 재시작해도 세션 마지막 assistant 기록으로 기준을 다시 잡습니다.
- 대화 턴에서 `child_restart`·`unexplained` 미스가 15만 토큰 이상이면 그 스레드에 `⚠️ 프롬프트 캐시 재작성 312k 토큰(≈$2.51) — 원인 child_restart`를 대화방마다 24시간 1회 올립니다(그 호출의 캐시 신규 기록이 0이면 `⚠️ 프롬프트 캐시 미스 302k 토큰 — 원인 unexplained`처럼 읽지 못한 양을 적음). agy 응답은 한 턴 호출을 합산한 사용량이라 뺍니다.
- `child_restart` 로그에는 원인 필드 `jabbu_prompt_changed`(이번 스폰 프롬프트 해시 vs 직전 스폰, 세션 디렉터리 `.jabbu-spawn-prompt.sha256`에 보관해 재시작 뒤에도 비교)와 `omp_digest_changed`(자식이 뜬 뒤 omp가 세션 파일에 쓴 `system-prompt-digest` vs 그 전 마지막 것)가 `true`·`false`·`unknown`으로 붙습니다(다른 `reason`에는 없음).
- **식은 캐시 회전**: 접두가 `coldResumeRotateTokens`(기본 150000, 0이면 끔, reload 즉시 반영) 이상이고 마지막 호출 뒤 캐시 보존 시간을 넘겨 새 턴이 오면 그 턴은 새 epoch(새 세션)에서 시작합니다.
    - 채팅 대화에만 적용(모니터·레인·agy 봇 제외). 받은 요청은 새 epoch로 옮기고 첫 프롬프트에 이전 epoch의 문답과 이전 세션 파일 경로를 붙이며 스레드에 `-# 오래 쉰 대화라 새 세션으로 이어 갑니다`를 올립니다.
    - 마지막 호출 뒤에 압축(`!compact`·자동 압축)이 끝났으면 압축 전 크기로는 판정하지 않습니다. 압축 뒤 새 호출이 있으면 그 크기로 판정합니다. 재시작 뒤 세션 파일에서 잴 때와 아래 식은 캐시 알림도 같습니다.
    - `!resume`으로 고른 세션은 그 세션에서 모델이 처음 답할 때까지 쉰 시간으로는 회전하지 않습니다(그 전에 재시작하거나, 모델을 부르지 않은 `/명령`·전송 실패가 있어도 유지). 세션 파일 크기 회전은 그대로 합니다.
    - 로그 `epoch_new reason=cold_resume`이고 회전한 턴에는 아래 식은 캐시 알림을 안 냅니다.
    - 세션 파일을 못 읽으면 회전 없이 `cold_resume_baseline_failed` 경고만 남깁니다.
    - 세션 파일이 32MiB(`SESSION_ROTATE_MAX_BYTES`) 이상이면 캐시 상태와 `coldResumeRotateTokens`(0 포함)에 상관없이 같은 방식으로 새 epoch로 옮기고(로그 `epoch_new reason=session_size`, 스레드 `-# 세션 기록이 커져(NMB) 새 세션으로 이어 갑니다`) 레인은 회전 대신 스레드에 한 번 `⚠️ 레인 세션 기록이 NMB입니다…` 경고만 합니다.
- **식은 캐시**: 20만 토큰 이상 대화가 마지막 호출 뒤 캐시 보존 시간(anthropic 1시간)을 넘겨 새 턴을 시작하면 그 스레드에 `ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k, 마지막 호출 3시간 전). 이번 턴에 약 $2.50 재작성 — 새로 시작하려면 !new`를 한 번 올립니다(같은 기준에서 반복 안 함, 단가를 모르면 금액 생략).
- 캐시 알림은 모니터 오리진에는 내지 않고(캐시 미스는 로그만) 끄는 설정이 없습니다. "24시간 1회"·"같은 기준 1회" 상태는 메모리에만 있어 데몬 재시작 직후 한 번 더 나갈 수 있습니다.

## 개선 후보 장부

자체회고가 찾은 문제는 장부 `<workspaceDir>/candidates.jsonl`에 쌓입니다. 데몬은 이 파일이 커지지 않게 접기만 하고, 후보를 고르거나 카드를 올리거나 규칙·페르소나 파일을 고치지 않습니다. 되풀이되는 문제를 보고 고치는 일은 장부를 읽는 자체회고와 오너의 몫입니다.

- 한 줄이 한 이벤트이고 회고는 문제마다 `seen` 한 줄을 덧붙입니다.

  ```json
  {"v":1,"ts":"2026-11-13T14:30:00Z","key":"backfill-dead-origin","event":"seen","day":"2026-11-11","kind":"fix","evidence":"reflections/2026-11-11.md#문제1","summary":"죽은 origin 커서 백필 실패 60건"}
  ```

  - `key`는 원인 클래스 1개=1키 kebab-case, `kind`는 `rule`·`fix`·`persona`. 파서는 일회성 사건 조각인 날짜(`2026-12-07`·`20261207`)와 작업·PR·이슈 번호(`l-…`·`pr-N`·`issue-N`)를 떼어 내 정규화하며, 원인 클래스가 안 남거나 `v`가 1이 아니거나 깨진 줄은 접을 때 버립니다.
- 데몬은 5분마다 장부를 접습니다(동결·drain 중에는 쉼). 최근 14일 안의 `seen`과 key마다 첫 줄·가장 최근 `seen`, 예전 판이 남긴 승인·거부 줄을 원문 그대로 남기고 나머지를 지웁니다. 접는 사이 회고가 줄을 덧붙였으면 그 회차는 건너뜁니다(`candidate_ledger_compact_skipped`).
- 관찰지 증류(교정 장부 기록) 모니터를 자체회고보다 앞 시각에 두면 당일 교정이 당일 회고에 반영됩니다.
- **실험 장부 보관**: 데몬은 한 시간마다 `<workspaceDir>/experiments.md`에서 종결된 항목(`효과`·`미달`·`반증`·`보류(종결)`)을 판정 날짜 7일 뒤 월별 보관 파일 `experiments-archive-YYYY-MM.md`(같은 폴더, 판정 날짜의 달)로 옮겨 진행 중인 실험만 남깁니다.
  - 원문 그대로 옮기며 보관 파일을 먼저 쓰고 장부를 원자적으로 다시 씁니다(예전 단일 `experiments-archive.md`는 둠). 판정이 나지 않은 항목(`대기`·`보류`·판정 없음)은 옮기지 않고, 장부 크기 상한은 없습니다.
