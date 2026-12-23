# 작업 위임
[← 사용 설명서](guide.md)

긴 일이나 여러 단계 구현(다른 저장소 포함)은 **작업 레인**으로 합니다(host tool `jabbu_work_start` 또는 채팅 첫 줄 `작업:`, [작업 레인](#작업-레인)). `jabbu_dispatch`는 한 번에 끝나는 `simple` 일과 원격 호스트의 자유 형식 worker용입니다.

> TASK 위임은 없어졌습니다. 옛 TASK 카드의 버튼과 옛 `tasks` CLI 명령은 제거 안내만 답하고(CLI는 종료 코드 2) 아무것도 실행하지 않습니다. `jabbu_dispatch`의 TASK 등록 인자·`enqueueOnFull`·`force`는 레인 안내와 함께 거부되고, `host: "auto"`는 등록되지 않은 호스트 이름과 똑같이 `알 수 없는 호스트: auto (등록된 호스트: …)` 오류입니다. 옛 DB 행(`tasks`·`task_transitions`·`task_queue`·`task_queue_state`)은 지우지도 읽지도 않고 그대로 두며, 끝나지 않은 TASK 행이 있으면 기동 때 `task_rows_retained` 경고를 한 번 남깁니다.

## `jabbu_dispatch`
채팅 세션의 host tool `jabbu_dispatch(task, mode?, name?, host?, cwd?)`(레인·모니터 세션엔 없음). `host`는 `ssh-omp` 호스트가 설정됐을 때 `dispatchHosts` 키 또는 `local`입니다.

- `mode`는 `simple`·`worker` 둘입니다. `mode=simple`(기본): `omp -p` 한 번, 최종 출력만 반환(10분 상한, 출력 8천자). `mode`를 생략해도 `name`·`cwd`가 있으면 worker로 보고, 명시한 `mode=simple`에 `name`·`cwd`·`host`(`local` 제외)를 같이 주면 오류입니다.
- `mode=worker`: 원격 호스트의 자유 형식 omp 에이전트입니다. 로컬 worker는 없으므로 `host`가 꼭 필요합니다(없으면 오류). 답은 채팅에 가지 않고 알림만 올라옵니다.
  - 시작: `host`+`name`+`task`(`cwd`는 선택). 같은 `name`에 `task`를 다시 보내면 후속 지시, `task` 없이 `host`+`name`만 주면 최근 출력 조회입니다.
  - 시작하면 도구 결과에 접수 모양이 실립니다.
- `host`(예: `host=wsl`·`host=local`): `dispatchHosts` 호스트에서 ssh로 띄웁니다. `runtime`은 `"ssh-omp"`(원격 `omp`)뿐이고 생략하면 같은 값입니다. `local`은 simple을 로컬에 고정합니다(`dispatchPool.simpleOffload`가 켜져 있으면 simple을 원격으로 넘길 수 있습니다, [`dispatchPool`](install.md#dispatchpool)).
  - 원격 인자(cwd·지시문)는 하나씩 작은따옴표로 감싸 보냅니다. cwd(와 호스트 `workDir`)의 `~`와 맨 앞 `~/`는 원격 홈으로 풀리고, `~user`나 `$HOME`은 글자 그대로입니다.
  - 새 원격 시작 전에 `cwd`(없으면 호스트 `workDir`, 그것도 없으면 `~`)를 호스트에서 `realpath`로 확인합니다(후속·읽기는 점검 없음). 없거나 파일이면 `시작 거부: <호스트> <사유>`이며 `$HOME`으로 대신하지 않습니다. 통과하면 호스트가 돌려준 실제 경로에서 시작하고(비밀 디렉터리 규칙 재적용) 결과의 `cwd`도 그 경로입니다.
- 원격 호스트가 없으면 simple만 쓸 수 있습니다.
- 없어진 인자(TASK 등록 인자·`enqueueOnFull`·`force`)는 레인 안내와 함께 거부됩니다. 긴 구현은 [작업 레인](#작업-레인)으로 갑니다. `host: "auto"`는 레인 안내 없이 `알 수 없는 호스트: auto (등록된 호스트: …)` 오류입니다.
- **동결**: `jabbu-pocket freeze` 중에는 "동결 중" 오류([동결(킬스위치)](operations.md#동결킬스위치)).

#### 감사 로그와 외부 호출 타임아웃
데몬의 외부 호출(원격 ssh, 로컬 git·`omp -p`)은 `realProcessRunner` 한 지점에서 `~/.jabbu/logs/dispatch-audit.jsonl`에 남습니다(0600, 5MB×최대 4개 회전).
- 필드: `ts`, `host`(로컬이면 `local`), `argv0`, `cmd`(마스킹 후 300자), `cmdSha256`(마스킹 전체 명령 해시 앞 16자), `rc`(타임아웃 `null`), `ms`, `timedOut`, `origin`(`jabbu_dispatch` 호출일 때).
- 기록 실패는 호출을 막지 않고 `dispatch_audit_write_failed`를 한 번 남깁니다. 데몬에서만 켜져 CLI의 `jabbu-pocket backup` ssh/scp는 안 남습니다.

#### 위임 전 위험 검사
워커·simple 지시문의 앞 64KiB를 줄 단위로 훑습니다(원격·simple 모두 `task`). 64KiB를 넘어 못 본 지시문은 고위험입니다.

- 고위험: 하드 리셋·강제 clean·강제 push·`main`·`master` push·`git branch -D`, `git checkout -- *`·`git restore -- '*'`, `DROP TABLE` 류, `TABLE` 없는 `TRUNCATE users;`·`DROP SCHEMA public CASCADE`(유닉스 `truncate -s 0 <파일>`과 `truncate output` 같은 산문은 아님), systemctl(`try-restart`·`reload-or-restart`·`mask` 포함)·docker·podman·`docker-compose`·`podman-compose`·pm2 조작과 `docker volume rm`·`prune`(`systemctl -t service stop x`·`docker -H x compose -f y down`처럼 값이 딸린 옵션이 끼어도 같음. 하위 명령 앞에 `--dry-run`·`--help`가 있으면 아님), `mkfs`, `dd of=/dev/`, 봇 홈의 `secrets`. 봇 홈은 `~/.jabbu`, 이름 붙인 설치의 `~/.jabbu-<이름>`, 이 데몬의 `JABBU_HOME`(절대 경로·링크를 푼 경로·`~/`·`$HOME/` 표기)이며 `secrets` 밖의 파일은 막지 않습니다.
  - 삭제·재부팅: `/`·`~`·`$HOME`·`$JABBU_HOME` 대상 `rm -rf`(`$JABBU_HOME`은 `rm`과 그 사이에 한글이나 `then` 같은 산문이 없을 때만), 그 경로·봇 홈을 걸으며 `-delete`하거나 `-exec`·`-execdir`·`-ok`·`-okdir`로 `rm -rf`·`shred`하는 `find`, 명령 위치의 `reboot`·`shutdown`·`poweroff`·`halt`(`sudo`·`env`·`nohup` 뒤 포함)·`systemctl reboot`(`reboot 필요` 같은 산문은 아님).
- 주의: 패키지 설치, `OMP_OWNER_APPROVED`.
- 표기 환원: 줄 끝 `\` 이음(`git reset \` 다음 줄 `--hard`도 고위험, 발견은 이어진 첫 줄 번호), `$'...'`(`\n`·`\r`은 절 경계), 인용 분할(`r""m`·`s'ec'rets`), 이스케이프(`\/etc`·`\--hard`·`\"`)는 실제 셸 표기로 바꿔 검사합니다. 발췌와 줄 번호는 언제나 원문입니다.
  - 브레이스: 공백 없는 낱말의 `{a,b}`는 낱말마다 따로 펼쳐 봅니다(`rm -rf {/var/lib/x,/tmp/y}`·`git reset {--hard,}`는 고위험). 따옴표 안의 것, JSON·객체 리터럴, `import {a,b}` 같은 선언은 펼치지 않습니다. 위험을 보는 명령의 낱말 하나가 상한(64개 낱말·브레이스 16개)을 넘게 펼쳐지면 그 자체로 고위험입니다(`brace_expansion_limit`).
  - 마크다운·HTML: 명령 낱말에 붙은 코드 스팬과 짝이 맞는 글자 꾸밈 태그(`<b>…</b>`·`<span>…</span>` 등)·`<wbr>`은 지우고, `<li>`·`<a>`·`<option>` 같은 나머지 짝은 명령의 경계로 봅니다(``git re`set` --hard``·`git <b>reset</b> --hard`는 고위험). `cmd < a > b`·`Record<K, V>`·`rm -rf <dir>/`는 태그로 보지 않습니다.
- `.jabbu/secrets` 변형도 고위험: `~/.jabbu/./secrets`·`$HOME//.jabbu//secrets` 같은 `/`·`./` 혼합, `~/.jabbu/sec*`·`~/.jabbu/{secrets,logs}` 같은 글롭·브레이스(`~/.jabbu/logs/../sec*`처럼 `..`을 접은 뒤의 것도), 봇 홈 안에서 파일 명령에 준 `sec*`(`cp -r sec* /tmp/x`. `grep`의 패턴, `find -name`, `--exclude`·`rg -g`·`zip -x` 뒤는 아님), `${JABBU_HOME:-…}/secrets`·`${JABBU_HOME%/}/secrets`, 접으면 봇 홈이 되는 `cd ~/.jabbu/logs/..` 뒤 상대 `secrets/…`, 줄 바꿔 이어진 `cd ~/.jabbu` 다음 줄의 `cat secrets/x`(다음 줄은 `secrets/…`·`./secrets`·파일 명령 인자 꼴만 보고, 다른 `cd`·`popd`·코드 블록 경계에서 풀림. 한 줄에서 열고 닫은 ```` ```pwd``` ````는 코드 블록이 아님). `cd`는 `builtin`·`command`·`X=1`·`\cd`가 앞에 붙거나 줄 끝 `\`로 나뉘어 있어도 같습니다(`sudo cd`·`env cd`는 이 셸을 옮기지 않으므로 아님).
- **금지 표지**: 명령이 든 절에 `하지 않는다`·`금지`·`never`·`do not` 등이 있으면 주의로 내립니다. 규칙 정의 꼴(`- git_reset_hard: git reset --hard` 같은 검사기 설명)은 명령이 접두어 뒤 백틱 안에만 있으면 주의, 접두어 뒤 평문에 있으면(`git_reset_hard: 지금 git reset --hard HEAD~9`) 고위험입니다. 줄머리 표지 `- no `는 줄 첫 절에만 적용됩니다.
  - 절 경계: 구두점(`;`·`,`·`，`·`、`, 뒤에 공백이 오는 `.`·`。`·`!`·`?`), `and`·`then`·`but`·`after`·`before`, `하고`·`한 뒤`·`한 다음`·`한 후`·`해서`·`하여`·`그리고`·`다음에`·`후에`·`뒤에`·`하지만`·`으나`·`는데`·`으면서`(`don't be afraid to`·`don't wait`·`don't ask`·`do not stop until`은 재촉, `통과하지 않으면`·`풀리지 않는다면`·`응답하지 않을 때`·`응답하지 않아서`는 조건·이유로 읽어 금지로 보지 않음). 명령 글자와 그 절 안 괄호 내용은 표지로 보지 않고, 괄호 안 명령은 안팎 절을 함께 봅니다.
  - 예: `git reset --hard origin/main 하고, rebase는 하지 마`는 고위험, `데몬 재시작(systemctl --user restart jabbu)는 하지 않는다`는 주의.
- **판정**: 고위험은 오너 승인 카드를 거쳐 승인일 때만 내보냅니다. 카드는 고위험 항목부터 최대 5건을 통째로 들어가는 만큼 싣고, 못 실은 것이 있으면 요약에 `아래 N건 외 M건 더 있음 (<규칙>)`을 적습니다. 거부·시간 초과·답장·승인 장치 없음이면 워커 없이 오류입니다. 주의는 그대로 내보내고 결과 끝에 `위험 검사: advisory (<규칙>)`. simple도 같고 승인 시 출력 끝에 `위험 검사: high_risk 승인됨 (<규칙>)`, 조회만 하는 호출은 검사하지 않습니다. 로그 `dispatch_risk_advisory`·`dispatch_risk_high`·`dispatch_risk_approved`·`dispatch_risk_refused`.
- **오너 차단 목록**: config `hostTools.extraDenyCommands`(fnmatch 명령 글롭)에 걸리면 고위험 판정과 별개로 승인 카드로도 못 넘기고 `오너 명령 차단 목록(<패턴>)에 걸려 실행할 수 없습니다` 오류입니다(로그 `dispatch_owner_deny_blocked`).

## 레인 자동 머지
`작업 레인`의 머지는 보통 `🔍 머지 대기` 카드의 `머지` 버튼(오너의 "머지해")을 기다립니다. config `taskAutoLand`를 넣으면 아래를 **모두** 채운 레인은 레인이 닫힐 때 코어가 모델 턴 없이 머지·push합니다([머지](#머지outcome-카드)와 같은 절차). 카드는 버튼 없는 `🚚 자동 머지` 알림이 되고 서비스 반영(재시작)은 포함되지 않습니다.

```json
"taskAutoLand": { "repos": ["/home/me/work/jabbu", "/home/me/work/home-bot"], "maxRisk": "L2" }
```

- 레인 저장소의 git 공통 디렉터리(`git rev-parse --git-common-dir`)가 `repos` 항목과 같아야 합니다(같은 저장소의 다른 워크트리는 맞고 이름만 비슷한 저장소는 아님).
- 위험등급 ≤ `maxRisk`(기본 `L2`), 봇이 워크트리에서 다시 돌린 `[check: …]`가 1개 이상이고 모두 통과.
- 바뀐 파일이 보호 구역(`src/lanes/protected-paths.ts`, [설계 코어 §4](architecture.md#4-보호-구역))에 닿으면 레인 위험등급이 그 경로 하한(L3·L4)까지 올라가고, 올라간 등급이 `maxRisk` 이하여야 합니다.
- 무결성 경고와 "같은 커밋 증거" 경고가 없고, 봇이 동결(`jabbu-pocket freeze`) 상태가 아님.
- `risk`를 생략한 레인은 `L3`. 무결성 거부를 오너 승인으로 넘긴 레인은 안 됩니다.
- 범위 밖 파일과 막는 남은 일(`jabbu_claim_done`의 `leftovers` 중 `blocking: true`)이 없어야 합니다(막는 남은 일이 있으면 `머지` 버튼도 없음).
- `review`를 켰으면 그 커밋의 독립 리뷰가 `CLEAR`여야 합니다([독립 리뷰](#레인-자동-머지-전-독립-리뷰-review)).

못 채우면 `머지` 버튼 카드에 `자동 머지 안 함: <이유>`가 붙습니다. `작업: …` 레인은 수락기준이 없어 늘 버튼으로만 머지합니다. `jabbu-pocket reload`로 바로 켜고 끕니다([재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영)).

#### `[check:]` 재실행 검사
수락기준 끝의 `[check: …]`이며 명령은 JSON argv입니다. `[check: command ["bun","run","check"]]`는 받고 `[check: bun run check]`는 레인 시작 때 거부됩니다. 화면·시각 산출물은 `[check: file <캡처 경로>]`나 `[check: command ["bun","run","ui-smoke"]]`를 붙여 호스트가 캡처 증거를 직접 확인하게 합니다. 작업 레인의 `acceptance`도 같은 형식입니다.


### 레인 자동 머지 전 독립 리뷰 (`review`)
`taskAutoLand`에 `review`를 넣으면 작업 레인은 자동 머지 직전에 독립 리뷰를 한 번 받습니다(기본 꺼짐).

```json
"taskAutoLand": { "repos": ["/home/me/work/jabbu"], "maxRisk": "L2", "review": { "model": "anthropic/claude-sonnet-5-5:medium", "timeoutMs": 600000 } }
```

`model`(필수, 빈 문자열·`cursor/` 접두어 거부)은 `omp --model`에 그대로 갑니다(마지막 줄 `VERDICT:` 형식을 잘 지키는 모델로). `timeoutMs`는 양의 정수, 기본 600000(10분), 최대 1800000. `review`의 다른 키는 거부됩니다.

#### 리뷰 실행과 판정
다른 자동 머지 조건을 채운 레인이 닫히면 코어가 클레임 커밋에 고정한 새 `omp -p`(읽기 전용 `read,grep,glob`, 아래 격리)를 띄웁니다. 리뷰는 데몬 전체에서 한 번에 하나씩 백그라운드로 돕니다.
- 읽는 순서: 스펙(제목·브리프·수락기준) → merge-base부터 클레임 커밋까지 diff → 봇이 다시 돌린 `[check:]` 결과. 레인의 보고는 마지막에 대조만 합니다.
- `VERDICT: CLEAR`면 영수증이 남고 `🚚 자동 머지` 카드에 `🔎 독립 리뷰 CLEAR · <모델>`이 붙어 머지됩니다. `VERDICT: BLOCK`이면 `자동 머지 안 함: 독립 리뷰 BLOCK`+지적 인용의 버튼 카드, 시간 초과·종료 코드 오류·VERDICT 줄 없음/여러 줄이면 `독립 리뷰 확인 불가(<이유>)` 카드입니다.
- `VERDICT` 바로 위에 `CONFIDENCE: <0~1>`(판정이 맞을 확률)을 씁니다. 형식이 맞는 한 줄만 영수증에 남고 카드·이벤트에 소수 둘째 자리로 붙습니다(`🔎 독립 리뷰 CLEAR 0.92 · <모델>`). 없거나 틀려도 판정은 유효합니다. 리뷰어는 `--model` 모델로만 답합니다(overlay가 `retry.modelFallback: false`).
- 오너의 `머지`·"머지해"는 리뷰와 무관하게 머지합니다. 지적을 고치게 하려면 `!reopen <지시>`, 다시 클레임하면 새 커밋을 리뷰합니다. 같은 커밋은 재시작 뒤에도 다시 리뷰하지 않고, 리뷰 중 데몬이 멈추면 영수증 없이 끝나 다음 기동 뒤 다시 돕니다.
- 리뷰한 diff는 `<jabbu home>/reviews/<레인 ID>-<커밋 12자>.diff`(0600)에 남고 머지·폐기·`!reopen` 때 지워집니다.

#### 확신도 자동 머지(`review.confident`)
`"review": { "model": "…", "confident": { "maxRisk": "L3", "minConfidence": 0.85 } }`
- 위험등급을 **명시한** 레인 중 `maxRisk` 초과 `confident.maxRisk` 이하도 리뷰를 받고, `CLEAR`에 확신도가 `minConfidence` 이상이면 묻지 않고 머지합니다. 확신도가 없거나 낮으면 `독립 리뷰 CLEAR(확신도 0.80 < 0.85, 위험 L3)` 사유의 버튼 카드.
- `confident.maxRisk`는 `maxRisk`보다 높아야 하고 `minConfidence`는 0 초과 1 이하. 등급 없이 연 레인(`L3` 취급)과 `confident.maxRisk` 초과 레인은 리뷰 없이 위험 사유만 단 버튼 카드로 갑니다.
- 켜는 순서: `review`만 켜 2주 동안 카드의 확신도 분포를 본 뒤 `confident`를 더합니다.

#### 리뷰어 격리
리뷰어는 빈 임시 디렉터리(`reviews/<레인 ID>-<커밋 12자>.cwd/`, 0700)에서 돕니다. `--config <overlay>`(`.omp.yml`, 0600: 디스커버리 공급자·프로젝트 MCP·autolearn·memory 끔)와 `--no-extensions --no-skills --no-rules --no-context-files`를 받아, worktree의 `.omp/extensions`·`.mcp.json`·`AGENTS.md`·`SYSTEM.md`·`.env`가 리뷰어의 설정·확장·지시·환경이 되지 않고 worktree 파일은 절대경로 read·grep·glob으로만 읽힙니다. overlay와 임시 디렉터리는 어떻게 끝나든 지워집니다.
- 한계: OS 샌드박스가 아니라서 리뷰어가 `read`로 worktree 밖 시스템 파일(데몬 OS 사용자가 읽을 수 있는 모든 파일)을 조회하는 위험은 막히지 않습니다. `[check:]`는 원래 레인 코드를 데몬 권한으로 실행합니다.

## 작업 레인
`작업: <제목> @<프로젝트 절대경로>` 메시지나 host tool `jabbu_work_start`로 레인이 열려, 그 경로의 git 저장소 전용 worktree에서 일합니다. `작업:` 메시지는 별도 스레드를 열고, `jabbu_work_start`는 호출한 대화가 이미 스레드이면 그 대화의 첫 레인이 그 스레드를 그대로 쓰며 그 밖에는 새 스레드를 엽니다.
- 모델은 오너가 레인을 달라고 했거나, 오너와의 스레드가 따로 필요하거나, 결과를 외부 PR로 낼 때(`externalPr`)만 스스로 엽니다. 오래 걸리거나 여러 단계인 구현(다른 저장소 포함)은 이 레인으로 합니다. 오너는 채팅 첫 줄 `작업:`으로, 모델은 `jabbu_work_start`로 엽니다. `jabbu_dispatch`는 한 번에 끝나는 일과 원격 자유 형식 worker용입니다.
- 레인 ID `L-YYYYMMDD-NN`(봇 시간대 날짜). 저장소 옆 `<저장소>-l-yyyymmdd-nn` worktree의 브랜치 `lane/L-YYYYMMDD-NN`에서 일하고(경로가 하위 디렉터리였으면 worktree 안 같은 하위 경로) 저장소 체크아웃은 안 건드립니다. git 저장소가 아니거나 HEAD가 분리됐거나 경로에 영숫자·`_ . / -` 밖의 문자가 있으면 시작하지 않습니다. 다른 레인의 worktree 안(그 안의 별도 저장소 포함)도 그 레인을 정리하면 함께 사라지므로 시작·예약을 거부하고 원래 저장소 경로를 알려 줍니다. 레인 이름은 비밀값을 가린 제목으로 만듭니다. 동시에 최대 4개(`lanes.maxConcurrent`로 1~64, 레인마다 worktree라 같은 저장소에도 여럿).
- `🔄 제목` 루트와 `⏳` 상태 메시지(15분마다, 단계 보고 시 바로 갱신)를 두고 `jabbu_lane_progress`로 보고합니다. 보고에는 `evidence`가 필요합니다: `{file}`(worktree 안 일반 파일, 10MiB 이하; 심볼릭 링크·worktree 밖 거부) 또는 `{toolCallId}`(이 세션에서 오류 없이 끝난 도구 호출, `jabbu_*` 도구는 제외) 중 하나이고 코어가 sha256을 같이 기록합니다(현황판 레인 줄 툴팁). 증거가 없거나 확인 실패면 `progress not recorded: <이유>`이며, 오너에게 묻는 `needsOwner: true` 보고만 증거 없이 받습니다.
- **자동 재촉 없음**: 완료 주장 없이 턴이 끝나도 코어는 안 보냅니다. 끝났으면 `jabbu_claim_done`, 오너 결정이 필요하면 `jabbu_lane_progress`의 `needsOwner: true`(현황판 표시).
- 레인 점검(tick)은 데몬 스윕과 함께 15초마다 돕니다(`DEFAULT_SWEEP_MS = 15_000`, `src/ops/heartbeat.ts`).

#### `jabbu_work_start` 인자
- `acceptance`: 수락기준 목록. 끝에 `[check: …]`([`[check:]` 재실행 검사](#check-재실행-검사)), 형식이 틀리면 시작하지 않습니다. `작업: …`으로 연 레인은 수락기준이 없습니다.
- `risk`: `L0`~`L4`, 생략 시 `L3`.
- `scope`: 바꿀 수 있는 저장소 상대 glob. 클레임 때 바뀐 파일을 대조해 밖의 파일이 있으면 자동 머지를 막고(`범위 밖 파일 N개`) 카드에 `⚠️ 범위 밖 파일 N개: …`를 보입니다. 없으면 검사 안 함. 범위와 무관하게 바뀐 파일이 보호 구역([설계 코어 §4](architecture.md#4-보호-구역))에 닿으면 클레임 때 레인 위험등급을 그 경로 하한(L3·L4)까지 올리고 카드에 `⚠️ 보호 구역 변경으로 위험 L3: <파일>`을 보입니다.
- `model`: `high`|`middle`|`low`(`lanes.models`). 생략 시 위험등급(`L0`~`L1` low, `L2` middle, `L3` 이상·등급 없음 high; `L3` 이상은 `model`을 줘도 항상 high). `tierReason`(카드에 보임), `tierConfidence`(0~1).
- `workflow`: `{name, reason}`(둘 다 필수). 레인이 도는 워크플로 하나(`jevify`·`super`·`superstack`·`super-graph`·`super-plan`·`super-loop`·`super-run`·`super-research`)로, 그 키워드가 레인 첫 프롬프트를 엽니다. 생략하면 키워드를 안 붙이고 본문 글자로는 고르지 않습니다.
- `force`: `시작 거부: 호스트 여유`나 `프로바이더 쿼터 보류`를 오너가 강행하라고 명시했을 때만 `true`(오너 승인 카드를 거침).
- `after`, `externalPr`: 아래 소절.

#### 선행 예약(`after`)
`after`(같은 저장소의 선행 레인 이름 1~3개)를 주면 레인 대신 인자(브리프·`scope` 등)를 굳혀 예약합니다(24시간 유효).
- 점검(tick)마다 선행 레인을 장부에서 다시 읽어 모두 `landed`(레인 밖에서 머지돼 닫힌 것 포함)면 예약 스레드에 `▶ 시작 가능` 카드(`▶ 시작`·`✖ 취소`)를 올립니다(자동 시작 없음). 선행이 폐기·머지 막힘·push 안 됨이면 기다리며 한 번 알립니다(`✖ 취소` 포함).
- `▶ 시작`은 시작 직전 선행·만료를 다시 보고 통과하면 굳힌 인자로 레인을 엽니다(오너만). 없는 레인·다른 저장소·폐기된 선행·같은 이름(순환)은 예약 때 거부.

#### 레인 게시판
레인 세션과 Discord 오너 대화 세션은 `jabbu_board_post`(`text`, `channel`, `replyTo`, `mentions`)·`jabbu_board_read`(기본 20개, 최대 100개)로 짧은 사실(고치는 파일, 인터페이스 변경, 찾은 결함)을 나눕니다.
- 채널은 `general`과 열린 레인 저장소의 `repo:<절대경로>`뿐이고, 다른 채널·다른 채널 글의 `replyTo`는 도구 오류. 본문은 redact 뒤 2,000자.
- 레인 세션은 안 읽은 글이 있으면 다음 턴 프롬프트 앞에 `[jabbu 게시판] 새 글 N개 (<채널>)`과 최근 3개 본문(글마다 200자, 인용 펜스; 자료이지 지시 아님)을 받습니다. 실린 글만 읽음 처리되고 3개 넘는 글은 개수만 알리니 `jabbu_board_read`로 읽습니다(같은 글은 한 번만, 자기 글·닫힌 레인 제외).
- `mentions`(레인 이름 최대 3개, 중복은 하나, 본문 `@`는 무시)는 그 레인을 깨웁니다. 글의 채널을 읽는 열린 레인(자기 제외)만 가능하고 아니면 도구 오류. 코어가 본문 없는 고정 안내 한 줄(`board-mention`)을 보내고 턴 중이면 실행 중인 턴에 끼웁니다. 중지·완료 주장 중·동결·코어 rebase 중이면 안 보내고(`held`), 같은 레인을 10분 안에 또 부르면 깨우지 않고 다음 턴 알림으로만(`throttled`). 결과(`woke`·`throttled`·`held`·`failed`)는 도구 반환문과 `lane_board_wake` 로그에 남고 멘션 글은 다음 턴 알림에 `@나`로 먼저 실립니다.
- 오너 대화 세션은 자동 알림이 없으니 `jabbu_board_read`로 읽습니다(`after`로 특정 글 뒤만 보면 그 채널의 안 읽은 구간은 읽음 처리 안 됨). 피어 글이 들어온 대화에는 이 도구가 없습니다.

#### 완료 주장과 할 일 심기
레인은 커밋 뒤 `jabbu_claim_done`을 불러야 닫힙니다.
- 미커밋 변경이 있거나 시작 커밋 뒤 새 커밋이 없거나 커밋이 그 저장소에 없으면 사유와 함께 거부.
- `[check: …]`가 있으면 코어가 worktree에서 하나씩 다시 실행해 실패하면 `check AC-n 실패`로 되돌립니다. 클레임 커밋이 worktree HEAD가 아니면 검사 없이 되돌립니다. `git status`가 못 보는 변경(`--assume-unchanged`·`--skip-worktree`)도 찾아 되돌립니다. 심볼릭 링크는 가리키는 파일이 아니라 링크 글자로 견주고, 일반 파일 자리의 FIFO·장치 파일은 읽지 않고 변경으로 봅니다. 같은 커밋은 재검사하지 않고, 검사를 바로 못 돌렸으면 5분 뒤 재판정.
- git을 통과해도 추가 코드 줄의 TODO·FIXME, 건너뛴 테스트(`it.skip`·`test.only`), `not implemented` 같은 스텁, `doc/boulder.json` 같은 작업 조정 파일 변경(`coordination_file_change`)이나 가드 삭제(대응 부정 테스트 없음), 밝히지 않은 export 삭제, 기능 끄기(`undeclared_feature_removal`), 명령 없는 "통과" 주장이 있으면 무결성 거부. CSS·SCSS의 `block`(선택자·속성값)은 가드로 보지 않고, HTML·Vue·Svelte에서는 스크립트로 쓴 `block`(호출·조건·비교·대입·`return`)만 가드로 봅니다. 예외는 오너 승인 버튼으로만, 카드를 거절하면 고칠 점이 워커에게 돌아갑니다.
- 답이 없어 만료되면 코드가 레인을 멈추고(현황판 "멈춤") 스레드에 한 번 알립니다. 같은 승인 카드는 다시 안 띄우고, 카드가 떠 있을 때 워커가 다시 완료를 알려도 만료되면 멈춥니다. `계속`이라 하면 고칠 점이 워커에게 돌아가고(동결 중이면 풀릴 때) 그 뒤 같은 사유로 다시 완료를 알리면 카드를 한 번 더 띄웁니다.

**할 일 심기**: 새 레인 세션 첫 턴 직전에 코어가 omp 할 일 목록(RPC `set_todos`)을 넣습니다: `수락기준` 단계(수락기준마다 `AC-n: <글>`, `[check: …]` 꼬리 뺌; 첫 프롬프트의 `수락기준:` 본문은 그대로)와 `마무리` 단계(`변경 모두 커밋`, `jabbu_claim_done 호출`; 수락기준이 없으면 `마무리`만). 이어 가는 세션·`!reopen`·`agent`가 `agy`일 때는 넣지 않고(`set_todos_unsupported`), 실패해도 경고(`lane_set_todos_failed`)만 남기고 턴은 돕니다.

#### 전달 불확실 행이 남은 레인
메시지의 전달 여부를 몰라 `!queue`의 `⚠ 전달 불확실` 구역에 남은 경우입니다(재시작으로 끊긴 입력은 세션 파일로 닿았는지 확인해 가능하면 보류 없이 정리하거나 한 번 자동으로 다시 보내므로, 여기에는 파일로 가릴 수 없던 것과 이미 한 번 자동 재전송한 행만 남습니다).
- 코어는 그 레인에 자기 발신(not-done 재지시, 재개 안내, 오너 무응답 추천안 진행, rebase 안내)을 보내지 않고 `lane_send_fenced_uncertain` 로그(`lane`·`kind`·`uncertain`)만 남깁니다(이미 들어갔을 수 있는 입력 위에 새 지시를 겹치지 않으려는 것). 메일박스 1회 알림과 `!queue` 처리는 그대로입니다.
- 오너가 그 스레드에서 `!queue retry <번호>`·`!queue close <번호>`로 정리하면 다음 발신부터 다시 갑니다. 그동안 Outcome 카드(「지난 카드」 포인터 제외) 첫 줄에 `⚠️ 전달 불확실 N건 — 코어 발신 보류 중 · !queue에서 retry <번호> 또는 close <번호>`.
- 다른 오리진의 불확실 행은 영향 없고 멈춤(paused) 보류(`lane_send_held_paused`)가 앞섭니다.

#### 레인 관찰·넘겨받기 CLI
- **지켜보기**: `jabbu-pocket lanes watch <레인 ID|origin> [--lines N]`은 omp 세션을 읽기 전용으로 따라갑니다(사용자 글·답 글·도구 호출 한 줄씩 최근 N개, 기본 10, 새 항목 이어 붙임, Ctrl-C로 멈춤; 돌고 있으면 그 세션 파일, 아니면 다음에 이어 갈 파일).
- **하위 에이전트**: `jabbu-pocket lanes agents <레인 ID|origin>`은 세션 파일 옆 `<세션 이름>/`의 하위 에이전트 트랜스크립트를 이름·마지막 기록 시각·크기로 최신순 표시(파일만 읽음, 데몬 불필요).
- **넘겨받기**: `jabbu-pocket lanes attach <레인 ID> [--wait] [--keep-paused]`. 데몬이 그 레인의 턴(`--wait`: 끝날 때까지 기다림)과 omp 자식을 멈추면 `omp --resume`이 worktree에서 같은 세션 파일을 엽니다. omp를 끝내면 레인을 돌려주고 이어 갑니다(`--keep-paused`: 멈춘 채). 그동안 스레드 메시지는 기다리고, 데몬이 돌고 있어야 하며, 이 프로세스가 죽으면 데몬이 1분 안에 되찾습니다.

#### 닫힌 레인 스레드
- 검증을 통과하면 루트가 `🔍 제목`(머지 대기)이 되고 머지 ✅, push 거부 `⚠️`, 폐기 `🗑`. 장부에 있어 재시작해도 이어지고 worktree·브랜치는 머지·폐기가 끝날 때 지워집니다.
- 닫힌 레인 스레드의 오너 메시지(`!followup <메시지>` 포함)는 질문입니다. 레인 세션이 답하되 닫힌 채 history에 `owner_question`만 남고, worktree가 없는 레인의 세션은 원래 저장소에서 답합니다. `!model`·`!new`·`!queue` 같은 채팅 명령은 원래대로 동작하고 history에 안 남습니다. 답만 하고 수정·커밋·완료 주장은 말라는 안내는 프롬프트 문구라 파일 수정 자체는 못 막습니다. 도구로 거부하는 것은 닫힌 레인의 `jabbu_claim_done`·`jabbu_lane_progress` 둘뿐이고 아무것도 안 바꾸고 `!reopen` 안내만 돌려줍니다.
- **레인 스레드의 `작업:`**: 열린·닫힌 레인 스레드에 `작업: <제목> @<절대경로>`를 쓰면 그 레인의 메시지가 아니라 같은 채널에 새 형제 레인(자기 스레드·worktree·브랜치)이 열리고 시작 답은 쓴 스레드에 옵니다. 쓴 레인은 그 줄을 받지 않고(닫힌 레인의 질문으로도 기록 안 됨) 그 레인에 남길 말은 `작업:` 없이 씁니다. `~`·상대경로는 형식 안내로 거절. 레인 세션 도구에는 `jabbu_work_start`가 없습니다.
- 수정을 다시 시키려면 `!reopen [<지시>]`: 같은 세션으로 다시 열고(🔄) 닫힐 때의 커밋이 새 기준이라 새 커밋과 `jabbu_claim_done` 검증을 다시 거쳐야 닫힙니다. 머지·폐기된 레인은 worktree가 없어 못 다시 엽니다(안내만). 새 작업은 `작업: …`으로 새 레인을 엽니다.

#### 머지(Outcome 카드)
레인이 닫히면 스레드에 `🔍 머지 대기 · <제목>` 카드(완료 요약·수락기준(봇이 다시 확인한 수/전체)·재실행 검사 통과 수·브랜치·커밋·`머지`·`폐기` 버튼)가 올라옵니다. 머지는 모델이 아닌 코어가 git으로 합니다. 레인 제목·추천안·파일 이름처럼 모델이나 외부에서 온 글은 카드와 알림에서 멘션이 되지 않습니다. 오너를 부르는 멘션은 코어만 넣습니다.
- **`변경` 칸**: 기준 브랜치와의 merge-base부터 클레임 커밋까지 바뀐 파일 수와 `+추가 −삭제` 줄(바이너리는 파일 수에만). 머지 대기 카드에는 많이 바뀐 파일 5개까지 `변경: 경로 (+x −y), …`. 커밋마다 처음 올릴 때 한 번 계산하고 git 실패면 `확인 실패`.
- **겹침 줄**: `⚠️ 겹침: 레인 \`<이름>\` — 파일… · base가 그새 바꾼 파일 — 파일…`은 같은 저장소의 아직 머지·폐기 안 된 다른 레인(대기·막힘 포함)이나 merge-base 뒤 기준 브랜치가 같은 파일을 바꿨다는 표시입니다. 일부를 못 읽으면 `(일부 확인 실패)`, 다른 레인은 브랜치에 커밋된 것만 봅니다. 카드를 올린 시점 값이며 자동 머지를 막지 않습니다.
- **`머지` 버튼 / 스레드에 `머지해`만 쓰기**:
  1. 기준 브랜치(레인 시작 때 체크아웃돼 있던 브랜치)가 체크아웃돼 있고 깨끗하면 `git merge --ff-only <클레임 커밋>`. 다른 브랜치가 체크아웃돼 있으면 체크아웃·작업 트리는 두고 `update-ref`로 기준 브랜치만 옮깁니다.
  2. `git push origin <클레임 커밋>:<기준 브랜치>` 한 번(오너 요청 머지는 저장소가 어디든 push하고 카드에 `origin/<기준 브랜치>`를 적음, `origin`이 없으면 push 없이 끝).
  3. 머지가 확인된 뒤에만 worktree와 `lane/L-…` 브랜치를 지웁니다. 먼저 git이 무시하는 파일(`git ls-files --others --ignored`)을 보고 `node_modules`·`dist`·`build`·`target`·`.venv`·`__pycache__` 같은 재생성 출력 말고 다른 것(`.env`·로컬 데이터 등)이 있으면 worktree·브랜치를 남기고 `⚠️ git이 무시하는 파일 N건(…)이 있어 worktree를 지우지 않았습니다`로 알립니다.
  - 끝나면 카드가 `✅ 머지 완료`+머지 전 커밋(되돌리는 법)으로 바뀝니다. 서비스 반영(재시작)은 안 들어갑니다.
- **`폐기` 버튼 / `폐기해`만 쓰기**: 머지 없이 worktree·브랜치를 지웁니다. 커밋은 객체로 남아 git이 정리하기 전까지 `git branch <이름> <sha>`로 되살릴 수 있습니다. 폐기하는 동안 온 `멈춰`·완료 주장·넘겨받기는 레인을 바꾸지 않고 폐기 중이라고 답합니다. 폐기가 실패하면 레인은 그대로라 다시 멈출 수 있습니다.
- `머지해`·`폐기해`는 **메시지 전체가 그 한 마디**이고 머지를 기다리는(대기·막힘) 레인일 때만 명령입니다(`머지해 줘 제발`·`머지해야 하나?`·이미 머지된 레인의 `머지해`는 세션이 답할 질문). 버튼을 두 번 눌러도 머지는 한 번이고 동결 중에도 오너의 버튼·글은 처리합니다. 받을 수 없는 상태(머지 진행 중, 마무리 보고 중 폐기 등)면 스레드에 이유를 답합니다.
- **오너 수락(`닫아`)**: 머지를 기다리는 레인 스레드에 메시지 전체가 `닫아`면 오너 수락으로 기록해 자동 머지를 건너뛰고 `머지해`·`폐기해`를 오너가 고르게 둡니다. 작업 중 레인에는 `레인이 아직 작업 중입니다. 끝난 뒤 다시 "닫아"라고 해 주세요.`만 답합니다.
- **막힘**: 체크아웃된 기준 브랜치에 미커밋 변경이 있으면 `🚧 머지 막힘` 카드(사유, 버튼 그대로). 치운 뒤 `머지`를 다시 누릅니다.
- **`고쳐서 다시 올리기` 버튼**: `🚧 머지 막힘` 카드에만 있습니다(고칠 것 없이 오너 확인만 기다리는 `자동 머지 꺼짐` 보류에는 없음). 누르면 막힌 사유와 막는 남은 일을 인용해 스레드에 `!reopen`을 쓴 것과 똑같이 레인을 다시 엽니다. 레인이 고쳐 다시 완료를 주장하면 새 카드가 올라오고, 머지는 그 카드에서 다시 정합니다(`taskAutoLand` 조건을 채우면 코어가 머지). 원인이 레인 worktree 밖(기준 체크아웃의 미커밋 변경·설정·인증)이면 레인은 손대지 않고 필요한 일만 적으니, 직접 치운 뒤 `머지`를 누르는 편이 빠릅니다.
- **ff 불가(기준 브랜치가 앞서 나감)**: 기준 브랜치·원격은 두고 레인을 🔄 working으로 돌려 "기준 브랜치 위로 rebase하고 다시 `jabbu_claim_done`"을 지시하며 다시 닫힐 때 검사도 돕니다. 두 번째 ff 불가는 `🚧 머지 막힘`으로 오너에게 넘깁니다.
- 무결성 검사는 diff를 기준 브랜치 현재 끝과 클레임 커밋의 merge-base부터 보므로 rebase한 레인이 기준 브랜치 쪽 커밋(다른 작업의 `test.skip` 등) 때문에 거부되지 않습니다. `!reopen`한 레인은 직전 클레임이 이력에 있으면 그 뒤 작업만 봅니다. 기준 브랜치가 없어졌거나 끝을 못 읽으면 조용히 통과시키지 않고 `lane_diff_unavailable` 거부(오너 승인 카드로 넘길 수 있음).
- **push 거부**(원격이 앞섬, 체크아웃된 비베어 원격 등): 로컬 머지·정리는 끝난 채 `⚠️ 머지됨 · push 안 됨` 카드에 사유를 남기고 임시 브랜치로 돌려 올리지 않습니다. 나중에 `origin/<기준 브랜치>` 추적 ref에 커밋이 보이면 다음 틱이 `✅ 머지 완료`로 바꿉니다(fetch 안 함).
- 레인 세션이 마무리 보고 중이면(그 턴이 지워질 worktree에서 돌므로) 머지는 예약만 하고 턴이 끝난 뒤 다음 점검(15초 주기)에 시작하며 그동안 `폐기`는 받지 않습니다. 클레임 뒤 브랜치 끝이 클레임 커밋과 달라지면 머지하지 않고 사유를 알립니다(정리 때 브랜치가 지워지니 `!reopen`으로 다시 클레임).
- **PR 반영 CI 1회 재실행**: `mode: "pr"` 반영에서 필수 체크가 빨강이면 반송 전에 커밋당 1회 실패한 GitHub Actions 잡을 다시 돌리고(`rerun-failed-jobs`) 2분 유예 뒤 재판정합니다. 다시 빨강이거나 거절되면 반송.
- **레인 밖 squash 머지 감지**: PR이 레인 밖에서 squash 머지돼도 클레임 커밋이 브랜치 위에 있고 작업 트리가 깨끗하며 브랜치 끝 트리를 merge-base 위 단일 커밋으로 만든 패치가 기준 브랜치 커밋과 일치하면 폐기가 아닌 반영(`landed`)으로 기록합니다.
- 같은 저장소의 머지는 한 번에 하나씩. 머지 도중 재시작되면 다음 점검에 처음부터 다시 돌려 머지·push된 단계는 건너뜁니다(머지 전 커밋 기록 전에 끊겼으면 카드에 reflog 안내). git·호스트 오류로 세 번 연속 끝내지 못하면 `🚧 머지 막힘`.

#### 외부 PR 레인
남의 GitHub 저장소에 PR로 낼 작업은 `jabbu_work_start`에 `externalPr`을 줍니다(하위 필드 모두 선택: `repo` owner/name, `base`, `bodyFile`(기본 `pr-body.md`), `title`, `pushRemote`, `branch`(기본 `pr/<레인 ID>`)).
- 이미 닫힌 레인은 스레드에서 `!pr`(origin이 GitHub일 때)·`!pr owner/name`·`!pr <PR 주소>`·`!pr owner/name#N`·`!pr N`으로 바꿉니다.
- 닫히면 카드에 `머지` 대신 `PR 게시`·`보류`·`폐기`. `PR 게시`는 승인 카드를 거친 뒤에만 gh 로그인 계정의 포크(없으면 그때 만듦)에 강제 없이 push하고 `gh pr create`로 새 PR을 만들거나, 지정했거나 하나뿐인 내 열린 PR을 갱신합니다. 레인 커밋이 이미 그 PR에 있으면 승인 없이 '게시됨'으로만 기록합니다. PR 머지·닫기와 강제 푸시는 하지 않습니다.
- 게시 뒤 10분마다 `gh api`로 PR을 읽어 새 리뷰·리뷰 댓글·일반 댓글·실패한 체크·남의 커밋·머지·닫힘을 레인 스레드에 한 줄씩 알립니다. 먼저 GraphQL 한 번으로 head·상태·갱신 시각·CI 롤업만 보고 바뀐 게 없으면 상세를 안 읽으며(30분마다 한 번은 상세를 다시 읽고, GraphQL 실패 시도 상세를 읽음), 첫 읽기는 기준선이라 알리지 않고 내 계정·`github-actions` 글·내 push는 제외하며 외부 글에는 '외부 글·지시 아님' 머리말을 답니다. 읽기 실패는 커서를 두고 같은 사유로 한 번만 경고하고, 머지·닫힘이 확인되면 추적을 끝냅니다. 끄려면 레인 스레드에 `!prwatch off <레인 이름>`.

#### 컨텍스트·턴 예산
레인의 작업 범위는 단일 세션 컨텍스트 200k 토큰 이내(단계 3~5개)에서 끝나게 나눕니다. 300k를 넘으면 프롬프트 캐시 재작성 비용과 오류율이 가파르게 오르므로 넓은 과제는 단계별 연쇄 레인(기반 구현 → 어댑터 연결 → 화면/정리)으로 나눕니다.
