# 설치 안내

[← 사용 설명서](guide.md)

`jb <명령>`은 `jabbu-pocket <명령>`의 짧은 이름입니다(`install.sh`·`bun link`가 연결). `bun link` 없는 소스 체크아웃에서만 `bun src/main.ts <명령>`으로 읽습니다.

## 요구 사항

- Linux + systemd user 세션. 재부팅 뒤 자동 시작은 `loginctl enable-linger $USER`.
  - WSL2: `/etc/wsl.conf`의 `[boot]`에 `systemd=true`, Windows에서 `wsl --shutdown` 뒤 `systemctl --user status`가 응답해야 합니다. 마지막 창을 닫으면 멈출 수 있어 상시 운영은 Linux 서버가 낫습니다.
  - systemd user 세션이 없어도 돕니다: [systemd 없는 호스트](#systemd-없는-호스트).
- `git`, `curl`, [Bun](https://bun.sh) 1.4.4 이상(`package.json`의 `engines.bun`). 낮으면 `bun upgrade`하고, `jb doctor`의 `bun` 줄이 `(needs bun >=1.4.4)`로 알려 줍니다.
  - 아무것도 없는 터미널(새 VM·컨테이너): bun 설치기는 `unzip`이 있어야 하고, 설치기를 돌린 그 셸에는 `~/.bun/bin`이 아직 `PATH`에 없습니다(설치기가 `~/.bashrc`에 넣은 줄은 새 셸부터). `install.sh`는 `~/.bun/bin/bun`이 있으면 그대로 쓰고, `git`·`bun`(과 `unzip`)이 없으면 설치 명령을 한꺼번에 보여 주고 아무것도 받지 않고 멈춥니다.

    ```sh
    sudo apt-get update && sudo apt-get install -y git curl unzip ca-certificates   # Debian·Ubuntu
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
    ```
- omp(oh-my-pi)를 설치하고 로그인합니다(기존 `~/.omp/agent` 설정을 그대로 씀). bun 패키지(`dist/cli.js`)를 권합니다.

  ```sh
  bun install -g @oh-my-pi/pi-coding-agent
  readlink -f "$(command -v omp)"   # bun 패키지면 …/@oh-my-pi/pi-coding-agent/dist/cli.js
  omp login                         # 공급자 하나 이상(브라우저 OAuth 또는 API 키)
  omp --version
  omp models                        # 모델이 하나 이상 보여야 합니다
  ```

  `omp --version`이 `omp/<버전>`을 내면 launcher든 단독 실행 파일이든 됩니다([건강 게이트와 자가 보고](monitors.md#건강-게이트와-자가-보고)). 모델 목록이 비면 봇의 모든 턴이 실패하고 `jb doctor`의 `omp models` 줄이 `available=0`으로 실패합니다.
- (선택) agy 대화(`"agent": "agy"`): omp도 설치해 두고 [agy 에이전트](usage.md#agy-에이전트)의 전제(`agy --version`·Google 로그인)를 채웁니다.
- Discord 봇을 만들고 서버에 초대할 권한.
- (선택) [메모리 임베딩](#8-메모리-임베딩선택): 이 호스트에 서버를 띄우려면 docker(이 사용자가 `docker info`를 돌릴 수 있어야 함)와 디스크 약 1GB(모델 640MB와 이미지), 이미 있는 서버에 붙이려면 그 주소와 키.
- (선택) 원격 위임: 대상 호스트로의 ssh(`BatchMode`). herdr 실행 파일은 `runtime: "herdr"` 호스트·`herdrBoard`·herdr 폴백 agy 워커에만 필요하고 `runtime: "ssh-omp"`·로컬 `[TASK]`·헤드리스 agy 워커는 없이 돕니다. 다만 config에 `"herdr": {}`가 없으면 `herdrBoard`·`workerOmpArgs`·`workerAgy`·비어 있거나 `ssh-omp`가 아닌 호스트가 섞인 `dispatchHosts`는 `config_invalid field=herdr`로 거부됩니다([herdr(선택)](delegation.md#herdr선택)).

## 코어와 설치본

저장소(코어)는 코드만 담고, 설치본은 `JABBU_HOME`(기본 `~/.jabbu`)에 둡니다(git 제외): `config.json`, `secrets/`, `workspace/persona.md`, 세션, `jabbu.db`(모니터 포함), 백업, 로그. `packaging/*.service`·`*.timer`는 템플릿(`jb units render`가 채움), `examples/`는 경로를 바꿔 쓰는 예시입니다.

## 설치

### 1. 소스 받기

저장소: <https://github.com/gimso2x/jabbu-pocket>. `install.sh`(README 빠른 시작)가 아래를 대신합니다.

```sh
git clone https://github.com/gimso2x/jabbu-pocket.git ~/opt/jabbu
cd ~/opt/jabbu
git checkout -B main "$(git tag -l 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1)"   # 최신 안정 릴리즈(프리릴리즈 제외)
bun install --frozen-lockfile
bun test          # fail 0이면 됩니다(실제 omp·gitleaks·root 조건이 필요한 수십 개는 skip)
bun link          # 'jabbu-pocket'과 'jb'(~/.bun/bin이 PATH에 있어야 함)
```

운영 봇은 릴리즈 태그만 도는 이 체크아웃에서 돌리고 새 버전은 `jb update`로 받습니다([새 버전 받기와 되돌리기](operations.md#새-버전-받기와-되돌리기)). clone한 main은 최신 태그보다 앞서 있을 수 있어 첫 설치만 `git checkout -B main …`이 필요합니다. 개발·PR은 별도 clone에서 합니다.

### 2. Discord 봇 만들기

[Discord 봇 만들기](discord.md)를 따라 봇·토큰·초대를 준비합니다.

### 3. 홈과 설정 만들기 (`init`)

```sh
jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID> [--omp <omp 절대경로>] [--workspace <디렉터리>]
```

- `--owner`: 명령을 받는 유일한 사용자(개발자 모드 → 프로필 → **사용자 ID 복사**, 숫자 17~20자리). `--app-id`: Developer Portal의 Application ID(같은 형식). `--platform`은 `discord`만 받고 생략하면 `discord`입니다. 인자가 틀리면 아무것도 만들지 않고 종료 코드 2.
- `--omp`와 `--workspace`는 절대경로여야 합니다. `--omp` 생략 시 PATH의 `omp`(없거나 없는 파일·디렉터리·실행 권한 없는 파일이면 종료 코드 2), `--workspace` 생략 시 `<홈>/workspace`. `--workspace`가 홈·`config.json`·`secrets/`이거나 그 안이면 종료 코드 2.
- 만드는 것: 홈(0700)·`secrets/`(0700)·workspace·아래 5절의 최소 키만 든 `config.json`(0600). 토큰은 묻지도 쓰지도 않고, 끝에 토큰 파일 경로(`discord-bot-token`)와 다음 단계를 출력합니다.
- `config.json`이 이미 있거나 홈·`secrets/`·workspace 자리(또는 상위)에 파일이 있으면 아무것도 바꾸지 않고 종료 코드 2입니다(덮어쓰기 옵션 없음).

다른 홈은 모든 명령 앞에 `JABBU_HOME=<경로>`를 붙입니다(절대경로 또는 `~`·`~/…`, 상대경로는 `home_relative`로 거부. `JABBU_HOME=` 빈 값은 미설정과 같음).

### 4. 토큰 파일

토큰은 파일로만 둡니다(채팅·셸 기록 금지). 채널을 끊으면 그 secrets 파일도 지웁니다.

```sh
umask 077
cat > ~/.jabbu/secrets/discord-bot-token # 봇 토큰 붙여넣고 Ctrl-D
chmod 600 ~/.jabbu/secrets/*
```

### 5. 설정 파일 `~/.jabbu/config.json`

`init`이 만든 파일에 아래 표의 선택 키를 더합니다.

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

저장하면 실행 중인 데몬이 바로 다시 읽습니다(SIGHUP·`jb reload`와 같은 규칙, [재시작 없이 설정 반영](operations.md#재시작-없이-설정-반영)). `soul.md`·`persona.md`·`owner.md`·`context-map.md`는 omp 자식을 새로 띄울 때마다 읽으며, 캐시가 따뜻한 대화는 일부러 옛 사본을 유지합니다. 표의 "reload"는 재시작 없이 반영, "재시작"은 재시작해야 반영입니다.

| 키 | 필수 | 설명 |
| --- | --- | --- |
| `schemaVersion` | 예 | 항상 `1` |
| `channels.slack`·`channels.teams`, 최상위 `slack`·`mentionFreeChannels`·`peerBots`·`requireMention`·`escalationChannel`·`logChannel` | 거부됨 | Slack·Teams는 제거됐고 남아 있으면 `config_invalid`로 기동하지 않습니다(최상위 `runtime`도 `config_invalid field=runtime …`). 같은 이름의 Discord 키는 `channels.discord.*`(`mentionFreeChannels`·`peerBots`·`requireMention`, 승인·완료 사본 채널은 `escalationChannelId`·`logChannelId`) |
| `channels.discord` | 예 | Discord 창구(Discord가 유일한 채널이라 없거나 `channels`가 비면 `config_invalid field=channels`). `ownerUserId`·`botTokenFile`·`applicationId`는 필수이고 ID는 17~20자리 숫자 문자열. 키(`ownerUserId`·`botTokenFile`·`applicationId`·`guildIds`·`mentionFreeChannels`·`peerBots`·`laneChannelId`·`alertChannelId` 등) 설명은 [Discord](usage.md#discord)·[Discord 봇 만들기](discord.md) |
| `ompExecutable` | 예 | omp 절대경로(`command -v omp`). omp를 올린 뒤 `jb omp trial`로 시험([봇 전용 omp](operations.md#봇-전용-omp-프로필과-업데이트-시험)) |
| `ompProfile` | 아니요 | omp 자식의 `OMP_PROFILE`(대화·레인·모니터 턴, 레인 리뷰, 단순 위임, `doctor` 모델 점검). 에이전트 폴더가 `~/.omp/profiles/<이름>/agent`가 되고 `PI_CODING_AGENT_DIR`는 뺍니다. `^[a-z0-9][a-z0-9._-]{0,63}$`를 어기면 `config_invalid field=ompProfile`. 비우면 `~/.omp/agent`. 재시작 |
| `ompConfigOverlay` | 아니요 | omp 자식에 `--config`로 붙일 설정 파일(홈 기준 상대·절대경로). 대화·레인·모니터 턴, 단순 위임, omp `task` 하위 에이전트에 적용(agy 자식은 제외). 파일이 없으면 `config_invalid field=ompConfigOverlay`. 내용은 새 omp 자식부터, 키는 재시작. 홈의 `<이름>.omp.yml`은 이 키로 연결해야 효과가 있습니다 |
| `workspaceDir` | 예 | 일반 대화에서 omp가 일하는 디렉터리(상대경로는 홈 기준). 홈·`config.json`·`secrets/`이거나 그 안, 또는 홈·`secrets/`를 품은 상위 폴더면 `config_invalid field=workspaceDir`. 폴더가 없거나 디렉터리가 아니면 `jb doctor`의 `workspace` 줄이 실패하고 데몬이 기동을 거부합니다 |
| `timezone` | 아니요 | IANA 이름(`"Asia/Seoul"`·`"America/New_York"`) 또는 고정 오프셋(`"+09:00"`, DST 지역은 IANA). 하루 비용 상한 경계, TASKID·레인 ID 날짜, 브리핑·현황판·TASK 문서 시각, 시간대 없는 cron·오프셋 없는 `at`이 따릅니다. 없으면 호스트 시간대, 틀린 이름은 설정 오류. 재시작. 이미 등록한 cron은 등록 때 시간대를 유지 |
| `promptLanguage` | 아니요 | 시스템 프롬프트 안전 바닥글 언어. 아래 [`promptLanguage`](#promptlanguage) |
| `agent` | 아니요 | 대화 자식 에이전트 `"omp"`(기본)·`"agy"`. 그 밖의 값(제거된 `"claude"`·`"gjc"` 포함)은 `config_invalid field=agent`([agy 에이전트](usage.md#agy-에이전트)). 재시작 |
| `agyExecutable` | 아니요 | `agent: "agy"`일 때 Antigravity CLI 절대경로(비우면 자식 PATH의 `agy`, 상대경로는 `config_invalid field=agyExecutable`). 재시작 |
| `agyAccounts` | 아니요 | `{"dir": "~/.agy-accounts", "appDataPrefix"?, "statePath"?, "autoResumeMidTurn"?, "fallbackModel"?}`. `agent`가 `"agy"`가 아니면 `config_invalid field=agent`. 아래 [`agyAccounts`](#agyaccounts) |
| `model`, `thinking` | 아니요 | 봇 세션의 모델·thinking 수준. 비우면 omp 기본값(`agent: "agy"`면 `agy/<agy models의 id>`). `model`은 `provider/id` 또는 맨 id이고 omp가 목록에 없는 값이면 `jb doctor`의 `omp model` 줄이 실패합니다. `thinking`은 omp면 `off`·`minimal`·`low`·`medium`·`high`·`xhigh`·`max`·`auto`(그 밖의 값은 `unknown_thinking_level` 경고), `agent: "agy"`면 `low`·`medium`·`high`·`xhigh`만(그 밖은 `config_invalid field=thinking`). 재시작 |
| `sessionRetentionDays` | 아니요 | `jb gc`가 이전 대화 세션·오래 쉰 채널 스레드 세션을 지우는 기준 일수(정수 1~100000, 기본 30, CLI 전용이라 다음 `gc`부터 적용). pending·dispatched 메시지가 있는 대화방과 세션 폴더 자리가 심링크인 대화방은 건드리지 않고, 세션 폴더가 없으면 원장 행 갱신 시각으로 판단합니다. 원장은 90일 지난 끝난 수신 기록(`inbound=`)과 대화방 원장 행이 이미 지워진 것(기간 무관, `inbound_orphans=`, 대기 중 승인 카드 스레드는 남김)을 지웁니다. `--dry-run`은 개수만 셉니다 |
| `idleTimeoutMinutes` | 아니요 | 이 분 동안 안 쓴 omp 프로세스가 내림 후보(0 이상 정수, 기본 30, `0`이면 끔, 모니터도 안 내림, 재시작). 세션은 유지되고 다음 메시지에 다시 띄웁니다. 대화 자식은 `idleKeepResident` 조건에 따라, 레인은 바로, 모니터 자식은 일 끝나고 2분(이 값이 더 짧으면 이 값) 뒤 내립니다 |
| `approvalTimeoutMinutes` | 아니요 | 승인 카드의 오너 답 대기(분, 1~10080, 기본 30). 넘으면 거부 처리하고 카드에 마감 시각을 적습니다. 재시작 |
| `idleKeepResident` | 아니요 | 기본 `true`. 아래 [`idleKeepResident`](#idlekeepresident) |
| `coldResumeRotateTokens` | 아니요 | 식은 캐시 대화가 이 토큰 수 이상이면 새 epoch로 회전(0 이상 정수, 기본 150000). `0`은 식은 캐시 회전만 끄고 세션 파일 32MB 회전은 그대로. 채팅 대화·omp 전용, reload([식은 캐시 회전](monitors.md#프롬프트-캐시-감시와-task-파일-겹침-알림)) |
| `hostSessionCeiling` | 아니요 | 같은 호스트의 omp 세션 수 상한(0 이상 정수, 기본 8). `idleKeepResident`의 호스트 압박 판정과 새 작업 레인·`[TASK]` 시작 용량 게이트가 씁니다. 재시작 |
| `peerHopLimit` | 아니요 | 스레드마다 피어 입력 상한: `windowMinutes` 안에 `turns`개를 넘는 피어 글은 버립니다. 기본 `{"turns": 3, "windowMinutes": 30}`. 키를 두면 `turns`·`windowMinutes` 둘 다 1 이상 정수여야 합니다(`config_invalid field=peerHopLimit.<키>`). reload |
| `peerSilenceAlert` | 아니요 | `{"minutes": 10}`(0~1440, 0이면 끔). Discord 스레드에서 `channels.discord.peerBots`를 멘션한 봇 글이 나간 뒤 `minutes` 안에 그 피어가 글을 안 쓰면 오너를 멘션해 한 번 알립니다 |
| `herdr` | 아니요 | herdr를 켭니다. `{}`는 PATH의 `herdr`, `{"bin": "/절대경로/herdr"}`는 그 파일(`bin`이 절대경로가 아니면 `config_invalid field=herdr.bin`). 없으면 꺼짐([herdr(선택)](delegation.md#herdr선택)). 재시작 |
| `dispatchPool` | 아니요 | `herdr` 없이 쓰는 자동 호스트 선택기 정책. 기본 `{"defaultAuto": false, "probeTimeoutMs": 3000, "probeTtlMs": 20000, "healthTtlMs": 600000, "localPenalty": 20, "simpleOffload": false, "qaOffload": false, "qaFallbackLocal": false}`. 아래 [`dispatchPool`](#dispatchpool) |
| `dispatchHosts` | 아니요 | 원격 위임 대상(`ssh-omp` 호스트만이면 `herdr` 없이 가능, 그 밖엔 herdr 필요). 아래 [`dispatchHosts`](#dispatchhosts) |
| `recordsRepo` | 아니요 | `[TASK]` 4문서(`docs/tasks/<ID>/`)·계획 문서(`doc/plans/*.md`)·PR 반영 누출 검사 denylist(`release/denylist.txt`)를 코드 저장소 밖 기록 저장소에 커밋하게 하는 절대경로(셸 특수문자·`..` 불가). 원격 호스트는 `dispatchHosts.<h>.recordsDir`. reload |
| `workerOmpArgs` | 아니요 | 로컬 `[TASK]` 워커 omp에 덧붙일 인자. `["--prewalk"]`이면 기본 모델로 계획하고 첫 edit/write부터 smol 모델로 넘어갑니다. `jabbu_dispatch` taskSpec 신규 시작·재개 때 죽은 에이전트 재기동에 붙고, `omp -p` 단순 위임·원격 호스트(`dispatchHosts.<h>.ompArgs`)·대화 세션에는 안 붙습니다. 문자열 배열이 아니거나 빈 원소가 있으면 `config_invalid field=workerOmpArgs`. `herdr` 없이 넣어도 `config_invalid field=herdr`. reload |
| `idStart` | 아니요 | 정수 1~9000, 기본 1. 그날 `[TASK]`·레인 번호를 이 값부터 매기고(`T-<날짜>-101`, `L-<날짜>-101`) 그날 최대 번호가 더 크면 최대+1. 같은 저장소를 쓰는 봇끼리 값을 달리하면 안 겹칩니다. reload |
| `workerAgy` | 아니요 | `{"model": "<agy 모델 id>"}`. `taskSpec.worker: "agy"`인 로컬 L0·L1 `[TASK]`를 Antigravity CLI로 띄움(동시 1개, 품질 미검증). `herdr` 없이 넣으면 `config_invalid field=herdr`. 아래 [`workerAgy`](#workeragy) |
| `herdrBoard` | 아니요 | herdr 필요(없이 넣으면 `config_invalid field=herdr`). herdr-web-ui 작업 보드 `{"url": "https://herdr.example.com/task/", "api": "http://127.0.0.1:7317"}`(`url` 필수, `api` 기본값 이 값, 둘 다 http(s) 주소가 아니면 `config_invalid field=herdrBoard.<키>`, reload). 위임 접수 카드·결정 요청·Outcome 알림에 `진행 보기`/`작업 보드` 링크가 붙습니다. 카드 키는 `api`의 `/api/machines`로 정하고(로컬은 pane id, `dispatchHosts`는 같은 이름 머신의 `<machine id>:<pane id>`) 못 찾으면 보드 첫 화면 |
| `taskAutoLand` | 아니요 | `herdr` 없이 가능. 조건을 채운 개인 저장소 `[TASK]`는 Outcome 도달 때, 작업 레인은 닫힐 때 봇이 머지합니다. `{"repos": ["/절대경로/저장소", …], "maxRisk": "L2"}`(`repos`는 1개 이상 절대경로이고 기동 때 커밋이 하나 이상 있는 git 저장소여야 하며 reload는 이 검사를 안 함, `maxRisk`는 `L0`~`L4`, 기본 `L2`). reload. 선택 `review`는 머지 전 [독립 리뷰](delegation.md#레인-자동-머지-전-독립-리뷰-review), `qa`는 그 뒤 실행 QA([`[TASK]` 자동 머지](delegation.md#task-자동-머지)·[작업 레인](delegation.md#작업-레인)) |
| `lanes` | 아니요 | 작업 레인 설정. 아래 [`lanes`](#lanes) |
| `presets` | 아니요 | 대화별 프리셋 `{"<이름>": {"label"?, "model"?, "thinking"?, "ompProfile"?, "ompConfigOverlay"?, "laneModels"?, "defaultDispatchHost"?}}`. 아래 [`presets`](#presets) |
| `restartNotice` | 아니요 | `false`면 drain 재시작 알림을 안 보냅니다(기본 `true`, [재시작과 drain](operations.md#재시작과-drain)) |
| `releaseNotice` | 아니요 | `false`면 새 버전 알림을 끄고 원격에 묻지도 않습니다(기본 `true`, [새 버전 받기와 되돌리기](operations.md#새-버전-받기와-되돌리기)) |
| `recallEnabled` | 아니요 | `false`면 새 턴 프롬프트에 지난 대화 회상을 안 붙입니다(기본 `true`, [대화](usage.md#대화)의 "지난 대화 회상") |
| `costCap` | 아니요 | 비용 상한(omp 정가 환산, 실제 청구액 아님). `{"turnUsd": 20, "dailyUsd": 300}`, 양수만, 키가 없으면 그 상한은 꺼짐. `turnUsd`에 닿으면 그 스레드에 경고 한 번(턴은 계속, 모니터 턴은 로그만), 3배를 넘으면 멈춥니다(하위 에이전트·자기 세션의 압축·확장 호출 비용 포함). `dailyUsd`는 `timezone` 기준 하루 합계(하위 에이전트 포함, 턴 도중 죽은 턴도 한 번 포함)이며 넘으면 `cost_cap` 게이트가 열려 오너에게 알립니다(아무것도 멈추지 않고 자정에 닫힘). reload |
| `turnTimeouts` | 아니요 | 첫 응답 대기 타임아웃(초). 기본 `{"firstEventSeconds": 60, "monitorFirstEventAbortSeconds": 180}`. 아래 [`turnTimeouts`](#turntimeouts) |
| `quotaGate` | 아니요 | 공급자별 쿼터 게이트 `{"holdPct": 95, "pollMinutes": 5, "providers": ["anthropic", "zai"], "mode": "hold"}`(모두 선택). 아래 [`quotaGate`](#quotagate) |
| `morningBrief` | 아니요 | `{"cron": "0 9 * * *", "since": "24h", "channel": "<Discord 채널 id>"}`(모두 선택, 블록을 두면 켜짐). `timezone`의 cron 시각마다 [아침 브리핑](monitors.md#아침-브리핑)을 모델 턴 없이 `channel`(없으면 `channels.discord.alertChannelId`, 그것도 없으면 오너 홈 대화)로 보냅니다. 끝난(done·cancelled) TASK의 남은 반영 상태는 결정 칸에 안 넣습니다. `since`는 훑을 기간(`30m`·`12h`·`2d`, 기본 `24h`). reload |
| `routines` | 아니요 | 내장 정기 루틴(관찰지 증류·자체회고·기억 교정). 기본 꺼짐, `{"ownerDistill"?: {…}, "selfRetro"?: {…}, "memoryAudit"?: {…}}`만 받습니다. 아래 [`routines`](#routines) |
| `council` | 아니요 | `!council` 설정 `{"models": ["anthropic/claude-sonnet-5", "openai/gpt-5"], "synthModel": "openai/gpt-5", "critiqueRounds": 1, "timeoutSec": 600}`. 아래 [`council`](#council) |
| `wikiNotes` | 아니요 | 위키 세션 노트 `{"client": "<위키 클라이언트 루트>", "agentDir": "<omp agent dir>", "repos": ["/절대경로/저장소", …]}`. 아래 [`wikiNotes`](#wikinotes) |
| `hostTools` | 아니요 | `{"extraForbiddenPaths": ["~/my-private", "/srv/keys"], "extraDenyCommands": ["git push*"]}`: `extraForbiddenPaths`는 `discord_send_file`이 기본 금지 목록에 더해 올리지 않을 경로(`~/…` 또는 절대경로 문자열 배열), `extraDenyCommands`는 승인 카드보다 앞서 거부할 명령 glob 배열(원소 256자 이하, 제어문자·짝 없는 `[…]` 불가). 잘못되면 `config_invalid field=hostTools.<키>.<n>`. reload([보안 메모](operations.md#보안-메모)) |
| `dashboard` | 아니요 | `{"port": 7331, "bind": "127.0.0.1", "herdrWebUrl": "https://herdr.example.com/"}`. 블록을 두면 `port`(1~65535 정수)가 필수입니다. 현황판 프로세스가 시작할 때만 읽습니다. 아래 [`dashboard`](#dashboard) |
| `maxBundleBytes` | 아니요 | `jb backup` 번들 소스 합계 상한(기본 512MB). `sessions/`·`config.json`·`workspace/`·`scripts/`의 바이트 합이지 tar.gz 크기가 아닙니다. 아래 [`maxBundleBytes`](#maxbundlebytes) |
| `offsite` | 아니요 | 오프사이트 백업 대상 `{ "ssh": "별칭 또는 user@host", "remoteDir": "/절대경로 또는 ~/경로", "keep": 14 }`. 아래 [`offsite`](#offsite) |
| `apply` | 아니요 | `{"codeRollback": "detach"}`: `jb apply`가 기동에 실패하고 config 롤백으로도 못 살렸을 때 코드를 `head.last-good`으로 되돌리는 방식(`detach` 기본·`push`·`off`, 동작은 [재시작과 drain](operations.md#재시작과-drain) 7단계). **오너 저장소(봇이 머지하는 원격)는 `push`를 권합니다.** 다른 값·모르는 하위 키는 `config_invalid field=apply.…`. CLI 전용(`apply`가 실행할 때마다 읽음) |

모르는 최상위 키, 제어문자가 든 `dispatchHosts` 이름, 슬래시만 남는 `offsite.remoteDir`(예 `//`)는 거부하지 않고 기동 때 `config_warning field=<키 이름> reason=unknown_key|unsafe_name|unusable`만 남깁니다(값은 기록 안 함). 같은 경고가 `jb doctor`에는 `warn config: <키> (<사유>)`, `jb reload`에는 `config_warnings:` 줄로 나옵니다.

- 없어진 옛 키(webhook 리스너·watcher·턴 스냅샷·커밋 이메일·오너 웹 대화)가 남아도 `unknown_key`·`config_key_ignored` 경고만 남기고 뜹니다. `lanes.completionNudges`(없어진 자동 재촉)와 `taskAutoLand`의 없어진 커밋 이메일 키도 같습니다(`config_warning` `reason=config_key_ignored`). omp 쪽 `thinking`이 모르는 값이면 `reason=unknown_thinking_level` 경고입니다.
- `offsite.remoteDir`의 연속 슬래시는 하나로 접고 파일 앞 UTF-8 BOM은 무시합니다.
- 읽을 수 없으면(디렉터리·권한) `config_unreadable: <경로> (<errno>)`, 파일이 없을 때만 `config_missing`. JSON 문법 오류와 같은 키 중복은 `config_invalid_json`, 홈이 없거나 0700이 아니면 `home_missing`·`home_permissions`입니다.

#### `promptLanguage`

`"both"`(기본)는 문장마다 한국어 뒤에 영어를 붙이고, `"ko"`는 한국어만(바닥글이 35% 이상 짧아져 캐시 읽기 비용이 줄어듦), `"en"`은 영어만 보냅니다. 그 밖의 값은 `config_invalid field=promptLanguage`. 페르소나·soul·owner 파일과 온보딩 줄은 무관합니다. 재시작해야 하고, 이미 고정된 대화의 바닥글(`pinned-owner-docs.txt`)은 캐시가 식거나 `!new`로 새 epoch를 열 때 바뀝니다.

#### `agyAccounts`

`agent: "agy"`일 때 `dir/order`와 `<이름>.token`으로 계정을 `--app-data-dir` 격리 전환합니다.

- `statePath`: `~/` 또는 절대 파일 경로(기본 `<homeDir>/agy-quota-state.json`). 차단 상태 JSON을 외부 스크립트와 공유할 수 있습니다.
- `autoResumeMidTurn`: 불리언(기본 `false`). 켜면 도구 실행 뒤 429 한도 시, 읽기·로컬 편집·비파괴 셸 명령만 쓴 턴에 한해 다음 계정으로 1회 자동 이어합니다. reload.
- `fallbackModel`: omp 모델 id `provider/id`. 모든 계정이 막혀 턴을 시작할 수 없으면 그 턴을 같은 대화의 omp 세션(그 모델, 호스트 도구 없이)으로 돌리고 답 끝에 `-# agy 계정이 모두 한도라 <모델>으로 답함`을 붙입니다. 계정이 하나라도 풀리면 다음 턴(새 대화 드라이버)부터 agy로 돌아갑니다.

#### `idleKeepResident`

유휴 뒤 첫 메시지의 콜드 스타트(약 5초)를 줄이려는 설정입니다. 쉰 대화 자식은 아래 중 하나일 때만 내립니다.

- ① 컨텍스트 사용률 50% 이상(알 수 없으면 해당 없음).
- ② 띄운 뒤 `ompExecutable`이 가리키는 파일이 바뀜(새 omp 반영).
- ③ 호스트 압박: omp 세션 수 ≥ `hostSessionCeiling`이면 오래 쉰 자식부터 상한 미만이 될 때까지, 호스트·cgroup 메모리 여유 10% 미만이면 sweep마다 1개.

`agent: "agy"` 봇은 기본 `false`입니다(agy 자식은 omp 세션이 아니라 세션 상한이 쉬는 자식 수를 묶지 못하고 내려도 세션 수가 안 줄기 때문). agy 봇이 `true`면 호스트 압박은 메모리만 봅니다. 로그 `idle_stop`의 `reason`은 `context`·`omp_changed`·`host_pressure`·`legacy`, 남겨 둔 구간은 `idle_kept`로 한 번만 찍습니다. `false`면 쉬는 시간이 지나면 무조건 내립니다(`reason=legacy`). 레인·TASK 시작이 세션 상한·메모리로 거부되면 sweep을 바로 한 번 돌립니다. 재시작.

#### `dispatchPool`

- `simpleOffload`·`qaOffload`는 `true`일 때만 켜지며, 미설정이면 단순 위임과 레인 QA는 로컬입니다.
- `defaultAuto`가 `true`이면 `host`를 생략한 신규 `[TASK]`를 `dispatchHosts.*.pool.enabled` 원격 노드와 로컬 여유 자원을 비교해 자동 배치합니다.
- `"local"`·`"auto"`는 예약 키워드라 `dispatchHosts` 이름(`localLabel`도)으로 못 씁니다.
- `localLabel`: 현황판 실시간 레일에서 로컬 노드 이름(문자열, 예 `"oci"`, 기본 `"local"`, 제어 문자 거부).
- `probeTimeoutMs`(500~30000, 기본 3000)·`probeTtlMs`(0~300000, 기본 20000): 원격 여유 자원 조회의 제한 시간과 결과 재사용 시간. `localPenalty`(-200~500, 기본 20): 로컬 노드 점수에서 빼는 값. 범위 밖은 `config_invalid field=dispatchPool.<키>`.
- `healthTtlMs`(60000~86400000, 기본 600000): 원격 호스트 경량 점검(omp·systemd-run·작업 디렉터리·프로필) 결과 재사용 시간. 실패한 호스트는 60초간 다시 묻지 않습니다.
- reload.

#### `dispatchHosts`

예: `{"wsl": {"ssh": "wsl", "workDir": "/home/<user>/work", "herdrBin": "/home/<user>/.local/bin/herdr"}}`. `runtime`은 `"herdr"`(기본)·`"ssh-omp"`, 호스트마다 `ompBin`·`memoryHigh`·`memoryMax`·`pool`·`repos`도 받습니다.

- `ssh`: 공백·제어문자 없고 `-`로 시작하지 않아야 합니다(`config_invalid field=dispatchHosts.<이름>.ssh`).
- `herdrBin`: 비대화형 ssh의 PATH에 herdr가 없을 때 쓸 절대경로.
- `memoryHigh`·`memoryMax`: `ssh-omp` 워커 단위의 systemd-run `MemoryHigh=`·`MemoryMax=`(`<양의 정수>K|M|G`, 예 `"4G"`, 틀리면 `config_invalid`). `pool.memoryHigh`·`pool.memoryMax`보다 우선합니다.
- `ompArgs`: 문자열 배열(예 `["--prewalk"]`), 그 호스트 herdr 워커 omp에 덧붙습니다(`herdr agent start … -- <인자>`). 그 호스트의 omp 설정으로 해석되므로(`--prewalk`면 그 호스트 smol 모델) smol을 먼저 맞춥니다. `workerOmpArgs`는 물려받지 않습니다.
- `ompProfile`(`^[a-z0-9][a-z0-9._-]{0,63}$`): 그 호스트 원격 omp 워커(`ssh-omp`·simple·QA 위임)의 프로필. 없으면 봇의 `ompProfile`, 그것도 없으면 원격 계정 기본 에이전트 디렉터리. 호스트에 프로필이 없으면 시작을 거부합니다(`omp sync` 필요).

`pool` 모양 `{"enabled": true, "weight": 10, "maxWorkers": 3, "minFreeMemGiB": 4, "minFreeDiskGiB": 10}`:

- `enabled`(필수)가 `true`인 호스트만 자동 선택 후보.
- `weight`(정수 -100~100, 기본 0)는 점수(`여유 메모리 GiB×10 − 실행 중 워커×25 − (15분 부하/CPU 수)×15 + weight`)에 더합니다.
- 실행 중 워커 ≥ `maxWorkers`(1~32, 기본 3)이거나 원격 여유 메모리·디스크가 `minFreeMemGiB`(1~256, 기본 4)·`minFreeDiskGiB`(1~1024, 기본 10)보다 적으면 제외. 범위 밖은 `config_invalid field=dispatchHosts.<호스트>.pool.<키>`.

`branchRules`(배열)는 그 호스트 저장소 `[TASK]`의 브랜치 이름 규칙입니다. 예: `{"repoPrefix": "/home/<user>/repo/", "exclude": ["/home/<user>/repo/personal"], "pattern": "^(feature/\\d{6}|hotfix/\\d{8})-[^\\s/]+$", "example": "feature/YYYYMM-기능명"}`

- `repoPrefix`: 호스트 절대경로 접두(경로 경계에서 맞아 `/a/repo`는 `/a/repo-x`에 안 맞고, 여럿이 맞으면 가장 긴 접두). `exclude`(선택): 규칙에서 뺄 저장소 절대경로.
- 규칙이 맞는 저장소의 신규 `taskSpec`은 `branch`가 `pattern`에 맞아야 하고, 없거나 어긋나면 승인 카드 전에 `example`과 함께 거부합니다. 규칙 없는 저장소는 `branch` 생략 시 `task/<TASKID>`.
- `base`(선택, 예 `"origin/master"`): 그 저장소 `[TASK]` 워크트리가 갈라질 기준 ref 기본값(`taskSpec.base`가 우선, 둘 다 없으면 메인 checkout의 `HEAD`).
- 빈 문자열·셸 메타문자·`..`·`@{`·`-` 시작 같은 안전하지 않은 값은 설정 로드 오류, 알 수 없는 키·상대경로·컴파일 안 되는 `pattern`은 `config_invalid field=dispatchHosts.<이름>.branchRules[n]…`.

#### `workerAgy`

- 설정에 `herdr`가 있어야 합니다(없으면 `config_invalid field=herdr`). 데몬에 헤드리스 포트가 있으면 herdr 패널을 거치지 않고 agy print 모드(`-p` stream-json), 없을 때만 herdr `--kind agy`로 돕니다(herdr로 시작한 TASK는 재개해도 herdr). 조건 밖이거나 둘 다 없으면 omp 등급 워커로 뜨고 답에 이유 한 줄을 붙입니다.
- `model`: 영숫자로 시작하는 한 단어(`-` 시작 불가). 세션 한정 `--settings`로 그 워크트리(와 기록 디렉터리)만 신뢰합니다.
- `git push`·`git reset --hard`·`git clean`·`systemctl`·`jabbu`·`bun src/main.ts`·`rm -rf /` 명령과 secrets 디렉터리 `read_file`은 거부합니다(agy 1.5.17 print 모드에서 실측, `agy acp`는 이 거부를 적용하지 않아 쓰지 않음).
- 새 대화는 첫 프롬프트 앞에 워커용 안전 안내를 붙입니다. 헤드리스 agy는 턴을 입력으로 못 끊어 중단은 자식 종료이고, 다음 지시는 `--conversation`으로 같은 대화를 잇습니다(못 찾으면 새 대화로 안내를 다시 붙임).
- 로그: `~/.gemini/antigravity-cli/log/cli-task-<에이전트>-*.log`. 진행 조회는 마지막 답(`agy-last-answer.txt`)을 읽습니다.
- 한도에 걸리면 그 TASK를 blocked로 두고 `agy 한도` 카드를 한 번 올린 뒤 독촉을 멈춥니다(재개하면 풀림). 판정: herdr는 화면의 `RESOURCE_EXHAUSTED`·`quota`·`rate limit`, 헤드리스는 턴 오류 `agy rate limited (429)`.
- reload.

#### `lanes`

- `models`(`{"high"?, "middle"?, "low"?}`): 워커·레인 모델을 등급별로(생략한 등급은 봇 기본). 값 `provider/model`, 끝에 `:<thinking>`(예 `anthropic/claude-sonnet-5-5:medium`)으로 thinking 수준을 나눕니다.
- `land`(`{"<저장소 절대경로>": {...}}`): 저장소별 반영 방식. `mode`는 `"ff"`(기본, 로컬 fast-forward)·`"pr"`(PR을 열고 CI 초록 뒤 머지), `remote`는 push할 원격(기본 `origin`), `requiredChecks`는 초록이어야 하는 체크 이름 배열(생략하면 push한 커밋의 `ci.yml` job), `ciGraceMs`(기본 300000)는 체크가 하나도 안 보일 때 기다리는 시간, `ciTimeoutMs`(기본 3600000)는 CI 대기 상한, `autoMerge`(`mode: "pr"`에서만, 생략=자동 머지, `false`=PR만 열고 머지는 오너가 확인 후). `ciGraceMs`·`ciTimeoutMs`는 양의 정수이고 `ciGraceMs`가 `ciTimeoutMs`보다 크면 `config_invalid`. 키는 저장소 절대경로로, 기동 때 커밋이 있는 git 저장소여야 합니다(reload는 검사 안 함).
- `remotes`(`{"<dispatchHosts 호스트>": "<그 호스트의 저장소 절대경로>"}`): 원격 호스트 `[TASK]`가 이 항목의 방식으로 반영합니다.
- `maxConcurrent`(정수 1~64, 기본 4): 동시에 열어 둘 수 있는 레인 수(`closed`가 아닌 레인을 셉니다). 레인 세션은 모두 봇 호스트에서 돌고 `hostSessionCeiling` 시작 게이트는 그대로 적용됩니다. 다음 레인 시작부터 적용.
- reload([작업 레인](delegation.md#작업-레인)).

#### `presets`

- 이름 `^[a-z0-9][a-z0-9._-]{0,31}$`(대소문자 무시), `default`·`reset`·`off`·`none`은 불가.
- `model`: `provider/model` 또는 맨 모델 id. `thinking`: omp thinking 수준(`off`…`max`·`auto`). `ompConfigOverlay`: 홈 기준 상대·절대경로, 기동 때 파일이 없으면 `config_invalid field=presets.<이름>.ompConfigOverlay`(`reload`는 검사 안 함).
- `laneModels`는 `lanes.models`와 같은 모양. `defaultDispatchHost`는 `dispatchHosts`의 이름이어야 하며(그 키가 없으면 아무 이름이나 보관) 검증과 `!preset` 목록 표시에만 쓰이고 위임 호스트 선택은 안 바꿉니다.
- 대화방의 선택은 장부 커서 `origin_preset:<대화방>`에 남습니다. reload.

#### `turnTimeouts`

- `firstEventSeconds`(10~600): 턴 시작 뒤 첫 모델·도구 출력(`message_update`, 도구 실행 이벤트, 어시스턴트 `message_end`) 전 침묵 한도. 이 안에 `stall_alert`이 처음 울립니다(`agent_start`·`turn_start`·`message_start`는 침묵 시계를 되감지 않음).
- `monitorFirstEventAbortSeconds`(30~1200): 모니터 턴이 무출력으로 이 시간을 넘기면 거는 조기 중단 한도(20분 누적 침묵 중단보다 먼저, 세션 검증(probe) 뒤 중단).
- `!status`의 stall 표시와 `stall_alert`·`stall_escalated` 로그에 국면(`first_event`/`stream`)이 나옵니다. reload.

#### `quotaGate`

- `holdPct` 1~100(기본 95), `pollMinutes` 1~60(기본 5), `providers` 공급자 이름 배열(비면 안 됨, 생략하면 모든 공급자), `mode` `"hold"`(기본)·`"warn"`(경보·스냅샷 기록 전용, 차단 안 함). 범위 밖은 `config_invalid field=quotaGate.<키>`.
- `omp usage --json`을 주기 조회해 기준치 이상인 공급자의 **새 작업 레인·`[TASK]` 시작만** 보류합니다. 다른 공급자·기존 세션 재개·`force: true`는 통과.
- 사용량이 내려가거나 초기화 시각이 지나면 자동 해제(실패 시 fail-open, `resetsAt` 없으면 최대 5시간). 수동 해제 `jabbu-pocket quota lift [provider] [--minutes N]`(=`jb quota lift`, 기본 60분 동안 임시 해제, `quota clear [provider]`로 해제 취소).
- 대화 턴이 공급자 한도 오류(`429` 등)로 실패해도 그 공급자 대기열을 보류하고 `omp usage --json`으로 여유 회복이 확인되면 자동 재개합니다. `!model`로 다른 공급자 모델로 바꾸거나 `quota lift`를 써도 즉시 풀립니다.
- `holdPct` 아래여도 창 평균 속도로 초기화 전에 바닥날 한도는 창마다 한 번 알립니다(`mode: "warn"`이면 막지 않고 알림만). 같은 조회의 `disabledCredentials`(OAuth 자격증명 비활성)도 공급자당 한 번 알립니다. reload.

#### `routines`

블록을 두면 켜집니다. 기본 cron(`timezone`): `ownerDistill` `15 23 * * *`, `selfRetro` `30 23 * * *`, `memoryAudit` `0 5 * * 0`. 공통 키 `enabled`·`cron`·`channel`·`copyChannel`·`model`·`thinking`, 루틴별 `ownerDistill`의 `hours`·`maxBytes`·`maxDecisions`, `selfRetro`의 `hours`·`repos`, `memoryAudit`의 `limit`·`keepSnapshots`. 블록 안 `enabled`의 기본은 `true`이고, 범위는 `hours` 1~168, `maxBytes` 1024~131072, `maxDecisions` 1~100, `limit` 1~500, `keepSnapshots` 1~52, `channel`·`copyChannel`은 숫자 채널 id, `thinking`은 `off`…`max`·`auto`. 범위 밖은 `config_invalid field=routines.<이름>.<키>`. reload([내장 정기 루틴](monitors.md#내장-정기-루틴)).

#### `council`

- `models`(필수): omp 모델 id 2~4개(중복 불가). `fallbacks`: `{"참여 모델": "대체 모델"}`로, 독립 답변이 실패(한도 소진·시간 초과 등)하면 대체 모델로 한 번 다시 묻습니다(키는 `models` 안, 값은 `models` 밖). `noToolModels`: 도구 호출을 못 하는 텍스트 전용 모델 id 배열(`--tools` 대신 `--no-tools`).
- `synthModel`: 종합 모델(기본 `models[0]`, 실패해 대체됐으면 대체 모델). `critiqueRounds`: `0`(비판 생략)·`1`(기본). `timeoutSec`: 모델 호출 하나당 10~3600초(기본 600). reload.

#### `wikiNotes`

`client`(필수): `integrations/omp/omp-wiki-session-note.py`가 있는 위키 클라이언트 루트(`client`·`agentDir`·`repos`는 절대경로 또는 `~/…`, 상대경로는 `config_invalid field=wikiNotes.<키>`이고 `repos`는 기동 때 git 저장소여야 함). `agentDir`(생략 시 `~/.omp/agent`): `wiki-outbox/` 위치. `repos`가 있으면 그 저장소(같은 git 공통 디렉터리라 워크트리 포함) 작업의 노트만, 없거나 비면 전부 씁니다. 노트는 `<agentDir>/wiki-outbox/<sourceId>.json`에 쓰고 `client`의 `integrations/omp/omp-wiki-session-note.py --sweep`을 분리 실행해 가져가게 합니다.

- **[TASK]**: `done`이 되는 모든 경로(코어 반영, `tasks close --as done` 뒤 `tasks_sync`, 데몬이 꺼진 사이 닫힌 최근 3일치는 다음 기동 때)에서 씁니다. worktree·브랜치가 반영으로 지워지므로 내용(목표·수락기준별 결과·커밋·반영 결과)은 반영 시작 때 DB(`wiki_notes`)에 초안으로 모읍니다. 작업 레인은 반영할 때 씁니다.
- **대화 턴**(레인·[TASK] 스레드 제외): 커밋한 턴과, 커밋 없이 정상 완료돼 답 본문(` ```card ` 펜스 제외)이 300자 이상인 턴(실패·중단 턴은 커밋이 있을 때만)을 채널 스레드·스레드 없는 채널·DM마다 하루치씩 `wiki_turn_notes` 장부에 모아 그날이 지난 뒤 첫 정리(약 1분 간격) 때 한 장으로 씁니다.
  - 턴마다 요청(최대 1,000자)·답 본문(최대 6,000자, 넘으면 `…(잘림)`)을 비밀값을 가린 뒤 넣고 `#`·`##` 헤딩은 `###`로 낮춥니다(출처는 `### 출처`). 노트 하나에 턴 20개까지 넣고, 넘으면 `-2`, `-3` 후속 노트로 나눕니다.
  - 태그 `jabbu`·`session-log`·`turns`, project는 그날 첫 커밋 저장소(없으면 기본값). 커밋은 턴 앞뒤 `repos`(비면 `taskAutoLand.repos`) 저장소의 HEAD만 읽으므로 그 밖 저장소의 커밋은 안 들어갑니다.
  - `"turns": false`는 대화 턴 노트만 끕니다([TASK]·레인 노트는 씀).
- `cancelled`·`merged-not-pushed`·`discarded`와 모니터 턴은 안 보냅니다. 쓰기·sweep 실패는 `wiki_note_failed` 경고만 남깁니다. [TASK] 워커는 `OMP_WIKI_NOTE_DISABLE=1`로 세션 노트를 끕니다(일반 `jabbu_dispatch`는 그대로). reload.

#### `dashboard`

`jb dashboard`의 포트·주소이며 `--port`·`--bind`가 우선합니다. 포트 기본값이 없어 `--port`·`dashboard.port` 둘 다 없으면 usage를 내고 종료 코드 2입니다([현황판](dashboard.md#현황판)).

- `port`: 블록을 둘 때 필수인 1~65535 정수. `bind`: `127.0.0.1`(기본)·`::1`만. 그 밖의 값이나 범위 밖·없는 포트는 `config_invalid field=dashboard.…`.
- `allowedHosts`(선택): 호스트 이름 문자열 배열(포트·스킴 없이, 예 `["jabbu.example.com"]`). `localhost`·`127.0.0.1`·`::1` 말고 `Host` 헤더로 받아 줄 이름으로, 터널이 공개 이름을 그대로 넘기면 넣습니다. 목록 밖 `Host`는 421(시작 때만 읽음).
- `usageLimits`(선택): `{omp?: [[argv…]…], agy?: [argv…], agyAccount?: [argv…], agyAccountsDir?: "/절대경로"}`, 모델 한도 칩의 명령(없으면 칩도 명령 실행도 없음, [현황판](dashboard.md#현황판)).
- `peerHomes`(선택): `[{"name": "<한 단어, ':'·공백·20자 초과·중복 불가>", "home": "/절대경로", "ssh": "<alias|user@host>"}]`, 같은 호스트의 다른 설치본의 모니터·피어 상태를 읽기 전용으로 보입니다.
  - `ssh`를 넣으면 다른 호스트의 설치본으로, 봇 생존·디스코드 상태·24시간 턴 수·열린 알림·omp RPC 세션을 ssh 단발 프로브(20초 캐시)로 읽고 이 호스트 파일시스템은 안 읽습니다.
  - `home`은 그 호스트의 절대경로(또는 `~/…`), `ssh`는 `-`로 시작하지 않는 alias·`user@host`(`config_invalid field=dashboard.peerHomes.<i>.ssh`).
- `channelNames`(선택): `{"<채널 ID>": "<표시 이름>"}`(키 비지 않음, 값 공백 아닌 40자 이하). 채널 ID 대신 보일 이름(시작 때만 읽음, 어기면 `config_invalid field=dashboard.channelNames`).
- `herdrWebUrl`(선택, http(s)): 에이전트 보드 카드 "herdr에서 답하기" 링크의 herdr-web-ui 주소. 없으면 링크를 안 그립니다.
- `opsStatus`(선택): `{"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}`, 시스템 화면 "호스트 점검" 카드의 원천([현황판](dashboard.md#현황판)). `command`는 빈 문자열 없는 문자열 배열(1개 이상), `url`(선택)은 http(s). 어긋나거나 모르는 키는 `config_invalid field=dashboard.opsStatus.<키>`. 없으면 카드도 명령 실행도 없습니다.

#### `maxBundleBytes`

1 이상의 정수여야 하고, 잘못된 값은 `config_invalid field=maxBundleBytes`로 backup뿐 아니라 다음 데몬 기동·`gc`도 실패시킵니다. `--max-bundle-bytes`가 우선하며 그때 config 값은 안 읽습니다. `gc`·`backup`이 실행할 때마다 읽으므로(CLI 전용) 다음 `backup`부터 적용되고, 데몬의 첫 기동 백업(`boot_backup`)에는 재시작 뒤에야 반영됩니다.

#### `offsite`

`ssh`: ssh 별칭이나 `user@host`(공백·`-` 시작 불가). `remoteDir`: `/` 또는 `~/`로 시작하고 영숫자와 `._+=@%:/-`만 쓰는 경로(`..` 불가). `keep`: 원격에 남길 종류별 날짜 수(1 이상, 기본 14, 날짜별 보존 규칙은 [백업](operations.md#백업)). 없으면 복제와 `offsite_age` 게이트가 모두 꺼지고, 잘못된 값은 `config_invalid field=offsite.…`. 재시작(데몬은 `offsite_age` 게이트를 둘지 판단할 때만 읽고, 복제는 CLI가 실행할 때마다 다시 읽음).

### 6. 점검

```sh
jb doctor
```

`doctor`는 토큰 값을 출력하지 않고 다음을 확인합니다.

- 홈 권한 0700(홈이 없으면 `init`을 먼저 하라는 `fail home`), `config.json` 로드(`ok config` 또는 `fail config: <오류>`)와 설정 경고(`warn config`). `config.json` 문법 오류는 파서가 기대한 것과 흔한 원인(끝 쉼표·빠진 쉼표·따옴표 없는 키)을 알려 줍니다. 토큰 파일 문제는 `config` 줄이 아니라 `discord token` 줄(`mode=0644 expected=0600`, 파일이 없으면 `missing: <경로> (put the bot token there, mode 0600)`)로 따로 보고하고 나머지 점검은 이어집니다. Discord 토큰은 고정 접두사가 없어 접두사는 보지 않고, 비어 있지 않은 한 줄인지(아니면 `config_invalid`)와 아래 Discord 호출 결과로 판정합니다(401이면 새 토큰을 받아 그 파일에 넣으라고 안내).
- `workspace`: `workspaceDir`가 없거나 디렉터리가 아니면 `fail workspace: … (mkdir -p <경로> to recreate it)`.
- omp·bun 경로와 버전: omp 경로가 실행 불가면 `fail omp: … (set "ompExecutable" in <config> to the output of: command -v omp)`. `bun` 줄은 PATH의 bun 경로·버전이고 실행 중인 bun과 다르면 `(running <버전>)`, `engines.bun`보다 낮으면 `(needs bun >=<버전>)`으로 실패합니다.
- `omp runtime`: `omp --version`이 `omp/<버전>`을 내는지(데몬이 omp를 띄우기 전마다 하는 검사와 같음).
- `omp prompt file`: `omp --help`의 `--append-system-prompt` 줄이 파일 지원을 말하지 않으면 경고합니다. jabbu는 시스템 프롬프트를 파일 경로로 넘기므로, 파일을 못 읽는 옛 omp는 경로 글자를 프롬프트로 씁니다.
- `omp models`: 봇이 omp에 주는 환경으로 `omp models --json`을 돌려 `available=0`이면 실패합니다. 로그인도 API 키도 없으면 모든 턴이 `No default model selected`로 실패하고 대화창에 `[turn failed] omp_no_model …`이 갑니다. config에 `model`이 있으면 목록에 있는지도 봅니다(없으면 `omp model` 줄 실패).
- `omp judge`: omp의 `modelRoles.judge`가 정해져 있으면 `ok omp judge: <모델>`, 비어 있으면 경고, 읽지 못하면 `warn omp judge: 확인 불가 (<사유>)`입니다.
- 토큰 파일 0600과 `discord users/@me`·`discord gateway/bot` 호출을 확인해 `ok discord …`로 보입니다(데몬이 떠 있으면 하트비트의 `discord gateway` 줄도 함께, 데몬 `daemon_ready` 로그에도 discord 상태).
- 백업 번들 존재·나이(36시간). `jabbu.db`가 아직 없는 첫 설치는 `warn backup bundle: stamp=missing …`이며 종료 코드에 안 들어가고, 서비스를 띄우면 데몬이 첫 백업을 만들어 `ok`가 됩니다. `jabbu.db`는 데몬이 처음 뜰 때 만들어지므로 그 전의 `jb backup`은 `db_missing`으로 실패합니다.
- config에 `herdr`가 있으면 `<herdr.bin 또는 herdr> --version` → `ok herdr: <경로> <버전>` 또는 `fail herdr: <경로> <사유>`(실패면 종료 코드 1). 이어 `herdr integration status`의 `omp:` 줄이 `current`가 아니면 `fail herdr omp integration … (warning only)`(종료 코드 불변).
- config에 `dispatchHosts`가 있으면 호스트마다 `ssh -o BatchMode=yes -o ConnectTimeout=5 <ssh> true` → `ok dispatch host <이름>: ssh <별칭>` 또는 `fail dispatch host <이름>: <ssh stderr 첫 줄> (warning only)`(꺼 둔 호스트일 수 있어 종료 코드는 그대로). 호스트마다 다음 줄로 `herdr omp integration on <이름>`(herdr 호스트) 또는 `ssh-omp runtime on <이름>`(`ssh-omp` 호스트) 점검도 같은 규칙으로 냅니다.

첫 설치의 `warn backup bundle`·`warn omp judge: modelRoles.judge is empty (set it in omp: /models → Roles → Judge, ...)`(judge 역할이 비어 있을 때)·`warn supervisor: no active systemd user unit runs this home's daemon …`을 뺀 나머지가 모두 `ok`면 다음 단계로 갑니다. `warn supervisor`는 7단계에서 서비스를 켜면 사라집니다.

### 7. 서비스 등록

[`packaging/`](../packaging)의 `jabbu.service`·`jabbu-backup.service`·`.timer`·`jabbu-gc.service`·`.timer`·`jabbu-dashboard.service`는 템플릿이며, `units render`가 `@BUN@`·`@REPO_DIR@`를 지금 실행한 bun(`process.execPath`)·이 체크아웃으로, `@PATH@`를 그 bun 폴더·`~/.local/bin`·`~/.bun/bin`(`HOME` 기준)과 `/usr/local/bin:/usr/bin:/bin`으로 채워 씁니다.
`jabbu-dashboard.service`(`ExecStart=… src/main.ts dashboard`, `Restart=on-failure`)는 config에 `dashboard.port`를 넣은 뒤 `systemctl --user enable --now jabbu-dashboard`로 켭니다(데몬 재시작 불필요).

- 서비스 `ExecStart`는 bun에 `--no-env-file`을 붙입니다(bun이 작업 디렉터리·`~/.env`를 읽어 자식에게 물려주면 omp 자식 환경에 그 키가 한 번 더 섞임. omp는 자기 `~/.env`를 스스로 읽음).
- `JABBU_HOME`을 지정했으면 서비스마다 `Environment=JABBU_HOME=<경로>`가 들어갑니다.

```sh
jb units render --dry-run   # 쓰지 않고 '# <파일 이름>'과 내용을 출력
jb units render             # ~/.config/systemd/user에 여섯 파일 작성(--out <디렉터리>로 바꿈)
systemctl --user daemon-reload
systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
systemctl --user status jabbu
```

`units render`는 systemctl을 실행하지 않고 명령만 출력합니다.

- 대상에 내용이 다른 유닛 파일이 있으면 아무것도 안 쓰고 그 이름을 알린 뒤 종료 코드 2(직접 고친 유닛을 덮어쓰지 않음), 내용이 같으면 두고 0.
- `JABBU_HOME`에 공백·`"`·`\`·`%` 같은 문자가 있으면 `Environment="JABBU_HOME=<경로>"`로 인용하고, `bun`·체크아웃·`HOME` 경로의 `%`는 `%%`로 씁니다. `JABBU_HOME`·`HOME`에 개행·탭 같은 제어문자가 있으면 종료 코드 2.
- 종료 코드 2: `--out ''`, 파일인 `--out`(또는 상위), 디렉터리인 유닛 경로, 끊어진 심볼릭 링크인 `--out`·유닛 경로.

`jabbu.service`는 `Restart=on-failure`(5초 뒤)이지만 Discord가 시작을 영구 거절해 종료 코드 78이면(토큰·intents 오류) 같은 거절만 되풀이하므로 다시 띄우지 않습니다(`RestartPreventExitStatus=78`).
유닛은 `KillMode=mixed`로 정지 때 데몬 본체에만 SIGTERM을 보냅니다(기본값이면 omp 자식이 cgroup SIGTERM을 먼저 받아 `omp_exit expected=false`가 찍히고 drain이 턴을 마무리할 시간이 없음). 데몬이 끝나면 남은 프로세스는 바로 SIGKILL되고, `TimeoutStopSec=90` 안에 안 끝나면 함께 SIGKILL됩니다.
이미 설치한 호스트는 `jabbu.service`를 `units render --dry-run` 출력과 맞추거나(옮겨 두고 `units render`로 다시 쓰기) `KillMode=mixed`·`TimeoutStopSec=90` 두 줄을 고치고 `systemctl --user daemon-reload` 하면 다음 재시작부터 적용됩니다.

봇에게 DM을 보내 👀와 답이 오면 설치가 끝난 것입니다(매일 백업·세션 정리 타이머도 위 명령으로 켰음, [백업](operations.md#백업)).

#### 한 호스트에 설치본 둘

같은 체크아웃으로 두 번째 봇(예: 검증자 [피어 봇](usage.md#피어-봇))을 띄울 때는 홈과 유닛 이름을 나눕니다. 홈마다 DB·소켓(`jabbu.sock`)·잠금·세션·백업이 따로이고 `~/.omp/agent`(스킬·메모리)만 공유합니다.

```sh
JABBU_HOME=~/.jabbu-<이름> jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
JABBU_HOME=~/.jabbu-<이름> jb units render --instance <이름>   # 이름: 소문자로 시작, a-z0-9-, 24자 이내
systemctl --user daemon-reload
systemctl --user enable --now jabbu-<이름> jabbu-<이름>-backup.timer jabbu-<이름>-gc.timer
```

- `--instance`는 `JABBU_HOME`이 필요합니다(없으면 종료 코드 2). 파일은 `jabbu-<이름>.service`·`jabbu-<이름>-backup.service/.timer`·`jabbu-<이름>-gc.service/.timer`이고 현황판 유닛은 안 만듭니다. `--instance` 없는 출력은 전과 같습니다.
- 이름이 `backup`·`gc`·`dashboard`이거나 `-backup`·`-gc`·`-dashboard`로 끝나면 유닛 이름이 겹쳐 종료 코드 2.
- `jb apply`는 자기 설치본을 반영한 뒤 같은 체크아웃의 다른 설치본(`jabbu-<이름>`)도 차례로 반영하므로([재시작과 drain](operations.md#재시작과-drain) 8단계) 따로 재시작할 필요가 없습니다.

#### systemd 없는 호스트

`systemctl --user status`가 `Failed to connect to bus`·`Failed to read server status`로 끝나고 `loginctl show-user "$USER"`가 `not logged in or lingering`을 내면(로그인 세션 없이 셸만 받는 컨테이너·클라우드 VM) user 유닛을 등록할 수 없습니다. 1~6단계는 그대로 하고 7단계 대신 아래로 띄웁니다. 빠지는 것:

- **자동 재기동**: `Restart=on-failure`가 없어 크래시·watchdog 종료 뒤 봇이 멈춥니다(아래 재기동 루프가 대신).
- **백업·세션 정리 타이머**: `jabbu-backup.timer`(04:30)·`jabbu-gc.timer`(04:45)가 없습니다. cron이 있으면 같은 시각에 걸고, 없으면 데몬 기동 때의 백업만 남습니다.
- **`apply`·`!restart`**: 둘 다 systemd(`systemctl --user is-active`, `systemd-run --user`)로 재시작하므로 SKIP하거나 실패하고 이유로 이 절을 가리킵니다. 새 버전은 손으로 받아 데몬을 다시 띄웁니다.

```sh
# 재기동 루프: 데몬이 끝나면 5초 뒤 다시 띄운다(jabbu.lock 잠금이 있어 데몬이 둘 뜨지 않음)
mkdir -p ~/.jabbu/logs
setsid nohup sh -c 'cd ~/opt/jabbu && while :; do bun --no-env-file src/main.ts daemon; sleep 5; done' >> ~/.jabbu/logs/daemon-loop.log 2>&1 &
# cron이 있으면 타이머 대신
( crontab -l 2>/dev/null; echo '30 4 * * * cd ~/opt/jabbu && bun --no-env-file src/main.ts backup'; echo '45 4 * * * cd ~/opt/jabbu && bun --no-env-file src/main.ts gc' ) | crontab -
# 새 버전 반영: drain 뒤 잠금 파일의 pid로 SIGTERM — 루프가 새 코드로 다시 띄운다
jb update --no-restart && jb drain --wait --timeout 60 \
  && kill -TERM "$(bun -e 'console.log(JSON.parse(await Bun.file(process.env.HOME + "/.jabbu/jabbu.lock").text()).pid)')"
```

- `drain --wait` 없이 SIGTERM만 보내면 데몬은 20초 뒤 남은 턴을 끊고 끝납니다. 루프 출력은 `daemon-loop.log`(`2>&1`)에 남습니다.
- `JABBU_HOME`을 쓰면 `~/.jabbu`를 그 경로로 바꾸고 `sh -c '…'`·crontab 줄 안에 `JABBU_HOME=<경로> bun …`으로 넣습니다(`JABBU_HOME=<경로> ( … )`는 셸 문법 오류).
- 루프를 멈출 때는 `sh -c` 루프 프로세스를 먼저 끝낸 뒤 데몬에 SIGTERM을 보냅니다. 재부팅하면 루프도 사라지므로 호스트 시작 스크립트에 루프 명령을 넣습니다.
- `doctor`는 이런 호스트에서 `warn supervisor: no systemd user session …`, user 세션은 있는데 이 홈의 데몬 유닛이 없으면 `warn supervisor: no active systemd user unit …`, 타이머가 꺼져 있으면 `warn timers: <타이머> inactive …`를 냅니다(모두 경고).

### 8. 메모리 임베딩(선택)

봇의 omp 기억(mnemopi)은 임베딩 없이도 낱말 검색으로 돕니다. 임베딩을 켜면 뜻이 비슷한 기억도 찾습니다. omp 설정은 jabbu가 직접 고치지 않고 omp 공개 명령(`omp config set`)으로 씁니다. 대상은 봇 설정(`config.json`)의 `ompProfile`이 있으면 그 프로필, 없으면 사람의 `~/.omp/agent`입니다. `install.sh`는 `init` 전에 돌아 봇 설정이 아직 없으므로 사람 쪽 `~/.omp/agent`에 쓰고, `ompProfile`을 정한 봇은 `init` 뒤에 `jb omp embedding setup`을 다시 돌려야 프로필에 들어갑니다. 프로필은 `omp sync`·`apply`가 `config.yml`을 사람 쪽으로 다시 쓰므로 [봇 전용 omp](operations.md#봇-전용-omp-프로필과-업데이트-시험)의 주의를 봅니다.

`install.sh`는 끝에서 설치할지 묻습니다(터미널이 있을 때, 기본 아니요). 터미널이 없거나 묻지 않게 하려면 `JABBU_MEMORY_EMBEDDING`으로 정합니다: `local`(아래 로컬 서버), `off`(건너뜀), `http(s)://…/v1`(이미 있는 서버, 키 파일은 `JABBU_MEMORY_EMBEDDING_KEY_FILE`). 모르는 값이면 아무것도 받기 전에 멈춥니다. 설정이 실패해도 설치는 끝난 상태로 남고 다시 돌릴 명령을 보여 줍니다. 나중에 켜려면 아래 명령을 씁니다.

```sh
jb omp embedding setup --local                                    # docker로 이 호스트에 서버(기본 포트 8318)
jb omp embedding setup --url http://127.0.0.1:8318/v1 --key-file ~/.config/embed-key   # 이미 있는 OpenAI 호환 서버
jb omp embedding status                                           # 설정·컨테이너·서버 응답·기억별 임베딩 수
jb omp embedding backfill                                         # 아직 벡터가 없는 기억을 다시 임베딩
```

- `--local`: harrier-oss-v1-0.6b(Q8_0 GGUF, 약 640MB)를 `~/.local/share/jabbu-pocket/embedding/models`(`XDG_DATA_HOME`이 있으면 그 밑)에 받고 sha256이 고정값과 같을 때만 씁니다. 이미지는 digest를 고정한 llama.cpp 서버(`ghcr.io/ggml-org/llama.cpp:server`)이고, 컨테이너 `jabbu-embed`를 `--restart unless-stopped`로 `127.0.0.1:<port>`에만 엽니다. API 키는 처음 한 번 만들어 `~/.local/share/jabbu-pocket/embedding/secrets/api-key`(`XDG_DATA_HOME`이 있으면 그 밑, 0600이 아니면 0600으로 고침)에 두고 다시 돌려도 그대로 씁니다. 같은 이름의 컨테이너가 이미 있으면 고정 이미지·`127.0.0.1:<port>` 한 곳에만 열림·모델과 키 폴더 읽기 전용 마운트·서버 플래그가 모두 같을 때만 다시 쓰고, 하나라도 다르면 바꾸지 않고 이유를 알리며 멈춥니다(`docker rm -f jabbu-embed` 뒤 다시). CPU 서버라 긴 기억 하나에 수십 초가 걸릴 수 있습니다(mnemopi가 8192자까지 자르므로 서버도 문맥 8192, 슬롯 1개로 띄웁니다).
- `--url`: 주소는 `/v1`로 끝나야 하고 사용자 정보·쿼리가 있으면 사용법 오류(2)입니다. `--model`은 비울 수 없고 기본 `harrier-oss-v1-0.6b`, 키는 `--key-file`의 내용(앞뒤 공백 제외)으로 읽습니다(인자로 받지 않음, 빈 파일이면 실패). 키가 없으면 omp의 키 설정을 지웁니다.
- `setup`은 ① 서버에 한 번 임베딩을 보내 응답을 확인하고 ② `memory.backend=mnemopi`, `mnemopi.noEmbeddings=false`, `mnemopi.embeddingModel`, `mnemopi.embeddingApiUrl`, `mnemopi.embeddingApiKey`를 쓰고 ③ omp로 다시 읽어 같은지 봅니다(덮어쓰는 overlay가 있으면 실패). 쓰기나 확인이 실패하면 쓰기 전 값(사람이든 프로필이든 그 층에 적혀 있던 값, 없던 키는 지움)으로 되돌리고 결과를 알립니다. omp에는 값을 stdin·파일로 받는 길이 없어 API 키는 그 `omp config set` 호출 한 번의 인자로 들어가므로 그 순간 같은 호스트의 다른 사용자가 `ps`로 볼 수 있습니다(공유 호스트에서는 이 서버 전용 키만 쓰세요) ④ `--no-backfill`이 아니면 backfill합니다. 출력은 `embedding_probe`·`omp_config`·`backfill …` 줄이고 키는 `key=set`으로만 보입니다. 종료 코드는 0 성공, 1 실패(`embedding_failed <이유>`), 2 사용법 오류입니다.
- `backfill`: 본 DB와 `banks/*/mnemopi.db`에서 살아 있는(대체되지 않은) 기억 중 지금 모델의 벡터가 없는 것을 몇 개씩 보내 배치마다 저장합니다. 중간에 멈춰도 다시 돌리면 이어서 합니다. 보내는 사이 바뀌거나 대체된 기억은 저장하지 않고 `skipped`로 따로 셉니다. 서버가 "너무 길다"고 거절한 글만 짧게 잘라 한 건씩 다시 보내고, 인증 오류(401·403)나 시간 초과는 재시도 없이 그 pass를 멈춥니다. 실패와 건너뜀이 모두 0건일 때만 옛 모델의 벡터를 지웁니다. 하나라도 있으면 1이고 옛 벡터는 남으니 다시 돌립니다. `status`는 기억 DB를 읽지 못하면 1입니다. 돌고 있는 봇은 멈추지 않아도 됩니다(새 기억은 omp가 저장할 때 임베딩합니다). 모델을 바꾼 뒤 omp 세션은 다음에 뜨는 자식부터 새 설정을 읽습니다.

### AI 에이전트에게 설치 맡기기

사람 몫은 Discord 봇 만들기, 토큰 붙여넣기, `omp login` 브라우저 인증뿐이고 나머지는 저장소를 읽고 셸을 실행하는 코딩 에이전트(Claude Code, Codex, omp 등)에게 맡길 수 있습니다. `init`·`doctor`·`units render`·`gates`는 종료 코드로 결과를 알립니다. 아래를 그대로 붙여넣으세요.

```text
Install this repository (jabbu-pocket) into the systemd user session on this Linux machine, following the "요구 사항" and "설치" sections of docs/install.md. Run the CLI as `bun src/main.ts <command>` (no `bun link` needed).

1. Check that `systemctl --user status` responds. If this is WSL2 and it does not, tell me how to add systemd=true under [boot] in /etc/wsl.conf, then stop.
If this is not WSL2 and it does not (a container or cloud VM without a login session), tell me so; follow the "systemd 없는 호스트" section instead of step 9 and report that auto-restart, the backup/gc timers and apply/!restart are unavailable there.
2. Check `bun --version`. If bun is missing, install it (jabbu-pocket runs on bun).
3. If omp is missing, install it with `bun install -g @oh-my-pi/pi-coding-agent` (the standalone executable works too). Confirm that `omp --version` prints `omp/<version>`.
4. `omp login` is interactive, so I will run it myself. Just tell me the command; when I say I am done, verify with `omp --version`, then run `omp models --json` and confirm its `models` array is not empty. It exits 0 even when the array is empty, so judge by the content, not the exit code; an empty list means every bot turn will fail.
5. Run `bun install --frozen-lockfile && bun test && bun run check` and confirm 0 failures.
6. I will create the Discord bot myself. Walk me through docs/discord.md step by step, including the recommended channel layout (work channel in `mentionFreeChannels`/`laneChannelId`, optional `#승인`/`#alert`/`#log`/`#리포트` mapped to `escalationChannelId`/`alertChannelId`/`logChannelId`/`morningBrief.channel`).
7. Ask me for my Discord user ID and the bot's Application ID (17-20 digits each) and run `bun src/main.ts init --platform discord --owner <user ID> --app-id <Application ID>`.
Never take tokens over chat: I will write the token myself with `umask 077; cat > ~/.jabbu/secrets/discord-bot-token`. Only check that the file is mode 0600; never read or print it.
8. Run `bun src/main.ts doctor` and confirm it exits 0.
Expected and not counted on this first run: `warn backup bundle: stamp=missing` (the daemon makes the first backup when it first starts), `warn supervisor: no active systemd user unit runs this home's daemon` (goes away after step 9), and `warn omp judge: modelRoles.judge is empty ...` when omp has no judge role yet (turns ok once the judge role is set in omp: /models → Roles → Judge).
If any other line fails, report that line and its cause, then stop.
9. Run `bun src/main.ts units render`, then `systemctl --user daemon-reload`, then `systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer`. Confirm daemon_ready appears in `journalctl --user -u jabbu -n 50`.
Check `loginctl show-user "$USER" -p Linger`; if it says `Linger=no`, tell me the bot stops when I log out and that `loginctl enable-linger "$USER"` keeps it running after logout and reboot.
10. Confirm `boot_backup_done` appears in `journalctl --user -u jabbu -n 50`, then run `bun src/main.ts doctor` again; this time every line must be ok, except `warn omp judge` while the judge role is still unset. On a host without a systemd user session, read `daemon_ready` and `boot_backup_done` from `~/.jabbu/logs/jabbu.log` instead of journalctl, and the `warn supervisor: no systemd user session` line is expected.
11. Ask me whether I want the optional memory embedding (section "8. 메모리 임베딩(선택)" of docs/install.md). If yes, run `bun src/main.ts omp embedding setup --local` (needs docker) or `bun src/main.ts omp embedding setup --url <address> --key-file <path>` (I write the key file myself; never read or print it), and confirm it exits 0.
12. Finally, ask me to send the bot any DM. At every step, report the actual output and any failure verbatim; never claim a success you did not verify.
```
