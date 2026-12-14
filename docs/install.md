# 설치 안내

[← 사용 설명서](guide.md)

## 요구 사항

- Linux와 systemd user 세션이 필요합니다.
  - 재부팅 뒤 자동 시작을 원하면 `loginctl enable-linger $USER`를 실행합니다.
  - WSL2에서도 됩니다. `/etc/wsl.conf`의 `[boot]`에 `systemd=true`를 넣고 Windows에서 `wsl --shutdown`으로 다시 시작한 뒤 `systemctl --user status`가 응답하는지 확인하세요.
  - WSL은 마지막 창을 닫으면 멈출 수 있으니 상시 운영은 Linux 서버가 낫습니다.
  - systemd user 세션을 켤 수 없는 호스트에서도 데몬은 돕니다. [systemd 없는 호스트](#systemd-없는-호스트)에서 빠지는 것을 확인하세요.
- [Bun](https://bun.sh): 설치한 omp의 `engines.bun` 이상이어야 합니다(omp 18.16 기준 1.4.4). 낮으면 `bun upgrade`를 실행하세요.
- omp(oh-my-pi)를 **bun 패키지로** 설치하고 로그인해 둡니다. jabbu-pocket는 omp의 기존 `~/.omp/agent` 설정을 그대로 씁니다.

  ```sh
  bun install -g @oh-my-pi/pi-coding-agent
  readlink -f "$(command -v omp)"   # …/@oh-my-pi/pi-coding-agent/dist/cli.js 여야 합니다
  omp login                         # 모델 공급자 하나 이상 로그인(브라우저 OAuth 또는 API 키)
  omp --version
  ```

  `omp --version`이 `omp/<버전>`을 내면 패키지 launcher(`dist/cli.js`)든 단독 실행 파일이든 RPC 자식으로 띄웁니다(판정은 [건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)).
- (선택) 대화 에이전트를 Antigravity CLI(`"agent": "agy"`)로 쓰려면 omp를 계속 설치해 두고 전제를 채웁니다: [agy 에이전트](usage.md#agy-에이전트)(`agy --version`·Google 로그인).
- 채팅 앱 하나 이상: Discord 봇을 만들고 서버에 초대할 권한이 필요합니다.
- (선택) 원격 위임에는 대상 호스트로의 ssh(`BatchMode`)가 필요합니다. herdr와 config `"herdr": {}`는 `runtime: "herdr"` 원격 호스트·`herdrBoard`·herdr 폴백 agy 워커에만 필요하고 `runtime: "ssh-omp"`·로컬 `[TASK]`·헤드리스 agy 워커는 없이 돕니다([herdr(선택)](delegation.md#herdr선택)).

## 코어와 설치본

이 저장소(코어)는 코드만 담습니다. 설치한 사람마다 다른 것은 `JABBU_HOME`(기본 `~/.jabbu`) 아래의 설치본입니다.

- 설치본(git에 넣지 않음)에 들어 있는 것: `config.json`, `secrets/`(봇 토큰 파일), `workspace/persona.md`, 세션, `jabbu.db`(모니터 포함), 백업, 로그.
- systemd 유닛(`packaging/*.service`·`*.timer`)은 템플릿입니다. `jabbu-pocket units render`가 자기 bun·체크아웃·홈 경로로 채웁니다.
- `examples/`는 그대로 쓰지 않고 자기 경로로 바꿔 쓰는 예시입니다.

## 설치

### 1. 소스 받기

저장소 주소는 <https://github.com/gimso2x/jabbu-pocket>입니다.

```sh
git clone https://github.com/gimso2x/jabbu-pocket.git ~/opt/jabbu
cd ~/opt/jabbu
git checkout -B main "$(git tag -l 'v*' --sort=-v:refname | grep -v -- - | head -1)"   # 최신 안정 릴리즈(프리릴리즈 제외)
bun install
bun test          # fail 0이면 됩니다. 실제 omp·gitleaks·root 전용 조건이 필요한 테스트 수십 개는 skip
bun link          # 'jabbu-pocket <명령>'과 짧은 이름 'jb <명령>'(~/.bun/bin이 PATH에 있어야 함)
```

운영 봇은 릴리즈 태그만 도는 이 체크아웃에서 돌립니다. 새 버전은 `jb update`로 받습니다([새 버전 받기와 되돌리기](operations.md#새-버전-받기와-되돌리기)).

갓 clone한 main은 최신 태그보다 앞서 있을 수 있어 첫 설치만 위 `git checkout -B main …` 한 줄이 필요합니다. 개발·PR은 별도 clone에서 합니다.

### 2. Discord 봇 만들기

[Discord 봇 만들기](discord.md)를 따라 봇·토큰·초대를 준비합니다.

### 3. 홈과 설정 만들기 (`init`)

```sh
bun src/main.ts init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID> [--omp <omp 절대경로>] [--workspace <디렉터리>]   # Discord
```

- `--owner`: 명령을 받아들일 유일한 사용자입니다. Discord는 개발자 모드에서 내 프로필 → **사용자 ID 복사**(숫자 17~20자리)로 얻습니다.
- `--app-id`는 Discord Developer Portal의 Application ID입니다. `--owner`·`--app-id` 형식이 틀리면 아무것도 만들지 않고 종료 코드 2입니다.
- `--omp`를 비우면 PATH의 `omp`를 씁니다(못 찾으면 종료 코드 2). `--workspace`를 비우면 `<홈>/workspace`입니다.
- 다음을 만듭니다.
  - 홈(`JABBU_HOME`, 기본 `~/.jabbu`, 0700)
  - `secrets/`(0700)
  - workspace 디렉터리
  - 아래 5절의 최소 키만 든 `config.json`(0600)
- `config.json`이 이미 있으면 아무것도 바꾸지 않고 종료 코드 2로 끝납니다(덮어쓰기 옵션 없음).
- 토큰은 묻지도 쓰지도 않습니다. 끝에 토큰 파일 경로(Discord는 `discord-bot-token` 하나)와 다음 단계를 출력합니다.

다른 홈을 쓰려면 모든 명령 앞에 `JABBU_HOME=<경로>`를 붙입니다. `JABBU_HOME=`·`HOME=`(빈 값)은 설정하지 않은 것과 같아 `~/.jabbu`를 씁니다.

홈·`secrets/`·workspace 자리(또는 그 상위)에 파일이 있으면 아무것도 만들지 않고 종료 코드 2입니다.

### 4. 토큰 파일

토큰은 파일로만 둡니다. 채팅·셸 기록에 남기지 마세요.

```sh
umask 077
cat > ~/.jabbu/secrets/discord-bot-token # 봇 토큰 붙여넣고 Ctrl-D
chmod 600 ~/.jabbu/secrets/*
```

Discord를 쓰지 않으면 이 절을 건너뜁니다. 나중에 채널을 끊으면 그 채널의 secrets 파일도 지우세요(남으면 유효한 자격증명이 그대로 남습니다).

### 5. 설정 파일 `~/.jabbu/config.json`

`init`이 만든 파일입니다. 선택 키는 아래 표를 보고 더합니다.

```json
{
  "schemaVersion": 1,
  "channels": {
    "discord": {
      "ownerUserId": "123456789012345678",
      "botTokenFile": "secrets/discord-bot-token",
      "applicationId": "123456789012345679"
    }
  },
  "ompExecutable": "/home/<user>/.bun/bin/omp",
  "workspaceDir": "/home/<user>/.jabbu/workspace",
  "sessionRetentionDays": 30
}
```

`config.json`을 저장하면 실행 중인 데몬이 바로 다시 읽습니다(SIGHUP·`jabbu-pocket reload`와 같은 규칙, [재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영) 참고). `soul.md`·`persona.md`·`owner.md`·`context-map.md`는 감시하지 않고 omp 자식을 새로 띄울 때마다 다시 읽으며, 캐시가 따뜻한 대화는 일부러 옛 사본을 유지합니다.

| 키 | 필수 | 설명 |
| --- | --- | --- |
| `schemaVersion` | 예 | 항상 `1` |
| `channels.slack`·`channels.teams`, 최상위 `slack`·`mentionFreeChannels`·`peerBots`·`requireMention`·`escalationChannel`·`logChannel` | 거부됨 | Slack·Teams 채널은 제거됐습니다(Discord만). 남아 있으면 `config_invalid`로 기동하지 않습니다. 같은 이름의 Discord 키는 `channels.discord.*`에 있습니다(`mentionFreeChannels`·`peerBots`·`requireMention`, 승인·완료 사본 채널은 `escalationChannelId`·`logChannelId`) |
| `channels.discord` | 아니요 | Discord를 켭니다(없으면 꺼짐). |
| `ompExecutable` | 예 | 절대경로입니다(`command -v omp`, 전역 omp). omp를 올린 뒤 `jabbu-pocket omp trial`로 이 경로를 시험합니다([봇 전용 omp](operations.md#봇-전용-omp-프로필과-업데이트-시험)) |
| `ompProfile` | 아니요 | 봇 omp 자식에 줄 `OMP_PROFILE` 이름이며 대상은 대화·레인·모니터 턴, 레인 리뷰, `jabbu_dispatch` 단순 위임, `doctor`의 모델 점검입니다. 에이전트 폴더는 `~/.omp/profiles/<이름>/agent`로 바뀌고 물려받은 `PI_CODING_AGENT_DIR`는 뺍니다. omp 규칙 `^[a-z0-9][a-z0-9._-]{0,63}$`을 어기면 `config_invalid field=ompProfile`입니다. 비우면 사람 omp와 같은 `~/.omp/agent`를 씁니다. 재시작해야 반영됩니다 |
| `ompConfigOverlay` | 아니요 | 이 설치본의 omp 자식에 `--config`로 붙일 omp 설정 파일입니다(홈 기준 상대경로 또는 절대경로). 대상은 대화·레인·모니터 턴, `jabbu_dispatch` 단순 위임이며 agy 대화·모니터 턴(agy 자식)에는 적용되지 않습니다. omp `task` 하위 에이전트도 같은 값을 봅니다. 파일이 없으면 `config_invalid field=ompConfigOverlay`입니다. 파일 내용은 새 omp 자식부터, 키 자체는 재시작해야 반영됩니다. 비우면 `--config`를 붙이지 않으며, 홈에 둔 `<이름>.omp.yml`은 이 키로 연결해야 효과가 있습니다 |
| `workspaceDir` | 예 | 일반 대화에서 omp가 작업하는 디렉터리입니다. 홈 자신·`config.json`·`secrets/`(또는 그 안)은 `config_invalid field=workspaceDir`입니다. 토큰 파일이 절차 파일 루트에 들어가지 않게 하려는 것입니다 |
| `timezone` | 아니요 | 봇 시간대입니다(IANA 이름, 예 `"Asia/Seoul"`·`"America/New_York"`). 고정 오프셋 `"+09:00"`도 되지만 DST가 없으니 DST 지역은 IANA 이름을 쓰세요. 하루 비용 상한의 날짜 경계, TASKID·레인 ID 날짜, 브리핑·현황판·TASK 문서 시각, `timezone` 없이 등록한 cron과 오프셋 없는 `at`의 시간대가 이 값을 따릅니다. 없으면 서버(호스트) 시간대를 쓰고, 틀린 이름이면 설정 오류로 시작하지 않습니다. 재시작해야 반영됩니다. cron 모니터는 등록할 때의 시간대를 저장하므로 이 값을 바꿔도 이미 등록한 cron은 그대로입니다 |
| `promptLanguage` | 아니요 | 시스템 프롬프트 안전 바닥글(절대 하지 않는 일·도구·답변 형식·워커 안내)의 언어입니다. |
| `agent` | 아니요 | 대화를 구동할 자식 에이전트입니다. 값은 `"omp"`(기본), `"agy"`이고 그 밖의 값(제거된 `"claude"`·`"gjc"` 포함)은 설정 오류입니다. [agy 에이전트](usage.md#agy-에이전트) 참고 |
| `agyExecutable` | 아니요 | `agent`가 `"agy"`일 때 쓸 Antigravity CLI 절대경로입니다(비우면 자식 PATH의 `agy`) |
| `agyAccounts` | 아니요 | `{"dir": "~/.agy-accounts", "appDataPrefix"?, "statePath"?, "autoResumeMidTurn"?, "fallbackModel"?}`입니다. |
| `model`, `thinking` | 아니요 | 봇 세션의 모델·thinking 수준입니다. 비우면 omp 기본값입니다 (`agent`가 `"agy"`면 `agy/<agy models의 id>`) |
| `sessionRetentionDays` | 아니요 | `jabbu-pocket gc`가 이전 대화 세션과 오래 쉰 채널 스레드 세션을 지우는 기준 일수입니다(기본 30). 처리되지 않은(pending·dispatched) 메시지가 있는 대화방은 기간이 지나도 지우지 않고, 세션 폴더가 없는 대화방은 원장 행의 갱신 시각으로 판단하며, 세션 폴더 자리에 심링크가 있는 대화방은 건드리지 않습니다. 원장에서는 90일 지난 끝난 수신 기록(`inbound=`)과, 대화방 원장 행이 이미 지워진 것(기간 무관, `inbound_orphans=`, 대기 중인 승인 카드가 걸린 스레드는 남김)을 지웁니다. `--dry-run`은 지울 개수만 셉니다 |
| `idleTimeoutMinutes` | 아니요 | 이 시간(분) 동안 쓰지 않은 omp 프로세스를 내림 후보로 봅니다(기본 30, `0`이면 끄기). 세션은 유지되고 다음 메시지에서 다시 띄웁니다. 대화 자식은 `idleKeepResident`가 켜져 있으면 조건이 맞을 때만, 레인은 이 시간이 지나면 바로, 모니터 자식은 일이 끝나고 2분(이 값이 더 짧으면 이 값) 뒤 내립니다. `0`이면 모니터도 내리지 않습니다 |
| `approvalTimeoutMinutes` | 아니요 | 승인 카드가 오너 답을 기다리는 시간입니다(분, 1~10080, 기본 30). 이 시간이 지나면 거부로 처리되고 카드에 마감 시각이 적힙니다. 재시작해야 반영됩니다 |
| `idleKeepResident` | 아니요 | 기본 `true`입니다. 쉰 시간이 `idleTimeoutMinutes`를 넘은 대화 자식은 아래 셋 중 하나일 때만 내립니다. |
| `coldResumeRotateTokens` | 아니요 | 식은 캐시(캐시 보존 시간 초과) 대화가 이 토큰 수 이상이면 새 epoch(새 세션)로 회전하는 기준입니다(0 이상 정수, 기본 150000). `0`이면 식은 캐시 회전만 끄고 세션 파일 32MB 회전은 그대로입니다. 채팅 대화·omp 전용이고 `reload`로 바로 반영합니다. [식은 캐시 회전](monitors.md#프롬프트-캐시-감시와-task-파일-겹침-알림) 참고 |
| `hostSessionCeiling` | 아니요 | 같은 호스트의 omp 세션 수 상한입니다(0 이상 정수, 기본 8). `idleKeepResident`의 호스트 압박 판정과 새 작업 레인·`[TASK]` 시작 용량 게이트가 이 값을 씁니다. 데몬 시작 때 읽습니다(재시작 필요) |
| `peerHopLimit` | 아니요 | 스레드마다 피어 입력 상한으로, `windowMinutes` 안에 `turns`개를 넘는 피어 글은 버립니다. 기본값은 `{"turns": 3, "windowMinutes": 30}`입니다 |
| `peerSilenceAlert` | 아니요 | 피어 무응답 알림입니다. 기본값은 `{"minutes": 10}`이고 범위는 0~1440(0이면 끔)입니다. Discord 스레드에서 `channels.discord.peerBots`를 멘션한 봇 글이 발송된 뒤 `minutes` 안에 그 피어가 그 스레드에 글을 안 쓰면 오너를 멘션해 한 번 알립니다 |
| `herdr` | 아니요 | herdr를 켭니다. `{}`이면 PATH의 `herdr`를 쓰고, `{"bin": "/절대경로/herdr"}`이면 그 파일을 로컬 herdr로 씁니다(`bin`이 절대경로가 아니면 `config_invalid field=herdr.bin`). 없으면 꺼집니다([herdr(선택)](delegation.md#herdr선택) 참고). 데몬 시작 때만 읽습니다 |
| `dispatchPool` | 아니요 | `herdr` 없이 설정 가능한 3노드 자동 호스트 선택기 정책입니다. 기본값은 `{"defaultAuto": false, "probeTimeoutMs": 3000, "probeTtlMs": 20000, "healthTtlMs": 600000, "localPenalty": 20, "simpleOffload": false, "qaOffload": false, "qaFallbackLocal": false}`입니다. |
| `dispatchHosts` | 아니요 | herdr가 필요합니다(`runtime: "ssh-omp"` 호스트만이면 `herdr` 없이도 가능). |
| `recordsRepo` | 아니요 | `[TASK]` 4문서(`docs/tasks/<ID>/`)·계획 문서(`doc/plans/*.md`)·PR 반영 누출 검사 denylist(`release/denylist.txt`)를 코드 저장소 밖 별도 기록 저장소로 분리하는 절대경로(셸 특수문자·`..` 불가)입니다. 로컬 `[TASK]` 문서를 브랜치 대신 이 저장소에 커밋합니다(원격 호스트는 `dispatchHosts.<h>.recordsDir`). `reload`로 바로 반영 |
| `workerOmpArgs` | 아니요 | 로컬 `[TASK]` 워커 omp에 덧붙이는 인자입니다. `["--prewalk"]`이면 워커가 기본 모델로 계획을 세우고 첫 edit/write부터 smol 모델로 넘어갑니다. `jabbu_dispatch` taskSpec 신규 시작과 재개 때 죽은 에이전트 재기동에 붙고, `omp -p` 단순 위임·원격 호스트(`dispatchHosts.<h>.ompArgs`를 씀)·대화 세션에는 붙지 않습니다. 문자열 배열이 아니거나 빈 문자열 원소가 있으면 `config_invalid field=workerOmpArgs`입니다 |
| `idStart` | 아니요 | 정수 1~9000, 기본 1입니다. 그날 `[TASK]`·작업 레인 번호를 이 값부터 매기며(`T-<날짜>-101`, `L-<날짜>-101`) 그날 기존 최대 번호가 더 크면 최대+1입니다. 같은 기록 저장소·저장소를 쓰는 봇끼리 값을 달리하면 번호가 충돌하지 않습니다. `reload`로 바로 반영 |
| `workerAgy` | 아니요 | `{"model": "<agy 모델 id>"}`. `taskSpec.worker: "agy"`인 로컬 L0·L1 `[TASK]`를 Antigravity CLI로 띄웁니다(동시 1개, 품질 미검증). |
| `herdrBoard` | 아니요 | herdr가 필요합니다(`herdr` 없이 넣으면 `config_invalid field=herdr`). herdr-web-ui 작업 보드로 예: `{"url": "https://herdr.example.com/task/", "api": "http://127.0.0.1:7317"}`(`api` 기본값이 이 값). 넣으면 위임 접수 카드·결정 요청·Outcome 알림에 `진행 보기`/`작업 보드` 카드 링크가 붙습니다. 카드 키는 `api`의 `/api/machines`로 정하며(로컬 에이전트는 pane id, `dispatchHosts` 호스트는 같은 이름 머신의 `<machine id>:<pane id>`) 못 찾으면 보드 첫 화면으로 링크합니다 |
| `taskAutoLand` | 아니요 | `herdr` 없이도 넣을 수 있습니다(작업 레인과 로컬 `[TASK]`가 씀). 조건을 채운 개인 저장소 `[TASK]`는 Outcome 도달 때, 작업 레인은 닫힐 때 봇이 머지합니다. 값은 `{"repos": ["/절대경로/저장소", …], "maxRisk": "L2"}`로 `repos`는 1개 이상의 절대경로, `maxRisk` 기본은 `L2`입니다. 선택 `review`는 자동 머지 전 [독립 리뷰](delegation.md#레인-자동-머지-전-독립-리뷰-review)이고, 선택 `qa`는 그 뒤 실행 QA입니다. [`[TASK]` 자동 머지](delegation.md#task-자동-머지)·[작업 레인](delegation.md#작업-레인) 참고 |
| `lanes` | 아니요 | 작업 레인 설정. 예전 `completionNudges`(자동 재촉)는 없어졌고, 남아 있어도 로드되며 시작 때 `config_warning`(`reason=config_key_ignored`) 한 줄만 남깁니다. |
| `presets` | 아니요 | 대화별 프리셋 `{"<이름>": {"label"?, "model"?, "thinking"?, "ompProfile"?, "ompConfigOverlay"?, "laneModels"?, "defaultDispatchHost"?}}`입니다. |
| `restartNotice` | 아니요 | `false`면 drain 재시작 알림을 보내지 않습니다(기본 `true`). [재시작과 drain](operations.md#재시작과-drain) 참고 |
| `recallEnabled` | 아니요 | `false`면 새 턴 프롬프트에 지난 대화 회상을 붙이지 않습니다(기본 `true`). [대화](usage.md#대화)의 "지난 대화 회상" 참고 |
| `costCap` | 아니요 | 비용 상한(omp 정가 환산, 실제 청구액 아님). `{"turnUsd": 20, "dailyUsd": 300}`처럼 양수만 받고 키가 없으면 그 상한은 꺼집니다. `turnUsd`에 닿으면 그 턴의 스레드에 경고를 한 번 올리고(턴은 계속되고 모니터 턴은 로그만) 3배를 넘으면 멈춥니다(창 안 하위 에이전트 비용과 자기 세션의 압축·확장 모델 호출 비용 포함). `dailyUsd`는 봇 시간대(`timezone`) 하루 합계(하위 에이전트 포함, omp가 턴 도중 죽은 턴도 한 번 포함)이고 넘으면 `cost_cap` 게이트가 열려 오너에게 알립니다(아무것도 멈추지 않고 자정에 닫힘). `reload`로 바로 반영 |
| `turnTimeouts` | 아니요 | 첫 응답 대기 타임아웃 분리(A-1). `{"firstEventSeconds": 60, "monitorFirstEventAbortSeconds": 180}`처럼 초 단위이고 키가 없으면 기본값(각각 60초·180초)입니다. |
| `quotaGate` | 아니요 | 프로바이더별 쿼터 게이트. `{"holdPct": 95, "pollMinutes": 5, "providers": ["anthropic", "zai"], "mode": "hold"}`(모두 선택). |
| `morningBrief` | 아니요 | 아침 브리핑(`{"cron": "0 9 * * *", "since": "24h", "channel": "<Discord 채널 id>"}`). 셋 다 선택이며 블록을 두면 켜집니다. 설정 시간대(`timezone`)의 cron 시각마다 [아침 브리핑](monitors.md#아침-브리핑)과 같은 내용을 모델 턴 없이 `channel`로(없으면 `channels.discord.alertChannelId`, 그것도 없으면 오너 홈 대화로) 보냅니다. 끝난(done·cancelled) TASK에 남은 반영 상태는 결정 칸에 넣지 않습니다. `since`는 훑을 기간입니다(`30m`·`12h`·`2d`, 기본 `24h`). `reload`로 반영합니다. |
| `routines` | 아니요 | 내장 정기 루틴(관찰지 증류·자체회고·기억 교정)입니다. 기본은 꺼짐(opt-in)이고 `{"ownerDistill"?: {…}, "selfRetro"?: {…}, "memoryAudit"?: {…}}` 세 하위 블록만 받습니다. |
| `council` | 아니요 | `!council` 협의 설정. `{"models": ["anthropic/claude-sonnet-5", "openai/gpt-5"], "synthModel": "openai/gpt-5", "critiqueRounds": 1, "timeoutSec": 600}`. |
| `wikiNotes` | 아니요 | 위키 세션 노트 통합 `{"client": "<위키 클라이언트 루트>", "agentDir": "<omp agent dir>", "repos": ["/절대경로/저장소", …]}`. |
| `hostTools` | 아니요 | `{"extraForbiddenPaths": ["~/my-private", "/srv/keys"]}`. `discord_send_file`이 기본 금지 목록에 더해 올리지 않을 경로입니다(`~/…` 또는 절대경로, 문자열 배열). `reload`로 바로 반영. [보안 메모](operations.md#보안-메모) 참고 |
| `dashboard` | 아니요 | `{"port": 7331, "bind": "127.0.0.1", "herdrWebUrl": "https://herdr.example.com/"}`. |
| `maxBundleBytes` | 아니요 | `jabbu-pocket backup` 번들 소스 합계 상한(기본 512MB)이며 `sessions/`·`config.json`·`workspace/`·`scripts/`의 바이트 합이지 압축한 tar.gz 크기가 아닙니다. |
| `offsite` | 아니요 | 오프사이트 백업 대상 `{ "ssh": "별칭 또는 user@host", "remoteDir": "/절대경로 또는 ~/경로", "keep": 14 }`. |
| `apply` | 아니요 | `{"codeRollback": "detach"}`. `jabbu-pocket apply`가 기동에 실패하고 config 롤백으로도 못 살렸을 때 코드를 `head.last-good`으로 되돌리는 방식입니다([재시작과 drain](operations.md#재시작과-drain) 7단계). `detach`(기본, 릴리즈 태그를 따라가는 설치본용)·`push`·`off`의 동작은 같은 절 7단계에 있습니다. **오너 저장소(봇이 머지하는 원격)는 `push`를 권합니다**. 다른 값이나 모르는 하위 키는 `config_invalid field=apply.…`입니다. CLI 전용입니다(`apply`가 실행할 때마다 읽음) |

config.json의 모르는 최상위 키, 제어문자가 든 `dispatchHosts` 이름, 슬래시만 남는 `offsite.remoteDir`(예 `//`)는 거부하지 않고 데몬 기동 때 `config_warning field=<키 이름> reason=unknown_key|unsafe_name|unusable` 경고만 남깁니다(값은 기록하지 않음).

- 없어진 옛 키(webhook 리스너·watcher·턴 스냅샷·커밋 이메일 설정·오너 웹 대화 설정)가 남은 config.json도 뜨고 `unknown_key`·`config_key_ignored` 경고만 남습니다.
- `offsite.remoteDir`의 연속 슬래시는 하나로 접어 씁니다. 파일 앞의 UTF-8 BOM은 무시합니다.
- config.json을 읽을 수 없으면(디렉터리·권한 등) `config_unreadable: <경로> (<errno>)`, 파일이 없을 때만 `config_missing`입니다.


#### `channels.discord`

값은 `{"ownerUserId", "botTokenFile", "applicationId", "guildIds"?, "mentionFreeChannels"?, "inlineReplyChannels"?, "peerBots"?, "requireMention"?, "laneChannelId"?, "laneForumId"?, "logChannelId"?, "escalationChannelId"?, "alertChannelId"?, "displayName"?, "awayAfter"?, "awayChannelIds"?}`입니다. 키 설명은 [Discord](usage.md#discord선택), 봇 만들기는 [Discord 봇 만들기](discord.md)

#### `promptLanguage`

`"both"`(기본, 키가 없어도 같음)는 문장마다 한국어 뒤에 영어를 붙이는 지금 형태와 바이트가 같습니다. `"ko"`는 한국어만 보내 바닥글이 `"both"`보다 35% 이상 짧아지므로 한국어만 쓰는 봇은 호출마다 캐시 읽기 비용이 줄어듭니다. `"en"`은 영어만 보내며 정보는 한국어와 같습니다.

그 밖의 값은 `config_invalid field=promptLanguage`입니다. 페르소나·soul·owner 파일과 온보딩 줄은 무관합니다. 바꾸면 이미 고정된 대화의 바닥글(`pinned-owner-docs.txt`)은 캐시가 식거나 `!new`로 새 epoch를 열 때 바뀝니다. 재시작해야 반영됩니다.

#### `agyAccounts`

`agent`가 `"agy"`일 때 `dir/order`와 `<이름>.token`으로 계정을 `--app-data-dir` 격리 전환합니다. `statePath`는 `~/` 또는 절대 파일 경로(기본 `<homeDir>/agy-quota-state.json`)이며 차단 상태 JSON을 외부 스크립트와 공유할 수 있습니다. `autoResumeMidTurn`은 불리언(기본 `false`)이며 켜면 도구 실행 뒤 429 한도 시 읽기·로컬 편집·비파괴 셸 명령만 쓴 턴에 한해 다음 계정으로 1회 자동 이어합니다(`reload`로 바로 반영).

`fallbackModel`은 omp 모델 id `provider/id`입니다. 모든 계정이 한도로 막혀 턴을 시작할 수 없으면 그 턴을 같은 대화의 omp 세션(그 모델, 호스트 도구 없이)으로 돌려 답 끝에 `-# agy 계정이 모두 한도라 <모델>으로 답함`을 붙입니다. 계정이 하나라도 풀리면 다음 턴부터 agy로 돌아갑니다(새 대화 드라이버부터)

#### `idleKeepResident`

쉰 대화 자식은 아래 셋 중 하나일 때만 내립니다. 유휴 뒤 첫 메시지의 콜드 스타트(약 5초)를 줄이려는 설정입니다.

- ① 컨텍스트 사용률 50% 이상(알 수 없으면 해당 없음).
- ② 띄운 뒤 `ompExecutable`이 가리키는 파일이 바뀜(새 omp 반영).
- ③ 호스트 압박: omp 세션 수 ≥ `hostSessionCeiling`이면 오래 쉰 자식부터 상한 미만이 될 때까지 내리고, 호스트·cgroup 메모리 여유 10% 미만이면 sweep마다 1개를 내립니다.

`agent: "agy"` 봇은 기본 `false`입니다. agy 자식은 omp 세션이 아니어서 세션 상한이 쉬는 자식 수를 묶지 못하고 내려도 세션 수가 줄지 않기 때문입니다. agy 봇이 `true`로 켜면 호스트 압박은 메모리만 봅니다.

로그 `idle_stop`의 `reason`은 `context`·`omp_changed`·`host_pressure`·`legacy`이고, 남겨 둔 쉬는 구간은 `idle_kept`로 한 번만 찍습니다. `false`면 쉬는 시간이 지나면 무조건 내립니다(`reason=legacy`). 레인·TASK 시작이 세션 상한이나 메모리로 거부되면 sweep을 바로 한 번 돌립니다. 데몬 재시작 때 적용됩니다.

#### `dispatchPool`

- `simpleOffload`·`qaOffload`는 `true`일 때만 켜지며, 미설정이면 단순 위임과 레인 QA를 로컬에서 돌립니다.
- `defaultAuto`가 `true`이면 `host`를 생략한 신규 `[TASK]`를 `dispatchHosts.*.pool.enabled` 원격 노드와 로컬 여유 자원을 비교해 자동 배치합니다.
- `"local"`·`"auto"`는 예약 키워드라서 `dispatchHosts` 이름으로 쓸 수 없습니다(`localLabel`도 거부).
- `localLabel`은 현황판 실시간 레일에서 로컬 노드를 부를 이름입니다(문자열, 예 `"oci"`, 기본 `"local"`). 제어 문자도 거부합니다.
- `healthTtlMs`(60000~86400000, 기본 600000)는 원격 호스트 경량 점검(omp·systemd-run·작업 디렉터리·프로필) 결과를 다시 쓰는 시간입니다. 점검이 실패한 호스트는 60초간 다시 묻지 않습니다.
- `reload`로 바로 반영합니다.

#### `dispatchHosts`

원격 위임 대상입니다. 예: `{"wsl": {"ssh": "wsl", "workDir": "/home/<user>/work", "herdrBin": "/home/<user>/.local/bin/herdr"}}`. `runtime`은 `"herdr"`(기본)·`"ssh-omp"`이고 호스트마다 `ompBin`·`memoryHigh`·`memoryMax`·`pool`·`repos`도 지원합니다.

- `ssh`: 공백·제어문자가 없고 `-`로 시작하지 않아야 합니다(ssh 옵션 오인 방지). 어기면 `config_invalid field=dispatchHosts.<이름>.ssh`입니다.
- `herdrBin`: 비대화형 ssh의 PATH에 herdr가 없을 때 쓸 절대경로입니다.
- `memoryHigh`·`memoryMax`: `ssh-omp` 워커 단위를 띄울 때 systemd-run 속성 `MemoryHigh=`·`MemoryMax=`로 넘기는 값입니다(`<양의 정수>K|M|G`, 예 `"4G"`; 틀리면 `config_invalid`). 호스트 아래 값이 `pool.memoryHigh`·`pool.memoryMax`보다 우선합니다.
- `ompArgs`: 문자열 배열(예 `["--prewalk"]`)이며 그 호스트 herdr 워커 omp에 덧붙습니다(`herdr agent start … -- <인자>`). 그 호스트의 omp 설정으로 해석되므로(`--prewalk`면 그 호스트 smol 모델로 넘어감) smol을 먼저 맞추고 켭니다. `workerOmpArgs`는 물려받지 않습니다.
- `ompProfile`(영문·숫자·`._-`): 그 호스트의 원격 omp 워커(`ssh-omp`·simple·QA 위임)가 쓸 프로필 이름입니다. 없으면 봇의 `ompProfile`, 그것도 없으면 원격 계정의 기본 에이전트 디렉터리(네이티브 프로필)입니다. 프로필이 호스트에 없으면 시작을 거부합니다(`omp sync` 필요).

`pool`은 `{"enabled": true, "weight": 10, "maxWorkers": 3, "minFreeMemGiB": 4, "minFreeDiskGiB": 10}` 모양입니다.

- `enabled`(필수)가 `true`인 호스트만 자동 선택(`dispatchPool`) 후보입니다.
- `weight`(정수 -100~100, 기본 0)는 점수(`여유 메모리 GiB×10 − 실행 중 워커×25 − (15분 부하/CPU 수)×15 + weight`)에 더합니다.
- 실행 중 워커가 `maxWorkers`(정수 1~32, 기본 3) 이상이거나 원격 여유 메모리·디스크가 `minFreeMemGiB`(정수 1~256, 기본 4)·`minFreeDiskGiB`(정수 1~1024, 기본 10)보다 적으면 제외합니다. 범위 밖은 `config_invalid field=dispatchHosts.<호스트>.pool.<키>`입니다.

`branchRules`(배열)는 그 호스트 저장소 `[TASK]`의 브랜치 이름 규칙입니다. 예: `{"repoPrefix": "/home/<user>/repo/", "exclude": ["/home/<user>/repo/personal"], "pattern": "^(feature/\\d{6}|hotfix/\\d{8})-[^\\s/]+$", "example": "feature/YYYYMM-기능명"}`

- `repoPrefix`는 호스트의 절대경로 접두로 경로 경계에서 맞고(`/a/repo`는 `/a/repo-x`에 맞지 않음) 여럿이 맞으면 가장 긴 접두가 이깁니다. `exclude`(선택)는 규칙에서 뺄 저장소 절대경로입니다.
- 규칙이 맞는 저장소의 신규 `taskSpec`은 `branch`가 `pattern`에 맞아야 합니다(없거나 어긋나면 승인 카드 전에 `example`과 함께 거부). 규칙이 없는 저장소는 `branch`를 생략하면 `task/<TASKID>`입니다.
- `base`(선택, 예 `"origin/master"`)는 그 저장소 `[TASK]` 워크트리가 갈라질 기준 ref 기본값입니다(`taskSpec.base`가 우선, 둘 다 없으면 메인 checkout의 `HEAD`).
- 빈 문자열·셸 메타문자·`..`·`@{`·`-` 시작 같은 안전하지 않은 값은 설정 로드 오류이고, 알 수 없는 키·상대경로·컴파일 안 되는 `pattern`은 `config_invalid field=dispatchHosts.<이름>.branchRules[n]…`입니다.

#### `workerAgy`

- 데몬에 헤드리스 포트가 있으면 herdr 없이 agy print 모드(`-p` stream-json)로, 없을 때만 herdr `--kind agy`로 돕니다(herdr로 시작한 TASK는 재개해도 herdr).
- `model`은 영숫자로 시작하는 한 단어(`-` 시작 불가)이고, 세션 한정 `--settings`로 그 워크트리(와 기록 디렉터리)만 신뢰합니다.
- `git push`·`git reset --hard`·`git clean`·`systemctl`·`jabbu`·`bun src/main.ts`·`rm -rf /` 명령과 secrets 디렉터리 `read_file`은 거부합니다(agy 1.5.17 print 모드에서 실측, `agy acp`는 이 거부를 적용하지 않아 쓰지 않음).
- 새 대화는 첫 프롬프트 앞에 워커용 안전 안내를 붙입니다. 헤드리스 agy는 턴을 입력으로 끊을 수 없어 중단은 자식 종료이고, 다음 지시는 `--conversation`으로 같은 대화를 잇습니다(못 찾으면 새 대화로 시작해 안내를 다시 붙임).
- 로그는 자식마다 `~/.gemini/antigravity-cli/log/cli-task-<에이전트>-*.log`에 남고 진행 조회는 마지막 답(`agy-last-answer.txt`)을 읽습니다.
- 한도에 걸리면 그 TASK를 blocked로 두고 `agy 한도` 카드를 한 번 올린 뒤 독촉을 멈춥니다(재개하면 풀림). 판정은 herdr면 화면의 `RESOURCE_EXHAUSTED`·`quota`·`rate limit`, 헤드리스면 턴 오류 `agy rate limited (429)`입니다.
- 조건 밖이거나 헤드리스 포트·herdr가 모두 없으면 omp 등급 워커로 뜨고 답에 이유 한 줄을 붙입니다. `reload`로 바로 반영

#### `lanes`

`models`(`{"high"?, "middle"?, "low"?}`)는 워커·레인 모델을 등급별로 정합니다(생략한 등급은 봇 기본 모델). 값은 `provider/model`이고 끝에 `:<thinking>`(예 `anthropic/claude-sonnet-5-5:medium`)을 붙이면 thinking 수준을 나눕니다.

`land`(`{"<저장소 절대경로>": {...}}`)는 저장소별 반영 방식이고, `mode`는 `"ff"`(기본, 로컬 fast-forward) 또는 `"pr"`(PR을 열고 CI 초록 뒤 머지), `remote`는 push할 원격 이름(기본 `origin`), `requiredChecks`는 초록이어야 하는 체크 이름 배열(생략하면 push한 커밋의 `ci.yml` job)입니다. `ciGraceMs`(기본 300000)는 push한 커밋에 체크가 하나도 안 보일 때 기다리는 시간, `ciTimeoutMs`(기본 3600000)는 CI 대기 상한입니다.

`remotes`(`{"<dispatchHosts 호스트>": "<그 호스트의 저장소 절대경로>"}`)를 두면 원격 호스트 `[TASK]`가 이 항목의 방식으로 반영합니다. `reload`로 바로 반영. [작업 레인](delegation.md#작업-레인) 참고

#### `presets`

이름은 `^[a-z0-9][a-z0-9._-]{0,31}$`(대소문자 무시)이고 `default`·`reset`·`off`·`none`은 이름으로 쓸 수 없습니다. `model`은 `provider/model` 또는 맨 모델 id, `thinking`은 omp thinking 수준(`off`…`max`·`auto`), `ompConfigOverlay`는 홈 기준 상대경로나 절대경로이며 기동 때 파일이 없으면 `config_invalid field=presets.<이름>.ompConfigOverlay`입니다(`reload`에서는 검사하지 않음).

`laneModels`는 `lanes.models`와 같은 모양이고, `defaultDispatchHost`는 `dispatchHosts`에 있는 이름이어야 합니다(그 키가 없으면 아무 이름이나 보관). `defaultDispatchHost`는 지금 검증과 `!preset` 목록 표시에만 쓰이고 위임 호스트 선택은 바꾸지 않습니다. 대화방의 선택은 장부 커서 `origin_preset:<대화방>`에 남으며 `reload`로 바로 반영됩니다

#### `turnTimeouts`

`firstEventSeconds`(10~600)는 턴 시작 뒤 첫 모델·도구 출력(`message_update`, 도구 실행 이벤트, 어시스턴트 `message_end`) 전까지의 침묵 한도로, 이 안에 `stall_alert`이 처음 울립니다(시작 프레임 `agent_start`·`turn_start`·`message_start`는 침묵 시계를 되감지 않음). `monitorFirstEventAbortSeconds`(30~1200)는 모니터 턴이 아무 출력 없이 이 시간을 넘기면 거는 조기 중단 한도입니다(기존 20분 누적 침묵 중단보다 먼저, 세션을 검증(probe)한 뒤 중단).

`!status`의 stall 표시와 `stall_alert`·`stall_escalated` 로그에 국면(`first_event`/`stream`)도 나옵니다. `reload`로 바로 반영

#### `quotaGate`

- `holdPct`는 1~100(기본 95), `pollMinutes`는 1~60(기본 5), `mode`는 `"hold"`(기본) 또는 `"warn"`(경보·스냅샷 기록 전용, 차단 안 함)입니다.
- `omp usage --json`을 주기적으로 조회해 기준치 이상인 프로바이더의 **새 작업 레인·`[TASK]` 시작만** 보류하고, 다른 프로바이더·기존 세션 재개·`force: true`는 통과합니다.
- 사용량이 내려가거나 초기화 시각이 지나면 자동 해제됩니다(실패 시 fail-open, `resetsAt`이 없으면 최대 5시간). `jabbu-pocket quota lift [provider]`로 수동 해제도 됩니다.
- 대화 턴이 공급자 한도 오류(`429` 등)로 실패해도 그 프로바이더 대기열을 보류하고, `omp usage --json`으로 여유 회복이 확인되면 자동 재개합니다. `!model`로 다른 프로바이더 모델로 바꾸거나 `quota lift`를 써도 즉시 풀립니다.
- 사용률이 `holdPct` 아래여도 창 평균 속도로 초기화 전에 바닥날 한도는 창마다 한 번 알림 대상에 알립니다(`mode: "warn"`이면 막지 않고 알림만 받음).
- 같은 조회의 `disabledCredentials`(OAuth 자격증명 비활성)도 프로바이더당 한 번 알립니다.
- `reload`로 바로 반영

#### `routines`

블록을 두면 그 루틴이 켜집니다. 기본 cron은 `ownerDistill`이 `15 23 * * *`, `selfRetro`가 `30 23 * * *`, `memoryAudit`이 `0 5 * * 0`(설정 시간대)입니다. 공통 키는 `enabled`·`cron`·`channel`·`copyChannel`·`model`·`thinking`이고, 루틴별 키는 `ownerDistill`의 `hours`·`maxBytes`·`maxDecisions`, `selfRetro`의 `hours`·`repos`, `memoryAudit`의 `limit`·`keepSnapshots`입니다.

재시작 없이 `reload`로 반영합니다. [내장 정기 루틴](monitors.md#내장-정기-루틴) 참고

#### `council`

`models`는 필수이며 omp 모델 id 2~4개(중복 불가), `fallbacks`는 `{"참여 모델": "대체 모델"}`입니다. 그 모델의 독립 답변이 실패(한도 소진·시간 초과 등)하면 대체 모델로 한 번 다시 묻습니다(키는 `models` 안, 값은 `models` 밖). `noToolModels`는 도구 호출을 지원하지 않는 텍스트 전용 모델 id 배열로, 해당 모델은 `--tools` 대신 `--no-tools`로 호출합니다.

`synthModel`은 종합 모델(기본 `models[0]`, 그 모델이 실패해 대체됐으면 대체 모델), `critiqueRounds`는 `0`(비판 생략) 또는 `1`(기본), `timeoutSec`은 모델 호출 하나당 제한 10~3600초(기본 600)입니다. `reload`로 바로 반영

#### `wikiNotes`

`client`는 `integrations/omp/omp-wiki-session-note.py`를 담은 위키 클라이언트 루트, `agentDir`(생략하면 `~/.omp/agent`)는 `wiki-outbox/`에서 노트를 가져가는 위치입니다. `repos`가 있으면 그 저장소(같은 git 공통 디렉터리라 워크트리 포함) 작업의 노트만, 없거나 비면 모든 저장소의 노트를 씁니다. 노트는 [TASK]가 `done`이 될 때, 작업 레인이 반영할 때, 대화 턴을 마칠 때 세 가지입니다.

- 대화 턴 노트는 대화 턴(레인·[TASK] 스레드 제외) 중 커밋한 턴과, 커밋이 없어도 정상 완료돼 답 본문(` ```card ` 펜스 제외)이 300자 이상인 턴(실패·중단 턴은 커밋이 있을 때만)을 채널 스레드·스레드 없는 채널·DM마다 하루치씩 모아 그날이 지난 뒤 첫 정리(약 1분 간격) 때 한 장으로 씁니다
- 턴마다 요청(최대 1,000자)과 답 본문(최대 6,000자, 넘으면 끝에 `…(잘림)`)을 비밀값을 가린 뒤 줄바꿈 그대로 넣고 `#`·`##` 헤딩은 `###`로 낮춥니다(노트에 `## ` 헤딩 없음, 출처는 `### 출처`). 본문이 UTF-8 20,480바이트를 넘으면 턴 경계에서 `-2`, `-3` 후속 노트로 나눕니다
- 태그는 `jabbu`·`session-log`·`turns`, project는 그날 첫 커밋 저장소 기준입니다(커밋이 없으면 기본값). 대화 턴의 커밋은 턴 앞뒤 `repos`(비면 `taskAutoLand.repos`) 저장소의 HEAD만 읽어 알아내므로 그 밖 저장소의 대화 커밋은 노트에 들어가지 않습니다
- `"turns": false`면 대화 턴 노트만 끕니다(새 행을 모으지 않고 모아 둔 행도 쓰지 않으며 [TASK]·레인 노트는 씀). 노트는 `<agentDir>/wiki-outbox/<sourceId>.json`에 쓰고 `client`의 `integrations/omp/omp-wiki-session-note.py --sweep`을 분리 실행해 가져가게 합니다
- [TASK]는 `done`이 되는 모든 경로에서 노트가 됩니다(코어의 반영, `tasks close --as done` 뒤 `tasks_sync`, 데몬이 꺼진 사이 닫힌 최근 3일치는 다음 기동 때). worktree·브랜치가 반영으로 지워지므로 내용(목표·수락기준별 결과·커밋·반영 결과)은 반영 시작 때 DB(`wiki_notes`)에 초안으로, 대화 턴 노트는 `wiki_turn_notes` 장부에 모읍니다
- `cancelled`·`merged-not-pushed`·`discarded`와 모니터 턴은 보내지 않고, 쓰기·sweep 실행 실패는 `wiki_note_failed` 경고만 남깁니다
- jabbu가 띄우는 [TASK] 워커는 `OMP_WIKI_NOTE_DISABLE=1`로 세션 노트를 끕니다(일반 `jabbu_dispatch` 실행은 그대로). `reload`로 바로 반영.

#### `dashboard`

`jabbu-pocket dashboard` 현황판의 포트·주소이며 플래그 `--port`·`--bind`가 우선합니다. 포트 기본값이 없어 `--port`·`dashboard.port` 둘 다 없으면 dashboard가 usage를 내고 종료 코드 2로 실행을 거부합니다([현황판](dashboard.md#현황판) 참고).

- `bind`: `127.0.0.1`(기본)·`::1`만 허용합니다. 그 밖의 값이나 범위(1~65535) 밖 포트는 `config_invalid field=dashboard.…`입니다.
- `allowedHosts`(선택): 호스트 이름 문자열 배열(포트·스킴 없이, 예 `["jabbu.example.com"]`)입니다. `localhost`·`127.0.0.1`·`::1` 말고 현황판이 `Host` 헤더로 받아 줄 이름이며, 터널이 공개 이름을 그대로 넘기면 넣어야 합니다. 목록 밖 `Host`는 421입니다(시작 때만 읽음).
- `usageLimits`(선택): `{omp?: [[argv…]…], agy?: [argv…], agyAccount?: [argv…], agyAccountsDir?: "/절대경로"}`로 모델 한도 칩의 명령입니다(없으면 칩도 명령 실행도 없음, [현황판](dashboard.md#현황판) 참고).
- `peerHomes`(선택): `[{"name": "<한 단어, ':'·공백·20자 초과·중복 불가>", "home": "/절대경로", "ssh": "<alias|user@host>"}]`이며 같은 호스트의 다른 설치본의 모니터·피어 상태를 현황판이 읽기 전용으로 보입니다.
  - `ssh`를 넣으면 다른 호스트의 설치본으로, 봇 생존·디스코드 상태·24시간 턴 수·열린 알림·omp RPC 세션을 ssh 단발 프로브(20초 캐시)로 읽고 이 호스트의 파일시스템은 읽지 않습니다.
  - `home`은 그 호스트에서의 절대경로(또는 `~/…`)이고, `ssh`는 `-`로 시작하지 않는 alias·`user@host`만 허용합니다(`config_invalid field=dashboard.peerHomes.<i>.ssh`).
- `channelNames`(선택): `{"<채널 ID>": "<표시 이름>"}` 객체이며 키는 비지 않고 값은 공백이 아닌 40자 이하 문자열입니다. 현황판이 채널 ID 대신 표시할 이름입니다(시작 때만 읽음, 어기면 `config_invalid field=dashboard.channelNames`).
- `herdrWebUrl`(선택, http(s) 주소): 에이전트 보드 카드 "herdr에서 답하기" 링크가 여는 herdr-web-ui 주소입니다. 없으면 링크를 그리지 않습니다.
- `opsStatus`(선택): `{"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}`로 시스템 화면 "호스트 점검" 카드의 원천입니다([현황판](dashboard.md#현황판)의 호스트 점검 참고). `command`는 빈 문자열 없는 문자열 배열(1개 이상), `url`(선택)은 http(s) 주소이고, 어긋나거나 모르는 키는 `config_invalid field=dashboard.opsStatus.<키>`입니다. 없으면 카드도 명령 실행도 없습니다.

#### `maxBundleBytes`

1 이상의 정수여야 하고, 잘못된 값은 기본값 대신 config 검증(`config_invalid field=maxBundleBytes`)에서 실패해 backup뿐 아니라 다음 데몬 기동·`gc`도 실패합니다. `--max-bundle-bytes`를 주면 그 값이 우선하고 config 값은 읽지 않습니다. `gc`·`backup`이 실행할 때마다 읽으므로(CLI 전용) 바꾼 값은 다음 `backup` 실행부터 적용되고, 데몬의 첫 기동 백업(`boot_backup`)에는 재시작 뒤에야 반영됩니다

#### `offsite`

`ssh`는 ssh 별칭이나 `user@host`(공백·`-` 시작 불가), `remoteDir`는 `/` 또는 `~/`로 시작하고 평범한 문자(영숫자와 `._+=@%:/-`, `..` 불가)만 쓰는 경로입니다. `keep`은 원격에 남길 종류별 날짜 수(1 이상, 기본 14)이고 날짜별 보존 규칙은 [백업](operations.md#백업)에 있습니다. 재시작해야 반영됩니다(데몬은 `offsite_age` 게이트를 둘지 판단하는 데만 읽고, 복제는 CLI가 실행할 때마다 config를 다시 읽습니다).

없으면 오프사이트 복제와 `offsite_age` 게이트가 모두 꺼집니다. 잘못된 값은 `config_invalid field=offsite.…`로 실패합니다

### 6. 점검

```sh
bun src/main.ts doctor
```

`doctor`는 다음을 확인하며 토큰 값은 출력하지 않습니다.

- 홈 권한 0700, 토큰 파일 0600과 접두사.
- omp·bun 경로와 버전. `bun` 줄은 PATH의 bun 경로와 `--version`을 보이며 실행 중인 bun과 다르면 `(running <버전>)`을 붙입니다.
- omp 런타임(`omp runtime`): `omp --version`이 `omp/<버전>`을 내는지 봅니다(데몬이 omp를 띄우기 전마다 하는 검사와 같음).
- omp가 쓸 수 있는 모델 수(`omp models`): 봇이 omp에 주는 환경으로 `omp models --json`을 돌려 `available=0`이면 실패합니다.
  - 로그인도 API 키도 없으면 모든 턴이 `No default model selected`로 실패하고 대화창에 `[turn failed] omp_no_model …` 안내가 갑니다.
  - config에 `model`이 있으면 목록에 있는지도 확인하며, 없으면 `omp model` 줄이 실패합니다.
- Discord를 쓰면 토큰 파일과 `discord users/@me`·`discord gateway/bot` 호출을 확인해 `ok discord …` 줄로 보이며 데몬 `daemon_ready` 로그에도 discord 상태가 찍힙니다.
- 백업 번들 존재·나이(36시간). 데몬이 한 번도 뜨지 않아 `jabbu.db`가 없는 첫 설치는 `warn backup bundle: stamp=missing …`이며 종료 코드에 들어가지 않고, 서비스를 띄우면 데몬이 첫 백업을 만들어 `ok`가 됩니다.

실패 줄과 구문 오류:

- 토큰 파일·omp 경로 실패 줄에는 고치는 명령(`chmod 600 …`, `command -v omp`로 `ompExecutable` 고치기 등)이 붙으며, 토큰 파일에 문제가 있어도 나머지 점검은 이어서 돕니다.
- `config.json` 문법 오류는 파서가 기대한 것과 흔한 원인(끝 쉼표·빠진 쉼표·따옴표 없는 키)을 알려 줍니다.

설정에 따라 다음 점검이 더해집니다.

- config에 `herdr`가 있으면 로컬 `<herdr.bin 또는 herdr> --version`을 돌려 `ok herdr: <경로> <버전>` 또는 `fail herdr: <경로> <사유>`를 내며 실패면 종료 코드 1입니다.
- config에 `dispatchHosts`가 있으면 호스트마다 `ssh -o BatchMode=yes -o ConnectTimeout=5 <ssh> true`를 돌립니다. 결과는 `ok dispatch host <이름>: ssh <별칭>` 또는 `fail dispatch host <이름>: <ssh stderr 첫 줄> (warning only)`로 한 줄씩 나오며, 꺼 둔 호스트일 수 있어 경고일 뿐 종료 코드는 그대로입니다.

첫 설치의 `warn backup bundle`·`warn omp judge`(omp에 judge 역할이 비어 있을 때)·`warn supervisor`를 뺀 나머지 줄이 모두 `ok`면 다음 단계로 갑니다.

- `warn supervisor: no active systemd user unit runs this home's daemon …` 줄은 7단계에서 서비스를 켜면 사라집니다.
- `jabbu.db`는 데몬이 처음 뜰 때 만들어지므로 그 전에 `bun src/main.ts backup`을 돌리면 `db_missing`으로 실패합니다.

### 7. 서비스 등록

[`packaging/`](../packaging)의 `jabbu.service`·`jabbu-backup.service`·`.timer`·`jabbu-gc.service`·`.timer`·`jabbu-dashboard.service`는 템플릿입니다. `@BUN@`·`@REPO_DIR@`·`@PATH@` 자리표시자를 `units render`가 지금 실행한 bun(`process.execPath`), 이 체크아웃, `HOME`으로 채워 씁니다.

`jabbu-dashboard.service`(`ExecStart=… src/main.ts dashboard`, `Restart=on-failure`)는 config에 `dashboard.port`를 넣은 뒤 `systemctl --user enable --now jabbu-dashboard`로 켭니다(데몬 재시작 불필요).

- 서비스 `ExecStart`는 bun에 `--no-env-file`을 붙입니다. bun이 작업 디렉터리의 `.env`(데몬이 홈에서 돌면 `~/.env`도)를 읽어 자식에게 물려주면 그 키가 omp 자식 환경에 한 번 더 섞이기 때문입니다. omp는 자기 몫의 `~/.env`를 스스로 읽습니다.
- `JABBU_HOME`을 지정했으면 서비스마다 `Environment=JABBU_HOME=<경로>` 줄이 들어갑니다.

```sh
bun src/main.ts units render --dry-run   # 쓰지 않고 '# <파일 이름>'과 내용을 출력
bun src/main.ts units render             # ~/.config/systemd/user에 여섯 파일 작성(--out <디렉터리>로 바꿈)
systemctl --user daemon-reload
systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
systemctl --user status jabbu
```

`units render`는 systemctl을 실행하지 않고 명령만 출력합니다.

- 대상에 내용이 다른 유닛 파일이 이미 있으면 아무 파일도 쓰지 않고 그 파일 이름을 알린 뒤 종료 코드 2로 끝나며(직접 고친 유닛을 덮어쓰지 않음), 내용이 같으면 두고 0입니다.
- `JABBU_HOME`에 공백·`"`·`\`·`%` 같은 문자가 있으면 `Environment="JABBU_HOME=<경로>"`로 인용해 씁니다. `bun`·체크아웃·`HOME` 경로까지 `%`는 `%%`로 씁니다. `JABBU_HOME`·`HOME`에 개행·탭 같은 제어문자가 들면 종료 코드 2로 거부합니다.
- 종료 코드 2: `--out ''`, 파일인 `--out`(또는 그 상위), 디렉터리인 유닛 경로, 끊어진 심볼릭 링크인 `--out`·유닛 경로.

유닛은 `KillMode=mixed`로 정지 때 데몬 본체에만 SIGTERM을 보냅니다.

- 기본값이면 omp 자식이 cgroup SIGTERM을 먼저 받아 `omp_exit expected=false`가 찍히고 drain이 턴을 마무리할 시간도 없어지기 때문입니다.
- `mixed`에서는 데몬이 끝나면 남은 프로세스가 바로 SIGKILL되고, 데몬이 `TimeoutStopSec=90` 안에 끝나지 않으면 함께 SIGKILL됩니다.

이미 설치한 호스트는 다음 중 하나로 맞추고 `systemctl --user daemon-reload` 하면 다음 재시작부터 적용됩니다.

- 설치된 `jabbu.service`를 `units render --dry-run` 출력과 맞춥니다(옮겨 두고 `units render`로 다시 쓰기).
- `KillMode=mixed`·`TimeoutStopSec=90` 두 줄을 직접 고칩니다.

봇에게 DM을 보내 👀와 답이 오면 설치가 끝난 것이며, 매일 백업·세션 정리 타이머도 위 명령으로 켰습니다([백업](operations.md#백업)).

#### 한 호스트에 설치본 둘

같은 체크아웃으로 두 번째 봇(예: 검증자 [피어 봇](usage.md#피어-봇))을 띄울 때는 홈과 유닛 이름을 나눕니다. 홈마다 DB·소켓(`jabbu.sock`)·잠금·세션·백업이 따로이고 `~/.omp/agent`(스킬·메모리)만 공유합니다.

```sh
JABBU_HOME=~/.jabbu-<이름> bun src/main.ts init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
JABBU_HOME=~/.jabbu-<이름> bun src/main.ts units render --instance <이름>   # 이름: 소문자로 시작, a-z0-9-, 24자 이내
systemctl --user daemon-reload
systemctl --user enable --now jabbu-<이름> jabbu-<이름>-backup.timer jabbu-<이름>-gc.timer
```

- `--instance`는 `JABBU_HOME`이 필요합니다(없으면 종료 코드 2). 파일은 `jabbu-<이름>.service`·`jabbu-<이름>-backup.service/.timer`·`jabbu-<이름>-gc.service/.timer`입니다. 현황판 유닛은 만들지 않으며 `--instance` 없는 출력은 전과 같습니다.
- 이름이 `backup`·`gc`·`dashboard`이거나 `-backup`·`-gc`·`-dashboard`로 끝나면 다른 유닛 이름과 겹쳐 쓸 수 없습니다(종료 코드 2).
- `jabbu-pocket apply`는 자기 설치본을 반영한 뒤 같은 체크아웃의 다른 설치본(`jabbu-<이름>`)도 차례로 반영하므로([재시작과 drain](operations.md#재시작과-drain) 8단계) 따로 재시작할 필요가 없습니다.

#### systemd 없는 호스트

`systemctl --user status`가 `Failed to connect to bus`·`Failed to read server status`로 끝나고 `loginctl show-user "$USER"`가 `not logged in or lingering`을 내면 user 유닛을 등록할 수 없으며, 로그인 세션 없이 셸만 받는 컨테이너·클라우드 VM이 그렇습니다. 1~6단계는 그대로 하고 7단계 대신 아래로 띄우며 빠지는 것은 셋입니다.

- **자동 재기동**: 유닛의 `Restart=on-failure`가 없어 크래시·watchdog 종료 뒤 봇이 멈추며, 아래 재기동 루프가 대신합니다.
- **백업·세션 정리 타이머**: `jabbu-backup.timer`(04:30)·`jabbu-gc.timer`(04:45)가 없습니다. cron이 있으면 같은 시각에 걸고, 없으면 데몬 기동 때의 백업만 남습니다.
- **`apply`·`!restart`**: 둘 다 systemd(`systemctl --user is-active`, `systemd-run --user`)로 재시작하므로 SKIP하거나 실패하고 이유로 이 절을 가리킵니다. 새 버전은 손으로 받아 데몬을 다시 띄웁니다.

```sh
# 재기동 루프: 데몬이 끝나면 5초 뒤 다시 띄운다(jabbu.lock 잠금이 있어 데몬이 둘 뜨지 않음)
mkdir -p ~/.jabbu/logs
setsid nohup sh -c 'cd ~/opt/jabbu && while :; do bun --no-env-file src/main.ts daemon; sleep 5; done' >> ~/.jabbu/logs/daemon-loop.log 2>&1 &
# cron이 있으면 타이머 대신
( crontab -l 2>/dev/null; echo '30 4 * * * cd ~/opt/jabbu && bun --no-env-file src/main.ts backup'; echo '45 4 * * * cd ~/opt/jabbu && bun --no-env-file src/main.ts gc' ) | crontab -
# 새 버전 반영: 턴이 끝나길 기다린 뒤(drain) 잠금 파일의 pid로 SIGTERM — 루프가 새 코드로 다시 띄운다
cd ~/opt/jabbu && bun src/main.ts update --no-restart && bun src/main.ts drain --wait --timeout 60 \
  && kill -TERM "$(bun -e 'console.log(JSON.parse(await Bun.file(process.env.HOME + "/.jabbu/jabbu.lock").text()).pid)')"
```

`drain --wait` 없이 SIGTERM만 보내면 데몬은 20초 뒤 남은 턴을 끊고 끝납니다.

`JABBU_HOME`을 쓸 때:

- `~/.jabbu`를 그 경로로 바꿉니다.
- 루프의 `sh -c '…'` 안과 crontab 줄 안에도 `JABBU_HOME=<경로> bun …`처럼 넣습니다. `JABBU_HOME=<경로> ( … )`는 셸 문법 오류입니다.

루프로 운영할 때:

- 루프를 멈출 때는 `sh -c` 루프 프로세스를 먼저 끝낸 뒤 데몬에 SIGTERM을 보냅니다.
- 재부팅하면 루프도 사라지므로 호스트 시작 스크립트(컨테이너 entrypoint 등)에 루프 명령을 넣습니다.
- `doctor`는 이런 호스트에서 `warn supervisor: no systemd user session …` 줄을 내고, user 세션이 있는데 이 홈의 데몬을 도는 유닛이 없으면 `warn supervisor: no active systemd user unit …`, 유닛은 있는데 백업·정리 타이머가 꺼져 있으면 타이머마다 `warn timers: <타이머> inactive …`를 냅니다(모두 경고라 종료 코드는 그대로).

### AI 에이전트에게 설치 맡기기

사람이 할 일은 Discord 봇 만들기, 토큰 붙여넣기, `omp login`의 브라우저 인증뿐이고, 나머지는 저장소를 읽고 셸을 실행할 수 있는 코딩 에이전트(Claude Code, Codex, omp 등)에게 맡길 수 있습니다. `init`·`doctor`·`units render`·`gates`가 종료 코드로 결과를 알려 에이전트가 성공 여부를 스스로 확인할 수 있습니다. 아래를 그대로 붙여넣으세요.

```text
Install this repository (jabbu-pocket) into the systemd user session on this Linux machine. Follow the "요구 사항" (Requirements) and "설치" (Installation) sections of docs/install.md.

1. Check that `systemctl --user status` responds. If this is WSL2 and it does not, tell me how to add systemd=true under [boot] in /etc/wsl.conf, then stop. If this is
not WSL2 and it does not (a container or cloud VM without a login session), tell me so, follow the "systemd 없는 호스트" section instead of step 9, and report that
auto-restart, the backup/gc timers and apply/!restart are not available there.
2. Check `bun --version`. If bun is missing, install it (jabbu-pocket itself runs on bun).
3. If omp is missing, install it with `bun install -g @oh-my-pi/pi-coding-agent` (the standalone executable works too). Confirm that `omp --version` prints `omp/<version>`.
4. `omp login` is interactive, so I will run it myself. Just tell me the command; when I say I am done, verify with `omp --version`, then run `omp models --json` and confirm its `models` array is not empty. It exits 0 even when the array is empty, so judge by the content, not the exit code; an empty list means every bot turn will fail.
5. Run `bun install && bun test && bun run check` and confirm 0 failures.
6. Ask me for my Discord user ID and the bot's Application ID (17-20 digits each) and run `bun src/main.ts init --platform discord --owner <user ID> --app-id <Application ID>`.
7. I will create the Discord bot myself. Walk me through docs/discord.md (Create the Discord bot) step by step, including the recommended server category/channel layout
(work channel in `mentionFreeChannels`/`laneChannelId`, plus optional `#승인`/`#alert`/`#log`/`#리포트` channels mapped to
`escalationChannelId`/`alertChannelId`/`logChannelId`/`morningBrief.channel`). Never take tokens over chat. I will write the token myself in a terminal with `umask
077; cat > ~/.jabbu/secrets/discord-bot-token`. Only check that the token file is mode 0600; never read or print its contents.
8. Run `bun src/main.ts doctor` and confirm it exits 0. The `warn backup bundle: stamp=missing` line is expected here (the daemon makes the first backup when it first
starts) and does not count. Neither does a `warn supervisor: no active systemd user unit runs this home's daemon` line: it goes away once step 9 enables the service. A
`warn omp judge: modelRoles.judge is empty (set it in omp: /models → Roles → Judge, ...)` line is expected too when omp has no judge role yet (without an omp config
overlay the doctor reads omp's global config); it turns ok once the judge role is set in omp. If any line fails, report that line and its cause, then stop.
9. Run `bun src/main.ts units render`, then `systemctl --user daemon-reload`, then `systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer`. Confirm
daemon_ready appears in `journalctl --user -u jabbu -n 50`. Check `loginctl show-user "$USER" -p Linger`; if it says `Linger=no`, tell me that the bot stops when I log
out and that `loginctl enable-linger "$USER"` keeps it running after logout and reboot.
10. Confirm `boot_backup_done` appears in `journalctl --user -u jabbu -n 50`, then run `bun src/main.ts doctor` again. This time every line must be ok. On a host without
a systemd user session, read `daemon_ready` and `boot_backup_done` from `~/.jabbu/logs/jabbu.log` (the daemon also writes every log line to stderr, which the loop's
`2>&1` puts in `daemon-loop.log`) instead of journalctl, and the `warn supervisor: no systemd user session` line is expected.
11. Finally, ask me to send the bot any DM. At every step, report the actual output and any failure verbatim; never claim a success you did not verify.
```
