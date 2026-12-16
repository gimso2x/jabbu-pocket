# Discord 봇 만들기

Discord 봇 하나가 필요합니다. 매니페스트는 없고, Developer Portal에서 아래대로 설정해 고정 URL로 초대한 뒤 5절 `channels.discord`를 넣으면 켜집니다. 대화 방식(멘션·스레드·`!` 명령·슬래시 명령 10종·버튼·카드)은 [사용법](usage.md)이 정본이고, 데몬 알림 수신 대화는 `!home`으로 바꿉니다([명령](usage.md#명령)). `jb`는 `install.sh` 설치 후 명령입니다(소스 체크아웃은 `bun src/main.ts`).

## 요약 (이것만 맞으면 됩니다)

| 항목 | 값 |
|---|---|
| Application | 새로 하나 (이름 자유, 예: `jabbu`) |
| Installation → Install Link | **None** (Public Bot을 끄기 전에 먼저) |
| Installation → Installation Contexts | Guild Install만 (User Install 끔) |
| Bot → Public Bot | 끔 |
| Bot → Requires OAuth2 Code Grant | 끔 |
| Privileged Gateway Intents | **Message Content Intent만 켬** (Presence·Server Members는 끔) |
| OAuth2 scope | `bot` |
| 봇 권한(정수) | `309237763136` |
| 토큰 파일 | `~/.jabbu/secrets/discord-bot-token` (0600) |

권한 정수는 View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Embed Links, Attach Files 8개의 합입니다. 관리자·메시지 삭제·멤버 관리 권한은 넣지 않습니다.

## 1. Application과 봇 만들기

1. https://discord.com/developers/applications 에서 **New Application**. **General Information**의 **Application ID**(17~20자리)를 복사해 5절 `applicationId`와 3절 URL에 씁니다.
2. **Installation** 탭을 먼저 정리합니다(안 하면 Public Bot을 끌 때 "비공개 애플리케이션은 기본 승인 링크를 가질 수 없어요"(Private application cannot have a default authorization link) 오류로 저장되지 않음): **Install Link**를 `Discord Provided Link`에서 **None**으로, **Installation Contexts**는 **Guild Install**만 두고 저장.
3. **Bot** 탭: **Public Bot** 끔, **Requires OAuth2 Code Grant** 끔, **Message Content Intent** 켬(서버 100개 미만 봇은 심사 불필요), **Presence**·**Server Members Intent**는 켜지 않고 저장. Message Content Intent가 꺼져 있으면 멘션 없는 글(스레드 안 답장 등)을 못 받고, 이 인텐트를 요청하는 jabbu-pocket는 Gateway 닫힘 코드 4014로 끊깁니다.
4. Username은 소문자·숫자·`_`·`.`뿐이라 한글이 안 됩니다. 한글 이름은 5절 `displayName`을 씁니다.

## 2. 봇 토큰을 파일로

토큰은 한 번만 보입니다. 채팅·메모·셸 기록에 붙이지 말고 **Bot** 탭 **Reset Token**(2단계 인증이면 코드 입력)으로 받아 바로 파일에 넣습니다. 서버에서 `cat`에 붙여넣고 Enter, Ctrl-D.

```sh
umask 077
cat > ~/.jabbu/secrets/discord-bot-token
ls -l ~/.jabbu/secrets/discord-bot-token   # `-rw-------`이어야 함
```

노출이 의심되면 **Reset Token**으로 새로 받아 덮어쓰고 데몬을 재시작합니다(이전 토큰은 즉시 무효).

## 3. 서버에 초대하기

DM도 오너와 봇이 같은 서버에 있어야 하므로 DM만 쓸 때도 서버 하나(오너 혼자 있는 서버 권장)에 넣습니다. `<APP_ID>`를 1절 값으로 바꿔 엽니다.

```
https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=309237763136
```

서버를 고르고 권한 8개가 보이면 **승인**합니다(**OAuth2 → URL Generator**에서 scope `bot`+8개 권한을 체크해도 같은 URL).

### 권장 채널 구성 (처음 세팅할 때)

서버 채널·레인·알림을 함께 쓴다면 처음부터 역할별로 나눕니다. 작업 채널은 전용 카테고리(예: `잡부`) 아래에 모으고 피어 봇 채널도 같은 곳에 둡니다. 채널 ID는 4절 방법으로 복사해 5절에 넣습니다.

| 채널 예시 | 연결할 설정 키 | 용도 | `mentionFreeChannels` |
|---|---|---|---|
| `#루트` (봇별 작업 채널) | `laneChannelId`, `mentionFreeChannels` | 일상 대화·작업 레인 스레드 | **넣음** (대화 채널만) |
| `#승인` | `escalationChannelId` | 고위험·외부 공개 승인 카드 | 넣지 않음 |
| `#alert` | `alertChannelId` | 긴급 경보·장애·턴 실패·한도 경고 | 넣지 않음 |
| `#log` | `logChannelId` | `✅ 완료` 사본·시스템 일상/크론 요약 | 넣지 않음 (넣으면 기동 거부) |
| `#리포트` | `morningBrief.channel`, 모니터 `channel` | 아침 브리핑·정기 보고 | 넣지 않음 |

`#alert`·`#리포트`를 `mentionFreeChannels`에 넣으면 짧은 메모에도 새 스레드가 열립니다. 외부 웹훅은 긴급(`#alert`)과 일상(`#log`)을 따로 만들어야 경보가 묻히지 않습니다.

## 4. 오너 ID와 서버 ID

1. **사용자 설정 → 고급 → 개발자 모드**를 켭니다.
2. 내 프로필 우클릭(휴대폰은 길게) → **사용자 ID 복사** = `ownerUserId`. 이 사용자의 글만 명령으로 받습니다.
3. 서버 아이콘 우클릭 → **서버 ID 복사** = `guildIds`(선택). 넣으면 그 서버 글만 받습니다.
4. 멘션 없이 모든 글에 답할 채널은 **채널 ID 복사**로 `mentionFreeChannels`(선택)에 넣습니다.
5. DM의 `작업: …`으로 레인을 열려면 레인 스레드를 만들 서버 텍스트 채널 ID를 `laneChannelId`(선택)에 넣습니다. 봇에게 그 채널의 Create Public Threads·Send Messages in Threads 권한이 필요합니다.

## 5. jabbu-pocket 설정 (`channels.discord`)

홈을 만들 때 한 번에 넣습니다.

```sh
jb init --platform discord --owner <4절의 사용자 ID> --app-id <1절의 Application ID>
umask 077; cat > ~/.jabbu/secrets/discord-bot-token   # 2절 토큰 붙여넣고 Ctrl-D
```

서버·채널 키는 `~/.jabbu/config.json`의 `channels`에 직접 넣습니다.

```json
{
  "channels": {
    "discord": {
      "ownerUserId": "<4절의 사용자 ID>",
      "botTokenFile": "secrets/discord-bot-token",
      "applicationId": "<1절의 Application ID>",
      "guildIds": ["<4절의 서버 ID>"],
      "mentionFreeChannels": [],
      "inlineReplyChannels": [],
      "requireMention": false,
      "idleThreadArchive": { "hours": 12 },
      "laneChannelId": "<4절 5단계의 채널 ID>",
      "laneForumId": "<레인 글을 열 서버 포럼 채널 ID>",
      "logChannelId": "<#log 서버 텍스트 채널 ID>",
      "escalationChannelId": "<승인 카드를 받을 채널 ID>",
      "alertChannelId": "<경보를 받을 채널 ID>",
      "displayName": "잡부"
    }
  }
}
```

- 필수: `ownerUserId`·`botTokenFile`·`applicationId`. ID는 모두 숫자 17~20자리. `botTokenFile`은 `~/.jabbu` 기준 상대경로이고, 파일이 없으면 `secret_missing`, 권한이 0600이 아니면 `secret_permissions`로 기동하지 않습니다.
- `displayName`(1~32자): 기동 때 봇의 글로벌 표시 이름을 바꿉니다(`PATCH /users/@me`; DM·별명 없는 서버에서 보이고 서버 별명이 우선). 실패해도 경고 로그만 남고 기동합니다.
- `guildIds`·`mentionFreeChannels`·`requireMention`·`idleThreadArchive`는 `reload`로 다음 메시지(보관은 다음 점검)부터 반영됩니다.
  - `guildIds`가 비면 봇이 들어간 모든 서버의 글을 받습니다(처리는 오너 글만).
  - 채널 본문의 새 글을 멘션 없이 받으려면 `mentionFreeChannels`에 넣어야 합니다(`requireMention: false`만으로는 안 됨).
  - `requireMention`은 봇이 아는 스레드에만 적용됩니다. false면 어느 채널의 스레드든 멘션 없이, true면 `mentionFreeChannels` 채널의 스레드만 멘션 없이 받습니다.
- `idleThreadArchive`(선택, `{ "hours": 1~23 정수, "dryRun": true }`): 없으면 보관 점검이 돌지 않습니다. 0·24·1.5·문자열 `hours`, 모르는 하위 키, `dryRun`이 불리언이 아닌 값은 설정 오류입니다. 보관은 목록에서 숨기는 것이지 삭제가 아니며, 새 글이 오거나 손으로 보관을 풀면 다시 열립니다.
  - 봇의 현재 앱 사용자가 만든 스레드만 대상입니다. 오너·피어 봇·손으로 만든 스레드와 이전 봇 앱의 스레드는 건드리지 않습니다.
  - 유휴 시간은 Discord 쪽 마지막 활동(`last_message_id`·`archive_timestamp`·스레드 ID 시각)과 `jabbu.db`의 수신·발송 기록 시각 중 가장 늦은 것을 기준으로 하며, 피어 봇·웹훅 글도 활동으로 셉니다.
  - 아래 중 하나라도 있으면 건너뜁니다: 대기·처리 중인 수신 글이나 턴, 대기·전송 중인 발송, 닫히지 않은 레인, 끝나지 않은 TASK, 반영·폐기 상태가 아니거나 카드가 없는 닫힌 레인, 열린 후속 작업, 그 스레드를 가리키는 대기 중 승인.
  - `dryRun: true`면 보관하지 않고 후보마다 `idle_thread_archive_candidate`(스레드 ID·유휴 분)를 로그에 남깁니다.
- `laneChannelId`: 없으면 DM 세션에 `jabbu_work_start`가 없고 DM의 `작업: …`에는 이 설정이 필요하다는 답이 옵니다. 서버 채널·스레드에서 요청한 레인은 설정 없이 그 채널에 열립니다.
- `laneForumId`(기본 꺼짐): 레인을 `🔄` 루트·스레드 대신 이 포럼·미디어 채널의 글로 엽니다([사용법](usage.md#discord)의 작업 레인). 재시작해야 반영됩니다. 봇에게 View Channel·Send Messages·Send Messages in Threads·Manage Threads(끝난 레인 글 보관)가 필요합니다.
  - 요청 대화와 같은 서버의 포럼이 아니면 `laneForumId가 같은 서버의 포럼이 아님`으로 거부됩니다(레인 채널로 넘어가지 않음).
  - 태그 필수 포럼은 고를 수 있는 태그(moderated 제외)가 정확히 하나일 때만 자동으로 붙이고, 둘 이상이면 태그 이름을 사유에 적어 거부합니다.
  - 글 생성이 타임아웃·5xx로 모호하면 재시도 없이 `포럼 글을 만들었는지 알 수 없음(포럼 …, 글이 생겼을 수 있음)`으로 알립니다. 모호한 실패·부모 불일치는 포럼·제목·글 id를 로그에 남기고, 부모가 다른 글은 보관한 뒤 거부합니다.
  - `laneChannelId`·`logChannelId`·`escalationChannelId`·`alertChannelId`와 같은 ID면 `config_invalid field=channels.discord.laneForumId`.
- `logChannelId`: Discord 대화·스레드 레인의 답 첫 줄이 `✅ 완료`면 `📒 완료 보고 사본 · <요청 위치 + 원 스레드 링크>` 머리말과 함께 사본이 이 채널에 한 번 올라옵니다. 이 채널·스레드의 글은 멘션이 있어도 턴이 되지 않습니다(`inbound_dropped reason=log_channel`). `escalationChannelId`·`alertChannelId`·`laneChannelId`·`mentionFreeChannels`·`inlineReplyChannels`와 겹치면 `config_invalid field=channels.discord.logChannelId`.
- `inlineReplyChannels`(채널 ID 목록): 이 서버 채널은 스레드 없이 본문에 답장으로 답합니다([사용법](usage.md#대화)).
- `alertChannelId`: 오너 경보(게이트 열림·회복, 턴 연속 실패·멈춤, 처리 정체, 공급자 한도, 모니터 실패)가 DM 대신 이 채널 최상위에 올라갑니다. 답장으로 이어 물으려면 `mentionFreeChannels`에도 넣습니다.
- `escalationChannelId`: 승인 카드가 이 채널에 뜹니다. 요청 대화에 스레드가 있으면 그곳에 버튼 달린 사본 카드, 없으면 요청 대화에 카드가 뜹니다([승인](usage.md#승인)).
- `awayAfter`(기본 `3h`, `10m`~`30d`)·`awayChannelIds`(최대 20개)는 [자리비움 다이제스트](monitors.md#아침-브리핑)용입니다. 오너가 `awayAfter` 이상 조용하다 돌아오면 그 사이 레인·TASK·카드·게이트 요약과 `awayChannelIds` 방의 메시지 집계(방당 최대 500건·호출 20회·30초)가 한 번 올라옵니다. 재시작 때 반영되고 방을 읽으려면 Read Message History가 필요합니다.
- 지정한 `laneChannelId`·`logChannelId`·`escalationChannelId`·`alertChannelId`는 모두 봇이 View Channel·Send Messages를 할 수 있어야 합니다.
- `channels`는 재시작이 필요한 키이고, `reload`는 `guildIds`·`mentionFreeChannels`·`requireMention`·`idleThreadArchive`만 바로 반영합니다(토큰 파일·채널 지정·`peerBots` 등은 재시작).

반영과 확인:

```sh
cd ~/opt/jabbu
jb doctor          # ok discord … 줄이 나와야 함
jb apply --detach  # 재시작
```

## 6. 동작 확인

대화 동작은 [사용법](usage.md)이 정본입니다. 설정 확인용만 둡니다.

- DM에 질문 → 👀 → 진행 표시 → 답 → ✅, 멤버 목록에서 봇이 온라인. `!status`가 답하고 인자 없는 `!model`은 피커 카드를 올립니다.
- 서버 채널에서 봇 멘션 → 스레드가 생기고 답이 거기 옵니다(`inlineReplyChannels` 채널은 본문 답장). 승인이 필요한 일은 버튼 카드로 옵니다.
- DM `1분 뒤에 물 마시라고 알려줘` → 모니터가 등록되고(`모니터 목록 보여줘`) 1분 뒤 그 DM에 새 글로 옵니다.
- DM `작업: 테스트 @/home/<user>/work/<repo>` → `laneChannelId` 채널에 `🔄 테스트` 루트와 레인 스레드가 생기고 DM에 스레드 링크가 옵니다. `laneForumId`를 넣었다면 그 포럼에 레인 이름의 글이 생기고(`🔄` 루트 없음) 머지·폐기 뒤 보관됩니다.
- 레인 스레드 안의 `작업: 다음 @/home/<user>/work/<repo>` → 같은 채널에 새 레인 스레드(`🔄 다음`)가 생기고 시작 답은 쓴 스레드에 옵니다. 쓴 레인은 그 줄을 받지 않습니다(닫힌 레인도 같음).
- `jb inject --origin discord/dm/<DM 채널 ID> --as-owner --text '안녕'` → DM에 `🧪 inject` 마커와 답. 재시작 중 보낸 DM은 다시 뜬 뒤 답합니다.

## 7. 피어 봇(두 번째 jabbu-pocket)

같은 서버의 다른 jabbu-pocket와 서로 멘션해 요청·답을 주고받습니다. 선택 기능이며 오너 권한은 없습니다. 받는 조건·권한·홉 상한·무응답 알림은 [피어 봇](usage.md#피어-봇)이 정본입니다.

1. 피어용 앱을 1~3절대로 **따로** 만들어(봇마다 토큰·Application이 다름) 같은 서버에 초대합니다.
2. 두 봇의 사용자 ID를 4절 방법(봇 이름 우클릭 → ID 복사)으로 얻습니다.
3. 양쪽 `channels.discord`에 서로의 봇 ID를 넣습니다(이 설정에는 상대 봇, 상대 설정에는 이 봇).

```json
"discord": {
  "…": "5절의 키들",
  "peerBots": [{ "userId": "<상대 봇 사용자 ID>", "name": "떡" }]
}
```

- `userId`는 snowflake(숫자 17~20자리)이며 오너 ID는 안 됩니다. `name`은 1~32자로, 프롬프트에 `이 대화의 피어 봇: 떡 = <@…>` 줄로 들어가 봇이 상대를 멘션합니다.
- `wakeCommand`(선택)는 쓰지 않으면 잠드는(scale-to-zero) 피어를 멘션으로 깨우는 argv입니다. 예: `"peerBots": [{ "userId": "<상대 봇 사용자 ID>", "name": "떡", "wakeCommand": ["/usr/local/bin/wake-peer"] }]`. 서버의 실시간 글에서 오너·이 봇·등록 피어가 그 피어를 멘션(`<@id>`·`<@!id>`·그 피어의 관리 역할)하면 셸 없이 그 argv를 그대로 실행합니다. 백필·주입·수정 글, DM, `guildIds` 밖 서버, `logChannelId` 채널은 깨우지 않고, 메시지 처리(답·드롭)는 `wakeCommand`가 없을 때와 같습니다. 같은 피어는 마지막 실행 시작 뒤 120초 안에 다시 깨우지 않고, 앞 실행이 끝나지 않았으면 새로 띄우지 않으며, 한 실행은 180초가 지나면 SIGTERM(SIGKILL은 5초 뒤)으로 끝냅니다. env·cwd는 데몬 것을 물려받습니다. 깨어난 피어가 놓친 멘션에 답하려면 그 봇이 채널 기록을 따라잡아야 하고, 그 일은 그 봇 쪽 몫입니다(jabbu는 깨우기만 하고 글을 다시 보내지 않습니다).
- `channels`라서 바꾸면 재시작(`jb apply --detach`)이 필요합니다.

## 문제가 생기면

| 증상 | 원인과 조치 |
|---|---|
| 로그에 Gateway 닫힘 `4004` | 토큰이 틀렸거나 리셋됨. 2절로 새 토큰을 넣고 재시작 |
| 로그에 Gateway 닫힘 `4014` | Message Content Intent 꺼짐. 1절 4단계 |
| DM을 보낼 수 없다고 나옴 | 봇과 같은 서버에 있지 않음. 3절 초대 |
| 서버 채널에서 반응 없음 | 멘션 안 함, `guildIds`에 그 서버 없음, 또는 채널 권한에서 봇의 View Channels가 막힘 |
| 스레드를 못 만듦 | 그 채널에서 봇의 Create Public Threads·Send Messages in Threads 꺼짐 |
| 작업 레인 루트가 `❌ 제목`으로 바뀜 | 레인 채널에서 스레드를 못 만듦(위와 같은 권한). 권한을 켜고 다시 요청 |
| 레인 시작이 포럼 때문에 거부됨 | `laneForumId가 같은 서버의 포럼이 아님`: 요청 대화와 같은 서버의 포럼 ID인지 확인 후 재시작. 포럼 태그 거부: 고를 태그가 둘 이상이니 필수 태그를 하나만 남기거나 관리자 전용으로 바꿈. `포럼 글을 만들었는지 알 수 없음`: 타임아웃·5xx이니 글이 생겼는지 확인(재시도 안 함) |
| DM `작업: …`에 `laneChannelId`가 필요하다는 답 | 5절에 `laneChannelId`를 넣고 재시작 |
| Public Bot을 끌 때 "기본 승인 링크" 오류 | Install Link가 Discord Provided Link임. None으로 저장한 뒤 다시 끔(1절 3단계) |
| 예전 버전의 `/…-jabbu` 슬래시 명령이 보이고 누르면 "애플리케이션이 응답하지 않았어요" | `guildIds` 서버는 기동 때 명령 목록을 10종으로 덮어써 사라집니다. 전역에 남은 것은 `PUT /applications/<APP_ID>/commands`에 본문 `[]`(헤더 `Authorization: Bot <토큰>`)로 지웁니다. 보이는 것 말고 해는 없습니다 |
