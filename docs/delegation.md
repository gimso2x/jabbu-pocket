# 작업 위임
[← 사용 설명서](guide.md)

## herdr(선택)
herdr는 `runtime: "herdr"`(기본) 원격 호스트, `herdrBoard`, `workerOmpArgs`, `workerAgy`(agy 워커)에만 필요합니다. 없어도 데몬·대화·모니터·백업, `jabbu_dispatch` simple(`omp -p`), 로컬 `[TASK]`(데몬 Mailbox의 omp RPC 자식), `runtime: "ssh-omp"` 호스트·`dispatchPool`은 돕니다. herdr로 돌던 `[TASK]`는 끝까지 herdr로 돕니다(행의 `tasks.runtime`).

- 켜기: config에 `"herdr": {}`(PATH의 `herdr`) 또는 `"herdr": {"bin": "/절대경로/herdr"}`. 자동 감지하지 않고, 바꾸면 `reload`가 `restart_required=herdr`를 알리니 재시작합니다. `daemon_ready` 로그가 `herdr=on`/`herdr=off`를 보입니다.
- 꺼짐: `runtime: "herdr"` 호스트로의 `host` 위임은 오류이고, `workerAgy`를 못 넣으니 `worker: "agy"` 요청은 omp 등급 워커로 뜹니다. 기동 때 herdr로 돌던 `working`·`blocked` 작업이 있으면 `tasks_orphaned count=N` 경고를 한 번 남기고 그 행은 건드리지 않습니다(`jabbu-pocket tasks` list·close는 그대로).
- `herdr` 없이 `herdrBoard`·`workerOmpArgs`·`workerAgy`, 비어 있는 `dispatchHosts`, `ssh-omp`가 아닌 호스트가 섞인 `dispatchHosts`를 넣으면 `config_invalid field=herdr`입니다(`ssh-omp` 호스트만이면 통과). `herdr.bin`은 절대경로여야 하고 `bin` 말고 다른 키는 거부됩니다.
- herdr 워커의 대기 알림에는 `herdr integration install omp`가 필요합니다. `doctor`는 `herdr integration status`의 `omp:` 줄이 `current`면 `ok herdr omp integration`, 아니면 `fail herdr omp integration … (warning only)`을 냅니다(dispatchHosts는 ssh로 같은 점검, 종료 코드 불변).

## `jabbu_dispatch`
채팅 세션의 host tool `jabbu_dispatch(task, mode?, name?, host?, cwd?, taskSpec?, force?, enqueueOnFull?)`(레인·모니터 세션엔 없음). `host`는 herdr가 켜졌거나 `ssh-omp` 호스트가 설정됐을 때 `dispatchHosts` 키 또는 `auto`·`local`.

- `mode`는 `simple`·`worker` 둘입니다. `mode=simple`(기본): `omp -p` 한 번, 최종 출력만 반환(10분 상한, 출력 8천자). `mode`를 생략해도 `name`·`cwd`가 있으면 worker로 보고, 명시한 `mode=simple`에 `name`·`cwd`·`taskSpec`·`host`(`local` 제외)를 같이 주면 오류입니다.
- `mode=worker`: 여러 단계·하루 넘는 작업. 답은 채팅에 가지 않고 카드·알림만 올라옵니다.
  - `taskSpec`을 채우면 [TASK] 등록(재개 포함). `name`(`t-YYYYMMDD-NN`)만 주면 진행 조회, `name`+`task`는 후속 지시입니다.
  - `taskSpec` 없는 로컬 시작은 오류입니다(`host`를 주면 원격 herdr 자유 형식 시작은 됨).
  - 로컬 [TASK](`taskSpec`에 `host` 없음)는 herdr 없이 데몬이 Mailbox origin `jabbu/task/<에이전트>`의 omp RPC 자식으로 돌리며 레인처럼 재시작 뒤 이어 돕니다.
- `host`(예: `host=wsl`·`host=auto`·`host=local`): `dispatchHosts` 호스트에서 ssh로 띄웁니다. `runtime: "ssh-omp"`는 원격 `omp`, 기본 `"herdr"`는 원격 herdr. `auto`는 `taskSpec` 신규 등록에서만 쓸 수 있고(재개엔 오류, 원래 호스트에서 이어 감) `dispatchPool` 정책으로 로컬·원격 여유 자원을 비교합니다. `local`은 `taskSpec`이 없으면 `host`를 안 준 것과 같습니다.
  - 원격 인자(herdr 경로·cwd·지시문)는 하나씩 작은따옴표로 감싸 보냅니다. cwd는 정확히 `~`만 원격 홈으로 풀리고 `~/…`는 글자 그대로이니 절대경로를 줍니다.
  - 새 원격 시작 전에 `cwd`(없으면 호스트 `workDir`, 그것도 없으면 `~`)를 호스트에서 `realpath`로 확인합니다(후속·읽기는 점검 없음). 없거나 파일이면 `시작 거부: <호스트> <사유>`이며 `$HOME`으로 대신하지 않습니다. 통과하면 호스트가 돌려준 실제 경로에서 시작하고(비밀 디렉터리 규칙 재적용) 결과의 `cwd`도 그 경로입니다.
