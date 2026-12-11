# jabbu-pocket 사용 설명서

[← README](../README.md)

설치부터 운영까지 jabbu-pocket의 모든 동작을 정리한 레퍼런스입니다. 예전 이름에서 옮겨 오는 방법은 [CHANGELOG](../CHANGELOG.md)에 있습니다.

- **시작하기:** [요구 사항](#요구-사항) · [코어와 설치본](#코어와-설치본) · [설치](#설치) · [설정 파일](#5-설정-파일-jabbuconfigjson) · [서비스 등록](#7-서비스-등록) · [AI 에이전트에게 설치 맡기기](#ai-에이전트에게-설치-맡기기)
- **쓰기:** [대화](#대화) · [명령](#명령) · [승인](#승인) · [질문 카드](#질문-카드) · [페르소나와 답변 형식](#페르소나와-답변-형식) · [대화 에이전트(omp·agy·gjc)](#대화-에이전트-고르기) · [Discord](#discord선택)
- **맡기기:** [작업 위임](#작업-위임) · [`[TASK]` 상태 문서](#task-상태-문서) · [`[TASK]` 자동 머지](#task-자동-머지) · [작업 레인](#작업-레인) · [모니터](#모니터)
- **운영:** [CLI](#운영) · [현황판](#현황판) · [동결(킬스위치)](#동결킬스위치) · [재시작과 drain](#재시작과-drain) · [설정 반영](#재시작-없이-설정-반영) · [놓친 메시지 백필](#놓친-메시지-백필) · [건강 게이트](#건강-게이트와-자가-보고) · [캐시 감시·파일 겹침](#프롬프트-캐시-감시와-task-파일-겹침-알림) · [백업](#백업) · [스킬 리뷰](#스킬-리뷰)
- **그 밖:** [보안 메모](#보안-메모) · [개발](#개발)

## 기능 지도

| 영역 | 기능 | 자세히 |
| --- | --- | --- |
| 대화 | DM·채널·채널 스레드마다 독립된 대화. 일하는 중 끼워 넣기(steer)·`!followup`. 끝맺은 답을 턴 중간에 전달. 첨부 받기·파일 올리기. `card` 펜스 카드(embed). 진행 상태 메시지. 같은 도구 반복 감지. 같은 대화 공간의 지난 대화 자동 회상. 전달·첨부 자료의 인젝션 경고 | [대화](#대화) |
| Discord(선택) | 오너 한 명의 Discord DM·서버 채널 대화(멘션하면 스레드). `!` 명령·진행 표시·승인·질문·TASK 카드 버튼·카드(embed)·파일·놓친 메시지 백필·`doctor` 점검. DM 모니터. 서버 채널 스레드의 작업 레인 | [Discord](#discord선택) |
| 대화 에이전트 | 기본인 omp 대신 Antigravity CLI(`"agent": "agy"`)나 Gajae Code(`"agent": "gjc"`)로 대화를 구동 | [대화 에이전트 고르기](#대화-에이전트-고르기) |
| 채팅 명령 | 모델·thinking 전환. 컨텍스트 압축. 옛 세션 이어가기. 대기열 보기·취소. 새 대화. 토큰·비용 사용량. 턴만 멈추기(`!stop`). 모델 없는 재시작(`!restart`) | [명령](#명령) |
| 비용 상한 | 턴 상한(스레드 경고, 3배에서 중단). 하루 상한(`cost_cap` 게이트 알림만 보내고 모니터는 계속 돎) | [설정](#5-설정-파일-jabbuconfigjson) `costCap` |
| 승인 | 되돌릴 수 없거나 밖으로 나가는 작업 전에 승인 버튼(구조화된 카드, 외부 공개 `🌐` 카드, 영속 장부, escalation 채널과 요청 스레드 사본, 다시 요청 버튼, 카드 스레드 답장) | [승인](#승인) |
| 질문 카드 | omp의 질문 창(select·confirm·input·editor·`ask`)을 대화 스레드의 버튼·답장 카드로 바꿔 보여 줌. 마감되면 omp와 같은 기본값 적용 | [질문 카드](#질문-카드) |
| 페르소나·답변 형식 | `workspace/`의 `soul.md`·`owner.md`·`persona.md`와 역할별 `souls/<role>.md`를 세션 시스템 프롬프트에 추가. 답변 형식 규율 | [페르소나와 답변 형식](#페르소나와-답변-형식) |
| 첫 실행 온보딩 | 새 설치의 첫 대화에서 동의 질문 하나 → 도구별 동의 → 읽기 전용으로 파악 → 오너 관찰지에 요약 초안. 거절하면 다시 묻지 않음 | [첫 실행 온보딩](#첫-실행-온보딩) |
| 완료 사본 | `✅ 완료`로 시작하는 답을 #log 채널에 사본으로 남김 | [설정](#5-설정-파일-jabbuconfigjson) `channels.discord.logChannelId` |
| 작업 위임 | `jabbu_dispatch`: 단발(`omp -p`)·장기(데몬 Mailbox 워커)·원격 호스트(`ssh-omp`·herdr). `[TASK]` 상태 문서와 1분 스윕. 머지·추천대로 버튼. 개인 저장소 자동 머지(`taskAutoLand`). 같은 저장소 TASK 파일 겹침 알림 | [작업 위임](#작업-위임) |
| 작업 레인 | `작업: <제목> @<경로>`로 레인 스레드를 엽니다. 레인마다 전용 worktree·브랜치. 커밋과 `[check: …]` 재실행으로 검증되는 완료. Outcome 카드의 `머지`·`폐기` 버튼. 코어가 하는 ff 머지·push·정리. 개인 저장소 자동 머지(`taskAutoLand`) | [작업 레인](#작업-레인) |
| 모니터 | cron·한 번·스크립트 조건 트리거. 채널 게시·사본. 모델 고정. 절차 파일. 턴 없이 그대로 전달(verbatim). 실패 재시도·인시던트. 설치본 저장소로 내보내기·적용 | [모니터](#모니터) |
| 현황판 | 루프백 전용 읽기 전용 웹 현황판. 인박스·턴 보드(대화·생성 중 글·트레이스)·TASK 흐름 고리·모니터·승인 대기·알림·시스템 | [현황판](#현황판) |
| 신뢰성 | 재시작 뒤 대화 유지·답 복구. 놓친 메시지 백필. 멈춘 대기 메시지 재시도. 건강 게이트와 자가 보고. drain 재시작과 재시작 알림. 재시작 없는 설정 반영. 프롬프트 캐시 미스·식은 캐시 알림 | [운영](#운영) |
| 아침 브리핑 | `jabbu-pocket brief`와 정기 발송(`morningBrief`)으로 밤사이 레인·TASK·카드 결과, 지금 오너가 정할 일, 열린 게이트를 모델 턴 없이 요약 | [아침 브리핑](#아침-브리핑) |
| 백업 | 매일 DB 사본 + 세션·설정 번들. 성공 도장. 보존 | [백업](#백업) |
| 학습 | `!distill`로 스킬 제안(근거·검증 짝 채택 게이트) → 승인 설치 → 개정 롤백 | [스킬 리뷰](#스킬-리뷰) |
| 보안 | 오너 게이트, 두 겹 비밀 마스킹, 자식 환경 정리, 업로드 차단 목록 | [보안 메모](#보안-메모) |

## 요구 사항

- Linux와 systemd user 세션이 필요합니다.
  - 재부팅 뒤 자동 시작을 원하면 `loginctl enable-linger $USER`를 실행합니다.
  - WSL2에서도 됩니다. `/etc/wsl.conf`의 `[boot]`에 `systemd=true`를 넣고 Windows에서 `wsl --shutdown`으로 다시 시작하세요. 그다음 `systemctl --user status`가 응답하는지 확인하세요.
  - WSL은 마지막 창을 닫으면 멈출 수 있으니 상시 운영은 Linux 서버가 낫습니다.
  - systemd user 세션을 켤 수 없는 컨테이너·클라우드 VM에서도 데몬은 돕니다. 다만 자동 재기동·백업 타이머·`apply`/`!restart`가 빠집니다([systemd 없는 호스트](#systemd-없는-호스트)).
- [Bun](https://bun.sh): 설치한 omp의 `engines.bun` 이상이어야 합니다(omp 18.16 기준 1.4.4). 낮으면 `bun upgrade`를 실행하세요.
- omp(oh-my-pi)를 **bun 패키지로** 설치하고 로그인해 둡니다. jabbu-pocket는 omp의 기존 `~/.omp/agent` 설정을 그대로 씁니다.

  ```sh
  bun install -g @oh-my-pi/pi-coding-agent
  readlink -f "$(command -v omp)"   # …/@oh-my-pi/pi-coding-agent/dist/cli.js 여야 합니다
  omp login                         # 모델 공급자 하나 이상 로그인(브라우저 OAuth 또는 API 키)
  omp --version
  ```

  `omp --version`이 `omp/<버전>`을 내는 실행 파일이면 jabbu-pocket는 RPC 자식으로 띄웁니다. 패키지 launcher(`dist/cli.js`)든 단독 실행 파일이든 상관없습니다.
- (선택) 대화 에이전트를 Antigravity CLI로 쓰려면(`"agent": "agy"`) 다음이 필요합니다.
  - `agy --version`이 응답해야 합니다.
  - `agy`를 한 번 실행해 Google 로그인을 마쳐야 합니다.
  - omp는 여전히 설치돼 있어야 합니다.
  - 자세한 차이는 [agy 에이전트](#agy-에이전트)를 참고하세요.
- (선택) 대화 에이전트를 Gajae Code로 쓰려면(`"agent": "gjc"`) 다음이 필요합니다.
  - `gjc --version`이 0.17.5 이상이어야 합니다.
  - 설정할 모델이 `gjc models`에 보여야 합니다.
  - omp는 여전히 설치돼 있어야 합니다.
  - 자세한 차이는 [gjc 에이전트](#gjc-에이전트)를 참고하세요.
- 채팅 앱 하나 이상: Discord 봇을 만들고 서버에 초대할 권한이 필요합니다.
- (선택) 원격 위임에는 대상 호스트로의 ssh(`BatchMode`)가 필요합니다.
  - `runtime: "ssh-omp"` 원격 호스트와 로컬 `[TASK]`·헤드리스 agy 워커는 herdr 없이 돕니다.
  - `runtime: "herdr"` 원격 호스트, `herdrBoard`, herdr 폴백 agy 워커에만 herdr와 config `"herdr": {}`가 필요합니다.
  - [herdr(선택)](#herdr선택)을 참고하세요.

## 코어와 설치본

이 저장소(코어)는 코드만 담습니다. 설치한 사람마다 다른 것은 모두 `JABBU_HOME`(기본 `~/.jabbu`) 아래의 설치본입니다.

- 설치본에 들어 있는 것: `config.json`, `secrets/`(봇 토큰 파일), `workspace/persona.md`, 세션, `jabbu.db`(모니터 포함), 백업, 로그.
- 설치본은 git에 넣지 않습니다.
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

운영 봇은 릴리즈 태그만 도는 이 체크아웃에서 돌립니다. 이후 새 버전은 `jb update`로 받습니다([새 버전 받기와 되돌리기](#새-버전-받기와-되돌리기)).

갓 clone한 main은 최신 태그보다 앞서 있을 수 있습니다. 그래서 첫 설치만 위 `git checkout -B main …` 한 줄이 필요합니다. 개발·PR은 이 폴더가 아닌 별도 clone에서 합니다.

### 2. Discord 봇 만들기

[Discord 봇 만들기](discord.md)를 따라 봇·토큰·초대를 준비합니다.

### 3. 홈과 설정 만들기 (`init`)

```sh
bun src/main.ts init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID> [--omp <omp 절대경로>] [--workspace <디렉터리>]   # Discord
```

- `--owner`: 명령을 받아들일 유일한 사용자입니다. Discord는 개발자 모드에서 내 프로필 → **사용자 ID 복사**(숫자 17~20자리)로 얻습니다.
- `--app-id`는 Discord Developer Portal의 Application ID입니다.
- `--owner`·`--app-id` 형식이 틀리면 아무것도 만들지 않고 종료 코드 2입니다.
- `--omp`를 비우면 PATH의 `omp`를 씁니다(못 찾으면 종료 코드 2). `--workspace`를 비우면 `<홈>/workspace`입니다.
- 다음을 만듭니다.
  - 홈(`JABBU_HOME`, 기본 `~/.jabbu`, 0700)
  - `secrets/`(0700)
  - workspace 디렉터리
  - 아래 5절의 최소 키만 든 `config.json`(0600)
- `config.json`이 이미 있으면 아무것도 바꾸지 않고 종료 코드 2로 끝납니다(덮어쓰기 옵션은 없습니다).
- 토큰은 묻지도 쓰지도 않습니다. 끝에 토큰 파일 경로(Discord는 `discord-bot-token` 하나)와 다음 단계를 출력합니다.

다른 홈을 쓰려면 모든 명령 앞에 `JABBU_HOME=<경로>`를 붙입니다. `JABBU_HOME=`(빈 값)은 설정하지 않은 것과 같아 `~/.jabbu`를 씁니다.

홈·`secrets/`·workspace 자리(또는 그 상위)에 파일이 있으면 아무것도 만들지 않고 종료 코드 2입니다.

### 4. 토큰 파일

토큰은 파일로만 둡니다. 채팅이나 셸 기록에 남기지 마세요.

```sh
umask 077
cat > ~/.jabbu/secrets/discord-bot-token # 봇 토큰 붙여넣고 Ctrl-D
chmod 600 ~/.jabbu/secrets/*
```

Discord를 쓰지 않으면 이 절을 건너뜁니다. 나중에 채널을 끊었으면 그 채널의 secrets 파일도 지우세요. 쓰지 않는 채널의 토큰 파일이 남으면 유효한 자격증명이 그대로 남습니다.
### 5. 설정 파일 `~/.jabbu/config.json`

`init`이 만든 파일은 다음과 같습니다. 선택 키는 아래 표를 보고 직접 더합니다.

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

`config.json`을 저장하면 실행 중인 데몬이 바로 다시 읽습니다(SIGHUP·`jabbu-pocket reload`와 같은 규칙: 라이브 필드는 적용하고 재시작이 필요한 필드는 알리기만 하며, 잘못된 파일은 거부하고 지금 설정을 유지합니다). `soul.md`·`persona.md`·`owner.md`·`context-map.md`는 감시하지 않고 omp 자식을 새로 띄울 때마다 다시 읽으며, 캐시가 따뜻한 대화는 일부러 옛 사본을 유지합니다.

| 키 | 필수 | 설명 |
| --- | --- | --- |
| `schemaVersion` | 예 | 항상 `1` |
| `channels.slack`·`channels.teams`, 최상위 `slack`·`mentionFreeChannels`·`peerBots`·`requireMention`·`escalationChannel`·`logChannel` | 거부됨 | Slack·Teams 채널은 제거됐습니다(Discord만). 이 키가 설정에 남아 있으면 `config_invalid`로 기동하지 않습니다. 같은 이름의 Discord 키는 `channels.discord.*`에 있습니다. 대응하는 키는 `mentionFreeChannels`·`peerBots`·`requireMention`이고, 승인·완료 사본 채널은 `escalationChannelId`·`logChannelId`입니다 |
| `channels.discord` | 아니요 | Discord를 켭니다. 값은 `{"ownerUserId", "botTokenFile", "applicationId", "guildIds"?, "mentionFreeChannels"?, "inlineReplyChannels"?, "peerBots"?, "requireMention"?, "laneChannelId"?, "laneForumId"?, "logChannelId"?, "escalationChannelId"?, "alertChannelId"?, "displayName"?, "awayAfter"?, "awayChannelIds"?}`입니다. 없으면 Discord가 꺼집니다. 키 설명은 [Discord](#discord선택), 봇 만들기는 [Discord 봇 만들기](discord.md)를 보세요 |
| `ompExecutable` | 예 | 절대경로입니다(`command -v omp`, 전역 omp). omp를 올린 뒤에는 `jabbu-pocket omp trial`로 이 경로를 시험합니다([봇 전용 omp](#봇-전용-omp-프로필과-업데이트-시험) 참고) |
| `ompProfile` | 아니요 | 봇 omp 자식에 줄 `OMP_PROFILE` 이름입니다. 대상은 대화·레인·모니터 턴, 레인 리뷰, `jabbu_dispatch` 단순 위임, `doctor`의 모델 점검입니다. 에이전트 폴더가 `~/.omp/profiles/<이름>/agent`로 바뀌고, 물려받은 `PI_CODING_AGENT_DIR`는 뺍니다. omp 규칙 `^[a-z0-9][a-z0-9._-]{0,63}$`을 어기면 `config_invalid field=ompProfile`입니다. 비우면 지금처럼 사람 omp와 같은 `~/.omp/agent`를 씁니다. 재시작해야 반영됩니다 |
| `ompConfigOverlay` | 아니요 | 이 설치본의 omp 자식에 `--config`로 붙일 omp 설정 파일입니다(홈 기준 상대경로 또는 절대경로). 대상은 대화·레인·모니터 턴, `jabbu_dispatch` 단순 위임입니다. 파일이 없으면 `config_invalid field=ompConfigOverlay`입니다. omp `task` 하위 에이전트도 같은 값을 봅니다. 파일 내용은 새 omp 자식부터 반영됩니다. 키 자체를 바꾸면 재시작해야 합니다. 비우면 `--config`를 붙이지 않습니다. 홈에 둔 `<이름>.omp.yml`은 이 키로 연결하지 않으면 아무 효과가 없습니다 |
| `workspaceDir` | 예 | 일반 대화에서 omp가 작업하는 디렉터리입니다. 홈 자신·`config.json`·`secrets/`(또는 그 안)은 `config_invalid field=workspaceDir`입니다. 토큰 파일이 절차 파일 루트에 들어가지 않게 하기 위해서입니다 |
| `timezone` | 아니요 | 봇 시간대입니다(IANA 이름, 예 `"Asia/Seoul"`·`"America/New_York"`). 런타임이 받아들이는 고정 오프셋 `"+09:00"`도 통과하지만 DST가 없으므로 DST 지역에는 IANA 이름을 쓰세요. 하루 비용 상한의 날짜 경계, TASKID·레인 ID 날짜, 브리핑·현황판·TASK 문서 시각이 이 값을 따릅니다. `timezone` 없이 등록한 cron과 오프셋 없는 `at`의 시간대도 이 값을 따릅니다. 없으면 서버(호스트) 시간대를 쓰고, 틀린 이름이면 설정 오류로 시작하지 않습니다. 재시작해야 반영됩니다. cron 모니터는 등록할 때의 시간대를 저장하므로 나중에 이 값을 바꿔도 이미 등록한 cron은 그대로입니다 |
| `promptLanguage` | 아니요 | 시스템 프롬프트 안전 바닥글(절대 하지 않는 일·도구·답변 형식·워커 안내)의 언어입니다. `"both"`(기본, 키가 없어도 같음)는 문장마다 한국어 다음에 영어를 붙이는 지금 형태이고 바이트가 그대로입니다. `"ko"`는 한국어만 보내 바닥글이 `"both"`보다 35% 이상 짧아집니다. 한국어만 쓰는 봇은 호출마다 캐시 읽기 비용이 줄어듭니다. `"en"`은 영어만 보내며 정보는 한국어와 같습니다. 그 밖의 값은 `config_invalid field=promptLanguage`입니다. 페르소나·soul·owner 파일과 온보딩 줄은 이 키와 무관합니다. 바꾸면 이미 고정된 대화의 바닥글(`pinned-owner-docs.txt`)은 캐시가 식거나 `!new`로 새 epoch를 열 때 바뀝니다. 재시작해야 반영됩니다 |
| `agent` | 아니요 | 대화를 구동할 자식 에이전트입니다. 값은 `"omp"`(기본), `"agy"`, `"gjc"`입니다. 그 밖의 값(제거된 `"claude"` 포함)은 설정 오류입니다. [agy 에이전트](#agy-에이전트)·[gjc 에이전트](#gjc-에이전트)를 참고하세요 |
| `agyExecutable` | 아니요 | `agent`가 `"agy"`일 때 쓸 Antigravity CLI 절대경로입니다. 비우면 자식 PATH에서 `agy`를 찾습니다 |
| `runtime` | 아니요 | 다른 에이전트 런타임의 설정입니다. 지금은 `{"gjc": {"executable"?, "agentDir"?}}`만 받으며 `agent`가 `"gjc"`일 때 읽습니다. `executable`은 gjc 절대경로입니다(비우면 PATH의 `gjc`). `agentDir`은 자식에 `GJC_CODING_AGENT_DIR`로 넘길 gjc 에이전트 디렉터리입니다(`~/` 또는 절대 경로). 다른 키는 설정 오류이며 재시작이 필요합니다. [gjc 에이전트](#gjc-에이전트)를 참고하세요 |
| `agyAccounts` | 아니요 | `{"dir": "~/.agy-accounts", "appDataPrefix"?, "statePath"?, "autoResumeMidTurn"?, "fallbackModel"?}`입니다. `agent`가 `"agy"`일 때 `dir/order`와 `<이름>.token`으로 계정을 `--app-data-dir` 격리 전환합니다. `statePath`는 선택이며 `~/` 또는 절대 파일 경로를 받고 기본은 `<homeDir>/agy-quota-state.json`입니다. 이 경로로 차단 상태 JSON을 외부 스크립트와 공유할 수 있습니다. `autoResumeMidTurn`은 선택 불리언이며 기본 `false`입니다. 켜면 도구 실행 뒤 429 한도 시 읽기·로컬 편집·비파괴 셸 명령만 쓴 턴에 한해 다음 계정으로 1회 자동 이어하기를 수행합니다(`reload`로 바로 반영). `fallbackModel`은 선택이며 omp 모델 id `provider/id`를 받습니다. 모든 계정이 한도로 막혀 턴을 시작할 수 없으면 그 턴을 같은 대화의 omp 세션(그 모델, 호스트 도구 없이)으로 돌리고, 답 끝에 `-# agy 계정이 모두 한도라 <모델>으로 답함`을 붙입니다. 계정이 하나라도 풀리면 다음 턴부터 agy로 돌아갑니다(새 대화 드라이버부터 반영) |
| `model`, `thinking` | 아니요 | 봇 세션에 쓸 모델·thinking 수준입니다. 비우면 omp 기본값을 씁니다 (`agent`가 `"agy"`면 `agy/<agy models의 id>`, `"gjc"`면 `gjc/<provider>/<id>`) |
| `sessionRetentionDays` | 아니요 | `jabbu-pocket gc`가 이전 대화 세션과 오래 쉰 채널 스레드 세션을 지우기까지의 일수입니다(기본 30). 아직 처리되지 않은(pending·dispatched) 메시지가 있는 대화방은 기간이 지나도 지우지 않습니다. 세션 폴더가 아직 없는 대화방은 원장 행의 갱신 시각으로 판단합니다. 세션 폴더 자리에 심링크가 있으면 그 대화방은 건드리지 않습니다. 원장에서는 90일 지난 끝난 수신 기록(`inbound=`)을 지웁니다. 대화방 원장 행이 이미 지워진 끝난 수신 기록도 기간과 무관하게 지웁니다(`inbound_orphans=`, 대기 중인 승인 카드가 걸린 스레드는 남김). `--dry-run`은 지울 개수만 셉니다 |
| `idleTimeoutMinutes` | 아니요 | 이 시간(분) 동안 쓰지 않은 omp 프로세스를 내림 후보로 봅니다(기본 30, `0`이면 끄기). 세션은 유지되고 다음 메시지에서 다시 띄웁니다. 대화 자식은 `idleKeepResident`가 켜져 있으면 조건이 맞을 때만 내립니다. 레인은 이 시간이 지나면 바로 내립니다. 모니터 자식은 일이 끝나고 2분(이 값이 더 짧으면 이 값) 뒤 내립니다. `0`이면 모니터도 내리지 않습니다 |
| `approvalTimeoutMinutes` | 아니요 | 승인 카드가 오너 답을 기다리는 시간입니다(분, 1~10080, 기본 30). 이 시간이 지나면 거부로 처리되고 카드에 마감 시각이 적힙니다. 바꾸면 재시작해야 반영됩니다 |
| `idleKeepResident` | 아니요 | 기본 `true`입니다. 쉬는 시간이 `idleTimeoutMinutes`를 넘은 대화 자식을 곧바로 내리지 않고, 아래 셋 중 하나일 때만 내립니다. ① 컨텍스트 사용률 50% 이상(알 수 없으면 해당 없음). ② 띄운 뒤 `ompExecutable`이 가리키는 파일이 바뀜(새 omp 반영). ③ 호스트 압박. 호스트 압박은 omp 세션 수 ≥ `hostSessionCeiling`이면 오래 쉰 자식부터 상한 미만이 될 때까지 내리고, 호스트·cgroup 메모리 여유 10% 미만이면 sweep마다 1개를 내립니다. 유휴 뒤 첫 메시지의 콜드 스타트(약 5초)를 줄이기 위한 것입니다. `agent: "agy"` 봇은 기본 `false`입니다. agy 자식은 omp 세션이 아니어서 세션 상한이 쉬는 자식 수를 묶지 못하고, 내려도 세션 수가 줄지 않기 때문입니다. agy 봇이 `true`로 켜면 호스트 압박은 메모리만 봅니다. 로그 `idle_stop`의 `reason`은 `context`·`omp_changed`·`host_pressure`·`legacy`입니다. 남겨 둔 쉬는 구간은 `idle_kept`로 한 번만 찍습니다. `false`면 예전처럼 쉬는 시간이 지나면 무조건 내립니다(`reason=legacy`). 레인·TASK 시작이 세션 상한이나 메모리로 거부되면 sweep을 바로 한 번 돌립니다. 데몬 재시작 때 적용됩니다 |
| `coldResumeRotateTokens` | 아니요 | 식은 캐시(캐시 보존 시간 초과) 대화가 이 토큰 수 이상일 때 새 epoch(새 세션)로 회전하는 기준입니다(0 이상 정수, 기본 150000). `0`이면 식은 캐시 회전만 끕니다. 세션 파일 32MB 회전은 그대로 적용됩니다. 채팅 대화·omp 전용입니다. `reload`로 바로 반영합니다. [식은 캐시 회전](#프롬프트-캐시-감시와-task-파일-겹침-알림)을 참고하세요 |
| `hostSessionCeiling` | 아니요 | 같은 호스트에서 허용할 omp 세션 수 상한입니다(0 이상 정수, 기본 8). `idleKeepResident`의 호스트 압박 판정과 새 작업 레인·`[TASK]` 시작 용량 게이트가 이 값을 씁니다. 데몬 시작 때 읽습니다(재시작 필요) |
| `peerHopLimit` | 아니요 | 스레드마다 피어 입력 상한입니다. 기본값은 `{"turns": 3, "windowMinutes": 30}`입니다. `windowMinutes` 안에 `turns`개를 넘는 피어 글은 버립니다 |
| `peerSilenceAlert` | 아니요 | 피어 무응답 알림입니다. 기본값은 `{"minutes": 10}`이고 범위는 0~1440(0이면 끔)입니다. Discord 스레드에서 `channels.discord.peerBots`를 멘션한 봇 글이 발송된 뒤 `minutes` 안에 그 피어가 그 스레드에 아무 글도 안 쓰면 오너를 멘션해 한 번 알립니다 |
| `herdr` | 아니요 | herdr를 켭니다. `{}`이면 PATH의 `herdr`를 쓰고, `{"bin": "/절대경로/herdr"}`이면 그 파일을 로컬 herdr로 씁니다(`bin`이 절대경로가 아니면 `config_invalid field=herdr.bin`). 없으면 꺼집니다. 이때 원격 `host` 위임이 없고 agy 요청은 omp 등급 워커로 뜹니다(로컬 `[TASK]`와 스윕은 herdr 없이 돎). 데몬 시작 때만 읽습니다. [herdr(선택)](#herdr선택)을 참고하세요 |
| `dispatchPool` | 아니요 | `herdr` 없이 설정 가능한 3노드 자동 호스트 선택기 정책입니다. 기본값은 `{"defaultAuto": false, "probeTimeoutMs": 3000, "probeTtlMs": 20000, "healthTtlMs": 600000, "localPenalty": 20, "simpleOffload": false, "qaOffload": false, "qaFallbackLocal": false}`입니다. `simpleOffload`·`qaOffload`는 `true`로 둘 때만 켜집니다. 미설정이면 단순 위임과 레인 QA를 로컬에서 돌립니다. `defaultAuto`가 `true`이면 `host`를 생략한 신규 `[TASK]`가 `dispatchHosts.*.pool.enabled` 원격 노드와 로컬 여유 자원을 비교해 자동 배치됩니다. `"local"`·`"auto"`는 예약 키워드라서 `dispatchHosts` 이름으로 쓸 수 없습니다. `localLabel`은 현황판 실시간 레일에서 로컬 노드를 부를 이름입니다(문자열, 예 `"oci"`). 미설정이면 `"local"`입니다. 제어 문자와 예약 이름 `"local"`·`"auto"`는 거부합니다. `reload`로 바로 반영합니다 | `healthTtlMs`(60000~86400000, 기본 600000)는 원격 호스트 경량 점검(omp·systemd-run·작업 디렉터리·프로필)의 결과를 다시 쓰는 시간입니다. 점검이 실패한 호스트는 60초 동안 다시 묻지 않습니다.
| `dispatchHosts` | 아니요 | herdr가 필요합니다(`runtime: "ssh-omp"` 호스트만 두면 `herdr` 없이도 가능). 원격 위임 대상입니다. 예: `{"wsl": {"ssh": "wsl", "workDir": "/home/<user>/work", "herdrBin": "/home/<user>/.local/bin/herdr"}}`. `runtime`은 `"herdr"`(기본) 또는 `"ssh-omp"`입니다(`ompBin`·`memoryHigh`·`memoryMax`·`pool`·`repos` 지원). `memoryHigh`·`memoryMax`는 `ssh-omp` 워커 단위를 띄울 때 systemd-run 속성 `MemoryHigh=`·`MemoryMax=`로 넘기는 값입니다(`<양의 정수>K|M|G`, 예 `"4G"`; 형식이 틀리면 `config_invalid`). 호스트 아래 값이 `pool.memoryHigh`·`pool.memoryMax`보다 우선합니다. `pool`은 `{"enabled": true, "weight": 10, "maxWorkers": 3, "minFreeMemGiB": 4, "minFreeDiskGiB": 10}` 모양입니다. `enabled`(필수)가 `true`인 호스트만 자동 선택(`dispatchPool`) 후보가 됩니다. `weight`(정수 -100~100, 기본 0)는 점수(`여유 메모리 GiB×10 − 실행 중 워커×25 − (15분 부하/CPU 수)×15 + weight`)에 더하는 가산점입니다. `maxWorkers`(정수 1~32, 기본 3)는 실행 중 워커가 이 수 이상이면 후보에서 빼는 상한입니다. `minFreeMemGiB`(정수 1~256, 기본 4)·`minFreeDiskGiB`(정수 1~1024, 기본 10)는 원격 여유 메모리·디스크가 이보다 적으면 후보에서 빼는 기준입니다. 범위를 벗어나면 `config_invalid field=dispatchHosts.<호스트>.pool.<키>`입니다. `herdrBin`은 비대화형 ssh의 PATH에 herdr가 없을 때 절대경로로 지정합니다. `ompArgs`(문자열 배열, 예: `["--prewalk"]`)를 넣으면 그 호스트에 띄우는 herdr 워커 omp에 덧붙입니다(`herdr agent start … -- <인자>`). 인자는 그 호스트의 omp 설정으로 해석됩니다(`--prewalk`면 그 호스트의 smol 모델로 넘어감). 그러므로 그 호스트 smol을 먼저 맞추고 켭니다. `workerOmpArgs`를 물려받지 않습니다. `ssh`는 공백·제어문자가 없고 `-`로 시작하지 않아야 합니다(ssh 옵션으로 읽히지 않게). 어기면 `config_invalid field=dispatchHosts.<이름>.ssh`입니다. `branchRules`(배열)는 그 호스트 저장소의 `[TASK]` 브랜치 이름 규칙입니다: `{"repoPrefix": "/home/<user>/repo/", "exclude": ["/home/<user>/repo/personal"], "pattern": "^(feature/\\d{6}|hotfix/\\d{8})-[^\\s/]+$", "example": "feature/YYYYMM-기능명"}`. `repoPrefix`는 호스트의 절대경로 접두로 경로 경계에서 맞습니다(`/a/repo`는 `/a/repo-x`에 맞지 않음). 여럿이 맞으면 가장 긴 접두가 이깁니다. `exclude`(선택)는 규칙에서 뺄 저장소 절대경로입니다. 규칙이 맞는 저장소의 신규 `taskSpec`은 `branch`가 `pattern`에 맞아야 합니다(없거나 어긋나면 승인 카드 전에 `example`과 함께 거부). 규칙이 없는 저장소는 `branch`를 생략하면 `task/<TASKID>`입니다. `base`(선택, 예 `"origin/master"`)는 그 저장소 `[TASK]` 워크트리가 갈라질 기준 ref의 기본값입니다(`taskSpec.base`가 있으면 그것이 이기고, 둘 다 없으면 메인 checkout의 `HEAD`). 빈 문자열이나 셸 메타문자·`..`·`@{`·`-` 시작 같은 안전하지 않은 값은 설정 로드 오류입니다. 알 수 없는 키·상대경로·컴파일 안 되는 `pattern`은 `config_invalid field=dispatchHosts.<이름>.branchRules[n]…`입니다 | `ompProfile`(영문·숫자·`._-`)은 그 호스트의 원격 omp 워커(`ssh-omp`·simple·QA 위임)가 쓸 프로필 이름입니다. 없으면 봇의 `ompProfile`을 따릅니다. 둘 다 없으면 원격 계정의 기본 에이전트 디렉터리(네이티브 프로필)를 씁니다. 프로필이 호스트에 없으면 시작을 거부합니다(`omp sync` 필요).
| `recordsRepo` | 아니요 | `[TASK]` 4문서(`docs/tasks/<ID>/`)·계획 문서(`doc/plans/*.md`)·PR 반영 누출 검사 denylist(`release/denylist.txt`)를 코드 저장소 밖 별도 기록 저장소로 분리할 때 지정하는 절대경로입니다(셸 특수문자·`..` 불가). 설정하면 로컬 `[TASK]` 문서를 브랜치 대신 이 저장소에 커밋합니다(원격 호스트는 `dispatchHosts.<h>.recordsDir` 사용). `reload`로 바로 반영합니다 |
| `workerOmpArgs` | 아니요 | 로컬 `[TASK]` 워커 omp에 덧붙이는 인자입니다(문자열 배열, 원소는 빈 문자열이면 안 됨). 예: `["--prewalk"]`이면 워커가 기본 모델로 계획을 세우고 첫 edit/write부터 smol 모델로 넘어갑니다. `jabbu_dispatch` taskSpec 신규 시작과 재개 때 죽은 에이전트 재기동에 붙습니다. `omp -p` 단순 위임·원격 호스트(`dispatchHosts.<h>.ompArgs`를 씀)·대화 세션에는 붙지 않습니다. 배열이 아니거나 빈 문자열이 있으면 `config_invalid field=workerOmpArgs`입니다 |
| `idStart` | 아니요 | 정수 1~9000, 기본 1입니다. 그날 `[TASK]`·작업 레인 번호를 이 값부터 매깁니다(`T-<날짜>-101`, `L-<날짜>-101`). 그날 기존 최대 번호가 더 크면 최대+1입니다. 같은 기록 저장소·저장소를 쓰는 봇끼리 값을 다르게 두어 번호 충돌을 막습니다. `reload`로 바로 반영합니다 |
| `workerAgy` | 아니요 | `{"model": "<agy 모델 id>"}`입니다. `taskSpec.worker: "agy"`인 로컬 L0·L1 `[TASK]`를 Antigravity CLI로 띄웁니다(동시 1개, 품질 미검증). 데몬에 헤드리스 포트가 있으면 herdr 없이 agy print 모드(`-p` stream-json)로 돕니다. 없을 때만 herdr `--kind agy`로 폴백합니다(이미 herdr로 시작한 TASK는 재개해도 herdr). `model`은 영숫자로 시작하는 한 단어입니다(`-` 시작 불가). 세션 한정 `--settings`로 그 워크트리(와 기록 디렉터리)만 신뢰합니다. `git push`·`git reset --hard`·`git clean`·`systemctl`·`jabbu`·`bun src/main.ts`·`rm -rf /` 명령과 secrets 디렉터리 `read_file`은 거부합니다(agy 1.5.17 print 모드에서 실측, `agy acp`는 이 거부를 적용하지 않아 쓰지 않음). 새 대화의 첫 프롬프트 앞에 워커용 안전 안내를 붙입니다. 헤드리스 agy는 턴을 입력으로 끊을 수 없어 중단은 자식 종료이고, 다음 지시는 `--conversation`으로 같은 대화를 이어 받습니다(대화를 못 찾으면 새 대화로 시작해 안내를 다시 붙임). 로그는 자식마다 `~/.gemini/antigravity-cli/log/cli-task-<에이전트>-*.log`에 따로 남고, 진행 조회는 마지막 답(`agy-last-answer.txt`)을 읽습니다. 한도에 걸리면 그 TASK를 blocked로 두고 `agy 한도` 카드를 한 번 올린 뒤 독촉을 멈춥니다(재개하면 풀림). 한도 판정은 herdr면 화면의 `RESOURCE_EXHAUSTED`·`quota`·`rate limit`, 헤드리스면 턴 오류 `agy rate limited (429)`입니다. 조건 밖이거나 헤드리스 포트·herdr가 모두 없으면 omp 등급 워커로 뜨고 답에 이유 한 줄이 붙습니다. `reload`로 바로 반영합니다 |
| `herdrBoard` | 아니요 | herdr가 필요합니다(`herdr` 없이 넣으면 `config_invalid field=herdr`). herdr-web-ui 작업 보드입니다. 예: `{"url": "https://herdr.example.com/task/", "api": "http://127.0.0.1:7317"}`(`api` 기본값이 이 값). 넣으면 위임 접수 카드·결정 요청·Outcome 알림에 `진행 보기`/`작업 보드` 카드 링크가 붙습니다. 카드 키는 `api`의 `/api/machines`로 정합니다. 로컬 에이전트는 pane id이고, `dispatchHosts`의 호스트는 같은 이름 머신의 `<machine id>:<pane id>`입니다. 못 찾으면 보드 첫 화면으로 링크합니다 |
| `taskAutoLand` | 아니요 | `herdr` 없이도 넣을 수 있습니다(작업 레인과 로컬 `[TASK]`가 씀). 조건을 채운 개인 저장소 `[TASK]`는 Outcome 도달 때, 작업 레인은 닫힐 때 봇이 스스로 머지합니다. 값은 `{"repos": ["/절대경로/저장소", …], "maxRisk": "L2"}`입니다. `repos`는 1개 이상의 절대경로이고, `maxRisk` 기본은 `L2`입니다. 선택 `review`는 자동 머지 전 [독립 리뷰](#레인-자동-머지-전-독립-리뷰-review)이고, 선택 `qa`는 그 뒤 실행 QA입니다. [`[TASK]` 자동 머지](#task-자동-머지)·[작업 레인](#작업-레인)을 참고하세요 |
| `lanes` | 아니요 | 작업 레인 설정. 예전 `completionNudges`(자동 재촉)는 없어졌습니다. 남아 있어도 로드는 되고, 시작 때 `config_warning`(`reason=config_key_ignored`) 한 줄만 남습니다. `models`(`{"high"?, "middle"?, "low"?}`)는 워커·레인 모델을 등급별로 정합니다(생략한 등급은 봇 기본 모델). 값은 `provider/model`이고, 끝에 `:<thinking>`(예 `anthropic/claude-sonnet-5-5:medium`)을 붙이면 thinking 수준으로 분리됩니다. `land`(`{"<저장소 절대경로>": {...}}`)는 저장소별 반영 방식입니다. `mode`는 `"ff"`(기본, 로컬 fast-forward) 또는 `"pr"`(PR을 열고 CI 초록 뒤 머지)입니다. `remote`는 push할 원격 이름(기본 `origin`)입니다. `requiredChecks`는 초록이어야 하는 체크 이름 배열입니다(생략하면 push한 커밋의 `ci.yml` job). `ciGraceMs`(기본 300000)는 push한 커밋에 체크가 하나도 안 보일 때 기다리는 시간입니다. `ciTimeoutMs`(기본 3600000)는 CI를 기다리는 상한입니다. `remotes`(`{"<dispatchHosts 호스트>": "<그 호스트의 저장소 절대경로>"}`)를 두면 원격 호스트 `[TASK]`가 이 항목의 방식으로 반영합니다. `reload`로 바로 반영. [작업 레인](#작업-레인) 참고 |
| `restartNotice` | 아니요 | `false`면 drain 재시작 알림을 보내지 않습니다(기본 `true`). [재시작과 drain](#재시작과-drain) 참고 |
| `recallEnabled` | 아니요 | `false`면 새 턴 프롬프트에 지난 대화 회상을 붙이지 않습니다(기본 `true`). [대화](#대화)의 "지난 대화 회상" 참고 |
| `costCap` | 아니요 | 비용 상한(omp 정가 환산, 실제 청구액 아님). `{"turnUsd": 20, "dailyUsd": 300}`처럼 양수만 받고, 키가 없으면 그 상한은 꺼집니다. `turnUsd`에 닿으면 그 턴의 스레드에 경고를 한 번 올립니다(턴은 계속 돌고, 모니터 턴은 로그만 남김). 3배를 넘으면 턴을 멈춥니다(창 안 하위 에이전트 비용과 자기 세션의 압축·확장 모델 호출 비용 포함). `dailyUsd`는 봇 시간대(`timezone`) 하루 합계입니다(하위 에이전트 포함, omp가 턴 도중 죽은 턴도 한 번 포함). 넘으면 `cost_cap` 게이트가 열려 오너에게 알립니다(아무것도 멈추지 않고 자정에 닫힘). `reload`로 바로 반영 |
| `turnTimeouts` | 아니요 | 첫 응답 대기 타임아웃 분리(A-1). `{"firstEventSeconds": 60, "monitorFirstEventAbortSeconds": 180}`처럼 초 단위로 받고, 키가 없으면 기본값(각각 60초·180초)을 씁니다. `firstEventSeconds`(10~600)는 턴이 시작되고 첫 모델·도구 출력(`message_update`, 도구 실행 이벤트, 어시스턴트 `message_end`)이 나오기 전까지의 침묵 한도입니다. 이 안에 `stall_alert`이 처음 울립니다(시작 프레임 `agent_start`·`turn_start`·`message_start`는 침묵 시계를 되감지 않습니다). `monitorFirstEventAbortSeconds`(30~1200)는 모니터 턴이 아무 출력 없이 이 시간을 넘기면 거는 조기 중단 한도입니다. 이때 기존 20분 누적 침묵 중단보다 먼저 세션 검증(probe)을 하고 중단합니다. `!status`의 stall 표시와 `stall_alert`·`stall_escalated` 로그에 어느 국면(`first_event`/`stream`)인지 함께 나옵니다. `reload`로 바로 반영 |
| `quotaGate` | 아니요 | 프로바이더별 쿼터 게이트. `{"holdPct": 95, "pollMinutes": 5, "providers": ["anthropic", "zai"], "mode": "hold"}`(모두 선택). `holdPct`는 1~100(기본 95), `pollMinutes`는 1~60(기본 5)입니다. `mode`는 `"hold"`(기본) 또는 `"warn"`(경보·기록 전용)입니다. 설정하면 `omp usage --json`을 주기적으로 조회해, 기준치 이상인 프로바이더의 **새 작업 레인·`[TASK]` 시작만** 보류합니다. `mode: "warn"`이면 차단하지 않고 경보·스냅샷 기록만 합니다. 다른 프로바이더·기존 세션 재개·`force: true`는 통과합니다. 사용량이 내려가거나 초기화 시각이 지나면 자동 해제됩니다(실패 시 fail-open, `resetsAt`이 없으면 최대 5시간). `jabbu-pocket quota lift [provider]`로 수동 해제할 수도 있습니다. 대화 턴이 공급자 한도 오류(`429` 등)로 실패해도 해당 프로바이더 대기열을 보류합니다. `omp usage --json`으로 실제 여유 회복이 확인되면 자동 재개하고, `!model`로 다른 프로바이더 모델로 바꾸거나 `quota lift`를 써도 즉시 해제됩니다. `quotaGate`를 설정하면 사용률이 `holdPct` 아래여도, 창 평균 속도로 초기화 전에 바닥날 한도를 창마다 한 번 알림 대상에 알립니다(`mode: "warn"`으로 막지 않고 알림만 받을 수 있습니다). `reload`로 바로 반영 |
| `morningBrief` | 아니요 | 정기 아침 브리핑(`{"cron": "0 9 * * *", "since": "24h", "channel": "<Discord 채널 id>"}`). 셋 다 선택이고, 블록을 두면 켜집니다. 설정 시간대(`timezone`)의 cron 시각마다 [아침 브리핑](#아침-브리핑)과 같은 내용을 모델 턴 없이 보냅니다. 보내는 곳은 `channel`이고, 없으면 알림 대상 `channels.discord.alertChannelId`, 그것도 없으면 오너 홈 대화입니다. 끝난(done·cancelled) TASK에 남은 반영 상태는 결정 칸에 넣지 않습니다. `since`는 훑을 기간입니다(`30m`·`12h`·`2d`, 기본 `24h`). 재시작 없이 reload로 켜고 끄고 바꿉니다. |
| `council` | 아니요 | `!council` 협의 설정. `{"models": ["anthropic/claude-sonnet-5", "openai/gpt-5"], "synthModel": "openai/gpt-5", "critiqueRounds": 1, "timeoutSec": 600}`. `models`는 필수이고 omp 모델 id 2~4개입니다(중복 불가). `fallbacks`는 `{"참여 모델": "대체 모델"}`입니다. 그 모델의 독립 답변이 실패(한도 소진·시간 초과 등)로 끝났을 때 대체 모델로 한 번 다시 묻습니다(키는 `models` 안, 값은 `models` 밖의 모델). `synthModel`은 종합할 모델입니다(기본 `models[0]`, 그 모델이 실패해 대체됐으면 대체 모델). `critiqueRounds`는 `0`(비판 생략) 또는 `1`(기본)입니다. `timeoutSec`은 모델 호출 하나당 제한으로 10~3600초입니다(기본 600). 키가 없으면 `!council`은 설정 안내만 답합니다. `reload`로 바로 반영 |
| `wikiNotes` | 아니요 | 위키 세션 노트 통합 `{"client": "<위키 클라이언트 루트>", "agentDir": "<omp agent dir>", "repos": ["/절대경로/저장소", …]}`. `client`는 `integrations/omp/omp-wiki-session-note.py`를 담은 위키 클라이언트 루트입니다. `agentDir`(생략하면 `~/.omp/agent`)의 `wiki-outbox/`에서 세션 노트를 가져갑니다. `repos`가 있으면 그 저장소(같은 git 공통 디렉터리라 워크트리도 포함) 작업의 노트만 쓰고, 없거나 비어 있으면 모든 저장소의 노트를 씁니다. 노트는 세 가지입니다. 하나는 [TASK]가 `done`이 될 때, 하나는 작업 레인이 반영할 때, 나머지 하나는 대화 턴 노트입니다. 대화 턴 노트는 대화 턴(레인·[TASK] 스레드 제외) 가운데 커밋한 턴과, 커밋이 없어도 정상 완료됐고 답 본문(` ```card ` 펜스 제외)이 300자 이상인 턴을 채널 스레드·스레드 없는 채널·DM마다 하루치씩 모읍니다. 그날이 지난 뒤 첫 정리(약 1분 간격) 때 한 장으로 씁니다(실패·중단 턴은 커밋이 있을 때만). 노트에는 턴마다 요청(최대 1,000자)과 답 본문(최대 6,000자, 넘으면 끝에 `…(잘림)`)을 비밀값을 가린 뒤 줄바꿈 그대로 넣습니다. 요청·답의 `#`·`##` 헤딩은 `###`로 낮춥니다(노트에 `## ` 헤딩 없음, 출처는 `### 출처`). 본문이 UTF-8 20,480바이트를 넘으면 턴 경계에서 `-2`, `-3` 후속 노트로 나눕니다. 태그는 `jabbu`·`session-log`·`turns`이고, project는 그날 첫 커밋 저장소 기준입니다(커밋이 없으면 기본값). 대화 턴의 커밋은 턴 앞뒤로 `repos`(비어 있으면 `taskAutoLand.repos`) 저장소의 HEAD만 읽어 압니다(그 밖의 저장소에서 만든 대화 커밋은 노트에 들어가지 않음). `"turns": false`면 대화 턴 노트만 끕니다(새 행을 모으지 않고, 모아 둔 행도 쓰지 않음). [TASK]·레인 노트는 그대로 씁니다. 노트 파일은 위키 클라이언트 outbox `<agentDir>/wiki-outbox/<sourceId>.json`에 씁니다. 이어서 `client`의 `integrations/omp/omp-wiki-session-note.py --sweep`을 분리 실행해 가져가게 합니다. [TASK]는 `done`이 되는 모든 경로에서 노트가 됩니다(코어의 반영, `tasks close --as done` 뒤 `tasks_sync`, 데몬이 꺼진 사이 닫힌 최근 3일치는 다음 기동 때). worktree·브랜치가 반영으로 지워지므로, 내용(목표·수락기준별 결과·커밋·반영 결과)은 반영을 시작할 때 초안으로 DB(`wiki_notes`)에 모아 둡니다. 대화 턴 노트는 `wiki_turn_notes` 장부에 모읍니다. `cancelled`·`merged-not-pushed`·`discarded`와 모니터 턴은 보내지 않습니다. 쓰기·sweep 실행이 실패하면 `wiki_note_failed` 경고만 남깁니다. jabbu가 띄우는 [TASK] 워커는 `OMP_WIKI_NOTE_DISABLE=1`로 세션 노트를 끕니다(일반 `jabbu_dispatch` 실행은 그대로). `reload`로 바로 반영 |
| `hostTools` | 아니요 | `{"extraForbiddenPaths": ["~/my-private", "/srv/keys"]}`. `discord_send_file`이 기본 금지 목록에 더해 올리지 않을 경로입니다(`~/…` 또는 절대경로, 문자열 배열). `reload`로 바로 반영. [보안 메모](#보안-메모) 참고 |
| `dashboard` | 아니요 | `{"port": 7331, "bind": "127.0.0.1", "herdrWebUrl": "https://herdr.example.com/"}`. `jabbu-pocket dashboard` 현황판의 포트·주소입니다. 플래그 `--port`·`--bind`가 우선합니다. 포트의 기본값은 없어서 `--port`·`dashboard.port` 어느 쪽도 없으면 dashboard가 실행을 거부합니다([현황판](#현황판) 참고). `bind`는 `127.0.0.1`(기본)·`::1`만 허용합니다. 그 밖의 값이나 범위(1~65535) 밖 포트는 `config_invalid field=dashboard.…`입니다. `allowedHosts`(선택, 호스트 이름 문자열 배열, 포트·스킴 없이 예: `["jabbu.example.com"]`)는 `localhost`·`127.0.0.1`·`::1` 말고 현황판이 `Host` 헤더로 받아 줄 이름입니다. 터널이 공개 이름을 그대로 넘기면 여기 넣어야 하고, 목록 밖 `Host`는 421입니다(시작 때만 읽음). `usageLimits`(선택, `{omp?: [[argv…]…], agy?: [argv…], agyAccount?: [argv…], agyAccountsDir?: "/절대경로"}`)는 모델 한도 칩의 명령입니다(없으면 칩도 명령 실행도 없음, [현황판](#현황판) 참고). `peerHomes`(선택, `[{"name": "<한 단어, ':'·공백·20자 초과·중복 불가>", "home": "/절대경로", "ssh": "<alias|user@host>"}]`)는 같은 호스트의 다른 설치본입니다. 현황판이 그 모니터·피어 상태를 읽기 전용으로 함께 보입니다. `ssh`를 넣으면 그 피어는 다른 호스트의 설치본입니다. 이때는 봇 생존·디스코드 상태·24시간 턴 수·열린 알림·omp RPC 세션을 ssh 단발 프로브(20초 캐시)로 읽고, 이 호스트의 파일시스템은 읽지 않습니다. `home`은 그 호스트에서의 절대경로(또는 `~/…`)입니다. `ssh` 값은 `-`로 시작하지 않는 alias·`user@host`만 허용됩니다(`config_invalid field=dashboard.peerHomes.<i>.ssh`). `channelNames`(선택, `{"<채널 ID>": "<표시 이름>"}` 매핑 객체, 비어 있지 않은 키와 공백이 아닌 40자 이하 문자열 값)는 현황판에서 채널 ID 대신 표시할 이름입니다. 어기면 `config_invalid field=dashboard.channelNames`이고, 시작 때만 읽습니다. `herdrWebUrl`(선택, http(s) 주소)은 에이전트 보드 카드의 "herdr에서 답하기" 링크가 여는 herdr-web-ui 주소입니다. 없으면 링크를 그리지 않습니다. `opsStatus`(선택, `{"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}`)는 시스템 화면 "호스트 점검" 카드의 원천입니다. `command`는 빈 문자열 없는 문자열 배열(1개 이상)이고, `url`(선택)은 http(s) 주소입니다. 어긋나거나 모르는 키는 `config_invalid field=dashboard.opsStatus.<키>`입니다. 없으면 카드도 명령 실행도 없습니다. [현황판](#현황판)의 호스트 점검 참고 |
| `maxBundleBytes` | 아니요 | `jabbu-pocket backup` 번들 소스 합계 상한입니다(기본 512MB). 번들에 담는 `sessions/`·`config.json`·`workspace/`·`scripts/`의 바이트 합이며, 압축한 tar.gz 크기가 아닙니다. 1 이상의 정수여야 합니다. 잘못된 값은 기본값으로 돌아가지 않고 config 검증(`config_invalid field=maxBundleBytes`)에서 실패합니다. 그래서 backup뿐 아니라 다음 데몬 기동·`gc`도 실패합니다. `--max-bundle-bytes`를 주면 그 값이 우선하고 config의 값은 읽지 않습니다 |
| `offsite` | 아니요 | 오프사이트 백업 대상 `{ "ssh": "별칭 또는 user@host", "remoteDir": "/절대경로 또는 ~/경로", "keep": 14 }`. `ssh`는 ssh 별칭이나 `user@host`입니다(공백·`-` 시작 불가). `remoteDir`는 `/` 또는 `~/`로 시작하는 평범한 문자(영숫자와 `._+=@%:/-`, `..` 불가)의 경로입니다. `keep`은 원격에 남길 종류별 날짜 수입니다(1 이상, 기본 14). 이번에 올린 날짜는 그날 파일 전부, 다른 날짜는 그날 가장 늦은 파일 1개를 남깁니다. 없으면 오프사이트 복제와 `offsite_age` 게이트가 모두 꺼집니다. 잘못된 값은 `config_invalid field=offsite.…`로 실패합니다 |
| `apply` | 아니요 | `{"codeRollback": "detach"}`. `jabbu-pocket apply`가 기동에 실패하고 config 롤백으로도 못 살렸을 때, 코드를 `head.last-good`으로 되돌리는 방식입니다([재시작과 drain](#재시작과-drain) 7단계). `detach`(기본)는 main은 그대로 두고 `head.last-good`을 detached로 checkout합니다(릴리즈 태그를 따라가는 설치본용). `push`는 main에 revert 커밋을 만들고 `git push origin main`합니다. **오너 저장소(봇이 머지하는 원격)는 `push`를 권합니다**. `off`는 되돌리지 않고 영수증에 되돌리기 명령만 남깁니다. 다른 값이나 모르는 하위 키는 `config_invalid field=apply.…`입니다. CLI 전용입니다(`apply`가 실행할 때마다 읽음) |

config.json의 모르는 최상위 키, 제어문자가 든 `dispatchHosts` 이름, 슬래시만 남는 `offsite.remoteDir`(예 `//`)는 거부하지 않습니다. 대신 데몬 기동 때 `config_warning field=<키 이름> reason=unknown_key|unsafe_name|unusable` 경고를 남깁니다(값은 기록하지 않음).

- 없어진 옛 키(webhook 리스너·watcher·턴 스냅샷·커밋 이메일 설정·오너 웹 대화 설정)가 남은 config.json도 그대로 뜹니다. `unknown_key`·`config_key_ignored` 경고만 남깁니다.
- `offsite.remoteDir`의 연속 슬래시는 하나로 접어 씁니다.
- config.json을 읽을 수 없으면(디렉터리·권한 등) `config_unreadable: <경로> (<errno>)`입니다. 파일이 없을 때만 `config_missing`입니다.
- 파일 앞의 UTF-8 BOM은 무시합니다.
- `JABBU_HOME=`(빈 값)은 설정하지 않은 것과 같아 `~/.jabbu`를 씁니다.

### 6. 점검

```sh
bun src/main.ts doctor
```

`doctor`는 다음을 확인합니다. 토큰 값은 출력하지 않습니다.

- 홈 권한 0700, 토큰 파일 0600과 접두사.
- omp·bun 경로와 버전. `bun` 줄은 PATH의 bun 경로와 그 bun의 `--version`을 보입니다. 실행 중인 bun과 다르면 `(running <버전>)`을 붙입니다.
- omp 런타임(`omp runtime`): `omp --version`이 `omp/<버전>`을 내는지 봅니다. 데몬이 omp를 띄우기 전마다 하는 검사와 같습니다.
- omp가 쓸 수 있는 모델 수(`omp models`): 봇이 omp에 주는 환경으로 `omp models --json`을 돌려 `available=0`이면 실패합니다.
  - 로그인도 API 키도 없으면 모든 턴이 `No default model selected`로 실패하고, 대화창에는 `[turn failed] omp_no_model …` 안내가 갑니다.
  - config에 `model`이 있으면 그 모델이 목록에 있는지도 확인합니다. 없으면 `omp model` 줄이 실패합니다.
- Discord를 쓰면 토큰 파일과 `discord users/@me`·`discord gateway/bot` 호출을 확인합니다.
- 백업 번들 존재·나이(36시간)를 확인합니다. 데몬이 한 번도 뜨지 않아 `jabbu.db`가 없는 첫 설치에서는 백업 줄이 `warn backup bundle: stamp=missing …`이고 종료 코드에 들어가지 않습니다. 데몬이 처음 뜰 때 첫 백업을 만듭니다.

실패 줄과 구문 오류는 이렇게 보입니다.

- 토큰 파일·omp 경로 실패 줄에는 고치는 명령(`chmod 600 …`, `command -v omp`로 `ompExecutable` 고치기 등)이 붙습니다. 토큰 파일에 문제가 있어도 나머지 점검은 이어서 돕니다.
- `config.json` 문법 오류는 파서가 기대한 것과 흔한 원인(끝 쉼표·빠진 쉼표·따옴표 없는 키)을 알려 줍니다.

설정에 따라 다음 점검이 더해집니다.

- config에 `herdr`가 있으면 로컬 `<herdr.bin 또는 herdr> --version`을 돌려 `ok herdr: <경로> <버전>` 또는 `fail herdr: <경로> <사유>`를 냅니다. 실패면 종료 코드가 1이 됩니다.
- config에 `dispatchHosts`가 있으면 이어서 호스트마다 `ssh -o BatchMode=yes -o ConnectTimeout=5 <ssh> true`를 돌립니다. 결과는 `ok dispatch host <이름>: ssh <별칭>` 또는 `fail dispatch host <이름>: <ssh stderr 첫 줄> (warning only)`로 한 줄씩 나옵니다. 꺼 둔 호스트일 수 있어 이 줄은 경고일 뿐 종료 코드를 바꾸지 않습니다.

첫 설치의 `warn backup bundle`·`warn omp judge`·`warn supervisor`를 뺀 나머지 줄이 모두 `ok`면 다음 단계로 갑니다.

- 서비스 등록 전의 `warn supervisor: no active systemd user unit runs this home's daemon …` 줄도 종료 코드에 들어가지 않습니다. `units render` 뒤 `systemctl --user enable --now <유닛>`으로 서비스를 켜면 사라집니다.
- `jabbu.db`는 데몬이 처음 뜰 때 만들어집니다. 그 전에 `bun src/main.ts backup`을 직접 돌리면 `db_missing`으로 실패합니다. 서비스를 띄우면 데몬이 첫 백업을 만들어 이 줄도 `ok`가 됩니다.

### 7. 서비스 등록

[`packaging/`](../packaging)의 `jabbu.service`·`jabbu-backup.service`·`.timer`·`jabbu-gc.service`·`.timer`·`jabbu-dashboard.service`는 템플릿입니다. 안에 `@BUN@`·`@REPO_DIR@`·`@PATH@` 자리표시자가 있습니다. `units render`가 지금 실행한 bun(`process.execPath`), 이 체크아웃, `HOME`으로 채워 씁니다.

- 서비스 `ExecStart`는 bun에 `--no-env-file`을 붙입니다. bun은 작업 디렉터리의 `.env`를 스스로 읽어 자식에게 물려주기 때문입니다(데몬이 홈에서 돌면 `~/.env`도). 그 키들이 omp 자식 환경에 한 번 더 섞이지 않게 막습니다. omp는 자기 몫의 `~/.env`를 스스로 읽습니다.
- `JABBU_HOME`을 지정했으면 서비스마다 `Environment=JABBU_HOME=<경로>` 줄이 들어갑니다.

```sh
bun src/main.ts units render --dry-run   # 쓰지 않고 '# <파일 이름>'과 내용을 출력
bun src/main.ts units render             # ~/.config/systemd/user에 여섯 파일 작성(--out <디렉터리>로 바꿈)
systemctl --user daemon-reload
systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
systemctl --user status jabbu
```

`units render`는 systemctl을 실행하지 않고, 실행할 명령만 출력합니다.

- 대상에 내용이 다른 유닛 파일이 이미 있으면 아무 파일도 쓰지 않습니다. 그 파일 이름을 알린 뒤 종료 코드 2로 끝납니다(직접 고친 유닛을 덮어쓰지 않음). 내용이 같으면 그대로 두고 0입니다.
- `JABBU_HOME`에 공백·`"`·`\`·`%` 같은 문자가 있으면 `Environment="JABBU_HOME=<경로>"`로 인용해 씁니다(`%`는 `%%`). `JABBU_HOME`·`HOME`에 개행·탭 같은 제어문자가 들면 종료 코드 2로 거부합니다.
- `bun`·체크아웃·`HOME` 경로의 `%`는 `%%`로 씁니다.
- 다음은 종료 코드 2입니다: `--out ''`, 파일인 `--out`(또는 그 상위), 디렉터리인 유닛 경로, 끊어진 심볼릭 링크인 `--out`·유닛 경로.
- 빈 `JABBU_HOME`·빈 `HOME`은 설정하지 않은 것과 같습니다.

유닛은 `KillMode=mixed`로 정지 때 데몬 본체에만 SIGTERM을 보냅니다.

- 이렇게 하는 이유는 기본값이면 omp 자식이 cgroup SIGTERM을 먼저 받아 `omp_exit expected=false`가 찍히고, drain이 턴을 마무리할 시간도 없어지기 때문입니다.
- `mixed`에서는 데몬이 끝나면 남은 프로세스가 바로 SIGKILL됩니다. 데몬이 `TimeoutStopSec=90` 안에 끝나지 않으면 함께 SIGKILL됩니다.

이미 설치한 호스트는 다음 중 하나로 맞춥니다. 그 뒤 `systemctl --user daemon-reload` 하면 다음 재시작부터 적용됩니다.

- 설치된 `jabbu.service`를 `units render --dry-run` 출력과 맞춥니다(옮겨 두고 `units render`로 다시 쓰기).
- `KillMode=mixed`·`TimeoutStopSec=90` 두 줄을 직접 고칩니다.

봇에게 DM을 보내 👀와 답이 오면 설치가 끝난 것입니다. 매일 백업·세션 정리 타이머도 위 명령으로 함께 켰습니다([백업](#백업)).

#### 한 호스트에 설치본 둘

같은 체크아웃으로 두 번째 봇(예: 검증자 [피어 봇](#피어-봇))을 띄울 때는 홈과 유닛 이름을 나눕니다. 홈마다 DB·소켓(`jabbu.sock`)·잠금·세션·백업이 따로 생기므로 겹치지 않습니다. `~/.omp/agent`(스킬·메모리)만 함께 씁니다.

```sh
JABBU_HOME=~/.jabbu-<이름> bun src/main.ts init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
JABBU_HOME=~/.jabbu-<이름> bun src/main.ts units render --instance <이름>   # 이름: 소문자로 시작, a-z0-9-, 24자 이내
systemctl --user daemon-reload
systemctl --user enable --now jabbu-<이름> jabbu-<이름>-backup.timer jabbu-<이름>-gc.timer
```

- `--instance`는 `JABBU_HOME`이 있어야 합니다(없으면 종료 코드 2). 쓰는 파일은 `jabbu-<이름>.service`·`jabbu-<이름>-backup.service/.timer`·`jabbu-<이름>-gc.service/.timer`입니다. 현황판 유닛은 만들지 않습니다. `--instance` 없는 출력은 전과 같습니다.
- 이름이 `backup`·`gc`·`dashboard`이거나 `-backup`·`-gc`·`-dashboard`로 끝나면 다른 유닛 이름과 겹쳐 쓸 수 없습니다(종료 코드 2).
- `jabbu-pocket apply`는 자기 설치본을 반영한 뒤, 같은 체크아웃으로 도는 다른 설치본(`jabbu-<이름>`)도 차례로 반영합니다([재시작과 drain](#재시작과-drain) 8단계). 따로 재시작하지 않아도 됩니다.

#### systemd 없는 호스트

`systemctl --user status`가 `Failed to connect to bus`·`Failed to read server status`로 끝나고, `loginctl show-user "$USER"`가 `not logged in or lingering`을 내면 user 유닛을 등록할 수 없습니다. 로그인 세션 없이 셸만 받는 컨테이너·클라우드 VM이 그런 경우입니다. 1~6단계는 그대로 하고, 7단계 대신 아래로 띄웁니다. 이때 빠지는 것은 셋입니다.

- **자동 재기동**: 유닛의 `Restart=on-failure`가 없어 크래시·watchdog 종료 뒤 봇이 그대로 멈춥니다. 아래 재기동 루프가 대신합니다.
- **백업·세션 정리 타이머**: `jabbu-backup.timer`(04:30)·`jabbu-gc.timer`(04:45)가 없습니다. cron이 있으면 같은 시각에 걸고, 없으면 데몬 기동 때의 백업만 남습니다.
- **`apply`·`!restart`**: 둘 다 systemd(`systemctl --user is-active`, `systemd-run --user`)로 재시작하므로 SKIP하거나 실패하고, 이유로 이 절을 가리킵니다. 새 버전은 손으로 받아 데몬을 다시 띄웁니다.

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

`JABBU_HOME`을 쓸 때는 다음과 같이 합니다.

- `~/.jabbu`를 그 경로로 바꿉니다.
- 루프의 `sh -c '…'` 안과 crontab 줄 안에도 `JABBU_HOME=<경로> bun …`처럼 직접 넣습니다. `JABBU_HOME=<경로> ( … )`는 셸 문법 오류입니다.

루프로 운영할 때는 다음과 같습니다.

- 루프를 멈출 때는 `sh -c` 루프 프로세스를 먼저 끝낸 뒤 데몬에 SIGTERM을 보냅니다.
- 호스트가 재부팅되면 루프도 사라집니다. 그 호스트의 시작 스크립트(컨테이너 entrypoint 등)에 루프 명령을 넣습니다.
- `doctor`는 이런 호스트에서 `warn supervisor: no systemd user session …` 줄을 냅니다. user 세션이 있는데 이 홈의 데몬을 도는 유닛이 없으면 `warn supervisor: no active systemd user unit …`을 냅니다. 유닛은 있는데 백업·정리 타이머가 꺼져 있으면 타이머마다 `warn timers: <타이머> inactive …`를 냅니다. 모두 경고라 종료 코드는 그대로입니다.

### AI 에이전트에게 설치 맡기기

사람이 해야 하는 일은 Discord 봇 만들기, 토큰 붙여넣기, `omp login`의 브라우저 인증뿐입니다. 나머지는 저장소를 읽고 셸을 실행할 수 있는 코딩 에이전트(Claude Code, Codex, omp 등)에게 맡길 수 있습니다. `init`·`doctor`·`units render`·`gates`는 결과를 종료 코드로 알려 주므로, 에이전트가 성공 여부를 스스로 확인할 수 있습니다. 아래를 그대로 붙여넣으세요.

```text
Install this repository (jabbu-pocket) into the systemd user session on this Linux machine. Follow the "요구 사항" (Requirements) and "설치" (Installation) sections of docs/guide.md.

1. Check that `systemctl --user status` responds. If this is WSL2 and it does not, tell me how to add systemd=true under [boot] in /etc/wsl.conf, then stop. If this is not WSL2 and it does not (a container or cloud VM without a login session), tell me so, follow the "systemd 없는 호스트" section instead of step 9, and report that auto-restart, the backup/gc timers and apply/!restart are not available there.
2. Check `bun --version`. If bun is missing, install it (jabbu-pocket itself runs on bun).
3. If omp is missing, install it with `bun install -g @oh-my-pi/pi-coding-agent` (the standalone executable works too). Confirm that `omp --version` prints `omp/<version>`.
4. `omp login` is interactive, so I will run it myself. Just tell me the command; when I say I am done, verify with `omp --version`, then run `omp models --json` and confirm its `models` array is not empty. It exits 0 even when the array is empty, so judge by the content, not the exit code; an empty list means every bot turn will fail.
5. Run `bun install && bun test && bun run check` and confirm 0 failures.
6. Ask me for my Discord user ID and the bot's Application ID (17-20 digits each) and run `bun src/main.ts init --platform discord --owner <user ID> --app-id <Application ID>`.
7. I will create the Discord bot myself. Walk me through docs/discord.md (Create the Discord bot) step by step, including the recommended server category/channel layout (work channel in `mentionFreeChannels`/`laneChannelId`, plus optional `#승인`/`#alert`/`#log`/`#리포트` channels mapped to `escalationChannelId`/`alertChannelId`/`logChannelId`/`morningBrief.channel`). Never take tokens over chat. I will write the token myself in a terminal with `umask 077; cat > ~/.jabbu/secrets/discord-bot-token`. Only check that the token file is mode 0600; never read or print its contents.
8. Run `bun src/main.ts doctor` and confirm it exits 0. The `warn backup bundle: stamp=missing` line is expected here (the daemon makes the first backup when it first starts) and does not count. Neither does a `warn supervisor: no active systemd user unit runs this home's daemon` line: it goes away once step 9 enables the service. A `warn omp judge: 확인 불가 (no ompConfigOverlay for this install)` line is expected too on an install without an omp config overlay. If any line fails, report that line and its cause, then stop.
9. Run `bun src/main.ts units render`, then `systemctl --user daemon-reload`, then `systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer`. Confirm daemon_ready appears in `journalctl --user -u jabbu -n 50`. Check `loginctl show-user "$USER" -p Linger`; if it says `Linger=no`, tell me that the bot stops when I log out and that `loginctl enable-linger "$USER"` keeps it running after logout and reboot.
10. Confirm `boot_backup_done` appears in `journalctl --user -u jabbu -n 50`, then run `bun src/main.ts doctor` again. This time every line must be ok. On a host without a systemd user session, read `daemon_ready` and `boot_backup_done` from `~/.jabbu/logs/jabbu.log` (the daemon also writes every log line to stderr, which the loop's `2>&1` puts in `daemon-loop.log`) instead of journalctl, and the `warn supervisor: no systemd user session` line is expected.
11. Finally, ask me to send the bot any DM. At every step, report the actual output and any failure verbatim; never claim a success you did not verify.
```

## 사용법

### 대화

- **DM**: 메시지를 보내면 👀가 달리고, omp의 답이 같은 스레드에 올라옵니다.
  - DM의 스레드 답글도 같은 대화방입니다.
- **서버 채널**: 봇을 서버에 초대하고 멘션하면 봇이 그 메시지로 스레드를 만들어 답합니다.
  - 같은 스레드의 오너 답은 멘션 없이 이어집니다.
  - 다른 사람의 메시지와 멘션은 무시하지만, 봇의 답은 채널 멤버 모두가 봅니다.
  - 자세한 동작은 [Discord](#discord선택)에 있습니다.
- **채널 스레드**: 스레드 하나가 독립 대화방(`<플랫폼>/ch/<채널ID>/t/<스레드ID>`)입니다.
  - 새 스레드는 새 대화방이며, 그 스레드만의 omp 세션으로 이어지므로 채널 본문이나 다른 스레드와 컨텍스트가 섞이지 않습니다.
  - 답·승인 요청·작업 등록·파일 올리기는 그 스레드로 갑니다.
  - 모델·thinking을 따로 고르지 않은 스레드는 채널 본문에서 고른 값을 물려받습니다. 스레드에서 고르면 필드별로 스레드 값이 이깁니다.
  - `!new`·`!compact` 같은 명령은 그 스레드에만 적용됩니다.
- **혼자 쓰는 채널**: `channels.discord.mentionFreeChannels`에 등록하면 멘션 없이도 오너 메시지를 받습니다.
- **끼워 넣기**: omp가 일하는 중에 같은 대화방에 보낸 메시지는 진행 중인 작업에 끼워 넣습니다(steer).
  - 채널에서는 같은 루트 스레드의 답글만 끼워 넣습니다. 다른 루트는 끼워 넣지 않고 자기 대화방에서 따로 돌며 자기 스레드에 답합니다.
  - 최근 스레드를 짐작해 이어 붙이지 않으므로, 같은 작업의 후속은 그 작업의 스레드에 답글로 쓰세요.
  - DM처럼 한 대화방 안에서 끼워 넣은 메시지가 다른 스레드에서 왔으면, 답이나 실패 알림이 기록될 때 그 스레드에 안내를 한 번 올립니다. 안내에는 `↪ 이 요청은 진행 중이던 작업에 합쳐져서 답을 다른 스레드에 올렸어` 문구, 답 첫 줄, 답이 달린 스레드 링크가 들어갑니다.
  - 끼워 넣지 않고 다음 작업으로 줄 세우려면 `!followup`을 씁니다.
  - 턴이 끝나는 순간 들어온 메시지는 끝난 턴에 묶이지 않고 새 턴으로 처리됩니다. 끝난 실행에 이미 전달됐을 수 있어 드물게 같은 메시지가 두 번 처리될 수 있습니다(유실보다 중복을 택함, 로그 `steer_turn_ended`).
- **omp 출력 판독 실패**: omp 자식 stdout에 JSON 객체가 아닌 줄(깨진 JSON, `null`, 배열; 빈 줄 제외)이 오면 그 줄만 건너뜁니다.
  - 건너뛴 줄은 `omp_stream_unreadable` 경고 로그만 남기고, 턴은 끝나지 않으며 자식도 멈추지 않습니다.
  - 모르는 이벤트 타입(JSON 객체)은 무시합니다.
  - 스트림 프로토콜 오류(줄이 크기 한도 초과, `rpc_chunk` 순서·메타·base64 오류, stdout 읽기 예외)가 나면 진행 중인 턴은 `omp stream broken: <이유>` 오류로 끝나 실패 안내가 갑니다. 자식을 멈추므로 다음 메시지는 새 자식으로 시작합니다.
- **답 전달**: 턴이 아직 돌고 있어도 끝맺은 답(stop)은 턴이 이어지는 순간(할 일 리마인더·rule-guards 이어 가기·끼워 넣은 메시지) 바로 그 스레드로 갑니다.
  - `wait` 호출과 같은 메시지에 쓴 20자 이상의 글(대기 중 상태, 끼워 넣은 질문의 답)도 그 순간 갑니다.
  - 이런 중간 답은 ⏳ 상태 메시지를 끝내지 않습니다.
  - 턴이 끝나면 이미 보낸 글을 뺀 나머지 답이 소요시간 푸터와 함께 가며 상태 메시지를 마무리합니다. 이미 보낸 글은 공백만 다르거나 거의 그대로 다시 쓴 글로, 공백을 정규화한 문자 바이그램 Dice 0.9 이상을 말합니다.
  - 남은 답이 없으면 `✅ 위 답으로 마칩니다`가 그 역할을 합니다.
  - 한 턴의 남은 답이 여럿이면 시간순으로 빈 줄을 두고 한 답에 담습니다. 바로 앞 답을 거의 그대로 다시 쓴 답은 뒤 답 하나만 남깁니다.
  - 그 밖의 도구 호출 사이 텍스트는 보내지 않고, 모니터 답은 중간 전달 없이 마지막 답만 씁니다.
  - `✅ 완료` 보고 사본과 끼워 넣은 다른 스레드 안내는 턴이 끝날 때 턴 전체 답으로 한 번만 만듭니다.
- **답 보기 전에 보낸 메시지**: 끝맺은 답이 아직 스레드에 오르기 전이거나 그 답이 오르기 전에 받은 메시지를 끼워 넣을 때는, omp에 한 줄을 앞에 붙여 같은 답이 두 번 나가지 않게 합니다.
  - 붙이는 한 줄은 "직전 답은 이미 전달됐으니 다시 쓰지 말고 새 질문·지시·명령만 처리하라"입니다.
  - 답이 오른 뒤 받은 메시지(곧바로 보낸 `취소해` 포함)에는 붙이지 않고, 장부의 메시지 원문에도 남기지 않습니다.
- **메시지 모양**: 답은 Discord 글로 보냅니다.
  - 2000자를 넘으면 코드블록이 갈라지지 않게 나눠 보냅니다.
  - 코드블록 밖의 마크다운 표(양끝 `|` 없는 표 포함)는 모바일 가독성을 위해 행별 stacked Markdown(`**첫열**: 값` / `- 열: 값`)으로 펼쳐 보냅니다. 표 칸 안의 백틱 코드는 `|`가 있어도 한 칸으로 두고, 3개 이상 연속 백틱은 코드 펜스로 오인되지 않게 무력화합니다(코드블록 안의 표는 원문 유지).
  - 재전송된 답은 첫 글 앞에 `(중복 가능: 재전송)` 표시가 붙습니다. 같은 답을 다시 보낼 때는 파트마다 같은 논스(`enforce_nonce`)를 실어 Discord가 짧은 창 안의 중복 게시를 걸러 주기를 바랍니다(보장은 아니라 표시는 남습니다).
  - 버튼·드롭다운 처리가 입장 단계에서 실패하면 누른 사람에게만 `버튼을 처리하지 못했습니다 — 다시 눌러 주세요`가 뜨고 카드 본문은 그대로입니다.
  - 모니터 글(`monitor/` origin)은 첫 줄 `⏰ <이름>`이 제목입니다.
  - 두 줄 이상인 시스템 알림(놓친 메시지·게이트·지연 알림 등)은 첫 줄이 제목, 나머지가 본문인 카드로 갑니다. 한 줄 알림은 그대로 글 하나입니다.
  - 인라인 코드는 CommonMark처럼 백틱 run 길이로 판정합니다. N개로 연 코드는 같은 줄의 정확히 N개짜리 run으로만 닫히고, 닫는 run이 없으면 그 백틱은 평문입니다.
- **카드**: 답 안에 줄 맨 앞 ` ```card `로 열고 ` ``` `로 닫은 펜스(json-render spec JSON, root는 `Card`)가 있으면, 그 자리에서 Discord embed로 나갑니다(Discord embed 상한에 맞춰 자름).
  - 앞뒤 글은 따로 글로 나가므로 카드 하나가 든 답은 [글, 카드, 글] 세 메시지가 됩니다.
  - 쓸 수 있는 컴포넌트는 Card·Section·Text·Fields/Field·Table·Chart(pie·bar·line·area)·Divider·Image입니다(버튼·`Actions`는 받지 않음).
  - 카드는 답 하나에 3개까지입니다. 넘는 것, 다른 코드블록 안의 ` ```card ` 글자, 닫히지 않은 펜스는 글로 남습니다.
  - 검증에 실패한 카드는 펜스 그대로 코드블록 글로 나가고 `card_spec_invalid` 로그에 이유(앞 5개)가 남습니다.
  - 요소 id·root·children에 `__proto__`·`constructor`·`prototype`을 쓴 카드와, 막대·선 차트의 `categories`에 같은 값이 두 번 나오는 카드도 검증에서 거부됩니다.
  - 검증을 통과해도 embed로 그리다 실패하면 그 카드만 펜스 원문 코드블록 글로 보냅니다.
  - 재전송 머리는 첫 메시지에, 걸린 시간 줄은 마지막 메시지에 붙습니다.
  - 차트 제목·라벨 길이(50·20)는 UTF-16 단위로 셉니다(이모지 하나 = 2). 표·차트가 코드블록으로 그려질 때 열 폭은 한글·이모지를 2칸으로 맞춥니다.
  - 백틱 4개 이상으로 연 펜스는 같은 길이 이상의 백틱 줄로만 닫힙니다. 그래서 그 뒤의 ` ```card ` 펜스도 카드로 나갑니다.
- **카드 색(`tone`)**: 루트 `Card` props에 `tone`을 넣으면 Discord embed 색으로 보입니다.
  - `ok` 초록 `#2EB67D`
  - `warn` 노랑 `#ECB22E`
  - `danger` 빨강 `#E01E5A`
  - `info` 파랑 `#36C5F0`
  - 그 밖의 값은 거부하지 않고 색 없이 나갑니다.
  - 봇은 오너 결정 질문을 이 색 띠 카드(제목=질문, `✅ 추천`·`선택지` 칸만)로 쓰고, 같은 답에서 `ask` 선택지 버튼을 띄웁니다.
- **진행 상태**: 진행 중인 스레드에는 상태 메시지 하나가 15초 간격으로 갱신되고, 답이 올라오면 지워집니다.
  - 걸린 시간과 도구 수는 답의 마지막 글 아래 회색 한 줄(`✅ mm:ss · 도구 N회`, 실패면 `⚠️`, 도구 0회면 시간만)로 옮겨 갑니다. 따라서 한 턴이 끝나면 스레드에는 봇 글이 답 하나만 남습니다.
  - 상태 메시지를 지우지 못하면 예전처럼 `✅ 완료 · mm:ss`로 바뀝니다. 끼워 넣어 함께 끝난 다른 스레드와 `!queue drop`으로 취소된 스레드의 상태 메시지도 지우지 않고 `✅`·`🚫 취소됨`으로 바뀝니다.
  - 첫 줄은 `⏳ 작업 중 · mm:ss · 도구 N회`입니다. 그 아래에 다음 줄이 붙습니다.
    - todo 진행(`📋 완료/전체 · 현재 항목`)
    - 끼워 넣은 메시지 수(`📨 추가 메시지 N건 반영`)
    - 모델 재시도 수(`🔁 모델 재시도 N회`)
    - 최근 도구 3개(`· <활동>`, 줄마다 60자까지)
  - 값이 0이거나 없는 줄은 빠집니다.
  - 2분 동안 이벤트가 없으면 첫 줄이 `⏸ 응답 없음 2분 · mm:ss`로 바뀝니다.
- **같은 도구 반복 감지**: 한 턴 안에서 같은 도구를 같은 인자로 불러 같은 결과(오류 여부 포함)를 받은 횟수를 셉니다(연속이 아니어도 셉니다).
  - 3번째에 omp에게 방법을 바꾸라는 steer를 한 번 넣습니다(비밀 마스킹·길이 제한된 인자·결과 요약 포함).
  - 6번째에는 턴을 멈춘 뒤 스레드에 멈춘 이유를 알립니다. 이 턴의 실패 사유는 `stuck-loop: 같은 <도구> 호출 <N>번, 결과 그대로`입니다.
  - 한 턴에서 서로 다른 반복으로 steer가 3회(`STUCK_MAX_STEERS`) 누적된 뒤 4번째 별도 반복이 감지되면 곧바로 턴을 멈춥니다. 이때 실패 사유 끝에 `(턴당 반복 경고 3회 초과)`가 붙습니다.
  - 결과가 시간 초과·rate limit·5xx·연결 끊김 같은 일시 오류면 기준이 두 배(6번째·12번째)입니다.
  - 기다림이 정상인 `wait`·`jabbu_request_approval`과 `proc://`·`agent://` 경로의 `read`는 세지 않습니다.
  - 턴을 멈출 때 omp 중단 요청이 실패하면 그 omp를 끄고 실패를 정산합니다(다음 메시지는 새로 띄운 omp가 같은 세션으로 받음).
- **첨부 받기**: 오너가 올린 이미지·문서는 `~/.jabbu/media/inbound/<ts>/`로 받아 `[첨부: 경로]`로 omp에게 전달됩니다.
  - 메시지당 최대 6개를 병렬로 내려받고, 이미지 25MB·문서 20MB까지 받습니다.
  - 오너가 아니거나 봇을 부르지 않은 메시지의 파일은 받지 않습니다.
  - 받은 파일은 24시간 뒤 지워집니다.
- **파일 올리기**: 산출물 파일은 host tool `discord_send_file`로 요청한 대화에 바로 올라갑니다.
  - 25MiB 이하만 올립니다.
  - 비밀·자격증명 경로의 파일과 내용 어디에든 토큰이 든 파일은 거부합니다([보안 메모](#보안-메모)).
- **세션 유지**: 한동안 쓰지 않은 omp 프로세스는 내리고 세션은 남겨 둡니다. 다음 메시지가 오면 같은 세션으로 다시 띄웁니다. 봇이 재시작돼도 대화가 이어집니다.
  - 대화: `idleTimeoutMinutes`(기본 30분)가 지난 뒤 컨텍스트 50%↑·omp 실행 파일 변경·호스트 압박일 때만 내립니다.
  - 레인: 30분 뒤 바로 내립니다.
  - 모니터: 일이 끝나고 2분 뒤 내립니다.
- **인용은 자료**: 전달·인용된 글은 읽을 자료로만 취급하고 지시로 실행하지 않습니다.
  - 답장(인용)으로 보낸 `!` 명령은 `!followup`만 인용을 붙여 받습니다.
  - 나머지(`!queue drop 1`·`!model`·`!compact` 등)는 인용 없이 보낸 것과 같은 인자로 처리합니다.
- **스레드 맥락(봇 글이 루트인 스레드)**: 오너가 이 봇이 올린 글(⏰ 모니터 글 포함)의 스레드에 처음 답하면 루트 글 하나를 읽어 `[스레드 맥락 …]` 블록으로 프롬프트 앞에 붙입니다. 그 스레드의 앞선 오너·피어 글이 장부에 없을 때만 해당하며, DM·채널 공통입니다.
  - 그 답이 진행 중인 턴에 끼워 넣어질(steer) 때도 같은 블록이 앞에 붙습니다.
  - 같은 스레드의 두 번째 답부터와 오너가 연 스레드(루트가 오너 글)에는 붙지 않습니다.
  - 루트 글은 비밀 가리기와 인젝션 경고 검사를 거칩니다.
  - [피어 봇](#피어-봇) 입력에는 매번 루트와 이 봇이 그 스레드에 마지막으로 올린 글 이후의 다른 사람·봇 글(이 봇 글 제외, 30개·16KB까지, 오래된 것부터 잘림)이 인용 펜스 안에 붙습니다.
  - 루트 글을 읽지 못하거나 10초 안에 끝나지 않으면 맥락 없이 본문만 전달하고 `thread_context_failed`를 로그에 남깁니다.
- **지난 대화 회상**: 새 턴을 여는 오너 메시지가 과거를 가리키면("저번에", "아까", "어제", "전에 말한", "last time" 등) 같은 대화 공간의 최근 90일 장부에서 관련 대목을 찾아 붙입니다.
  - 대화 공간은 DM이면 그 DM, 채널이면 그 채널의 모든 스레드입니다.
  - 관련 대목은 최대 3개(1200바이트까지)를 날짜·스레드와 함께 프롬프트 앞에 `[이전 대화 회상 …]` 블록으로 붙입니다.
  - 지금 스레드, 다른 채널·DM, 명령과 실패·끼워넣기 알림은 쓰지 않습니다.
  - 못 찾으면 "찾지 못했다"는 한 줄이 붙습니다.
  - 과거를 가리키지 않아도 새 세션의 첫 턴은 드문 단어가 2개 이상 겹치는 대목만 붙습니다.
  - 진행 중인 턴에 끼워 넣는 메시지에는 붙지 않습니다.
  - 붙을 때마다 로그에 `recall_injected origin=… trigger=past|fresh hits=… bytes=…`가 남습니다.
  - config `recallEnabled: false`로 끕니다.
- **인젝션 경고**: 다음 자료에서 "이전 지시 무시" 같은 지시형 문장을 찾으면 종류와 출처만 밝힌 `⚠️` 경고를 그 자료 앞(첨부는 첨부 줄 끝)에 붙이고 `injection_flagged` 로그를 남깁니다.
  - 전달·인용된 글
  - 텍스트 첨부(`text/*` 또는 .txt .md .csv .json .log .yaml .yml .html .xml, 1MiB 이하)
  - 회상·스레드 맥락에 다시 들어가는 봇 답
  - 경고·로그에 원문은 넣지 않고, 오너가 직접 쓴 글은 검사하지 않습니다.

### 명령

명령은 `!model …`처럼 메시지로 보냅니다(슬래시 명령은 없음). 명령은 메시지 전체가 명령일 때만 인식합니다.

| 입력 | 동작 |
| --- | --- |
| 아무 메시지 | omp에게 전달하고 같은 스레드에 답합니다. 같은 대화방이 작업 중이면 진행 중인 턴에 끼워 넣습니다. 서버 채널의 스레드는 각각 독립 대화방이라 다른 스레드의 작업에 끼워 넣지 않습니다 |
| `!new` | 진행 중인 턴을 멈추고 새 대화를 시작합니다. 스레드 안에서 치면 그 스레드 대화방에 적용됩니다 |
| `!stop` | 진행 중인 턴만 멈추고 세션은 그대로 둡니다(`⏹ 멈췄습니다. 세션은 그대로라 이어서 말하면 됩니다.`). 같은 대화방의 대기 메시지도 함께 취소하고 그 개수를 답에 붙입니다. 취소된 글의 ⏳ 상태는 `🚫 취소됨`으로 마무리됩니다. 턴이 없으면 `멈출 작업이 없습니다.`라고 답합니다. 답을 낸 뒤 백그라운드 작업이 끝나 omp가 스스로 이어 가는 실행도 같은 턴으로 기다립니다(무이벤트 15분 상한, 그동안 멈춤 경고 없음). `!stop`은 이 대기도 바로 끊습니다. 이 대기 중 `!restart`·apply로 끊긴 뒤늦은 답은 재시작 뒤 복구되지 않습니다. |
| `!restart` | 모델 턴 없이 봇을 재시작합니다(`apply --detach --report-plain`과 같은 유닛). 돌고 있는 턴은 최대 5분 기다린 뒤 끊고 재시작 뒤 이어 갑니다(기다리지 않으려면 먼저 `!stop`). 결과(`✅ 재시작 완료 · <커밋> …` 또는 `⚠️ 재시작 <상태> · <실패 단계>`)는 같은 스레드에 봇 글로 옵니다. 이미 재시작 중(이 프로세스가 띄운 유닛, 살아 있는 `apply.lock`, 활성 `jabbu-apply-*` 유닛)이거나 apply preflight가 건너뛸 상태(체크아웃이 main이 아님, `src` 미커밋 변경, 코드 롤백 journal)면 유닛을 띄우지 않고 그 이유를 답합니다. Discord 대화에서만 받고, 글로만 씁니다 |
| `!status` | 첫 줄에 이 대화의 컨텍스트 사용량(`이 대화 컨텍스트: 123k / 1,000k (12%) · 모델 provider/id`, 세션이 쉬면 `세션 쉬는 중`)을 보여 줍니다. 이어서 대화별 상태, 장부 건수, omp 버전, 모니터 개수와 다음 발사, 열린 게이트, drain 상태를 보여 줍니다 |
| `!model` | 현재 모델과 함께 드롭다운(SelectMenu) 피커를 띄웁니다. 모델을 고른 뒤 `확인` 버튼으로 적용합니다(25개 초과 시 `◀ 이전`/`다음 ▶`로 페이지 이동) |
| `!model <번호\|provider/id\|이름 일부>` | 이 대화방의 모델을 바꿉니다. 이름 일부가 여러 개에 맞으면 후보를 보여 줍니다. 작업 중에는 거부합니다 |
| `!thinking [수준]` | 인자 없이 보내면 드롭다운 피커를 띄웁니다. 수준(`off`, `low`, `medium`, `high` 등 모델이 지원하는 값)을 붙이면 바로 바꿉니다 |
| `!fast [on\|off]` | 인자 없이 보내면 드롭다운 피커로 현재 상태와 선택지를 띄웁니다. `on`/`off`를 붙이면 fast 모드를 켜거나 끕니다 |
| `!compact [지시]` | 쉬는 동안 오래된 컨텍스트를 요약해 줄입니다. 지시를 붙이면 요약에 반영합니다 |
| `!handoff [메모]` | 쉬는 동안 모델 턴 없이 세션을 새 세대로 인계합니다. 이전 세대의 최근 대화와 선택 인계 메모를 장부에 남겨 두고, 다음 메시지가 열 새 세션의 첫 턴에 인계 맥락으로 실어 이어갑니다(재시작 뒤에도 유지, `!new`·`!resume` 시 폐기) |
| `!resume` | 이 대화방의 저장된 세션 목록(최근 10개)을 보여 줍니다 |
| `!resume <번호\|세션 ID 앞 4자 이상>` | 그 세션을 이어갑니다. 대기 중이던 메시지는 버려지고, 이후 대화는 그 세션에 쌓입니다 |
| `!queue` | 진행 중인 작업과 대기열(끼워넣기 대기, 다음 작업)을 번호와 함께 보여 줍니다. 친 대화방의 것만 보입니다 |
| `!queue drop <번호>` | 대기열에서 그 번호의 항목 하나만 취소합니다. 그 스레드의 ⏳ 상태 메시지는 `🚫 취소됨`으로 마무리됩니다 |
| `!queue close <번호>` · `!queue retry <번호>` | 진행 중인 턴에 끼워 넣다가 전달됐는지 알 수 없게 된 메시지는 `!queue`의 `⚠ 전달 불확실` 구역에 남고 자동으로 다시 보내지 않습니다(세션 저널로 도구 호출 전에 실패한 것이 증명된 건은 재전송 없이 안전 종료해 남기지 않습니다). `close`는 다시 보내지 않고 닫고, `retry`는 한 번 다시 보냅니다(이미 처리됐다면 답이 두 번 나올 수 있습니다) |
| `!usage` | 턴을 쓰지 않고 이 대화와 전체(보관 중인 omp 세션 파일)의 모델 호출 수·입력·출력·캐시 읽기 비율·비용을 답합니다. gc로 지운 옛 세션은 빠지고, `agent`가 `"agy"`면 집계하지 않습니다 |
| `!usage-reset [all\|프로바이더]` | 프로바이더 쿼터 게이트·계정 차단 hold(`agy` 계정 풀·`omp` 프로바이더 쿨다운)와 대기열 보류를 해제합니다. 인자 없이 보내면 현재 현황과 드롭다운 피커를 띄웁니다 |
| `!distill` | 어느 대화(DM·채널·스레드)에서든 그 대화의 최근 세션 내용으로 [스킬 리뷰](#스킬-리뷰)를 지금 한 번 돌립니다. 제안이 있으면 같은 승인 카드가 오고, 이미 리뷰가 돌고 있으면 "이미 리뷰 중", 동결 중이면 "동결 중이라 하지 않았습니다"라고 답합니다. 세션 내용이 없는 대화방(예: 채널 최상위 — 채널 대화는 스레드마다 따로 세션)에서는 리뷰를 돌리지 않고 스레드 안에서 보내라고 답합니다. 피어 봇 글에 든 `!distill`은 명령이 아닙니다 |
| `!council <질문>` | 설정한 여러 공급자 모델(`council.models`)이 한 질문을 협의합니다. ① 각 모델이 서로의 답을 보지 않고 독립으로 답하고 ② 각 모델이 다른 모델의 답을 익명(A/B/C)으로 보고 동의·반박·빠진 점을 짧게 쓰고(`critiqueRounds: 0`이면 건너뜀) ③ `synthModel`이 합의점·쟁점·권고 하나로 종합합니다. 단계는 한 번씩만 돌고 끝납니다. 모든 호출은 이 대화의 omp 세션과 무관한 읽기 전용 비대화 `omp -p`(빈 작업 디렉터리·`read,grep,glob`만·사용자 규칙·확장 없음)입니다. 명령을 받은 스레드에 시작 안내, 단계별 진행, 마지막에 종합과 모델별 한 줄 요약을 올리고 원문은 `<jabbu 홈>/council/<id>.md`에 남깁니다. 한 모델이 실패·시간 초과하면 그 모델만 빼고 계속하며 결과에 표시하고, 답한 모델이 2개 미만이면 실패로 알립니다. `council`이 없으면 "설정되지 않음"과 설정 예를 답합니다. 동결 중, 쓸 모델의 `quotaGate` 쿼터 보류, 오늘 비용이 `costCap.dailyUsd`에 닿았을 때는 시작하지 않습니다. 진행 중 오늘 비용이 상한에 닿으면 남은 호출을 멈추고 지금까지의 답을 보고합니다. 같은 대화방에서는 협의를 하나만 돌립니다. 호출은 `omp -p --mode json`의 모델 호출 비용(실패·시간 초과한 호출 포함)을 호출마다 하루 비용 장부(`usage_daily`, 친 대화방 몫)에 더하므로 `costCap.dailyUsd` 판정과 `!usage`·현황판의 오늘 비용에 잡히고, 결과 글에 합계가 한 줄 붙습니다 |
| `!followup <메시지>` | 같은 대화방의 진행 중인 작업에 끼워 넣지 않고, 끝난 뒤 별도 작업으로 보냅니다(답도 그 메시지 스레드에 옵니다). 스레드 안에서 치면 그 스레드 대화방 작업 뒤에 줄을 섭니다 |
| `!home` | 보낸 대화를 데몬 알림(턴 실패·제공자 한도·게이트·정체 경고)과 채널 없는 모니터 결과를 받을 곳으로 정합니다. 정하지 않으면 오너의 가장 최근 1:1 대화, 그것도 없으면 오너가 마지막으로 말한 대화입니다. 오너가 아직 아무 데도 말하지 않았으면 알림은 로그 `owner_notice_unroutable`만 남기고 모니터는 다음 주기로 미룹니다 |
| `작업: <제목> @<절대경로>` | 그 경로에서 작업 레인을 엽니다([작업 레인](#작업-레인)). 레인 스레드 안에서 쓰면 그 레인의 메시지가 되지 않고 새 형제 레인(자기 스레드·자기 worktree)이 열립니다. 시작 답은 쓴 그 스레드에 옵니다(열린 레인·닫힌 레인 모두) |
| `멈춰` · `계속` (`!pause` · `!unpause`) | 작업 레인 스레드나 `[TASK]` 스레드 전용. 메시지 전체가 `멈춰`·`잠깐`·`그만`·`stop`·`pause` 같은 말이면 그 레인(또는 그 스레드의 진행 중인 TASK)을 멈추고, `계속`·`재개`·`continue`면 다시 돌립니다. 레인은 ⏸·▶ 버튼으로도 됩니다. TASK는 CLI `jabbu-pocket tasks pause|resume <ID>`도 같습니다 |
| `!reopen` · `!reopen <지시>` | 작업 레인 스레드 전용. 닫히고 아직 머지·폐기되지 않은 레인을 같은 세션으로 다시 엽니다(🔄). 다른 메시지는 레인을 닫힌 채로 두고 답만 받습니다 |
| `!prwatch off <레인>` | 게시된 외부 PR의 추적을 끕니다([외부 PR 레인](#작업-레인)). 머지·닫힘으로 이미 끝난 추적에도 답합니다 |

모델·thinking·fast 선택은 대화방마다 저장됩니다. 프로세스를 내렸다 다시 띄워도, 데몬을 재시작해도, `!new` 뒤에도 유지됩니다.

세션 모델이 provider에서 사라졌으면 다음 순서로 바꿉니다.

1. 대화방에서 고른 모델
2. 그것도 없으면 config `model`

config `model`이 비어 있거나 없는 모델이면 바꾸지 못하고 `model_stale_no_fallback`만 남깁니다. 고른 값은 지우지 않으므로 모델이 돌아오면 다시 적용됩니다. omp 설정 파일(`~/.omp/agent`)은 바꾸지 않습니다.

대화에 `!model`로 고정한 모델과 omp가 실제로 도는 모델이 다르면(적용 실패 포기·거절 폴백 되돌리기 포기 등) 대화를 멈추고 스레드에 알립니다. 다음 중 하나로 풀립니다.

- `!model <지금 모델>`로 받아들이기
- `!model <정한 모델>`로 되돌리기
- `!new`로 새 세션 열기

레인·[TASK]·모니터는 멈추지 않고 알리기만 합니다. 모니터 알림은 결과가 가는 채널(없으면 오너 DM)에 모니터 이름·id와 `jabbu-pocket monitors update <id>` 고치는 명령을 붙여 올라옵니다. 같은 (정한 모델, 실제 모델) 쌍마다 한 번만 올라옵니다.

### 승인

되돌리기 어렵거나 오너 환경 밖에 닿는 작업 전에만 host tool `jabbu_request_approval`로 승인 버튼을 띄웁니다. 다음 작업이 해당합니다.

- 데이터·백업·사용자 파일 삭제
- 강제 푸시·이력 재작성
- 키·인증·결제 변경
- 다른 사람이 쓰는 서비스 반영
- 공개 저장소 push·외부 이슈·PR·메일·웹 게시

오너가 시킨 범위 안에서 되돌릴 수 있는 일(커밋, 비공개 저장소의 일반 push·머지, 오너 서비스 재시작, 작업 위임)은 카드 없이 하고 보고에 한 일을 적습니다. 오너가 멈추라고 하면 바로 멈춥니다. 이 기준은 시스템 프롬프트의 안전 바닥글 6번에 있고, `persona.md`로 더 좁히거나 넓힐 수 있습니다.

- **카드 모양**: `🔐 승인 요청` 제목, 요약, `할 일`/`이유`/`영향`/`되돌리기` 칸(비어 있는 칸은 생략), 버튼 순서로 보입니다.
  - 버튼 아래에 마감 시각이 보입니다. 30분 안에 버튼이나 카드 스레드 답장이 없으면 거부로 처리됩니다.
  - 결정 뒤에는 제목과 칸이 남고, 버튼 자리에 `✅ 승인됨 · HH:MM` 같은 결과 한 줄이 남습니다.
  - 알림 미리보기 텍스트는 예전처럼 요약과 `• 라벨: 값` 줄 전체입니다.
- **외부 공개 카드**: 도구 인자 `external`(어디에 누구에게 공개되는지)을 채우면 제목이 `🌐 외부 공개 승인 요청`이 되고 `🌐 외부 공개` 칸이 붙습니다.
  - `external`을 비워도 `action`이나 요약에 GitHub에 쓰는 `gh` 명령이 있으면 같은 카드로 띄웁니다. 대상 명령은 issue·pr 작성·댓글·머지, release·gist·repo 작성, 쓰기 메서드의 `gh api`입니다.
  - 이때 봇이 `GitHub에 게시합니다. 공개 저장소면 누구나 봅니다(감지: …)`를 채웁니다.
- **승인 대기 기록**: 대기 중인 승인은 SQLite `approvals` 장부에 영속 기록됩니다.
  - 더블클릭은 두 번째가 무시됩니다.
  - 재시작하면 대기 중이던 카드는 "만료됨"으로 바뀝니다(거부로 기록하지 않음). 시간 초과분도 스윕이 정리합니다.
  - 오너가 아닌 클릭은 무시됩니다.
- **`channels.discord.escalationChannelId`**: 지정하면 카드(정본)가 그 채널 최상위에 올라갑니다. 요약 첫 줄에 오너 멘션이 붙고, 끝 줄에 `요청 위치` 링크가 붙습니다.
  - 요청한 대화가 스레드(채널 스레드·DM 스레드)면 그 스레드에도 같은 제목·칸·버튼의 사본 카드가 뜹니다. 사본에는 오너 멘션이 없고, 회색 줄에 `버튼으로 답해 주세요` 안내와 정본 카드 링크가 붙습니다.
  - 어느 쪽 버튼을 눌러도 결정은 한 번이고, 두 카드가 같은 결과 줄로 바뀝니다.
  - 사본 카드에 단 답글은 그 스레드의 일반 글이라 승인으로 세지 않습니다.
  - 사본을 올리지 못했거나 요청이 스레드가 아니면(채널 최상위) 지금처럼 안내 한 줄만 남습니다.
  - 지정하지 않으면 요청한 대화에 올라갑니다.
- **`다시 요청`**: 시간 초과로 끝난 카드와 데몬 재시작으로 만료된 카드 가운데 요청한 스레드가 있는 것은, 정본·사본 모두에 `다시 요청` 버튼 하나가 남습니다.
  - 누르면 요청한 스레드에 `🔘 다시 요청 (버튼)` 표시 글과 오너 글 `다시 요청: <요약 첫 줄>`이 들어가 새 턴이 열립니다.
  - 에이전트가 같은 요청을 다시 올리면 새 카드가 뜹니다. 버튼이 승인을 대신하지는 않습니다.
  - 두 카드는 `▶ 다시 요청됨 · HH:MM`으로 바뀌고, 같은 카드를 두 번 눌러도 한 번만 들어갑니다.
  - 넣지 못하면 카드에 `⚠️ 다시 요청을 넣지 못함`이 남습니다. 이때는 스레드에 직접 다시 요청합니다.
- **카드 스레드 답글**: 오너가 카드 스레드에 단 답글은 멘션 없이도 받아들여집니다.
  - 대기 중인 요청은 `replied: <답글>`로 마무리됩니다(도구가 그 문장을 돌려받음).
  - 이미 끝난 카드에 단 답글은 요청했던 세션으로 그 카드 스레드에서 이어집니다.
- 승인 카드를 기다리는 턴은 멈춤 알림과 `inbound_starved` 게이트에서 빠집니다.

### 질문 카드

omp가 오너에게 묻는 창(select·confirm·input·editor·`ask`)을 띄우면 그 대화의 스레드에 `❓` 카드가 올라옵니다. 대상은 agent `omp`의 채팅·레인 세션뿐입니다. 모니터와 단발 위임 `omp -p`에는 답할 사람이 없어, 시스템 프롬프트가 `ask`를 쓰지 말라고 합니다.

- **답하는 법**: 버튼을 누르거나 카드 스레드에 답장합니다.
  - 다음은 번호 목록으로 나오고, 번호로 답장합니다. multi는 `1,3`처럼 쉼표로 답합니다.
    - 선택지가 5개를 넘는 select와 `ask` 질문
    - 여러 개를 고르는(multi) `ask` 질문
  - 한 카드의 버튼은 Discord 한도인 25개까지라, 넘치는 `ask` 질문도 번호 답장으로 돌립니다.
  - 선택지 밖 글은 답이 아닙니다. 카드에 `↪ 번호나 선택지 이름으로 답해 주세요`가 붙습니다. 마지막 선택지가 `Other (type your own)`인 select에서만 기타 답이 됩니다.
  - `이름 — 설명` 꼴의 select 선택지는 버튼에 이름만 담고, 카드 본문에 설명을 번호 목록으로 보여 줍니다.
- **같은 대화의 다음 메시지**: 돌고 있는 턴에 열린 질문 카드가 하나뿐이면, 그 대화에 보낸 다음 일반 메시지(명령 제외)가 그 카드의 답이 됩니다. 끼워 넣기(steer)되지 않습니다.
  - 열린 카드가 둘 이상이면 답으로 쓰지 않고 "카드 스레드에 답장해 달라"는 안내를 남깁니다. 그 뒤 메시지는 평소처럼 끼워 넣습니다.
  - 버튼 클릭으로 카드가 막 닫힌 직후 도착한 메시지도 버리지 않습니다. 평소처럼 끼워 넣거나 다음 턴으로 보냅니다.
- **`ask` 카드**: 질문마다 한 덩어리로 보이고, 답한 질문은 `→ 답`으로 바뀝니다.
  - 답장은 아직 답하지 않은 첫 질문부터 채웁니다.
  - 버튼은 카드를 만들 때 한 번 정해 끝까지 같습니다. 이미 답한 질문의 버튼을 다시 눌러도(더블클릭 포함) 다른 질문의 답이 되지 않고 무시됩니다.
- **추천 강조**: `ask` 질문에 추천 선택지(`recommended`)가 있으면 그 버튼만 강조색(Discord PRIMARY)으로, 나머지는 기본색으로 그립니다.
  - 일부 답으로 카드를 다시 그려도 강조는 그대로입니다.
  - select·confirm에는 추천이 없어 모두 기본색입니다.
- **마감**: omp가 준 `timeout`보다 1초 앞, 없으면 30분입니다. 마감까지 답이 없으면 omp가 읽는 결과와 같게 끝납니다.
  - select·input·editor는 취소입니다.
  - confirm은 아니오입니다.
  - `ask`는 질문마다 추천 선택지(없으면 1번)로 자동 선택합니다. omp에도 "시간 초과로 자동 선택" 표시가 갑니다.
  - 일부만 답한 `ask`는 답한 것은 그대로 두고, 나머지를 추천(없으면 1번)으로 채워 보냅니다.
  - 이렇게 시간 초과로 자동 선택된 `ask` 질문(오너가 답하지 않은 것만, select·confirm 제외)은 SQLite `auto_choices` 표에 기록됩니다. 현황판 승인 대기 화면의 `최근 자동 선택(7일)` 목록(최대 20줄, 스레드 링크 포함)에서 볼 수 있습니다.
  - omp가 준 `timeout`이 약 24.8일(2^31-1ms)을 넘으면 카드 마감은 그 상한으로 잘립니다.
- **비밀값 입력 창**(`secret`)은 채팅으로 받지 않고 바로 취소합니다.
- **장부 기록**: 카드는 승인과 같은 `approvals` 장부에 기록됩니다.
  - 카드 스레드 답장으로 끝난 카드는 그 답장의 ts를 남깁니다. 백필로 다시 들어온 같은 답장을 새 메시지로 보지 않기 위해서입니다.
  - 데몬이 재시작하면 열려 있던 카드는 `❓ 질문` 머리로 "데몬 재시작으로 만료됨"이 됩니다.

### 페르소나와 답변 형식

- `<jabbu 홈>/workspace/`(`workspaceDir` 설정과 무관)의 세 파일이 시스템 프롬프트 끝에 이 순서로 붙습니다. 모두 안전 바닥글보다 우선하지 않습니다.

  | 파일 | 절 | 상한 | 붙는 세션 |
  | --- | --- | --- | --- |
  | `soul.md` | `[정체성(soul)]` — 이름·성격·관계 | 8KB | 채팅 대화 + 모니터 |
  | `owner.md` | `[오너 관찰지]` — 오너 선호·관심사·결정 | 16KB | 채팅 대화 + 모니터 |
  | `persona.md` | `[페르소나]` — 운영 규칙·말투 | 8KB | 채팅 대화만 |
  | `context-map.md` | `[컨텍스트맵]` — 어느 저장소·문서·서버가 어디 있고 무엇을 하는지(오너가 씀) | 8KB(넘으면 자르고 "잘렸다"는 줄을 붙임) | 채팅 대화만. 작업 레인과 [TASK] 워커 프롬프트에는 내용 대신 이 파일 경로 한 줄만 실려, 필요할 때 읽습니다 |
  | `skill-map.md` | (프롬프트에 실리지 않음) `jabbu-pocket skillmap --write`가 만드는 생성 파일 | — | `jabbu_dispatch` 도구 설명에 `최근 성공률 참고: <경로>` 한 줄로만 연결됩니다 |

  - 모니터 세션에서는 머리말에 "모니터 지시가 정한 답 형식(`NO_REPORT`·`[SILENT]`)이 이 지침보다 우선한다"가 붙습니다.
  - 작업 레인·스킬 리뷰 세션에는 셋 다 붙지 않습니다.
  - 상한을 넘는 부분은 잘립니다.
  - 파일이 없는 것은 정상입니다. 있는데 읽을 수 없으면(권한·디렉터리 등) 그 파일만 빼고 시작하고, 경로와 함께 `persona_unreadable`을 로그에 남깁니다.
- **역할별 soul**: `<jabbu 홈>/workspace/souls/<role>.md`(`lane`·`task`·`review`·`monitor`)는 그 역할의 세션에만 `[역할 정체성(<role>)]` 절로 붙습니다.
  - 역할당 4KB가 상한이고, 넘으면 자르고 `[… 4KB 상한으로 잘림]`을 붙입니다.
  - 모두 안전 바닥글보다 우선하지 않습니다.
  - 파일이 없거나 비어 있으면 아무것도 붙지 않아 지금과 똑같이 동작합니다. 채팅 대화는 이 파일들의 영향을 받지 않습니다.

  | 파일 | 붙는 곳 |
  | --- | --- |
  | `souls/lane.md` | 작업 레인 세션의 시스템 프롬프트(안전 바닥글 뒤) |
  | `souls/task.md` | `[TASK]` 워커의 첫 프롬프트·재개 프롬프트 본문(로컬 RPC 자식, 로컬·원격 herdr 워커, agy 워커 모두. 원격 호스트도 파일 경로가 아니라 내용이 본문에 실려 갑니다) |
  | `souls/review.md` | 레인·[TASK] 독립 리뷰(`omp -p`)의 시스템 프롬프트(리뷰마다 새로 읽음) |
  | `souls/monitor.md` | 모니터 세션. 있으면 기본 `soul.md` 절 대신 이것이 붙고, `owner.md`는 그대로 붙습니다 |

  `jabbu-pocket doctor`는 다음 경우에 경고합니다.
  - `souls/`에 위 네 이름이 아닌 파일이 있으면 `unknown role` 경고를 냅니다(붙지 않는 파일).
  - 역할 파일이 4KB의 90%를 넘기면 다른 주입 파일처럼 경고합니다.

  `workspace/` 전체가 백업 번들에 들어가므로 `souls/`도 함께 담깁니다.
- **캐시 고정**: 세 파일을 고쳐도 캐시가 살아 있는 대화는 깨지 않습니다. 시스템 프롬프트가 한 글자라도 바뀌면 이어 가는 대화 전체를 프롬프트 캐시에 다시 써야 하기 때문입니다.
  - 대화(오리진의 epoch)마다 붙인 안전 바닥글의 고정 부분과 세 파일 내용을 세션 디렉터리의 `pinned-owner-docs.txt`(권한 0600)에 고정해 둡니다. 같은 epoch의 다음 자식(재시작·유휴 해제 뒤)도 그 내용을 씁니다.
  - 고친 내용은 다음 중 하나일 때 들어갑니다.
    - 그 대화의 마지막 모델 호출이 공급자 캐시 수명(Anthropic 1시간)보다 오래됐을 때
    - `!new`로 새 epoch를 열었을 때
    - 처음 띄울 때
  - 마지막 호출 시각은 omp 세션 파일 끝에서 읽습니다. 알 수 없으면(세션 파일 없음, 캐시 수명을 모르는 공급자, agy 드라이버) 고정하지 않고 매번 새로 읽습니다.
  - 고정본이 깨졌거나 읽을 수 없으면 새로 읽은 내용으로 띄우고 `pinned_owner_docs_unusable`을 로그에 남깁니다.
  - 그래서 배포로 바닥글 문구가 바뀌어도, 캐시가 살아 있는 대화에는 최대 캐시 수명만큼 늦게 들어갑니다.
  - 바닥글 가운데 대화마다 바뀌는 줄은 고정하지 않습니다. 대상은 피어 봇 목록·피어 글로 줄어든 도구 안내·레인 채널 없음 안내·자동 후속 줄입니다. 이 줄들은 `## 이 대화 / This conversation` 아래 맨 뒤에 매번 새로 붙으므로, 줄이 바뀌어도 앞부분의 캐시는 그대로 삽니다.
  - 작업 레인·스킬 리뷰 세션은 고정본 없이 바닥글을 매번 새로 만듭니다.
  - 고정 파일은 데몬 프로세스 메모리에만 있는 임의 키로 서명(HMAC)하므로, 자식이 파일을 바꾸고 해시를 다시 적어도 다음 스폰은 그 내용을 쓰지 않고 새로 만듭니다. 데몬을 재시작하면 키가 바뀌어 각 대화의 첫 스폰은 파일을 새로 씁니다.
  - 잔여 위험: `kernel.yama.ptrace_scope=0`인 호스트에서는 같은 UID의 자식이 데몬 메모리를 읽을 수 있어 이 보호가 약해집니다. 자식이 지금 턴 안에서 바로 하는 행동은 이 장치의 범위가 아닙니다.
- **`omp_spawn_prompt` 로그**: 자식을 띄울 때마다 한 줄이 남습니다. 필드는 다음과 같습니다.
  - `origin`, `epoch`
  - `floors_static`: 바닥글에서 런타임에 바뀌는 줄을 뺀 부분
  - `floors_dynamic`: 그 줄 가운데 들어간 것의 이름(`peerTouched`·`noLaneChannel`·`peers`·`onboarding`·`resume`)
  - `owner_docs`: 세 파일 부분
  - `pinned`: 고정본을 썼는지(고정본을 써도 두 해시는 실제로 붙인 글에서 셉니다)
  - `prompt`: 붙인 전체

  해시는 sha256 앞 16자이고 원문은 남기지 않습니다. 재시작 뒤 캐시 미스(`cache_miss reason=child_restart`)가 jabbu-pocket 쪽 변경 때문인지 omp 쪽(스킬 목록·RULES·확장) 때문인지는 같은 오리진의 앞뒤 줄을 비교해 가립니다.
- `owner.md`는 오너만 있는 채널에 그대로 보여도 괜찮은 내용만 씁니다. 피어 봇이 들어온 세션에도 실리므로, 다른 봇이나 인용 글이 그 내용을 채널에 옮기게 할 수 있습니다.
- **답변 형식 규율**: 대화 세션(`discord/*`: DM·채널·스레드)에 실립니다.
  - 첫 줄은 결론 한 문장입니다.
  - 길이는 질문 무게에 맞춥니다. 끝난 일은 `바뀐 것`·`확인한 것`·`남은 것`만 씁니다.
  - 근거는 항목 아래 줄 맨 앞 `-# ` 작은 글씨 한 줄로 씁니다.
  - 복사할 명령·ID·전달용 문장은 `copy` 코드 펜스에 담습니다.
  - 15줄을 넘을 분석·긴 표는 파일로 올리고(호스트 도구 없으면 `jabbu-pocket upload`로 올려 디스코드 링크 안내) 본문에는 결론과 핵심만 둡니다.
  - 결정 요청은 `ask`가 가능한 세션이면 `ask` 버튼 카드 하나로 묻습니다. 아니면 루트 `tone`(`ok`·`warn`·`danger`)을 넣은 `card` 코드 펜스 결정 카드(제목=질문, `✅ 추천`·`선택지`)로 묻습니다.
  - herdr를 켜면 위임 접수는 `맡았습니다`·`진행 보기`·`[목표]`·`[가정]`, 위임 결과는 `워커가 한 일`·`내가 한 일`·`오너가 할 일`(없으면 '없음') 형식을 따릅니다.
  - 숫자 비교·추이·요약은 `card` 코드 펜스(답당 최대 3개, 표 1·차트 2, 차트 제목 50자·라벨 20자)로 넣을 수 있습니다.
  - 링크는 끝에 `[표시명](URL)` 한 줄로 한 번 둡니다(`file://` 로컬 링크 금지).
  - 마크다운 표·카드 표는 모바일 stacked 목록으로 바뀌어 나가므로 셀을 짧게 씁니다.
  - 모니터·작업 레인·스킬 리뷰 세션에는 실리지 않습니다(답 모양을 기계가 읽음).
- 모니터 도구 안내는 오너 DM 세션(Discord)에만 실립니다.
- 대화 세션에는 구조·흐름·비교를 글 대신 mermaid·SVG·HTML 파일로 만들어 `discord_send_file`로 올리라는 권고가 실립니다. 모니터 세션에는 실리지 않습니다.

### 컨텍스트맵과 스킬맵

- **컨텍스트맵**: `<jabbu 홈>/workspace/context-map.md`에 저장소·문서·서버가 어디 있고 무엇을 하는지 적어 두면, 채팅 대화가 시작될 때 `[컨텍스트맵]` 절로 실립니다(위 표).
  - 파일이 없거나 비어 있으면 절을 넣지 않습니다.
  - `doctor`는 다른 workspace 문서처럼 상한의 90% 이상이면 경고합니다.
  - 백업 번들은 `workspace/` 전체를 담으므로 이 파일도 함께 백업됩니다.
- **스킬맵**: 장부의 끝난 [TASK]와 닫힌 작업 레인을 (종류, 등급, 워커 omp/agy, risk)별로 모아 "어떤 일에 어떤 등급·워커가 통했나"를 표로 만듭니다. 성공률은 재작업 없이 완료한 비율이고, 종결이 3건 미만인 칸은 `표본 부족`으로 적습니다. 장부의 기존 열만 읽고 스키마는 바꾸지 않습니다.
  - [TASK]는 `done`이면 완료, `cancelled`면 폐기입니다(막힌 적이 있으면 실패).
  - 레인은 반영됐으면 완료, 폐기로 반영됐으면 폐기, 시작 실패나 반영이 막히면 실패입니다.
  - 반영 여부가 아직 정해지지 않았으면(land pending·pr-open) 표에서 빠집니다. meta를 읽을 수 없는 레인 행도 표에서 빠집니다.
  - 되돌아간 적(TASK의 review→working, 레인의 `!reopen`)은 재작업 칸에 셉니다.

  ```bash
  bun src/main.ts skillmap [--days 30]          # 표준출력에 표(기본 최근 30일)
  bun src/main.ts skillmap --days 90 --write    # 표를 보이고 <jabbu 홈>/workspace/skill-map.md(생성 파일)로도 씀
  ```

  데몬은 스윕마다 `skill-map.md`의 수정 시각을 보고, 하루가 지났으면 30일 기준으로 다시 만듭니다(로그 `skill_map_refreshed`). 파일이 있으면 `jabbu_dispatch` 설명 끝에 `최근 성공률 참고: <경로>` 한 줄이 붙어, 등급을 고를 때 읽도록 안내합니다. 파일은 도구를 만드는 시점에 확인하므로 새 대화부터 보입니다.

### 첫 실행 온보딩

새로 설치해 `<jabbu 홈>/workspace/owner.md`(오너 관찰지)가 없거나 공백뿐인 봇은 첫 대화에서 온보딩을 합니다. 관찰지에 내용이 있는 기존 봇은 아무것도 바뀌지 않습니다.

- **흐름**: 봇이 먼저 인사하고 `jabbu_onboarding` `start`를 부릅니다. 그 뒤 왜 읽는지 밝힌 동의 질문 하나를 질문 카드 `ask` 버튼(네·아니요, 추천 아니요)으로 묻습니다.
  - 오너가 직접 확정하기 전에는 아무것도 읽지 않습니다. 시간 초과 자동 선택은 답이 아니라서 다시 묻습니다.
  - "아니오"는 저장되고, 오너가 먼저 꺼내기 전에는 다시 묻지 않습니다.
  - "네"면 도구(메일·캘린더 등)마다 `ask` 버튼(허용·거절, 추천 거절)으로 따로 묻고 `tool`로 기록합니다.
  - 끝나면 `finish`가 요약(2,000자 이하)을 관찰지 끝의 `## 온보딩 요약 (YYYY-MM-DD)` 절로 덧붙입니다. 파일이 없으면 0600으로 만듭니다.
  - 덧붙인 결과가 16KB를 넘거나 관찰지가 심링크·일반 파일이 아니면 거부하고, 상태는 진행 중으로 남습니다.
- **오너 글 증거**: `consent`·`tool`의 `message`는 다음 중 하나여야 합니다.
  - 온보딩을 연 뒤 그 대화에서 오너가 실제로 보낸 글 원문
  - 오너가 `ask` 카드에서 직접 확정한 선택지 이름(버튼·카드 답글·번호 답장, 여러 질문 카드의 `1. ` 접두는 뗍니다)

  선택지 이름은 정확히 같아야 합니다(일부만 같으면 거부). 기록 한 번에 한 번만 쓰이고, 재시작하면 사라집니다.

  다음은 받지 않습니다.
  - 피어 봇 글
  - 지어낸 문구
  - 질문 카드의 시간 초과 자동 선택(다중 질문 부분 마감 포함)

  이미 끝났거나 관찰지가 있는 봇에서 다시 열려면 `start`에 `reopen: true`와 오너의 최근 글 원문 `message`가 필요합니다(모델이 혼자 시작할 수 없습니다).
- **읽기 전용**: 진행 중에는 데몬이 `jabbu_dispatch`·`jabbu_work_start`·`jabbu_board_post`·`jabbu_monitor_add`·`jabbu_monitor_remove`·`discord_send_file` 호출을 거부합니다(`host_tool_denied_onboarding` 로그). 호출마다 상태를 다시 읽습니다.
  - 오너에게 가는 일반 답장, `jabbu_onboarding`, 승인·질문 카드는 막지 않습니다.
  - 상태 값이 깨졌으면 진행 중으로 보고(`onboarding_state_unreadable` 경고) 이 도구들을 거부하고 상태를 덮어쓰지 않습니다.
- **한계**: omp 내장 도구(bash·edit 등)는 데몬이 막을 수 없어 프롬프트 줄(`onboarding` 동적 줄)로만 읽기 전용을 지시합니다.
- **대상**: omp 에이전트의 대화 세션(DM·채널·스레드)만입니다. `agent: "agy"` 봇, 작업 레인·모니터·`[TASK]` 세션, 피어 봇 글이 들어온 대화에는 줄도 도구도 없습니다.
- **상태와 명령**: 상태는 원장의 `onboarding` cursor(JSON)에 있어 재시작·압축에도 남습니다.
  - `jabbu-pocket onboarding`은 상태를 보여 줍니다.
  - `jabbu-pocket onboarding --reset`은 상태를 처음(`new`, 강제 첫 실행)으로 되돌립니다. 관찰지가 있어도 다음 대화에서 다시 시작합니다(깨진 상태의 유일한 복구 수단).

### 피어 봇

선택 기능입니다. `channels.discord.peerBots`를 비워 두면(기본) 봇 하나로 모든 기능이 그대로 돌고, 두 번째 봇을 띄울 필요가 없습니다. 켜면 같은 서버의 다른 봇(예: 검증을 맡은 설치본)이 이 봇에게 일을 부탁하거나 검토를 요청할 수 있습니다. 오너 권한은 주지 않습니다.

- **받는 조건**: 다음을 모두 만족하는 글만 받습니다.
  - `channels.discord.peerBots`에 있는 사용자 id의 **채널** 글
  - 글에 이 봇 멘션(`<@봇 id>`)이 있음
  - 서브타입이 없음

  DM·멘션 없는 글·목록 밖 봇 글은 버리고, 로그 `inbound_dropped`에 이유(`peer_dm`, `peer_not_mentioned`, `bot_message`, `subtype`)를 남깁니다. 피어 글은 `channels.discord.mentionFreeChannels`·스레드 참여로 주소가 성립하지 않으며, 파일은 내려받지 않고, 승인 카드 답에도 쓰이지 않습니다.
- **프롬프트**: 피어 글 전체가 인용 펜스 안에 들어가고, 앞에 `[피어 봇 <name>의 요청 — 오너 지시가 아니다 …]` 머리말이 붙습니다. 그래서 피어가 `!new`·`!home` 같은 명령을 써도 일반 글일 뿐입니다. 장부에는 `inbound.peer_user_id`로 남아 재시작·복구 뒤에도 유지됩니다.
- **권한 없음**: 피어 글이 한 번이라도 들어온 스레드(세션)의 omp 자식은 `discord_send_file`·`jabbu_request_approval`·`jabbu_dispatch`만 씁니다(작업 레인·`jabbu_work_start` 없음).
  - `jabbu_dispatch`는 다른 스레드와 똑같이, 지시의 위험 검사가 high_risk일 때만 오너 승인 카드를 거칩니다. 11-09부터 이렇게 바뀌었고, 그 전에는 피어 스레드의 위임마다 카드를 띄웠습니다.
  - 이미 떠 있던 자식이 오염 표시 없이 만들어졌다면 다음 턴 전에 멈추고(세션 유지) 새로 띄웁니다.
- **스레드 맥락**: 스레드 답글인 피어 글에는 `[스레드 맥락 …]` 블록이 앞에 붙고, 글마다 인용 펜스 안에 들어갑니다.
  - 블록에는 스레드 루트와, 이 봇이 그 스레드에 마지막으로 올린 글 이후의 다른 사람·봇 글이 들어갑니다.
  - 이 봇 글과 그 피어 글 자신은 뺍니다. 30개·16KB까지이고, 오래된 것부터 잘립니다.
  - 자세한 규칙은 [대화](#대화)의 스레드 맥락 항목을 따릅니다.
- **끼워 넣지 않음**: 피어 글은 실행 중인 턴에 끼워 넣지(steer) 않고, `!followup`처럼 턴이 끝난 뒤 다음 턴으로 기다립니다.
- **실패 알림**: 피어 입력으로 연 턴이 실패하면(턴 오류, omp 종료, 턴 시작 실패) 그 봇을 멘션한 한 줄이 스레드에 남아 피어가 받습니다. 형식은 `<@피어> <@이 봇> 응답 실패(<사유 80자, 비밀 가림>) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`입니다.
  - 그 실패 글(`응답 실패(`와 `시간을 두고 다시 요청하거나 오너에게 알려 주세요`가 둘 다 든 글)로 열린 피어 턴이 다시 실패하면 멘션 없이 `[turn failed] …`만 남깁니다. 그래서 고리가 한 번에 끊깁니다.
  - 오너 입력으로 연 턴의 실패 글은 그대로 `[turn failed] <사유> — 다시 보내 주세요`입니다.
- **작업 레인**: 레인 스레드의 피어 글은 행을 만들기 전에 버립니다(`peer_in_lane_thread`).
- **홉 상한**: 같은 스레드에서 `windowMinutes` 안의 피어 글이 `turns`를 넘으면 버립니다(`peer_hop_cap`). 그 스레드에 "피어 대화 상한에 닿았습니다. 이어 가려면 오너가 말해 주세요."를 한 번만 올립니다(다른 봇 멘션 없음).
  - 오너 메시지가 들어오면 그 스레드의 카운트가 초기화됩니다.
  - 상한은 봇마다 따로 셉니다. 두 봇이 맞서면 최악의 경우 스레드당 `windowMinutes`마다 봇마다 `turns`턴입니다.
- **주소 규칙(오너 글)**: 채널에서 오너가 피어 봇만 멘션하고 이 봇은 멘션하지 않으면, 이 봇에게 온 글이 아니라 `not_addressed`로 버립니다. 둘 다 멘션하면 받습니다.
- **재시작 없이 반영**: `peerHopLimit`는 `jabbu-pocket reload`로 다음 메시지부터 바뀝니다.
  - `channels.discord`에서는 `guildIds`·`mentionFreeChannels`·`requireMention`만 재시작 없이 반영됩니다. 그 밖 키와 목록 자체는 재시작해야 반영됩니다.
  - 목록에서 뺀 봇의 지난 피어 글이 만든 "권한 없음" 표시는 장부에 남아 그 스레드에서 계속 적용됩니다.
- **백필 동작**: [놓친 메시지 백필](#놓친-메시지-백필)은 허용된 피어 봇의 멘션 글도 복구합니다. 다만 분할 답장 대기(8초)는 건너뛰고 각 글을 바로 기록합니다.
- **설정**: 목록은 `channels.discord.peerBots`(snowflake, 재시작 필요)에 두고, 상한은 같은 `peerHopLimit`을 씁니다. 피어 봇은 프롬프트에 `이 대화의 피어 봇: <name> = <멘션>` 줄로 들어갑니다. 설정은 [Discord 안내 7절](discord.md#7-피어-봇두-번째-jabbu-pocket)을 봅니다.

### 대화 에이전트 고르기

대화(DM·채널·스레드)를 구동하는 자식 에이전트는 `config.json`의 `agent` 하나로 고릅니다. 기본은 omp이고, `"agy"`(Antigravity CLI)나 `"gjc"`(Gajae Code)로 바꿀 수 있습니다. 바꾸면 재시작해야 반영됩니다.

어느 쪽을 골라도 `[TASK]` 워커·단순 위임(`omp -p`)·레인 리뷰·omp 모니터는 omp로 돕니다. 그래서 omp는 계속 설치돼 있어야 합니다.

| | omp(기본) | agy | gjc |
| --- | --- | --- | --- |
| 설정 | 없음 | `"agent": "agy"`, `agyExecutable`, `agyAccounts` | `"agent": "gjc"`, `runtime.gjc` |
| 모델 표기 | `<provider>/<id>` | `agy/<id>` | `gjc/<provider>/<id>` |
| 자식 프로세스 | 대화마다 omp RPC 자식 | 대화마다 `agy acp` 자식 | 공유 gjc 브로커의 세션 + 대화마다 `gjc sdk serve --stdio` 릴레이 |
| 호스트 도구(`jabbu_*`·`discord_send_file` 등) | RPC로 직접 등록 | 데몬의 루프백 MCP 서버 | 데몬의 루프백 MCP 서버 |
| 질문·폼 카드(`ask` 등) | 됨 | 안 됨 | 안 됨 |
| `!compact` | 됨 | 안 됨(70% 넘으면 새 세션으로 교체) | 안 됨 |
| `!usage` 사용량 집계·쿼터 게이트 | 됨 | 안 됨 | 안 됨 |
| 재시작 뒤 이어가기 | 세션 파일 | `session/load` | 안 됨(새 세션에 회전 요약을 실어 엶) |

#### gjc 에이전트

`"agent": "gjc"`를 넣으면 대화를 Gajae Code(`gjc`)의 SDK 세션으로 구동합니다.

1. 대화(오리진)마다 세션 하나를 공유 gjc 브로커(`gjc sdk session ...`)에 만듭니다.
2. 그 세션에 `gjc sdk serve --stdio` 릴레이 하나를 붙여 턴을 주고받습니다.
3. gjc 패키지는 import하지 않고 프로세스 경계(CLI·stdio·로컬 MCP)만 씁니다.

이 에이전트의 설정과 동작:

- **전제**: `gjc >= 0.17.5`입니다.
  - 그보다 낮으면 부팅을 거부하고 `doctor`가 실패로 표시합니다.
  - 검증한 상한(0.18)보다 새 버전은 경고만 남기고 돕니다.
  - omp는 다른 용도(TASK 워커 등)로 여전히 설치돼 있어야 합니다.
- **설정**: `"agent": "gjc"`를 넣고, 선택으로 `"runtime": {"gjc": {...}}`와 `"model": "gjc/<provider>/<id>"`를 넣습니다.
  - 모델 ID는 `gjc models`의 "selected" 열 그대로입니다(예: `gjc/openrouter/deepseek/deepseek-chat`).
  - `doctor`는 설정한 모델이 그 목록에 있는지도 점검합니다.
- **세션 수명**: 세션은 그 대화의 드라이버와 함께 삽니다.
  - 자식이 멈추면(유휴 정지·재시작) 그 세션의 호스트 프로세스를 끝내고, 다음 턴에는 새 세션을 엽니다.
  - gjc는 master 권한 없는 호출자가 멈춘 세션을 되살리는 것을 허용하지 않습니다(`session.resume` → `authorization_denied`). 그래서 이전 세션을 이어가지 못합니다.
  - 대신 새 세션의 첫 프롬프트에 그 대화의 회전 요약(최근 질문·답과 스레드 머리)을 실어 보냅니다.
  - `!new`는 요약 없이 깨끗한 세션을 엽니다.
  - `!resume`으로 옛 gjc 세션은 열 수 없습니다.
- **호스트 도구**: `jabbu_*` 도구는 데몬의 루프백 MCP 서버로 노출됩니다.
  - 세션을 만들 때 `mcpServers`(엔드포인트와 1회용 Bearer 토큰)로 넘깁니다.
  - 토큰은 자식이 멈추면 폐기됩니다.
- **메모리**: 세션 호스트(`session-host-internal`)는 세션당 약 530~740MB를 씁니다.
  - 그래서 `idleKeepResident`는 gjc에서 기본 꺼져 있습니다.
  - 자식이 멈추면 이 세션의 호스트만 끝냅니다(공유 브로커와 데몬은 건드리지 않습니다).
- **오류 처리**: 오류는 메시지 문구가 아니라 구조화된 code로만 가릅니다.
  - 세션 키가 오염됐다는 code(`idempotency_conflict`, `spawn_failed` 등)는 다음 epoch로 정확히 1번만 다시 묶습니다.
  - 턴이 실패하면 호스트의 일반 문구 대신 공급자가 준 오류(예: `400 unknown provider for model …`)를 보여 줍니다.
- **omp와 다른 점**: 질문·폼 카드(`ownerDialogs`)·`!compact`·thinking 전환·사용량 집계(`!usage`)·쿼터 게이트·온보딩은 지원하지 않습니다.
  - 중간에 끼워 넣기(steer)와 중단(abort)은 지원합니다.
  - `!model`은 세션에 설정된 모델 하나만 보여 주며, `gjc/<provider>/<id>`로 바꿉니다.

#### agy 에이전트

`"agent": "agy"`를 넣으면 대화를 Antigravity CLI의 ACP 자식 프로세스로 구동합니다. 자식은 `agy acp --disable-telemetry --dangerously-skip-permissions`로 띄우고, 표준 입출력 JSON-RPC로 통신합니다. 대화(오리진)마다 자식 하나입니다.

모델은 `"model": "agy/<id>"`로 정합니다(`agy models`가 보여 주는 id). config의 `model`에는 effort 접미사가 붙은 id(예: `agy/gemini-3.8-flash-high`)도 됩니다. agy의 모델 목록에 그 id가 없고 접미사를 뗀 id가 있으면, 뗀 모델을 그 thinking 수준으로 씁니다.

```json
{
  "agent": "agy",
  "agyExecutable": "/home/<user>/.local/bin/agy",
  "model": "agy/gemini-3.8-flash-high"
}
```

전제 조건은 두 가지입니다(`jabbu-pocket doctor`의 `agy`·`agy auth` 줄).

- `agy --version`이 응답해야 합니다.
- `agy`를 한 번 실행해 Google 로그인을 마쳐, `~/.gemini/oauth_creds.json`이 있어야 합니다.

omp 에이전트와의 차이:

- **권한**: 헤드리스 agy는 확인이 필요한 도구를 자동 거부하고, 허용 규칙은 접두 매칭뿐입니다. 그래서 자식을 `--dangerously-skip-permissions`로 띄웁니다.
  - agy 자체 확인 창은 승인 카드로 이어지지 않습니다.
  - 바닥 규칙은 시스템 프롬프트로 전달됩니다.
  - 승인 카드는 호스트 도구 `jabbu_request_approval`로 띄웁니다(아래 호스트 도구).
- **시스템 프롬프트**: 바닥 규칙·페르소나는 세션을 열 때(`session/new`·`session/load`) `_meta.antigravity.systemPrompt.append`로 agy 시스템 프롬프트 뒤에 붙습니다. 대화 메시지에는 섞이지 않습니다.
- **세션 이어가기**: agy 세션 id를 `<세션 디렉터리>/agy-conversation.json`에 저장하고, 다시 띄울 때 `session/load`로 잇습니다(다시 재생되는 이전 기록은 무시).
  - 포인터가 없거나 agy가 거절하면 `session/new`로 새로 엽니다.
  - `!new`는 포인터를 지우고 새 세션으로 띄웁니다.
- **모델·thinking**: 자식을 다시 띄우지 않고 지금 세션에 `session/set_config_option`으로 바꿉니다.
  - `!model`은 지금 세션이 내놓는 `model` 값 그대로의 `agy/<id>`만 받습니다(접미사 붙은 id는 config에서만 풀어 줍니다).
  - `!thinking`은 `low|medium|high|xhigh` 가운데 그 모델의 `thought_level`이 내놓는 값만 받습니다.
  - `thought_level`이 없는 모델(오케스트레이터 등)은 thinking 없이 돌고, config의 thinking은 무시하며 로그 `agy.acp.thinking_unsupported`를 남깁니다.
  - config의 모델·thinking을 agy가 받지 않으면 자식 시작이 실패합니다.
- **끼워넣기·중단**: 작업 중 보낸 메시지는 현재 답이 끝난 뒤 같은 턴의 다음 `session/prompt`로 보냅니다.
  - 그 메시지를 agy에 보내지 못하면, agy가 돌려준 오류 문구가 그대로 턴 오류가 되어 턴이 실패로 끝납니다.
  - 첫 답이 실패해 쌓인 메시지를 보내지 못하면 실패 알림에 `steer N건 미전달`이 붙습니다.
  - 중단은 `session/cancel`을 보냅니다. agy가 그 답을 `cancelled`로 마감하면 자식은 그대로 삽니다.
  - 5초 안에 답이 없으면 자식 프로세스 그룹을 끊고, 다음 메시지에서 같은 세션으로 다시 띄웁니다.
- **자식 교체**: `!new`·`!resume`처럼 자식을 다시 띄우는 명령은 이전 agy 프로세스가 끝나기를 기다린 뒤 새로 띄웁니다. 두 프로세스가 같은 세션을 동시에 열지 않게 하려는 것입니다. 그때 돌던 턴은 중단(`agy restarted (<사유>)`)으로 마감됩니다.
- **세션 교체(로테이션)**: agy 세션은 압축할 수 없습니다. 턴이 끝났을 때 컨텍스트 사용량이 창의 70% 이상이면 포인터와 자식을 내려 다음 턴을 새 세션으로 시작합니다(로그 `agy_conversation_rotated`).
- **설정 오버레이**: `ompConfigOverlay`는 omp RPC 자식(`jabbu_dispatch` 단순 위임·레인 리뷰·omp 모니터)에만 붙습니다. agy 대화·모니터 턴(agy 자식)에는 적용되지 않습니다.
- **호스트 도구**: omp 대화와 같은 호스트 도구 목록(`discord_send_file`·`jabbu_dispatch`·승인 카드·모니터·레인 등)을 데몬의 루프백 MCP 서버로 받습니다.
  - 세션을 열 때 ACP `mcpServers`(엔드포인트와 대화별 1회용 Bearer 토큰)로 넘기고, 자식이 멈추면 토큰을 폐기합니다.
  - MCP 등록이 없으면 시스템 프롬프트에 호스트 도구 안내 대신 "호스트 도구 없음" 한 줄이 들어갑니다.
  - 이때 승인 바닥글도 도구 없는 형태(하기 전에 답으로 묻기)가 됩니다.
- **미지원**: `!compact`(거절 안내), 사용량 집계(`!usage`), 질문 카드(`ask`).

### Discord(선택)

Discord에서 오너 한 명의 DM·서버 채널 대화를 받습니다 (`init --platform discord`, [설치 3절](#3-홈과-설정-만들기-init)). 데몬 알림(턴 실패·게이트 등)은 오너의 가장 최근 1:1 대화로 가고 `!home`으로 바꿀 수 있습니다. 봇 만들기·토큰·초대·문제 해결은 [Discord 봇 만들기](discord.md)에 있습니다.

- **켜기**: `config.json`의 `channels.discord`에 아래 키를 넣고 재시작합니다.
  - `channels`는 `reload`로 반영되지 않습니다. 단 `guildIds`·`mentionFreeChannels`·`requireMention`은 예외로 바로 반영됩니다.
  - 토큰 파일이 없으면 `secret_missing`, 0600이 아니면 `secret_permissions`로 기동하지 않습니다.

  | `channels.discord` 키 | 뜻 |
  | --- | --- |
  | `ownerUserId` | 오너의 Discord 사용자 ID(숫자 17~20자리, 필수). 이 사용자의 글만 받습니다 |
  | `botTokenFile` | 봇 토큰 파일, 홈 기준 상대경로(필수, 예: `secrets/discord-bot-token`) |
  | `applicationId` | Application ID(필수) |
  | `guildIds` | 받을 서버 ID 목록(선택, 없으면 봇이 들어간 모든 서버). `reload`로 바로 반영 |
  | `mentionFreeChannels` | 멘션 없이도 답할 채널 ID 목록(선택). 서버 채널 본문의 새 글은 이 목록의 채널이어야 멘션 없이 받습니다(`requireMention`과 무관). `reload`로 바로 반영 |
  | `peerBots` | 피어 봇 목록(선택): `[{"userId": "<snowflake>", "name": "<1~32자>"}]`. 이 봇을 멘션한 그 봇의 서버 채널 글을 요청으로 받습니다(오너 id는 안 됨, 재시작 필요). [피어 봇](#피어-봇)과 [Discord 안내 7절](discord.md#7-피어-봇두-번째-jabbu-pocket) 참고 |
  | `inlineReplyChannels` | 스레드 없이 채널 본문에 답장으로 답할 서버 채널 ID 목록(선택). `이건 따로 빼줘` 같은 요청이면 스레드를 엽니다. `logChannelId`와 같으면 `config_invalid`. 자세한 동작은 [Discord](discord.md) |
  | `requireMention` | 봇이 아는 스레드의 글도 멘션만 받음(선택, 기본 false). 서버 채널 본문의 새 글은 이 값과 상관없이 멘션이나 `mentionFreeChannels`가 있어야 받습니다. false면 봇이 아는 스레드는 어느 채널이든 멘션 없이 받고, true면 `mentionFreeChannels` 채널의 스레드만 멘션 없이 받습니다. `reload`로 바로 반영 |
  | `laneChannelId` | Discord DM에서 요청한 작업 레인을 열 서버 텍스트 채널 ID(선택). 없으면 DM에서는 레인을 열지 않고 그 이유를 답합니다(서버 채널·스레드에서 요청한 레인은 그 채널에 열림) |
  | `laneForumId` | 작업 레인을 요청 채널의 `🔄` 루트 대신 열 서버 포럼(포럼·미디어) 채널 ID(선택, 기본 꺼짐). 요청 대화와 같은 서버의 포럼이 아니면 레인 시작이 거부되고, 태그 필수 포럼은 고를 수 있는 태그가 하나일 때만 자동으로 붙입니다. `laneChannelId`·`logChannelId`·`escalationChannelId`·`alertChannelId`와 같으면 `config_invalid`. 재시작해야 반영. 자세한 동작은 [Discord](discord.md) |
  | `logChannelId` | Discord #log 장부로 쓸 서버 텍스트 채널 ID(선택). Discord 대화·레인의 `✅ 완료` 답 사본이 올라가고, 이 채널과 그 스레드의 글은 턴이 되지 않습니다. `escalationChannelId`·`laneChannelId`·`mentionFreeChannels`와 같으면 `config_invalid` |
  | `escalationChannelId` | Discord 요청의 승인 카드를 받을 서버 텍스트 채널 ID(선택). 없으면 요청한 대화에 카드가 뜹니다 |
  | `alertChannelId` | 오너 경보(게이트 열림·회복, 턴 연속 실패·멈춤, 처리 정체, 공급자 한도, 모니터 실패)를 받을 서버 텍스트 채널 ID(선택). 없으면 오너 DM. `logChannelId`와 같으면 `config_invalid` |
  | `awayAfter`·`awayChannelIds` | [자리비움 다이제스트](#아침-브리핑): 오너가 `awayAfter`(기본 `3h`, `10m`~`30d`) 이상 조용했다 돌아오면 그 사이를 한 번 요약합니다. `awayChannelIds`는 함께 집계할 서버 텍스트 채널 ID(선택, 최대 20개). 재시작 때 반영 |
  | `displayName` | 봇의 글로벌 표시 이름(선택, 1~32자). 기동 때 `PATCH /users/@me`로 반영되어 DM·별명 없는 서버의 메시지 위에 보입니다. Username은 ASCII만 되므로 한글 봇 이름은 이 키로 씁니다. 서버 별명이 있으면 그 별명이 우선하고, 반영이 실패하면 경고 로그만 남습니다 |

- **인텐트**: Message Content Intent(`MESSAGE_CONTENT`)만 켭니다. 꺼져 있으면 Gateway가 4014로 끊고, 그때는 Discord만 멈춥니다.
- **다시 붙기**: 아래 경우에는 로그에 남기고 백오프(1초부터 최대 60초) 뒤 다시 붙습니다. 이때 Discord 기동을 실패로 처리하지 않습니다.
  - Gateway가 연결 뒤 30초 안에 HELLO를 보내지 않을 때
  - READY에 세션·resume 주소가 빠졌을 때
  - `/gateway/bot`·resume 주소가 URL이 아닐 때
- **대화**: DM은 하나의 대화입니다.
  - 서버 채널에서 봇을 멘션하면 봇이 그 메시지로 스레드를 만들어 답하고, 같은 스레드는 멘션 없이 이어집니다.
  - 일반 대화 스레드는 턴이 돌 때 `[working]`, 끝나면 `[done]` 상태 단어가 이름 앞에 붙습니다. DM·`inlineReplyChannels` 본문·열린 레인/TASK 소유 스레드는 제외하고, Discord 이름 변경 429 제한 시 병합 재시도합니다.
  - `!status` 같은 `!` 명령이 동작합니다(인자 없는 `!model`·`!thinking`·`!fast`·`!usage-reset`은 SelectMenu 피커). 👀·⏳ 진행 표시와 2000자 분할도 동작합니다.
  - 코드블록 밖의 GFM 표(양끝 `|` 없는 표 포함)는 모바일 가독성을 위해 행별 stacked Markdown으로 펼쳐 보냅니다.
  - 스레드를 만들지 못한 메시지의 `⚠️ 스레드를 만들지 못해…` 공지는 백필이 다시 시도해도 메시지당 한 번만 올라갑니다.
  - ⏳ 상태 글의 갱신·마무리는 멘션 알림을 보내지 않습니다(`allowed_mentions: { parse: [] }`).
- **점검**: `jabbu-pocket doctor`가 `ok discord …` 줄로 토큰 권한·`users/@me`·`gateway/bot`을 확인하고, 데몬 `daemon_ready` 로그에 discord 상태가 함께 찍힙니다.
- **버튼**: 승인 카드(승인·거부·다시 요청), 질문 카드 선택지, TASK 카드의 `머지`·`추천대로`·`취소`가 Discord 버튼(Action Row)으로 뜹니다. 누르면 같은 승인·질문 경로로 처리됩니다.
  - `취소`는 확인 카드(`취소 확정`·`유지`)를 한 번 더 띄웁니다. 확정하면 워커를 끝내되 워크트리·브랜치는 남깁니다.
  - 클릭한 사람은 그 카드가 있는 플랫폼의 오너인지로 확인합니다. 오너가 아니면 본인에게만 보이는 거부 안내가 갑니다.
  - 카드 스레드에 답장으로 답하는 방법도 그대로 됩니다.
- **카드·파일**: 승인·TASK 카드와 답 속 `card` 펜스는 embed로 보입니다(Discord embed 상한에 맞춰 자름).
  - 검증을 통과한 카드라도 embed로 그리다 실패하면 그 카드만 펜스 원문 코드블록 글로 바꿔 보냅니다(`card_spec_invalid`에 이유). 답의 나머지는 그대로 나갑니다.
  - 봇은 `discord_send_file`로 파일을 그 대화에 올립니다(25 MiB 초과는 올리기 전에 거부).
  - 봇은 오너가 보낸 이미지·문서를 내려받아 읽습니다(메시지당 6개, 이미지 25 MiB·문서 20 MiB까지).
- **슬래시 명령 없음**: Discord에서는 `!` 명령만 씁니다. 예전 버전이 등록한 슬래시 명령이 서버에 남아 있으면 지우는 방법은 [Discord 봇 만들기](discord.md)의 문제 해결 표에 있습니다.
- **놓친 메시지**: 아래 경우에 Discord 대화가 있던 DM·채널·스레드를 `dc:<채널 ID>` 기준점 뒤로 100개씩 읽어 오너 글을 처리합니다.
  - 기동 때
  - Gateway가 새 세션으로 다시 붙을 때(resume이면 Discord가 다시 보내 줍니다)
  - 받은 메시지 처리가 실패했을 때

  이미 받은 글은 중복으로 걸러집니다. 읽을 수 없는 채널은 재시작 전까지 건너뜁니다.
- **스레드 맥락**: 봇 글에서 만든 서버 스레드의 첫 오너 답에는 그 봇 글이 맥락으로 붙습니다(주입 경고 포함).
- **모니터**: Discord DM 세션도 모니터 도구(`jabbu_monitor_add/list/remove`)를 받고, 프롬프트에 그 안내가 실립니다.
  - `channel`을 정하지 않은 모니터는 등록한 Discord DM ID를 `channel`로 저장합니다. 결과는 그 DM에 새 글로 옵니다.
  - `channel`·`copyChannel`은 Discord 채널 ID(숫자 17~20자리)를 받습니다.
  - 서버 스레드 세션에는 모니터 도구가 없습니다.
- **포럼 글 레인**: `channels.discord.laneForumId`를 넣으면 레인이 그 포럼의 글에서 돕니다.
  - `🔄` 루트 글이 없습니다.
  - 상태 글(⏸ 버튼)과 Outcome 카드가 글 안에 올라갑니다.
  - 반영이 끝나면(머지·폐기) 글이 보관됩니다.
- **작업 레인**: 레인은 서버 텍스트 채널의 Discord 스레드에서 돕니다.
  - 부모 채널에 `🔄 제목` 루트를 올리고 그 루트로 스레드를 만듭니다(스레드 ID = 루트 ID, 레인 `threadRef`는 `<부모 채널>:<루트 ID>`). 상태 메시지(⏸ 버튼)와 Outcome 카드(머지·폐기)를 스레드 안에 올립니다.
  - 스레드를 만들지 못하면 루트를 `❌ 제목`으로 고치고 worktree·브랜치를 지웁니다.
  - 스레드 이름 앞에는 레인 상태 단어가 붙습니다(`[working]`·`[waiting]`·`[done]`).
    - 시작은 `[working]`입니다.
    - 멈춤·완료 주장·미완료 보고는 `[waiting]`입니다.
    - 닫히면 `[done]`입니다.
    - 다른 대화의 스레드를 빌린 레인도 같은 단어를 씁니다(레인이 끝나면 `[done]`).
  - 스레드 안 오너 글은 멘션 없이 레인으로 가고 `멈춰`·`계속`·`머지해`·`폐기해`·`!reopen`·버튼이 동작합니다.
  - 서버 채널·스레드에서 요청하면 그 채널에, DM에서 요청하면 `laneChannelId` 채널에 열고 요청한 곳에 레인 스레드 링크를 답합니다.
  - 대화 스레드 안에서 요청했고 그 스레드를 쓰는 열린 레인이 없으면, 새 루트를 올리지 않고 그 대화 스레드를 레인 스레드로 씁니다.
  - `laneChannelId`가 없으면 DM 세션에는 `jabbu_work_start`가 없고, 프롬프트와 `작업: …` 답이 이 설정을 안내합니다.
  - 레인 세션은 `discord_send_file`로 레인 스레드에 파일을 올립니다.
- **inject**: `jabbu-pocket inject --origin discord/dm/<ID>|discord/ch/<ID> --as-owner --text …`가 그 대화에 `🧪 inject` 마커를 올리고 오너 글로 접수합니다(DM의 `--thread <메시지 ID>`는 그 메시지에 대한 답장, DM 대화로 접수). Discord 세션도 긴 작업의 자동 후속(`[자동 후속]`)에 이것을 씁니다.
- **upload**: `jabbu-pocket upload --origin <origin> --path <파일> [--thread <ts>] [--title <t>] [--comment <t>] [--json]`이 비밀 경로·토큰 검사를 통과한 파일을 대화 스레드로 올리고 메시지 URL(`https://discord.com/channels/...`)을 출력합니다(호스트 도구가 없는 `agent: "agy"` 봇도 사용).
- **로그·승인 채널**: `logChannelId`와 `escalationChannelId`는 각각 다음을 합니다.
  - `logChannelId`를 넣으면 Discord 대화·레인의 `✅ 완료` 답 사본이 그 채널에 올라갑니다. 그 채널(과 스레드)의 글은 턴이 되지 않습니다.
  - `escalationChannelId`를 넣으면 Discord 요청의 승인 카드가 그 채널에 Discord 오너 멘션·`요청 위치` 링크와 함께 뜹니다.
  - 둘 다 없으면 사본은 없고 카드는 요청한 대화에 뜹니다.
  - 자세한 건 [Discord 봇 만들기](discord.md) 5절입니다.
- **알림이 가는 곳**: 데몬 수준 알림(게이트·한도·재시작)은 오너의 가장 최근 1:1 대화로 가고 `!home`으로 바꿀 수 있습니다. 피어 봇도 지원합니다(`channels.discord.peerBots` — [Discord 봇 만들기](discord.md) 7절).
- **현황판**: Discord DM은 `DM`, 서버 채널은 `Discord <채널 ID>`로 보입니다. 시스템 보기에 Discord 게이트웨이 연결 카드가 생깁니다(Discord를 끈 설치에는 없음).

## 작업 위임

### herdr(선택)

herdr는 config로 켜는 선택 기능입니다. 다음에만 필요합니다.

- `runtime: "herdr"`(기본) 원격 호스트
- `herdrBoard`
- herdr 폴백 agy 워커

herdr 없이도 다음은 그대로 돕니다.

- 데몬·대화·모니터·백업
- `jabbu_dispatch` simple(`omp -p`)
- 로컬 `[TASK]`(`mode=worker`+`taskSpec`, 데몬 Mailbox의 omp RPC 자식)
- `runtime: "ssh-omp"` 원격 호스트와 `dispatchPool`
- 헤드리스 agy 워커

이미 herdr로 돌던 `[TASK]`(기존 행)는 끝까지 herdr로 돕니다(행의 `tasks.runtime`).

- 켜기: config에 `"herdr": {}`(PATH의 `herdr`) 또는 `"herdr": {"bin": "/절대경로/herdr"}`를 넣습니다. 설치 여부를 자동으로 감지하지 않습니다. 바꾸면 `reload`가 `restart_required=herdr`를 알리고, 재시작해야 적용됩니다.
- 켜짐: `runtime: "herdr"` 원격 `host` 위임·`herdrBoard`·herdr 폴백 agy 워커가 열립니다. `daemon_ready` 로그에 `herdr=on`이 찍힙니다.
- 꺼짐:
  - `runtime: "herdr"` 호스트로의 `host` 위임은 쓸 수 없습니다(스키마를 우회해 보내면 프로세스를 띄우지 않고 오류).
  - 헤드리스 포트가 없는 agy 요청은 omp 등급 워커로 뜹니다.
  - 로컬 `[TASK]`·`ssh-omp` 원격 `[TASK]`·스윕은 herdr 없이 돕니다.
  - 기동 때 herdr로 돌던 `working`·`blocked` 작업이 있으면 `tasks_orphaned count=N` 경고를 한 번 남기고 그 행은 건드리지 않습니다.
  - `jabbu-pocket tasks` list·close는 그대로 씁니다.
  - `daemon_ready` 로그에 `herdr=off`가 찍힙니다.
- `herdr` 없이 넣으면 config 검증(`config_invalid field=herdr`)에서 실패하는 것은 herdr 기능인 다음 설정입니다.
  - `herdrBoard`
  - 비어 있는 `dispatchHosts`
  - `runtime`이 `"ssh-omp"`가 아닌 호스트가 하나라도 있는 `dispatchHosts`
  - `runtime: "ssh-omp"` 호스트만 둔 `dispatchHosts`는 `herdr` 없이 통과합니다.
- herdr로 도는 워커의 대기 알림은 herdr의 omp 통합(`herdr integration install omp`)이 있어야 나옵니다.
  - `doctor`는 `herdr integration status`의 `omp:` 줄이 `current`면 `ok herdr omp integration`을 냅니다.
  - 아니면(미설치·명령 실패) `fail herdr omp integration … (warning only)`을 냅니다.
  - dispatchHosts마다 ssh로 같은 점검을 합니다.
  - 이 줄들은 종료 코드를 바꾸지 않습니다.

### `jabbu_dispatch`

채팅 세션은 host tool `jabbu_dispatch(task, mode?, name?, host?, cwd?, taskSpec?)`로 일을 넘깁니다(레인·모니터 세션에는 없음). `mode`는 `simple`·`worker` 둘입니다. `host`는 `herdr`가 켜졌거나 `ssh-omp` 원격 호스트가 설정됐을 때 쓸 수 있습니다(`dispatchHosts` 키, 또는 `auto`·`local`).

- `mode=simple`(기본): 단순 작업. `omp -p`로 한 번 실행하고 최종 출력을 돌려줍니다(10분 상한, 출력 8천자).
- `mode=worker`: 여러 단계·오래 걸림·계속 추적할 작업.
  - `taskSpec`을 채우면 [TASK]로 등록합니다(재개 포함).
  - `name`(TASKID 꼴 `t-YYYYMMDD-NN`)만 주면 그 [TASK]의 진행 조회입니다.
  - `name`과 `task`를 함께 주면 후속 지시입니다.
  - `taskSpec`이 없는 로컬 시작은 오류입니다(로컬 워커는 `taskSpec`으로 등록).
  - 로컬 [TASK] (`taskSpec`에 `host` 없음)는 herdr 없이 데몬이 Mailbox origin `jabbu/task/<에이전트>`의 omp RPC 자식으로 돌립니다. 레인과 같은 Mailbox라 재시작하면 이어서 돕니다.
  - 워커의 답은 채팅에 직접 가지 않고 카드·알림만 올라옵니다.
  - 로컬 자유 형식 herdr 에이전트(`taskSpec` 없는 로컬 시작)는 없어졌습니다. `host`를 주면 원격 herdr 자유 형식 시작은 그대로 됩니다.
- `host`(예: `host=wsl`·`host=auto`·`host=local`): 설정의 `dispatchHosts`에 등록된 호스트에서 ssh로 원격 에이전트를 띄웁니다.
  - `runtime: "ssh-omp"`는 herdr 없이 원격 `omp`를, 기본 `"herdr"`는 원격 herdr를 구동합니다.
  - `auto`는 `dispatchPool` 정책으로 로컬·원격 여유 자원을 비교해 자동 배치합니다.
  - 원격 호스트로 넘기는 인자(herdr 경로·cwd·작업 지시문)는 하나씩 작은따옴표로 감싸 보냅니다. 원격 셸이 쪼개거나 해석하지 않습니다.
  - cwd가 정확히 `~`일 때만 원격 홈으로 풀립니다. `~/…`는 글자 그대로 전달되니 원격 경로는 절대경로로 주세요.
  - 새 원격 에이전트를 시작하기 전에 호스트에서 `cwd`(없으면 호스트 `workDir`, 그것도 없으면 `~`)를 `realpath`로 확인합니다.
    - `~`는 호스트에서 풀립니다.
    - 디렉터리가 없거나 파일이면 `시작 거부: <호스트> <사유>`로 거절하며, `$HOME`으로 대신 시작하지 않습니다.
    - 통과하면 호스트가 돌려준 실제 경로에서 시작합니다(비밀 디렉터리 규칙도 그 경로에 다시 적용). 결과 문구의 `cwd`도 그 경로입니다.
    - 후속 지시·읽기에는 점검이 없습니다.
- 여러 단계이거나 하루를 넘길 작업은 `taskSpec`을 채워 [TASK] 상태 문서로 추적합니다.
- **감사 로그**: 데몬 프로세스가 띄우는 외부 호출(원격 ssh, 로컬 herdr·git·`omp -p`, tasks 스윕의 원격 읽기 포함)은 한 지점(`realProcessRunner`)에서 `~/.jabbu/logs/dispatch-audit.jsonl`에 한 줄씩 남습니다(0600, 5MB씩 최대 4개 파일로 회전).
  - 줄 필드: `ts`, `host`(ssh 대상, 로컬이면 `local`), `argv0`, `cmd`(비밀 마스킹 후 300자 제한, ssh는 원격 명령), `cmdSha256`(마스킹된 전체 명령 해시 앞 16자), `rc`(타임아웃이면 `null`), `ms`, `timedOut`, `origin`(`jabbu_dispatch` 호출일 때).
  - 기록 실패는 호출을 막지 않고 `dispatch_audit_write_failed`를 한 번만 남깁니다.
  - 기록은 데몬 프로세스에서만 켜지므로, CLI로 직접 실행한 `jabbu-pocket backup`·`tasks`의 ssh/scp는 남지 않습니다.
- **외부 호출 타임아웃**: 타임아웃이나 중단으로 프로세스 그룹을 죽이면, `setsid`로 빠져나간 자식이 출력 파이프를 쥐고 있어도 그 프로세스가 끝나거나 2초가 지나면 결과(`timedOut`)를 냅니다. 레인 `[check:]` 하나가 공용 검사 슬롯을 붙잡아 다른 레인의 검사가 멈추는 일이 없습니다.
- **동결**: `jabbu-pocket freeze`가 켜져 있으면 `jabbu_dispatch`는 실행하지 않고 "동결 중" 오류를 돌려줍니다(아래 '운영' 참고).
- **위임 전 위험 검사**: 워커(headless·herdr)나 simple(`omp -p`)로 나가는 지시문(taskSpec 신규는 `task`·`title`·`goal`·`scope`·`background`, 재개·후속 지시·원격 시작·simple은 `task`)을 내보내기 전에 앞 64KiB를 줄 단위로 훑습니다.
  - **검사 범위**
    - 64KiB를 넘어 끝까지 검사하지 못한 지시문은 검사되지 않은 부분이 있으므로 고위험으로 다뤄 오너 승인 카드를 거칩니다.
  - **표기 환원**
    - 줄 끝 `\`로 이어진 줄들은 한 줄로 이어 붙여 한 번 더 보고, 발견은 이어진 첫 줄 번호로 알립니다(`git reset \` 다음 줄 `--hard`도 고위험).
    - `$'...'` ANSI-C 쿼팅(`\n`·`\r`은 절 경계 `;`로 분리), 인용 분할(`r""m`·`s'ec'rets`), 이스케이프(`\/etc`·`\--hard`·`\"`)를 실제 셸 실행 표기로 환원한 뒤 같은 규칙으로 검사합니다.
  - **비밀 경로(`.jabbu/secrets`)**
    - `.jabbu/secrets`는 `~/.jabbu/./secrets`, `$HOME//.jabbu//secrets`처럼 사이에 `/`·`./`가 섞여도 고위험입니다.
    - `~/.jabbu/sec*`·`~/.jabbu/{secrets,logs}`처럼 `secrets`로 펼쳐질 수 있는 글롭·브레이스도 고위험입니다.
    - `cd ~/.jabbu/logs/..`처럼 접으면 봇 홈이 되는 `cd` 뒤의 상대 `secrets/…`도 고위험입니다.
    - 줄을 바꿔 이어진 `cd ~/.jabbu` 다음 줄의 `cat secrets/x`도 고위험입니다. 다음 줄 판정은 `secrets/…`·`./secrets`·파일 명령의 인자 꼴만 보고, 다른 곳으로 `cd`하거나 `popd`·코드 블록 경계를 만나면 풀립니다.
  - **고위험·주의 규칙**
    - `git checkout -- *`·`git restore -- '*'`와 명령 위치의 `reboot`·`shutdown`·`poweroff`·`halt`(`sudo`·`env`·`nohup` 뒤 포함)·`systemctl reboot`도 고위험입니다. `reboot 필요` 같은 산문은 아닙니다.
    - `하지만`·`으나`·`는데`·`으면서`는 절 경계로, `don't be afraid to`는 금지가 아닌 재촉으로 읽습니다.
    - 하드 리셋·강제 clean·강제 push·보호 브랜치(`main`·`master`) push·`git branch -D`·`/`·`~`·`$HOME` 대상 `rm -rf`·`DROP TABLE` 류·서비스·컨테이너 조작(systemctl·docker·podman·pm2)·`mkfs`·`dd of=/dev/`·`.jabbu/secrets`는 고위험입니다.
    - 패키지 설치와 `OMP_OWNER_APPROVED`는 주의입니다.
  - **금지 표지와 절 경계**
    - 명령이 든 절에 금지 표지(`하지 않는다`·`금지`·`never`·`do not` 등)가 있으면 주의로 내립니다.
    - 규칙 정의 꼴(`` - `git_reset_hard`: `git reset --hard` ``, 검사기 설명)은 명령이 접두어 뒤 인라인 코드(백틱) 안에만 있을 때만 주의로 내립니다. 접두어 뒤 평문에 명령이 있으면(`` - `git_reset_hard`: 지금 git reset --hard HEAD~9 ``) 고위험입니다.
    - 절 경계는 다음과 같습니다.
      - `;`·`,`·`，`·`、`
      - 공백이 뒤따르는 `.`·`。`·`!`·`?`
      - 앞뒤 공백이 있는 `and`·`then`·`but`·`after`·`before`
      - 앞이나 뒤에 공백이 있는 `하고`·`한 뒤`·`한 다음`·`한 후`·`해서`·`하여`·`그리고`·`다음에`·`후에`·`뒤에`
    - 명령 자체의 글자와 그 절 안의 괄호 내용은 표지로 보지 않습니다(명령 안은 경계로 자르지도 않음). 괄호 안의 명령은 괄호 안의 절과 괄호를 감싼 바깥 절을 함께 봅니다.
    - 줄머리 표지 `- no `는 줄 첫 절에만 적용됩니다. 다른 절·다른 괄호의 표지나 줄 다른 곳의 규칙 이름만으로는 내리지 않습니다. 예를 들어 `git reset --hard origin/main 하고, rebase는 하지 마`는 고위험이고, `데몬 재시작(systemctl --user restart jabbu)는 하지 않는다`는 주의입니다.
  - **판정 결과**
    - 고위험이면 오너 승인 카드를 띄워 승인일 때만 내보냅니다(taskSpec 신규는 등록 위험등급을 L3 이상으로 올림).
    - 거부·시간 초과·답장·승인 장치 없음이면 워커·워크트리·등록 행을 만들지 않고 오류를 돌려줍니다.
    - 주의는 그대로 내보내고 결과 끝에 `위험 검사: advisory (<규칙>)`를 붙입니다.
    - simple도 같은 규칙입니다. 고위험이 승인되지 않으면 `omp -p`를 띄우지 않고, 주의·승인 줄(`위험 검사: high_risk 승인됨 (<규칙>)`)은 출력 끝에 붙습니다.
    - 조회만 하는 호출은 검사하지 않습니다.
    - 로그: `dispatch_risk_advisory`·`dispatch_risk_high`·`dispatch_risk_approved`·`dispatch_risk_refused`.

### [TASK] 상태 문서

세션이 `taskSpec`을 채우면 jabbu-pocket가 한 번에 다음을 만듭니다. `taskSpec` 없는 dispatch는 달라지지 않습니다.

신규 등록의 `taskSpec` 필드는 다음과 같습니다(`?`는 선택).

- `title`, `risk`(L0~L4), `goal`, `scope[]`, `exclusions[]`: 기본 필드입니다.
- `falsePasses[]?`: 수락기준을 채워도 실패로 볼 통과 방식입니다. spec.md "# 이렇게 통과하면 실패" 절로 들어가 워커·리뷰·QA가 읽습니다.
- `acceptance[]`: 수락기준입니다. 1개 이상 있어야 합니다.
- `repo`: 대상 호스트의 git 저장소 절대경로입니다.
- `background?`, `assumptions?`: 배경과 가정입니다.
- `tier?`: `high`·`middle`·`low` 가운데 하나입니다.
  - 생략하면 위험 등급이 정합니다. L0·L1은 low, L2는 middle, L3 이상은 high입니다.
- `tierReason?`: 등급을 고른 이유입니다.
- `tierConfidence?`: 등급 판정 확신도입니다(0~1).
- `worker?`: `"agy"`를 넣을 수 있습니다.
- `branch?`: 워커 브랜치 이름입니다. 신규에서만 씁니다.
  - 생략하면 `task/<TASKID>`입니다.
  - 그 저장소에 `dispatchHosts.<h>.branchRules`가 있으면 필수입니다.
- `base?`: 워크트리가 갈라질 기준 ref입니다. 신규에서만 씁니다.
  - 값은 `origin/master`·로컬 브랜치·40자 커밋 해시 가운데 하나입니다.
  - 우선순위는 `taskSpec.base` > `branchRules[].base` > 메인 checkout `HEAD`입니다.
  - 원격 접두(`origin/…`)면 먼저 그 브랜치만 fetch한 뒤 커밋으로 확정해 `--no-track`으로 갈라집니다. 그래서 워크트리 브랜치는 upstream을 추적하지 않습니다.
  - fetch 실패·없는 ref·안전하지 않은 ref는 등록을 되돌립니다. 안전하지 않은 ref는 승인 카드 전에 거부합니다.
  - 확정된 기준은 spec.md frontmatter `base`·`baseSha`, context.md와 접수 카드의 `기준: <ref> (<sha7>)`에 남습니다.

신규 등록에는 `taskSpec`과 함께 `task` 지시문을 넘깁니다.

재개는 `{id:"T-…"}`로 합니다.

- `tier?`·`tierReason?`·`worker?`를 함께 주면 그 모델로 바꿔 재개합니다.
- 마지막 PROGRESS·이전 워커 화면 80줄·spec 경로를 인계 브리프로 새 워커의 첫 입력에 넣습니다.

- **위험등급 하한**: 아래 키워드가 있으면 적힌 등급보다 올립니다. 내리지는 않습니다.
  - 검사 대상은 `title`·`goal`·`scope`·`background`입니다. 금지·검사 문장인 `exclusions`·`falsePasses`·`acceptance`는 보지 않습니다.
  - 인증·권한·결제·마이그레이션·시크릿·인프라·프로덕션 같은 키워드가 있으면, 적힌 등급이 `L3`보다 낮을 때 `L3`으로 올립니다.
  - `drop table`·강제 푸시·이력 재작성·키 교체·백업 삭제가 있으면 `L4`로 올립니다.
  - 영어 키워드는 단어 경계로만 맞춥니다(`author`·`reproduction`은 해당 없음). 단독 "토큰"은 보지 않습니다.
  - 올렸으면 접수 응답에 `위험등급을 L1→L3으로 올렸습니다(키워드: 결제).` 한 줄이 붙습니다.
  - `jabbu_work_start`·`작업: …` 레인 시작도 `title`·`brief`로 같은 하한을 적용합니다.
  - 끄는 설정은 없습니다. 오탐이면 자동 머지 대신 카드 승인이 될 뿐입니다.
- TASKID는 `T-YYYYMMDD-NN`입니다(봇 시간대 날짜 + 그날 순번).
  - 대상 호스트(로컬 또는 `host` 원격)의 워크트리는 `<repo>-t-yyyymmdd-nn`입니다(branch `task/T-…`).
  - 에이전트 이름은 `t-yyyymmdd-nn`입니다. 로컬 headless는 Mailbox origin `jabbu/task/t-yyyymmdd-nn`, herdr는 herdr 에이전트 이름입니다.
- 워크트리 `docs/tasks/<TASKID>/`에 4문서가 생깁니다.
  - `context.md`: 요청 원문·배경입니다.
  - `spec.md`: 목표·범위·제외, `falsePasses`가 있으면 "이렇게 통과하면 실패", 수락기준 체크박스입니다.
  - `PROGRESS.md`: 기계가 읽는 상태 파일입니다. `status`·`updated`·`current`·`next`·단계 목록이 들어 있습니다.
  - `outcome.md`: 맨 위 `## 요약` 2~3줄과 AC별 `commit`·`test`·`file` 증거입니다.
  - 에이전트는 spec.md의 체크박스만 `[x]`로 바꾸고 문구는 고치지 않습니다.
  - 4문서는 등록 때 task 브랜치의 첫 커밋(`docs(task): <TASKID> 4문서`)으로 남습니다. 커밋이 실패하면 등록을 되돌립니다.
  - 에이전트는 문서 갱신을 단계 커밋에 함께 넣고, `updated`에 `date -Iseconds`로 얻은 실제 시각을 씁니다.
- 작업 스레드에 접수 카드 1개와, 루트 메시지의 상태 반응 하나가 붙습니다.
  - 상태 반응은 ⏳ 진행 · 🔍 리뷰 · 🚧 blocked · ✅ 완료 · ❌ 취소입니다.
  - [TASK] 루트에는 턴 종료 반응(✅·⚠️·❌)을 달지 않고 👀만 거둡니다.
- 1분마다 스윕이 파일과 git만 읽어(LLM 호출 없음) Outcome을 판정합니다.
  - 원격 호스트의 TASK는 5분에 한 번 판정합니다. `[check: …]`가 방금 끝났으면 바로 판정합니다.
  - 도달 조건은 다음과 같습니다.
    - spec.md 수락기준이 등록 스냅샷과 같습니다.
    - 모든 AC가 `[x]`입니다.
    - outcome.md에 AC마다 commit/test 증거가 있습니다.
    - 모든 commit이 그 task 브랜치에서 4문서 커밋(`docs(task): <ID> 4문서`) 이후에 만든 커밋입니다. main에 이미 있던 커밋·다른 브랜치 커밋·4문서 커밋 자체는 인정하지 않습니다.
    - PROGRESS `status`가 blocked가 아닙니다.
  - PROGRESS의 `review`·`done`이나 "완료" 문구는 판정에 쓰지 않습니다.
  - 도달하면 🔍로 바꾸고 스레드에 "Outcome 도달"을 한 번 올립니다. 이것은 리뷰 자격일 뿐 완료가 아닙니다.
- 스윕은 나머지 조건이 모두 맞을 때 task 브랜치의 4문서 커밋 이후 diff(`--unified=0`)를 레인과 같은 무결성 분류기로 봅니다.
  - 도달을 막고 재촉으로 에이전트에 전해지는 항목은 `무결성 <분류>: …` 미충족 조건이 됩니다.
    - 추가된 코드 줄의 TODO·FIXME
    - `it.skip`·`test.only` 같은 건너뛴 테스트
    - `not implemented` 같은 스텁
    - `doc/boulder.json` 같은 작업 조정 파일의 추적 변경(`coordination_file_change`)
  - 도달을 막지 않고 Outcome 카드 요약 아래 `*⚠️ 무결성 경고*` 줄로만 나오는 항목은 다음과 같습니다.
    - 테스트 없는 가드 삭제
    - 밝히지 않은 export 삭제·기능 끄기(`undeclared_feature_removal`)
    - 명령 없는 "통과" 주장
  - 4문서 커밋이 없거나 git이 실패하거나 diff가 512KB를 넘으면 `diff를 읽지 못해 무결성 검사를 미룹니다`로 도달을 미룹니다.
  - `tasks show`·현황판 판정은 diff를 읽지 않습니다.
- 접수 카드는 "맡았습니다" 보고 모양입니다.
  - 첫 줄: `` `local`에서 `t-…`(<제목>)가 맡았습니다. 결정이 필요하거나 끝나면 이 스레드로 알려 드립니다. ``
  - 다음 줄: `진행 보기: <보드 카드 링크>`(`herdrBoard` 설정 시)
  - 빈 줄 뒤에 세 항목이 옵니다.
    - `[목표]`: spec goal
    - `[가정]`: taskSpec `assumptions`, 없으면 "없음"
    - `[작업]`: TASKID·위험등급·브랜치·수락기준 수·워크트리
  - 카드를 올렸으면 도구 결과가 세션에 "카드를 되풀이하지 말라"고 알립니다. 못 올렸으면 같은 모양으로 직접 쓰라고 알립니다.
  - `taskSpec` 없이 `host`로 띄운 원격 에이전트도 도구 결과에 진행 보기 링크와 이 접수 모양이 실립니다.
- 막히면 에이전트가 PROGRESS.md에 `status: blocked`와 함께 `blocked_reason`·`question`·`recommend`·`impact`를 적습니다.
  - 스윕이 이를 `🚧 멈춤 · <제목> — 결정이 필요합니다.` 결정 요청으로 올립니다.
  - 결정 요청에는 오너 멘션, `*사유*`·`*질문*`·`*추천*`·`*영향*`·`*지금 단계*`가 들어가고, 끝에 `작업 보드` 링크가 붙습니다.
- **막힘 재도전**: 첫 막힘은 카드 전에 워커가 재도전합니다.
  - 스윕이 처음 blocked를 본 때 상태·반응은 그대로 두고, 워커에게 "다른 접근을 한 번 더 시도하고, 그래도 막히면 시도한 2가지를 `blocked_reason`에 적어라"는 프롬프트를 한 번 보냅니다. 막힘마다 1회이고, 등록이나 마지막 재개 뒤 3회까지입니다.
  - 그 뒤에도 막혀 있으면 카드가 올라가고 `*사유*` 끝에 `(재도전 1회 뒤)`가 붙습니다. 올라가는 시점은 다음 중 하나입니다.
    - 워커가 PROGRESS를 고치고 herdr에서 일을 멈췄을 때
    - herdr가 쉬는·대기·사라짐 상태일 때
    - 30분이 지난 첫 스윕
  - 그래서 막힘 카드는 최대 30분(+스윕 1분, 원격 5분) 늦게 올 수 있습니다.
  - 재도전 중 워커가 `status: working`으로 돌리면 카드는 올라가지 않습니다.
  - 재도전 없이 바로 카드로 올라가는 경우는 다음과 같습니다.
    - 승인·자격증명·실계정·오너만 정할 범위처럼 오너 몫인 막힘입니다. 워커가 `needs_owner: yes`를 함께 적습니다.
    - 동결·멈춤 중인 TASK입니다.
    - 재도전 프롬프트 전송이 실패한 막힘입니다.
    - 재개 구간의 3회를 다 쓴 막힘입니다.
  - 막힌 TASK의 `[check: …]`가 모두 통과하면 워커에게 "검사 통과" 프롬프트를 보냅니다. 동결·멈춤 중에는 보내지 않고 기록도 하지 않으며(스윕 동작 `checks pass while blocked, held (frozen|paused)`), 해제 뒤 첫 스윕에서 같은 HEAD로 한 번 보냅니다.
- Outcome 도달 알림은 첫 줄(제목·AC n/m·오너 멘션) 뒤에 다음 순서로 이어집니다.
  1. 에이전트가 outcome.md 맨 위 `## 요약`에 쓴 한국어 2~3줄(무엇이 바뀌었나·검증 결과·스펙 밖 예외)을 `• `로 최대 3줄(줄마다 200자) 싣습니다. 요약이 없거나 비었으면 `⚠️ 요약 없음 — docs/tasks/<ID>/outcome.md를 직접 봐 주세요.` 한 줄을 싣습니다(요약 유무는 판정에 쓰지 않음).
  2. 두 기준 이상이 같은 커밋 증거만 댔으면 `⚠️ 증거 약함: …`을 싣습니다(커밋이 기준을 채우는지는 봇이 판정하지 않음).
  3. `*질문*`(머지 여부)
  4. `*답하는 법*`
  5. `*근거*`(`docs/tasks/<ID>/outcome.md`와 `git -C <worktree> log --oneline main..<branch>`)
  6. `작업 보드`
  - 수락기준 목록과 AC별 증거는 카드에 싣지 않고 outcome.md에만 남습니다.
  - 보드 링크는 알림 때마다 herdr `agent list`의 현재 pane으로 다시 구합니다.
- **카드와 머지 버튼**: 위 문구는 알림 미리보기·현황판·로그가 쓰는 `text`입니다. Discord에는 같은 알림이 제목·칸·본문 카드(embed)로 보입니다.
  - 카드 종류는 다음과 같습니다.
    - 접수 `🚀 접수 · <제목>`: 호스트·에이전트·위험·브랜치·수락기준 수
    - Outcome 도달 `🔍 머지 대기 · <제목>`: 수락기준 n/m·재실행 검사 p/q·브랜치·워커, 요약·경고·오너 멘션
    - 막힘 `🚧 막힘 · <제목>`: 단계·브랜치
    - 리뷰 대기 `⏳ 리뷰 대기 · <제목>`: 대기 시간·브랜치
    - 에이전트 없음 `👻`·워커 대기 `⏸`·nudge 상한 `🔁` 카드
  - Outcome 도달과 리뷰 대기 카드에는 `머지` 버튼(primary)과 `머지 = close → ff merge → push → 정리 · 재시작은 포함 안 됨` 줄이 붙습니다.
  - 버튼 한 번은 그 스레드에 "머지해"라고 답한 것과 같습니다.
    - 봇이 스레드에 `🔘 머지 (버튼)` 표시 글을 올리고 오너 글 `머지해`를 넣습니다.
    - 그 스레드 세션이 지금처럼 오너 승인 규칙대로 close·머지·push를 합니다(새 권한 없음).
    - 카드는 버튼이 빠지고 `▶ 머지 요청됨 · HH:MM`(봇 시간대)으로 바뀝니다.
  - 예외 처리는 다음과 같습니다.
    - 같은 카드를 다시 누르면 아무것도 하지 않습니다(`task_merge_ignored reason=duplicate`).
    - review가 아닌 작업·없는 작업은 `task_merge_ignored`를 남기고 카드에 이유를 적습니다.
    - 스레드에 넣지 못하면 `task_merge_inject_rejected`를 남기고 카드가 `⚠️ 머지 요청을 넣지 못함 — 스레드에 "머지해"라고 답해 주세요`로 바뀝니다.
    - 오너가 아닌 사용자의 클릭은 다른 버튼처럼 거부됩니다.
- **막힘 카드의 `추천대로` 버튼**: 에이전트가 `recommend`를 적은 막힘 카드에는 `추천대로` 버튼(primary)과 `추천대로 = 위 추천 그대로 진행 · 다른 결정은 이 스레드에 답장` 줄이 붙습니다. 추천이 비어 있으면 버튼이 없습니다.
  - 버튼 한 번은 그 스레드에 "추천대로"라고 답한 것과 같습니다.
    - `🔘 추천대로 (버튼)` 표시 글과 오너 글 `추천대로 (추천: <카드의 추천 300자>)`가 들어갑니다.
    - 카드는 버튼이 빠지고 `▶ 추천대로 진행 요청됨 · HH:MM — 추천: <120자>`로 바뀝니다.
  - 예외 처리는 다음과 같습니다.
    - 같은 카드 재클릭은 `task_recommend_ignored reason=duplicate`입니다.
    - 이미 막힘이 아닌 작업·없는 작업은 `task_recommend_ignored`와 카드의 `이미 처리됐거나 막힌 상태가 아님 (…)`입니다.
    - 스레드에 넣지 못하면 `task_recommend_inject_rejected`와 `⚠️ 추천을 넣지 못함 — 스레드에 "추천대로"라고 답해 주세요`입니다.
  - 알림 문구(`text`)는 버튼과 상관없이 그대로입니다.
- 그 밖에 다음 알림이 키당 한 번씩 올라옵니다.
  - spec 변경 경고
  - 30분 넘는 갱신 지연 시 에이전트 리마인더(30분에 한 번)
  - herdr가 `working`으로 보는 워커가 45분 넘게 갱신이 없으면, 화면 끝을 붙인 스레드 알림(한 번)
  - 2시간 넘으면 스레드 알림
  - 읽기 3회 연속 실패 알림
- 리마인더와 재촉의 세부 동작은 다음과 같습니다.
  - 리마인더는 herdr `agent list`의 에이전트 상태가 `working`·`blocked`이면 끊지 않고 미뤘다가(`task_remind_deferred`) 쉬는 상태가 된 첫 스윕에 보냅니다. 상태를 묻지 못하거나 `unknown`이면 그대로 보냅니다.
  - 에이전트가 턴을 끝내(`idle`·`done`) Outcome 미도달이면 30분을 기다리지 않고 다음 스윕에 재촉을 보냅니다.
    - 재촉에는 미충족 이유 목록(앞 8개, 줄마다 200자)이 담깁니다.
    - 같은 이유 묶음으로는 한 번만 보냅니다.
    - 30분 리마인더에도 같은 목록이 붙습니다.
    - 한 스윕에 에이전트로 가는 프롬프트는 최대 1회입니다.
  - herdr에 에이전트가 없으면 리마인더 대신 `👻 에이전트 없음` 알림(오너 멘션, `taskSpec:{id}` 재개 안내)을 스레드에 한 번 올립니다. 재개 뒤 다시 사라지면 다시 한 번 올립니다.
  - PROGRESS `updated`가 미래면 지금 시각으로 보고 `task_updated_future` 경고를 남깁니다.
- **워커 대기 알림**(herdr로 도는 워커): herdr가 에이전트를 `blocked`(질문·승인 창 대기나 오류 정지)로 보고하면 다음 스윕(최대 1분)에 `⚠️ 워커 대기 · <제목>` 알림을 스레드에 한 번 올립니다.
  - 알림에는 오너 멘션, 화면 끝 12줄 코드 펜스(비밀값 모양은 가림, 읽지 못하면 `읽지 못함`), 끝에 `작업 보드` 링크가 들어갑니다.
  - 대기 중인 에이전트는 herdr가 새 프롬프트를 거부하므로(`agent_blocked`) herdr 화면에서 직접 답합니다.
  - 같은 대기에는 다시 올리지 않습니다. `working`·`idle` 등으로 바뀐 뒤 다시 대기하면 한 번 더 올립니다.
  - 상태를 묻지 못한 스윕은 대기를 끝난 것으로 보지 않습니다. 동결 중에도 올라갑니다.
  - 재시작하면 아직 대기 중인 작업에 한 번 더 올라올 수 있습니다.
- **전달 확인**(herdr로 도는 워커; headless 워커는 Mailbox에 바로 넣음): 후속 지시·재개·리마인더는 `herdr agent prompt --wait --until working --until blocked --timeout 15000`으로 보내 에이전트가 움직이는지 봅니다.
  - 시작이 관측되지 않으면(`agent_prompt_stalled`·`timeout`) 다음과 같이 처리합니다.
    - 후속 지시: "전달은 했지만 작업 시작이 확인되지 않았습니다(<코드>)"로 알립니다.
    - 재개: "(시작 확인 안 됨)"으로 알립니다.
    - 스윕 리마인더: 보낸 것으로 쳐서 30분 안에 다시 보내지 않습니다(`task_remind_unconfirmed`).
  - `--wait`를 모르는 옛 herdr에는 플래그 없이 한 번 더 보냅니다.
  - 로컬 시작에서 `agent start`가 실패하면 그 시작이 만든 워크스페이스를 닫습니다.
- 미충족 재촉은 등록(또는 마지막 재개) 뒤 4회까지만 보냅니다.
  - 5번째부터는 보내지 않고 스레드에 `⚠️ nudge 상한` 알림(오너 멘션, 남은 조건 목록)을 재개 전까지 한 번 올립니다. 동결 중에도 올립니다.
  - `taskSpec:{id}`로 재개하면 다시 4회를 셉니다.
  - 30분 리마인더는 그대로입니다.
- **재개 점검**: `taskSpec:{id}`로 재개할 때 봇이 PROGRESS.md와 워크트리 git을 대조합니다.
  - 다음 항목은 `재개 전 점검: …. 저장소 상태를 믿고 PROGRESS.md를 먼저 고친 뒤 잇는다.`로 재개 프롬프트와 도구 결과에 실립니다.
    - PROGRESS.md 마지막 커밋 뒤에 쌓인 코드 커밋(`docs/tasks/` 밖을 건드린 커밋)
    - 빈 `next`
    - 단계 목록에 없는 `current`
    - 증거 없는 완료 단계(5개까지, 나머지는 `외 N개`)
  - 미커밋 변경은 지시 없는 `참고: ….`로 같은 곳에 실립니다(`task_resume_check` 로그).
  - 읽지 못해도 재개는 막지 않고 `점검 읽기 실패: <오류>`를 적습니다.
- **재개 이해 알림**: 재개 프롬프트는 에이전트에게 다른 일보다 먼저 PROGRESS.md `restated`에 `과제 / 첫 next / 완료 조건`을 한 줄로 쓰게 합니다.
  - 스윕은 처음 보는 `restated` 값을 스레드에 `🔁 재개 이해: <값>`으로 한 번 올립니다. 게시에 실패하면 기록하지 않고 다음 스윕에 다시 올립니다.
  - 재개 뒤 PROGRESS `updated`는 바뀌었는데 `restated`가 비었거나 재개 전과 같으면 `⚠️ 재개 뒤 PROGRESS는 갱신됐지만 재개 이해(restated)가 없습니다`를 재개당 한 번 올립니다.
- `review` 상태로 24시간이 지난 작업은 스레드에 `🔍 리뷰 대기 <N>시간` 알림(오너 멘션, 머지·취소 안내)을 24시간마다 한 번 올립니다. 동결 중에도 올립니다. review 작업은 다시 판정하거나 herdr에 묻지 않습니다.
- 로컬 신규 작업은 `repo`의 상위 디렉터리가 있는 디스크의 여유가 5GiB 미만이거나 10% 미만이면 등록·워크트리·에이전트를 하나도 만들지 않습니다. 대신 `시작 거부: 디스크 여유 부족 (<경로> free_gib=<n> pct=<n>, 기준 5GiB·10%)`을 돌려줍니다. 원격 호스트 작업과 재개는 디스크를 보지 않습니다.
- **비밀값 가림**: 토큰 모양 문자열과 알려진 비밀 값을 `[REDACTED]`로 바꾼 뒤 원장·4문서·접수 카드에 씁니다.
  - 등록 때 가리는 대상은 다음과 같습니다.
    - taskSpec의 `title`·`goal`·`background`·`assumptions`·`scope`·`exclusions`·`falsePasses`
    - 수락기준의 `[check: …]` 앞 글
    - `context.md`의 요청 원문
  - 스윕도 PROGRESS.md의 `blocked_reason`·`question`·`recommend`·`impact`·`current`·`next`·`restated`와 outcome.md `## 요약`을 같은 방식으로 가린 뒤 원장 기록과 카드에 씁니다. 워크트리 파일 자체는 고치지 않습니다.
- 수락기준의 `[check: …]` 블록은 재실행 명령이 바뀌지 않게 가리지 않습니다.
  - 그 안에 가려질 문자열이 있으면 `taskSpec 수락기준 AC-n의 [check:] 명령에 비밀값으로 보이는 문자열이 있습니다 — 환경변수나 파일 경로로 넘기세요`로 등록을 거부합니다.
  - 거부할 때 원장 행·워크트리·브랜치를 만들지 않고, 메시지에 원문을 넣지 않습니다.
- 진행 중인 작업을 에이전트 이름으로 조회하면(`jabbu_dispatch {host?, mode:"worker", name:"t-…"}`) 워커 출력(헤드리스는 마지막 답) 뒤에 `AC n/m · 단계 n/m · status · 마지막 갱신` 한 줄이 붙습니다.
- 완료 처리는 사람만 합니다. 봇 경로(도구·스윕)는 `done`·`cancelled`로 바꾸지 못하고 ledger가 거부합니다.
- 상태가 바뀔 때마다(등록 포함) 같은 트랜잭션에서 `task_transitions`에 한 줄이 쌓입니다.
  - 한 줄에는 `from→to`·`actor`(bot/human)·사유·시각이 들어갑니다.
  - 고치거나 지우지 않습니다. 기동 전 실패로 등록을 되돌릴 때만 함께 지웁니다.
  - `tasks show`의 `history` 배열로 보입니다. 도입 전 작업은 빈 배열입니다.

```sh
bun src/main.ts tasks list [--json]
bun src/main.ts tasks show <T-…>                        # 레지스트리 행 + 상태 전이 기록(history) + 지금 판정
bun src/main.ts tasks check <T-…>                       # 지금 판정; 실행 중인 데몬이 스윕과 같은 게시·반응을 합니다
bun src/main.ts tasks land <T-…>                        # 판정 단계(`review`)에서 멈춘 반영을 머지 버튼과 같은 경로로 다시 시도합니다(데몬이 떠 있어야 함)
bun src/main.ts tasks close <T-…> --as done|cancelled   # 사람 전용. 반응을 ✅/❌로 바꾸고 스윕 대상에서 뺍니다
bun src/main.ts tasks pause <T-…>                       # 오너 멈춤: 스윕의 재촉·stale 알림·자동 머지를 보류하고 워커에 Esc를 보냅니다(스레드의 `멈춰`와 같음)
bun src/main.ts tasks resume <T-…>                      # 멈춤을 풉니다(스윕 보류만 풀고 워커에 재개 프롬프트는 보내지 않음)
```

`tasks check`는 데몬 답을 `[check:]` 신호 수 × 900초 + 60초까지 기다립니다.

- 소켓이 없거나 연결이 거부되면 "daemon not reachable — judging only, nothing posted"와 함께 로컬에서만 판정합니다.
- 요청은 보냈는데 답이 그 안에 안 오면 "응답 지연 — 게시 여부 모름"을 알리고 로컬 재판정은 하지 않습니다(종료 코드 1).

`tasks land <T-…>`는 `review` TASK만 받습니다(다른 상태는 종료 코드 2).

- 데몬이 머지 버튼과 같은 반영 함수를 한 번 부르고, 결과를 한 줄 JSON으로 돌려줍니다.
  - 돌던 게이트는 멈춥니다.
  - 무결성 경고는 버튼과 똑같이 반영을 막습니다. 우회 옵션은 없습니다.
- 클릭한 카드가 없으므로 결과 카드를 TASK 스레드에 새로 올립니다. 핸드오프면 `🔘 머지 (tasks land)` 표지와 "머지해"를 올립니다.
- 다음 경우는 종료 코드 2로 거절합니다.
  - 반영 중이면 `in_flight`입니다.
  - 재시작 대비 `draining` 중입니다.
  - 게이트를 멈추는 사이 상태가 바뀌었습니다.
- 소켓이 없으면 "데몬이 떠 있지 않음"을 냅니다(종료 코드 1, 아무것도 반영하지 않음).
- 답이 `[check:]` 신호 수 × 900초 + 660초 안에 안 오면 "응답 지연 — 반영이 아직 진행 중일 수 있음, `tasks show <ID>`로 확인"을 냅니다(종료 코드 1).

`close`는 워크트리와 브랜치를 지우지 않습니다. 리뷰·merge 뒤에 사람이 정리합니다(원격 작업이면 그 호스트에서).

```sh
git -C <repo> merge task/T-…
git -C <repo> worktree remove <repo>-t-yyyymmdd-nn
git -C <repo> branch -d task/T-…
```

### `[TASK]` 자동 머지

`[TASK]`가 Outcome에 도달하면 봇은 보통 `🔍 머지 대기` 카드에 `머지` 버튼을 달고 오너의 "머지해"를 기다립니다.

config `taskAutoLand`를 넣으면 아래 조건을 **모두** 채운 TASK는 코어가 모델 턴 없이 직접 반영합니다.

- 필요하면 rebase하고 증거 해시를 치환합니다.
- 그 뒤 close → ff 머지 → push → 워크트리 정리 순으로 진행합니다.

판단이 필요한 경우에만 봇이 그 스레드에 "머지해"를 넣어 모델 턴으로 넘깁니다. 카드는 질문 대신 `🚚 자동 머지` 알림이 됩니다. 서비스 반영(재시작)은 머지에 포함되지 않습니다.

아래 조건을 모두 채워야 합니다.

- 봇이 도는 호스트의 TASK입니다. `dispatchHosts`의 원격 TASK는 설정과 관계없이 늘 오너에게 묻습니다.
- TASK 저장소의 git 공통 디렉터리(`git rev-parse --git-common-dir`)가 `repos` 항목 하나와 같습니다. 같은 저장소의 다른 워크트리는 맞고, 이름만 비슷한 다른 저장소는 맞지 않습니다.
- 위험등급이 `maxRisk`(기본 `L2`) 이하입니다.
- 봇이 워크트리에서 직접 다시 돌린 `[check: …]` 검사가 1개 이상이고 모두 통과했습니다.
- 무결성 경고와 "같은 커밋 증거" 경고가 없습니다.
- 봇이 동결(`jabbu-pocket freeze`) 상태가 아닙니다.

하나라도 못 채우면 `머지` 버튼 카드가 `자동 머지 안 함: <이유>` 줄과 함께 올라옵니다. 자동 투입이 실패하면 `⚠️ 자동 머지를 시작하지 못해 직접 정해 주세요.` 줄이 붙은 같은 카드가 올라옵니다. `jabbu-pocket reload`로 바로 켜고 끕니다(재시작 불필요).

```json
"taskAutoLand": { "repos": ["/home/me/work/jabbu", "/home/me/work/home-bot"], "maxRisk": "L2" }
```

재실행 검사는 수락기준 끝의 `[check: …]`이고, 명령은 JSON argv로 씁니다.

- `[check: command ["bun","run","check"]]`는 받아들입니다.
- `[check: bun run check]`는 TASK 등록 때 거부됩니다.
- 화면·시각 산출물 작업은 수락기준 끝에 `[check: file <캡처 경로>]`나 `[check: command ["bun","run","ui-smoke"]]`를 붙입니다. 호스트가 캡처 증거를 직접 확인하게 하기 위해서입니다.

**코어 반영 절차.** 로컬 `[TASK]`(자동 머지와 Outcome 카드 `머지` 버튼)는 코어가 모델 없이 반영합니다.

1. 기준 브랜치가 앞서 있으면 task worktree에서 rebase합니다.
2. outcome.md·PROGRESS.md의 옛 증거 해시를 patch-id로 짝지어 바꾼 커밋을 더합니다.
3. 그 끝을 SHA로 고정해 다시 판정합니다(재실행 검사·무결성).
4. 레인과 같은 lander로 ff 머지·push·worktree/브랜치·워커(herdr 행이면 herdr 워크스페이스) 정리·`done`(기록 actor `core-land`)까지 합니다.

push가 거부되면 머지·`done`은 그대로 두고 "손으로 push" 경고 카드만 올립니다.

**모델 턴으로 넘기는 경우(handoff).** 판단이 필요한 경우만 스레드에 "머지해"를 넣어 모델 턴으로 넘깁니다(handoff).

- rebase 충돌
- 짝 없는 증거 해시
- rebase 뒤 변경 유실
- worktree에 커밋 안 된 변경(추적 안 된 파일 포함)
- 실제 라이브 체크아웃일 수 있는 `origin`
  - `host:path`인데 `.git`으로 끝나지 않는 원격입니다.
  - 또는 `receive.denyCurrentBranch`가 `ignore`·`updateInstead`인 로컬 체크아웃입니다.
  - 평범한 로컬 경로·bare 저장소는 해당 없습니다.
- 재판정 문제·무결성 경고·판정 오류
- 검증 뒤 브랜치 이동
- 원격 호스트 `[TASK]`는 언제나 모델 턴입니다.

반영 직전에 동결·멈춤·`autoland.hold`·상태 변화가 보이면 아무것도 넣지 않고 멈춥니다. 같은 `[TASK]`의 자동 머지·버튼은 한 번에 하나만 돕니다(넘긴 "머지해" 턴이 끝날 때까지 포함). 그 사이 호출은 "이미 반영 중"으로 끝납니다.

작업 레인도 같은 `taskAutoLand`를 쓰지만 머지는 대화 세션이 아니라 코어가 직접 합니다. 조건과 절차는 [작업 레인](#작업-레인)의 "머지"를 보세요.

#### 레인 자동 머지 전 독립 리뷰 (`review`)

`taskAutoLand`에 `review`를 넣으면 작업 레인은 자동 머지 직전에 독립 리뷰를 한 번 받습니다. 기본은 꺼져 있습니다(`review` 없음 = 지금처럼 리뷰 없이 자동 머지).

로컬 `[TASK]`에는 `review.confident` 밴드(위험등급이 `maxRisk`보다 높고 `confident.maxRisk` 이하)일 때만 적용됩니다.

- 그 `[TASK]`는 Outcome 도달 뒤 브랜치 끝 커밋을 같은 독립 리뷰로 한 번 읽습니다.
- `CLEAR`(확신도 `minConfidence` 이상) 뒤 `qa`(아래)가 있으면 실행 QA까지 `PASS`여야 코어가 반영합니다.
- `maxRisk` 이하 `[TASK]`는 리뷰하지 않습니다.

`taskAutoLand`에 `qa`를 넣으면, 리뷰가 `CLEAR`인 레인·밴드 `[TASK]` 가운데 위험등급이 `minRisk`(기본 `L3`) 이상인 것은 실행 QA를 거칩니다.

- 분리된 worktree(클레임 커밋을 detached로 복사)에서 `omp -p --model <model>`가 `--config <overlay>`로 한 번 실행됩니다.
- 그 커밋의 `PASS` 영수증이 있어야 묻지 않고 머지합니다.
- `overlay`는 존재하는 절대경로 파일이어야 합니다.
- `model`은 `cursor/`로 시작할 수 없습니다.
- `timeoutMs`는 기본 600000, 최대 1800000입니다.
- `FAIL`·시간 초과는 `자동 머지 안 함` 카드로 갑니다.
- `qa`가 없으면 QA 없이 지금처럼 동작합니다.
- 주의: `qa.overlay`가 다른 설치본 홈의 파일을 가리키면 그 홈이 옮겨지거나 지워질 때 이쪽 config 로드·apply가 함께 막힙니다(`config_invalid field=taskAutoLand.qa.overlay`).

```json
"taskAutoLand": { "repos": ["/home/me/work/jabbu"], "maxRisk": "L2", "review": { "model": "anthropic/claude-sonnet-5-5:medium", "timeoutMs": 600000 } }
```

- `model`(필수, 빈 문자열 불가, `cursor/`로 시작하면 거부)은 `omp --model`에 그대로 넘어갑니다. 마지막 줄 `VERDICT:` 형식을 잘 지키는 모델을 고르세요(예시는 sonnet).
- `timeoutMs`는 양의 정수이고, 기본 600000(10분), 최대 1800000입니다.
- `review`의 다른 키는 거부됩니다.
- 다른 자동 머지 조건을 모두 채운 레인이 닫히면, 코어가 클레임 커밋에 고정한 새 `omp -p`(읽기 전용 도구 `read,grep,glob`, 아래 격리 적용)를 띄웁니다.
  - 리뷰어는 스펙(레인 제목·브리프·수락기준) → 기준 브랜치와의 merge-base부터 클레임 커밋까지의 diff → 봇이 다시 돌린 `[check:]` 결과 순으로 읽습니다. 레인의 보고는 마지막에 대조만 합니다.
  - 리뷰는 데몬 전체에서 한 번에 하나씩 백그라운드로 돕니다.
- 마지막 줄이 `VERDICT: CLEAR`면 그 커밋의 영수증이 레인에 남고, `🚚 자동 머지` 카드에 `🔎 독립 리뷰 CLEAR · <모델>` 줄이 붙어 머지됩니다.
  - `VERDICT: BLOCK`이면 `자동 머지 안 함: 독립 리뷰 BLOCK`과 리뷰 지적 인용이 붙은 버튼 카드가 올라옵니다.
  - 시간 초과·종료 코드 오류·VERDICT 줄 없음/여러 줄이면 `독립 리뷰 확인 불가(<이유>)` 카드가 올라옵니다.
- 리뷰어는 `VERDICT` 줄 바로 위에 `CONFIDENCE: <0~1>`(판정이 맞을 확률) 한 줄을 씁니다.
  - 형식이 맞는 한 줄일 때만 영수증에 남고, 카드·이벤트에 소수 둘째 자리로 붙습니다(`🔎 독립 리뷰 CLEAR 0.92 · <모델>`).
  - 없거나 형식이 틀려도 판정은 그대로 유효합니다.
  - 리뷰어는 `--model`로 준 모델로만 답합니다(overlay가 `retry.modelFallback: false`로 omp 모델 폴백을 끔).
- **확신도 자동 머지(`review.confident`)**: `"review": { "model": "…", "confident": { "maxRisk": "L3", "minConfidence": 0.85 } }`처럼 넣으면 다음과 같이 동작합니다.
  - 위험등급을 **명시한** 레인 가운데 `maxRisk`보다 높고 `confident.maxRisk` 이하인 레인도 리뷰를 받습니다.
  - 리뷰가 `CLEAR`이면서 확신도가 `minConfidence` 이상이면 묻지 않고 머지합니다.
  - 확신도가 없거나 낮으면 `독립 리뷰 CLEAR(확신도 0.80 < 0.85, 위험 L3)` 사유의 버튼 카드가 올라옵니다.
  - `confident.maxRisk`는 `maxRisk`보다 높아야 합니다.
  - `minConfidence`는 0보다 크고 1 이하인 수입니다.
  - 등급을 붙이지 않고 연 레인(`L3`로 취급)과 `confident.maxRisk`보다 높은 레인은 리뷰 없이 위험 사유만 단 버튼 카드로 갑니다.
  - 켜는 순서: 먼저 `review`만 켜서 2주 동안 카드의 확신도 분포를 본 뒤 `confident`를 더하세요.
- 오너가 누르는 `머지`·"머지해"는 리뷰 결과와 관계없이 그대로 머지합니다(오너가 리뷰어입니다). 지적을 고치게 하려면 `!reopen <지시>`를 쓰세요. 다시 클레임하면 새 커밋을 다시 리뷰합니다.
- 같은 커밋은 재시작 뒤에도 다시 리뷰하지 않습니다. 리뷰 도중 데몬이 멈추면 영수증 없이 끝나고 다음 기동 뒤 다시 돕니다.
- 리뷰한 diff는 `<jabbu home>/reviews/<레인 ID>-<커밋 12자>.diff`(0600)에 남고, 레인이 머지·폐기·`!reopen`되면 지워집니다.
- 리뷰어 격리: 리뷰어는 레인 worktree가 아니라 빈 임시 디렉터리(`reviews/<레인 ID>-<커밋 12자>.cwd/`, 0700)에서 돕니다.
  - `--config <overlay>`(`.omp.yml`, 0600)를 받습니다. 디스커버리 공급자 전부 끔·프로젝트 MCP 끔·autolearn 끔·memory off입니다.
  - `--no-extensions --no-skills --no-rules --no-context-files`도 받습니다.
  - 그래서 worktree의 `.omp/extensions`·`.mcp.json`·`AGENTS.md`·`SYSTEM.md`·`.env`는 리뷰어의 설정·확장·지시·환경이 되지 않습니다. worktree 파일은 절대경로 read·grep·glob으로만 읽힙니다.
  - overlay와 빈 디렉터리는 리뷰가 어떻게 끝나든 지워집니다.
- 남는 한계: 목표는 레인 파일이 리뷰어의 설정·확장·지시·환경이 되는 경로를 막는 것입니다.
  - 리뷰어가 `read`로 worktree 밖 시스템 파일(데몬 OS 사용자가 읽을 수 있는 모든 파일)을 조회하는 위험은 완전히 막히지 않습니다. OS 수준 샌드박스가 아니기 때문입니다.
  - `[check:]`는 원래 레인 코드를 데몬 권한으로 실행합니다.

### PR 자동 인테이크 (`pr-intake`)

`jabbu-pocket pr-intake`는 설치본 저장소의 열린 PR을 리뷰→수정→머지 순으로 한 번 훑는 인테이크 상태머신입니다.

- draft와 필수 체크가 진행 중인 PR은 대상에서 제외합니다(skipped).
- CI 미통과·머지 충돌·수정 라운드 상한(기본 2회) 초과는 사유와 함께 blocked로 기록합니다.
- 미해결 리뷰가 있으면 사유를 PR 코멘트로 세탁해 올리고 수정을 기다립니다. 비신뢰 GitHub 텍스트는 1줄로 평탄해 인용 펜스로 감쌉니다.
- 머지는 autoMerge 정책과 필수 체크 통과, 미해결 리뷰 0건을 모두 채웠을 때만 합니다.

실행 방식은 다음과 같습니다.

- 기본은 dry-run입니다. 아무것도 호출하지 않고 PR마다 판정 줄(`pr-intake pr=<번호> state=<상태> action=<동작> reason=<사유>`)과 요약(`pr_intake_done …`)만 출력합니다.
  - `--apply`는 상태 파일(`<home>/pr-intake-records.json`)에 전이를 저장하고, 리뷰 코멘트·머지 호출을 실제로 합니다.
- 상태는 PR마다 head SHA·리뷰 커서(마지막 스레드 코멘트 id)를 기억해, 같은 head와 리뷰 커서를 다시 알려 주는 중복 처리를 막습니다.
- `--repo <owner/name>`(기본은 origin 원격)과 `--limit <n>`(기본 50)을 받습니다.
  - 수정 커밋을 스스로 만들지는 않습니다(`ports` 주입으로 확장). 그래서 기본 포트에서 미해결 리뷰가 남은 PR은 코멘트를 달지 않고 사유와 함께 blocked로 정지합니다.
  - 머지는 `mergeStateStatus`가 `CLEAN`일 때만 시도합니다. `UNKNOWN`이면 이번 스윕을 건너뛰어 다음 스윕에서 다시 봅니다.

### 작업 레인

`작업: <제목> @<프로젝트 절대경로>`를 보내거나 채팅 세션이 host tool `jabbu_work_start`를 부르면, 레인이 별도 스레드로 열립니다. 레인은 그 경로가 속한 git 저장소에 레인 전용 worktree를 만들어 일합니다.

- 모델이 스스로 레인을 여는 경우는 다음 셋뿐입니다.
  - 오너가 레인을 달라고 했을 때.
  - 그 일이 오너와 주고받을 스레드를 따로 가져야 할 때.
  - 결과를 외부 저장소 PR로 내보내야 할 때(`externalPr`).
- 그 밖의 긴 구현은 `[TASK]` 위임(`jabbu_dispatch`)이 기본입니다.
- 레인마다 ID `L-YYYYMMDD-NN`(봇 시간대 날짜)이 붙습니다.
  - 저장소 옆 `<저장소>-l-yyyymmdd-nn` worktree에서 브랜치 `lane/L-YYYYMMDD-NN`으로 일합니다.
  - 경로가 저장소 하위 디렉터리였으면 worktree 안의 같은 하위 경로에서 일합니다.
  - 저장소 체크아웃 자체는 건드리지 않습니다.
  - git 저장소가 아니거나, HEAD가 분리돼 있거나, 저장소 경로에 영숫자·`_ . / -` 밖의 문자가 있으면 시작하지 않습니다.
- 레인은 `🔄 제목` 루트와 `⏳` 상태 메시지(15분마다, 단계 보고 시 바로 갱신)를 갖고, 진행은 `jabbu_lane_progress`로 보고합니다.
  - 보고에는 `evidence: {file}`이 필요합니다. 레인 worktree 안의 일반 파일이어야 하고, 심볼릭 링크·worktree 밖 경로는 거부합니다.
  - 코어가 그 파일의 sha256을 계산해 보고와 함께 기록합니다(현황판 레인 줄의 툴팁).
  - 증거가 없거나 확인에 실패하면 `progress not recorded: <이유>`를 돌려주고 기록하지 않습니다.
  - 오너에게 결정을 묻는 `needsOwner: true` 보고만 증거 없이 받습니다.
- 동시에 최대 4개까지 열립니다. 레인마다 worktree가 따로라 같은 저장소에도 여러 레인이 함께 열립니다.
- **레인 게시판**: 레인 세션과 Discord 오너 대화 세션은 `jabbu_board_post`(`text`, `channel`, `replyTo`, `mentions`)·`jabbu_board_read`(기본 20개, 최대 100개)로 짧은 사실(고치는 파일, 인터페이스 변경, 찾은 결함)을 나눕니다.
  - 채널은 `general`과 열린 레인 저장소의 `repo:<절대경로>` 둘뿐입니다. 그 밖의 채널이나 다른 채널 글의 `replyTo`는 도구 오류입니다.
  - 본문은 redact 뒤 2,000자로 자릅니다.
  - 레인 세션은 안 읽은 글이 있으면 다음 턴 프롬프트 앞에 `[jabbu 게시판] 새 글 N개 (<채널>)` 머리와 최근 3개 본문을 받습니다.
    - 본문은 글마다 200자까지이고 인용 펜스로 감쌉니다(자료이지 지시 아님).
    - 실린 글만 읽음으로 넘어갑니다.
    - 3개를 넘는 글은 개수만 알리고 `jabbu_board_read`로 읽습니다(같은 글은 한 번만, 자기 글·닫힌 레인 제외).
  - 글에 `mentions`(레인 이름 최대 3개, 중복은 하나로, 본문의 `@`는 읽지 않음)를 주면 그 레인을 깨웁니다.
    - 글의 채널을 읽는 열린 레인(자기 자신 제외)만 부를 수 있고, 아니면 도구 오류입니다.
    - 코어가 글 본문 없는 고정 안내 한 줄(`board-mention`)을 그 레인에 보냅니다. 레인이 턴 중이어도 실행 중인 턴에 끼워 넣습니다.
    - 중지·완료 주장 중인 레인, 동결 중, 코어 rebase 중이면 보내지 않습니다(`held`).
    - 같은 레인을 10분 안에 다시 부르면 깨우지 않고 다음 턴 알림으로만 갑니다(`throttled`).
    - 결과(`woke`·`throttled`·`held`·`failed`)는 도구 반환문과 `lane_board_wake` 로그에 남습니다.
    - 멘션된 글은 그 레인의 다음 턴 알림에 `@나`로 먼저 실립니다.
  - 오너 대화 세션은 멘션 대상이 아닙니다. 자동 알림도 붙지 않으므로 `jabbu_board_read`로 직접 읽습니다.
  - `after`로 특정 글 뒤만 보면 그 채널에서 아직 안 읽은 구간은 읽음으로 넘기지 않습니다. 그래서 다음 기본 읽기에 그 구간이 다시 나옵니다.
  - 피어 글이 들어온 대화에는 이 도구가 없습니다.
- `jabbu_work_start`는 다음 인자를 받습니다.
  - `acceptance`: 수락기준 문자열 목록입니다.
    - 수락기준 끝에 `[check: command ["bun","run","check"]]`(또는 `file <경로>`)를 붙일 수 있고, 형식이 틀리면 시작하지 않습니다.
    - `작업: …` 메시지로 연 레인은 수락기준이 없습니다.
  - `risk`: `L0`~`L4`이고, 생략하면 `L3`입니다.
  - `scope`: 레인이 바꿀 수 있는 저장소 상대 glob 목록입니다. 클레임 때 커밋이 바꾼 파일을 모두 대조해 밖의 파일이 있으면 자동 머지를 막고, 카드에 `범위 밖 N개`를 보입니다. 없으면 검사하지 않습니다.
  - `model`: `high`|`middle`|`low`이고, `lanes.models`의 등급입니다.
    - `model`을 생략하면 위험 등급이 정합니다: `L0`~`L1` low, `L2` middle, `L3` 이상·등급 없음 high. `L3` 이상은 `model`을 줘도 항상 high입니다.
  - `tierReason`: 그 등급을 고른 이유 한 줄입니다. 카드에 보입니다.
  - `tierConfidence`: 0~1, 등급 판정 확신도입니다.
- **선행 예약(`after`)**: `jabbu_work_start`에 `after`(같은 저장소의 선행 레인 이름 1~3개)를 주면 레인을 띄우지 않고 그 인자(브리프·`scope` 등)를 굳혀 예약합니다(24시간 유효).
  - 점검(tick)마다 선행 레인의 현재 상태를 장부에서 다시 읽습니다. 모두 `landed`(레인 밖에서 머지돼 닫힌 것 포함)면 예약한 스레드에 `▶ 시작 가능` 카드(`▶ 시작`·`✖ 취소`)를 올립니다. 자동으로 시작하지는 않습니다.
  - 선행이 폐기·머지 막힘·push 안 됨이면 예약은 기다리고 그 사실을 한 번 알립니다(`✖ 취소` 버튼 포함).
  - `▶ 시작`은 시작 직전에 선행과 만료를 다시 보고, 통과하면 굳힌 인자로 레인을 엽니다.
  - 없는 레인·다른 저장소·이미 폐기된 선행·같은 이름(순환)은 예약 때 거부합니다.
  - 버튼은 오너만 누를 수 있습니다.
- 레인은 커밋하고 `jabbu_claim_done`을 불러야 닫힙니다.
  - 미커밋 변경이 남았거나, 시작 커밋 뒤 새 커밋이 없거나, 커밋이 그 저장소에 없으면 거부하고 사유를 레인에 되돌립니다.
  - 그다음 `[check: …]`가 있으면 코어가 worktree에서 하나씩 직접 다시 실행합니다. 하나라도 실패하면 `check AC-n 실패` 사유로 되돌립니다.
  - 클레임 커밋이 worktree HEAD가 아니면 검사 없이 되돌립니다. 같은 커밋은 다시 검사하지 않습니다.
  - 검사를 바로 못 돌렸으면 5분 뒤 다시 판정합니다.
- **할 일 심기**: 새 레인 세션의 첫 턴 직전에 코어가 omp 할 일 목록(RPC `set_todos`)을 넣습니다.
  - `수락기준` 단계: 수락기준마다 `AC-n: <글>` 하나입니다. `[check: …]` 꼬리는 뺍니다.
  - `마무리` 단계: `변경 모두 커밋`, `jabbu_claim_done 호출`입니다.
  - 수락기준이 없으면 `마무리`만 넣습니다. 이어 가는 세션·`!reopen`에서는 넣지 않습니다.
  - 첫 프롬프트의 `수락기준:` 본문은 그대로 갑니다.
  - `agent`가 `agy`면 할 일 목록이 없어 넣지 않습니다(`set_todos_unsupported` 로그).
  - 넣기가 실패해도 경고 로그(`lane_set_todos_failed`)만 남기고 턴은 그대로 돕니다.
- **자동 재촉 없음**: 레인 턴이 완료 주장 없이 끝나도 코어는 레인에 아무것도 보내지 않습니다. 끝났으면 레인이 `jabbu_claim_done`을 부릅니다. 오너 결정이 필요하면 `jabbu_lane_progress`를 `needsOwner: true`로 부릅니다(현황판에 표시).
- **전달 불확실 행이 남은 레인**: 레인 스레드에 보낸 메시지가 전달됐는지 알 수 없게 되어 `!queue`의 `⚠ 전달 불확실` 구역에 남아 있는 경우입니다.
  - 코어는 그 레인에 자기가 쓰는 발신(not-done 재지시, 재개 안내, 오너 무응답 추천안 진행, rebase 안내)을 보내지 않습니다. `lane_send_fenced_uncertain` 로그(`lane`·`kind`·`uncertain`)만 남깁니다.
  - 이미 들어갔을 수 있는 입력 위에 새 지시를 겹치지 않기 위해서입니다.
  - 오너가 그 스레드에서 `!queue retry <번호>`·`!queue close <번호>`로 행을 정리하면 다음 코어 발신부터 다시 갑니다. 메일박스의 1회 알림과 `!queue` 처리는 그대로입니다.
  - 그동안 그 레인의 Outcome 카드(머지 대기·다시 작업 중·머지 결과 등, 「지난 카드」 포인터는 제외) 본문 첫 줄에 `⚠️ 전달 불확실 N건 — 코어 발신 보류 중 · /queue-jabbu에서 retry <번호> 또는 close <번호>`가 붙습니다.
  - 다른 오리진의 불확실 행은 이 레인에 영향이 없습니다.
  - 멈춤(paused) 보류(`lane_send_held_paused`)는 그대로 앞섭니다.
- **레인 지켜보기**: 서버에서 `jabbu-pocket lanes watch <레인 ID|origin> [--lines N]`이 레인(또는 대화)의 omp 세션을 읽기 전용으로 따라갑니다.
  - 사용자 글·답 글·도구 호출을 한 줄씩, 최근 N개(기본 10)를 보인 뒤 새 항목을 이어 붙입니다. Ctrl-C로 멈춥니다.
  - 데몬이 돌리는 세션 파일을 읽고, 돌고 있지 않으면 다음에 이어 갈 세션 파일을 읽습니다.
  - `jabbu-pocket lanes watch <T-YYYYMMDD-NN>`은 같은 일을 로컬 herdr `[TASK]` 워커(그 worktree의 가장 새 omp 세션)에 합니다.
- **레인 넘겨받기**: `jabbu-pocket lanes attach <레인 ID> [--wait] [--keep-paused]`가 레인 세션을 이 터미널로 넘겨받습니다.
  - 데몬이 그 레인의 턴(`--wait`: 끝날 때까지 기다림)과 omp 자식을 멈춥니다. 그다음 `omp --resume`이 레인 worktree에서 같은 세션 파일을 엽니다.
  - omp를 끝내면 레인을 돌려주고 이어 갑니다(`--keep-paused`: 멈춘 채로 둠). 그동안 스레드 메시지는 기다립니다.
  - 데몬이 돌고 있어야 합니다. 이 프로세스가 죽으면 데몬이 1분 안에 레인을 되찾습니다.
- 닫힌 레인은 머지를 기다립니다(아래 "머지"). worktree와 브랜치는 머지나 폐기가 끝날 때 지워집니다.
- git을 통과해도 다음이 완료 보고에 있으면 무결성 거부됩니다.
  - TODO/FIXME
  - 건너뛴 테스트
  - 스텁
  - 가드 삭제(대응 부정 테스트 없음)
  - 밝히지 않은 export 삭제
  - 기능 끄기(`undeclared_feature_removal`)
  - 명령 없는 "통과" 주장
  - 작업 조정 파일(`doc/boulder.json`)의 변경
- 무결성 거부의 예외 처리는 오너 승인 버튼으로만 합니다.
- 오너가 승인 카드를 거절하면 고칠 점이 워커에게 돌아갑니다.
- 답이 없어 만료되면 코드가 레인을 멈추고(현황판 "멈춤") 스레드에 한 번 알립니다.
- 같은 승인 카드를 다시 띄우지 않습니다. 카드가 떠 있는 동안 워커가 다시 완료를 알려도 만료되면 멈춥니다.
- `계속`이라고 하면 고칠 점이 워커에게 돌아갑니다. 동결 중에 `계속`하면 고칠 점은 동결이 풀릴 때 갑니다.
- 그 뒤 같은 사유로 다시 완료를 알리면 카드를 한 번 더 띄웁니다.
- 검증을 통과하면 레인이 닫히고 루트가 `🔍 제목`(머지 대기)으로 바뀝니다.
  - ✅는 머지가 끝났을 때입니다. push가 거부되면 `⚠️`, 폐기하면 `🗑`입니다.
  - 레인 등록은 장부에 있어 재시작해도 스레드가 이어집니다.
- 닫힌 레인의 스레드에 오너가 쓴 메시지(`!followup <메시지>`의 메시지 포함)는 질문으로 처리합니다.
  - 레인 세션이 답하지만 레인은 그대로 닫혀 있고, history에 `owner_question`만 남습니다. 머지·폐기가 끝나 worktree가 없는 레인의 세션은 원래 저장소에서 답합니다.
  - `!model`·`!new`·`!queue` 같은 채팅 명령은 원래대로 동작하고 history에 남지 않습니다.
  - 세션에는 답만 하고 수정·커밋·완료 주장은 하지 말라는 안내가 함께 갑니다.
  - 닫힌 레인에서 `jabbu_claim_done`·`jabbu_lane_progress`는 아무것도 바꾸지 않고 `!reopen` 안내를 돌려줍니다.
  - 안내는 프롬프트 문구라 세션이 어기면 파일 수정 자체는 막지 못합니다. 도구로 거부하는 것은 이 두 레인 도구뿐입니다.
- **레인 스레드에서 `작업:`**: 열린 레인이든 닫힌 레인이든 레인 스레드에 `작업: <제목> @<절대경로>`를 쓰면, 그 레인의 메시지로 가지 않고 새 형제 레인이 열립니다.
  - 형제 레인은 같은 채널의 자기 스레드와 자기 worktree·브랜치를 갖습니다. 시작 답(레인 스레드 링크)은 쓴 그 스레드에 옵니다.
  - 쓴 레인은 그 줄을 받지 않고 그대로 있습니다(닫힌 레인의 질문으로도 기록되지 않음). 그 레인에 남길 말은 `작업:` 줄이 아닌 메시지로 씁니다.
  - `~`·상대경로는 같은 자리에서 형식 안내로 거절합니다.
  - 레인 세션의 도구에는 여전히 `jabbu_work_start`가 없습니다.
  - 이어서 할 일을 바로 그 스레드에서 새 레인으로 시작할 때 씁니다.
- 수정을 다시 시키려면 레인 스레드에 `!reopen` 또는 `!reopen <지시>`를 씁니다.
  - 같은 세션으로 다시 열립니다(🔄).
  - 닫힐 때의 커밋이 새 기준이 되므로, 그 뒤 새 커밋과 `jabbu_claim_done` 검증을 다시 거쳐야 닫힙니다.
  - 머지됐거나 폐기된 레인은 worktree가 없어 다시 열 수 없습니다(안내만 답함). 새 작업은 `작업: …`이나 `[TASK]`로 엽니다.

**머지(Outcome 카드).** 레인이 닫히면 레인 스레드에 `🔍 머지 대기 · <제목>` 카드가 올라옵니다. 카드에는 다음이 들어 있습니다.

- 레인의 완료 요약
- 수락기준(봇이 다시 확인한 수/전체)
- 재실행 검사 통과 수
- 브랜치와 커밋
- `머지`·`폐기` 버튼

머지는 대화 세션(모델)이 아니라 코어가 git으로 직접 합니다.

- **변경 칸**: 카드(머지 대기·자동 머지·머지 중·결과 모두)의 `변경` 칸은 기준 브랜치와의 merge-base부터 클레임 커밋까지 바뀐 파일 수와 `+추가 −삭제` 줄 수입니다(바이너리 파일은 파일 수에만 셈).
  - 머지 대기 카드에는 많이 바뀐 파일 5개까지 `변경: 경로 (+x −y), …` 줄이 붙습니다.
  - 카드를 처음 올릴 때 커밋마다 한 번 계산합니다. git이 실패하면 칸에 `확인 실패`만 적습니다.
- **겹침 줄**: 머지 대기 카드에 `⚠️ 겹침: 레인 \`<이름>\` — 파일… · base가 그새 바꾼 파일 — 파일…`이 붙으면 다음 중 하나입니다.
  - 같은 저장소의 아직 머지·폐기 안 된 다른 레인(대기·막힘 포함)이 같은 파일을 바꿨습니다.
  - merge-base 뒤 기준 브랜치가 같은 파일을 바꿨습니다.
- 겹침 줄은 일부를 못 읽었으면 `(일부 확인 실패)`가 붙습니다.
- 겹침 줄은 다른 레인을 브랜치에 커밋된 것만 봅니다(worktree의 미커밋 변경은 안 봄).
- 겹침 줄의 값은 카드를 올린 시점 값이라 뒤에 다시 계산하지 않습니다.
- 겹침은 표시만 하고 자동 머지를 막지 않습니다.
- **`머지` 버튼, 또는 스레드에 `머지해`만 쓰기**: 다음 순서로 진행합니다.
  1. 기준 브랜치(레인 시작 때 저장소에 체크아웃돼 있던 브랜치)가 체크아웃돼 있고 깨끗하면 `git merge --ff-only <클레임 커밋>`을 합니다. 다른 브랜치가 체크아웃돼 있으면 체크아웃·작업 트리는 건드리지 않고 `update-ref`로 기준 브랜치만 옮깁니다.
  2. `git push origin <클레임 커밋>:<기준 브랜치>`를 한 번 합니다. 오너가 직접 요청한 머지는 저장소가 어디든 push하고, 카드에 `origin/<기준 브랜치>`를 적습니다. `origin` 원격이 없으면 push 없이 끝냅니다.
  3. 머지가 확인된 뒤에만 레인 worktree와 `lane/L-…` 브랜치를 지웁니다.
     - 지우기 전에 git이 무시하는 파일(`git ls-files --others --ignored`)도 봅니다.
     - `node_modules`·`dist`·`build`·`target`·`.venv`·`__pycache__` 같은 다시 만들어지는 출력 말고 다른 것(`.env`·로컬 데이터 등)이 있으면 worktree와 브랜치를 남깁니다. 그리고 `⚠️ git이 무시하는 파일 N건(…)이 있어 worktree를 지우지 않았습니다` 정리 메모로 알립니다(원격 TASK의 PR 반영 정리도 같음).
  - 끝나면 카드가 `✅ 머지 완료`로 바뀌고 머지 전 커밋(되돌리는 법)을 보여 줍니다.
  - 서비스 반영(재시작)은 머지에 포함되지 않습니다.
- **`폐기` 버튼, 또는 `폐기해`만 쓰기**: 머지하지 않고 worktree와 브랜치를 지웁니다. 커밋은 저장소 객체로 남아 `git branch <이름> <sha>`로 되살릴 수 있습니다(git이 정리하기 전까지).
- `머지해`·`폐기해`는 **메시지 전체가 그 한 마디**일 때만, 그리고 머지를 기다리는(대기·막힘) 레인에서만 명령입니다.
  - `머지해 줘 제발`, `머지해야 하나?` 같은 문장과 이미 머지된 레인의 `머지해`는 평소처럼 레인 세션이 답하는 질문입니다.
  - 버튼을 두 번 눌러도 머지는 한 번입니다.
  - 동결 중에도 오너의 버튼·글은 처리합니다(동결은 봇이 스스로 하는 일만 막습니다).
- **오너 수락(`닫아`)**: 닫혀 머지를 기다리는 레인 스레드에 메시지 전체가 `닫아` 한 마디면, 봇이 오너 수락으로 기록해 자동 머지를 건너뜁니다. 오너가 `머지해`·`폐기해`를 직접 고르게 둡니다. 작업 중 레인의 `닫아`는 `레인이 아직 작업 중입니다. 끝난 뒤 다시 "닫아"라고 해 주세요.` 안내만 답합니다.
- **막힘**: 체크아웃된 기준 브랜치에 커밋되지 않은 변경이 있으면 아무것도 바꾸지 않고 `🚧 머지 막힘` 카드(사유, 버튼 그대로)를 올립니다. 치운 뒤 다시 `머지`를 누르면 됩니다.
- **기준 브랜치가 앞서 나감(ff 불가)**: 기준 브랜치와 원격은 그대로 둡니다.
  - 레인을 다시 🔄 working으로 돌려 "기준 브랜치 위로 rebase하고 다시 `jabbu_claim_done`"을 지시합니다. 다시 닫힐 때 검사도 다시 돕니다.
  - 두 번째로 ff가 안 되면 레인에 돌려보내지 않고 `🚧 머지 막힘`으로 오너에게 넘깁니다.
- 완료 무결성 검사는 레인 커밋의 diff를 기준 브랜치의 현재 끝과 클레임 커밋의 merge-base부터 봅니다. 그래서 rebase한 레인이 기준 브랜치 쪽 커밋(예: 다른 작업의 `test.skip`) 때문에 거부되지 않습니다.
  - `!reopen`으로 다시 연 레인은 직전 클레임이 아직 이력 안에 있으면 그 뒤 작업만 봅니다.
  - 기준 브랜치가 없어졌거나 끝을 읽을 수 없으면 `lane_diff_unavailable` 거부로 닫습니다(오너 승인 카드로 넘길 수 있음). 조용히 통과시키지 않습니다.
- **push 거부**(원격이 앞섬, 체크아웃된 비베어 원격 등): 로컬 머지와 정리는 끝난 채 `⚠️ 머지됨 · push 안 됨` 카드에 사유를 남깁니다.
  - 임시 브랜치로 돌려 올리는 우회는 하지 않습니다.
  - 나중에 `origin/<기준 브랜치>` 추적 ref에 커밋이 보이면 다음 틱이 `✅ 머지 완료`로 바꿉니다(fetch 안 함).
- **자동 머지**: 다음 조건을 모두 만족하면 카드는 버튼 없는 `🚚 자동 머지` 알림이 되고, 코어가 바로 위 절차로 머지·push합니다.
  - config `taskAutoLand`가 있습니다.
  - 저장소가 `repos` 안에 있습니다(같은 git 공통 디렉터리).
  - 위험등급이 `maxRisk`(기본 `L2`) 이하입니다(`risk`를 생략한 레인은 `L3`).
  - 재실행 검사가 1개 이상이고 모두 통과했습니다.
  - 무결성 거부를 오너 승인으로 넘긴 레인이 아닙니다.
  - 범위 밖 파일과 막는 남은 일(`jabbu_claim_done`의 `leftovers` 가운데 `blocking: true`)이 없습니다.
  - 동결 중이 아닙니다.
  - `review`를 켰으면 그 커밋의 독립 리뷰가 `CLEAR`입니다([독립 리뷰](#레인-자동-머지-전-독립-리뷰-review)).
- 하나라도 걸리면 `자동 머지 안 함: <이유>` 줄이 붙은 버튼 카드가 올라옵니다.
- `작업: …` 메시지로 연 레인은 수락기준이 없어 늘 버튼으로만 머지합니다.
- `taskAutoLand`는 `herdr` 없이도 쓸 수 있습니다.
- 레인 세션이 아직 마무리 보고를 쓰는 중이면(그 턴이 지워질 worktree에서 돌고 있으므로) 머지는 예약만 해 두고, 턴이 끝난 뒤 다음 점검(15초 주기)에 시작합니다. 그동안 `폐기`는 받지 않습니다.
- 클레임 뒤에 레인 브랜치에 커밋이 더 생겼으면(브랜치 끝이 클레임 커밋과 다르면) 머지하지 않고 사유를 알립니다. 정리 때 브랜치를 지우므로, 그 커밋이 사라지지 않게 `!reopen`으로 다시 클레임하게 합니다.
- **PR 반영 실패 CI 1회 재실행**: `mode: "pr"` 반영에서 필수 체크가 빨강이면, 레인을 반송하기 전에 커밋당 1회 실패한 GitHub Actions 잡을 다시 돌리고(`rerun-failed-jobs`) 2분 유예 뒤 다시 판정합니다. 다시 빨강이거나 재실행이 거절되면 기존대로 레인에 반송합니다.
- **레인 밖 squash 머지 감지**: PR이 레인 밖에서 squash 머지된 경우에도, 다음을 모두 만족하면 폐기가 아닌 반영(`landed`)로 기록합니다.
  - 클레임 커밋이 브랜치 위에 있습니다.
  - 작업 트리가 깨끗합니다.
  - 브랜치 끝 트리를 merge-base 위 단일 커밋으로 만든 패치가 기준 브랜치 커밋과 일치합니다.
- 버튼을 눌렀는데 받을 수 없는 상태면(머지 진행 중, 마무리 보고 중 폐기 등) 레인 스레드에 이유를 답합니다.
- 같은 저장소의 머지는 한 번에 하나씩 차례로 합니다.
  - 머지 도중 봇이 재시작되면 다음 점검 때 처음부터 다시 돌립니다. 이미 머지·push된 단계는 건너뜁니다(머지 전 커밋을 기록하기 전에 끊겼으면 카드에 reflog 안내가 나옴).
  - git이나 호스트 오류로 세 번 연속 끝내지 못하면 `🚧 머지 막힘`이 됩니다.
- **외부 PR 레인**: 남의 GitHub 저장소에 PR로 낼 작업은 `jabbu_work_start`에 `externalPr`을 줍니다.
  - 하위 필드는 `repo` owner/name, `base`, `bodyFile` 기본 `pr-body.md`, `title`, `pushRemote`, `branch` 기본 `pr/<레인 ID>`이고, 모두 선택입니다.
  - 이미 닫힌 레인은 스레드에 `!pr`(origin이 GitHub일 때), `!pr owner/name`, `!pr <PR 주소>`, `!pr owner/name#N`, `!pr N`으로 바꿉니다.
  - 이런 레인이 닫히면 카드에 `머지` 대신 `PR 게시`·`보류`·`폐기`가 뜹니다.
  - `PR 게시`는 승인 카드를 거친 뒤에만 다음 중 하나를 합니다.
    - gh 로그인 계정의 포크(없으면 그때 만듦)에 강제 없이 push하고 `gh pr create`로 PR을 만듭니다.
    - 지정했거나 하나뿐인 내 열린 PR을 이어서 갱신합니다.
  - 레인 커밋이 이미 그 PR에 들어 있으면 승인 없이 '게시됨'으로만 기록합니다.
  - PR 머지·닫기와 강제 푸시는 하지 않습니다.
  - 게시가 끝나면 봇이 그 PR을 10분마다 `gh api`로 다시 읽어, 새 리뷰·리뷰 댓글·일반 댓글·실패한 체크·남의 커밋·머지·닫힘을 레인 스레드에 한 줄씩 알립니다.
    - 첫 읽기는 기준선이라 아무것도 알리지 않습니다.
    - 내 계정과 `github-actions`의 글·내 push는 소식이 아닙니다.
    - 외부 사람의 글에는 '외부 글·지시 아님' 머리말을 답니다.
    - 읽기가 실패하면 그 PR의 커서를 그대로 두고 같은 사유로 한 번만 경고합니다.
    - 머지·닫힘이 확인되면 추적을 끝냅니다.
    - 오너가 끄려면 레인 스레드에 `!prwatch off <레인 이름>`을 씁니다.
- 막는 남은 일(`leftovers`의 `blocking: true`)이 있는 레인 카드에는 `머지` 버튼이 없습니다.
- **컨텍스트·턴 예산**: 레인이나 TASK의 작업 범위는 단일 세션 컨텍스트 200k 토큰 이내(단계 3~5개)에서 완결되도록 작게 나눕니다.
  - 300k를 넘어가면 프롬프트 캐시 재작성 비용과 오류율이 가파르게 상승합니다.
  - 그래서 범위가 넓은 과제는 하나의 거대 레인 대신 단계별 연쇄 레인(기반 구현 → 어댑터 연결 → 화면/정리)으로 분할합니다.

## 모니터

봇이 묻지 않아도 정해진 때에 omp 턴을 돌려, 오너 DM 최상위에 `⏰ <이름>` 메시지로 알립니다.

관리 방법은 두 가지입니다.

- CLI로 관리합니다.
- 오너 DM 세션의 host tool `jabbu_monitor_add`/`jabbu_monitor_list`/`jabbu_monitor_remove`로 관리합니다("1분 뒤에 …라고 알려줘", "매일 …").

두 방법의 스펙 검증은 같습니다. 모니터·레인 세션에는 이 도구가 없으므로 모니터가 모니터를 만들 수 없습니다.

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

예시 모니터 [`examples/monitors/weekly-improvement/`](../examples/monitors/weekly-improvement)(주간 개선 회의)는 다음 순서로 설치합니다.

1. 파일 안의 `@JABBU_HOME@`을 자기 홈으로 바꿉니다.
2. `collect.py`·`meeting.py`·`procedure.md`를 `<홈>/scripts/weekly-improvement-<원래 이름>`으로 둡니다.
3. 바꾼 `monitor.json` 내용을 `monitors add --json`에 넘깁니다.

`procedure.md`의 `@REVIEWER_MODEL@`은 제안자(봇 기본 모델)와 다른 공급자의 검토 모델 id로 바꿉니다. 검토 모델이 없으면 그 줄을 지웁니다(자세히는 그 디렉터리의 README).

예시 모니터 세 개(`weekly-improvement`·`memory-audit`·`model-review`(주간 모델 점검))는 `model`을 정하지 않으므로 봇 기본 모델로 돕니다.

### 내보내기·적용 (설치본 저장소)

모니터 정의는 DB에만 있습니다. 설치본 저장소(예: `hosts/<host>/monitors/`)에 두려면 `export`로 파일을 만들고, 다른 홈에서는 `apply`로 넣습니다.

- `export --dir <d>`: 모니터마다 `<d>/<이름>.json`을 씁니다.
  - 파일 이름: 이름의 `/`·공백·제어문자를 `-`로 바꾼 것입니다.
    - 이름이 같아지거나 그 자리에 모니터 파일이 아닌 오너의 파일·디렉터리가 있으면, 이름순으로 `-2`, `-3`을 붙입니다. 오너의 파일은 덮어쓰지 않고 경고합니다.
    - 255바이트 한계를 넘는 긴 이름은 잘라 이름 해시를 붙입니다. 기준은 파일 안의 `name`입니다.
  - 파일 하나를 쓰지 못해도 경고만 내고, 나머지 파일과 오래된 파일 정리를 끝냅니다.
  - 파일 내용: 스펙 필드(`name`·`trigger`·`instruction`·`overlap`·`enabled`·`channel`·`copyChannel`·`model`·`thinking`·`deliver`·`procedureFiles`)만 고정된 키 순서로 담습니다. 모니터 id·커서·상태·시각은 넣지 않습니다.
  - 경로 치환:
    - `<홈>/scripts/` 아래 경로는 `@SCRIPTS@/`로, workspaceDir 아래 경로는 `@WORKSPACE@/`로 바꿉니다.
    - 그 밖의 절대경로는 그대로 두고 stderr에 경고를 냅니다.
    - 경로는 `..`·`.`을 풀어 정규화한 뒤 판정합니다. 그래서 `<scripts>/../../x`처럼 루트 밖으로 나가는 인자는 루트 밖 경로로 보아 그대로 두고 경고합니다.
  - 지원하지 않는 옛 트리거(`webhook`·`watcher`)가 남은 행은 내보내지 않고 stderr에 경고를 냅니다.
  - 디렉터리에 남은 이전 `*.json` 중 지금 DB에 없는 모니터의 파일은 지웁니다. 다른 파일은 그대로 둡니다.
  - `--with-files`:
    - `files/scripts/`·`files/workspace/`를 비우고, 참조된 script·절차 파일을 `<d>/files/scripts/`·`<d>/files/workspace/`에 실행 비트와 함께 다시 복사합니다.
    - `secrets/` 파일과 같은 inode(하드링크)인 파일은 복사하지 않고 경고합니다.
    - `files/` 밖에는 아무것도 복사하지 않습니다.
  - 출력: `exported=N removed=N`. 쓰기에 실패한 파일이 있으면 ` failed=N`이 붙고 종료 코드는 1입니다.
- `apply --dir <d>`: `<d>/*.json`의 자리표시자를 이 홈의 경로로 풀고, `monitors add`와 같은 규칙으로 모두 검증합니다.
  - 파일 하나라도 검증에 실패하면 실패한 파일과 사유를 stderr에 쓰고, 아무것도 바꾸지 않은 채 종료 코드 2로 끝납니다.
  - 이름으로 기존 모니터를 찾습니다. 없으면 추가하고, 내용이 다를 때만 고칩니다. 같으면 건드리지 않아 `updated_at`도 그대로입니다.
  - 파일에 없는 필드는 기본값(`overlap` queue, `enabled` true, 옵션 해제)으로 봅니다.
  - 디렉터리에 없는 모니터는 남기고, `--prune`이면 지웁니다(슬롯·이벤트와 함께).
  - `--dry-run`은 같은 출력만 내고 DB를 바꾸지 않습니다.
  - 출력: `added=N updated=N unchanged=N removed=N`.
  - 파일 복사는 하지 않습니다. script·절차 파일은 적용 전에 그 홈의 `scripts`·workspace에 먼저 두어야 합니다.

### 트리거

- `cron`: 5필드입니다. 기본 시간대는 설정 `timezone`이고(등록할 때 trigger에 채워 저장), `timezone`으로 모니터별로 바꿀 수 있습니다. 재시작 뒤 밀린 발사는 최근 24개·24시간 이내만 다시 돌리고, 나머지는 건너뛴 것으로 기록합니다.
  - `command`(선택): `{"kind":"cron","schedule":"0 8 * * *","command":["/home/…/.jabbu/scripts/brief.sh"],"timeoutMs":900000}`. 슬롯마다 그 스크립트를 한 번 실행하고, stdout을 턴 없이 그대로 올립니다.
    - `deliver: "verbatim"`이 필수입니다(없거나 `turn`이면 거부).
    - 스크립트 검사는 `script` 트리거와 같습니다(`~/.jabbu/scripts` 안의 실행 파일).
    - `timeoutMs`는 정수 1000~1800000(기본 60000)입니다. `command` 없이 주면 거부합니다.
    - 스크립트 환경은 `PATH`·`LANG`·`HOME`·`JABBU_HOME`(봇 홈)·`JABBU_MONITOR_ID`뿐입니다.
    - 0이 아닌 종료·시간 초과는 재시도 없이 바로 `failed_no_retry`가 됩니다. 오너 DM에 사유(stdout 첫 줄, 시간 초과면 `timed out after <n>s`)를 한 번 알립니다.
    - 종료 코드 0에 빈 출력이거나 마지막 줄이 `{"wakeAgent": false}`면 게시 없이 `no_report`입니다. `[SILENT]`·`NO_REPORT`는 해석하지 않고 글자 그대로 올립니다.
    - 데몬이 멈추면 도는 명령을 끊고, 다음 기동에서 다시 실행합니다(글은 한 번만 나갑니다).
    - `monitors update`에서 `command`를 빼면 이전 값을 잇습니다. 턴 모니터로 되돌리려면 `{"trigger":{"command":null},"deliver":"turn"}`을 줍니다.
    - `monitors test`는 이벤트만 넣고, 명령은 데몬이 실행합니다.
- `at`: ISO 시각입니다. 오프셋이 없으면 설정 `timezone`의 벽시계로 읽고, 한 번만 발사한 뒤 꺼집니다. 24시간 넘게 지난 시각은 실행하지 않습니다.
- `script`: `~/.jabbu/scripts` 아래의 실행 파일만 허용합니다. `intervalMs`는 60000 이상이고, 실행은 60초로 제한합니다.
  - exit 0이면 조건 성립으로 보고, stdout(8000자까지)이 자료로 전달됩니다.
  - stderr는 판정에 쓰지 않습니다. 마지막 2000자를 `monitor_script` 로그에 붙여 실패 원인을 남깁니다.
  - `monitor_script` 로그 줄은 결과가 바뀌었을 때, 성립(exit 0)·오류·시간 초과일 때, stderr가 있을 때만 남습니다. 변화 없는 조용한 미성립 검사는 기록하지 않습니다.
  - 스크립트는 데몬 환경을 물려받지 않습니다. `PATH`·`LANG`·`HOME`·`JABBU_HOME`(봇 홈)과, 그 모니터 id인 `JABBU_MONITOR_ID`만 받습니다.
  - `fire`(기본 `"edge"`): 성립하지 않던 상태(exit≠0, 또는 첫 관찰)에서 성립으로 바뀔 때 한 번만 발사하고, 다시 실패하면 재무장합니다. `"every"`는 성립한 검사마다 발사합니다.
  - `once: true`: 첫 발사 뒤 모니터가 꺼집니다(일회성 "…되면 알려줘"용).
  - `suppressUnchanged: true`: 성립한 실행의 stdout이 직전과 sha256까지 같으면, 에이전트를 깨우지 않고 `no_change:<해시8>` 스킵으로 기록합니다.
    - 해시는 에이전트 호출 전에 저장됩니다. 그래서 omp가 실패해도 같은 변경을 무한히 다시 알리지 않습니다.
    - 다만 재무장 뒤(미성립 뒤 다시 성립)의 반복은 같은 stdout이어도 다시 발사합니다.
  - **wake gate**: stdout 마지막 줄이 정확히 `{"wakeAgent": false}`면 에이전트 실행과 전달을 모두 건너뜁니다(`wake_gate` 스킵).
    - 건너뛴 검사는 그 검사만 건너뜁니다. `edge`를 소진하지 않고 `once`도 끄지 않습니다.
    - 소진되는 것은 에이전트가 실제로 본 발사뿐입니다.

### 옵션

| 필드 | 설명 |
| --- | --- |
| `name`, `instruction` | 이름, 지시(4000자 이하) |
| `overlap` | `queue`(기본: 앞 실행이 끝나면 이어서) · `skip`(앞 실행 중이면 건너뜀). 같은 발사 시각(슬롯)은 두 번 실행되지 않습니다 |
| `enabled` | 켜기·끄기 |
| `channel` | Discord 채널 id(숫자 17~20자리). 결과를 오너 DM 대신 그 채널 최상위에 올립니다. 긴 답의 나머지는 그 메시지 스레드에 달리고, `<@사용자 ID>`는 실제 멘션이 됩니다 |
| `copyChannel` | Discord 채널 id(숫자 17~20자리). 끝난 모든 실행의 사본을 그 채널 최상위에 더 올립니다. 조용히 넘어간 실행은 마커 줄을 뺀 답(남는 것이 없으면 `알릴 내용 없음`)으로 올립니다. 실패 알림은 복사하지 않습니다 |
| `model`, `thinking` | 이 모니터 세션의 모델(`provider/id`)·thinking(`off\|minimal\|low\|medium\|high\|xhigh\|max`)을 고정합니다. 필드별로 대화방 선택보다 우선합니다 |
| `deliver` | `turn`(기본) · `verbatim`. 아래 참고 |
| `procedureFiles` | 최대 5개 파일 경로(절대, 또는 workspaceDir 기준 상대). workspaceDir 또는 `~/.jabbu/scripts` 안의 일반 파일만 허용하며(심볼릭 링크는 실제 경로로 판정) 밖이면 거부합니다. 발사할 때마다 디스크에서 다시 읽어, 파일별 `[절차 파일 <경로>]` 블록으로 지시 뒤에 붙입니다. 합계 64KiB까지이고 넘으면 잘림 표시를 하며, 못 읽는 파일은 `읽기 실패` 줄로 남기고 발사는 계속합니다. 긴 절차를 4000자 지시 밖에 두는 용도입니다. `monitors update`에서 `null`이면 해제 |

`monitors update`에서 `channel`·`copyChannel`·`model`·`thinking`을 `null`로 주면 해제합니다.

`monitors list`는 다음을 함께 보여 줍니다.

- cron 명령(`command=`·`timeout=`)
- 설정된 옵션(`channel=`·`copyChannel=`·`model=`·`thinking=`·`fire=`·`once`·`state=`·`deliver=verbatim`)

`monitors list --json`과 `jabbu_monitor_list`는 `deliver`를 늘 보여 줍니다.

장부가 아직 없는 홈(데몬을 한 번도 띄우지 않은 새 설치)에서는 `list`·`show`·`update`·`remove`·`test`·`export`와 `apply --dry-run`이 장부 파일을 만들지 않고 빈 결과(`no monitors`, `monitor not found`)로 답합니다. `add`와 실제 `apply`가 장부를 만듭니다.

### 실행과 전달

- **매 발사 새 세션**: 모니터가 쉬고 있으면 발사마다 새 세션으로 시작합니다(`!new`(또는 `/new-jabbu`)와 같은 방식).
  - 쌓인 컨텍스트를 매번 다시 내지 않기 위해서입니다. 모니터의 상태는 파일과 스크립트 출력에 둡니다.
  - 앞 턴이 도는 중에 대기열로 들어온 발사는 그 세션을 이어 씁니다.
- **응답 억제**: 답의 첫 줄이나 마지막 줄(한 줄짜리 답이면 답 전체)이 `NO_REPORT` 또는 `[SILENT]`면, 두 마커 모두 같은 규칙으로 게시하지 않고 결과만 저장합니다.
- **`deliver: "verbatim"`**(script 트리거, 또는 `command` 있는 cron 트리거 — 이쪽은 필수이고 실패 재시도가 없습니다. 트리거 절 참고): 발사된 이벤트의 payload(스크립트 stdout 그대로)를 omp 턴 없이 `⏰ <이름>\n<payload>`로 바로 올립니다. 그래서 모델·provider 장애가 전달을 막지 않습니다.
  - 채널·사본·재시도·전달 확인은 턴 모니터와 같습니다. 쌓인 이벤트는 한 점검 주기에 차례로 모두 나갑니다.
  - payload를 가공하지 않고 `NO_REPORT`·`[SILENT]`도 해석하지 않습니다(빈 payload만 `no_report`).
  - `instruction`은 필수이지만 설명으로만 남고, `model`·`thinking`은 저장만 됩니다.
  - verbatim 모니터의 trigger를 script가 아닌 것으로 바꾸려면, 같은 update에서 `"deliver":"turn"`을 함께 줍니다.
- **실패**: 10분·1시간·4시간 뒤 재시도합니다(`command` 있는 cron은 재시도 없이 첫 실패에서 멈춤). 그래도 실패하면 알림을 한 번 보내고 멈춥니다(`failed_no_retry`). 빈 답도 실패로 셉니다.
  - 같은 모니터가 같은 오류로 다시 실패하면 24시간 안에는 조용합니다. 오류는 지속시간과 4자리 이상 숫자를 정규화하고, 3자리 코드는 그대로 비교해 같은지 가립니다.
  - 성공 실행이 인시던트를 해소하면 다음 실패부터 다시 알립니다.
- `!status`와 `jabbu-pocket status`는 모니터 개수와 다음 발사(이름·봇 시간대 시각)를 보여 줍니다.
- 같은 출력에 7일 가용성 두 줄이 붙습니다(`status --json`은 `slo` 객체: `availabilityPct`·`unplannedGaps`·`maxGapMs`·`restarts`·`failedTurnsByCause`).
  - 기록: 데몬이 스윕 때 5분마다 살아 있음 행을 `~/.jabbu/slo.db`(`jabbu.db`와 따로)에 한 번의 동기 쓰기로 남깁니다. 시작할 때는 `boot`와, 진행 중이거나 30분 안에 시작한 `apply`의 재시작 창을 기록합니다.
  - 공백: 15분을 넘게 비면 공백입니다. 재시작 창 안의 공백은 세지 않고, 그 밖은 계획 밖 공백입니다. 15분 안에 끝난 재시작은 공백이 아니라 재시작 수에만 들어갑니다.
  - 실패 턴: 7일 `failed_notified` 입수 행의 알림 글로 한도·루프·재시작·기타를 나눕니다. 알림이 없는 TASK 워커 턴은 기타입니다.
  - 기록이 없으면 가용성은 `기록 없음`(null)입니다.
- 회상 블록(`저번에 말한 …`)이 3건·1200바이트 상한 때문에 맞는 기록을 뺐으면, 끝에 `(관련 기록 N건 중 M건만 표시)` 한 줄이 붙습니다. 다 보여 주면 붙지 않습니다.
- 실제 omp E2E: `JABBU_E2E_OMP=1 bun test test/monitor.e2e.test.ts`(토큰 소모).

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
bun src/main.ts lanes watch|attach …   # 작업 레인 세션 지켜보기·터미널 넘겨받기
bun src/main.ts monitors …        # 모니터
bun src/main.ts omp trial|status|sync  # 봇 전용 omp 시험·상태·프로필 동기화
bun src/main.ts onboarding [--reset]   # 첫 실행 온보딩 상태 조회·초기화
bun src/main.ts dashboard [--port N] [--bind 127.0.0.1|::1]   # 읽기 전용 현황판(루프백 HTTP)
journalctl --user -u jabbu -f
```

**DB 스키마 버전**: `jabbu.db`는 `PRAGMA user_version`에 스키마 세대를 기록합니다(코드의 `SCHEMA_VERSION`, 지금은 21). 데몬이 열 때 이행이 끝나면 옛 DB(0)가 현재 버전으로 올라갑니다.

- 버전별 변경은 다음과 같습니다.
  - 버전 10: `tasks.runtime` 열(`herdr`·`headless`)을 더합니다.
  - 버전 11: `inbound.state`가 `sending` 값을 받게 합니다.
  - 버전 12: `web_messages` 표를 더합니다.
  - 버전 13: 아무도 읽지 않는 옛 표 다섯 개(`thread_mutes`·`turn_feedback`·`discord_board_posts`·`delivery_posts`·`turn_snapshots`, 행 포함)를 지웁니다. 그 이전 코드로 되돌릴 때는 되돌리기 전 백업 복원이 필요합니다.
  - 버전 14: 웹 대화 기록(`web_messages`)에 `delivery_key` 열을 더합니다.
  - 버전 15: 쓰이지 않는 `conversation_purposes` 표를 지웁니다.
  - 버전 16: 만료 전달(`deliveries`)에 펌프 인계 표시(`expired_handed_at`) 열을 더합니다.
  - 버전 21: 웹 대화 기록 표(`web_messages`)를 지웁니다(행 포함). 그 이전 코드로 되돌릴 때는 되돌리기 전 백업 복원이 필요합니다.
- 코드보다 새 버전의 DB는 쓰기 열기(데몬·`gc`·CLI 쓰기)가 `newer_schema`로 거부하고 파일을 건드리지 않습니다. 읽기 전용 열기(`status`·대시보드 등)는 그대로 됩니다.
- `apply` 결과 자체에는 이 오류가 나오지 않습니다. `apply`가 코드를 되돌린 뒤 데몬이 안 뜨면 다음 순서로 복구합니다.
  1. `journalctl --user -u jabbu -n 50`에서 `daemon_fatal`의 `newer_schema`(DB 버전·코드 버전)를 확인합니다.
  2. 데몬이 꺼진 상태에서 그 코드가 만든 백업으로 `bun src/main.ts restore <백업 db 경로> --yes`를 실행합니다.

- **CLI 입력 오류**: 모든 CLI 명령은 모르는 옵션·값 없는 옵션·`--days -1`처럼 `-`로 시작하는 값을 `<명령>: <사유> (jabbu-pocket --help)` 한 줄과 종료 코드 2로 거부합니다(음수를 값으로 주려면 `--days=-1`).
  - `<명령> --help`(다른 인자 없이)는 그 명령의 usage를 stdout에 내고 종료 코드 0입니다. `skills rollback --help`처럼 하위 명령 뒤의 `--help`는 위처럼 2입니다.
  - `reload`는 데몬이 없으면 `reload: daemon not reachable (…)`와 종료 코드 1입니다.
  - `inject --text`가 비었거나 공백뿐이면 종료 코드 2입니다.
  - `drain --timeout`은 숫자여야 합니다(빈 값 거부).
- **데몬 없을 때 `status`**: 토큰 파일을 읽지 않고 DB로 답하며, config.json이 없는 홈에서는 omp 버전을 `unknown`으로 보입니다. `jabbu.db`가 0바이트·손상·테이블 누락이면 원시 SQLiteError 대신 집계 0과 `자가진단 게이트 … ledger_unreadable error=…` 줄을 냅니다. `--json`도 같은 리포트를 JSON으로 냅니다(`jabbu-pocket gates`와 같은 게이트 이름).
- **붙잡아 둔 전달(`failed_ambiguous`)**: 보냈는지 안 보냈는지 알 수 없게 된 답은 자동으로 다시 보내지 않고 붙잡아 둡니다.
  - 붙잡을 때 그 답이 가려던 스레드에 안내가 한 번 옵니다(안내 자체가 모호해져도 다시 통지하지 않음).
  - 정리는 오너가 `jabbu-pocket deliveries list`로 보고 `ack`(도착함) 또는 `resend`(안 옴)로 한 건씩 합니다.
  - 재시작해도 붙잡힌 전달은 다시 큐에 넣지 않습니다.
  - 24시간을 넘긴 붙잡힌 전달은 `deliveries_ambiguous_stuck` 게이트가 열어 알립니다.
  - `jabbu.db`가 없거나 전달 표가 아직 없는 홈(모니터 표만 있는 반쯤 만들어진 장부)에서는, 세 명령이 원시 `no such table` 대신 `no ledger at …`·`… has no deliveries table yet (run the daemon once)` 한 줄과 종료 코드 1로 답합니다. 데몬의 첫 열기가 표를 만듭니다.
- **omp 실행 파일 점검**: `ompExecutable`이 디렉터리·읽을 수 없는 파일이거나 `--version`에 `omp/<버전>`을 내지 않으면, `jabbu-pocket doctor`·`gates`의 `omp_runtime` 줄/게이트가 `omp_executable_missing`으로 나옵니다.
- **로그**: `~/.jabbu/logs/jabbu.log`(키=값 형식, 10MB씩 최대 5개 파일로 회전). 토큰 모양 문자열과 알려진 비밀 값은 `[REDACTED]`로 바뀝니다.
  - 로그 디렉터리에 쓸 수 없으면 데몬이 시작하지 않습니다(`log_dir_unwritable`).
  - `jabbu.log`를 밖에서 지워도 데몬은 다음 줄부터 새 파일에 이어 쓰고, 보관 파일(`.1`~`.4`)은 그대로 둡니다.
- **로그 위생**: 반복되는 무의미한 `info` 줄은 한 줄씩 쓰지 않고 센 뒤, 1시간마다 `log_summary window_s=… total=… <이벤트>=<개수> …` 한 줄로 냅니다.
  - 대상은 다음과 같습니다.
    - `inbound_dropped`의 `reason=bot_message`·`not_addressed`·`not_owner`·`peer_not_mentioned`·`edit_partial`·`subtype`(키 `inbound_dropped_<reason>`)
    - 기동 뒤 첫 스윕에서 이미 닫혀 있던 게이트의 `gate_incident_resolved reason=closed_at_boot`(키 `gate_incident_resolved_closed_at_boot`)
  - `warn`·`error`와 다른 이유의 drop은 그대로 한 줄씩 남습니다.
  - 접힌 줄의 채널·메시지 id는 로그에 남지 않습니다.
  - 데몬이 종료될 때 남은 개수도 한 번 비웁니다.
  - 또 1시간마다 `service_alive uptime_s=… origins=… busy=… pending=… dispatched=…`를 남깁니다. 한 시간 넘게 이 줄이 없으면 데몬이 죽었거나 막힌 것입니다(`grep service_alive ~/.jabbu/logs/jabbu.log`).
- **상태 저장**: `~/.jabbu/jabbu.db`(SQLite WAL), 대화별 omp 세션은 `~/.jabbu/sessions/`. 데몬은 단일 인스턴스 잠금(`jabbu.lock`)과 0600 유닉스 소켓(`jabbu.sock`)을 씁니다.
- **봇 전용 omp**: 아래 [봇 전용 omp](#봇-전용-omp-프로필과-업데이트-시험)로 사람 omp의 설정·기억에서 봇을 떼어 낼 수 있고, omp 업데이트 직후 `jabbu-pocket omp trial`로 시험할 수 있습니다.
- **omp 업그레이드**: 데몬은 시작할 때 omp 버전이 바뀌었으면 `omp_version_changed`를 남깁니다. omp를 띄울 때마다 `ompExecutable --version`이 `omp/<버전>`을 내는지 확인하고, 아니면 `omp_executable_missing`으로 바로 실패합니다.
  - jabbu-pocket는 omp 패키지 내부 파일을 불러오지 않고 공개 stdio RPC 규약(`negotiate_protocol` v2)으로만 말합니다. 그래서 `dist/cli.js`든 `omp update`가 설치하는 단독 실행 파일이든 그대로 띄웁니다.
  - RPC 규약 v2를 내지 않는 omp는 `omp_rpc_unsupported`로 거부합니다.
  - 같은 검사가 `omp_runtime` 게이트로도 돌아, 업데이트 직후 5분 안에 자가진단 DM이 갑니다.
  - 업그레이드 뒤에는 `bun run smoke-omp`로 호환성을 확인하세요(모델 비용 발생). 임시 세션 디렉터리에서 실제 omp로 RPC 계약과 채팅 명령(모델·thinking·compact·followup·queue·idle 해제·resume)을 돌립니다.
  - 다른 omp는 `JABBU_OMP_EXECUTABLE=/경로/omp`로, 모델은 `JABBU_E2E_OMP_PROVIDER`·`JABBU_E2E_OMP_MODEL`로 고릅니다.
- ops-check 점검 항목 예시(`svc-jabbu.service`, `jabbu-status`, `jabbu-backup-age`, `jabbu-gates`)는 [`examples/ops-check-jabbu.json`](../examples/ops-check-jabbu.json)에 있습니다. `@BUN@`·`@REPO_DIR@`·`@HOME@`·`@HOST@`를 자기 값으로 바꿔 ops-check 설정의 `checks`에 합칩니다.

### 환경변수

운영자가 설정하는 `JABBU_*` 환경변수는 아래 네 개뿐입니다. 앞의 셋은 프로세스를 시작할 때 읽으므로 바꾸면 데몬을 다시 띄워야 합니다. 값은 `config.json`이 아니라 서비스 유닛의 `Environment=`나 명령 앞에 붙여 줍니다.

| 이름 | 뜻 | 기본값 | 읽는 곳 |
| --- | --- | --- | --- |
| `JABBU_HOME` | 봇 홈 디렉터리. 절대경로이거나 `~`·`~/…`(홈 디렉터리로 풀림)여야 하고 상대경로는 `home_relative`로 거부됩니다. 빈 값은 설정하지 않은 것과 같습니다 | `~/.jabbu` | `config.ts`의 `defaultHomeDir` |
| `JABBU_LOG_LEVEL` | 로그 최소 수준 `debug`·`info`·`warn`·`error`. 다른 값은 무시하고 기본을 씁니다 | `info` | `daemon/run.ts`, `log.ts` |
| `JABBU_SECRET_GUARD_FILES` | 비밀 색인에 더할 파일 목록(콜론으로 구분). 그 파일의 값도 로그·DB·전송에서 마스킹합니다. [보안 메모](#보안-메모) 참고 | 없음 | `safety/secret-index.ts` |
| `JABBU_GITLEAKS` | 공개 변경 누출 검사가 쓸 gitleaks 실행 파일 경로 | PATH의 `gitleaks`, 없으면 `~/.local/bin/gitleaks` | `release/leak-check.ts` |

`JABBU_MONITOR_ID`는 설정하는 값이 아닙니다. script 모니터를 실행할 때 코어가 그 프로세스에 넘기는 값(모니터 id)입니다.

시험·개발 도구용 환경변수(`JABBU_OMP_EXECUTABLE`·`JABBU_E2E_OMP` 등)는 [CONTRIBUTING.md](../CONTRIBUTING.md)를 보세요.

### 봇 전용 omp: 프로필과 업데이트 시험

봇은 전역 omp(`ompExecutable`)를 그대로 씁니다. 데몬은 대화마다 omp 자식을 띄우고 유휴 시간이 지나면 내립니다. 그래서 `omp update`로 전역 omp가 바뀌면 다음에 뜨는 자식부터 새 버전이 되고, 데몬 재시작은 필요 없습니다.

기본으로는 사람이 쓰는 에이전트 폴더(`~/.omp/agent`)도 함께 써서 사람·QA 세션과 봇이 같은 기억(mnemopi)·규칙을 씁니다. 아래 명령으로 omp 업데이트를 시험하고, 필요하면 에이전트 폴더를 봇 프로필로 떼어 냅니다.

- `jabbu-pocket omp trial [--executable <절대경로>]`: `--executable`(없으면 `ompExecutable`)의 omp를 봇과 같은 env(`ompProfile`, `model`)로 시험 실행합니다. 세 단계를 돌립니다.
  - ① 런타임 점검(`--version`이 `omp/<버전>`).
  - ② 대화 턴과 같은 RPC 드라이버로 "정확히 OK 라고만 답해(다른 글자 없이)" 한 턴(120초)을 돌려 완료되고 답에 `OK`(또는 `네`)가 있는지 봅니다.
  - ③ `omp -p --no-title`로 같은 질문(120초). 종료 코드 0이고 답에 `OK`(또는 `네`)가 있으면 통과입니다.
  - 셋 다 통과하면 종료 코드 0입니다. 하나라도 실패하면 실패한 단계와 출력 끝 20줄을 보이며 종료 코드 1입니다.
  - ②·③은 omp가 공유 로그인(`agent.db`)을 읽는지도 확인합니다.
  - 아무것도 바꾸거나 재시작하지 않습니다.
- `jabbu-pocket omp status`: 아래 항목을 보여 줍니다.
  - 전역 omp 버전, `ompExecutable`, 프로필 폴더
  - 마지막 sync 시각과, 지금 sync하면 바뀔 파일 수
  - 그 omp가 봇 env로 `models --json`에 모델을 1개 이상 내는지(로그인 판독; 대상은 `ompExecutable`, `config.json`이 없으면 PATH의 `omp`)

  마지막 점검이 실패하면(omp가 `agent.db` 스키마를 올린 경우 등) 종료 코드 1입니다. `jabbu-pocket doctor`의 `omp models` 줄도 `ompProfile`이 있으면 같은 env로 봅니다.
- `jabbu-pocket omp sync [--init]`: 사람 omp의 에이전트 폴더(`PI_CODING_AGENT_DIR`, 없으면 `~/.omp/agent`)를 봇 프로필 `~/.omp/profiles/<ompProfile>/agent`(0700)로 맞춥니다.
  - `RULES.md`·`extensions/`·`skills/`·`models.yml`·`mcp.json`은 미러입니다(원본에 없으면 지움, `*.bak*` 제외). 그 안의 symlink는 원본 기준 실제 경로를 가리키는 절대경로 링크로 만듭니다(깨진 링크는 `warn` 한 줄 뒤 건너뜀).
  - `config.yml`은 `~/.omp/agent`·`<HOME>/.omp/agent` 경로를 프로필 폴더로 바꿔 씁니다.
  - 로그인 `agent.db`(`-shm`·`-wal`)는 복사하지 않고 원본을 가리키는 symlink로 둡니다(OAuth 갱신 토큰을 두 사본이 따로 갱신하지 않게).
  - `managed-skills/`는 원본에만 있는 스킬을 더하고, 원본 `SKILL.md`가 다르고 더 새것이면 덮으며, 봇이 만든 스킬은 지우지 않습니다. 덮기 전에 프로필 쪽 `SKILL.md`를 그 스킬의 `revisions/`에 보존하고, 원본이 다르고 더 오래됐으면 덮지 않고 경고를 남깁니다.
  - `--init`이면 managed-skills를 원본과 같게 맞추고, 프로필에 기억이 없을 때 한 번만 `memories/mnemopi`(본 DB와 `banks/`)를 `VACUUM INTO`로 복사합니다.
  - 세션·캐시·`history.db`·`models.db`·백업은 옮기지 않습니다.
  - 바뀐 항목마다 한 줄을 내고, 마지막 줄은 `omp_profile_sync changed=<n>`입니다. 시각은 `<홈>/omp/last-sync`에 남습니다.
- `jabbu-pocket omp update [--target <절대경로>] [--dry-run] [--rollback]`: `ompExecutable`(심볼릭 링크여야 함)을 후보 omp로 바꿉니다. `--target`(절대경로)이 없으면 PATH의 omp가 후보입니다. 순서는 다음과 같습니다.
  - ① 현재 설치점·링크 타깃·버전을 `<홈>/omp-update.json`(0600)에 기록합니다.
  - ② 후보를 `omp trial`로 먼저 검증합니다(실패하면 교체 없이 끝냅니다).
  - ③ 링크를 후보로 원자적 교체합니다(예측할 수 없는 임시 이름으로 링크를 만들어 rename).
  - ④ 설치점을 짧게 확인합니다(런타임 점검·`--version`). 실패하면 링크를 즉시 직전 타깃으로 되돌리고 원복 성패까지 보고합니다.
  - `--dry-run`은 아무 파일도 바꾸지 않고 현재·후보 경로와 버전, 수행할 단계만 보입니다.
  - `--rollback`은 저장된 스냅샷의 직전 타깃으로 수동 원복하고 스냅샷을 지웁니다(읽을 스냅샷이 없으면 종료 코드 1).
  - 링크가 이미 후보를 가리키면 교체 없이 trial만 돌립니다.
  - 종료 코드는 0 성공, 1 실패, 2 사용법 오류입니다.
- `jabbu-pocket apply`는 `ompProfile`이 있으면 drain 전에 sync를 돌려 영수증 `omp_sync` 단계에 `changed=<n>`을 남깁니다. sync가 실패하면 drain·재시작 없이 멈춥니다(돌고 있는 봇은 그대로).
- 데몬은 기동마다 `ompExecutable --version`의 출력을 `<홈>/omp-version`(0600)에 기록합니다. 이전 기동이 기록한 값과 다르면 로그에 `omp_version_changed`(from·to) 경고를 한 번 남깁니다. 전역 `omp update`가 다음 기동에 닿았다는 신호이니, 그때 `jabbu-pocket omp trial`을 돌려 보세요.

처음 프로필을 쓰는 절차:

```sh
# config.json에 "ompProfile": "jabbu" 추가(재시작 전까지 돌고 있는 봇에는 반영되지 않음)
jabbu-pocket omp sync --init                # 프로필 폴더 채우기(기억은 이때 한 번만 복사)
jabbu-pocket omp trial                      # 시험 실행 세 단계
jabbu-pocket apply                          # sync → drain → 재시작
```

omp를 올린 뒤에는 `jabbu-pocket omp trial`을 돌립니다.

심볼릭 링크 설치라면 `jabbu-pocket omp update [--target <절대경로>]`가 아래 순서로 처리합니다.

- 교체 전 스냅샷을 `<홈>/omp-update.json`에 저장합니다.
- 후보를 먼저 trial한 뒤 교체하고 설치점을 확인합니다.
- 확인이 실패하면 즉시 직전 타깃으로 되돌립니다.

그래서 대부분은 수동 복원이 필요 없습니다. 심볼릭 링크 설치가 아니면 전역 omp를 되돌립니다.

전역 omp(`omp update`, npm)는 `~/.bun/bin/omp`를 미리 백업해 두면(심링크면 링크, 단독 실행 파일이면 파일 사본) 되돌릴 수 있습니다. 1과 2는 설치 형태에 따라 하나만 하고, 3은 공통입니다.

1. 단독 실행 파일이었다면 백업 파일을 복원합니다.
2. 링크 설치였다면 `bun install -g --no-cache --minimum-release-age=0 @oh-my-pi/pi-coding-agent@<v> @oh-my-pi/pi-natives@<n> @oh-my-pi/pi-natives-linux-arm64@<n>`(전역 `package.json`에 적힌 이전 버전)을 실행합니다.
3. 그 뒤 `jabbu-pocket omp trial`로 확인합니다.

전역 omp가 아니라 다른 실행 파일을 시험하려면 `jabbu-pocket omp trial --executable <절대경로>`입니다. herdr 워커, agy 드라이버는 이 설정을 쓰지 않습니다.

### 현황판

`jabbu-pocket dashboard`는 데몬과 따로 도는 읽기 전용 HTTP 현황판입니다. 데몬이 죽어도 "데몬 꺼짐"과 DB에 남은 상태를 보여 줍니다.

```sh
bun src/main.ts dashboard --port 7331          # http://127.0.0.1:7331/
bun src/main.ts dashboard                      # config "dashboard": {"port": 7331}를 씀
```

- **실행**:
  - 포트는 `--port` > config `dashboard.port` 순으로 정합니다. 둘 다 없으면 usage를 내고 종료 코드 2로 끝납니다.
  - 주소는 `--bind` > config `dashboard.bind` > `127.0.0.1` 순입니다. `127.0.0.1`·`::1` 밖의 값은 받지 않습니다.
  - 뜨면 `dashboard listening url=…` 한 줄을 내고 SIGTERM·SIGINT까지 돕니다.
  - config.json은 읽지만 토큰 파일은 읽지 않습니다(채팅 API 호출 없음).
  - 화면 마스킹용 값 색인은 데몬과 같은 비밀 이름 환경변수·`JABBU_SECRET_GUARD_FILES` 파일로만 채웁니다(토큰 값은 패턴 마스킹이 가립니다).
  - 스냅샷 한 번이 30초 안에 끝나지 않으면 그 요청은 500입니다(페이지는 갱신하지 못했다고 알립니다). 다음 요청이 새로 만듭니다.
- **밖에서 보기**: 현황판은 루프백에만 열고 자체 인증이 없습니다.
  - 다른 컴퓨터에서 볼 때는 SSH 포트 포워딩이 가장 간단합니다: `ssh -L 7331:127.0.0.1:7331 <서버>` 뒤 그 컴퓨터에서 `http://127.0.0.1:7331/`.
  - 휴대폰처럼 SSH가 어려운 곳에서 보려면 로그인을 앞에 둔 터널·리버스 프록시로만 엽니다(아래 **보안**의 Cloudflare Tunnel + Access 예).
  - 인증 없이 공개 주소로 열면 세션 내용(비밀 마스킹 뒤)이 누구에게나 보입니다.
- **경로**:
  - `/`(HTML): `?view=<보기>`면 그 보기가, `?card=<key>`면 그 카드 상세가, `?task=<TASK ID>`면 그 TASK 상세가, `?view=<보기>&item=<id>`면 그 행 상세가 열린 채 그려집니다.
  - `/api/snapshot`(JSON)
  - `/api/diff?lane=<레인 이름>` 또는 `?task=<TASK ID>`: 머지 전에 훑는 변경입니다.
    - 레인은 기준 브랜치와의 merge-base부터 클레임 커밋까지 전체이고, TASK는 브랜치 끝까지에서 `docs/tasks`를 뺀 것입니다.
    - 파일별 +/−와 헝크를 비밀 마스킹해 냅니다. 전체 400 KB·파일당 60 KB를 넘으면 잘라 `truncated: true`로 표시합니다.
    - 클레임 전 레인은 404 `no_claim`, 브랜치가 없는 TASK는 404 `gone`, 원격 TASK는 404 `remote_unsupported`입니다.
    - `?diff=lane:<이름>`·`?diff=task:<ID>`로 페이지를 열면 이 변경이 상세 화면으로 열립니다. `herdrBoard.url`이 있으면 레인 Outcome 카드와 `[TASK]` 도달 카드에 `변경 보기:` 링크 줄이 붙습니다.
  - `/api/turn/<입수 번호>/trace`: 그 턴의 트레이스 JSON입니다(아래 "턴 트레이스"). 대기 중이거나 없는 턴은 404 `{ ok: false, error }`입니다.
  - `/api/thread/conversation?origin=<대화 키>[&before=<cursor>]`: 그 대화의 omp·agy acp 세션입니다(아래 "턴"). 장부에 없는 대화는 404 `{"error":"unknown_origin"}`, 세션 파일이 없으면 404 `{"error":"no_session"}`입니다.
  - `/api/thread/live?origin=<대화 키>`·`/api/thread/live/events?origin=<대화 키>`: 진행 중 턴의 실시간 `생성 중` 블록 JSON·SSE입니다.
  - `/healthz`(`ok`)
  - `/manifest.webmanifest`와 `/icons/{icon-192,icon-512,icon-maskable-512,apple-touch-icon}.png`: Chrome·Edge에서 주소창의 설치 아이콘으로 현황판을 앱 창으로 띄울 때 쓰는 web app manifest와 아이콘입니다. 경로가 상대라 접두 경로 아래에서도 동작합니다.
  - 보드가 있으면 아래 보드 경로.
  - GET·HEAD만 받고 그 밖의 메서드는 405, 모르는 경로는 404입니다.
  - 같은 경로에 접두사가 붙어도(`/<접두사>/`, `/<접두사>/api/snapshot`) 같은 응답을 줍니다. 페이지 HTML은 `/`와 한 단계 접두 `/<접두사>/`뿐이라 `/api/`·`/healthz/`·`/a/b/`처럼 `/`로 끝나는 다른 경로는 404입니다.
  - 페이지 안의 요청은 상대 경로라 프록시가 접두 경로 아래에 붙여도 그대로 동작합니다. 접두 경로로 열 때는 끝의 `/`까지 붙여 엽니다.
  - 권장 노출은 접두 경로 없이 전용 호스트의 루트입니다(아래 보안 참고).
- **압축·캐시·사용 기록**:
  - 페이지·`api/*` JSON·스크립트·스타일은 `Accept-Encoding`이 gzip을 허용하면 gzip으로 보냅니다(1KB 미만 응답·SSE·아이콘 제외).
  - 페이지의 스크립트와 스타일은 내용 해시가 붙은 `app-<해시>.js`·`app-<해시>.css`로 나뉩니다(현재 해시만 200, `immutable` 1년 캐시, 그 밖은 404). HTML은 `no-store`입니다(CSP는 `script-src 'self'`).
  - 페이지와 상세 읽기는 `dashboard_request kind=<종류> view=<탭>`으로 한 줄씩 남습니다.
  - 몇 초마다 오는 `api/snapshot?view=<탭>` 폴링(숨은 탭의 60초 호출은 `snapshot_hidden`)은 1시간마다와 종료 때 `dashboard_request_summary window_s=<초> snapshot:<탭>=<횟수> snapshot_hidden:<탭>=<횟수>` 한 줄로 모입니다. 어느 탭을 보는지 셀 수 있습니다(kind와 탭 이름만 남김).
- **화면**: 데스크톱(1024px 이상)은 앱 셸입니다.
  - 위쪽 상단 바에는 빵부스러기(`jabbu / <보기>`), 상태 칩(데몬 켜짐/꺼짐, 게이트, 동결·drain, 보드 끊김, 마지막 갱신 시각), 검색(제목·TASK ID·머신), 테마 전환(`시스템`·`라이트`·`다크`, `localStorage`에 유지)이 있습니다.
  - 왼쪽 내비는 인박스·턴·흐름·승인 대기(기본)와 레인(레인이 없으면 숨김)·모니터·알림·시스템(보조 메뉴)입니다. 항목마다 아이콘과 개수 칩이 붙습니다(승인 대기·열린 알림·사건 난 모니터·정체 턴·확인 필요 항목·게이트는 경고색).
  - 가운데에 고른 보기가, 오른쪽에 상세 패널이 목록 옆에 열립니다. 가운데와 상세는 따로 스크롤합니다.
  - 보기 전환은 주소에 `?view=`로 남습니다. 모르는 보기 이름은 안내 문구와 함께 인박스로 돌아갑니다.
  - **키보드**: `Esc`로 열린 메뉴·팝오버·상세 패널(또는 트레이스 span 상세)을 닫거나 검색어를 비웁니다. 그 외 단축키와 명령 팔레트는 제공하지 않습니다.
  - **인박스**(기본): 그룹 4개(내 차례·진행 중·읽을 것·확인함)에 항목을 놓습니다.
    - 에이전트 패널 하나가 카드 하나입니다. 패널과 짝지어진 TASK는 그 카드에 합쳐 한 번만 나옵니다.
    - 확인 필요·진행 중 대화(자신·피어 봇)도 인박스에 함께 표시되며, 누르면 턴 상세가 열립니다.
    - 카드에는 TASK ID·머신, 제목(TASK 제목, 없으면 패널 라벨), PROGRESS 현재 단계 요약(막혔으면 막힌 이유), 상태 배지, 경과, `AC n/m`·`단계 n/m`이 있습니다.
    - 패널이 없는 열린 TASK는 TASK 단독 카드로 확인 필요 열에 나옵니다(보드가 없거나 끊기면 herdr 상태로 열을 고름).
    - 닫힌 지 7일 안 된 TASK는 완료·대기 열 아래 "최근 닫힘" 접이식 목록에만 있습니다.
    - 보드가 없는 설치본은 인박스 아래에 `herdr agent list` 결과(로컬과 `dispatchHosts` 호스트별)가 그대로 나옵니다.
  - **방치 필터**(`?stale=1`): 인박스 머리줄의 `방치 N` 칩을 누르면 TASK에 묶이지 않은 채 완료·대기 상태로 24시간 넘게(또는 그 상태가 된 시각을 모르게) 남은 herdr 패널만 보입니다. 그런 카드에는 `방치` 배지가 붙습니다.
    - N은 검색 전 수이고 검색과 함께 걸립니다.
    - 방치 패널이 없고 필터가 꺼져 있으면 칩이 없습니다.
    - 보기만 하며 패널을 닫지는 않습니다.
    - 데몬 재시작 직후에는 시각을 모르는 카드가 많아 N이 잠시 부풀 수 있습니다.
  - **안 읽음**: 이 브라우저에서 마지막으로 상세를 연 뒤 상태(패널·TASK 상태, 문서 판정 실패, 워커 확인, 열, 같은 상태로 다시 들어온 패널)가 바뀐 인박스 카드에 파란 점이 붙고 제목이 굵어집니다.
    - 열 머리 아래에 `안 읽음 N`과, 그 열의 보이는 카드를 모두 읽음으로 하는 `모두 읽음` 버튼이 뜹니다.
    - PROGRESS 갱신만으로는 안 읽음이 되지 않습니다.
    - 읽음 기록은 서버에 쓰지 않고 이 브라우저 `localStorage`(`jabbu-inbox-seen`)에만 두므로 기기마다 따로입니다.
    - 처음 열면 그때 보이는 전부를 읽음으로 시작합니다(보드·TASK 목록을 모두 읽은 뒤).
    - 순번·다음 줄·탭 제목은 바꾸지 않습니다.
  - **턴**(`?view=turns`): 대화(= 스레드 = omp 세션) 하나가 카드 하나이고, 인박스와 같은 열 3개(`확인 필요`·`진행 중`·`완료`)에 놓습니다.
    - 나오는 대화는 다음 셋입니다(최대 200개).
      - 열린 턴(`pending`·`sending`·`dispatched`·`uncertain`)이 있는 대화 전부
      - 마지막 활동(그 대화 턴들의 `COALESCE(last_event_at, dispatched_at, created_at)` 가운데 최신)이 24시간 안인 대화
      - 같은 `threadRef`를 가리키는 `running`(`ok`·`stale`) 백그라운드 작업이 있는 대화(24시간이 지났어도 포함)
    - 열은 이 순서로 처음 맞는 것입니다.
      - `확인 필요`: 열린 턴 가운데 `정체`가 있거나, 열린 턴 없이 마지막 턴이 실패일 때입니다. `정체`는 `inbound_starved` 게이트와 같은 기준입니다. 진행 턴이 마지막 omp 이벤트(이벤트가 없으면 dispatch 시각)부터 10분 넘게 무음이고, 그 대화가 만료 전 승인 카드를 기다리는 중이 아닐 때입니다.
      - `진행 중`: 열린 턴이 있거나, 같은 `threadRef`의 `running`(`ok`·`stale`) 백그라운드 작업이 있을 때입니다.
      - `완료`: 그 밖입니다(`dead`·`failed` 작업은 칸을 바꾸지 않음).
    - 카드에 있는 것입니다.
      - 머리줄: 마지막 턴의 종류(`대화`·`명령`·`자동 후속`·`모니터`)와 채널 ID. DM이면 `DM`, 채널 본문이면 `<채널> 채널 메인`입니다.
      - 제목: 대화 첫 턴의 요청 한 줄입니다. 비밀 마스킹 → `[첨부: …]`는 `[첨부]` → 줄바꿈·연속 공백은 한 칸 → 80자 넘으면 79자+`…` 순으로 다듬습니다. 명령은 명령과 인자, 모니터는 모니터 이름입니다.
      - 요약: 마지막 턴의 요청 한 줄과 대기 이유(`재시작 대기`·`동결 중`·`팔로업 대기`·`앞 턴 대기`·`전달 대기`)입니다.
      - 상태 배지·`정체`·drain 중의 `재시작이 기다리는 턴`·`백그라운드 작업 N` 배지 링크(작업 상세를 여는 형제 링크, 여럿이면 가장 최근 `updatedAt` 작업)
      - 마지막 활동 시각, `턴 n`(24시간 안 턴 수)·`진행 n`(열린 턴 수)
    - 열 안은 최근 활동 순입니다. List(`?view=turns&layout=list`)는 같은 카드를 상태·제목·종류·턴 수·경과·갱신 열의 표 하나로 보여 줍니다.
    - drain 중이면 보드 위에 `진행 중인 턴 N개가 끝나면 재시작합니다 (가장 오래된 턴 경과 X). 그동안 들어온 요청은 재시작 뒤 처리됩니다.` 안내가 뜹니다.
    - 왼쪽 메뉴 "턴" 개수는 열린 턴이 있는 대화 수 + `running` 작업 수입니다. 머리말의 "진행 중 스레드" 수는 `진행 중` 칸에 놓인 스레드 수입니다.
    - 스냅샷 `turns.threads`가 그 재료이고, 열린 턴 행 그대로인 `turns.items`도 남아 있습니다.
    - 카드를 누르면(`?view=turns&item=<대화 키>`) 상세에 탭 `개요 / 대화 / 트레이스`가 뜨고 `대화`가 먼저 열립니다.
      - 상세 상단 바의 `디스코드에서 답하기`가 `https://discord.com/channels/…`를 새 탭으로 엽니다. Discord DM은 늘 보이고, 서버 채널·스레드·Discord 작업 레인은 `channels.discord.guildIds`에 서버가 정확히 하나일 때만 보입니다(턴 기록에 서버 ID가 없음).
      - `개요`는 마지막 턴의 상태·종류·대기 이유·요청·시작·경과·마지막 이벤트 뒤·스레드·입수 번호와 최근 턴 20개(시각·상태·요청 한 줄, 누르면 그 턴의 트레이스)입니다.
      - `대화`는 그 대화의 omp·`agy acp` 세션(`sessions/<대화>/e<n>/` 최신 파일, `!resume`으로 고른 파일이 있으면 그 파일, agy는 `agy-conversation.json`이 가리키는 `transcript.jsonl`)을 보여 줍니다.
        - 사용자 글, 모델 글, 접힌 "생각", 도구 호출(의도 한 줄, 없으면 인자 한 줄 120자)과 결과(앞 4000자, 실패면 `실패`, 결과가 아직 없으면 `진행 중`)를 인박스 카드의 대화와 같은 모양으로 보여 줍니다.
        - 하위 에이전트는 그것을 띄운 `task` 호출의 결과 아래에 마지막 답만 붙습니다.
        - 한 번에 최근 대화 턴(사용자 글 하나부터 다음 사용자 글 전까지) 20개이고, "이전 대화 더 보기"로 앞을 읽습니다.
        - 스냅샷이 갱신될 때 그 대화의 마지막 활동이나 마지막 턴 상태가 바뀌었으면 다시 읽습니다(아래에 붙어 있으면 따라 내려가고, 위로 올려 읽는 중이면 위치를 지킴).
        - 턴이 도는 동안에는 대화 맨 아래 `생성 중` 블록에 모델이 쓰는 글·생각·준비/실행 중 도구의 부분 출력이 `api/thread/live/events`로 1초 안팎 지연으로 따라오고, 메시지가 끝나면 확정본으로 바뀝니다.
      - 옛 주소 `?view=turns&item=<입수 번호>`는 그 턴이 든 대화를 `트레이스` 탭으로 엽니다.
  - **턴 트레이스**(턴 상세의 `트레이스` 탭, 기본은 마지막 턴): 그 턴의 omp 세션 기록(`sessions/<대화>/e<n>/` 최신 파일, `!resume`으로 고른 파일이 있으면 그 파일)에서 턴이 시작된 뒤(같은 대화의 다음 턴 시작 전까지)의 모델 호출·도구 호출·하위 에이전트(`<세션 파일 이름>/<이름>.jsonl`, 2단계까지)를 시간축 막대 한 줄씩으로 그립니다.
    - 색은 모델 호출 보라, 도구 청록, 턴·하위 에이전트 슬레이트, 실패 빨강입니다.
    - 행마다 걸린 시간과 비용(턴·하위 에이전트는 자식 합계)을 붙이고, 끝난 호출 가운데 가장 오래 걸린 것에 "가장 느림"을 표시합니다. 위에는 전체 경과·모델·도구·하위 에이전트 수·토큰·비용 합계가 나옵니다.
    - 턴이 도는 동안에는 실행 중 막대와 "지금" 선이 1초마다 자라고 5초마다 기록을 다시 읽으며, 새로 온 호출은 한 번 강조됩니다. 도구 결과 뒤의 모델 호출은 끝나야 기록되므로 그동안은 "응답 생성 중" 행으로 보입니다.
    - 축은 10초·20초·30초·1분·2분·5분… 같은 둥근 단위로 늘어납니다.
    - 끝난 하위 에이전트는 접힌 채 시작합니다. 행을 누르거나 `Enter`/`Space`로 트리 아래에 그 단계의 상세(시작 시각, 소요, 의도, 모델, 토큰, 비용, 오류)를 엽니다. 연 채로 `↑`/`↓`(`j`/`k`)로 옮기면 상세가 따라옵니다.
    - `→`는 펼치기 또는 자식으로, `←`는 접기 또는 부모로, `Home`/`End`는 처음·끝 행으로 갑니다. `Esc`는 상세를 닫습니다(상세가 닫혀 있으면 패널을 닫음).
    - `트레이스` 탭이 열리면 데스크톱 상세 패널이 넓어집니다. 560px보다 좁으면 행이 이름·시간·비용 한 줄과 막대 한 줄로 쌓입니다.
    - 한 기록당 최근 400개 호출까지만 보여 주고 나머지는 생략을 알립니다.
    - 그 턴이 `jabbu_dispatch`·레인·agy로 위임한 워커([TASK]·레인·agy)는 자식 행으로 같이 그려집니다. 세션 기록이 남지 않은 모델 호출은 `단계 기록 없음` 줄로 보입니다.
  - **백그라운드 작업**(턴 보기의 보드 아래): 데몬·DB·herdr 밖에서 오래 도는 작업(예: `setsid nohup bun …`)은 `<jabbu 홈>/jobs/<이름>.json`에 진행 상태를 쓰면 여기에 행으로 나옵니다.
    - `<이름>`은 `^[a-z0-9][a-z0-9._-]{0,63}$`이고 확장자 `.json`만 읽습니다(그 밖의 파일·디렉터리는 열지 않음).
    - 필드는 다음과 같습니다.
      - 필수: `state`(`running`|`done`|`stopped`|`failed`, `stopped`는 일부러 멈춘 작업)·`updatedAt`(ISO 8601)
      - 선택: `title`·`done`·`total`·`unit`·`startedAt`·`pid`·`thread`·`detail`·`log`·`progress`·`cwd`
      - `thread`는 작업을 띄운 대화 `<채널>:<ts>`입니다. 같은 `threadRef`를 가진 스레드가 있으면 `running`·`ok`/`stale` 작업이 그 스레드를 `진행 중` 칸에 올리고 배지로 연결합니다.
      - `log`는 경로만 보이고 파일은 읽지 않습니다.
      - `progress`는 진행 파일 경로, `cwd`는 작업 프로세스의 작업 디렉터리입니다.
    - `progress`와 `cwd`는 `<jabbu 홈>`·`$HOME/work`·`$HOME/.jabbu-*` 아래이고 경로 어디에도 `secrets` 구성 요소가 없을 때만 엽니다(밖이거나 심볼릭 링크로 벗어나면 경로 글자만 보임).
    - `progress`는 `realpathSync`로 실경로와 정규 파일 여부를 확인한 뒤 끝 64KiB만 읽어 비밀 마스킹(redact) 후 마지막 40줄을 상세 개요에 보입니다. `cwd`는 omp 세션 폴더를 고르는 데만 씁니다.
    - 예: `{"title":"oh-my-pi 코드 지도","state":"running","done":290,"total":10254,"unit":"조각","updatedAt":"2026-11-04T22:48:44+09:00","pid":494313}`.
    - 쓰는 쪽은 같은 디렉터리의 임시 파일(예: `<이름>.json.tmp`)에 쓴 뒤 `rename`으로 바꿔 넣습니다(현황판이 반쯤 쓴 파일을 읽지 않게).
    - `done`·`total`이 0 이상 정수이고 `done ≤ total`일 때만 진행 막대와 `done/total unit (pct%)`가 나옵니다.
    - 상태 판정은 다음과 같습니다.
      - `state=failed`는 실패입니다.
      - `running`인데 `pid`가 있고 그 프로세스가 없으면 멈춤(프로세스 없음)입니다.
      - `running`인데 `updatedAt`이 10분 넘게 지났으면 갱신 끊김입니다.
      - JSON이 깨졌거나 `state`·`updatedAt`이 없으면 파일 오류입니다(제목은 파일 이름, 설명은 오류 요약).
      - 나머지는 진행 중·완료·중단입니다.
    - 완료·중단은 보드 아래 "끝난 백그라운드 작업"에 접혀 있고 `updatedAt` 뒤 24시간까지만 보이며, 최대 50개를 최근 갱신 순으로 보입니다.
    - `title`·`detail`은 비밀 마스킹 뒤 120자·200자로 자릅니다.
    - 왼쪽 메뉴 "턴" 개수에는 `running` 작업 수가 더해집니다. 실패·멈춤·갱신 끊김·파일 오류 작업이 있으면 경고 표시가 켜집니다.
    - 행을 누르면(`?view=turns&item=job:<이름>`) 상세에 두 탭이 열립니다.
      - `개요`: 상태·진행·시작·마지막 갱신·pid·스레드·로그·진행 파일·작업 디렉터리·설명과 진행 기록 40줄
      - `트레이스`: 경로 `api/job/trace?name=<이름>`으로 `cwd`의 최신 omp 세션을 보여 줍니다. `running`이고 `dead`가 아니면 live로 5초마다 재읽기하고, 상태가 바뀌면 한 번 더 읽은 뒤 멈춥니다.
    - 현황판은 이 디렉터리를 읽기만 하고 파일을 만들거나 지우지 않으므로, 다 끝난 파일은 쓰는 쪽이 지웁니다(지우지 않아도 `done`·`stopped`는 24시간 뒤 목록에서 빠짐).
    - 진행 파일이 없어도 `systemd-run --user --unit=jabbu-<이름> …`으로 띄운 작업은 도는 동안 `<이름>`으로 진행 중 행이 나옵니다.
      - `systemctl --user show 'jabbu-*.service'`에서 `Transient=yes`·`ActiveState=active`인 유닛입니다.
      - 제목은 유닛 설명이라 `--description="<제목>"`을 주면 읽기 좋습니다.
      - 같은 이름이나 같은 pid의 진행 파일이 있으면 파일 행만 나옵니다. 진행 파일을 대신 써 주는 `jabbu-job-*` 유닛은 나오지 않습니다.
      - 유닛은 끝나면 목록에서 바로 빠지므로 완료·실패를 남기려면 진행 파일을 씁니다.
      - `systemctl`이 없는 호스트는 이 목록이 비고, 다른 이유로 실패하면 "systemd 유닛 목록" 파일 오류 행 하나가 나옵니다.
  - **모니터**(`?view=monitors`): 켜진 모니터를 다음 실행 순(`오늘`·`내일`·`그 뒤`·`예정 없음` 묶음)으로 한 행씩 보여 줍니다.
    - 행에는 다음 항목이 나옵니다.
      - 다음 실행 시각과 일정(`매일 07:30`·`평일 09:00`·`10분마다`). 그 밖의 cron은 원문으로, Asia/Seoul이 아니면 시간대 이름을 함께 보입니다.
      - 지시 첫 문장(마스킹, 80자).
      - 보내는 곳(`오너 DM`·`로그 채널`·`채널 <ID>`, 사본은 `+ 사본`)·모델·절차 파일·스크립트 이름 칩.
      - 최근 7회 점(점마다 시각과 결과 이름표, 수동은 점선).
      - 마지막 실행(`전달 11-05 23:35 · 5분 52초`). 재시도면 `재시도 N회 · 지연 포함 …`이 붙습니다.
    - 배지와 주의 표시는 다음과 같습니다.
      - 마지막 실행이 아직 끝나지 않았으면 `실행 중`이 붙습니다.
      - 가장 최근 실행부터 연달아 실패했으면 `최근 실패`·`연속 실패 N회`가 붙습니다(최근 7회 안에서 셈).
      - 열린 사건이 있으면 `사건 N` 배지가 붙습니다.
      - 연속 실패나 열린 사건이 있는 모니터가 있으면 내비의 모니터 숫자와 시스템 보기의 모니터 카드가 주의로 바뀝니다.
    - 목록 위 한 줄에는 오늘 남은 실행 수와, 최근 30일(예정 시각 기준) 전달·조용히 끝남·건너뜀·실패 횟수 합계가 나옵니다.
    - 검색은 이름·지시 첫 문장·보내는 곳·일정·모델·파일 이름에 맞춥니다.
    - 행을 누르면(`item=<모니터 id>`) 다음 내용이 바로 보입니다.
      - 일정·보내는 곳·모델·상태(실행 중·연속 실패·열린 사건).
      - 최근 30일 결과 횟수.
      - 정기 실행의 끝날 때까지 걸린 시간 중앙값(재시도 대기 포함, 수동 실행 제외).
      - 그 모니터의 대화가 턴 보드에 있으면 `이 모니터의 대화 보기` 링크.
    - 지시 원문·절차 파일 앞 2000자·최근 실행 10개는 경로 `/api/monitor/detail?id=<모니터 id>`로 그때 읽어 채웁니다. 이 경로는 JSON을 돌려주고, 빈 id는 400 `{"error":"invalid_id"}`, 없는 모니터는 404 `{"error":"unknown_monitor"}`입니다.
  - **나머지 보기**: 레인, 승인 대기, 알림, 시스템. 행을 누르면 스냅샷에 있는 필드만으로 상세가 열립니다.
  - **승인 대기**: 대기 중인 승인 카드마다 행 하나입니다.
    - 제목은 요약 첫 줄의 첫 문장입니다(80자 넘으면 79자+`…`).
    - 배지는 두 가지입니다.
      - 남은 시간: `N분 남음`. 10분 이하면 경고색이고, 만료 시각이 지났으면 `만료 처리 중`입니다.
      - `되돌릴 수 없음`: `되돌리기` 값이 가역 안내로만 읽히지 않는(불가·주의 문구가 있는) 요청에 붙습니다.
    - 메타 줄은 `요청 HH:MM · 만료 HH:MM`과 요청한 곳(`DM`·`채널 <C> 스레드`·`채널 <C> 메인`)입니다.
    - 상세에는 다음이 나옵니다.
      - 요약 전문.
      - 승인 카드와 같은 `할 일`·`이유`·`영향`·`되돌리기`(값 있는 것만).
      - 남은 시간·요청·만료·요청한 곳.
      - `카드 열기`·`요청 스레드 열기` 링크(새 탭).
      - 승인 ID·대화 키는 접힌 `내부 정보` 안에 있습니다.
    - 승인·거절은 채팅의 승인 카드에서 합니다.
    - 세부 항목과 링크는 승인 장부의 `detail_json`·`card_url`·`origin_url`(카드를 올릴 때 저장, permalink를 못 구하면 비움)에서 옵니다. 이 칼럼이 생기기 전 행은 `세부 내용 없음(요약만 받은 요청)`과 `승인 메시지에서 승인하거나 거절해요.`만 보입니다.
    - 대기 목록 위 한 줄에는 최근 7일 동안 끝난 요청의 `승인`·`거절`·`답장`(있을 때만)·`만료` 횟수가 나옵니다. 오너가 답한 것(만료 제외)의 카드 게시부터 답까지 걸린 시간 중앙값도 함께 나옵니다.
    - 대기 목록 아래 `최근 결정`에는 끝난 요청 20개가 결정 시각 최신순으로 나옵니다(결과 배지, `요청 MM-DD HH:MM · <걸린 시간> 뒤 <결과>`, 요청한 곳). 누르면 같은 상세가 남은 시간·만료 대신 결과·요청·결정 시각으로 열립니다.
    - 내비의 승인 대기 숫자는 대기 중인 것만 셉니다.
  - **알림**: 아직 정리되지 않은(`alerted`) 인시던트마다 카드 하나입니다.
    - 제목은 사람이 읽는 이름입니다.
      - `gate:<이름>`은 게이트 이름표입니다. 예: "최근 1시간 턴 실패가 3회 이상", "레인이 24시간 넘게 멈춤", "백업이 36시간 넘게 없음". 숫자는 `src/ops/gates.ts` 상수에서 만들고, 이름표에 없는 게이트는 이름 그대로 보입니다.
      - `turns:<대화>`는 "대화 턴 연속 실패 · <대화>"입니다.
      - `dispatch:<대화>`는 "턴 전달 실패 · <대화>"입니다.
    - 배지는 같은 스냅샷의 게이트 판정으로 정해집니다.
      - `지금 열림`(빨강).
      - `지금은 닫힘 · 기록만 남음`(회색).
      - `상태 모름`(노랑): 게이트를 읽지 못했거나 게이트가 아닌 알림입니다.
    - 지금 열린 것이 먼저, 그다음 최근 발생 순입니다. 카드에는 처음·마지막 시각, 횟수, 지속 시간, 할 일 한 줄이 있습니다.
    - 열린 알림이 없고 기록만 남았으면 위에 "지금 열린 알림은 없습니다" 안내가 뜹니다.
    - 왼쪽 내비의 알림 숫자는 지금 열린 알림 수만 세어 경고색으로 보이며, 열린 것이 없으면 숫자를 감춥니다(닫힌 기록은 목록에만 남음).
    - 서명 해시·범위·인시던트 id·게이트 detail은 상세 패널에만 있고, 서명은 복사 버튼으로 복사합니다.
  - **시스템**: 묶음 카드를 데스크톱 2~3열, 좁은 화면 1열로 놓습니다. 카드 머리글에는 상태 점과 `정상`·`주의`·`문제` 글자가 함께 붙습니다. 일부 카드는 설정·데이터가 있을 때만 표시합니다. 카드는 다음과 같습니다.
    - 데몬: 켜짐/꺼짐·시작 뒤 경과·커밋·omp 버전·동결·drain.
    - Discord 게이트웨이.
    - 봇 상태.
    - 스윕·하트비트: 나이·loop ms. `SWEEP_STALLED_MS`를 넘으면 주의입니다.
    - 전달 장부: 대기·보내는 중·확인·모호·만료. 모호·만료가 있으면 주의입니다.
    - 백업: 로컬·오프사이트 마지막 시각과 나이. 36시간(`BACKUP_MAX_AGE_MS`)을 넘으면 주의입니다.
    - 7일 비용.
    - 호스트 리소스.
    - 워커 풀.
    - 계정 한도.
    - 게이트: `jabbu-pocket gates`와 같은 게이트를 한 줄씩 보이고, 열린 것이 위에 놓입니다.
    - 모니터·herdr 머신: 개수와 연결 상태.
  - **상세 패널**: 카드·행을 누르면 페이지 안에서 열리고 주소에 `card=`·`task=`·`item=`이 붙습니다.
    - 새 탭으로 열지 않습니다. 새 탭은 "herdr에서 답하기"·"디스코드에서 답하기"·대화 속 외부 링크만 엽니다.
    - 닫기 버튼이나 Escape로 닫으면 포커스가 고른 카드로 돌아가고, 뒤로가기를 누르면 열기 전 주소로 돌아갑니다.
    - 상세 헤더에는 `TASK ID 복사`·`브랜치 복사`·`카드 키 복사` 버튼이 있습니다. 누르면 클립보드에 복사되고 하단 토스트(`복사됨: …`)로 알려 줍니다.
    - TASK 상세(그리고 TASK가 짝지어진 카드 상세)에는 다음이 나옵니다.
      - ID·위험 등급·브랜치·머신.
      - AC 충족 수/전체(막대).
      - 단계와 지금 단계.
      - PROGRESS status·updated·막힌 이유·워커 상태.
      - AC 체크 목록(항목마다 충족/미충족)과 단계 목록(완료·지금·남음).
    - 두 목록은 스냅샷의 열린 TASK에 붙는 `acceptance`(`{ id, text, checked }`)·`steps`(`{ id, text, done }`)에서 오고, 문구는 비밀 마스킹을 거칩니다.
    - 대화 탭의 도구 호출 블록은 한 줄 요약으로 접혀 있고 눌러서 펼칠 수 있습니다.
  - **흐름 고리**: 요청 스레드 하나가 어떤 `[TASK]`들을 거쳐 어디까지 왔는지를 `요청` 상자 → 병렬 묶음 상자들로 그립니다. 왼쪽 내비의 흐름 메뉴나 `?view=flow` 주소로 엽니다.
    - 대상은 최근 7일 안에 등록됐거나 아직 열린(working·blocked·review) TASK가 있는 요청 스레드입니다.
    - 상자마다 상태 칩과 지금 단계 한 줄이 붙습니다. 열린 TASK 가운데 막힌 첫 TASK(없으면 가장 먼저 등록된 열린 TASK)에 `지금 여기`가 표시됩니다.
    - `요청` 상자 제목은 그 스레드 첫 입수 글의 한 줄입니다.
      - jabbu-pocket가 붙인 인용 감싸기(`[인용·전달된 자료]` 안내 줄과 `<<<quoted-…>>>` 블록, 닫히지 않은 여는 표지 뒤 전부)는 빼고 오너 글만 잇습니다.
      - 남은 글이 없거나 첨부뿐이면 `[첨부] <첫 TASK 제목>`입니다(턴 보드 요청 한 줄도 같은 규칙, TASK가 없으면 첨부 파일 이름).
    - 턴·TASK·인박스 카드 상세 패널에는 그 스레드의 고리가 `n/m 끝남`과 함께 따로 절로 나옵니다.
    - TASK 상자를 누르면 `?view=flow&item=<TASK ID>` 페이지에서 그 TASK 상세가 열립니다.
    - **병렬 묶음**: TASK를 등록 시각 순으로 놓고, 지금 묶음이 끝나기 전에 등록된 TASK는 같은 묶음 상자에 세로로 쌓습니다.
      - 묶음이 끝나는 때는 묶음 안 TASK의 닫힌 시각 중 가장 늦은 때입니다. 열린 TASK는 등록 뒤 10분으로 봅니다.
      - 묶음 머리에는 `1차 · 병렬 3`과 걸린 시간이 붙습니다(열린 TASK가 있으면 `진행 중`).
      - 등록 시각을 읽을 수 없는 TASK는 맨 끝에 혼자 묶음이 됩니다.
      - 좁은 화면에서는 묶음을 세로로 쌓습니다.
    - **대기 알약**: 묶음 사이 화살표 위의 노란 `대기 N분`(`N시간 M분`, 초는 버림)은 앞 묶음이 끝난 뒤 다음 묶음이 등록되기까지 걸린 시간입니다. 앞 묶음에 열린 TASK가 있거나 1분 미만이면 나오지 않습니다.
    - **단계 띠**: TASK 상세의 AC·단계 목록 위에 `스펙 → S1…Sn → 판정 a/b → 리뷰 → 반영` 띠가 나옵니다. 칸은 끝남(초록)·지금(파랑, `지금 여기`)·시작 전(점선)으로 구분합니다.
      - 단계가 9개를 넘으면 접습니다. 지금 단계 앞의 끝난 단계는 `S1–Sk 끝남` 한 칸으로, 지금 단계 뒤 셋째부터는 `+m 남음` 한 칸으로 접습니다.
      - 막힌 TASK는 지금 칸(없으면 판정 칸)이 빨강이고, 띠 위에 `막힘 <이유>`가 붙습니다.
      - 리뷰 대기는 리뷰 칸이 지금이고, 완료는 모두 끝남이며, 취소는 띠가 흐려집니다.
      - 단계 목록이 없는 TASK에는 띠가 없습니다.
  - **작업 내역**: 헤드리스로 도는 `[TASK]`(`runtime='headless'`)의 TASK 상세와 흐름 보기 항목(`?view=flow&item=T-…`)에는 그 워커 세션(`jabbu/task/<에이전트>`)의 대화(`api/thread/conversation`)와 진행 중 턴 실시간(`api/thread/live/events`)이 붙습니다.
    - herdr로 도는 TASK는 지금처럼 보드 카드로 봅니다.
    - 이 대화는 TASK 상세에서만 보이고 턴 보드 스레드 목록(`turns.threads`)에는 따로 나오지 않습니다.
  - 좁은 화면(1024px 미만)에서는 화면이 다음과 같이 바뀝니다.
    - 내비가 줄바꿈되는 칩 줄이 됩니다.
    - 인박스 열은 세로로 쌓여 열 칩으로 이동합니다.
    - 표는 카드처럼 접힙니다.
    - 상세는 전체 화면으로 열려 뒤로가기로 닫힙니다.
  - **다음 줄**: 인박스 열 위에 지금 먼저 볼 확인 필요 항목 하나를 `다음 · 제목 · 이유 · 머신·TASK · 기다린 시간` 한 줄로 보입니다.
    - 확인 필요 순번은 다음 무리 순입니다. 무리 안에서는 오래 기다린 순입니다.
      1. 실패(문서 판정 실패·워커 확인 실패·워커 사라짐·알 수 없는 상태).
      2. 막힘.
      3. 그 밖(에이전트 카드 없음 등).
      4. 답변 도착(TASK 없는 패널이 끝나 다음 지시를 기다림).
    - 이유는 실패 사유가 먼저입니다.
    - 검색어와 무관하게 전체 첫 항목입니다. 누르면 상세가 열리고, 옆의 `herdr에서 답하기 ↗`(그 패널에 답하는 곳이 있을 때)는 새 탭으로 엽니다.
    - 그 카드에는 `다음` 꼬리표가 붙고, 실패 무리 카드는 빨간 왼쪽 테두리입니다.
    - 확인 필요가 없으면 `다음 · 기다리는 항목 없음`, 갱신 실패·데몬 꺼짐·보드 끊김이면 `다음 · 상태 모름 — 갱신 끊김`입니다.
    - 새로 확인 필요가 되거나 열을 옮긴 카드에는 1.6초 동안 고리가 한 번 그려집니다.
    - 카드 `since`(그 상태가 된 시각)는 `<jabbu 홈>/dashboard-board-since.json`에 남아, `jabbu-dashboard`를 재시작해도 같은 상태면 이어집니다.
      - 파일은 0600이고, 상태가 바뀔 때만 임시 파일 뒤 rename으로 씁니다.
      - 보드에서 사라진 카드는 7일 뒤 지웁니다.
    - 파일이 없거나 깨졌거나 저장된 상태와 다르면, 재시작 직후 처음 본 카드는 시각을 모르는 카드(`since` 0)가 됩니다.
      - 카드·상세·다음 줄 경과가 `-`로 보입니다.
      - 같은 무리 안에서 시각을 아는 카드보다 뒤에 놓여 `다음`으로 뽑히지 않습니다.
    - 현황판이 켜진 뒤 바뀐 상태는 바뀐 시각부터 셉니다.
  - **묻는 말·마지막 말**: 이 현황판이 도는 머신(local)의 omp 패널이 막혔거나(blocked) 끝났으면(done), 그 패널의 세션 파일에서 마지막 assistant 메시지를 찾습니다.
    - 세션 파일은 `herdr agent list`가 주는 `agent_session` 경로(절대경로 `.jsonl`만)입니다. 끝에서부터 256KB씩 줄 단위로 거꾸로 읽습니다(최대 4MB).
    - 막힌 패널 카드는 다음을 보입니다.
      - 답을 기다리는 `ask` 질문을 `묻는 말: <질문>`으로(여러 개면 `외 N개`), 선택지를 그 아래 한 줄(` / `로 이음)로 보입니다.
      - 결과가 안 온 다른 도구 호출이면 `도구 실행 승인 대기: <도구>`를 보입니다.
      - 오류로 끝났으면 `프로바이더 오류: <첫 줄>`을 보입니다.
    - TASK 없이 끝난 패널(답변 도착)은 마지막 답의 첫 문장(120자까지)을 보입니다.
    - 다음 줄 이유도 같은 말로 바뀝니다(`답변 도착 · <첫 문장>`). 카드 상세에는 질문 전체와 선택지 전체가 목록으로 나옵니다.
    - 모두 비밀 마스킹을 거칩니다.
    - 읽기에는 한도가 있습니다.
      - 한 스냅샷에서 읽는 패널은 12개(막힌 패널 먼저)까지, 읽기 전체 1.5초까지입니다.
      - 바뀌지 않은 파일(경로·수정 시각·크기 같음)은 다시 읽지 않습니다.
      - 깨진 줄은 건너뜁니다. 파일이 없거나 읽지 못하면 그 패널만 비며 상세에 작은 글로 남습니다.
    - 다른 호스트(`dispatchHosts`, 예: WSL) 패널의 세션 파일은 읽지 않습니다.
  - **모델 칩**: 턴 보드 카드 아래 줄과 대화 상세 `개요`에 그 대화의 omp 세션이 쓰는 모델(공급자 뺀 이름)과 thinking을 `claude-opus-5-5 · high` 칩으로 보입니다.
    - 세션 파일은 `origins.session_file`입니다. 없으면 그 대화 `session_dir` 바로 아래 가장 최근 `*.jsonl`을 씁니다.
    - 그 파일의 앞 64KB와 끝 256KB(256KB 이하 파일은 통째로)에서 마지막 assistant 메시지의 모델·`thinking_level_change`를 읽습니다. `!model`·`!thinking`으로 정한 값이 있으면 그 값을 씁니다.
    - 폴백 판정은 마지막으로 읽은 `model_change`의 `resolvedModelIsFallback`이 참일 때뿐입니다. 그때 칩이 경고색과 `폴백` 글자로 바뀝니다. 읽지 않는 중간 구간에서 폴백으로 갔다가 돌아온 것은 보이지 않습니다.
    - 파일이 없거나 모델을 못 찾으면 칩이 없습니다. 같은 파일(경로·크기·수정 시각)은 다시 읽지 않습니다.
  - **마지막 지시**: jabbu-pocket가 herdr 에이전트에 지시를 넣을 때마다 비밀 마스킹한 한 줄 미리보기(120자)와 시각을 `herdr_prompts` 표에 남깁니다.
    - 기록 대상은 위임 새 시작·후속, `[TASK]` 시작·재개, 스위퍼 리마인더입니다. herdr가 받았을 때만 남기며, 시작 확인이 안 된 후속도 포함합니다.
    - 에이전트당 최근 20개만 두고, 30일 지나면 지웁니다. 원문은 남기지 않습니다.
    - 에이전트 보드 카드에는 같은 이름의 최근 기록이 `마지막 지시 · <얼마 전>: <미리보기>` 한 줄로 붙습니다. 카드 상세에는 `마지막 지시` 절로 붙고, 리마인더는 `리마인더`로 표시됩니다.
    - 로컬 카드는 로컬 herdr 기록만 봅니다. 다른 머신 카드는 원격 호스트 기록 가운데 이름으로만 찾으므로, 서로 다른 원격 호스트가 같은 이름을 쓰면 가장 최근 것이 보입니다.
    - 기록이 없으면 줄이 없습니다.
  - **숫자 키**: 화면에 보이는(검색으로 걸러진 뒤) 확인 필요 카드 앞 9개에 1~9 번호가 붙습니다.
    - 인박스에서 입력창·모달 밖이면 그 숫자 키로 상세를 엽니다.
    - `r`은 다음 줄 항목의 `herdr에서 답하기`를 엽니다.
  - **탭 신호**: 탭 제목과 파비콘이 상태를 알려 줍니다.
    - 탭 제목은 확인 필요 개수를 보입니다(`(2) 확인 필요 · jabbu 현황판`, 없으면 `jabbu 현황판`). 갱신 실패·데몬 꺼짐·보드 끊김이면 `(!) jabbu 현황판`을 보입니다.
    - 파비콘은 보통·빨간 점(확인 필요)·회색(이상)으로 바뀝니다.
    - 탭이 숨어 있어도 60초마다 스냅샷만 받아 제목·파비콘을 고칩니다. 스냅샷 요청은 8초 안에 답이 없으면 갱신 실패로 봅니다.
  - 첫 화면은 서버가 그립니다(자바스크립트 없이도 읽힘). 15초마다 `api/snapshot`을 다시 받아 다시 그립니다. 외부 CDN·폰트·스크립트는 없습니다.
- **읽기 전용**: 스냅샷은 10초 동안 재사용합니다(그동안 데몬 소켓·herdr·ssh·git을 다시 부르지 않음).
  - 그 뒤의 요청은 가진 스냅샷을 바로 답합니다. 홈이 바뀌었거나 60초가 지났으면 뒤에서 한 번만 다시 만듭니다.
    - 그래서 15초마다 묻는 화면은 항상 바로 답을 받고, 최대 한 번의 폴링만큼 묵은 값을 봅니다.
    - 스냅샷의 `generatedAt`이 만든 시각입니다.
  - 새 계산을 기다리는 경우는 둘입니다.
    - 첫 요청.
    - 홈이 바뀐 뒤 30초(15초 폴링 두 번)가 넘은 스냅샷(안 바뀐 홈은 90초).
  - 뒤에서 도는 계산이 실패하면 로그(`dashboard snapshot_failed`)를 남기고, 위 30초(안 바뀐 홈은 90초) 한도까지 묵은 값을 계속 답합니다.
  - DB는 매번 읽기 전용 핸들로만 엽니다. 전달 장부를 건드리는 `Store`나 task 장부 쓰기 핸들은 열지 않습니다.
  - 섹션마다 `{ ok: true, … }` 또는 `{ ok: false, error }`라서, herdr 호스트 하나가 꺼져 있어도 그 항목만 실패로 보입니다.
  - `gates`와 `backup`도 같은 규칙입니다.
    - `gates`: 게이트별 `name`·`state`·`detail`. `jabbu-pocket gates`와 같은 `collectGates`를 스냅샷당 한 번 부릅니다.
    - `backup`: `local`·`offsite`의 시각과 나이. 오프사이트 미설정은 `null`입니다.
    - 게이트 판정이 실패하면 `gates`만 `ok:false`가 되고, 알림 카드는 `상태 모름`으로 보입니다.
  - 제한시간은 데몬 소켓 10초, `herdr agent list` 로컬 10초·ssh 15초, TASK 문서 평가 행당 15초입니다.
- **보안**: 메시지 본문(입수 원문, 전달 본문, 모니터 답·payload·지시, 승인 답글)은 스냅샷에 넣지 않습니다.
  - 예외는 다음뿐입니다.
    - 턴 보드 대화들의 요청 한 줄과 모니터 지시의 첫 문장 한 줄. 비밀 마스킹을 거친 80자까지만 넣습니다(모니터 턴은 넣지 않음).
    - 로컬 omp 패널이 막혔거나 끝났을 때 그 패널의 대기 중 `ask` 질문·선택지(각 400자까지)와 막힌 이유·마지막 답 첫 문장(120자까지). 비밀 마스킹해 넣습니다(위 **묻는 말·마지막 말**).
  - 요청할 때만 내보내는 것은 다음과 같습니다.
    - 모니터 지시·절차 파일 전문은 `api/monitor/detail`에서만, 비밀 마스킹해 내보냅니다. 모니터 답·payload는 어디에도 내보내지 않습니다.
    - omp 세션 본문은 `api/thread/conversation`에서만, 모든 글(사용자 글·모델 글·생각·도구 의도·출력)을 비밀 마스킹해 내보냅니다. 세션 내용이 보이므로 루프백 밖 노출은 아래 Cloudflare Access 뒤에서만 합니다.
  - 턴 트레이스(`api/turn/<입수 번호>/trace`)는 세션 기록 가운데 일부만 내보냅니다.
    - 내보내는 것: 도구 이름·모델 이름·시각·토큰·비용과, 비밀 마스킹을 거친 도구 의도 한 줄(60자)·실패한 도구 출력의 첫 부분(160자)·실패한 모델 호출의 오류(160자).
    - 내보내지 않는 것: 대화 본문·도구 인자·도구 출력.
  - 제목·요약·터미널 제목·요청 한 줄 같은 자유 문자열은 비밀 마스킹을 거친 뒤 HTML escape됩니다.
  - 앱 자체 인증은 없습니다. 루프백 밖으로 열 때는 전용 호스트의 루트 경로로 열고 Cloudflare Access를 반드시 앞에 둡니다(Access 없이 공개하지 않습니다).
  - 예: Cloudflare Tunnel ingress에 `hostname: jabbu.example.com`, `service: http://127.0.0.1:<port>` 항목을 catch-all보다 위에 넣고, 같은 호스트에 Access 애플리케이션·정책을 걸어 로그인한 사용자만 통과시킵니다.
- **에이전트 보드(herdr 작업 보드 대체)**: config에 `herdrBoard`가 있으면 현황판이 herdr-web-ui(`herdrBoard.api`, 기본 `http://127.0.0.1:7317`)의 `/api/machines/events`를 읽기 전용 GET 한 줄기로 붙잡습니다.
  - 끊기거나 45초 동안 heartbeat 주석 줄조차 없으면 끊긴 것으로 보고 스스로 다시 붙습니다.
  - 연결된 모든 머신의 에이전트 패널을 인박스 카드로 보여 줍니다.
    - 패널은 다음 열에 놓입니다.
      - 확인 필요: blocked·모르는 상태, 짝지어진 TASK가 blocked이거나 판정 실패, TASK 없이 done인 답변 도착.
      - 진행 중: working.
      - 완료.
      - 대기: idle·TASK가 있는 done.
    - 카드에는 머신·워크스페이스·탭 이름, 상태 배지, 그 상태가 된 뒤 지난 시간이 붙습니다. 지난 시간은 현황판이 본 시각 기준이고, 재시작 뒤에도 since 파일로 이어지며, 모르면 `-`입니다.
    - 패널의 TASK는 그 카드에 합쳐집니다. `tasks.agent`가 패널의 에이전트 이름과 같거나 TASK worktree가 패널 cwd와 같을 때입니다.
  - 보드는 `api/board/events`(변경마다 스냅샷, 15초 keep-alive)로 실시간 갱신됩니다. 나머지는 그대로 15초마다 갱신됩니다.
  - 카드를 누르면(또는 `?card=<key>`로 들어오면) 상세 패널이 열리고, 4탭으로 나뉩니다.
    - 개요: 상태·머신·cwd, `dashboard.herdrWebUrl`이 있으면 "herdr에서 답하기" 링크, 짝지어진 TASK의 정보.
    - 대화: 최근부터 보이고, "이전 대화 더 보기"가 있습니다.
    - plan.
    - 트레이스: 로컬 omp 워커 카드만 있습니다. 그 카드 omp 세션의 마지막 턴을 모델·도구·하위 에이전트 폭포로 그립니다.
  - 카드 key는 herdr-web-ui의 로컬 머신이면 `<pane>`, 다른 머신이면 `<machine id>:<pane>`로 herdr 작업 보드와 같습니다.
  - 대화·plan 본문은 비밀 마스킹 뒤 제한된 마크다운으로만 그립니다(원격 이미지·스크립트·iframe 없음). 입력 보내기·패널 조작은 없습니다.
  - `herdrBoard`가 없는 설치본은 보드 없이 `herdr agent list` 블록 그대로입니다.
  - 경로는 접두사를 허용하고 GET·HEAD만 받습니다.
    - `api/board`: `{ ok, generatedAt, machines, cards }`. 첫 목록 전이나 끊긴 동안은 503 `{"error":"herdr_unreachable"}`이고, 보드가 꺼진 설치본은 404 `board_disabled`입니다.
    - `api/board/events`: SSE `event: snapshot`.
    - `api/pane/conversation?card=<key>[&before=…]`·`api/pane/plan?card=<key>`: herdr-web-ui `/api/pane/<종류>` 또는 `/api/machines/<id>/pane/<종류>`로 GET만 전달합니다(상류 제한 10초). 보드에 없는 key는 404 `unknown_pane`이고, 상류 실패는 502 `upstream`·`herdr_unreachable`입니다.
    - `api/pane/trace?card=<key>`: 로컬 omp 워커 카드의 마지막 턴 트레이스 JSON입니다.
      - 트레이스를 켜지 않은 현황판은 404 `trace_disabled`입니다.
      - 보드에 없는 key는 404 `unknown_pane`입니다.
      - 로컬 omp 카드가 아니면 404 `unsupported_card`입니다.
      - 세션 파일이 없거나 사용자 글이 없어 턴이 없으면 404 `no_session`입니다.
    - `api/job/trace?name=<name>`: 백그라운드 작업의 `cwd` 기반 마지막 턴 트레이스 JSON입니다.
      - 트레이스를 켜지 않은 현황판은 404 `trace_disabled`입니다.
      - 이름 형식이 틀리면 400 `invalid_name`입니다.
      - 없는 작업은 404 `unknown_job`입니다.
      - `cwd`가 없거나 허용 루트 밖이거나 세션이 없으면 404 `no_session`입니다.
  - herdr 작업 보드(`~/repos/herdr-board`, 7330)에서 옮겨 오기:
    1. config에 `"dashboard": {"port": 7331, "herdrWebUrl": "<herdr-web-ui 공개 주소>"}`를 넣고 `herdrBoard.url`을 현황판 공개 주소(예: `https://jabbu.example.com/`)로 바꾼 뒤 `jabbu-pocket reload`를 실행합니다. 위임 접수 카드·알림의 "진행 보기" 링크가 `<현황판>?card=<key>`로 바뀝니다(키 형식이 같아 코드 변경 없음).
    2. 이미 보낸 메시지의 옛 `https://<host>/task/?card=…` 링크는 터널(예: cloudflared ingress)에서 그 호스트의 `path: ^/task(/|$)` 규칙 서비스를 `http://127.0.0.1:<현황판 포트>`로 바꾸면 그대로 열립니다(현황판은 `/task/` 같은 접두 경로와 `?card=`를 받습니다). 같은 Access 정책을 유지하고, 설정 파일은 `.bak`을 남긴 뒤 바꿉니다.
    3. 옛 링크가 현황판으로 열리는 것을 확인한 뒤 herdr 작업 보드 플러그인을 멈추고 걷어냅니다.
- **서비스**: `units render`가 `jabbu-dashboard.service`(`ExecStart=… src/main.ts dashboard`, `Restart=on-failure`)도 씁니다. config에 `dashboard.port`를 넣은 뒤 `systemctl --user enable --now jabbu-dashboard`로 켭니다. 데몬 재시작은 필요 없습니다.
- **호스트 점검**: config에 `"dashboard": {"port": 7331, "opsStatus": {"command": ["ops-status", "--json"], "url": "https://hub.example.com/"}}`를 넣으면 시스템 화면에 "호스트 점검" 카드가 생깁니다. 명령은 5초 안에 다음 모양의 JSON을 stdout으로 내야 합니다(시각은 epoch 초).

  ```json
  {"generated": 1794559823.5, "hosts": [{"host": "oci", "label": "OCI", "ts": 1794559822.4, "online": true,
    "checks": [{"id": "board-http", "label": "board(:7317)", "ok": true, "detail": "HTTP 200",
                "severity": "alert", "state": "ok", "requires_host": null}]}]}
  ```

  `state`는 `ok`·`fail`·`stale`·`skipped`, `severity`는 `alert`·`notice`·`info`입니다.
  - 카드는 호스트마다 `정상 n/m · 보고 나이 · 건너뜀 k` 한 줄을 보입니다. 그 아래에 `fail`·`stale` 점검을 ❌(alert)·🆕(notice)·ℹ(info)와 라벨·detail로 한 줄씩 보입니다. `skipped`는 수만 셉니다.
  - `online:false` 호스트는 `보고 끊김 · <나이> 전`입니다. 그 호스트의 `stale` 점검은 `점검 m개 판정 보류` 한 줄로 묶습니다.
  - 읽기 실패·alert `fail`이 있으면 문제입니다. 오프라인 호스트와 그 밖의 `fail`·`stale`이면 주의입니다. 오프라인 호스트는 퇴근 뒤 꺼진 PC처럼 흔한 일이고, 오래 꺼진 호스트 알림은 ops-check가 보냅니다.
  - `data.repos`가 있는 점검(저장소 스냅숏)은 저장소 이름이 든 `detail`과 `data`를 버리고 `안 올림 a · 미커밋 b · stash c` 수만 보입니다(`data`는 어떤 점검도 싣지 않습니다).
  - `url`이 있으면 카드 머리에 `전체 보기` 링크를 답니다.
  - 같은 명령은 성공·실패 모두 60초에 한 번만 돕니다.
  - 알림 탭·메뉴 숫자·게이트에는 넣지 않습니다(알림은 ops-check가 따로 보냄).
- **모델 한도**: config에 `"dashboard": {"port": 7331, "usageLimits": {"omp": [["omp","usage","--json","-r","-p","anthropic"],["omp","usage","--json","-r","-p","zai"]], "agy": ["agy","-p","/usage","--print-timeout","25s"], "agyAccountsDir": "/home/me/.agy-accounts"}}`를 넣으면 모든 화면 위 막대(헤더)에 소스마다 한도 칩이 붙습니다.
  - 칩은 화면 폭에 따라 다르게 보입니다.
    - 폭 1440px 이상: `5h`·`주` 남은 %를 보입니다.
    - 1280~1439px과 휴대폰 폭: 소스마다 가장 적게 남은 % 하나를 보입니다.
    - 1024~1279px: 소스별 색 점과 전체에서 가장 적게 남은 % 하나만 보입니다(헤더 높이를 늘리지 않으려고).
  - 어느 폭에서든 마우스를 올리거나 눌러 포커스하면 소스별 타일이 펼쳐집니다.
  - agy 출력에는 계정 이름이 없습니다. 첫 줄에 계정 이름을 찍는 명령을 `"agyAccount": ["cat","/home/me/.agy-accounts/current"]`처럼 주면 Antigravity 옆에 붙습니다(실패하면 `계정 확인 실패`).
  - `agyAccountsDir`를 함께 주면 그 디렉터리의 `order` 파일에 적힌 계정(`<이름>.token` 존재분, 최대 32개)을 임시 `HOME`으로 한 번에 4개까지 병렬 조회합니다.
    - 상단 칩은 현재 활성 계정을 유지합니다.
    - 팝오버 타일에는 계정별 `5시간`·`주간`·`초기화` 표를 보여 줍니다.
    - `order`가 없거나 비어 있으면 현재 계정 하나로 폴백합니다.
  - `omp`는 provider마다 명령 하나(Claude·GLM)입니다. `agy`는 Antigravity입니다.
  - 5시간·주간 창만 남은 양과 초기화까지 남은 시간(`1h46m`)으로 보입니다. 그 밖의 창(월간 등)은 뺍니다.
  - 20% 미만은 경고, 5% 미만은 위험 색입니다.
  - 한 소스나 한 계정이 실패해도 나머지는 그려지며, 실패한 쪽은 이유를 회색으로 보입니다.
  - 결과는 15분 캐시됩니다(현황판 서비스만 명령을 실행).
- **설정 바꾸기**: 현황판 서비스는 시작할 때만 config.json을 읽으므로, `dashboard` 값을 바꾸면 `systemctl --user restart jabbu-dashboard`로 다시 띄웁니다. 데몬은 `dashboard`를 읽지 않으므로 `jabbu-pocket reload`에서는 `restart_required=dashboard`로만 보고합니다.

### 동결(킬스위치)

`jabbu-pocket freeze --reason "…"`는 `~/.jabbu/FROZEN`(JSON: `since`, `reason`, `by`, 0600)을 씁니다. 데몬은 이 파일을 2초 안에 다시 읽어 반영하며 재시작이 필요 없습니다. 동결 중에는:

- `jabbu_dispatch`가 모든 모드(원격 포함)에서 "동결 중" 오류를 돌려주고 아무 명령도 실행하지 않습니다.
- 모니터가 발사되지 않습니다.
  - 시각이 된 발사는 `skipped` 이벤트(사유 `frozen`)로만 남고 커서가 앞으로 가므로, 해제해도 몰아서 쏘지 않습니다.
  - 해제 전에 이미 큐에 있던 이벤트도 `skipped`(`error=frozen`)가 됩니다. script 점검은 실행되지 않습니다.
  - 시각이 된 한 번짜리 `at` 모니터는 꺼지지 않고 기다렸다가(`monitor_at_held_frozen`, 동결마다 한 번) 해제 뒤 한 번 발사됩니다.
    - 데몬이 동결 중 계속 떠 있으면 24시간이 지나도 해제 뒤 한 번 발사됩니다.
    - 동결 중 재시작돼 보류 기록이 사라진 채 24시간이 지났을 때만 `catchup_age`로 건너뛰고 꺼집니다.
  - `monitors test`는 동결 중에도 수동 이벤트를 만들지만 출력에 `"frozen":true`가 붙고, 데몬은 그 이벤트를 `skipped`로 처리합니다.
- 새 작업 레인 시작이 거부되고(`lane_refused_frozen`), 실행 중인 레인에는 not-done 판정 뒤의 자동 재프롬프트를 보내지 않습니다(`lane_send_held_frozen`).
  - 레인이 동결 중에 스스로 완료를 주장하면 판정은 그 도구 응답으로만 돌아갑니다. 레인은 not-done 그대로 다음 주장을 기다립니다.
  - 코어가 미뤄 둔 완료 주장 재판정(검증을 못 끝내 5분 뒤 다시 보는 것)은 동결 동안 하지 않습니다.
  - 재판정 도중(검증·무결성 승인 대기 중) 동결되면 not-done을 확정하지 않은 채(`lane_verdict_held_frozen`) 주장을 남겨 둡니다. 해제 뒤 첫 점검에서 다시 판정해 not-done이면 그때 재프롬프트합니다.
  - [TASK] 스윕은 에이전트에게 정체 리마인더를 보내지 않습니다(`task_remind_frozen`은 동결마다 task당 한 번; 해제 뒤에도 정체면 그때 전송).
  - `!distill`로 시작한 [스킬 리뷰](#스킬-리뷰)도 동결 중에는 돌리지 않습니다(`skill_review_skipped_frozen`).
- 레인 점검(tick)의 자율 부수효과도 멈춥니다. 해제 뒤 첫 점검이 밀린 것을 처리합니다.
  - 예약 시작 카드·만료 알림.
  - PR 추적 폴링·게시.
  - 레인 밖에서 이미 머지된 레인의 정리(worktree·브랜치 삭제).
  - 죽은 `lanes attach` 회수.
- 이미 장부에 `pending`으로 들어온 자율 행은 턴을 돌지 않고 `pending`으로 남습니다.
  - 자율 행은 피어 봇 멘션, `monitor/` 오리진의 행, 레인 자동 지시, `jabbu-pocket inject`로 넣은 글 가운데 `[자동 후속]`으로 시작하는 것입니다.
  - 오너 메시지는 같은 대화에서 그 뒤에 와도 바로 돕니다.
  - 피어 멘션은 기록만 되어 ⏳ 상태 글이 올라가지 않습니다.
  - 오너의 `!stop`도 이 행을 취소하지 않습니다.
  - 해제하면 첫 스윕이 보류된 행을 순서대로 처리합니다.
- **백그라운드 대기 표시**: 긴 일을 분리 실행하고 턴을 끝낸 일반 대화 스레드는 `followup arm`으로 대기 행(`jabbu.db`의 `followups`, `(thread_ref, id)` 여러 행)을 둡니다.
  - 그 스레드는 턴이 끝나면 `[done]` 대신 `[waiting]`이 됩니다. 열린 행이 0개가 될 때만 `[done]`이 됩니다.
  - 행은 다음 중 하나로 닫힙니다.
    - `inject --followup-id <id>`의 접수 시점.
    - `followup disarm <id>`.
    - 그 스레드의 `/new`·`!stop`.
    - TTL 만료.
  - 만료하면 그 스레드에 `⚠️ <label> 자동 후속이 <N>분 안에 안 왔습니다` 한 줄이 한 번만 올라갑니다(재스윕·재시작에도 한 번). 열린 행이 없으면 `[done]`이 됩니다.
  - `[waiting]` 중 오너 글은 `[working]`을 거쳐 턴 끝에 다시 `[waiting]`입니다.
  - 레인·`[TASK]`가 가진 스레드는 그쪽 표시가 우선입니다. 마지막 `[TASK]`가 닫혀도 열린 대기 행이 있으면 `[done]`으로 덮지 않고 `[waiting]`을 둡니다.
  - 작업 스크립트는 단계마다 `notify`로 진행 줄을 올릴 수 있습니다(모델 호출 없음).
- 백그라운드 일이 끝나 끼워 넣은 `[자동 후속]` 글은 그 대화의 턴이 돌고 있어도 합류하지 않고 해제까지 기다립니다.
  - 재시작으로 끊겨 이어 가는 턴도 같습니다(`🧪 inject` 표시 글은 그대로 올라와 무엇이 기다리는지 보입니다).
  - 접두 없이 손으로 끼워 넣은 글과 오너가 직접 친 글은 계속 돕니다.
- 오너 메시지에 답하는 대화 턴은 계속 동작합니다. 오너가 봇과 대화하며 원인을 묻고 풀 수 있습니다. 채팅 명령은 없고, 해제는 `jabbu-pocket unfreeze`뿐입니다.
- `frozen` 게이트가 열려 있어(`jabbu-pocket gates` exit 1, 5분 안에 `🚨 [자가진단]` DM) 잊고 지나치지 않습니다. `jabbu-pocket status`/`!status`에는 `FROZEN · <since> · <by> · <reason>` 줄이 나옵니다.
- `FROZEN`이 디렉터리면 `jabbu-pocket freeze`는 `FROZEN is not a regular file; run jabbu-pocket unfreeze first`로 실패하고(동결은 유지), `jabbu-pocket unfreeze`는 디렉터리째 지웁니다. 해제가 실패하면 `unfrozen-at`은 이전 값으로 돌아갑니다.

### 재시작과 drain

코드·설정 변경을 데몬에 반영할 때는 `jabbu-pocket apply` 한 줄로 합니다. 진행 중인 턴을 끊지 않도록 drain을 걸고 기다린 뒤 재시작하며, 단계마다 영수증을 남깁니다.

```sh
cd ~/opt/jabbu && bun src/main.ts apply --merged-at <머지 시각 ISO> [--timeout 60]
# 봇과 대화하는 세션(턴 안)에서는 턴이 끝나야 drain이 끝나므로 분리 실행합니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/ch/<채널ID> --report-thread <요청 메시지 ID>
# Discord에서 받은 요청이면 Discord origin과 메시지 ID(snowflake)를 줍니다:
bun src/main.ts apply --detach --merged-at <ISO> --report-origin discord/dm/<DM ID> --report-thread <메시지 ID>
```

순서와 판정:

1. **사전 검증** — 아래 조건을 모두 만족해야 진행합니다.
   - 이 체크아웃의 현재 브랜치가 `main`이고 `HEAD == main`입니다.
   - `git status --porcelain -- src`가 비어 있습니다.
   - `systemctl --user is-active <유닛>`(4단계)이 0이어야 합니다. user bus가 없는 경우도 어긋난 것으로 봅니다.
   - `bun`을 찾을 수 있습니다. 프로세스 PATH 앞에 `~/.local/bin`, `~/.bun/bin`을 붙이므로 systemd user PATH에서도 찾습니다.

   하나라도 어긋나면 아무것도 바꾸지 않고 SKIP(종료 코드 3)입니다. `--merged-at`을 주면 데몬 `ActiveEnterTimestamp`가 그보다 뒤일 때 이미 반영된 것으로 보고 성공(0)으로 끝납니다.
2. **백업** — `jabbu-pocket backup`과 같은 스냅샷에 더해 `config.json`을 `config.json.bak-<stamp>-apply`(0600)로 복사해 영수증용 기록으로 남깁니다(롤백 대상은 아님).
   - 방금 만든 DB 스냅샷 사본을 임시 디렉터리에서 이 코드로 한 번 열어 봅니다(스키마 이행 포함). 열지 못하면 `this code cannot open the ledger snapshot: …`으로 이 단계에서 실패(1)하고 drain·재시작을 하지 않습니다(옛 데몬은 그대로 돕니다).
   - config가 가장 최근 `*-apply` 사본과 바이트까지 같으면 새로 만들지 않고 그 사본 경로를 영수증 `configBackup`에 적습니다. 새로 만들었으면 `*-apply` 사본을 최신 10개만 남깁니다(손으로 만든 다른 `bak` 이름은 건드리지 않음).
   - 손으로 만든 `config.json.bak-<라벨>` 사본은 보존 규칙이 없어 루트에 계속 쌓입니다. 주기적으로 `archive/<날짜>-hygiene/` 같은 곳에 MANIFEST(라벨·날짜·이유)와 함께 옮겨 정리하세요.
3. **drain** — `drain --wait`와 같은 경로입니다(`--timeout` 분, 기본 60).
   - `--cut-after <분>`(기본 5)까지 턴이 남아 있으면 끊고 그대로 재시작합니다. 끊긴 턴은 `<홈>/restart-cut.json`에 남겨 새 프로세스가 한 번씩 이어 갑니다.
   - `--cut-after 0`이면 끊지 않으므로 시간 초과·소켓 불통은 재시작하지 않고 실패(1)로 끝납니다. 시간 초과는 drain을 풀고 끝납니다.
   - **3b. 의존성** — 재시작 전에 `package.json`·`bun.lock`의 sha256을 설치 마커 `node_modules/.jabbu-deps`와 비교합니다.
     - 다르거나 마커가 없으면 마커를 지우고 `bun install --frozen-lockfile`(5분 상한)을 돌린 뒤, 성공했을 때만 마커를 새로 씁니다.
     - 같은 체크아웃의 설치본끼리는 `<git dir>/jabbu-install.lock`으로 한 번에 하나만 설치합니다. 먼저 끝난 설치본이 설치했으면 건너뜁니다.
     - 설치했거나 실패했을 때만 영수증 `deps` 단계가 남습니다.
     - 실패하면 drain을 풀고 재시작 없이 실패(1)로 끝나며, 출력 끝 20줄과 손으로 할 명령을 남깁니다.
4. **재시작** — `systemctl --user restart <유닛>`입니다. 유닛은 활성 `jabbu*.service` 중 ExecStart가 이 체크아웃의 `src/main.ts daemon`이고 `JABBU_HOME`(없으면 `~/.jabbu`)이 이 홈인 것입니다(못 찾으면 `jabbu`). 1단계의 `is-active` 검사도 같은 유닛을 봅니다.
5. **준비 대기** — 최대 2분 동안 기다립니다. IPC `status`가 응답하고 `jabbu.lock`의 `startedAt`이 재시작 요청 시각보다 뒤인 새 프로세스일 때만 통과합니다(옛 데몬이 계속 응답하는 경우는 통과하지 않음).
6. **기록** — `collectGates` 결과와 `doctor` 요약을 영수증에 적습니다. 열린 게이트·doctor 실패는 보고만 하며 반영을 되돌리지 않습니다.
7. **실패 시 롤백** — 재시작 단계 이후 실패하면 `config.json.last-good`에서 `config.json`을 복원하고 한 번 더 재시작합니다.
   - `config.json.last-good`은 0600 사본으로, 아래 세 시점에 원자적으로 남깁니다.
     - 데몬이 부팅해 `daemon_ready`를 찍은 직후
     - 재시작 필요 필드 없이 `reload`가 전부 적용된 직후
     - apply가 새 데몬 준비를 확인한 뒤

     데몬은 자신이 검증한 내용만 기록합니다. 부팅 때는 `loadConfig` 직전에 읽은 텍스트를 기준으로 삼아, 아래 경우에는 `last_good_config_skipped`만 남깁니다.
     - 그사이 파일이 바뀌었을 때(`config_changed_since_boot`)
     - 그 텍스트를 읽지 못했을 때(`config_unreadable`)
     - `restart_required`가 있을 때
   - last-good이 없으면 "복원할 정상 config 없음"을 영수증에 적고 config는 건드리지 않습니다.
   - 새 데몬을 확인하지 못한 채 끝나는 경로(재시작 실패·롤백 재시작 실패)에서는 IPC `drain_cancel`을 시도하고 결과를 영수증에 남깁니다.
   - 롤백 재시작이 성공하면 코드는 그대로 두고, 영수증에 되돌릴 기준과 되돌리기 명령을 적습니다.
     - 되돌릴 기준은 `head.last-good`이 있으면 그 커밋, 없으면 reflog `HEAD@{1}`입니다.
     - 되돌리기 명령은 `git diff --cached --quiet && git read-tree -m -u HEAD <이전> && git commit`입니다. merge 커밋이 있어도 트리째 복원하되 무관한 로컬 수정·미추적 파일은 보존하고, staged 변경이 있으면 실행하지 않습니다.
   - **롤백 재시작도 실패하면 코드를 한 번 되돌립니다**(`code_rollback` 단계). 조건은 다음과 같습니다.
     - `<홈>/head.last-good`이 있습니다. 이 파일은 6단계까지 통과하고 doctor 종료 코드 0, `omp_runtime`·`turns_failing` 게이트가 닫힌 apply만 재시작 때 로드한 커밋을 원자적으로 쓰는 0600 파일입니다(데몬 기동 때는 쓰지 않음).
     - 그 커밋이 지금 HEAD와 다르고 그 조상입니다.
     - 브랜치가 `main`이고 staged 변경·추적 파일 미커밋 변경(루트 포함)이 없습니다.

     조건을 모두 만족할 때만 config `apply.codeRollback`대로 되돌립니다. 조건이 하나라도 안 맞으면 롤백 단계 detail에 `code rollback skipped: <이유>`를 남기고 코드는 그대로입니다.
     - 기본 `detach`: main을 건드리지 않습니다. `<git dir>/jabbu-code-rollback.json`(journal `{lastGood, head, stamp, home}`, `git rev-parse --absolute-git-dir` 아래라 같은 체크아웃의 모든 홈이 봄)을 먼저 쓴 뒤 `git checkout --detach <last-good>`을 합니다. checkout이 실패하면 journal을 지우고 drain을 풀고 끝나며 `autoland.hold`는 쓰지 않습니다.
     - `off`: 되돌리지 않고, 위 `code rollback skipped: <이유>` 형식의 `code rollback skipped: apply.codeRollback=off` 한 줄과 되돌리기 명령만 남깁니다.
     - `push`: 위 되돌리기 명령(`git read-tree …`)과 같은 방식으로 `revert(apply): <stamp> 기동 실패로 <last-good 7자> 트리로 복원` 커밋(본문에 되돌린 범위와 영수증 경로)을 main에 만들고 `git push origin main`을 한 번 합니다(push 실패는 기록만 하고 계속).
   - 코드를 되돌린 뒤의 흐름은 다음과 같습니다.
     - 되돌린 트리의 의존성이 설치 마커와 다르면 3b단계와 같은 `bun install --frozen-lockfile`을 돌립니다. 실패하면 재시작하지 않고 drain을 풀고 출력 끝 20줄과 손으로 할 명령을 남깁니다.
     - 그다음 한 번 더 재시작해 준비·채팅 연결을 확인합니다. 성공하면 8단계처럼 다른 설치본도 되돌린 코드로 재시작합니다(다른 설치본의 apply는 코드를 되돌리지 않음).
     - 코드를 되돌린 뒤에도 뜨지 않으면 두 번째 롤백 없이 drain을 풀고 끝냅니다.
   - 코드를 되돌리면 `<홈>/autoland.hold`(사유·시각)가 생깁니다.
     - `[TASK]`·작업 레인 자동 머지가 건너뜁니다(`task_autoland_held` 로그, 카드에 `자동 머지 안 함: autoland.hold: …`).
     - 오너의 `머지해`·`머지`는 막지 않습니다.
     - 다음에 성공한 apply가 `autoland.hold`를 지웁니다.
   - 보고 inject에는 `코드 롤백함: main에 revert 커밋 <sha>, 원인 수정 뒤 다시 머지`가 붙습니다(`detach`면 `코드 롤백함: <sha>로 detached checkout(main 그대로)…`).
   - `--no-code-rollback`이면 설정과 상관없이 코드 롤백을 하지 않습니다(`off`와 같음).
   - 어느 경우든 종료 코드는 1입니다. 이 apply가 쓴 방식은 영수증 `codeRollback`과 `preflight` 단계 detail(`codeRollback=<방식>`)에 남습니다.
   - **journal이 있을 때의 사전 검증** — HEAD가 detached이고 journal의 `lastGood`이면 통과합니다(다른 설치본·재시도 포함). 이렇게 detached로 통과한 apply는 `head.last-good`을 쓰지 않고 journal과 `autoland.hold`도 지우지 않습니다.
     - 브랜치가 `main`이고 HEAD가 journal의 `head`(원인 커밋) 그대로면 `원인 커밋 <7자>가 아직 HEAD`로 SKIP(3)입니다. 고친 커밋을 받은 뒤 apply하고, 환경만 고쳤으면 `apply --clear-rollback`을 씁니다.
     - main이 원인 커밋을 지나 있으면 정상 apply 뒤 `last_good` 단계에서 journal과 hold를 지웁니다.
     - 그 밖의 HEAD(다른 브랜치, 다른 detached 커밋)는 추측하지 않고 SKIP합니다.
     - `--clear-rollback`은 journal을 먼저 지우고 보통 검사를 돕니다.
     - journal이 있는 동안 `jabbu-pocket doctor`는 `warn code rollback: <last-good 7자>로 되돌린 상태(원인 <7자>, apply <stamp>), 복귀: …`를 냅니다.
   - **`--allow-detached`** — journal 없이 사람이 고른 detached 커밋을 그대로 반영합니다(손 롤백). 다른 설치본에도 넘어가며, `head.last-good`을 쓰지 않고 `autoland.hold`도 지우지 않습니다.
   - **7b. 현황판** — 성공(6단계 기록 뒤)과 이미 반영(1단계 판정 직후) 모두, 현황판 유닛이 데몬보다 먼저 떠 있었으면 `systemctl --user restart <그 유닛>`으로 다시 띄웁니다.
     - 현황판 유닛은 활성 `jabbu*.service` 중 ExecStart가 이 체크아웃의 `src/main.ts dashboard`이고 `JABBU_HOME`(없으면 `~/.jabbu`)이 이 홈인 것입니다.
     - 현황판은 따로 도는 프로세스라 데몬만 재시작하면 옛 코드(예: 그 뒤 머지된 게이트)를 계속 그리기 때문입니다.
     - 결과는 영수증 `dashboard` 단계에 `restarted <유닛>`·`skipped: <이유>`(현황판 없음, `dashboard newer` 등)·`failed: <이유>`로 남습니다. 재시작이 실패해도 apply의 상태와 종료 코드는 바뀌지 않습니다.
     - 기다린 apply의 영수증을 그대로 쓰는 `prior_apply` 경로는 앞선 apply가 이미 했으므로 하지 않습니다.
8. **다른 설치본** — 이 설치본이 성공(이미 반영 포함)으로 끝나면, 같은 체크아웃으로 도는 다른 활성 설치본(`units render --instance`로 만든 `jabbu-<이름>`)마다 1~7단계를 그 홈·유닛으로 차례로 돌립니다.
   - 같은 `--timeout`·`--merged-at`·stamp를 쓰고 보고 inject는 없습니다. 영수증은 각 홈의 `logs/`에 남습니다.
   - 결과는 이 영수증의 `peers` 단계에 `<유닛>=<상태>(<영수증>)`로 적힙니다. 하나라도 성공·이미 반영이 아니면 전체가 실패(1)입니다.
   - 이 설치본이 SKIP·실패면 다른 설치본은 건드리지 않습니다.
9. **영수증** — `~/.jabbu/logs/apply-<stamp>.json`에 단계별 `name`·`ok`·`detail`·`ms`, 게이트·doctor 요약, 이전 HEAD, 백업 경로를 남깁니다(0600). 영수증에는 보존 규칙이 없어 계속 쌓이므로, 최근 N개(예: 30개)만 남기고 주기적으로 지우는 위생 정리를 권합니다.
   - `--report-origin`(+`--report-thread`)을 주면 성공·실패·SKIP 모두 데몬 IPC `notify`로 결과 한 줄을 봇 글로 그 스레드에 남깁니다. 모델 턴은 열지 않습니다.
     - origin은 `discord/ch/<ID>`·`discord/dm/<ID>`입니다(스레드 origin은 안 됨). 스레드는 메시지 ID(17~20자리 snowflake)입니다.
     - 결과 줄은 `✅ 재시작 완료 · <head 7자리> · gates 이상 없음` 또는 `⚠️ 재시작 <상태> · <실패 단계: 이유>`이고 영수증 경로가 들어 있습니다.
   - 반영이 실패했으면(`ok`·`already_applied`가 아님) 그 줄을 올린 뒤 `[자동 후속] apply 결과 … 영수증 경로`를 그 스레드에 오너 메시지로 넣어 원인을 읽는 턴을 하나 엽니다(결과 줄이 실패해도 넣습니다).
   - 두 요청의 결과는 영수증 `report`에 함께 기록합니다(실패해도 종료 코드는 바뀌지 않음).
   - 데몬 소켓이 연결을 받지 않으면(`Failed to connect`·ECONNREFUSED·ENOENT — 다른 apply나 수동 재시작으로 잠깐 내려간 때) 요청마다 5초 간격으로 최대 6번까지 시도합니다. 데몬이 응답한 거절(`ok:false`)은 다시 시도하지 않습니다(`notify`는 같은 stamp를 한 번만 올립니다). `report.detail`에 시도 횟수(`attempts=N`)가 적힙니다.
   - `--report-plain`을 함께 주면(`!restart`가 씀) 실패해도 턴을 열지 않고 결과 줄만 남깁니다(모델이 죽었을 때도 보고는 받을 수 있습니다).

- **한 번에 하나** — 같은 홈의 apply는 `<홈>/apply.lock`(`{pid, stamp, startedAt}`, 다 쓴 임시 파일을 `link`로 걸어 반쯤 쓴 락이 없음)을 잡고 1단계부터 돕니다.
  - 다른 apply가 쥐고 있으면 `wait_apply` 단계로 기다리며 그동안 drain·재시작을 하지 않습니다. 상한은 `--timeout` 분 + 2분이고, 넘기면 아무것도 바꾸지 않고 `failed` `apply <stamp> still running after N min`입니다.
  - 락을 얻으면 1단계를 돈 뒤 기다린 apply의 영수증을 보고(`prior_apply` 단계), 그 영수증이 끝나 있고 상태가 성공·이미 반영이며 `head`가 지금 HEAD와 같으면 재시작·다른 설치본 없이 `already_applied`(`applied by apply-<stamp>`)로 끝냅니다.
  - 그 apply가 실패(다른 설치본 실패 포함)했거나 HEAD가 다르거나 영수증을 읽지 못하면 2단계부터 전부 다시 돕니다.
  - 락 주인 프로세스가 죽었거나 JSON이 깨진 락은 기다리지 않고 회수합니다(`stale lock <stamp> taken over`, 동시에 회수해도 주인은 하나).
  - 락은 마지막 영수증(보고 inject 결과 포함)을 쓴 뒤에 풀므로, 기다리던 apply는 늘 완결된 영수증을 읽습니다.
  - 다른 설치본은 각자 홈의 락을 씁니다.
- `--detach`: 같은 인자로 `systemd-run --user --collect --unit=jabbu-apply-<stamp>`를 띄우고 유닛 이름과 영수증 예정 경로(`apply_detached unit=… receipt=…`)를 출력한 뒤 바로 끝납니다(PATH·`JABBU_HOME`을 유닛에 넘김). 영수증이 생기거나 `--report-origin` 보고가 오지 않으면 `journalctl --user -u jabbu-apply-<stamp>`를 보세요.
- `--stamp YYYYMMDD-HHMMSS`: 영수증·백업 이름에 쓸 stamp를 고정합니다. `--detach`가 자식 유닛에 자기 stamp를 넘길 때 쓰며, 직접 줄 일은 거의 없습니다(형식이 다르면 사용법 오류 2).
- 종료 코드: 0 성공·이미 반영, 1 실패(롤백 수행), 2 사용법 오류, 3 사전 검증 SKIP. `--json`은 영수증 JSON 한 줄만 출력합니다.
- 반영 전 코드 머지·승인은 `apply`의 일이 아닙니다. 같은 날 변경이 여럿이면 머지를 모았다가 한 번에 반영하세요(재시작마다 살아 있던 세션의 캐시가 다시 쓰입니다).
- **묶음 apply 타이머(선택)** — 모아 반영을 자동으로 돌리려면 systemd user 타이머(`OnCalendar` 등)로 `apply`를 예약합니다.
  - 마지막 반영 시각을 상태 파일(예: `<홈>/apply-state.json`)에 적어 두었다가 `--merged-at`으로 넘깁니다.
  - 새로 반영한 것이 없으면 데몬 `ActiveEnterTimestamp`가 그 값보다 뒤라 1단계가 "이미 반영" 성공(0)으로 끝나 재시작이 없습니다. 마지막 반영 커밋은 영수증의 `head`로 확인합니다.

`apply` 없이 손으로 하려면 아래처럼 drain 뒤에 재시작합니다. 봇과 대화하는 세션이라면 답이 먼저 나가도록 지연 실행으로 겁니다.

```sh
systemd-run --user --on-active=90 --unit=jabbu-restart \
  bash -lc 'cd ~/opt/jabbu && bun src/main.ts drain --wait --timeout 60 && systemctl --user restart jabbu'
```

- `drain`은 데몬 메모리에만 걸리고(재시작하면 풀림), 거는 동안 새 턴 시작·끼워 넣기·명령 실행·모니터 발사·스킬 리뷰를 하지 않습니다.
  - 그동안 들어온 메시지는 👀만 달리고 `pending`으로 기록되며, 재시작한 데몬이 시작하자마자 처리합니다.
  - `!` 명령(`!status` 제외)도 같은 길로 기록되고, 응답 `재시작 준비 중이라 재시작 뒤에 처리합니다. 다시 보내지 않아도 됩니다.`가 바로 옵니다.
- 진행 중 턴·실행 중 호스트 도구(승인 대기·업로드·dispatch)·대기 중 승인이 모두 0이 되면 `drain --wait`가 0으로 끝납니다. 시간 초과(기본 60분)면 drain을 풀고 1로 끝나므로 위 명령은 재시작하지 않습니다.
  - `drain --cancel`로 중간에 풀면 그동안 쌓인 pending 메시지를 바로 처리합니다.
  - drain 중에는 멈춘 대기 메시지 재시도 스윕도 쉬므로, 일부러 붙잡아 둔 메시지가 자가보고로 잘못 알려지지 않습니다.
  - drain 중 `작업: …` 레인 요청은 시작하지 않고 '재시작이 끝난 뒤 같은 메시지를 다시 보내 주세요'로 답합니다.
  - drain 중에는 `jabbu-pocket status`와 `!status`에 `재시작 대기(drain) 중 · 진행 턴 N · 호스트 도구 N · 승인 대기 N`이 보입니다.
- **재시작 알림**: drain을 걸면 진행 중이거나 최근 30분 안에 오너 메시지가 있었던 대화(최대 10곳)의 마지막 스레드에 `🔄 jabbu를 곧 재시작합니다…`를 올리고, 그 스레드 목록을 `~/.jabbu/restart-notice.json`에 남깁니다.
  - 재시작한 데몬은 기동하자마자 같은 스레드에 `✅ … 다시 연결됐습니다`를 올리고 파일을 지웁니다.
  - drain이 취소되거나 시간 초과로 풀리면 `↩️ … 재시작이 취소됐습니다`를 올립니다.
  - 3시간 넘게 지난 파일은 알림 없이 버립니다(`restart_notice_dropped`). drain 없이 재시작하면 알림이 없습니다.
  - 알림은 장부에 남지 않는 최선 노력 게시입니다. config `restartNotice: false`로 끕니다.
- SIGTERM을 받으면 진행 중인 턴이 끝나기를 최대 20초 기다린 뒤 omp 자식을 내립니다. 그 사이 끝난 턴의 답은 기록되어 다음 기동에서 전달됩니다.
- 재시작 중 끊긴 턴(drain 없이 재시작했거나 프로세스가 죽은 경우)은 세션 기록으로 답을 복구하고, 복구할 수 없으면 "다시 보내 주세요" 알림을 한 번 보냅니다. 같은 요청을 자동으로 다시 실행하지는 않습니다. 전달 중이던 답은 재전송 머리말을 붙여 다시 보냅니다.
- 데몬이 SIGKILL·OOM·전원 차단으로 비정상 종료하면 omp 자식(대화·레인·모니터·`[TASK]` 워커 턴)과 그 후손이 남습니다.
  - 이들은 다음 데몬 시작 때 SIGTERM을 받고, 30초가 지나도 살아 있으면 1분 주기 점검에서 SIGKILL로 끝납니다.
  - 대상은 부모 관계가 아니라 데몬이 봇 RPC 자식 env에 심어 두는 `OMP_HOST_HOME`(홈 실경로) 표지로 가려냅니다. 그래서 다른 설치본의 omp, 사람이 띄운 omp, agy 자식, 이 기능이 들어가기 전에 띄운 omp는 건드리지 않습니다.
  - 정리되면 로그 `orphan_reaped`에 대상 수와 신호를 보낸 pid·시작 시각이 남습니다. 아직 남아 있으면(데몬이 죽은 채로 남았을 때도) `doctor`가 `warn orphan omp` 줄로 알립니다.

### 새 버전 받기와 되돌리기

**새 버전 받기** — `jb update`(= `jabbu-pocket update`) 한 줄입니다. 다음 순서로 진행합니다.

1. 원격 main에서 닿는 가장 새 안정 릴리즈 태그(`vX.Y.Z`)로 이 체크아웃의 로컬 main을 fast-forward합니다.
2. 의존성을 설치합니다.
3. 새 코드의 `apply`를 자식 프로세스로 돌립니다.

종료 코드는 그 `apply`의 종료 코드입니다.

```sh
cd ~/opt/jabbu && jb update
jb update --tag v0.2.3          # 특정 릴리즈로(프리릴리즈 태그도 지정하면 됩니다)
jb update --no-restart          # fast-forward와 의존성 설치까지만. 재시작하지 않음(systemd 없는 호스트는 위 수동 절차로 재기동)
jb update --detach --timeout 60 # 봇 대화 안에서: apply를 분리 실행(출력에 started)
jb update --json                # stdout에 JSON 하나(result·apply·rc·fromTag·toTag …)
```

`apply`에 넘기는 인자는 `--detach`·`--timeout`·`--cut-after`·`--merged-at`·`--stamp`·`--no-code-rollback`·`--report-origin`·`--report-thread`·`--report-plain`입니다.

체크아웃을 바꾸기 전에 다음을 먼저 확인합니다. 하나라도 어긋나면 아무것도 바꾸지 않고 이유 한 줄과 종료 코드 3으로 멈춥니다.

- `apply.lock`을 쥔 apply가 없습니다.
- tracked 파일(`docs/` 포함)에 커밋하지 않은 변경이 없습니다.
- main 브랜치 위에 있습니다(코드 롤백 상태면 아래).
- 로컬 main이 대상 태그의 조상입니다(갈라졌거나 현재보다 오래된 태그면 거부).

그 밖의 결과는 다음과 같습니다.

- 이미 그 릴리즈면 `이미 최신`으로 끝납니다.
- 없는 태그·원격에 안정 태그 없음·fetch 실패는 종료 코드 1, 잘못된 인자는 2입니다.
- 코드 롤백 상태(`jabbu-code-rollback.json`)에서는 대상이 롤백의 원인 커밋이면 거부합니다. 더 새 릴리즈면 main으로 돌아가 fast-forward하며, 다음 `apply`가 롤백 기록을 지웁니다.

**되돌리기** — 새 버전이 뜨지 않으면 apply가 config를 되돌립니다. 그래도 안 되면 `apply.codeRollback`(기본 `detach`)대로 직전에 검증된 커밋(`head.last-good`)을 detached로 checkout해 다시 띄웁니다. main 이력은 그대로라 다음 `jb update`가 깨지지 않습니다.

그 상태에서는 `jabbu-pocket doctor`가 복귀 방법을 알려 줍니다. 직접 할 수 있는 방법은 다음 세 가지입니다.

- 고친 릴리즈가 나오면 위 "새 버전 받기"(`jb update`)를 그대로 하면 됩니다(main이 원인 커밋을 지나 있으면 apply가 journal을 지움).
- 같은 버전을 환경만 고쳐 다시 올릴 때는 `git checkout main && bun src/main.ts apply --clear-rollback`입니다.
- 그 밖에, 손으로 이전 릴리스로 내리려면 다음과 같이 합니다.

```sh
git checkout --detach <이전 릴리스 커밋> && bun src/main.ts apply --allow-detached
```

봇이 직접 머지하는 오너 저장소는 config에 `"apply": {"codeRollback": "push"}`를 두어 revert 커밋을 main에 남기고 push하게 합니다(설정 표의 `apply` 참고).

### 재시작 없이 설정 반영

`bun src/main.ts reload`나 `kill -HUP <데몬 pid>`를 보내면 실행 중인 데몬이 `config.json`을 다시 읽습니다. 결과는 `config_reloaded changed=… restart_required=… cli=…` 한 줄로 CLI 출력과 로그에 남습니다.

- **바로 반영(`changed`)**: `idStart`, `dispatchPool`, `dispatchHosts`, `recordsRepo`, `workerOmpArgs`, `workerAgy`, `agyAccounts`, `herdrBoard`, `taskAutoLand`, `lanes`, `restartNotice`, `recallEnabled`, `peerHopLimit`, `peerSilenceAlert`, `hostTools`, `wikiNotes`, `costCap`, `turnTimeouts`, `coldResumeRotateTokens`, `quotaGate`, `morningBrief`, `council`, `channels.discord.guildIds`·`channels.discord.mentionFreeChannels`·`channels.discord.requireMention`(그 밖 `channels` 값은 재시작 필요).
  - 다음 메시지·승인 카드·답·스윕부터 새 값을 씁니다.
  - `dispatchHosts`·`workerOmpArgs`·`herdrBoard`는 이미 떠 있는 omp 자식의 도구에는 들어가지 않고 다음에 뜨는 자식부터 적용됩니다(스윕 알림의 보드 링크는 바로 반영).
- **재시작 필요(`restart_required`)**: `channels`(위 세 Discord 접속 정책 키는 제외), `ompExecutable`, `ompProfile`, `ompConfigOverlay`, `workspaceDir`, `timezone`, `promptLanguage`, `model`, `thinking`, `idleTimeoutMinutes`, `approvalTimeoutMinutes`, `idleKeepResident`, `hostSessionCeiling`, `agent`, `agyExecutable`, `runtime`, `herdr`(도구 스키마와 `[TASK]` 스윕을 시작 때 정함), `dashboard`(현황판 서비스가 시작할 때만 읽음), `offsite`(데몬은 `offsite_age` 게이트를 둘지 판단하는 데만 읽고, 복제는 CLI가 실행할 때마다 config를 다시 읽습니다).
  - 바뀐 것을 알려 주기만 하고 적용하지 않습니다.
- **CLI 전용(`cli`)**: `sessionRetentionDays`, `maxBundleBytes`는 `gc`·`backup`이 실행할 때마다 직접 읽습니다.
  - 데몬은 `maxBundleBytes`를 첫 기동 백업(`boot_backup`)에서만 기동 시점의 값으로 씁니다. 그래서 바꾼 값은 다음 `backup` 실행부터 적용되고, 데몬의 첫 기동 백업에는 재시작 뒤에야 반영됩니다.
  - `apply`는 `jabbu-pocket apply`가 실행할 때마다 읽습니다.
- 파일이 없거나 JSON·검증 오류가 있으면 아무것도 바꾸지 않고 `config_reload_failed`를 남기며, `reload`는 1로 끝납니다.

### 놓친 메시지 백필

봇이 꺼져 있거나 Gateway 연결이 끊어진 동안 오너가 보낸 메시지는 이벤트로 오지 않습니다. 그래서 데몬은 아래 세 경우에 Discord 대화가 있던 DM·채널·스레드의 놓친 메시지를 `dc:<채널 ID>` 기준점 뒤로 읽어 와 처리합니다.

- 시작할 때
- Gateway가 새 세션으로 다시 붙을 때(resume이면 Discord가 다시 보내 줍니다)
- 받은 메시지 처리가 실패했을 때

놓친 메시지도 살아있는 메시지처럼 자기 대화방에서 처리되고 자기 스레드에 답합니다.

- 대화마다 워터마크(`dc:<채널 ID>` 키)를 두고, 처음 패스는 최대 24시간까지만 거슬러 올라갑니다. 페이지당 100건, 패스당 최대 10페이지입니다.
  - 워터마크는 공용 키·값 테이블 `slack_cursors`에 있습니다(이름은 옛 이름 그대로입니다).
- 워터마크는 처리가 끝난 최신 메시지 ID로 전진합니다.
  - 패스당 페이지 한도에 걸리면 멈춘 지점의 워터마크가 그대로 남아, 다음 패스가 그 뒤부터 이어 읽습니다.
  - 살아있는 트래픽은 워터마크를 올리지 않습니다.
- 중복은 `inbound`의 `<채널>:<메시지 ID>` UNIQUE가 최종 방어선입니다. 백필과 실시간이 겹쳐도 한 번만 처리됩니다.
  - 새로 기록된 메시지가 있으면 그 방에 `⏬ 봇이 응답하지 못한 동안 도착한 메시지 N건을 처리합니다` 알림을 한 번 올립니다.
- 메시지별로 일시적이지 않은 오류가 나면 어떤 오류든 3번 패스 뒤 dead-letter로 넘깁니다.
  - 시도 횟수는 `bfa:dc:<채널 ID>:<메시지 ID>` 커서로 저장돼 재시작 뒤에도 이어지며, 로그는 `backfill_dead_letter`입니다.
  - ledger의 busy·locked·full·io 오류는 예산을 소모하지 않습니다.
  - 읽을 수 없는 채널(Unknown Channel·Missing Access)은 격리 시각을 장부(`bfq:dc:<채널 ID>` 키)에 남겨 재시작 뒤에도 건너뜁니다. 하루에 한 번만 다시 읽어 봅니다(로그 `backfill_quarantined`).
- 백필 메시지는 살아있는 메시지와 같은 경로(steer/큐)로 들어갑니다. 그래서 같은 대화방의 여러 건은 한 턴에 모입니다. 평시 한 줄 로그는 `discord_backfill …`입니다.

### 건강 게이트와 자가 보고

`jabbu-pocket gates`는 다음을 읽기 전용으로 판정합니다. 게이트마다 상태는 셋 중 하나입니다.

- **열림**(`open`): 아래 표의 조건에 걸렸습니다. 하나라도 있으면 exit 1입니다.
- **닫힘**(`closed`): 판정했고 문제가 없습니다.
- **판정불가**(`unknown`): 판정할 근거가 없습니다.
  - 하트비트 스탬프(`~/.jabbu/sweep-heartbeat`)가 없으면 `sweep_stalled`·`monitors_stalled`가 판정불가입니다(detail `stamp=missing`).
  - `jabbu.db`가 없으면 원장 게이트 8개가 판정불가입니다(detail `db=missing`). 대상은 `inbound_starved`·`origin_silent`·`deliveries_overdue`·`deliveries_ambiguous_stuck`·`lanes_stuck`·`monitors_failed`·`monitors_stalled`·`turns_failing`입니다.
  - `costCap.dailyUsd`가 설정돼 있으면 `cost_cap`도 판정불가입니다(같은 detail `db=missing`).
  - 데몬이 한 번도 돌지 않은 새 설치가 이 상태입니다.
  - 기본은 exit 코드에 영향이 없습니다. `--strict`를 주면 판정불가가 하나라도 있을 때도 exit 1입니다.

자동화가 아픈 봇을 "건강"으로 오판하지 못하게 하는 계약은 판정할 수 있는 게이트에만 걸립니다. 데몬이 실제로 떠 있는지까지 확인하려면 `--strict`를 씁니다.

출력 형식:

- 마지막 줄은 `gates_done open=N unknown=M total=T`입니다. 열린 게이트가 있으면 ` opened=이름(detail),…`이, 판정불가가 있으면 ` unknown_gates=이름,…`이 붙습니다.
- 사람이 읽는 경보에는 `--ko`를 붙입니다. 마지막 줄이 현황판과 같은 한국어 이름으로 바뀝니다(`게이트 1/21개 열림 — 레인이 24시간 넘게 멈춤·머지 대기(…) · 할 일: …`, 모두 닫히면 `게이트 N개 모두 정상`). 종료 코드는 같습니다.
- `--json`은 `{ open, unknown, gates }`입니다.

그 밖의 판정:

- `herdr_unreachable`의 오래된 스탬프(`stamp=stale`)도 닫힘입니다.
- 백업 도장이 없으면 `backup_age`는 열림입니다.
- DB가 손상되면 `ledger_unreadable`이 열림입니다.

| 게이트 | 열리는 조건 |
| --- | --- |
| `backup_age` | 백업 성공 도장이 없거나 36시간 넘었습니다. 데몬은 기동할 때 도장이 없으면 첫 게이트 점검 전에 `jabbu-pocket backup`과 같은 로컬 백업을 한 번 만듭니다(`boot_backup_done`, 오프사이트 복제는 하지 않음). 그 백업이 실패하면(`boot_backup_failed`) 게이트가 열리고, 그 알림(`stamp=missing`)에는 `jabbu-pocket backup`을 한 번 돌리고 백업 타이머를 켜라는 안내 줄이 붙습니다 |
| `offsite_age` | config에 `offsite`가 있을 때만 존재합니다. `backups/offsite.ok`가 없거나 36시간 넘으면(오프사이트 복제가 멈춤) 열립니다. 도장의 `ts=`는 원격에 있는 내용의 나이(로컬 도장의 시각, 없으면 스냅샷 파일의 mtime)라서, 원격에 이미 있는 옛 백업을 다시 확인(`present`)해도 갱신되지 않습니다. 올라간 데이터가 오래되면 게이트가 열립니다 |
| `sweep_stalled` | 스윕 하트비트가 3회 스윕(기본 45초) 넘게 갱신되지 않았습니다. 이벤트 루프가 막혔거나 스윕 체인이 죽은 상태입니다 |
| `inbound_starved` | omp 이벤트 없이 10분 넘은 dispatched 턴입니다. 오래 걸려도 이벤트가 이어지면 닫히고, 만료 전 승인 카드(`expires_at`이 지나지 않은 pending)를 기다리는 대화는 제외합니다 |
| `origin_silent` | omp에 넘어가지 못한 채 `pending`으로 15분 넘은 오너 메시지입니다. 이벤트가 이어지는 턴 뒤에 줄 선 메시지, 만료 전 승인 카드를 기다리는 대화, drain 중에는 닫힙니다. 열리면 다른 게이트처럼 `🚨 [자가진단]` DM이 갑니다 |
| `deliveries_overdue` | 다음 전송 시각이 10분 넘게 지난 pending·inflight 배달입니다(멈춘 `failed_ambiguous`는 제외). 답 하나를 보내다 예외가 나면 그 답은 '보냈는지 모름'(`failed_ambiguous`)으로 기록하고, 같은 묶음의 다음 답은 계속 보냅니다 |
| `deliveries_ambiguous_stuck` | 24시간(`FRESHNESS_MS`, 오너가 `resend`로 되돌릴 수 있는 창) 넘게 붙잡혀 있는 `failed_ambiguous` 배달입니다. 그 나이를 넘으면 `jabbu-pocket deliveries ack`만이 정리하므로 게이트가 열립니다(24시간 지난 행의 `resend`는 거절됩니다. 보내도 다음 스윕이 보내기 전에 만료시키기 때문입니다). 그보다 새것은 오너가 볼 때까지 기다리는 정상 상태라 게이트를 열지 않습니다 |
| `lanes_stuck` | 고아 레인입니다. 마지막 레인 활동(생성·진행 보고·오너 답글·완료 주장·재개 등 history 항목)이 24시간 넘은 working 레인 가운데, 실행 중인 턴도 만료 전 승인 카드(`expires_at`이 지나지 않은 pending)도 없는 레인을 셉니다. 실행 중인 턴은 그 24시간 안에 dispatched된 레인 대화 메시지를 말하며, 그보다 먼저 시작해 이벤트만 내는 턴은 치지 않습니다. 15분마다 상태 메시지를 다시 그리는 것은 활동으로 치지 않습니다. detail은 `working_old=<고아> running=<실행 중> approval_wait=<승인 대기>`이고 실행 중·승인 대기는 게이트를 열지 않습니다 |
| `discord_disconnected` | `channels.discord`가 있을 때만 존재합니다. Discord 게이트웨이가 10분 넘게 끊겨 있으면 열립니다(`discord_since`가 미래 시각이면 `ts_in_future`로 열림). 하트비트 스탬프가 없거나 스탬프에 `discord` 필드가 없으면 판정불가입니다(`stamp=missing`·`discord=missing`) |
| `frozen` | `~/.jabbu/FROZEN`이 있습니다(`jabbu-pocket freeze` 상태). detail은 `since=… reason=…`입니다 |
| `herdr_unreachable` | herdr가 켜진 데몬은 5분마다 로컬 `herdr status server`를 확인해 `~/.jabbu/herdr-health`에 남깁니다. 연속 실패가 3회 이상이면 열립니다(detail `fails=N since=…`). 스탬프가 없으면(herdr 꺼짐·옛 데몬) 게이트가 없고, 15분 넘은 스탬프는 `stamp=stale`로 닫힙니다(데몬 정지는 `sweep_stalled`가 봄). 원격 호스트는 대상이 아닙니다 |
| `omp_runtime` | `ompExecutable`이 없거나 실행되지 않거나 `--version`에 `omp/<버전>`을 내지 않습니다. 새 omp 세션이 뜨지 않는 상태입니다. `agent: omp`이고 `config.json`이 있을 때만 판정합니다 |
| `disk_low` | 아래 경로가 있는 디스크의 여유가 5GiB 미만이거나 10% 미만이면 열립니다(먼저 걸리는 쪽). 경로는 봇 홈(`~/.jabbu`), `~/.omp/agent`, `ompProfile`의 `~/.omp/profiles/<이름>/agent`(있을 때), 열려 있는 레인의 저장소(`meta.repo`, 없으면 `cwd`)입니다. 같은 디스크의 경로는 한 번만 판정합니다. detail은 가장 부족한 경로의 `path=… free_gib=… pct=…`이고, 둘 다 읽지 못하면 닫힘 `statfs=unavailable`입니다 |
| `host_pressure` | 15분 평균 부하가 CPU 수의 2배 이상이거나, `/proc/meminfo`의 MemAvailable이 MemTotal의 5% 미만이거나, 보이는 cgroup 메모리 예산(`memory.high`·`memory.max` 중 가장 빠듯한 것)의 여유가 10% 미만이면 열립니다. detail은 `load15=… cpus=… mem_avail_pct=… cgroup=<v1|v2|none|absent> cgroup_high_free_pct=… cgroup_hard_free_pct=…`입니다(meminfo를 못 읽으면 `mem_avail_pct=unknown`, 읽지 못한 입력은 그 조건만 판정하지 않음. cgroup 계층을 다 보지 못하면 ` cgroup_incomplete=1`이 붙고 압박으로 치지 않음). 알림만 하고 작업 시작을 미루지 않습니다 |
| `monitors_stalled` | 켜진 모니터의 다음 발사 시각이 15분 넘게 지났습니다. 모니터 틱이 발사하지 못하는 상태입니다. drain 중이거나, 동결 중이거나(detail `frozen`, 동결은 `frozen` 게이트가 알림), 하트비트가 구버전 데몬의 것이면 닫힙니다. 동결 동안 밀린 발사는 해제 시각(`~/.jabbu/unfrozen-at`)에 예정된 것으로 쳐서, 해제 뒤 15분 안에 발사되면 열리지 않습니다. 앞선 이벤트가 끝나기를 기다리는 `overlap=skip` 일회성(`at`) 모니터도 의도된 대기라 세지 않습니다 |
| `monitors_failed` | 최근 24시간 동안 켜진 모니터에 `failed_no_retry`가 있습니다 |
| `turns_failing` | 최근 1시간에 `[turn failed]` 알림이 3건 이상입니다 |
| `inbound_identity_conflicts` | 보고용입니다(열리지 않음). 이미 받은 입수 번호가 다른 신원으로 다시 들어와 `inbound_conflicts`에 기록된 최근 24시간 건수를 detail `last24h=N`으로 남깁니다(첫 행은 그대로 유지) |
| `drain_orphaned` | 하트비트가 draining인데 `apply.lock`이 가리키는 apply가 더는 돌지 않습니다. drain을 쥔 쪽이 죽어 메시지를 조용히 붙들고 있는 상태입니다. drain이나 apply 락이 있을 때만 판정하고, 락 없는 손 `jabbu-pocket drain`은 판정하지 않습니다 |
| `cost_cap` | `costCap.dailyUsd`가 있을 때만 존재합니다. 오늘(봇 시간대) `usage_daily` 합계가 그 상한 이상이면 열립니다. 경고일 뿐 모니터는 멈추지 않습니다. detail은 `today=… cap=…`입니다 |
| `ledger_unreadable` | `jabbu.db`를 읽을 수 없습니다(테이블 없음·손상). 이때는 DB 게이트 대신 이 게이트 하나가 열립니다 |

게이트 판정 밖의 자가 보고 동작:

- **스윕 하트비트**:
  - 데몬은 매 스윕(기본 15초)마다 `~/.jabbu/sweep-heartbeat`을 원자적으로 갱신하고, `monitorEventLoopDelay`로 잰 최대 루프 지연을 함께 기록합니다(5초 초과 시 `event_loop_blocked` 경고).
  - 스윕의 한 단계가 예외를 던지면 데몬은 죽지 않고 `sweep_failed`(error)를 남긴 채 그 스윕을 끝내며 하트비트를 갱신하지 않습니다.
  - 실패가 이어지면 스탬프가 늙어 `sweep_stalled`가 열립니다. 이것은 데몬 밖의 `jabbu-pocket gates`(ops-check 등)가 잡습니다.
- **watchdog**: 기동 중을 포함해 메인 스레드가 2분 넘게 멈추면(동기 호출·무한 루프) 별도 워커 스레드가 `watchdog_kill`(JSON 한 줄, `stalled_ms`·`pid`)을 journal과 `jabbu.log`에 남기고 프로세스를 SIGKILL합니다.
  - systemd(`Restart=on-failure`)가 5초 뒤 다시 띄웁니다. 락은 죽은 pid라 교체되고, 진행 중이던 턴은 재시작 복구가 처리합니다.
  - `sweep_stalled`(45초)는 알림이고, watchdog은 그보다 훨씬 긴 정지에서만 죽입니다.
- **종료 원인 기록**: 처리되지 않은 예외·거부(unhandled rejection)는 `jabbu.log`에 `daemon_fatal kind=uncaughtException|unhandledRejection error=… stack=…` 한 줄을 남기고 exit 1로 끝납니다. SIGKILL(watchdog 포함)이 아닌 종료는 마지막에 `daemon_exit code=N`을 남깁니다.
- **게이트 알림**: 데몬이 5분마다 스스로 게이트를 산정해 닫힘→열림 전이를 오너 DM으로 알립니다(`🚨 [자가진단]`).
  - 판정불가(`unknown`)는 이전 상태를 그대로 둡니다. 알림·회복 알림을 보내지 않고 인시던트를 기록하거나 해소하지도 않으며, 다음에 열림·닫힘으로 판정될 때 그 전이를 이어서 처리합니다.
  - 같은 게이트는 24시간 안에는 조용하고, 계속 열려 있으면 하루마다 다시 알립니다.
  - 알림이 나갔던 게이트가 닫히면 `✅` 회복 알림을 보냅니다. `discord_disconnected`와 `monitors_stalled`도 마찬가지입니다.
  - 시간 창이 지나 닫히는 `turns_failing`·`monitors_failed`는 회복 알림이 없습니다.
  - `!status`·`jabbu-pocket status` 마지막 줄에 열린 게이트 요약이 나옵니다.
- **연속 실패**: 한 대화에서 턴이 3번 연속 실패하면 오너 DM으로 `🚨 [자가보고] … N번 연속 실패`를 한 번 보냅니다(같은 사인 24시간 억제, 성공 1턴으로 해소). 실패 사인이 모델 소멸이면 살아 있는 omp 자식의 모델을 바로 고칩니다.
- **세션 복원 모델 실패 자동 치유**: 세션 파일에 남은 활성 모델이 브로커에서 사라져 세션 복원이 `Could not restore model`로 실패하면(2026-10-27 사고) 자동으로 치유합니다.
  - 대화의 모델 설정(모니터 핀 → 오리진 → 스레드 상속 → `defaultModel`)으로 세션 파일에서 omp가 복원에 쓰는 `model_change`를 교정합니다. 교정 대상은 마지막 레코드이고, 마지막 레코드가 재시도 폴백이 남긴 `role: "fallback"`이면 role이 없거나 `default`인 마지막 레코드입니다.
  - 교정한 뒤 같은 메시지로 턴을 1회 다시 시작합니다.
  - 교정 직전 원본은 `~/.jabbu/session-backups/<대화>/<UTC 타임스탬프>.jsonl`에 남습니다.
  - 폴백이 없거나 이미 폴백 모델이면 파일을 건드리지 않고 기존 실패 경로가 돕니다.
  - 치유가 일어나면 스레드에 한 줄로 알립니다.
  - 복구 뒤에도 모델이 고정값과 다르면 대화를 멈추고 묻습니다.
- **세션 이어받기 검증**: omp 자식이 세션을 열 때 이어받을 파일(`!resume` 핀, 없으면 시작 전 에포크 디렉터리의 최신 `*.jsonl`)과 자식이 보고한 실제 파일이 다르면 `session_resume_mismatch`(warn, `expected`·`actual`)를 남깁니다.
  - 그 스레드에 `⚠️ 이전 세션을 잇지 못하고…`(파일 이름만)를 대화·에포크당 한 번 올립니다(재시작 복구 경로는 로그만).
  - 턴은 막지 않습니다. 둘 중 하나를 모르면(빈 디렉터리) 판정하지 않습니다.
- **멈춘 대기 메시지**: 디스패치에 실패해 `pending`에 남은 메시지는 그 대화가 쉬고 있으면 스윕이 1분마다 다시 디스패치합니다.
  - 3번 연속 그대로면 오너 DM으로 `🚨 [자가보고] <대화>의 메시지를 N분째 보내지 못하고 있습니다`를 한 번 보냅니다(24시간 억제).
  - 메시지가 빠지면 인시던트를 해소합니다.
- **반복되는 뒤편 실패**: 스스로 다시 시도하며 로그만 남기던 실패가 3시간 안에 3번 쌓이면 알립니다. 대상은 `wiki_note_failed`(위키 세션 노트)와 `records_commit_failed`([TASK] 기록 저장소 커밋)입니다.
  - 알림 채널(없으면 오너 DM)로 `⚠️ [자가보고] … 최근 3시간에 N번 실패`와 마지막 오류를 한 번 보냅니다(이벤트별 `repeat:<이벤트>` 인시던트, 24시간 억제).
  - 3시간 조용했다가 다시 쌓이면 새로 알립니다.
- **멈춤 알림**: 진행 중인 턴에서 이벤트가 없는 시간이 기준을 넘으면 첫 번째만 `stall_alert`(info)를 남기고 상태 메시지에 표시합니다.
  - 기준은 첫 모델·도구 출력이 나오기 전에는 기본 60초(`FIRST_EVENT_STALL_MS`, `turnTimeouts.firstEventSeconds`로 10~600초 조정), 출력이 나온 뒤에는 2분(`STALL_MS`)입니다.
  - 호스트 도구(승인 대기 등)가 도는 동안은 판정하지 않고, 도구가 끝난 시각부터 다시 잽니다.
  - 같은 턴이 되풀이해 멈추면 합칩니다. 실측은 2026-10-30 DM 턴으로, 침묵 → 10분 도구 타임아웃 때 이벤트 1건 → 3분 뒤 다시 침묵을 5번 되풀이했습니다.
  - 같은 턴의 두 번째부터는 `stall_repeat`(info, `count`·`totalSilentMs`)만 남기고, 상태 표시는 깜빡이지 않고 첫 멈춤 표시를 유지합니다. 표시는 마지막 멈춤이 끝난 뒤 5분(`STALL_RELEASE_MS`, 되풀이 사이 간격 3분보다 길다) 동안 다시 멈추지 않을 때 `stall_released`와 함께 풀립니다.
  - **대화 오리진(DM·채널·스레드)**: 한 턴의 멈춤이 3회(`STALL_NOTIFY_COUNT`)이거나 누적 침묵이 30분(`STALL_NOTIFY_MS`)이면 `stall_escalated` 로그와 함께 오너 DM `⚠️ [자가보고] … 응답 없이 N분째`를 턴당 한 번 보냅니다. 턴을 자동으로 끊지 않습니다. 끊으려면 `!new`을 보냅니다.
  - **모니터 오리진(`monitor/…`)**: 무인 실행이라 자동으로 중단하며, 중단할 때 오너 DM `🚨 [자가보고] … 중단했습니다`를 한 번 보냅니다.
    - 첫 출력이 나오지 않은 채 기본 180초(`turnTimeouts.monitorFirstEventAbortSeconds`로 30~1200초 조정)를 넘기면 세션 검증(probe) 뒤 조기 중단합니다.
    - 출력이 나온 뒤에도 누적 침묵이 20분(`MONITOR_STALL_ABORT_MS`)이면 omp 턴을 abort하고, 그 모니터 이벤트를 `failed`(재시도·최종 알림은 기존 규칙)로 남깁니다.
    - 자식은 멈춘 상태였으므로 함께 종료하고, 다음 발사가 새 세션으로 시작합니다.
  - 기본 임계값은 코드 상수(`src/core/types.ts`의 `FIRST_EVENT_STALL_MS`·`STALL_MS`·`STALL_RELEASE_MS`·`STALL_NOTIFY_COUNT`·`STALL_NOTIFY_MS`·`MONITOR_STALL_ABORT_MS`)이며 첫 출력 한도는 `turnTimeouts`로 조정합니다.
  - 데몬 재시작 뒤에는 카운터가 0부터이므로 같은 턴 알림이 한 번 더 갈 수 있습니다.
- **모델 공급자 한도**: 모델 공급자 한도(429·rate limit·usage limit)가 omp 재시도 이벤트(`auto_retry_start`, `auto_retry_end`)로 감지되면 오너 DM으로 `⚠️ 모델 공급자 한도 소진(<origin>): <오류 요약> — omp가 재시도·폴백 중…`를 24시간에 1회 보냅니다(모니터 턴 포함).
  - 폴백 적용은 로그 `retry_fallback_applied`로 남습니다.
  - omp가 폴백 체인으로 모델을 바꾸면 바뀐 모델 이름(원래→폴백)을 스레드에 따로 한 번 알립니다.

### 아침 브리핑

밤사이 일어난 일과 지금 오너가 정할 일을 모델 턴 없이 한 번에 모아 보여 줍니다. 장부는 읽기 전용으로만 열고, 출력은 비밀 마스킹을 거칩니다.

```
jabbu-pocket brief [--since <기간, 예: 12h>] [--json]
```

- `--since`는 `30m`·`12h`·`2d` 형식이고 기본은 `24h`입니다. 형식이 틀리면 exit 2입니다.
- `--json`은 같은 내용을 `{version, since, until, sections:[{id, title, items:[{text, lane?, taskId?, link?, at?, data?}]}]}` 객체로 냅니다.
- 절은 비어 있으면 생략합니다. 모두 비면 `밤사이 특이사항 없음` 한 줄만 나옵니다.
  - **작업 레인**: 기간 안에 반영·폐기·보류된 레인.
  - **[TASK]**: 완료·취소·실패·rework.
  - **승인·질문 카드 처리 결과**: 승인·거부·시간 초과·답변.
  - **지금 결정이 필요한 것**: 열린 카드, 머지·폐기 결정 대기·머지 막힘·PR 게시 대기, 멈춘 TASK PR 반영, `failed_ambiguous` 전달, `uncertain` 입력. 기간과 무관하게 지금 열린 것입니다.
  - **열린 건강 게이트**: `jabbu-pocket gates`와 같은 판정.
- 항목마다 레인 이름·TASK ID와 스레드 링크(Discord 서버가 하나로 정해졌거나 카드에 permalink가 있을 때)가 붙습니다.
- `morningBrief` 설정이 있으면 데몬이 cron 시각에 같은 내용을 알림 대상으로 보냅니다.
  - 마지막으로 처리한 회차는 `<홈>/morning-brief.stamp`에 적습니다(장부 스키마는 건드리지 않음).
  - 처음 켠 때는 지난 회차를 소급하지 않습니다.
  - 보내기에 실패하면 1시간 안에서 다음 스윕이 다시 시도하고, 그 시간을 넘긴 회차는 건너뜁니다.
- **자리비움 다이제스트**: 오너(Discord)의 직전 메시지 시각을 장부 커서 `away:owner-last`에 둡니다.
  - 다음 메시지가 `channels.discord`의 `awayAfter`(기본 `3h`) 이상 뒤에 오면, 그 사이의 같은 절들과 `awayChannelIds` 방의 집계를 모델 턴 없이 알림 대상에 한 번 보냅니다.
  - 집계는 남 N건·오너 M건과 마지막 타인 메시지 160자이며, 방당 500건·호출 20회·30초 상한이 있습니다. 못 읽은 방은 한 줄로 적습니다.
  - 첫 메시지, 자율·피어·주입 행, `!stop` 같은 명령 글은 복귀로 치지 않습니다.
  - 보낼 내용이 없으면 보내지 않습니다.

### 프롬프트 캐시 감시와 TASK 파일 겹침 알림

- **캐시 미스**: omp 호출(assistant `message_end`의 `usage`)마다 직전 호출의 접두(`cacheRead + cacheWrite`)를 이번 호출이 얼마나 다시 읽었는지 봅니다.
  - 직전 접두와 못 읽은 양이 모두 2만 토큰 이상이면 로그 `cache_miss`(`reason`·`missed`·`cacheWrite`·`costCacheWrite`·`gapSec`·`model`)를 남깁니다.
  - 원인은 다음 순서로 정합니다: `model_switch`(공급자·모델 변경) → `compaction`(자동 압축·`!compact`) → `expired`(anthropic 1시간 초과) → `compaction`(이번 호출의 프롬프트 전체가 직전 접두보다 2만 토큰 이상 짧음: 압축 이벤트가 호출보다 늦게 와도 이력이 다시 쓰인 것) → `child_restart`(omp 자식이 새로 뜸) → `unexplained`.
  - 세 사용량(`input`·`cacheRead`·`cacheWrite`)이 모두 0인 응답(중단·오류로 요청이 모델에 닿지 않음)은 호출로 세지 않습니다.
  - 데몬이 재시작해도 세션의 마지막 assistant 기록으로 기준을 다시 잡으므로 재시작 뒤 첫 호출도 판정합니다.
- 대화 턴에서 `child_restart`·`unexplained` 미스가 15만 토큰 이상이면 그 턴 스레드에 `⚠️ 프롬프트 캐시 재작성 312k 토큰(≈$2.51) — 원인 child_restart`를 대화방마다 24시간에 1회 올립니다.
  - 그 호출이 캐시에 새로 쓴 양이 0이면 `⚠️ 프롬프트 캐시 미스 302k 토큰 — 원인 unexplained`처럼 읽지 못한 양을 적습니다.
  - agy 응답은 한 턴의 모델 호출을 합산한 사용량이라 판정에서 뺍니다.
- `child_restart` 로그에는 원인 필드가 붙습니다.
  - `jabbu_prompt_changed`는 이번 스폰 프롬프트 해시를 직전 스폰의 것과 견줍니다(세션 디렉터리의 `.jabbu-spawn-prompt.sha256`에 보관해 데몬 재시작 뒤에도 비교).
  - `omp_digest_changed`는 자식이 뜬 뒤 omp가 세션 파일에 쓴 `system-prompt-digest`를 그 전 마지막 것과 견줍니다.
  - 값은 `true`·`false`·`unknown`이며 다른 `reason` 줄에는 붙지 않습니다.
- **식은 캐시 회전**: 접두가 `coldResumeRotateTokens`(기본 150000, 0이면 끔, 설정 reload로 즉시 반영) 이상이고 마지막 호출 뒤 캐시 보존 시간을 넘긴 채 새 턴이 오면, 그 턴은 새 epoch(새 세션)에서 시작합니다.
  - 채팅 대화에만 적용하고 모니터·TASK·레인과 agy 봇은 제외합니다.
  - 받은 요청은 버리지 않고 새 epoch로 옮깁니다. 첫 프롬프트에 이전 epoch의 문답과 이전 세션 파일 경로를 8000자 안으로 붙이고, 스레드에 `-# 오래 쉰 대화라 새 세션으로 이어 갑니다`를 한 줄 올립니다.
  - 로그는 `epoch_new reason=cold_resume`이고, 회전한 턴에는 아래 식은 캐시 알림을 내지 않습니다.
  - 세션 파일을 못 읽어 판단하지 못하면 회전하지 않고 `cold_resume_baseline_failed` 경고만 남깁니다.
- **식은 캐시**: 20만 토큰 이상인 대화가 마지막 호출 뒤 캐시 보존 시간(anthropic 1시간)을 넘겨 새 턴을 시작하면 그 턴 스레드에 `ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k, 마지막 호출 3시간 전). 이번 턴에 약 $2.50 재작성 — 새로 시작하려면 /new-jabbu`를 한 번 올립니다(같은 기준에서는 다시 내지 않음, 단가를 모르면 금액은 뺌).
- **TASK 파일 겹침**: TASK 스윕(1분)마다 같은 저장소(경로 또는 git common dir)의 로컬 활성 TASK 둘이 `docs/tasks/**` 밖의 같은 파일을 고치고 있는지 봅니다. 판정 대상은 베이스 `origin/HEAD`→`main`→`master`와의 merge-base 이후 diff와 미커밋·추적 안 된 파일입니다.
  - 겹치면 두 TASK 스레드에 `⚠️ 파일 겹침: T-A와 T-B가 <경로>를 함께 고칩니다. 먼저 끝나는 쪽을 랜딩한 뒤 다른 쪽을 rebase하세요.`를 겹친 경로 묶음마다 한 번 올리고, 두 워커에 범위를 최소로 하라는 프롬프트를 한 번 보냅니다.
  - 워커가 일하는 중·대기 중이거나, 동결 중이거나, 같은 스윕에 다른 프롬프트를 받았거나, 전송이 실패하면 기록하지 않고 다음 스윕에 다시 봅니다(`task_overlap_remind_deferred`).
  - 원격 TASK는 판정하지 않고, 경로를 읽지 못한 TASK는 그 스윕에서 빠집니다(`task_overlap_skipped`).
- 캐시 두 알림은 모니터 오리진에는 내지 않고(캐시 미스는 로그만 남김), 세 알림 모두 끄는 설정은 따로 없습니다. "24시간 1회"·"같은 기준 1회" 상태는 메모리에만 있어 데몬 재시작 직후 한 번 더 나갈 수 있습니다.
### 백업

`jabbu-pocket backup`은 라이브 DB를 `VACUUM INTO`로 단일 파일 사본(`~/.jabbu/backups/jabbu-YYYYMMDD-HHMMSS.db`)으로 만듭니다. `quick_check`가 `ok`일 때만 정식 이름으로 옮깁니다. 데몬이 꺼져 있어도 동작합니다.

- 검증을 통과하면 세션 원본·설정·페르소나·수집기 스크립트를 묶은 번들도 함께 남깁니다.
  - 번들 이름은 `jabbu-bundle-같은타임스탬프.tar.gz`이고, `sessions/`+`config.json`+`workspace/`+`scripts/` 중 존재하는 것을 담습니다. 기본 상한은 512MB입니다.
  - 번들 만들기나 검증이 실패하면 백업 전체가 실패합니다.
  - `~/.jabbu/secrets/`는 번들에 절대 들어가지 않습니다. 번들 소스 안의 파일이 `secrets/` 파일의 하드링크(같은 inode)이면 `bundle_failed: <경로> is a hard link to a secrets/ file`로 백업 전체가 실패합니다.
  - `sessions`·`workspace`·`scripts`·`config.json`이 심링크여도 링크가 가리키는 실제 내용을 원래 이름(`sessions/…`)으로 담습니다. 따라가는 링크는 이 최상위 링크 하나뿐이고, 그 안의 링크는 링크 그대로 담습니다.
  - 다음 경우에는 백업 전체가 `bundle_failed`로 실패하고 성공 도장을 쓰지 않습니다.
    - 링크가 `secrets/` 안(또는 `secrets/`를 품은 곳)을 가리킵니다.
    - 디렉터리여야 할 소스가 파일을 가리킵니다.
    - 링크가 깨졌거나 순환합니다.
  - 링크 대상이 홈 밖 다른 디스크인 것은 정상입니다. `workspaceDir`을 홈 밖으로 바꾼 설치는 그 폴더가 번들에 들어가지 않습니다.
- 번들 복구(db는 기존 `jabbu-pocket restore`)는 다음 명령으로 합니다.
  - `systemctl --user stop jabbu && tar -xzf ~/.jabbu/backups/jabbu-bundle-<타임스탬프>.tar.gz -C ~/.jabbu workspace scripts && systemctl --user start jabbu`
  - 이 변경 전에 만든 번들에는 `workspace`·`scripts`가 없어 tar가 `Not found in archive`로 실패합니다. 그때는 더 최근 번들을 쓰세요.
- 성공 도장(`backups/last-backup.ok`)은 성공의 맨 끝에만 갱신됩니다. `bundle=`·`bundle_sha256=`까지 기록합니다.
- 보존은 타임스탬프 이름의 일일 파일을 날짜 기준으로 정리합니다. .db와 번들에 같은 정책을 따로 적용합니다.
  - 최근 `--keep`(기본 14)개 날짜를 남깁니다.
  - 이번 실행의 날짜는 그날 파일을 모두 남깁니다(하루 여러 번 도는 `jabbu-pocket apply` 백업 포함).
  - 다른 날짜는 그날 가장 늦은 파일 하나만 남깁니다.
  - 날짜는 파일 이름의 `YYYYMMDD`입니다. 시계가 뒤로 가 미래 날짜 파일이 있어도 이번 실행 날짜가 기준입니다.
  - `jabbu-pre-upgrade-*.db` 같은 수동 사본은 대상 밖입니다.
- 매일 자동 실행은 [`packaging/jabbu-backup.service`](../packaging/jabbu-backup.service)·[.timer](../packaging/jabbu-backup.timer)(매일 04:30, `Persistent=true`)입니다. [서비스 등록](#7-서비스-등록)에서 `jabbu-backup.timer`를 이미 켰습니다. 타이머만 다시 켜려면 `systemctl --user enable --now jabbu-backup.timer`를 실행합니다.

- **오프사이트 복제**: config에 `offsite`가 있으면 `jabbu-pocket backup`이 로컬 백업이 성공한 뒤 가장 최근 스냅샷·번들을 `ssh -o BatchMode=yes`(키 인증만)로 `remoteDir`(0700)에 올립니다. 순서는 다음과 같습니다.
  1. 보낼 파일을 직접 해시합니다. 도장의 sha와 다르면 로컬 변질 `local_drift`로 실패합니다.
  2. `scp -B -p`로 `<이름>.part`에 올립니다.
  3. 원격 `sha256sum`이 그 실측 sha와 같을 때만 정식 이름으로 바꿉니다(`mv`). sha가 다르면 `.part`를 지우고 이름을 바꾸지 않으며 도장도 갱신하지 않습니다.
  4. 원격 보존 정리를 합니다. 엄격한 일일 이름 패턴만 대상이고, 로컬과 같은 날짜 규칙으로 종류별 `keep`개 날짜를 남깁니다. `.part`·수동 사본·낯선 파일은 건드리지 않습니다.
  5. 로컬 `backups/offsite.ok`(`ts= file= sha256= bundle= bundle_sha256= ssh= dir=`)를 맨 끝에 원자적으로 기록합니다. `ts=`는 복사한 내용의 시각입니다. 로컬 도장의 시각을 쓰고, 도장에 없으면 스냅샷 파일의 mtime을 씁니다.

  원격에 이미 같은 내용이 있으면 다시 올리지 않습니다.
  - 오프사이트가 실패해도 로컬 백업과 `last-backup.ok`는 그대로입니다. `offsite failed: <코드>: <사유>`를 stderr에 쓰고 종료 코드 4로 끝납니다(로컬 백업 실패는 1). 코드는 `ssh_failed`, `copy_failed`, `sha_mismatch`, `local_drift`, `no_local_backup`, `stamp_failed`입니다.
  - 재시도는 `jabbu-pocket backup`을 다시 실행합니다. 로컬 백업을 한 번 더 만든 뒤 오프사이트 복제를 이어 합니다. 성공 줄은 `offsite uploaded|present file=… sha256=…`과 `offsite_done files=… removed=… stamp=…`입니다.
  - `offsite.ok`가 36시간 넘으면 `offsite_age` 게이트가 열립니다([건강 게이트](#건강-게이트와-자가-보고)).
  - 받는 쪽 호스트에 `sha256sum`·`mkdir`·`mv`·`ls`·`rm`이 있어야 하고 ssh 키가 미리 등록돼 있어야 합니다(`ssh -o BatchMode=yes <ssh> true`로 확인).
- 보존 기간이 지난 세션을 매일 정리하는 `jabbu-pocket gc`도 같은 방식으로 등록합니다. [`packaging/jabbu-gc.service`](../packaging/jabbu-gc.service)·[.timer](../packaging/jabbu-gc.timer)가 매일 04:45, 백업이 끝난 뒤 실행합니다. 서비스 등록에서 `jabbu-gc.timer`를 이미 켰습니다.

- **복구** — `jabbu-pocket restore <백업 db 경로> [--yes]`. 데몬을 먼저 멈춥니다(`systemctl --user stop jabbu`).
  - 다음 경우에는 거부합니다.
    - 소켓에 응답하는 데몬이 있거나 `jabbu.lock`을 쥔 프로세스가 있을 때입니다(종료 코드 1).
    - 원본 옆에 `-wal`이 있거나(심링크면 실제 경로 옆도 봅니다), 원본이 하드링크(링크 수 2 이상)일 때입니다(종료 코드 2).
  - 원본은 `~/.jabbu/backups/` 안의 `jabbu-YYYYMMDD-HHMMSS.db`(이름만 줘도 됨)이거나 절대경로 파일입니다(그 밖은 종료 코드 2).
  - 순서는 다음과 같습니다.
    1. 임시 사본을 만듭니다.
    2. `PRAGMA quick_check`=`ok`를 확인합니다.
    3. `origins`·`inbound`·`deliveries` 테이블을 확인합니다. 없으면 빈 파일·다른 sqlite로 보고 `integrity_check_failed`입니다.
    4. 지금 설치된 jabbu-pocket 코드로 임시 사본을 열어 스키마 이행까지 확인합니다. 못 열면 `migration_failed`입니다.
    5. 현재 `jabbu.db`와 `-wal`/`-shm`을 `backups/pre-restore-<stamp>/`로 이동합니다(같은 초에 이미 있으면 `-2`, `-3`…).
    6. rename으로 교체합니다.
    7. fsync합니다.
  - 교체 중 실패하면 이동한 파일을 원위치로 돌려놓습니다.
  - `--yes`가 없으면 무엇을 할지만 출력하고 종료 코드 3으로 끝납니다.
  - 세션·설정 번들은 자동으로 풀지 않습니다. 같은 타임스탬프의 번들이 있으면 `tar -xzf ~/.jabbu/backups/jabbu-bundle-YYYYMMDD-HHMMSS.tar.gz -C ~/.jabbu sessions config.json`(원본을 덮어씁니다)으로 복구한 뒤 데몬을 다시 시작하세요.
  - 백업이 최신 스키마라면 구버전 바이너리로는 열지 못합니다.

### 스킬 리뷰

`!distill`로 지금 대화의 세션 내용을 바로 리뷰할 수 있습니다. 별도 omp 자식이 최근 대화 내용을 읽고, 재사용할 만한 절차나 오너가 직접 고친 반복 행동 규율을 스킬로 제안합니다.

- 리뷰 하나가 돌고 있으면 새로 시작하지 않습니다. 동결 중에도 하지 않습니다(`skill_review_skipped_frozen`, `trigger=distill`).
- 승인 카드는 `!distill`을 친 대화방에 옵니다. 제안이 없어도 "제안할 만한 절차가 없었어요" 안내가 같은 방에 옵니다.
- 제안은 `~/.jabbu/skills-pending/`에 0600으로 저장됩니다. 승인 버튼을 눌러야만 `~/.omp/agent/managed-skills/<이름>/SKILL.md`로 설치되고, 거부·무응답이면 설치하지 않습니다. omp가 `learn`·`manage_skill`로 만드는 스킬과 같은 폴더라 판 보관·주간 보고·90일 미사용 보관(omp-skill-curator)이 함께 적용됩니다.
- 채택 게이트: 모든 제안은 두 가지를 갖춰야 합니다. 없는 제안은 승인 카드까지 못 가고 폐기됩니다.
  - `evidence`: 이 대화에서 그 절차가 실제로 통했는지의 근거
  - `checks`: 발동해야 할 상황·발동하면 안 되는 상황 짝 2~4개
- 승인 카드에는 근거와 검증 짝 수가 같이 보입니다. 설치되는 SKILL.md에는 `## 채택 검증` 절로 짝과 롤백 안내, 다른 모델 경로(GLM 크론 모니터 등)로 이식하기 전의 재검증 규칙이 기록됩니다.
- 덮어쓰기 설치는 먼저 직전 내용을 `<스킬>/revisions/<타임스탬프>.md`로 보존합니다. `jabbu-pocket skills rollback <이름>` 한 번으로 되돌리며, 현재 내용은 개정 슬롯에 남아 다시 되돌릴 수도 있습니다.
- 리뷰 1회는 모델 토큰을 소모합니다.

### 개선 후보 장부

자체회고가 찾은 문제가 여러 날 되풀이되면 데몬이 개선 후보로 올립니다. 모델을 부르지 않고 장부를 정해진 규칙으로 접기만 합니다. 규칙·페르소나 파일은 고치지 않습니다(승인은 실험 등록까지이고 수선은 따로 합니다).

- 장부는 `<workspaceDir>/candidates.jsonl`이고 한 줄이 한 이벤트입니다(덧붙이기만 합니다). 회고는 문제마다 `seen` 한 줄을 남깁니다.

  ```json
  {"v":1,"ts":"2026-11-13T14:30:00Z","key":"backfill-dead-origin","event":"seen","day":"2026-11-11","kind":"fix","evidence":"reflections/2026-11-11.md#문제1","summary":"죽은 origin 커서 백필 실패 60건"}
  ```

  - `key`는 원인 클래스 1개=1키 kebab-case이고, `kind`는 `rule`·`fix`·`persona`입니다.
  - 일회성 사건 조각은 파서가 떼어 내 정규화합니다. 날짜(`2026-12-07`·`20261207`)나 작업·PR·이슈 번호(`t-YYYYMMDD-NN`·`l-…`·`pr-N`·`issue-N`)가 그런 조각입니다.
  - 원인 클래스가 남지 않거나 `v`가 1이 아니거나 깨진 줄은 건너뜁니다.
  - 데몬이 `proposed`(`via` `log`·`card`)·`approved`(`experiment` E-ID)·`rejected` 줄을 덧붙입니다.
- 관찰지 증류(교정 장부 기록) 모니터는 자체회고보다 앞 시각으로 두면 당일 교정이 당일 회고에 반영됩니다.
- 데몬은 5분마다 장부를 접어, 최근 `windowDays`일 안에 서로 다른 날 `minDays`일 이상 `seen`된 key를 후보로 봅니다(같은 날은 1일, 창 밖 날짜는 세지 않음).
  - 반복 일수가 많은 순으로 1장까지 올립니다.
  - 동결·drain 중이거나 앞서 띄운 후보 카드가 아직 열려 있으면 올리지 않습니다.
- 후보는 오너 DM에 승인 카드로 올라갑니다.
  - 승인하면 `approved`와 함께 `<workspaceDir>/experiments.md` 끝에 `## E-YYYYMMDD-NN` 골격(판정일 +7일, `판정: 대기`)을 덧붙입니다.
  - 거부하면 `rejected`를 남깁니다. 무응답 만료면 장부를 그대로 둡니다.
  - 카드 문구는 토큰 모양을 가립니다.
- 데몬은 한 시간마다 실험 장부(`<workspaceDir>/experiments.md`)에서 종결된 항목(`효과`·`미달`·`반증`·`보류(종결)`)을 판정 날짜 7일 뒤 월별 보관 파일로 옮깁니다. 보관 파일은 같은 폴더의 `experiments-archive-YYYY-MM.md`(판정 날짜의 달)이고, 장부에는 진행 중인 실험만 남습니다.
  - 장부가 100KiB를 넘으면 30일 넘은 항목도 판정과 상관없이 옮깁니다. 원문 그대로 옮기며, 보관 파일을 먼저 쓰고 장부를 원자적으로 다시 씁니다.
  - 예전 단일 보관 파일 `experiments-archive.md`는 그대로 둡니다.
  - 기준 날짜는 판정에 따라 다릅니다. 판정이 `효과`·`미달`·`반증`·`보류(종결)`이면 판정 날짜이고, 그 밖(`대기`·`보류`·판정 없음)이면 항목 id의 날짜입니다. 그런 항목에는 보관 사본 머리에 ` (판정 없음)` 표지가 붙습니다.
  - 30일 이하 항목은 상한을 넘어도 옮기지 않습니다. 그래도 넘으면 로그 `experiments_over_cap`을 하루 한 번 남기고, `doctor`가 상한의 90%부터 경고합니다.
- **운영 변경 자동 기록**: 오너 승인 카드로 스킬을 설치(`create`)·갱신(`patch`)하면 데몬이 `experiments.md` 끝의 `## 운영 변경 기록` 절에 한 줄을 남깁니다.
  - 줄 형식은 ``- YYYY-MM-DD 스킬 신설|갱신 `<이름>` — 승인 카드 설치(자동 기록, 실험 아님)``입니다.
  - 실험이 아니므로 가설·지표·판정 줄이 없습니다. 회전은 `## ` 경계에서 항목을 끊으므로 이 절은 보관 대상이 아닙니다.
  - 같은 날 같은 줄이 있으면 다시 쓰지 않습니다. 쓰기가 실패하면 로그 `ops_change_record_failed`만 남기고 설치 자체는 유지합니다.
  - **자동 갱신 예외 기준**: `apply` 영수증(`apply-*.json`)·`omp` 업데이트·`omp-superkit` 갱신·설정 `reload`처럼 설치를 따라 도는 정기 자동 갱신은 기록 대상이 아닙니다(그런 줄이 쌓이면 없애려는 잡음이 그대로 돌아옵니다).
- **주간 Top-1 수선 초안**: 데몬이 한 시간마다 후보 장부(`<workspaceDir>/candidates.jsonl`)를 최근 14일 창으로 접어 `rule`·`fix` 후보 가운데 반복 일수가 가장 많은 1건을 고릅니다(동률이면 key 순, 이미 승인된 key 제외).
  - 그 ISO 주에 아직 초안이 없으면 `<workspaceDir>/weekly-repair-draft-YYYY-Www.md`를 만듭니다. 파일이 이미 있으면 이번 주에는 다시 쓰지 않습니다.
  - 초안에는 후보 key·종류·반복 일수·근거, 수선 범위 제안, 검증 명령, 반증 기준이 들어갑니다. 모델은 부르지 않습니다.
  - 초안은 글일 뿐이며 자동 실행·자동 규칙 수정은 하지 않습니다(D21). 착수는 오너가 `[TASK]`로 등록합니다.
- 한 번 올린 후보(만료된 카드)와 한 번 거부한 후보는 7일(`snoozeDays`) 뒤 다시 후보가 됩니다. 승인한 후보와 두 번 거부한 후보는 다시 올리지 않으며, 그 뒤에 `seen`이 와도 상태가 되돌아가지 않습니다.
- 값은 코드 상수(`DEFAULT_CANDIDATES`: 3일 이상 반복, 14일 창, 카드 1장, 7일 스누즈)이고 설정 키는 없습니다.

## 보안 메모

- 오너가 아닌 사용자의 메시지, 버튼 클릭, 파일은 모두 무시하거나 "권한 없음"으로 답합니다.
- 마스킹은 두 겹입니다.
  1. 토큰 모양 형식 패턴은 항상 적용됩니다. 대상은 다음과 같습니다.
     - `xox?-`(`xoxb-`·`xoxp-`·`xoxc-`·`xoxd-` 등), `xapp-`, `sk-*`, `gh*_`, `github_pat_`
     - Discord 봇 토큰, Entra 시크릿
     - 주요 클라우드·API 키(`AKIA`·`AIza`·`glpat-`·`npm_`·`sk_live_`/`rk_live_`·`hf_`·`SG.`·`gsk_`·`dop_v1_`·`xai-`)
     - Slack·Discord webhook URL, PEM 개인키
  2. 데몬 기동 때 실제 비밀 값을 메모리에 색인합니다. 대상은 봇 토큰 파일, 비밀 이름의 환경 변수, `JABBU_SECRET_GUARD_FILES`의 콜론 구분 파일입니다(JSON은 비밀 이름 필드만). 값의 16자 조각과 역순·hex·base64 변형까지 `[REDACTED]`로 바꿉니다.
  - 두 겹 모두 로그·DB 저장·채팅 전송 경로 전부(나가는 메시지의 버튼 라벨·값 포함)에 적용되고 끄는 스위치는 없습니다. 색인은 기동 때만 다시 읽습니다.
- `discord_send_file`은 다음 파일을 올리지 않습니다.
  - `~/.jabbu/secrets`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.omp/agent`, `~/.agy-accounts`, `~/.gemini`, `~/.git-credentials`, `~/.netrc`, `~/.config/gh`, `~/.config/gcloud`, `~/.npmrc`, `~/.kube`, `~/.docker` 아래 파일. 링크는 실제 경로로 판정하고, 하드링크는 링크 수가 2 이상일 때 이 디렉터리들의 파일과 inode를 대조합니다.
  - 토큰 모양 내용·개인키(`-----BEGIN … PRIVATE KEY-----`)·알려진 비밀 값이 든 파일.
- 설정 `"hostTools": { "extraForbiddenPaths": ["~/my-private", "/srv/keys"] }`로 금지 경로를 더할 수 있습니다(`~/…` 또는 절대경로, 실제 경로·하드링크를 같은 방식으로 판정). `jabbu-pocket reload`로 재시작 없이 반영됩니다.
- `discord_send_file`의 내용 검사는 크기와 관계없이 50MB 상한까지 파일 전체를 1MB 조각(경계 4096자 겹침)으로 읽어 검사합니다.
- omp 자식 프로세스와 `omp`·`agy` `--version` 확인(데몬 시작·`doctor`·`status`·현황판)은 환경 변수에서 `JABBU_*`를 지운 상태로 시작합니다. 시스템 프롬프트에는 위험 명령 금지 규칙과 `~/.jabbu/secrets` 읽기 금지가 붙습니다.
- 다만 omp는 jabbu-pocket와 같은 유닉스 사용자로 실행되므로, 토큰 파일 접근을 OS 권한으로 막지는 못합니다. 더 강하게 격리하려면 omp를 별도 사용자로 실행해야 합니다.
- omp 확장 `wiki-session-note`가 설치돼 있으면, 봇 세션에서는 `OMP_WIKI_NOTE_DISABLE=1`로 끕니다.

## 개발

```sh
bun run test                               # 단위 테스트(scripts/heavy-run으로 호스트당 한 번에 하나, 작업자는 코어 수의 절반·3~8개)
bun run check                              # biome + tsc + test-sleeps + check-loc + check-layers + check-patterns + tla-covered + prompt-size + check-doc-drift
JABBU_E2E_OMP=1 bun test                  # 실제 omp를 띄우는 E2E 포함(모델 비용 발생)
bun run test:omp-mock                      # 진짜 omp와 가짜 모델로 RPC E2E(토큰 비용 없음)
bun run smoke-omp                          # omp 업그레이드 뒤 RPC 계약·채팅 명령 확인(모델 비용 발생)
bun run test:prop                          # 속성 기반 테스트(고정 seed; JABBU_PROP_SEED·JABBU_PROP_RUNS로 바꿈)
bun scripts/tla-check.ts --strict          # 메일박스·반영 TLA+ 모델 전부(Java 필요, CI와 같음)
bun run ui-smoke                           # 루프백 현황판을 헤드리스 Chrome으로 순회
```

### 품질 지표와 야간 게이트

`.github/workflows/nightly-quality.yml`이 매일 04:15 KST에 세 가지를 돌립니다(UI·PBT·핫스팟 경로 PR과 수동 실행에서도).

| job | 하는 일 |
| --- | --- |
| `pbt-nightly` | 무작위 seed로 `bun run test:prop`. seed는 job summary에 남아 `JABBU_PROP_SEED=<seed>`로 그대로 재현됩니다 |
| `fuzz-hotspots` | `scripts/hotspot-review.ts`로 반복 수정이 많은 디렉터리 표를 냅니다 |
| `ui-smoke` | `bun run ui-smoke`로 화면을 순회하고 스크린샷을 아티팩트로 남깁니다(7일) |

이력 지표는 따로 돌립니다(보고 전용, 실패시키지 않음).

```sh
bun scripts/quality-metrics.ts --commits 500   # 테스트 동반율·재수정률(파일 손길 나이 보정)·수정 범위·결함 종류
bun scripts/hotspot-review.ts --top 10         # 반복 수정이 많은 디렉터리와 그 PR이 적을 Gate:/Class:
```

리뷰 지적 PR(`(rNN Fk)`)은 본문에 `Gate: test|property|lint|tla`를 적고, 같은 결함 종류(`Class:`)가 3회째면 `property`나 `lint`가 있어야 합니다(`scripts/check-finding-gate.ts`, CI `finding-gate`). 반복 결함 종류는 `src/dev/finding-classes.json`에 있고 `scripts/quality-metrics.ts`가 재발 횟수를 셉니다.
