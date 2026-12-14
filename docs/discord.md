# Discord 봇 만들기

jabbu-pocket를 Discord에서도 쓰려면 Discord 봇이 하나 필요합니다. 붙여넣을 매니페스트는 없으므로 아래 순서대로 Developer Portal에서 설정하고, 고정된 초대 URL로 서버에 넣습니다. 명령은 `!status`처럼 메시지로 보냅니다. `channels.discord.guildIds`에 적은 서버에는 봇이 기동할 때 `/help`·`/preset`·`/council`·`/repair`·`/model`·`/queue`·`/status`·`/stop`·`/new`·`/restart` 10종 슬래시 명령을 자동 등록하고, 누르면 같은 `!name` 명령으로 처리합니다(나머지 명령은 `!`로만).

진행 상태: 대화 연결(DM·서버 채널·스레드, `!` 명령, 👀·진행 표시, 2000자 분할, 승인·질문·TASK 카드 버튼, 카드(embed)·파일 첨부, 재시작 중 놓친 메시지 복구, `doctor` 점검)과 운영 기능(DM 모니터, 서버 채널 스레드의 작업 레인과 그 버튼, `inject --origin discord/…`)이 들어 있어 5절의 `channels.discord` 설정을 넣으면 켜집니다. 데몬 수준 알림(게이트·한도·재시작)은 오너의 가장 최근 1:1 대화(예: Discord DM)로 가고 `!home`으로 바꿀 수 있습니다.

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

권한 정수 `309237763136`은 아래 8개의 합입니다: View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Embed Links, Attach Files. 관리자 권한이나 메시지 삭제·멤버 관리 권한은 넣지 않습니다.

## 1. Application과 봇 만들기

1. https://discord.com/developers/applications 에 오너 계정으로 로그인하고 **New Application**을 누릅니다. 이름을 넣고 약관에 동의합니다.
2. **General Information**에서 **Application ID**를 복사해 둡니다(17~20자리 숫자). 5절의 `applicationId`와 3절의 초대 URL에 씁니다. 원하면 여기서 앱 아이콘도 바꿉니다.
3. 왼쪽 **Installation** 탭에서 먼저 정리합니다. 이걸 안 하면 다음 단계에서 Public Bot을 끌 때 "비공개 애플리케이션은 기본 승인 링크를 가질 수 없어요"(Private application cannot have a default authorization link) 오류가 나고 저장되지 않습니다.
   - **Install Link**를 `Discord Provided Link`에서 **None**으로 바꿉니다. 초대는 3절의 URL로 하므로 기본 링크가 필요 없습니다.
   - **Installation Contexts**에서 **User Install**을 끄고 **Guild Install**만 둡니다.
   - **Save Changes**를 누릅니다.
4. 왼쪽 **Bot** 탭으로 갑니다.
   - **Public Bot**을 끕니다. 오너만 이 봇을 서버에 넣을 수 있게 됩니다.
   - **Requires OAuth2 Code Grant**는 끈 채로 둡니다.
   - **Privileged Gateway Intents**에서 **Message Content Intent**를 켜고 **Save Changes**를 누릅니다. 이걸 끄면 서버 채널에서 멘션 없는 글(스레드 안 답장 등)의 본문을 받지 못하고, jabbu-pocket가 이 인텐트를 요청하므로 Gateway가 닫힘 코드 4014로 연결을 끊습니다. 서버 100개 미만의 봇은 심사 없이 켤 수 있습니다.
   - **Presence Intent**, **Server Members Intent**는 켜지 않습니다(쓰지 않습니다).
   - Username과 아이콘은 여기서 바꿉니다. Username은 소문자·숫자·`_`·`.`뿐이라 한글은 못 넣습니다. 메시지 위에 한글 봇 이름을 띄우려면 5절 설정의 `displayName`을 씁니다(기동 때 봇의 글로벌 표시 이름으로 반영되어 DM·별명 없는 서버에서 보입니다. 서버에서 지은 별명이 있으면 그 별명이 우선).