- `force: true`: `taskSpec` 신규 등록이 `시작 거부: 호스트 여유`(메모리·디스크)나 프로바이더 쿼터 보류로 거부된 뒤 오너가 강행을 명시했을 때만 줍니다. 오너 승인 카드를 거치고 거부·시간 초과면 시작하지 않습니다.
- **동결**: `jabbu-pocket freeze` 중에는 "동결 중" 오류([동결(킬스위치)](operations.md#동결킬스위치)).

#### 감사 로그와 외부 호출 타임아웃
데몬의 외부 호출(원격 ssh, 로컬 herdr·git·`omp -p`, tasks 스윕의 원격 읽기)은 `realProcessRunner` 한 지점에서 `~/.jabbu/logs/dispatch-audit.jsonl`에 남습니다(0600, 5MB×최대 4개 회전).
- 필드: `ts`, `host`(로컬이면 `local`), `argv0`, `cmd`(마스킹 후 300자), `cmdSha256`(마스킹 전체 명령 해시 앞 16자), `rc`(타임아웃 `null`), `ms`, `timedOut`, `origin`(`jabbu_dispatch` 호출일 때).
- 기록 실패는 호출을 막지 않고 `dispatch_audit_write_failed`를 한 번 남깁니다. 데몬에서만 켜져 CLI의 `jabbu-pocket backup`·`tasks` ssh/scp는 안 남습니다.
- 타임아웃·중단으로 프로세스 그룹을 죽이면 `setsid`로 빠진 자식이 파이프를 쥐어도 그 프로세스가 끝나거나 2초 뒤 결과(`timedOut`)를 냅니다. 그래서 레인 `[check:]` 하나가 공용 검사 슬롯을 붙잡지 않습니다.

#### 위임 전 위험 검사
워커·simple 지시문의 앞 64KiB를 줄 단위로 훑습니다(taskSpec 신규는 `task`·`title`·`goal`·`scope`·`background`, 재개·후속·원격·simple은 `task`). 64KiB를 넘어 못 본 지시문은 고위험입니다.

- 고위험: 하드 리셋·강제 clean·강제 push·`main`·`master` push·`git branch -D`, `git checkout -- *`·`git restore -- '*'`, `DROP TABLE` 류, systemctl·docker·podman·pm2 조작, `mkfs`, `dd of=/dev/`, `.jabbu/secrets`.
  - 삭제·재부팅: `/`·`~`·`$HOME` 대상 `rm -rf`, 그 경로·봇 홈을 걸으며 `-delete`하거나 `-exec`·`-execdir`·`-ok`·`-okdir`로 `rm -rf`·`shred`하는 `find`, 명령 위치의 `reboot`·`shutdown`·`poweroff`·`halt`(`sudo`·`env`·`nohup` 뒤 포함)·`systemctl reboot`(`reboot 필요` 같은 산문은 아님).
- 주의: 패키지 설치, `OMP_OWNER_APPROVED`.
- 표기 환원: 줄 끝 `\` 이음(`git reset \` 다음 줄 `--hard`도 고위험, 발견은 이어진 첫 줄 번호), `$'...'`(`\n`·`\r`은 절 경계), 인용 분할(`r""m`·`s'ec'rets`), 이스케이프(`\/etc`·`\--hard`·`\"`)는 실제 셸 표기로 바꿔 검사합니다.
- `.jabbu/secrets` 변형도 고위험: `~/.jabbu/./secrets`·`$HOME//.jabbu//secrets` 같은 `/`·`./` 혼합, `~/.jabbu/sec*`·`~/.jabbu/{secrets,logs}` 같은 글롭·브레이스, 접으면 봇 홈이 되는 `cd ~/.jabbu/logs/..` 뒤 상대 `secrets/…`, 줄 바꿔 이어진 `cd ~/.jabbu` 다음 줄의 `cat secrets/x`(다음 줄은 `secrets/…`·`./secrets`·파일 명령 인자 꼴만 보고, 다른 `cd`·`popd`·코드 블록 경계에서 풀림).
- **금지 표지**: 명령이 든 절에 `하지 않는다`·`금지`·`never`·`do not` 등이 있으면 주의로 내립니다. 규칙 정의 꼴(`- git_reset_hard: git reset --hard` 같은 검사기 설명)은 명령이 접두어 뒤 백틱 안에만 있으면 주의, 접두어 뒤 평문에 있으면(`git_reset_hard: 지금 git reset --hard HEAD~9`) 고위험입니다. 줄머리 표지 `- no `는 줄 첫 절에만 적용됩니다.
  - 절 경계: 구두점(`;`·`,`·`，`·`、`, 뒤에 공백이 오는 `.`·`。`·`!`·`?`), `and`·`then`·`but`·`after`·`before`, `하고`·`한 뒤`·`한 다음`·`한 후`·`해서`·`하여`·`그리고`·`다음에`·`후에`·`뒤에`·`하지만`·`으나`·`는데`·`으면서`(`don't be afraid to`는 재촉으로 읽음). 명령 글자와 그 절 안 괄호 내용은 표지로 보지 않고, 괄호 안 명령은 안팎 절을 함께 봅니다.
  - 예: `git reset --hard origin/main 하고, rebase는 하지 마`는 고위험, `데몬 재시작(systemctl --user restart jabbu)는 하지 않는다`는 주의.
- **판정**: 고위험은 오너 승인 카드를 거쳐 승인일 때만 내보냅니다(taskSpec 신규는 등록 위험등급 L3 이상으로 상향). 거부·시간 초과·답장·승인 장치 없음이면 워커·워크트리·등록 행 없이 오류입니다. 주의는 그대로 내보내고 결과 끝에 `위험 검사: advisory (<규칙>)`. simple도 같고 승인 시 출력 끝에 `위험 검사: high_risk 승인됨 (<규칙>)`, 조회만 하는 호출은 검사하지 않습니다. 로그 `dispatch_risk_advisory`·`dispatch_risk_high`·`dispatch_risk_approved`·`dispatch_risk_refused`.
- **오너 차단 목록**: config `hostTools.extraDenyCommands`(fnmatch 명령 글롭)에 걸리면 고위험 판정과 별개로 승인 카드로도 못 넘기고 `오너 명령 차단 목록(<패턴>)에 걸려 실행할 수 없습니다` 오류입니다(로그 `dispatch_owner_deny_blocked`).

## [TASK] 상태 문서
`taskSpec`을 채우면 아래를 한 번에 만듭니다.

#### 등록과 재개
신규 `taskSpec` 필드(`?`는 선택):

- `title`, `risk`(L0~L4), `goal`, `scope[]`, `exclusions[]`, `acceptance[]`(1개 이상), `repo`(대상 호스트 git 저장소 절대경로), `background?`, `assumptions?`.
- `falsePasses[]?`: 채워도 실패로 볼 통과 방식. spec.md "# 이렇게 통과하면 실패"에 들어가 워커·리뷰·QA가 읽습니다.
- `tier?`: `high`·`middle`·`low`(생략 시 위험등급: L0·L1 low, L2 middle, L3 이상 high), `tierReason?`, `tierConfidence?`(0~1), `worker?`: `"agy"` 가능.
- `branch?`(신규만): 기본 `task/<TASKID>`, 그 저장소에 `dispatchHosts.<h>.branchRules`가 있으면 필수.
- `base?`(신규만): 워크트리 기준 ref(`origin/master`·로컬 브랜치·40자 커밋 해시). 우선순위 `taskSpec.base` > `branchRules[].base` > 메인 checkout `HEAD`. `origin/…`이면 그 브랜치만 fetch해 커밋으로 확정하고 `--no-track`으로 갈라집니다. fetch 실패·없는 ref·안전하지 않은 ref는 등록을 되돌립니다(안전하지 않은 ref는 승인 카드 전 거부). 확정 기준은 spec.md frontmatter `base`·`baseSha`, context.md와 접수 카드의 `기준: <ref> (<sha7>)`에 남습니다.

신규는 `taskSpec`+`task` 지시문을 함께 넘기고, 재개는 `{id:"T-…"}`입니다(`tier?`·`tierReason?`·`worker?`를 주면 그 모델로 재개). 마지막 PROGRESS·이전 워커 화면 80줄·spec 경로가 인계 브리프로 새 워커 첫 입력에 들어갑니다.

- **위험등급 하한**: `title`·`goal`·`scope`·`background`(`exclusions`·`falsePasses`·`acceptance`는 안 봄)의 키워드로 등급을 올리기만 합니다.
  - 인증·권한·결제·마이그레이션·시크릿·인프라·프로덕션은 `L3` 미만이면 `L3`, `drop table`·강제 푸시·이력 재작성·키 교체·백업 삭제는 `L4`.
  - 영어는 단어 경계만(`author`·`reproduction`은 해당 없음), 단독 "토큰"은 안 봅니다.
  - 올리면 접수 응답에 `위험등급을 L1→L3으로 올렸습니다(키워드: 결제).`가 붙고 `jabbu_work_start`·`작업: …`도 `title`·`brief`에 같은 하한을 씁니다. 끄는 설정은 없고 오탐은 자동 머지 대신 카드 승인이 될 뿐입니다.
- TASKID는 `T-YYYYMMDD-NN`(봇 시간대 날짜+순번). 워크트리 `<repo>-t-yyyymmdd-nn`(branch `task/T-…`), 에이전트 이름 `t-yyyymmdd-nn`(로컬 headless는 origin `jabbu/task/t-yyyymmdd-nn`).
- 로컬 신규는 `repo` 상위 디렉터리 디스크의 여유가 5GiB 또는 10% 미만이면 `시작 거부: 디스크 여유 부족 (<경로> free_gib=<n> pct=<n>, 기준 5GiB·10%)`(원격·재개는 안 봄).
- 진행 중 작업 조회(`jabbu_dispatch {host?, mode:"worker", name:"t-…"}`)는 워커 출력(헤드리스는 마지막 답) 뒤에 `AC n/m · 단계 n/m · status · 마지막 갱신` 한 줄을 붙입니다.

#### 4문서와 접수 카드
워크트리 `docs/tasks/<TASKID>/`: `context.md`(요청 원문·배경), `spec.md`(목표·범위·제외·`falsePasses`·수락기준 체크박스), `PROGRESS.md`(기계가 읽는 `status`·`updated`·`current`·`next`·단계 목록), `outcome.md`(맨 위 `## 요약` 2~3줄 + AC별 `commit`·`test`·`file` 증거).

등록 때 task 브랜치 첫 커밋(`docs(task): <TASKID> 4문서`)으로 남고 커밋이 실패하면 등록을 되돌립니다. 에이전트는 spec.md 체크박스만 `[x]`로 바꾸고(문구 수정 금지) 문서 갱신을 단계 커밋에 넣으며 `updated`에 `date -Iseconds` 시각을 씁니다.

작업 스레드에 접수 카드 1개, 루트 메시지에 상태 반응 하나(⏳ 진행 · 🔍 리뷰 · 🚧 blocked · ✅ 완료 · ❌ 취소)가 붙습니다. [TASK] 루트에는 턴 종료 반응(✅·⚠️·❌)을 달지 않고 👀만 거둡니다.

접수 카드: 첫 줄 `<호스트>에서 t-…(<제목>)가 맡았습니다. 결정이 필요하거나 끝나면 이 스레드로 알려 드립니다.`, `진행 보기: <보드 카드 링크>`(`herdrBoard` 설정 시), 빈 줄 뒤 `[목표]`(spec goal)·`[가정]`(`assumptions`, 없으면 "없음")·`[작업]`(TASKID·위험등급·브랜치·수락기준 수·워크트리). 도구 결과는 카드를 올렸으면 세션에 "카드를 되풀이하지 말라"고, 못 올렸으면 같은 모양으로 직접 쓰라고 알립니다. `taskSpec` 없이 `host`로 띄운 원격 에이전트도 도구 결과에 진행 보기 링크와 접수 모양이 실립니다.

#### Outcome 판정(스윕)
1분마다 스윕이 파일과 git만 읽어(LLM 없음) 판정합니다. 원격 호스트 TASK는 5분마다, `[check: …]`가 방금 끝났으면 바로.
- 도달 조건: spec.md 수락기준이 등록 스냅샷과 같음 · 모든 AC `[x]` · outcome.md에 AC마다 commit/test 증거 · 모든 commit이 task 브랜치에서 4문서 커밋(`docs(task): <ID> 4문서`) 이후 만든 것(main에 이미 있던·다른 브랜치·4문서 커밋 자체는 불인정) · PROGRESS `status`가 blocked 아님.
- PROGRESS의 `review`·`done`이나 "완료" 문구는 판정에 안 씁니다. 도달하면 🔍로 바꾸고 "Outcome 도달"을 한 번 올립니다(리뷰 자격일 뿐 완료 아님).
- 나머지가 맞으면 4문서 커밋 이후 diff(`--unified=0`)를 레인과 같은 무결성 분류기로 봅니다.
  - 도달을 막고 재촉되는 항목(`무결성 <분류>: …`): 추가 코드 줄의 TODO·FIXME, `it.skip`·`test.only`, `not implemented` 같은 스텁, `doc/boulder.json` 같은 작업 조정 파일의 추적 변경(`coordination_file_change`).
  - 막지 않고 카드의 `*⚠️ 무결성 경고*`로만 나오는 항목: 테스트 없는 가드 삭제, 밝히지 않은 export 삭제·기능 끄기(`undeclared_feature_removal`), 명령 없는 "통과" 주장.
  - 4문서 커밋이 없거나 git 실패·diff 512KB 초과면 `diff를 읽지 못해 무결성 검사를 미룹니다`로 도달을 미룹니다(`tasks show`·현황판은 diff를 안 읽음).
- 도달 알림은 첫 줄(제목·AC n/m·오너 멘션) 뒤 순서대로: ① outcome.md `## 요약` 2~3줄을 `• `로(줄마다 200자; 없으면 `⚠️ 요약 없음 — docs/tasks/<ID>/outcome.md를 직접 봐 주세요.`, 판정엔 무관) ② 둘 이상의 AC가 같은 커밋 증거만 댔으면 `⚠️ 증거 약함: …` ③ `*질문*`(머지 여부) ④ `*답하는 법*` ⑤ `*근거*`(`docs/tasks/<ID>/outcome.md`, `git -C <worktree> log --oneline main..<branch>`) ⑥ `작업 보드`. AC 목록·증거는 outcome.md에만 남고, 보드 링크는 알림마다 herdr `agent list`의 현재 pane으로 다시 구합니다.

#### 카드와 머지 버튼
위 문구는 알림 미리보기·현황판·로그의 `text`이고 Discord에는 같은 알림이 embed 카드로 보입니다.
- 카드: 접수 `🚀 접수 · <제목>`, 도달 `🔍 머지 대기 · <제목>`(수락기준 n/m·재실행 검사 p/q·브랜치·워커·요약·경고·오너 멘션), 막힘 `🚧 막힘 · <제목>`, 리뷰 대기 `⏳ 리뷰 대기 · <제목>`, 에이전트 없음 `👻`·워커 대기 `⏸`·nudge 상한 `🔁`. 머지 대기·리뷰 대기 카드에는 `머지` 버튼(primary)과 `머지 = close → ff merge → push → 정리 · 재시작은 포함 안 됨` 줄이 붙습니다.
- `머지` 버튼은 스레드에 "머지해"라고 답한 것과 같습니다. `🔘 머지 (버튼)` 글과 오너 글 `머지해`가 들어가 세션이 오너 승인 규칙대로 close·머지·push하고(새 권한 없음) 카드는 `▶ 머지 요청됨 · HH:MM`이 됩니다. 재클릭 `task_merge_ignored reason=duplicate`, review가 아니거나 없는 작업 `task_merge_ignored`+카드에 이유, 스레드에 못 넣으면 `task_merge_inject_rejected`+`⚠️ 머지 요청을 넣지 못함 — 스레드에 "머지해"라고 답해 주세요`. 오너가 아닌 클릭은 거부됩니다.
- **`추천대로` 버튼**: `recommend`가 있는 막힘 카드에만 붙고(`추천대로 = 위 추천 그대로 진행 · 다른 결정은 이 스레드에 답장`), 누르면 "추천대로"라고 답한 것과 같습니다. `🔘 추천대로 (버튼)` 글과 오너 글 `추천대로 (추천: <카드의 추천 300자>)`가 들어가고 카드는 `▶ 추천대로 진행 요청됨 · HH:MM — 추천: <120자>`가 됩니다. 재클릭 `task_recommend_ignored reason=duplicate`, 막힘 아님·없는 작업 `task_recommend_ignored`+`이미 처리됐거나 막힌 상태가 아님 (…)`, 못 넣음 `task_recommend_inject_rejected`+`⚠️ 추천을 넣지 못함 — 스레드에 "추천대로"라고 답해 주세요`.

- **`취소`·`⏹ 중지`·`워커가 고치기` 버튼**(오너만): 접수 카드의 `⏹ 중지`는 워커의 현재 실행을 한 번만 중지합니다(`⏹ 버튼은 현재 실행을 한 번만 중지합니다(오너 전용)`). 머지 대기·막힘 카드의 `취소`는 확인 카드(`⚠️ 취소 확인`)에서 `취소 확정`(`cancelled`로 닫음·워커 종료·워크트리와 브랜치는 보존·되돌릴 수 없음)이나 `유지`(원래 카드로)를 고르게 하고, 반영 중이거나 재시작 준비 중이면 받지 않습니다. 저장소가 PR로 반영되면(`lanes.land` `mode: "pr"`) 머지 버튼 이름이 `PR 올리기`입니다. PR 반영이 `blocked`·`held`로 멈추면 `⛔ PR 반영 멈춤: <사유>`(보류는 `보류`) 카드에 `워커가 고치기`(멈춘 사유를 "머지해" 대신 워커에게 넘겨 고치게 함)·`PR 다시 올리기`·`취소`가 붙습니다.

#### 막힘과 재도전
막히면 에이전트가 PROGRESS.md에 `status: blocked`·`blocked_reason`·`question`·`recommend`·`impact`를 적고, 스윕이 `🚧 멈춤 · <제목> — 결정이 필요합니다.`(오너 멘션, `*사유*`·`*질문*`·`*추천*`·`*영향*`·`*지금 단계*`, `작업 보드`)로 올립니다.
- **재도전**: 처음 blocked를 보면 카드 전에 워커에게 "다른 접근을 한 번 더 시도하고 그래도 막히면 시도한 2가지를 `blocked_reason`에 적어라"를 보냅니다(막힘마다 1회, 등록·마지막 재개 뒤 3회까지). 그 뒤에도 막혀 있으면 카드가 올라가며 `*사유*` 끝에 `(재도전 1회 뒤)`가 붙고, 재도전 중 `status: working`으로 돌리면 카드는 없습니다. 카드 시점은 워커가 PROGRESS를 고치고 herdr에서 멈췄을 때, herdr가 쉬는·대기·사라짐 상태일 때, 30분 지난 첫 스윕 중 하나라 최대 30분(+스윕 1분, 원격 5분) 늦을 수 있습니다.
- 재도전 없이 바로 카드: 오너 몫인 막힘(승인·자격증명·실계정·오너만 정할 범위, 워커가 `needs_owner: yes`), 동결·멈춤 중 TASK, 재도전 전송 실패, 재개 구간 3회를 다 쓴 막힘.
- 막힌 TASK의 `[check: …]`가 모두 통과하면 워커에게 "검사 통과"를 보냅니다. 동결·멈춤 중엔 보내지도 기록하지도 않고(`checks pass while blocked, held (frozen|paused)`) 해제 뒤 첫 스윕에서 같은 HEAD로 한 번 보냅니다.

#### 알림·리마인더·재촉
- 키당 한 번 알림: spec 변경 경고, 갱신 30분 넘으면 에이전트 리마인더(30분에 한 번), herdr가 `working`으로 보는 워커가 45분 넘게 갱신이 없으면 화면 끝을 붙인 스레드 알림, 2시간 넘으면 스레드 알림, 상태 문서를 처음 못 읽은 때부터 15분 넘게 못 읽으면 읽기 실패 알림.
- 리마인더는 herdr 상태가 `working`·`blocked`면 미뤘다가(`task_remind_deferred`) 쉬는 상태가 된 첫 스윕에 보내고, 상태를 못 묻거나 `unknown`이면 그대로 보냅니다.
- 에이전트가 턴을 끝내(`idle`·`done`) 미도달이면 30분을 안 기다리고 다음 스윕에 재촉합니다. 재촉·30분 리마인더에는 미충족 이유 목록(앞 8개, 줄마다 200자)이 붙고, 같은 이유 묶음은 한 번만, 한 스윕에 에이전트로 가는 프롬프트는 최대 1회입니다.
- 재촉은 등록(또는 마지막 재개) 뒤 4회까지입니다. 5번째부터 `⚠️ nudge 상한`(오너 멘션, 남은 조건)을 재개 전까지 한 번, 동결 중에도 올립니다. `taskSpec:{id}` 재개로 다시 4회를 세며 30분 리마인더는 그대로입니다. herdr에 에이전트가 없으면 `👻 에이전트 없음`(오너 멘션, 재개 안내)을 한 번, 재개 뒤 다시 사라지면 한 번 더.
- `review`로 24시간이 지나면 `🔍 리뷰 대기 <N>시간`(오너 멘션, 머지·취소 안내)을 24시간마다 한 번, 동결 중에도 올립니다. review 작업은 재판정·herdr 조회를 안 합니다. PROGRESS `updated`가 미래면 지금 시각으로 보고 `task_updated_future` 경고를 남깁니다.
- **워커 대기 알림**(herdr): herdr가 에이전트를 `blocked`(질문·승인 창 대기, 오류 정지)로 보면 다음 스윕(최대 1분)에 `⚠️ 워커 대기 · <제목>`(오너 멘션, 화면 끝 12줄 코드 펜스·비밀값 가림·못 읽으면 `읽지 못함`, `작업 보드`)을 한 번 올립니다. 대기 중인 에이전트는 새 프롬프트를 거부하므로(`agent_blocked`) herdr 화면에서 직접 답합니다. 같은 대기에는 반복하지 않고 `working`·`idle` 등을 거쳐 다시 대기하면 한 번 더 올립니다. 상태를 못 묻은 스윕은 대기 종료로 안 보고, 동결 중에도 올라가며, 재시작하면 한 번 더 올라올 수 있습니다.
- **전달 확인**(herdr; headless는 Mailbox에 바로 넣음): 후속 지시·재개·리마인더는 `herdr agent prompt --wait --until working --until blocked --timeout 15000`으로 보냅니다.
  - 시작이 관측되지 않으면(`agent_prompt_stalled`·`timeout`) 후속 지시는 "전달은 했지만 작업 시작이 확인되지 않았습니다(<코드>)", 재개는 "(시작 확인 안 됨)"으로 알리고 스윕 리마인더는 보낸 것으로 쳐 30분 안에 다시 안 보냅니다(`task_remind_unconfirmed`).
  - `--wait`를 모르는 옛 herdr에는 플래그 없이 한 번 더 보내고, 로컬 시작에서 `agent start`가 실패하면 그 시작이 만든 워크스페이스를 닫습니다.

#### 재개 점검과 재개 이해
- **재개 점검**: `taskSpec:{id}` 재개 때 PROGRESS.md와 워크트리 git을 대조해 `재개 전 점검: …. 저장소 상태를 믿고 PROGRESS.md를 먼저 고친 뒤 잇는다.`로 프롬프트·도구 결과에 싣습니다: PROGRESS.md 마지막 커밋 뒤 쌓인 코드 커밋(`docs/tasks/` 밖), 빈 `next`, 단계 목록에 없는 `current`, 증거 없는 완료 단계(5개까지, 나머지 `외 N개`). 미커밋 변경은 지시 없는 `참고: ….`(`task_resume_check` 로그). 못 읽어도 재개는 막지 않고 `점검 읽기 실패: <오류>`.
- **재개 이해**: 재개 프롬프트는 에이전트가 먼저 PROGRESS.md `restated`에 `과제 / 첫 next / 완료 조건`을 한 줄로 쓰게 합니다. 스윕이 처음 보는 값을 `🔁 재개 이해: <값>`으로 한 번 올리고(게시 실패는 다음 스윕에 재시도), 재개 뒤 `updated`는 바뀌었는데 `restated`가 비었거나 재개 전과 같으면 `⚠️ 재개 뒤 PROGRESS는 갱신됐지만 재개 이해(restated)가 없습니다`를 재개당 한 번 올립니다.

#### 비밀값 가림
토큰 모양 문자열과 알려진 비밀 값은 `[REDACTED]`로 바꿔 원장·4문서·접수 카드에 씁니다.
- 등록 때: taskSpec의 `title`·`goal`·`background`·`assumptions`·`scope`·`exclusions`·`falsePasses`, 수락기준의 `[check: …]` 앞 글, `context.md` 요청 원문. 스윕도 PROGRESS.md의 `blocked_reason`·`question`·`recommend`·`impact`·`current`·`next`·`restated`와 outcome.md `## 요약`을 가린 뒤 원장·카드에 씁니다(워크트리 파일은 안 고침).
- `[check: …]` 블록은 명령이 바뀌지 않게 안 가리므로, 안에 가려질 문자열이 있으면 `taskSpec 수락기준 AC-n의 [check:] 명령에 비밀값으로 보이는 문자열이 있습니다 — 환경변수나 파일 경로로 넘기세요`로 등록을 거부합니다(원장 행·워크트리·브랜치 없음, 원문도 안 넣음).

#### 상태 기록과 CLI
완료 처리는 사람만 합니다. 봇 경로(도구·스윕)는 `done`·`cancelled`로 못 바꾸며 ledger가 거부합니다. 상태가 바뀔 때마다(등록 포함) 같은 트랜잭션에서 `task_transitions`에 `from→to`·`actor`(bot/human)·사유·시각이 쌓이고(수정·삭제 없음, 기동 전 실패로 등록을 되돌릴 때만 함께 지움) `tasks show`의 `history` 배열로 보입니다.

```sh
jabbu-pocket tasks list [--json]
jabbu-pocket tasks show <T-…>                        # 행 + 상태 전이 기록(history) + 지금 판정
jabbu-pocket tasks check <T-…>                       # 지금 판정; 떠 있는 데몬이 스윕과 같은 게시·반응
jabbu-pocket tasks land <T-…>                        # `review`에서 멈춘 반영을 머지 버튼과 같은 경로로 재시도(데몬 필요)
jabbu-pocket tasks close <T-…> --as done|cancelled   # 사람 전용. 반응 ✅/❌, 스윕 대상에서 뺌
jabbu-pocket tasks pause <T-…>                       # 오너 멈춤: 재촉·stale 알림·자동 머지 보류, 워커에 Esc(스레드 `멈춰`와 같음)
jabbu-pocket tasks resume <T-…>                      # 멈춤 해제(스윕 보류만 풀고 재개 프롬프트는 안 보냄)
```

- `tasks check`는 데몬 답을 `[check:]` 신호 수 × 900초 + 60초까지 기다립니다. 소켓이 없거나 거부되면 "daemon not reachable — judging only, nothing posted"로 로컬 판정만 하고, 요청 후 답이 없으면 "응답 지연 — 게시 여부 모름"(종료 코드 1, 로컬 재판정 안 함).
- `tasks land <T-…>`는 `review` TASK만(다른 상태는 종료 코드 2). 데몬이 머지 버튼과 같은 반영 함수를 한 번 불러 결과를 한 줄 JSON으로 돌려줍니다. 돌던 게이트는 멈추고 무결성 경고는 버튼처럼 막습니다(우회 없음). 결과 카드를 스레드에 새로 올리고 핸드오프면 `🔘 머지 (tasks land)`와 "머지해"를 올립니다. 반영 중(`in_flight`)·`draining`이거나 게이트를 멈추는 사이 상태가 바뀌면 종료 코드 2, 소켓이 없으면 "데몬이 떠 있지 않음"(종료 코드 1), `[check:]` 신호 수 × 900초 + 660초 안에 답이 없으면 "응답 지연 — 반영이 아직 진행 중일 수 있음, `tasks show <ID>`로 확인"(종료 코드 1).
- `close`는 워크트리·브랜치를 지우지 않으므로 머지 뒤 사람이 정리합니다(원격 작업은 그 호스트에서): `git -C <repo> merge task/T-…`, `git -C <repo> worktree remove <repo>-t-yyyymmdd-nn`, `git -C <repo> branch -d task/T-…`.

#### 백로그 큐(`tasks queue`)
바로 띄우지 않을 TASK 지시서를 백로그 큐(`task_queue`)에 쌓습니다.

```sh
jabbu-pocket tasks queue list [--status queued|needs_approval|dispatching|dispatched|failed|cancelled|all] [--json]
jabbu-pocket tasks queue add --origin <key> --spec <file> --task <file|text> [--priority N] [--campaign <id>] [--source manual|retro|monitor]
                             [--dedupe <key>] [--ttl-hours N] [--host <이름>] [--thread <ts>] [--worker agy]
jabbu-pocket tasks queue cancel <queue_id>           # 기다리는 행만(dispatching은 못 함)
jabbu-pocket tasks queue resume                      # 서킷 브레이커를 오너가 수동으로 풂
```

- 적재 때 위험 하한·지시문 고위험 검사·scope 보호 경로·비밀 디렉터리·branch/base를 검사하고 못 통과하면 `refused`(종료 코드 1). L3 이상이거나 `high_risk`면 `needs_approval`로 멈추고 승인은 오너 카드로만 됩니다(`tasks queue approve`는 종료 코드 2).
- 같은 `--dedupe` 키는 `failed` 뒤 24시간·완료 뒤 1시간 쿨다운(`cooldown`). TTL 후 만료(manual 72시간, retro·monitor 48시간). 자동 출처(retro·monitor)는 하루 3건, 활성 행은 50건까지.
- 자동 실행이 연속 3회 실패하면 서킷 브레이커가 열려 선점이 멈춥니다. 원인을 본 뒤 `tasks queue resume`.
- 데몬은 60초마다 큐를 훑어(0원 스윕) `queued`가 있으면 빈 슬롯에 한 건만 `[TASK]`로 시작합니다. 위험 게이트는 그대로라 `high_risk`는 `needs_approval`로 남고, 동결·드레인·자동 반영 보류·일일 비용 상한·모델 쿼터에 걸리면 그 회차를 건너뜁니다.
- 시작이 거부되면 시도 횟수를 두고 `queued`로 돌려 다음 스윕을 기다립니다. 실패는 5분·10분 간격으로 미루고 세 번째에 `failed`(DLQ)로 닫으며 출처 스레드에 한 번 알립니다. 스레드가 없는 행은 출처 채널에 `[TASK]` 루트 글을 올려 스레드를 열고(못 열면 한 번 실패로 세고 5분 뒤 재시도).
- `jabbu_dispatch`에 `enqueueOnFull: true`를 주면 모든 후보 호스트가 포화로 거부됐을 때 큐에 넣습니다(다른 거부 사유는 영향 없음).

## `[TASK]` 자동 머지
`[TASK]`는 Outcome 도달 시 보통 `🔍 머지 대기` 카드의 `머지` 버튼으로 오너의 "머지해"를 기다립니다. config `taskAutoLand`를 넣으면 아래를 **모두** 채운 TASK는 코어가 모델 턴 없이 반영합니다(필요하면 rebase·증거 해시 치환 → close → ff 머지 → push → 워크트리 정리). 카드는 `🚚 자동 머지` 알림이 되고 서비스 반영(재시작)은 포함되지 않습니다.

```json
"taskAutoLand": { "repos": ["/home/me/work/jabbu", "/home/me/work/home-bot"], "maxRisk": "L2" }
```

- 봇이 도는 호스트의 TASK, 또는 `dispatchHosts` 원격 TASK 중 그 저장소가 이 머신의 복제본에 매핑된 것(`dispatchHosts.<호스트>.repos` 또는 `lanes.land.<저장소>.remotes.<호스트>`, 위험등급이 `review.confident` 밴드 밖일 때만). 매핑이 없는 원격 TASK는 설정과 무관하게 오너에게 묻습니다. TASK 저장소(원격은 매핑된 이 머신의 복제본)의 git 공통 디렉터리(`git rev-parse --git-common-dir`)가 `repos` 항목과 같아야 합니다(같은 저장소의 다른 워크트리는 맞고 이름만 비슷한 저장소는 아님).
- 위험등급 ≤ `maxRisk`(기본 `L2`), 봇이 워크트리에서 다시 돌린 `[check: …]`가 1개 이상이고 모두 통과.
- 바뀐 파일이 보호 구역(`src/tasks/protected-paths.ts`, [설계 코어 §4](architecture.md#4-보호-구역))에 닿으면 등록 위험등급이 그 경로 하한(L3·L4) 이상이어야 하고(`보호 구역 변경: 등록 위험 L2 < 경로 하한 L3`), PROGRESS.md 단계가 모두 완료여야 합니다.
- 무결성 경고와 "같은 커밋 증거" 경고가 없고, 봇이 동결(`jabbu-pocket freeze`) 상태가 아님.

못 채우면 `머지` 버튼 카드에 `자동 머지 안 함: <이유>`, 자동 투입이 실패하면 `⚠️ 자동 머지를 시작하지 못해 직접 정해 주세요.`가 붙습니다. `jabbu-pocket reload`로 바로 켜고 끕니다([재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영)). `herdr` 없이도 씁니다.

#### `[check:]` 재실행 검사
수락기준 끝의 `[check: …]`이며 명령은 JSON argv입니다. `[check: command ["bun","run","check"]]`는 받고 `[check: bun run check]`는 TASK 등록 때 거부됩니다. 화면·시각 산출물은 `[check: file <캡처 경로>]`나 `[check: command ["bun","run","ui-smoke"]]`를 붙여 호스트가 캡처 증거를 직접 확인하게 합니다. 작업 레인의 `acceptance`도 같은 형식입니다.

#### 코어 반영 절차
로컬 `[TASK]`(자동 머지와 `머지` 버튼)는 코어가 모델 없이 반영합니다: ① 기준 브랜치가 앞서면 task worktree에서 rebase ② outcome.md·PROGRESS.md의 옛 증거 해시를 patch-id로 짝지어 바꾼 커밋 추가 ③ 끝을 SHA로 고정해 재판정(재실행 검사·무결성) ④ 레인과 같은 lander로 ff 머지·push·worktree/브랜치·워커(herdr 행이면 워크스페이스) 정리·`done`(actor `core-land`). push 거부 시 머지·`done`은 두고 "손으로 push" 경고 카드만 올립니다.

#### 모델 턴으로 넘기는 경우(handoff)
판단이 필요하면 봇이 스레드에 "머지해"를 넣어 모델 턴으로 넘깁니다: rebase 충돌, 짝 없는 증거 해시, rebase 뒤 변경 유실, worktree의 커밋 안 된 변경(추적 안 된 파일 포함), 재판정 문제·무결성 경고·판정 오류, 검증 뒤 브랜치 이동, 저장소가 이 머신의 복제본에 매핑되지 않은 원격 호스트 `[TASK]`, 실제 라이브 체크아웃일 수 있는 `origin`(`host:path`인데 `.git`으로 끝나지 않는 원격, 또는 `receive.denyCurrentBranch`가 `ignore`·`updateInstead`인 로컬 체크아웃; 평범한 로컬 경로·bare 저장소는 해당 없음).

반영 직전에 동결·멈춤·`autoland.hold`·상태 변화가 보이면 아무것도 넣지 않고 멈춥니다. 같은 `[TASK]`의 자동 머지·버튼은 한 번에 하나만 돕니다(넘긴 "머지해" 턴이 끝날 때까지 포함; 그 사이 호출은 "이미 반영 중"). 작업 레인도 같은 `taskAutoLand`를 쓰지만 머지는 코어가 직접 합니다([작업 레인](#작업-레인)의 "머지").

### 레인 자동 머지 전 독립 리뷰 (`review`)
`taskAutoLand`에 `review`를 넣으면 작업 레인은 자동 머지 직전에 독립 리뷰를 한 번 받습니다(기본 꺼짐). 로컬 `[TASK]`는 `review.confident` 밴드(위험등급이 `maxRisk` 초과 `confident.maxRisk` 이하)일 때만 받고 `maxRisk` 이하는 리뷰하지 않습니다. 그 `[TASK]`는 Outcome 도달 뒤 브랜치 끝 커밋을 같은 리뷰로 읽고, `CLEAR`(확신도 `minConfidence` 이상) 뒤 `qa`가 있으면 `PASS`까지여야 코어가 반영합니다.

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

#### 실행 QA(`qa`)
`taskAutoLand`에 `qa`를 넣으면 리뷰가 `CLEAR`인 레인·밴드 `[TASK]` 중 위험등급이 `minRisk`(기본 `L3`) 이상인 것은 실행 QA를 거칩니다(`qa` 없으면 QA 없음). 클레임 커밋만 꺼낸 임시 사본에서 `omp -p --model <model>`을 `--config <overlay>`로 한 번 돌려 `PASS` 영수증이 있어야 묻지 않고 머지합니다. `FAIL`·시간 초과는 `자동 머지 안 함` 카드.
- 사본은 `ovnfs`가 있으면 CoW 체크아웃(`ovnfs new --rev <커밋>`; 옆 `*.ovnfs` 표식이 이름을 들고 있어 정리도 `ovnfs rm`), 없거나 실패하면 분리된 `git worktree`(`--detach`)로 대신하며 `lane_qa_ovnfs_fallback`을 남깁니다.
- `overlay`는 존재하는 절대경로 파일, `model`·`timeoutMs` 제약은 `review`와 같습니다. `qa.overlay`가 다른 설치본 홈의 파일이면 그 홈을 옮기거나 지울 때 이쪽 config 로드·apply도 막힙니다(`config_invalid field=taskAutoLand.qa.overlay`).

#### 리뷰어 격리
리뷰어는 빈 임시 디렉터리(`reviews/<레인 ID>-<커밋 12자>.cwd/`, 0700)에서 돕니다. `--config <overlay>`(`.omp.yml`, 0600: 디스커버리 공급자·프로젝트 MCP·autolearn·memory 끔)와 `--no-extensions --no-skills --no-rules --no-context-files`를 받아, worktree의 `.omp/extensions`·`.mcp.json`·`AGENTS.md`·`SYSTEM.md`·`.env`가 리뷰어의 설정·확장·지시·환경이 되지 않고 worktree 파일은 절대경로 read·grep·glob으로만 읽힙니다. overlay와 임시 디렉터리는 어떻게 끝나든 지워집니다.
- 한계: OS 샌드박스가 아니라서 리뷰어가 `read`로 worktree 밖 시스템 파일(데몬 OS 사용자가 읽을 수 있는 모든 파일)을 조회하는 위험은 막히지 않습니다. `[check:]`는 원래 레인 코드를 데몬 권한으로 실행합니다.

## PR 자동 인테이크 (`pr-intake`)
`jabbu-pocket pr-intake`는 설치본 저장소의 열린 PR을 리뷰→수정→머지 순으로 한 번 훑는 상태머신입니다.
- draft·필수 체크 진행 중 PR은 skipped, CI 미통과·머지 충돌·수정 라운드 상한(기본 2회) 초과는 사유와 함께 blocked. 미해결 리뷰는 사유를 PR 코멘트로 정제해 올리고(비신뢰 GitHub 텍스트는 1줄로 평탄화해 인용 펜스로 감쌈) 수정을 기다립니다.
- 머지는 autoMerge 정책·필수 체크 통과·미해결 리뷰 0건에 `mergeStateStatus`가 `CLEAN`일 때만(`UNKNOWN`이면 이번 스윕은 건너뜀).
- 기본은 dry-run: 호출 없이 `pr-intake pr=<번호> state=<상태> action=<동작> reason=<사유>` 줄과 `pr_intake_done …`만 냅니다. `--apply`는 상태 파일 `<home>/pr-intake-records.json`에 전이를 저장하고 코멘트·머지를 실제로 합니다. PR마다 head SHA·리뷰 커서(마지막 스레드 코멘트 id)로 중복 처리를 막습니다.
- `--repo <owner/name>`(기본 origin 원격), `--limit <n>`(기본 50). 수정 커밋은 스스로 만들지 않아(`ports` 주입으로 확장) 기본 포트에서 미해결 리뷰가 남은 PR은 코멘트 없이 사유와 함께 blocked입니다.

## 작업 레인
`작업: <제목> @<프로젝트 절대경로>` 메시지나 host tool `jabbu_work_start`로 레인이 열려, 그 경로의 git 저장소 전용 worktree에서 일합니다. `작업:` 메시지는 별도 스레드를 열고, `jabbu_work_start`는 호출한 대화가 이미 스레드이면 그 대화의 첫 레인이 그 스레드를 그대로 쓰며 그 밖에는 새 스레드를 엽니다.
- 모델은 오너가 레인을 달라고 했거나, 오너와의 스레드가 따로 필요하거나, 결과를 외부 PR로 낼 때(`externalPr`)만 스스로 엽니다. 그 밖의 긴 구현은 `[TASK]` 위임(`jabbu_dispatch`)이 기본입니다.
- 레인 ID `L-YYYYMMDD-NN`(봇 시간대 날짜). 저장소 옆 `<저장소>-l-yyyymmdd-nn` worktree의 브랜치 `lane/L-YYYYMMDD-NN`에서 일하고(경로가 하위 디렉터리였으면 worktree 안 같은 하위 경로) 저장소 체크아웃은 안 건드립니다. git 저장소가 아니거나 HEAD가 분리됐거나 경로에 영숫자·`_ . / -` 밖의 문자가 있으면 시작하지 않습니다. 동시에 최대 4개(레인마다 worktree라 같은 저장소에도 여럿).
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
- `[check: …]`가 있으면 코어가 worktree에서 하나씩 다시 실행해 실패하면 `check AC-n 실패`로 되돌립니다. 클레임 커밋이 worktree HEAD가 아니면 검사 없이 되돌립니다. 같은 커밋은 재검사하지 않고, 검사를 바로 못 돌렸으면 5분 뒤 재판정.
- git을 통과해도 [TASK 무결성 분류](#outcome-판정스윕) 항목(TODO/FIXME, 건너뛴 테스트, 스텁, `doc/boulder.json` 변경)이나 가드 삭제(대응 부정 테스트 없음), 밝히지 않은 export 삭제, 기능 끄기(`undeclared_feature_removal`), 명령 없는 "통과" 주장이 있으면 무결성 거부(TASK에서 경고인 항목도 레인에선 거부). 예외는 오너 승인 버튼으로만, 카드를 거절하면 고칠 점이 워커에게 돌아갑니다.
- 답이 없어 만료되면 코드가 레인을 멈추고(현황판 "멈춤") 스레드에 한 번 알립니다. 같은 승인 카드는 다시 안 띄우고, 카드가 떠 있을 때 워커가 다시 완료를 알려도 만료되면 멈춥니다. `계속`이라 하면 고칠 점이 워커에게 돌아가고(동결 중이면 풀릴 때) 그 뒤 같은 사유로 다시 완료를 알리면 카드를 한 번 더 띄웁니다.

**할 일 심기**: 새 레인 세션 첫 턴 직전에 코어가 omp 할 일 목록(RPC `set_todos`)을 넣습니다: `수락기준` 단계(수락기준마다 `AC-n: <글>`, `[check: …]` 꼬리 뺌; 첫 프롬프트의 `수락기준:` 본문은 그대로)와 `마무리` 단계(`변경 모두 커밋`, `jabbu_claim_done 호출`; 수락기준이 없으면 `마무리`만). 이어 가는 세션·`!reopen`·`agent`가 `agy`일 때는 넣지 않고(`set_todos_unsupported`), 실패해도 경고(`lane_set_todos_failed`)만 남기고 턴은 돕니다.

#### 전달 불확실 행이 남은 레인
메시지의 전달 여부를 몰라 `!queue`의 `⚠ 전달 불확실` 구역에 남은 경우입니다(재시작으로 끊긴 입력은 세션 파일로 닿았는지 확인해 가능하면 보류 없이 정리하거나 한 번 자동으로 다시 보내므로, 여기에는 파일로 가릴 수 없던 것만 남습니다).
- 코어는 그 레인에 자기 발신(not-done 재지시, 재개 안내, 오너 무응답 추천안 진행, rebase 안내)을 보내지 않고 `lane_send_fenced_uncertain` 로그(`lane`·`kind`·`uncertain`)만 남깁니다(이미 들어갔을 수 있는 입력 위에 새 지시를 겹치지 않으려는 것). 메일박스 1회 알림과 `!queue` 처리는 그대로입니다.
- 오너가 그 스레드에서 `!queue retry <번호>`·`!queue close <번호>`로 정리하면 다음 발신부터 다시 갑니다. 그동안 Outcome 카드(「지난 카드」 포인터 제외) 첫 줄에 `⚠️ 전달 불확실 N건 — 코어 발신 보류 중 · /queue-jabbu에서 retry <번호> 또는 close <번호>`.
- 다른 오리진의 불확실 행은 영향 없고 멈춤(paused) 보류(`lane_send_held_paused`)가 앞섭니다.

#### 레인 관찰·넘겨받기 CLI
- **지켜보기**: `jabbu-pocket lanes watch <레인 ID|origin> [--lines N]`은 omp 세션을 읽기 전용으로 따라갑니다(사용자 글·답 글·도구 호출 한 줄씩 최근 N개, 기본 10, 새 항목 이어 붙임, Ctrl-C로 멈춤; 돌고 있으면 그 세션 파일, 아니면 다음에 이어 갈 파일). `jabbu-pocket lanes watch <T-YYYYMMDD-NN>`은 로컬 herdr `[TASK]` 워커(그 worktree의 가장 새 omp 세션)에 같은 일을 합니다.
- **하위 에이전트**: `jabbu-pocket lanes agents <레인 ID|origin>`은 세션 파일 옆 `<세션 이름>/`의 하위 에이전트 트랜스크립트를 이름·마지막 기록 시각·크기로 최신순 표시(파일만 읽음, 데몬 불필요).
- **넘겨받기**: `jabbu-pocket lanes attach <레인 ID> [--wait] [--keep-paused]`. 데몬이 그 레인의 턴(`--wait`: 끝날 때까지 기다림)과 omp 자식을 멈추면 `omp --resume`이 worktree에서 같은 세션 파일을 엽니다. omp를 끝내면 레인을 돌려주고 이어 갑니다(`--keep-paused`: 멈춘 채). 그동안 스레드 메시지는 기다리고, 데몬이 돌고 있어야 하며, 이 프로세스가 죽으면 데몬이 1분 안에 되찾습니다.

#### 닫힌 레인 스레드
- 검증을 통과하면 루트가 `🔍 제목`(머지 대기)이 되고 머지 ✅, push 거부 `⚠️`, 폐기 `🗑`. 장부에 있어 재시작해도 이어지고 worktree·브랜치는 머지·폐기가 끝날 때 지워집니다.
- 닫힌 레인 스레드의 오너 메시지(`!followup <메시지>` 포함)는 질문입니다. 레인 세션이 답하되 닫힌 채 history에 `owner_question`만 남고, worktree가 없는 레인의 세션은 원래 저장소에서 답합니다. `!model`·`!new`·`!queue` 같은 채팅 명령은 원래대로 동작하고 history에 안 남습니다. 답만 하고 수정·커밋·완료 주장은 말라는 안내는 프롬프트 문구라 파일 수정 자체는 못 막습니다. 도구로 거부하는 것은 닫힌 레인의 `jabbu_claim_done`·`jabbu_lane_progress` 둘뿐이고 아무것도 안 바꾸고 `!reopen` 안내만 돌려줍니다.
- **레인 스레드의 `작업:`**: 열린·닫힌 레인 스레드에 `작업: <제목> @<절대경로>`를 쓰면 그 레인의 메시지가 아니라 같은 채널에 새 형제 레인(자기 스레드·worktree·브랜치)이 열리고 시작 답은 쓴 스레드에 옵니다. 쓴 레인은 그 줄을 받지 않고(닫힌 레인의 질문으로도 기록 안 됨) 그 레인에 남길 말은 `작업:` 없이 씁니다. `~`·상대경로는 형식 안내로 거절. 레인 세션 도구에는 `jabbu_work_start`가 없습니다.
- 수정을 다시 시키려면 `!reopen [<지시>]`: 같은 세션으로 다시 열고(🔄) 닫힐 때의 커밋이 새 기준이라 새 커밋과 `jabbu_claim_done` 검증을 다시 거쳐야 닫힙니다. 머지·폐기된 레인은 worktree가 없어 못 다시 엽니다(안내만). 새 작업은 `작업: …`이나 `[TASK]`.

#### 머지(Outcome 카드)
레인이 닫히면 스레드에 `🔍 머지 대기 · <제목>` 카드(완료 요약·수락기준(봇이 다시 확인한 수/전체)·재실행 검사 통과 수·브랜치·커밋·`머지`·`폐기` 버튼)가 올라옵니다. 머지는 모델이 아닌 코어가 git으로 합니다.
- **`변경` 칸**: 기준 브랜치와의 merge-base부터 클레임 커밋까지 바뀐 파일 수와 `+추가 −삭제` 줄(바이너리는 파일 수에만). 머지 대기 카드에는 많이 바뀐 파일 5개까지 `변경: 경로 (+x −y), …`. 커밋마다 처음 올릴 때 한 번 계산하고 git 실패면 `확인 실패`.
- **겹침 줄**: `⚠️ 겹침: 레인 \`<이름>\` — 파일… · base가 그새 바꾼 파일 — 파일…`은 같은 저장소의 아직 머지·폐기 안 된 다른 레인(대기·막힘 포함)이나 merge-base 뒤 기준 브랜치가 같은 파일을 바꿨다는 표시입니다. 일부를 못 읽으면 `(일부 확인 실패)`, 다른 레인은 브랜치에 커밋된 것만 봅니다. 카드를 올린 시점 값이며 자동 머지를 막지 않습니다.
- **`머지` 버튼 / 스레드에 `머지해`만 쓰기**:
  1. 기준 브랜치(레인 시작 때 체크아웃돼 있던 브랜치)가 체크아웃돼 있고 깨끗하면 `git merge --ff-only <클레임 커밋>`. 다른 브랜치가 체크아웃돼 있으면 체크아웃·작업 트리는 두고 `update-ref`로 기준 브랜치만 옮깁니다.
  2. `git push origin <클레임 커밋>:<기준 브랜치>` 한 번(오너 요청 머지는 저장소가 어디든 push하고 카드에 `origin/<기준 브랜치>`를 적음, `origin`이 없으면 push 없이 끝).
  3. 머지가 확인된 뒤에만 worktree와 `lane/L-…` 브랜치를 지웁니다. 먼저 git이 무시하는 파일(`git ls-files --others --ignored`)을 보고 `node_modules`·`dist`·`build`·`target`·`.venv`·`__pycache__` 같은 재생성 출력 말고 다른 것(`.env`·로컬 데이터 등)이 있으면 worktree·브랜치를 남기고 `⚠️ git이 무시하는 파일 N건(…)이 있어 worktree를 지우지 않았습니다`로 알립니다(원격 TASK의 PR 반영 정리도 같음).
  - 끝나면 카드가 `✅ 머지 완료`+머지 전 커밋(되돌리는 법)으로 바뀝니다. 서비스 반영(재시작)은 안 들어갑니다.
- **`폐기` 버튼 / `폐기해`만 쓰기**: 머지 없이 worktree·브랜치를 지웁니다. 커밋은 객체로 남아 git이 정리하기 전까지 `git branch <이름> <sha>`로 되살릴 수 있습니다.
- `머지해`·`폐기해`는 **메시지 전체가 그 한 마디**이고 머지를 기다리는(대기·막힘) 레인일 때만 명령입니다(`머지해 줘 제발`·`머지해야 하나?`·이미 머지된 레인의 `머지해`는 세션이 답할 질문). 버튼을 두 번 눌러도 머지는 한 번이고 동결 중에도 오너의 버튼·글은 처리합니다. 받을 수 없는 상태(머지 진행 중, 마무리 보고 중 폐기 등)면 스레드에 이유를 답합니다.
- **오너 수락(`닫아`)**: 머지를 기다리는 레인 스레드에 메시지 전체가 `닫아`면 오너 수락으로 기록해 자동 머지를 건너뛰고 `머지해`·`폐기해`를 오너가 고르게 둡니다. 작업 중 레인에는 `레인이 아직 작업 중입니다. 끝난 뒤 다시 "닫아"라고 해 주세요.`만 답합니다.
- **막힘**: 체크아웃된 기준 브랜치에 미커밋 변경이 있으면 `🚧 머지 막힘` 카드(사유, 버튼 그대로). 치운 뒤 `머지`를 다시 누릅니다.
- **ff 불가(기준 브랜치가 앞서 나감)**: 기준 브랜치·원격은 두고 레인을 🔄 working으로 돌려 "기준 브랜치 위로 rebase하고 다시 `jabbu_claim_done`"을 지시하며 다시 닫힐 때 검사도 돕니다. 두 번째 ff 불가는 `🚧 머지 막힘`으로 오너에게 넘깁니다.
- 무결성 검사는 diff를 기준 브랜치 현재 끝과 클레임 커밋의 merge-base부터 보므로 rebase한 레인이 기준 브랜치 쪽 커밋(다른 작업의 `test.skip` 등) 때문에 거부되지 않습니다. `!reopen`한 레인은 직전 클레임이 이력에 있으면 그 뒤 작업만 봅니다. 기준 브랜치가 없어졌거나 끝을 못 읽으면 조용히 통과시키지 않고 `lane_diff_unavailable` 거부(오너 승인 카드로 넘길 수 있음).
- **push 거부**(원격이 앞섬, 체크아웃된 비베어 원격 등): 로컬 머지·정리는 끝난 채 `⚠️ 머지됨 · push 안 됨` 카드에 사유를 남기고 임시 브랜치로 돌려 올리지 않습니다. 나중에 `origin/<기준 브랜치>` 추적 ref에 커밋이 보이면 다음 틱이 `✅ 머지 완료`로 바꿉니다(fetch 안 함).
- 레인 세션이 마무리 보고 중이면(그 턴이 지워질 worktree에서 돌므로) 머지는 예약만 하고 턴이 끝난 뒤 다음 점검(15초 주기)에 시작하며 그동안 `폐기`는 받지 않습니다. 클레임 뒤 브랜치 끝이 클레임 커밋과 달라지면 머지하지 않고 사유를 알립니다(정리 때 브랜치가 지워지니 `!reopen`으로 다시 클레임).
- **PR 반영 CI 1회 재실행**: `mode: "pr"` 반영에서 필수 체크가 빨강이면 반송 전에 커밋당 1회 실패한 GitHub Actions 잡을 다시 돌리고(`rerun-failed-jobs`) 2분 유예 뒤 재판정합니다. 다시 빨강이거나 거절되면 반송.
- **레인 밖 squash 머지 감지**: PR이 레인 밖에서 squash 머지돼도 클레임 커밋이 브랜치 위에 있고 작업 트리가 깨끗하며 브랜치 끝 트리를 merge-base 위 단일 커밋으로 만든 패치가 기준 브랜치 커밋과 일치하면 폐기가 아닌 반영(`landed`)으로 기록합니다.
- 같은 저장소의 머지는 한 번에 하나씩. 머지 도중 재시작되면 다음 점검에 처음부터 다시 돌려 머지·push된 단계는 건너뜁니다(머지 전 커밋 기록 전에 끊겼으면 카드에 reflog 안내). git·호스트 오류로 세 번 연속 끝내지 못하면 `🚧 머지 막힘`.

#### 레인 자동 머지
[`[TASK]` 자동 머지](#task-자동-머지)와 같은 `taskAutoLand`(`repos`·`maxRisk`, 재실행 검사 1개 이상 통과, 동결 아님)를 씁니다. 조건을 채우면 카드는 버튼 없는 `🚚 자동 머지` 알림이 되어 코어가 위 절차로 머지·push합니다. 레인 전용 차이:
- `risk`를 생략한 레인은 `L3`. 무결성 거부를 오너 승인으로 넘긴 레인은 안 됩니다.
- 범위 밖 파일과 막는 남은 일(`jabbu_claim_done`의 `leftovers` 중 `blocking: true`)이 없어야 합니다(막는 남은 일이 있으면 `머지` 버튼도 없음).
- `review`를 켰으면 그 커밋의 독립 리뷰가 `CLEAR`여야 합니다([독립 리뷰](#레인-자동-머지-전-독립-리뷰-review)).

하나라도 걸리면 `자동 머지 안 함: <이유>`가 붙은 버튼 카드. `작업: …` 레인은 수락기준이 없어 늘 버튼으로만 머지합니다.

#### 외부 PR 레인
남의 GitHub 저장소에 PR로 낼 작업은 `jabbu_work_start`에 `externalPr`을 줍니다(하위 필드 모두 선택: `repo` owner/name, `base`, `bodyFile`(기본 `pr-body.md`), `title`, `pushRemote`, `branch`(기본 `pr/<레인 ID>`)).
- 이미 닫힌 레인은 스레드에서 `!pr`(origin이 GitHub일 때)·`!pr owner/name`·`!pr <PR 주소>`·`!pr owner/name#N`·`!pr N`으로 바꿉니다.
- 닫히면 카드에 `머지` 대신 `PR 게시`·`보류`·`폐기`. `PR 게시`는 승인 카드를 거친 뒤에만 gh 로그인 계정의 포크(없으면 그때 만듦)에 강제 없이 push하고 `gh pr create`로 새 PR을 만들거나, 지정했거나 하나뿐인 내 열린 PR을 갱신합니다. 레인 커밋이 이미 그 PR에 있으면 승인 없이 '게시됨'으로만 기록합니다. PR 머지·닫기와 강제 푸시는 하지 않습니다.
- 게시 뒤 10분마다 `gh api`로 PR을 읽어 새 리뷰·리뷰 댓글·일반 댓글·실패한 체크·남의 커밋·머지·닫힘을 레인 스레드에 한 줄씩 알립니다. 먼저 GraphQL 한 번으로 head·상태·갱신 시각·CI 롤업만 보고 바뀐 게 없으면 상세를 안 읽으며(30분마다 한 번은 상세를 다시 읽고, GraphQL 실패 시도 상세를 읽음), 첫 읽기는 기준선이라 알리지 않고 내 계정·`github-actions` 글·내 push는 제외하며 외부 글에는 '외부 글·지시 아님' 머리말을 답니다. 읽기 실패는 커서를 두고 같은 사유로 한 번만 경고하고, 머지·닫힘이 확인되면 추적을 끝냅니다. 끄려면 레인 스레드에 `!prwatch off <레인 이름>`.

#### 컨텍스트·턴 예산
레인·TASK의 작업 범위는 단일 세션 컨텍스트 200k 토큰 이내(단계 3~5개)에서 끝나게 나눕니다. 300k를 넘으면 프롬프트 캐시 재작성 비용과 오류율이 가파르게 오르므로 넓은 과제는 단계별 연쇄 레인(기반 구현 → 어댑터 연결 → 화면/정리)으로 나눕니다.