## 2. 봇 토큰을 파일로

토큰은 한 번만 보입니다. 채팅·메모·셸 기록에 붙여넣지 말고 바로 파일에 넣습니다.

1. **Bot** 탭에서 **Reset Token**을 누르고(2단계 인증이 켜져 있으면 코드 입력) 나온 토큰을 복사합니다.
2. jabbu-pocket가 도는 서버의 터미널에서:

```sh
umask 077
cat > ~/.jabbu/secrets/discord-bot-token
```

3. 토큰을 붙여넣고 Enter, 이어서 Ctrl-D를 누릅니다.
4. 권한을 확인합니다. `-rw-------`이어야 합니다.

```sh
ls -l ~/.jabbu/secrets/discord-bot-token
```

토큰이 노출됐다고 생각되면 Portal에서 **Reset Token**으로 새로 받아 같은 파일을 덮어쓰고 데몬을 재시작합니다. 이전 토큰은 즉시 무효가 됩니다.

## 3. 서버에 초대하기

봇과 DM을 하려면 오너와 봇이 같은 서버에 있어야 합니다. 그래서 DM만 쓸 때도 서버 하나에 넣습니다. 오너 혼자 있는 서버를 하나 만들어 쓰는 것을 권합니다(Discord 왼쪽 **+** → 직접 만들기 → 나와 친구들을 위한 서버).

아래 URL에서 `<APP_ID>`를 1절의 Application ID로 바꿔 브라우저에서 엽니다.

```
https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=309237763136
```

서버를 고르고 권한 8개가 보이면 **승인**합니다. Portal의 **OAuth2 → URL Generator**에서 scope `bot`과 위 8개 권한을 체크해도 같은 URL이 만들어집니다.

### 권장 채널 구성 (처음 세팅할 때)

DM만 써도 동작하지만, 서버 채널과 작업 레인·알림을 함께 쓸 때는 처음부터 카테고리와 채널 역할을 나누어 두면 대화·경보·일상 보고가 섞이지 않습니다.

- **카테고리**: 봇과 직접 대화하는 작업 채널은 전용 카테고리(예: `잡부`) 아래에 모아 둡니다. 피어 봇을 추가할 때도 같은 카테고리에 봇별 채널을 나란히 둡니다.
- **역할별 채널(선택)**: 아래처럼 목적을 분리해 만들고, 4절에서 각 채널 ID를 복사해 5절 설정에 넣습니다.

| 채널 예시 | 연결할 설정 키 | 용도 | `mentionFreeChannels` |
|---|---|---|---|
| `#루트` (봇별 작업 채널) | `laneChannelId`, `mentionFreeChannels` | 일상 대화·작업 레인 스레드 | **넣음** (대화 채널만) |
| `#승인` | `escalationChannelId` | 고위험·외부 공개 승인 카드 | 넣지 않음 |
| `#alert` | `alertChannelId` | 긴급 경보·장애·턴 실패·한도 경고 전용 | 넣지 않음 |
| `#log` | `logChannelId` | `✅ 완료` 사본·시스템 일상/크론 요약 | 넣지 않음 (넣으면 기동 거부) |
| `#리포트` | `morningBrief.channel`, 모니터 `channel` | 아침 브리핑·정기 보고 | 넣지 않음 |

- **멘션 생략은 작업 채널만**: `#alert`·`#리포트`를 `mentionFreeChannels`에 넣으면 짧은 메모에도 봇이 새 스레드를 엽니다. 필요할 때만 봇을 멘션하거나 봇 글에 답장하면 됩니다.
- **외부 웹훅 분리**: 서버 상태 요약이나 크론 보고 같은 외부 웹훅 알림을 붙일 때는 **긴급 경보(`#alert`)**와 **일상 요약(`#log`)** 웹훅을 따로 만들어 두어야 경보 채널이 묻히지 않습니다.

## 4. 오너 ID와 서버 ID

1. Discord 앱 **사용자 설정 → 고급 → 개발자 모드**를 켭니다.
2. 내 프로필(이름)을 우클릭(휴대폰은 길게 누름) → **사용자 ID 복사**. 5절의 `ownerUserId`입니다. 이 사용자의 글만 명령으로 받습니다.
3. 서버 아이콘 우클릭 → **서버 ID 복사**. 5절의 `guildIds`에 넣으면 그 서버의 글만 받습니다(선택).
4. 멘션 없이 모든 글에 답할 채널이 있으면 채널 우클릭 → **채널 ID 복사**로 `mentionFreeChannels`에 넣습니다(선택).
5. DM에서 `작업: …`으로 작업 레인을 열려면 레인 스레드를 만들 서버 텍스트 채널의 ID를 같은 방법으로 복사해 `laneChannelId`에 넣습니다(선택). 봇에게 그 채널의 Create Public Threads·Send Messages in Threads 권한이 있어야 합니다.

## 5. jabbu-pocket 설정 (`channels.discord`)

홈을 만들 때 한 번에 넣습니다.

```sh
bun src/main.ts init --platform discord --owner <4절의 사용자 ID> --app-id <1절의 Application ID>
umask 077; cat > ~/.jabbu/secrets/discord-bot-token   # 2절의 봇 토큰 붙여넣고 Ctrl-D
```

서버·채널 키를 더할 때는 `~/.jabbu/config.json`의 `channels`에 직접 넣습니다.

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
      "laneChannelId": "<4절 5단계의 채널 ID>",
      "laneForumId": "<레인 글을 열 서버 포럼 채널 ID>",
      "logChannelId": "<#log로 쓸 서버 텍스트 채널 ID>",
      "escalationChannelId": "<승인 카드를 받을 서버 텍스트 채널 ID>",
      "alertChannelId": "<경보를 받을 서버 텍스트 채널 ID>",
      "displayName": "잡부"
    }
  }
}
```

- `botTokenFile`은 jabbu 홈(`~/.jabbu`) 기준 상대경로입니다. 파일이 없으면 `secret_missing`, 권한이 0600이 아니면 `secret_permissions`로 기동하지 않습니다.
- `displayName`은 선택입니다. 넣으면 기동 때 봇의 글로벌 표시 이름을 이 값으로 바꿉니다(`PATCH /users/@me`, 1~32자). DM·별명 없는 서버의 메시지 위에 이 이름이 보입니다. 바꾸기가 실패하면 경고 로그만 남고 기동은 계속됩니다.
- `laneChannelId`는 선택입니다. 없으면 DM 세션에는 `jabbu_work_start`가 없고, DM의 `작업: …`에는 이 설정이 필요하다는 답이 옵니다. 서버 채널·스레드에서 요청한 레인은 설정 없이 그 채널에 열립니다.
- `laneForumId`는 선택입니다(기본 없음, 꺼짐). 넣으면 레인을 요청 채널의 `🔄` 루트 글과 스레드 대신 이 포럼(포럼·미디어 채널)의 글(post)로 엽니다. 포럼 글 레인에는 루트 글이 없고 상태 글(⏸ 버튼)과 Outcome 카드가 글 안에 올라갑니다. 요청한 대화와 같은 서버의 포럼이어야 하며, 포럼이 아니거나 다른 서버이거나 알 수 없으면 레인 시작이 `laneForumId가 같은 서버의 포럼이 아님`으로 거부됩니다(레인 채널로 조용히 넘어가지 않습니다). 태그가 필수인 포럼은 고를 수 있는 태그(관리자 전용 moderated 태그 제외)가 정확히 하나일 때만 그 태그를 자동으로 붙이고, 둘 이상이면 추측하지 않고 태그 이름을 사유에 적어 시작을 거부합니다. 글 생성이 타임아웃·5xx로 모호하게 실패하면 재시도하지 않고 `포럼 글을 만들었는지 알 수 없음(포럼 …, 글이 생겼을 수 있음)`으로 알립니다. 모호한 실패와 부모 불일치는 포럼·제목·글 id를 로그에 남기고, 부모가 다른 글은 보관한 뒤 거부합니다. `laneChannelId`·`logChannelId`·`escalationChannelId`·`alertChannelId`와 같은 ID면 `config_invalid field=channels.discord.laneForumId`로 기동하지 않습니다. 봇에게 그 포럼의 View Channel·Send Messages(글 만들기)·Send Messages in Threads·Manage Threads(끝난 레인 글 보관)가 필요하고, 재시작해야 반영됩니다.
- `logChannelId`는 선택입니다. 넣으면 Discord 대화와 Discord 스레드의 작업 레인 답 첫 줄이 `✅ 완료`로 시작할 때 그 답의 사본이 `📒 완료 보고 사본 · <요청 위치 + 원 스레드 링크>` 머리말과 함께 이 채널에 한 번 올라갑니다. 이 채널과 그 스레드의 글은 멘션이 있어도 턴이 되지 않습니다(`inbound_dropped reason=log_channel`). `escalationChannelId`·`laneChannelId`·`mentionFreeChannels`와 같은 채널이면 `config_invalid field=channels.discord.logChannelId`로 기동하지 않습니다.
- `inlineReplyChannels`는 선택입니다(채널 ID 목록, 기본 없음). 목록의 서버 채널에서는 오너의 최상위 글에 스레드를 만들지 않고 채널 세션 하나(origin `discord/ch/<채널>`)로 받아, 답을 채널 본문에 그 글에 대한 답장(reply)으로 답니다(첫 조각이 원 글을 가리킵니다). 한 줄로 `이건 따로 빼줘`·`<작업>은 새 스레드에서 해줘`·`split this into a new thread`처럼 요청하거나 `/superstack`·`/plan` 같은 슬래시 워크플로 명령으로 시작하면 그 글에서 스레드를 열어 지금처럼 스레드 세션으로 받습니다(부정·질문·따옴표 예시·여러 줄 요청과 `/home/...` 파일 경로는 요청으로 치지 않고, `!` 명령은 명령이 먼저입니다). 본문 세션에서도 분석·스펙·수정·피어 검토·작업 레인이 필요하면 시작 시 `jabbu_open_thread` 도구로 오너 글에 스레드를 열어 개별 스레드 세션으로 넘기며, 본문 답에 피어 봇 멘션이 들어 있으면 배달 시 자동으로 오너 글 스레드 안에 묶어 올립니다. 긴 작업이 레인을 열면 레인 스레드가 생기는 것은 그대로입니다. 멘션 없이 받으려면 `mentionFreeChannels`에도 넣습니다. `logChannelId`와 같으면 `config_invalid`로 기동하지 않습니다. 본문으로 받은 글의 수정은 채널 세션으로, 스레드로 뺀 글의 수정은 그 스레드로 갑니다. 알아 둘 점:
  - 채널 세션을 모든 본문 글이 함께 씁니다. 본문에서 `!model`·`!thinking`을 바꾸면 채널 세션 설정이 바뀌고, 이후 그 채널에서 갈라지는 스레드의 기본값도 따라갑니다.
  - 본문 턴이 도는 동안 본문 명령은 채널 명령 규칙대로 막힙니다. 도는 턴에 들어온 본문 글은 DM과 같은 규칙(끼어들기·대기)을 따릅니다.
  - 본문에서 띄운 `[TASK]`의 `멈춰`는 그 TASK 스레드에서 해야 합니다.
  - 본문 답의 피어 멘션은 무응답 알림(`peer_calls`)에 쌓지 않습니다.
- `alertChannelId`는 선택입니다. 넣으면 오너 경보(게이트 열림·회복, 턴 연속 실패·멈춤, 처리 정체, 공급자 한도, 모니터 실패)가 오너 DM 대신 이 채널 최상위에 올라갑니다. 답장으로 이어 물으려면 `mentionFreeChannels`에도 넣습니다. `logChannelId`와 같으면 기동하지 않습니다.
- `awayAfter`(기본 `3h`, `10m`~`30d` 형식)와 `awayChannelIds`(서버 텍스트 채널 ID 배열, 선택, 최대 20개)는 자리비움 다이제스트용입니다. 오너가 `awayAfter` 이상 조용하다가 다시 메시지를 보내면, 그 사이의 레인·TASK·카드·게이트 요약과 `awayChannelIds` 방들의 메시지 집계(방당 최대 500건·호출 20회·30초)가 알림 대상에 한 번 올라갑니다. 두 키는 데몬 재시작 때 반영됩니다. 방을 읽으려면 봇이 그 채널을 보고 메시지 기록을 읽을 수 있어야 합니다(Read Message History).
- `escalationChannelId`는 선택입니다. 넣으면 Discord 대화에서 올린 승인 카드가 이 채널에 뜹니다(Discord 오너 멘션, `요청 위치` 링크). 요청한 대화에 스레드가 있으면 그곳에 버튼 달린 사본 카드가 뜨고, 카드 스레드에 단 답글도 카드를 결정합니다. 없으면 지금처럼 요청한 대화에 카드가 뜹니다.
- 지정한 채널(`laneChannelId`·`logChannelId`·`escalationChannelId`·`alertChannelId`) 모두 봇이 보고 글을 쓸 수 있어야 합니다(View Channel·Send Messages). `channels.discord`의 이 채널 지정 키들은 재시작해야 반영됩니다.
- 서버 채널에서 멘션 없이 대화하려면 그 채널 ID를 `mentionFreeChannels`에 넣습니다. `requireMention: false`만으로는 채널 본문의 새 글을 멘션 없이 받지 않습니다. 이 값은 봇이 이미 아는 스레드에서 멘션을 요구할지만 정합니다(false면 어느 채널의 스레드든 멘션 없이, true면 `mentionFreeChannels` 채널의 스레드만 멘션 없이).
- `guildIds`·`mentionFreeChannels`·`requireMention`은 선택입니다. `guildIds`를 비우면 봇이 들어간 모든 서버의 글을 받습니다(오너 글만 처리하는 건 같습니다). 이 세 키는 바꾼 뒤 `reload`로 다음 메시지부터 바로 반영됩니다.
- `channels`는 재시작이 필요한 키입니다. `reload`로는 위 세 접속 정책 키(`guildIds`·`mentionFreeChannels`·`requireMention`)만 바로 반영되고, 그 밖 값(토큰 파일·서버 채널 지정·`peerBots` 등)은 재시작해야 반영됩니다.

반영과 확인:

```sh
cd ~/opt/jabbu
bun src/main.ts doctor          # ok discord … 줄이 나와야 함
bun src/main.ts apply --detach  # 재시작
```

## 6. 동작 확인

- 봇과의 DM에 아무 질문 → 👀 반응 → 진행 표시 → 답 → ✅.
- 질문을 보내자마자 "입력 중…" 표시가 뜨고, 첫 답이 오거나 턴이 끝나면(길어도 5분 30초 뒤) 꺼집니다.
- `!status`가 답합니다.
- `!model`·`!thinking`·`!fast`·`!usage-reset`을 인자 없이 보내면 드롭다운(SelectMenu) 피커 카드가 올라오고, 선택 뒤 `확인` 버튼으로 적용됩니다. 코드블록 밖의 마크다운 표는 모바일 가독성을 위해 행별 stacked Markdown으로 변환되어 올라옵니다.
- 서버 채널에서 봇을 멘션 → 스레드가 생기고 답이 스레드에 옵니다(`inlineReplyChannels`의 채널은 스레드 없이 본문 답장). 일반 대화 스레드는 턴이 돌 때 `[working]`, 끝나면 `[done]` 상태 단어가 스레드 이름 앞에 붙으며 같은 스레드에 멘션 없이 답해도 이어집니다.
- 봇 글에 Discord "답장"을 달면 멘션이 없어도 봇이 받고, 답장 대상 글의 앞부분을 참고합니다. 답장하면서 피어 봇만 멘션하면 피어 몫입니다.
- 오너가 보낸 글을 30분 안에 고치면 고친 글이 `[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]` 표지 줄과 함께 새 입력으로 한 번 들어갑니다. 명령(`!…`)으로 고친 글, 봇이 받지 않았던 글, 30분이 지난 수정은 무시합니다.
- 서버 멤버 목록에서 봇이 온라인(초록불)으로 보입니다.
- 승인이 필요한 일을 시키면 버튼 카드가 오고, 누르면 결과 줄로 바뀝니다.
- DM에서 `1분 뒤에 물 마시라고 알려줘` → 모니터가 등록되고(`모니터 목록 보여줘`에 보임) 1분 뒤 결과가 그 DM에 새 글로 옵니다.
- DM에서 `작업: 테스트 @/home/<user>/work/<repo>` → `laneChannelId` 채널에 `🔄 테스트` 루트와 레인 스레드가 생기고 DM에 그 스레드 링크가 옵니다. 스레드 안 ⏸ 버튼·`멈춰`·`계속`이 동작하고, 끝나면 머지·폐기 카드가 옵니다.
- `laneForumId`를 넣은 뒤 `작업: …`을 요청하면 그 포럼에 레인 이름의 글이 생기고 상태 글이 글 안에 올라옵니다(`🔄` 루트 없음). 착지가 끝나면(머지·폐기) 글이 보관됩니다.
- 레인 스레드 안에서 `작업: 다음 @/home/<user>/work/<repo>` → 쓴 스레드에 시작 답이 오고, 같은 채널에 새 레인 스레드(`🔄 다음`)가 생깁니다. 쓴 레인은 그 줄을 받지 않고 그대로 있습니다(닫힌 레인의 스레드에서도 같습니다).
- `bun src/main.ts inject --origin discord/dm/<DM 채널 ID> --as-owner --text '안녕'` → DM에 `🧪 inject` 마커와 답이 옵니다.
- 데몬을 재시작하는 동안 DM을 보내 두면, 다시 뜬 뒤 그 DM에 답합니다.

## 7. 피어 봇(두 번째 jabbu-pocket)

[피어 봇](guide.md#피어-봇) 규칙으로, 같은 서버의 다른 jabbu-pocket(예: 검토를 맡은 설치본)와 서로 멘션해 요청·답을 주고받을 수 있습니다. 선택 기능이며 오너 권한은 주지 않습니다.

1. 피어용 앱을 1~3절대로 **따로** 만들고 같은 서버에 초대합니다(봇마다 토큰과 Application이 다릅니다).
2. 두 봇의 사용자 ID를 4절 방법(봇 이름 우클릭 → ID 복사)으로 얻습니다.
3. 양쪽 홈의 `channels.discord`에 서로의 봇 사용자 ID를 넣습니다. 이 봇 설정에는 상대 봇을, 상대 설정에는 이 봇을 적습니다.

```json
"discord": {
  "…": "5절의 키들",
  "peerBots": [{ "userId": "<상대 봇 사용자 ID>", "name": "떡" }]
}
```

- `userId`는 snowflake(숫자 17~20자리)이고 오너 ID는 안 됩니다. `name`은 1~32자입니다. 프롬프트에 `이 대화의 피어 봇: 떡 = <@…>` 줄로 들어가 봇이 상대를 멘션할 수 있습니다.
- 서버 채널·스레드에서만 동작합니다. Discord DM은 1:1이라 피어 글을 받지 않습니다(`peer_dm`).
- 피어 글은 이 봇 멘션(`<@봇 ID>`·`<@!봇 ID>`)이 있어야 받습니다. `mentionFreeChannels`·`requireMention`과 무관합니다. 명령·첨부·승인 카드 답장으로 쓰이지 않습니다.
- 채널 최상위 피어 글은 받아들여진 뒤에만 스레드를 엽니다. 상한에 걸리거나 레인 스레드라 버린 글에는 스레드가 생기지 않습니다.
- 스레드당 왕복 상한은 최상위 `peerHopLimit`(기본 30분에 3번)을 씁니다. 넘으면 한 번만 "피어 대화 상한에 닿았습니다…" 안내가 붙습니다.
- 답에 든 피어 멘션은 알림이 갑니다(오너·`peerBots`만, @everyone·역할·그 밖의 사용자는 알림 없음).
- 피어 무응답 알림: 스레드에서 피어를 멘션한 봇 글이 발송된 뒤 최상위 `peerSilenceAlert.minutes`(기본 10분, 0이면 끔) 안에 그 피어가 그 스레드에 아무 글도 안 쓰면(봇 멘션 없는 글·상한으로 버린 글도 답으로 칩니다) 오너를 멘션해 스레드·피어마다 한 번 알립니다. 채널 최상위·DM·#log·게시판 글과 실패 안내는 호출로 치지 않습니다.
- 재시작 중 놓친 피어 글은 백필이 피어 경로로 다시 받습니다.
- `channels`라서 바꾸면 재시작(`apply --detach`)이 필요합니다.

## 문제가 생기면

| 증상 | 원인과 조치 |
|---|---|
| 로그에 Gateway 닫힘 `4004` | 토큰이 틀렸거나 리셋됨. 2절로 새 토큰을 넣고 재시작 |
| 로그에 Gateway 닫힘 `4014` | Message Content Intent가 꺼져 있음. 1절 4단계 |
| DM을 보낼 수 없다고 나옴 | 봇과 같은 서버에 있지 않음. 3절 초대 |
| 서버 채널에서 반응 없음 | 봇을 멘션하지 않았거나, `guildIds`에 그 서버가 없거나, 채널 권한에서 봇의 View Channels가 막힘 |
| 스레드를 못 만듦 | 그 채널에서 봇의 Create Public Threads·Send Messages in Threads 권한이 꺼짐 |
| 작업 레인 루트가 `❌ 제목`으로 바뀜 | 레인 채널에서 스레드를 못 만듦(위와 같은 권한). 권한을 켜고 다시 요청 |
| 레인 시작이 `laneForumId가 같은 서버의 포럼이 아님`으로 거부됨 | `laneForumId`가 요청 대화와 같은 서버의 포럼·미디어 채널 ID인지 확인하고 재시작 |
| 레인 시작이 포럼 태그 때문에 거부됨 | 태그 필수 포럼에서 고를 수 있는 태그가 둘 이상. 포럼의 필수 태그를 하나만 남기거나 관리자 전용으로 바꿈 |
| 레인 시작이 `포럼 글을 만들었는지 알 수 없음`으로 거부됨 | 글 생성이 타임아웃·5xx. 포럼에 글이 이미 생겼는지 확인(재시도하지 않음) |
| DM `작업: …`에 `laneChannelId`가 필요하다는 답 | 5절에 `laneChannelId`를 넣고 재시작 |
| Public Bot을 끌 때 "기본 승인 링크" 오류 | Installation 탭 Install Link가 Discord Provided Link임. None으로 바꾸고 저장한 뒤 다시 끔(1절 3단계) |
| 예전 버전이 등록한 `/…-jabbu` 슬래시 명령이 아직 보이고 누르면 "애플리케이션이 응답하지 않았어요"가 뜸 | `guildIds`의 서버는 봇이 기동할 때 그 서버 명령 목록을 10종으로 덮어써 예전 명령이 사라집니다. 전역에 남은 명령은 봇 토큰으로 빈 목록을 덮어써 지웁니다: `PUT /applications/<APP_ID>/commands`에 본문 `[]`(헤더 `Authorization: Bot <토큰>`). 쓰지 않는 명령이 보이는 것 외에 해는 없습니다 |
