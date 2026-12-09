# jabbu-pocket 설계 코어

[← README](../README.md) · [사용 설명서](guide.md) · [기여 안내](../CONTRIBUTING.md)

이 문서는 jabbu-pocket의 **설계 뼈대**다. PR이 수십 개 붙어도 바뀌지 않아야 하는 결정만 적는다. 동작 설명은 [사용 설명서](guide.md)에, 화면 지도는 [기능 지도](feature-map.md)에, 성능 재는 법은 [성능 측정](measurements.md)에 있다.

읽는 법은 네 줄이다.

1. **리뷰의 근거로 쓴다.** 이 문서의 한 줄과 어긋나는 PR은 그 줄을 같은 PR에서 고치거나(§13), 받지 않는다. 문서에 없는 취향은 거절 사유가 아니다.
2. **기계가 먼저 본다.** 불변식·계층 규칙·보호 구역·예산은 `bun run check`가 코드와 대조한다(§12). "게이트 없음"이라고 적힌 줄만 리뷰어가 직접 본다.
3. **어긋나면 코드와 게이트가 기준이다.** 이 문서가 틀렸으면 같은 PR에서 문서를 고친다. 예외는 '착지 전' 표시가 붙은 줄이다. 그 줄은 이미 정한 규칙이고 코드가 아직 따르지 않는다. 그 수는 §8의 `pending-landings` 예산으로 세고, 코드를 맞추는 PR이 표시를 지우고 예산을 내린다.
4. **번호로 가리킨다.** 불변식은 `I<번호>`, 결정은 `D<번호>`로 PR 본문·코드 주석·리뷰에서 인용한다. 번호는 이어 붙이고 다시 쓰지 않는다.

## 0. 품질 목표

jabbu-pocket가 지키려는 것은 네 가지다. 각각은 말이 아니라 숫자와 규칙으로 내려간다. 넷은 §3의 불변식 안에서만 겨룬다. 불변식을 깨서 빨라지거나 싸지는 변경은 받지 않는다. 넷끼리 부딪히면 **말 잘 알아먹는다 > 쓸데없는 토큰 소모 없다 > 빠르다 > 편하다(개수)** 순으로 고른다(D18). 맥락을 지키는 쪽이 토큰보다 먼저고, 토큰이 지연보다 먼저다.

| 목표 | 뜻 | 내려가는 곳 |
| --- | --- | --- |
| **빠르다** | 오너 글이 omp에 닿기까지, 명령 한 줄이 뜨기까지, 데몬이 쉬는 동안 쓰는 자원이 작다 | §8 지연·자원 예산 |
| **편하다** | 설치 단계, 알아야 할 명령·설정 키, 오너에게 묻는 횟수가 늘지 않는다. 실패하면 스스로 복구하고, 못 하면 한 번만 알린다 | §8 표면 예산, I1·I2·I17·I18·I22 |
| **말 잘 알아먹는다** | 오너의 짧은 글에 그 대화의 맥락(스레드·자리·지난 대화)이 정해진 순서와 상한으로 붙는다. 같은 규칙을 두 곳에서 다르게 말하지 않는다 | §1.3 입력 계보, I25·I26 |
| **쓸데없는 토큰 소모 없다** | 모델 없이 끝낼 일은 코드가 끝낸다. 프롬프트에 붙는 글은 상한이 있고, 캐시를 깨는 변동 값은 맨 끝에만 둔다 | §8 토큰 예산, I25·I26·I27 |

## 1. 한 줄 요약

오너 한 명의 채팅 메시지를 **장부(SQLite)에 먼저 적고**, 대화(origin)마다 하나뿐인 **직렬 액터(`OriginMailbox`)** 가 그 행을 omp 자식 프로세스의 턴으로 넘기고, 답을 다시 **전달 장부(deliveries)** 에 적은 뒤 채널 어댑터의 **펌프**가 플랫폼에 보낸다. 모든 상태 변화는 장부 전이로 남으므로 재시작·충돌 뒤에도 같은 장부에서 이어 간다.

```
Discord ──▶ channel adapter ──▶ CoreSink(daemon-sink) ──▶ store: inbound(pending)
                                                            │
                                     OriginRouter ──▶ OriginMailbox(origin 하나에 하나, 직렬)
                                                            │ sending(write-ahead) → prompt/steer
                                                            ▼
                                                    OmpSessionDriver ──▶ omp --mode rpc (stdio)
                                                            │ final
                                                            ▼
                     store: deliveries(pending) ◀── answered
                            │
                            ▼
                channel pump(claim → send → confirm/fail/defer) ──▶ Discord
```

### 1.1 시스템 경계

- **안:** 데몬 한 개(홈마다 하나), 그 데몬이 띄우는 omp·agy·gjc 자식, 장부 `jabbu.db`, 세션 디렉터리, 루프백 현황판, 같은 유닉스 사용자로 도는 `jabbu-pocket` 명령.
- **밖:** Discord(와 선택한 웹 대화), 모델 공급자(omp가 부른다. jabbu는 공급자 API를 직접 부르지 않는다), 위임을 받는 원격 호스트(ssh), GitHub(`gh`), 오너의 위키 클라이언트.
- jabbu는 omp 위에 얹는 **운영 계층**이다. 에이전트의 추론·도구 실행·압축·모델 폴백은 omp의 일이고, jabbu는 그 결과를 장부로 받아 전달·승인·위임·감시를 한다.

### 1.2 신뢰 경계

경계를 넘는 입력은 넘는 자리에서 한 번 검사한다. 안쪽 코드는 그 검사를 다시 하지 않고, 경계를 우회하는 길을 새로 만들지 않는다.

| 경계 | 믿는 것 | 믿지 않는 것 | 지키는 곳 |
| --- | --- | --- | --- |
| 사람 → 채널 | 설정한 오너 한 명의 사용자 ID | 다른 사용자의 글·버튼·파일. 피어 봇(`channels.discord.peerBots`)의 글은 받되 명령·끼어들기로 치지 않고 도구를 줄인다 | `src/core/normalize.ts`(`isOwner`), `src/discord/adapter.ts`, `src/daemon/daemon-host-tools.ts`(`peerTouched`) |
| 채널 → 데몬 | 어댑터 계약(`ChannelAdapter`·`ChannelPort`)으로 정규화된 행 | 인용·전달·첨부 속 글(지시로 읽지 않게 울타리와 경고를 붙인다), 같은 메시지 id의 재전송 | `src/core/normalize.ts`(`wrapQuoted`), `src/safety/injection.ts`, `src/store/db.ts`(`recordInbound`) |
| 데몬 → omp 자식 | 공개 stdio RPC 프레임 | omp 내부 구현(import하지 않는다). 자식은 데몬과 같은 유닉스 사용자라 OS 권한으로는 격리되지 않는다 | `src/omp/rpc-client.ts`, `src/omp/env.ts`(`buildChildEnv`: 자식 환경에서 예약 접두 변수 제거), `src/safety/prompt.ts`(바닥글) |
| omp 자식 → 데몬 | 호스트 도구 호출(`HostToolDef`)뿐 | 도구 인자(비밀 경로·위험 명령·피어가 건드린 대화). 되돌릴 수 없는 일은 승인 카드로 오너에게 돌린다 | `src/safety/host-tools.ts`, `src/safety/approval.ts`, `src/safety/forbidden-paths.ts` |
| agy 자식 → 데몬(로컬 MCP) | `127.0.0.1` 루프백 + origin별 1회용 Bearer 토큰 | 비-루프백 `Host` 머리말, cross-site 요청, 도구 인자(`hostToolsFor` 가드 그대로 통과) | `src/daemon/host-mcp-server.ts`, `src/dashboard/host-guard.ts` |
| gjc 자식 → 데몬(로컬 MCP) | agy와 같다: `127.0.0.1` 루프백 + origin별 1회용 Bearer 토큰(세션 생성 본문 `mcpServers`로 전달, 자식 정지 시 폐기) | agy와 같다 | `src/daemon/host-mcp-server.ts`, `src/omp/gjc-binding.ts` |
| 데몬 → 공유 gjc 브로커 | `gjc sdk session ...` CLI(요청 본문은 stdin)와 세션별 `gjc sdk serve --stdio` 릴레이(자식 환경에서 `JABBU_*`·`SLACK_*`·`GAJAEWAY_HOME` 제거) | 브로커·데몬 프로세스 종료(`session-host-internal`만 종료), 메시지 문구로 오류 분류, 멈춘 세션의 되살림(gjc가 거부: 세션은 드라이버 수명) | `src/omp/gjc-broker.ts`, `src/omp/gjc-contract.ts` |
| 로컬 프로세스 → 데몬 | 같은 사용자의 `0600` 유닉스 소켓 | 루프백 밖의 HTTP, 허용하지 않은 `Host` 머리말, 인증·CSRF 없는 웹 쓰기 | `src/daemon/ipc.ts`, `src/dashboard/host-guard.ts`, `src/web/auth.ts` |
| 데몬 → Discord 포럼 | 오너가 설정한 `channels.discord.laneForumId`가 요청 대화와 같은 서버의 포럼 | 다른 서버·포럼 아닌 채널(조용히 레인 채널로 넘어가지 않고 거부), 태그를 추측해 붙이는 일, 모호하게 실패한 글 생성의 재시도. 새 REST 쓰기 길 `POST /channels/{forum}/threads`는 멘션을 달지 않고, 선택 메서드 `ChannelPort.openForumThread`는 redacting 래퍼가 이름·시작 글을 마스킹한 뒤 넘긴다 | `src/discord/forum-post.ts`, `src/discord/forum-tags.ts`, `src/config-lane-forum.ts`, `src/channel/registry.ts` |
| 데몬 → 원격 호스트 | 오너가 설정한 `dispatchHosts`의 ssh 대상 | 원격이 돌려준 글(로컬 워커 결과와 같은 증거 판정을 거친다). | `src/tasks/ssh-omp-runtime.ts`, `src/config-dispatch-hosts.ts` |
| 비공개 → 공개 | 누출 검사를 통과한 diff | 토큰·개인 경로·denylist 낱말이 든 변경, 로그·DB·채팅으로 나가는 비밀 원문 | `src/release/leak-check.ts`, `src/redact.ts`, `src/safety/secret-index.ts` |

### 1.3 입력 계보

오너 글 하나가 모델에 닿을 때 붙는 조각과 그 순서는 고정이다. 새 조각을 넣으려면 이 표에 행과 상한을 같이 넣는다(I26).

| 어디 | 조각(순서대로) | 언제 | 상한 | 만드는 곳 |
| --- | --- | --- | --- | --- |
| 시스템 프롬프트(자식을 띄울 때 한 번) | 정적 바닥글 | 자식마다. 캐시가 살아 있으면 정적 바닥글·오너 문서는 앞서 쓴 본을 그대로 쓴다. 동적 바닥글에는 대화 종류에 따라 달라지는 줄만 들어간다(본문 채널, 레인 채널 없음, 온보딩, 피어). 스레드·시각마다 달라지는 값은 여기에 넣지 않는다(I25) | 고정 문구 | `src/safety/floors-text.ts`, `src/safety/prompt.ts`(`spawnSystemPrompt`) |
| 시스템 프롬프트(자식을 띄울 때 한 번) | 오너 문서(soul·owner·컨텍스트맵·persona) | 위 행과 같다 | `OWNER_DOCS_MAX_BYTES` | `src/safety/prompt-files.ts` |
| 시스템 프롬프트(자식을 띄울 때 한 번) | 동적 바닥글(`## 이 대화`) | 위 행과 같다 | 상한 없음 | `src/safety/prompt.ts`(`FloorsDynamicLine`) |
| 도구 정의 | 대화 종류에 맞는 호스트 도구 스키마 | 자식 수명 동안 고정 | 상한 없음 | `src/daemon/daemon-host-tools.ts`(`hostToolsFor`) |
| 턴 글(새 턴) | `[inject 대상]` 줄(Discord 대화만. 이 대화·스레드로 글을 끼워 넣을 때 쓸 주소) | 조각마다 조건이 다르다. `[현재 요청]` 표지는 앞에 조각이 하나라도 붙을 때만 넣는다. 끼어든 글(steer)에는 `[inject 대상]` 줄, "앞의 답을 보기 전에 쓴 글" 안내, 스레드 맥락만 붙고 회상·자리·게시판 블록은 붙지 않는다. `/`로 시작하는 글에는 앞에 아무것도 붙이지 않는다(omp가 명령으로 읽어야 한다) | 고정 문구 | `src/safety/inject-target.ts` |
| 턴 글(새 턴) | 피어 안내 | 피어 봇 글이 들어온 뒤의 첫 턴 | 고정 문구 | `src/safety/prompt.ts`(`peerTouchedTurnNotice`) |
| 턴 글(새 턴) | 세션 맥락(새 세션·회전·콜드 재개의 첫 글만) | 위 행과 같다 | `ROTATION_BLOCK_MAX_CHARS` | `src/core/mailbox-cold-resume.ts` |
| 턴 글(새 턴) | 플랫폼 스레드 맥락 | 위 행과 같다 | `MAX_THREAD_ROOT_CHARS`·`MAX_THREAD_ANSWERS` | `src/core/mailbox-thread-context.ts` |
| 턴 글(새 턴) | 자리·용도 | 위 행과 같다 | `TOPIC_MAX`·`PLACE_NAME_MAX` | `src/core/mailbox-thread-context.ts` |
| 턴 글(새 턴) | 회상 블록 | 위 행과 같다 | `MAX_BLOCK_BYTES` | `src/core/recall.ts` |
| 턴 글(새 턴) | 게시판 새 글 | 위 행과 같다 | `BOARD_NOTICE_POSTS`·`BOARD_NOTICE_POST_CHARS` | `src/lanes/board-notice.ts` |
| 턴 글(새 턴) | `[현재 요청]` + 오너 원문(답장 대상·인용·첨부 경로 포함) | 위 행과 같다 | 상한 없음 | `src/core/mailbox.ts`, `src/core/turn-prompt-guard.ts` |

맥락은 origin 단위로 이어진다. origin 키는 `플랫폼/종류/대화[/t/스레드]`이고(`src/core/origin-key.ts`), origin마다 세션 디렉터리와 epoch가 하나다(`src/core/origin.ts`). 새 세션이 되는 길은 정해져 있다: `!new`, `!resume`, 식은 캐시 위의 큰 대화를 여는 콜드 재개 회전(`coldResumeRotateTokens`), 세션 파일 크기 회전, 모니터 발사(`src/core/mailbox-cold-resume.ts`). 재시작과 모델 전환은 세션을 바꾸지 않는다.

일을 어디서 할지는 두 군데서만 정한다. **코드가 정하는 것:** 채팅 명령(`src/core/types.ts`의 `parseCommand`), `작업:` 첫 줄(`src/lanes/trigger-format.ts`), 레인·`[TASK]` 스레드의 `멈춰`·`계속`. **모델이 정하는 것:** `jabbu_work_start`(작업 레인)와 `jabbu_dispatch`(단발·`[TASK]`·원격 호스트). 모델이 정하는 갈림길의 기준 문장은 한 곳에만 둔다(I26).

긴 일의 기본 길은 `[TASK]` 위임이다(D13). 작업 레인은 오너가 `작업:`으로 직접 열 때와 그 일이 스레드를 따로 가져야 할 때만 쓴다. 다른 저장소의 구현도 `[TASK]`로 보낸다(대상 저장소를 `taskSpec.repo`에 적는다. `[TASK]`도 자기 worktree·브랜치에서 돌고 PR로 착지한다). 레인만 가진 기능이 필요한 일은 레인으로 간다. 지금은 결과를 바깥 저장소의 PR로 내보내는 일(`externalPr`)이 그렇다. 이 기준 문장은 `jabbu_dispatch` 도구 설명 한 곳에만 두고, 바닥글과 `jabbu_work_start` 설명에는 같은 기준을 적지 않는다.

### 1.4 용어

이 문서와 코드가 같은 뜻으로 쓰는 낱말이다. 새 낱말을 만들기 전에 여기 있는지 본다.

| 낱말 | 뜻 |
| --- | --- |
| 홈 | 봇 하나의 상태 디렉터리. 설정·장부·세션·비밀이 여기 있고 데몬 하나가 주인이다 |
| 장부 | 홈의 `jabbu.db`. 받은 글(inbound)·보낼 답(deliveries)·승인·작업·모니터의 상태가 행으로 남는다 |
| origin | 대화 하나. 키는 `플랫폼/종류/대화[/t/스레드]`. 세션·순서·턴의 단위다 |
| epoch | 한 origin의 세션 세대. `!new` 같은 사건으로 오르고, 옛 세대의 답은 버린다 |
| 턴 | omp 자식에 글 하나를 넣고 최종 답을 받기까지 |
| 끼어들기(steer) | 도는 턴에 오너 글을 넣는 것 |
| 자율 행 | 오너의 말 없이 봇이 스스로 여는 inbound 행: 피어 봇의 글, 모니터·`[TASK]` 대화의 행, 레인의 자동 지시, `[자동 후속]`으로 시작하는 끼워 넣은 글(`src/core/mailbox-types.ts`의 `isAutonomousRow`) |
| 끼워 넣은 글 | `jabbu-pocket inject`로 대화에 넣은 글. 오너 글과 같은 길로 들어온다: 그 대화의 턴이 돌고 있으면 그 턴에 합류하고(끼어들기), 없으면 턴 하나를 연다. 백그라운드 일이 끝났을 때 넣는 `[자동 후속]`으로 시작하는 글은 봇이 스스로 연 일이라 자율 행이고, 오너가 손으로 넣은 그 밖의 글은 오너 글로 친다 |
| 바닥글 | jabbu가 omp 시스템 프롬프트 뒤에 붙이는 규칙 글(`--append-system-prompt`) |
| 호스트 도구 | 데몬이 omp 자식에게 내주는 `jabbu_` 도구 |
| 작업 레인 | 스레드 하나 + 자기 worktree·브랜치에서 도는 omp 세션 |
| `[TASK]` | 수락기준과 증거로 완료를 판정하는 위임 작업. 워커가 따로 돈다 |
| 착지 | 레인·`[TASK]`의 변경을 기준 브랜치에 넣는 일(PR → 검사 → 머지) |
| 동결 | 자율 행(끼워 넣은 `[자동 후속]` 글 포함)·원격 위임·자동 착지를 멈추는 스위치. 오너의 대화는 멈추지 않는다 |
| 피어 | 같은 서버의 다른 봇. 사람(오너)이 아니다 |

## 2. 모듈 지도

| 디렉터리 | 맡는 일 | 들어가는 곳 |
| --- | --- | --- |
| `src/main.ts`, `src/cli/` | 명령줄 진입점. 명령 모듈은 그 명령을 실행할 때 읽는다(§8 콜드 스타트). 사용법 줄은 잎 모듈 `usage.ts`에만 있어서 도움말이 명령 모듈을 읽지 않는다 | `src/cli/index.ts`, `help.ts`, `usage.ts` |
| `src/daemon/` | 배선: store·라우터·어댑터·유닉스 소켓·타이머를 묶고, 시작 시 복구·종료 시 drain. 대화별 호스트 도구 선택, 드라이버 팩토리 | `daemon.ts`, `recovery.ts`, `daemon-sink.ts`, `daemon-host-tools.ts`, `bot-driver.ts` |
| `src/core/` | 대화 하나의 직렬 액터(`OriginMailbox`)와 origin 라우팅, 채팅 명령, 세션 epoch, 턴 글 조립, 회상, 자식 프로세스 트리 종료, 공용 파일 감시 | `mailbox.ts`, `origin.ts`, `mailbox-sending.ts`, `recall.ts`, `terminate-tree.ts`, `file-watch.ts` |
| `src/omp/` | omp·agy·gjc 자식과의 경계. omp 패키지를 import하지 않고 공개 stdio RPC만 말한다 | `driver.ts`(`OmpSessionDriver`), `rpc-client.ts`, `rpc-child.ts`(자식 프로세스·종료 보고), `rpc-driver.ts`, `agy-driver.ts`, `agy-fallback-driver.ts` |
| `src/channel/` | 플랫폼과 무관한 어댑터 계약과 공용 전달 펌프 | `adapter.ts`(`ChannelAdapter`), `port.ts`(`ChannelPort`), `types.ts`(`CoreSink`), `pump.ts` |
| `src/discord/` | Discord 어댑터(게이트웨이·REST·카드·백필), 포럼 글 레인(포럼 판정·태그 선택·글 열기) | `adapter.ts`, `forum-post.ts`, `forum-tags.ts` |
| `src/store/` | 장부: 스키마, 상태 전이, 행 읽기·쓰기 | `db.ts`, `transitions.ts`, `schema-version.ts` |
| `src/safety/` | 승인·질문 카드, 호스트 도구, 비밀 색인, 인젝션 경고, 바닥글, 업로드 금지 경로 | `approval.ts`, `host-tools.ts`, `forbidden-paths.ts`, `prompt.ts` |
| `src/redact.ts` | 비밀 마스킹(로그·DB·전송 전부) | — |
| `src/atomic-write.ts` | 상태 파일의 임시 파일+rename 쓰기(기반) | — |
| `src/tasks/`, `src/lanes/`, `src/dispatch/`, `src/flow/` | 작업 위임: `[TASK]` 상태 문서·스윕·착지, 작업 레인(worktree·PR 착지), `jabbu_dispatch`, 원격 호스트 위임, `!council` 협의 | `sweeper.ts`, `manager.ts`, `tool.ts`, `host-picker.ts`, `ssh-omp-runtime.ts`, `council.ts` |
| `src/monitors/` | cron·at·script 트리거 모니터 | `scheduler.ts`, `spec.ts` |
| `src/pr/` | GitHub PR 자동 인테이크 상태머신(queued→reviewing→fixing→ready_to_merge→merged\|blocked\|skipped): 순수 전이·대상 선별·비신뢰 텍스트 세탁·스윕 러너 | `intake-state.ts`, `intake-order.ts`, `intake-runner.ts` |
| `src/turn/` | 턴마다 코어가 부르는 계산: 비용 상한·턴 상한·캐시 감시·시작 여유·사용량 읽기·턴 머리 기록 | `cost-cap.ts`, `turn-cap.ts`, `cache-monitor.ts`, `start-capacity.ts`, `usage.ts`, `turn-heads.ts` |
| `src/ops/` | 운영 명령: apply·백업·복구·gc·건강 게이트·동결·쿼터 게이트 | `apply.ts`, `gates.ts`, `freeze.ts`, `quota-gate.ts` |
| `src/dashboard/` | 루프백 전용 **읽기 전용** 현황판(`channels.web`을 켜면 인증된 웹 대화 라우트를 같이 올린다) | `server.ts`, `snapshot.ts` |
| `src/web/` | 접근 토큰·CSRF 보호 뒤의 오너 전용 웹 대화 | `adapter.ts`, `auth.ts`, `routes.ts` |
| `src/review/`, `src/wiki/` | 스킬 리뷰·개선 후보, 위키 노트 outbox | — |
| `src/onboarding/` | 첫 실행 온보딩 상태와 그동안의 쓰기 도구 가드 | `state.ts`, `guard.ts`, `tools.ts` |
| `src/brief/` | 모델 턴 없이 만드는 아침 브리핑 | `away.ts`, `collect.ts`, `render.ts` |
| `src/release/` | 공개로 나가는 변경의 누출 검사 | `leak-check.ts` |
| `src/config*.ts` | 설정 읽기·검증·옛 키 거부 | `config.ts`, `config-validate.ts`, `config-root-keys.ts`, `config-lane-forum.ts` |
| `src/dev/`, `scripts/` | 저장소 게이트(§12) | `check-loc.ts`, `check-layers.ts`, `check-patterns.ts`, `test-sleeps.ts`, `check-doc-drift.ts`, `scripts/tla-covered.ts` |

### 2.1 계층과 의존 방향

import는 아래 그림의 아래쪽으로만 향한다. 위쪽이 필요하면 공용 타입·순수 함수를 아래로 내리거나, 아래쪽이 인터페이스를 선언하고 위쪽이 주입한다.

```
진입     main.ts · cli
배선     daemon
표면     discord · web · dashboard
작업     monitors · dispatch · tasks · lanes · flow · review · wiki · ops · onboarding · brief · pr
코어     store · channel · omp · safety · core · turn
기반     src 바로 아래 파일(config · log · redact · time · atomic-write) · release
   (dev는 어느 런타임 층도 import하지 않는다)
```

`ops`는 작업 줄에 둔다. 운영 명령(apply·백업·복구·게이트)만 남았고, 코어가 부르는 계산은 `turn`(코어 줄), 원자적 파일 쓰기는 `atomic-write`(기반 줄)로 갈랐다. `ops`가 위로 import하는 `daemon`·`cli`는 없다(잠금·하트비트·부팅 백업 같은 공용 조각은 기반 줄과 `ops`로 내렸다).

`src/dev/check-layers.ts`가 **막는** 것은 아래 표가 전부다. 표는 위 그림에서 계산한다(`LAYER_ROWS`): 각 층은 자기보다 위 층을 모두 import할 수 없다. 같은 줄 안의 계층끼리는 규칙이 없고, 표면 줄의 `discord`→`web`·`dashboard`와 `web`→`discord`만 따로 막는다. `src/main.ts`는 진입층 `main`이다. 층 번호가 없는 디렉터리에 파일이 생기면 검사가 실패한다. 이 표는 그 파일의 `FORBIDDEN_LAYERS`와 같아야 한다(게이트: `src/dev/check-doc-drift-skeleton.ts`).

| 계층 | import하면 안 되는 계층 |
| --- | --- |
| `main` | (없음) |
| `cli` | (없음) |
| `daemon` | `main` `cli` |
| `discord` | `main` `cli` `daemon` `web` `dashboard` |
| `web` | `main` `cli` `daemon` `discord` |
| `dashboard` | `main` `cli` `daemon` |
| `monitors` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `dispatch` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `tasks` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `lanes` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `flow` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `review` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `wiki` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `ops` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `onboarding` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `brief` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `pr` | `main` `cli` `daemon` `discord` `web` `dashboard` |
| `store` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `channel` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `omp` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `safety` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `core` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `turn` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` |
| `(root)` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` `store` `channel` `omp` `safety` `core` `turn` |
| `release` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` `store` `channel` `omp` `safety` `core` `turn` |
| `dev` | `main` `cli` `daemon` `discord` `web` `dashboard` `monitors` `dispatch` `tasks` `lanes` `flow` `review` `wiki` `ops` `onboarding` `brief` `pr` `store` `channel` `omp` `safety` `core` `turn` `(root)` `release` |

같은 검사가 omp 패키지 import(I7)도 막는다. 표가 막는 역참조의 기준선 `src/dev/layer-baseline.json`은 비었고 줄어들기만 한다(건수는 §8의 `layer-baseline` 행이 센다). `store/db.ts`는 위층 장부를 import하지 않는다: `src/monitors/store-ledgers.ts`가 import될 때 생성 함수를 `registerStoreLedgers`로 등록하고 `declare module`로 `store.monitors`·`store.tasks` 타입을 붙인다. `Store`는 생성자에서 `migrateSchema` 뒤·`recoverInflight` 앞에 같은 연결로 그 함수를 부르고(실패하면 연결을 닫는다), 모니터 정산은 좁은 뷰 `MonitorSettlement`(`src/store/monitor-settlement.ts`)로만 본다. 진입점(`src/main.ts`, 시험 preload, `scripts/ui-smoke.ts`, `scripts/bench/harness.ts`)이 그 파일을 import하고, 등록 없이 `Store`를 만들면 오류로 끝난다. `web`·`brief`는 `DaemonContext`·`DiscordTransport` 대신 자기가 읽는 필드만 담은 타입(`WebDaemonView` 등)을 선언한다.

## 3. 코어 불변식

PR이 아래 중 하나를 깨면 기능이 맞아 보여도 받지 않는다. "게이트" 칸은 깨질 때 실패하는 검사이고, 실제로 있는 파일·TLA+ 규칙·스크립트만 적는다(`bun run check`가 확인한다). 검사가 없거나 일부만 덮으면 "게이트 없음"으로 적고 리뷰어가 본다. 번호는 이어 붙이고 다시 쓰지 않는다.

| # | 불변식 | 지키는 곳 | 게이트 |
| --- | --- | --- | --- |
| I1 | inbound 행 하나는 omp 턴에 많아야 한 번 들어간다. 닿았을 수 있는 행은 `uncertain`으로 남고 자동으로 다시 보내지 않는다. 푸는 길은 오너의 `!queue retry`(다시 보냄)·`!queue close`(닫음)와, 도구를 한 번도 부르지 않고 실패한 것이 세션 기록으로 증명될 때의 자동 닫기뿐이다. 닿지 않은 것이 확실한 행만 pending으로 돌아가 다시 간다 | `src/core/mailbox-sending.ts`(write-ahead `sending`), `src/daemon/recovery.ts`, `src/core/tool-free-recovery.ts` | TLA+ `DispatchAtMostOnce`, `test/mailbox-sending.test.ts`, `test/recovery.test.ts` |
| I2 | pending 행은 결국 pending을 벗어난다(재시작 drain 중에 들어온 행 포함). 동결 중인 자율 행은 풀릴 때까지 pending으로 기다린다 | `src/core/mailbox.ts`(`resumePending`), 시작할 때의 호출과 60초마다의 훑기(`src/daemon/daemon-pending-sweep.ts`) | TLA+ `NoLostRow` |
| I3 | 한 origin의 새 턴은 받은 순서대로 시작하고, 한 origin에는 동시에 턴이 하나뿐이다. 순서에서 빠지는 것은 정해져 있다: 동결·쿼터로 보류된 행, 턴이 빌 때까지 기다리는 피어·`!followup` 행, 끼어들기 상한(4개)을 넘겨 다음 턴으로 넘긴 글, 명령, `!queue retry`로 되살린 행 | `src/core/mailbox.ts`(단일 promise 체인) | TLA+ `OriginFifo`·`SingleTurnPerOrigin` |
| I4 | 전달 하나는 많아야 한 번 `confirmed`. `failed_ambiguous`는 자동 사건으로 움직이지 않고 오너(`ack`·`resend`)만 옮긴다. 429는 시도 횟수를 올리지 않는다. 확정 실패 5회면 `expired`, 만든 지 24시간이 지나면(429로 기다리는 중이어도) `expired` | `src/store/transitions.ts`(`transitionDelivery`), `src/channel/pump.ts` | TLA+ `DeliveryAtMostOnce`, `test/store-transitions.prop.test.ts`, `test/delivery-pump.test.ts` |
| I5 | 장부 상태는 정해진 전이로만 바뀐다(`INBOUND_TRANSITIONS`, `transitionDelivery`). 새 상태·전이는 표와 TLA+ 모델을 같이 고친다 | `src/store/transitions.ts` | `test/store-transitions.prop.test.ts`, `test/inbound-sending.test.ts`, `scripts/tla-covered.ts` |
| I6 | 스키마(표·컬럼·인덱스)를 바꾸면 `SCHEMA_VERSION`을 1 올리고, 더 새 스키마의 DB는 쓰기 열기에서 `newer_schema`로 거부한다 | `src/store/schema-version.ts`, `src/store/db-schema.ts` | `test/schema-version.test.ts` |
| I7 | omp를 포크·패치·import하지 않는다. 공개 stdio RPC로만 말한다 | `src/omp/rpc-client.ts`, `src/dev/check-layers.ts` | `test/check-layers.test.ts`, `test/omp-mock.e2e.test.ts`(CI `e2e-omp-mock`: 진짜 omp + 가짜 모델). `test/omp-rpc.contract.test.ts`는 `JABBU_E2E_OMP=1`일 때만 돈다 |
| I8 | 사람은 오너 한 명만 받는다. 오너가 아닌 사용자의 메시지·버튼·파일은 무시하거나 거절한다. 예외는 설정한 피어 봇(`channels.discord.peerBots`)의 서버 채널 멘션뿐이고, 피어 봇의 글은 명령·끼어들기가 아니며, 피어 봇이 쓴 대화에서 새로 뜨는 자식은 줄어든 호스트 도구(파일 올리기·승인 요청·위임)만 받는다(재시작 뒤에도). 그때 이미 떠 있던 자식은 제한된 도구를 부르는 순간 거절된다 | `src/discord/adapter.ts`, `src/core/normalize.ts`(`isOwner`), `src/daemon/daemon-host-tools.ts`(`peerTouched`·`hostToolsFor`) | `test/discord-adapter.test.ts`, `test/discord-interactions.test.ts`, `test/peer-inbound.test.ts`. 오너가 아닌 사람의 첨부를 받지 않는 것을 직접 보는 시험은 없다 |
| I9 | 비밀값은 로그·DB·채팅 전송 어디에도 원문으로 나가지 않는다. 마스킹은 끄는 스위치가 없다. 공개로 나가는 diff는 머지 직전에 누출 검사를 거친다 | `src/redact.ts`, `src/safety/secret-index.ts`, `src/safety/host-tools.ts`(`checkUploadable`), `src/release/leak-check.ts` | `test/redact.test.ts`, `test/secret-index.test.ts`, `test/release-leak-check.test.ts`, `test/lane-pr-land.test.ts` |
| I10 | 루프백 밖으로 여는 HTTP는 없다. `bind`는 `127.0.0.1`·`::1`만 허용한다(설정과 명령줄에서 거른다). 이 서버는 모든 요청의 `Host` 머리말을 먼저 보고, 현황판 라우트는 GET·HEAD만 받으며, 상태를 바꾸는 라우트는 선택 웹 대화 것뿐이고 모두 인증 + CSRF 뒤에 있다. 데몬 IPC는 `0600` 유닉스 소켓, 데몬은 홈마다 하나(잠금) | `src/dashboard/server.ts`, `src/dashboard/host-guard.ts`, `src/web/auth.ts`, `src/config.ts`, `src/cli/dashboard.ts`, `src/daemon/ipc.ts`, `src/lock.ts` | `test/config.test.ts`, `test/dashboard.test.ts`, `test/dashboard-cli.test.ts`, `test/lock.test.ts`, `test/web-auth.test.ts`, `test/daemon.test.ts` |
| I11 | 되돌릴 수 없거나 밖으로 나가는 일은 승인 카드를 거친다. 승인 장부는 영속이고 두 번 눌러도 한 번만 반영한다 | `src/safety/approval.ts`, `src/safety/answer-ledger.ts` | `test/approval-durable.test.ts`. "그런 일이 모두 카드를 거친다"는 쪽은 게이트 없음(리뷰) |
| I12 | 새 설정 키는 `LIVE_FIELDS`·`RESTART_FIELDS`·`CLI_FIELDS` 중 하나에 넣는다. 지운 키는 조용히 무시하지 않고 거부한다. `config.json` 저장(파일 감시)·SIGHUP·`reload`는 같은 `reloadConfig` 규칙으로 반영한다 | `src/daemon/reload-fields.ts`, `src/daemon/reload.ts`(`UnclassifiedField`), `src/config-removed-keys.ts` | 컴파일(`bun run check`의 tsc), `test/reload.test.ts`, `test/config.test.ts` |
| I13 | 모듈 사이 import 순환 0건, 금지된 계층 역참조 신규 0건(§2.1), `src` 파일 줄 수는 기준선+5줄 이하(새 파일 400줄), `src`·`scripts` 총줄과 `test` 총줄은 상한 이하(올림은 오너만 붙이는 `loc-raise` 라벨), 쓰이지 않는 export 없음(`@public` 제외), 빈 catch·`as unknown as`·손으로 짠 tmp+rename 신규 0건, 문서가 말하는 명령·설정 키·경로·링크·게이트가 코드에 있음 | `src/dev/check-loc.ts`, `src/dev/loc-total.ts`, `src/dev/check-layers.ts`, `src/dev/check-patterns.ts`, `src/dev/check-doc-drift.ts` | `bun run check`, `bun run knip` |
| I14 | 시험은 시간 운에 기대지 않는다(고정 sleep 금지) | `src/dev/test-sleeps.ts` | `bun run check`, `test/test-sleeps.test.ts` |
| I15 | 같은 플랫폼 메시지 id는 inbound 행 하나가 된다. 다시 들어오면 첫 행을 두고, 내용이 다르면 충돌로 적는다 | `src/store/db.ts`(`recordInbound`) | `test/mailbox.test.ts`, `test/channel-routing.test.ts` |
| I16 | 세션 epoch가 오르면(`!new` 등) 옛 자식이 뒤늦게 낸 답은 버리고(지금 자식·지금 턴의 답만 받는다), 옛 epoch에서 돌던 행은 닫아 답을 만들지 않는다. epoch 올림과 pending 행 처리(버리거나 새 epoch로 옮김)는 한 트랜잭션이다 | `src/store/db-epoch.ts`, `src/core/mailbox.ts`(`final_ignored`) | `test/mailbox.test.ts`, `test/store.test.ts` |
| I17 | 시작은 잠금 → 장부 복구(죽은 프로세스의 `inflight`·`sending`·`dispatched` 정리, 복구용 자식 포함) → 어댑터 → IPC → 새 자식 순서다. 종료는 IPC·어댑터를 먼저 멈추고 도는 턴을 제한 시간 안에서 기다린 뒤 장부를 닫는다 | `src/daemon/daemon.ts`, `src/daemon/recovery.ts`, `src/daemon/shutdown.ts` | `test/recovery.test.ts`, `test/daemon.test.ts`(잠금 거부 때 장부 그대로), `test/daemon-order.test.ts`(시작·종료 순서) |
| I18 | 동결(`jabbu-pocket freeze`)은 파일이 있으면 켜진 것이고 읽지 못해도 켜진 것으로 본다. 켜지면 자율 행(모니터·레인·`[TASK]`·피어, `[자동 후속]`으로 시작하는 끼워 넣은 글)·원격 위임·자동 착지가 멈추고, 오너의 대화 턴과 오너가 손으로 끼워 넣은 글은 계속 돈다. 멈춘 행은 pending으로 기다렸다가 동결이 풀리면 간다(I2) | `src/ops/freeze.ts`, `src/core/mailbox-types.ts`, `src/core/mailbox.ts`, `src/monitors/scheduler.ts`, `src/lanes/pr-land.ts` | `test/freeze.test.ts`, `test/recovery.test.ts`, `test/monitors-frozen-hold.test.ts` |
| I19 | 자동 착지는 같은 변경을 기준 브랜치에 많아야 한 번 넣는다. 올린 커밋의 필수 검사가 초록일 때만, 그 커밋에만 머지한다. 착지를 시작할 때 기준이 앞서 있으면 워커에게 되돌려 보낸다(검사를 기다리는 동안 앞선 기준은 다시 보지 않는다, §6). 멈춘(`held`) 착지는 스스로 다시 시도하지 않는다. 보호 구역(§4)에 닿은 변경은 위험 하한을 올리고 내리지 않는다 | `src/lanes/pr-land.ts`, `src/tasks/pr-land-task.ts`, `src/tasks/protected-paths.ts` | TLA+ `LandAtMostOnce`·`NoMergeOnRedMain`·`HeldNotRetried`·`StaleBaseReworked`(앞의 네 문장), `test/lane-pr-land.test.ts`, `test/protected-paths.test.ts`(위험 하한) |
| I20 | 모니터의 한 슬롯(모니터, 예정 시각)은 사건 하나가 된다. 틱이 겹치거나 커서가 되감겨도 두 번 깨우지 않는다 | `src/monitors/ledger.ts`, `src/monitors/scheduler.ts` | `test/monitors.test.ts` |
| I21 | 상태 파일은 임시 파일에 쓴 뒤 rename으로 바꾸고, 쓰는 길에서 심볼릭 링크를 따라가지 않는다. 손으로 짠 tmp+rename은 새로 넣지 않는다 | `src/atomic-write.ts` | `test/atomic-write.test.ts`, `src/dev/check-patterns.ts` |
| I22 | 코드를 되돌릴 때 장부가 그 코드보다 새 스키마면, 다시 띄우기 전에 반영 직전 스냅샷으로 장부를 되돌린다. 못 되돌리면 띄우지 않고 복구 명령을 알린다 | `src/ops/apply-rollback-db.ts`, `src/ops/apply.ts`, `src/ops/restore-verify.ts` | `test/apply-rollback-db.test.ts`, `test/schema-version.test.ts` |
| I23 | 마감·정지 판정(drain, 멈춘 턴, 게이트 평가, 동결 해제 유예)은 단조 시계로 잰다. 벽시계는 달력과 기록에만 쓴다 | `src/core/origin.ts`, `src/daemon/daemon-sweeps.ts`, `src/ops/gates.ts` | `test/gate-sweep.test.ts`, `test/heartbeat-clock.test.ts`, 검사 `src/dev/check-patterns.ts`(`wallclock-deadline`, 시험 `test/check-patterns.test.ts`)가 위 세 파일과 단조 시계 파일 목록(`MONOTONIC_FILES`)의 `Date.now()`·`new Date()`를 막는다. 게이트 없음: 목록 밖 파일과 시계를 감싼 함수 |
| I24 | 자식을 끝낼 때는 프로세스 그룹과, 미리 적어 둔 그룹 밖 자손까지 끝낸다. 시작 시각이 같은 pid에만 신호를 보낸다 | `src/core/terminate-tree.ts` | `test/terminate-tree.test.ts` |
| I25 | 시스템 프롬프트에서 대화 종류에 따라 바뀌는 글은 맨 끝의 동적 블록에만 둔다. 그 앞(정적 바닥글·오너 문서)은 같은 설치본의 같은 종류 대화에서 바이트까지 같다. 스레드·메시지마다 달라지는 값은 시스템 프롬프트가 아니라 턴 글에 싣는다 | `src/safety/prompt.ts`(`spawnSystemPrompt`, `FloorsDynamicLine`), `src/safety/inject-target.ts` | `test/spawn-prompt.test.ts`(동적 블록이 맨 끝에 온다, 동적 줄만 바뀌면 앞부분이 그대로다, 한 채널의 두 스레드는 글 전체가 바이트까지 같다) |
| I26 | 프롬프트에 붙는 조각은 §1.3 표에 있고 상한 상수가 있거나 `상한 없음`으로 적혀 있다. 같은 지시를 바닥글과 도구 설명에 따로 적지 않는다(기준 문장은 한 곳) | `src/core/recall.ts`, `src/core/mailbox-thread-context.ts`, `src/safety/prompt-files.ts`, `src/safety/floors-text.ts` | 바닥글 총량은 `src/dev/prompt-size.ts`, 회상 상한은 `test/recall.test.ts`, 표의 상한 상수가 만드는 곳 파일에 있는지와 `상한 없음` 칸 수는 `src/dev/check-doc-drift-skeleton.ts`(`test/check-doc-drift-skeleton.test.ts`). 게이트 없음: 같은 지시의 중복, 표에 없는 새 조각 |
| I27 | 모델 없이 끝낼 수 있는 일은 코드가 끝낸다(채팅 명령, `작업:` 시작, 글자 그대로 올리는 모니터, 아침 브리핑, `[TASK]` 스윕 판정, 게이트 알림, 반영(`apply`) 결과 알림). 이런 길에 모델 턴을 새로 끼우지 않는다. 반영이 실패했을 때는 결과 줄을 코드가 올린 뒤 원인을 읽는 턴을 따로 연다 | `src/ops/apply.ts`, `src/ops/apply-report.ts`, `src/core/mailbox-commands.ts`, `src/daemon/daemon-sink.ts`, `src/monitors/scheduler.ts`, `src/brief/collect.ts`, `src/tasks/sweeper.ts` | 게이트 없음(리뷰). 반영 결과 알림만 `test/apply.test.ts` |
| I28 | 같은 사유로 오너에게 두 번 묻지 않는다. 코드가 띄우는 같은 대상·같은 사유의 승인 카드는, 오너가 그 일에 다시 들어오기 전에는 한 번만 띄운다. 오너가 답하지 않아 만료되면 그 일은 멈추고 오너의 말을 기다리며, 같은 카드를 다시 띄우지 않는다. 예외는 둘이다. 오너가 멈춘 일을 다시 돌린 뒤(`계속`)에는 같은 사유여도 한 번 더 물을 수 있다(오너가 사이에 판단했다). 재시작으로 끊긴 카드를 다시 띄우는 것은 두 번째 물음으로 치지 않는다. 재실행 검사 확인 불가 카드는 커밋마다 한 번이다(커밋이 바뀌면 다른 대상으로 본다). 모델이 스스로 부르는 승인 요청은 같은 물음인지 코드가 가릴 수 없어 이 규칙 밖이다(리뷰) | `src/safety/approval.ts`, `src/lanes/manager.ts`, `src/lanes/integrity-approval.ts` | `test/lane-integrity-approval.test.ts`, `test/lane-pause.test.ts` |
| I29 | 한 스레드의 답은 만든 순서대로 나간다. 앞선 답이 다시 보내기를 기다리는 동안 뒤의 답은 앞지르지 않는다 | `src/channel/pump.ts`(`hasEarlierPending`), `src/store/delivery-claim.ts` | `test/delivery-pump.test.ts`, `test/discord-delivery.test.ts` |

## 4. 보호 구역

아래 파일은 위 불변식을 직접 들고 있다. 고치는 PR은 일반 변경보다 한 단계 더 한다.

자동 착지도 이 목록을 본다. 경로 목록의 기준은 `src/tasks/protected-paths.ts`다. 변경 파일이 보호 구역에 닿으면 위험 하한이 L3(`src/release/leak-check.ts`·`src/web/auth.ts`는 L4)이 된다. 레인은 닫을 때 변경 파일로 위험 등급을 그 하한까지 올리고(내리지 않는다), `[TASK]`는 등록 위험이 브랜치 diff의 하한보다 낮으면 자동 머지하지 않고 오너에게 묻는다. 변경 파일을 읽지 못하면 자동 머지를 막는다.

| 파일 | 함께 할 일 |
| --- | --- |
| `src/core/mailbox*.ts`, `src/store/transitions.ts`, `src/store/db.ts`, `src/daemon/recovery.ts`, `src/channel/pump.ts`. 이 가운데 메일박스 모델이 덮는 파일은 `scripts/tla-covered.ts`의 `COVERED` 목록이다 | `Mailbox.tla`가 바뀐 동작을 여전히 모델링하는지 보고, `bun scripts/tla-check.ts --strict`가 통과한 뒤에만 `bun scripts/tla-covered.ts --record`. 모델이 실패하면 기록하지 않는다. 모델이 다루는 소스를 새로 만들거나 쪼개면 `COVERED`에도 넣는다. 착지 모델(`spec/tla/land/Land.tla`)은 같은 스크립트의 `LAND_COVERED`를 같은 절차로 덮는다 |
| 스키마를 정의하는 파일: `src/store/db-schema.ts`, `src/store/card-answers.ts`, `src/store/web-messages.ts`, `src/store/db-sending.ts`, `src/store/rename-migration.ts`, `src/store/removed-tables.ts`, `src/store/schema-version.ts`, `src/tasks/ledger-schema.ts`, `src/monitors/ledger.ts` | I6의 버전 올림과 이전 시험(§9) |
| `src/release/leak-check.ts` | 누출 검사를 느슨하게 하는 변경(패턴 삭제·건너뛰기 조건 추가)은 그 이유와 대체 검사를 PR 본문에 적는다 |
| `src/dashboard/server.ts`, `src/dashboard/host-guard.ts`, `src/allowed-hosts.ts`, `src/web/auth.ts`, `src/web/routes.ts`, `src/daemon/ipc.ts`, `src/daemon/host-mcp-server.ts`, `src/lock.ts` | I10. 바인드 주소·권한·Host 검사·웹 인증/CSRF·잠금을 느슨하게 하지 않는다. 바꾸면 거부되는 경우의 시험을 같이 넣는다 |
| `src/omp/rpc-client.ts`, `src/omp/rpc-driver.ts`, `src/omp/driver.ts` | `bun run test:omp-mock`(토큰 비용 없음)으로 실제 omp RPC 계약 확인 |
| `src/redact.ts`, `src/safety/**`, `src/prompt-language.ts` | 비밀이 새는 길·승인을 우회하는 길이 생기지 않는지 적대 시험 추가 |
| `src/channel/adapter.ts`, `src/channel/port.ts`, `src/channel/types.ts` | 어댑터 계약(선택 메서드 `openForumThread` 포함)이므로 Discord 어댑터와 테스트 전송(`src/discord/test-transport.ts`)을 같은 PR에서 맞춘다 |
| `src/lanes/pr-land.ts`, `src/lanes/pr-land-steps.ts`, `src/lanes/land.ts`, `src/lanes/land-outside.ts`, `src/tasks/pr-land-task.ts`, `src/tasks/base-rewrite.ts` | I19. 착지 모델(`Land.tla`)이 덮는 파일이다(`LAND_COVERED`). 첫 행과 같은 절차로 모델을 확인하고, 착지가 두 번 일어나거나 빨간 기준에 머지되는 경우의 시험을 같이 넣는다 |
| `spec/tla/**`, `scripts/tla-covered.ts`, `src/tasks/protected-paths.ts` | 게이트 자신이다. 모델·덮는 목록·보호 목록을 줄이는 변경은 이유를 PR 본문에 적는다 |

위 표의 백틱 경로는 `src/tasks/protected-paths.ts`의 글롭을 빠짐없이 담아야 한다(게이트: `src/dev/check-doc-drift-skeleton.ts`).

## 5. 확장점

새 기능은 아래 자리에 붙인다. 코어(메일박스·장부 전이)를 고치지 않고 붙일 수 있으면 그 길을 고른다. 표에 없는 자리에 붙여야 하면 그 PR에서 이 표에 행을 더한다.

| 넣는 것 | 건드리는 곳 | 같이 맞출 것 | 하지 않는 것 |
| --- | --- | --- | --- |
| 채널 어댑터 | `ChannelAdapter`(`src/channel/adapter.ts`)와 `ChannelPort`(`src/channel/port.ts`) 구현. 전달은 공용 펌프(`src/channel/pump.ts`)에 플랫폼별 보내기 함수만 넘긴다 | origin 키의 플랫폼(`src/core/origin-key.ts`), 테스트 전송 | 어댑터 안에서 장부 상태를 직접 바꾸기, 자기만의 재시도 루프. 범위 밖 플랫폼은 §10 |
| 에이전트 드라이버 | `OmpSessionDriver`(`src/omp/driver.ts`) 구현, 팩토리(`src/daemon/bot-driver.ts`)에 연결 | 가짜 드라이버(`src/omp/fake-driver.ts`)와 같은 계약 시험 | 메일박스가 드라이버 종류를 알게 하기 |
| 모델 공급자 | jabbu에는 공급자 코드가 없다. omp 설정으로 더한다. jabbu가 아는 것은 캐시 TTL(`src/turn/cache-monitor.ts`), 쿼터 게이트(`src/ops/quota-gate.ts`)뿐이다 | 그 두 곳의 공급자 이름 처리 | 공급자 API를 jabbu에서 직접 부르기 |
| 호스트 도구 | `HostToolDef`(`src/safety/host-tools.ts`)로 정의하고 `src/daemon/daemon-host-tools.ts`에서 대화 종류별로 고른다 | 피어가 건드린 대화의 축소 목록, 사용 설명서, §8 `host-tools` 예산 | 도구 설명에 바닥글과 같은 규칙을 다시 적기(I26), 승인 없이 밖으로 나가는 도구 |
| 모니터 트리거 | `src/monitors/spec.ts`의 트리거 합집합, `src/monitors/scheduler.ts` | 슬롯 한 번(I20), 동결(I18) | 모델 없이 끝낼 수 있는 트리거에 턴 끼우기(I27) |
| 채팅 명령 | `src/core/types.ts`(`COMMAND_TEXT`·`parseCommand`), `src/core/mailbox-commands.ts` | 사용 설명서 명령 표, §8 `chat-commands` 예산 | 피어 봇의 글을 명령으로 읽기(I8) |
| CLI 명령 | `src/cli/index.ts`의 분기(명령 모듈은 `await import`로 읽는다), 사용법 줄은 `src/cli/usage.ts`, 목록·`<명령> --help`는 `src/cli/help.ts` | 사용 설명서, §8 `cli-commands` 예산 | 진입점 머리에서 명령 모듈을 미리 읽기(§8 콜드 스타트), `usage.ts`가 명령 모듈을 import하기 |
| 설정 키 | `src/config.ts` 타입 → `src/config-validate.ts` 검증 → `src/config-root-keys.ts` → `src/daemon/reload-fields.ts` 분류(I12) → 사용 설명서 설정 표 | §8 `config-root-keys` 예산 | 기본값으로 충분한 것을 키로 만들기, 환경변수로 같은 것을 또 열기 |
| 건강 게이트 | `src/ops/gates.ts`(`GATE_NAMES`), 문턱은 `src/ops/gate-thresholds.ts` | 사용 설명서 게이트 표·README 개수, §8 `health-gates` 예산 | 게이트가 턴을 막게 하기(게이트는 알리기만 한다, D8) |
| 스키마 | §4의 스키마 파일, `SCHEMA_VERSION` | I6·I22, §9 | 버전을 올리지 않는 스키마 변경, 한 PR에 스키마 변경 둘 |
| 프롬프트 조각 | 시스템 쪽은 `src/safety/floors-text.ts`, 턴 쪽은 `src/core/mailbox.ts`의 블록 | §1.3 표, 상한 상수, §8 `prompt-tokens` 예산 | 정적 구간에 바뀌는 값 넣기(I25), 상한 없는 조각 |

## 6. 여러 PR이 동시에 들어올 때

`main`은 PR 필수·선형 이력(squash만 허용)이다. 이 줄과 아래 `strict` 줄은 저장소 밖의 GitHub 설정이라 게이트가 없다(2026-12-06에 설정을 읽어 확인했다. 설정을 바꾸면 이 절을 같이 고친다). 필수 체크(`test`·`static`·`e2e-omp-mock`, 묶음 이름 `ci-required`)는 PR 브랜치 기준으로 돌므로, 서로 모르는 두 PR이 각각 초록이어도 합친 결과는 검사되지 않았을 수 있다. 그래서:

1. **머지 직전에 최신 `main`을 브랜치에 합치고(merge, rebase·force push 아님) CI가 다시 초록일 때 머지한다.** 오래된 기준의 초록은 증거가 아니다. 여러 PR을 이어 머지할 때는 그 사이마다 `bun scripts/main-green.ts --wait`로 직전 머지의 main CI가 초록인지 보고, 빨간 main 위에는 main을 고치는 PR만 합친다.
2. **한 PR은 한 가지 일만 한다.** 리팩터와 동작 변경, 서로 다른 결함 수정을 섞지 않는다.
3. **자주 겹치는 자리는 아래처럼 푼다.**

| 자리 | 충돌 때 할 일 |
| --- | --- |
| `SCHEMA_VERSION`(`src/store/schema-version.ts`) | 스키마 PR은 한 번에 하나만 연다. 먼저 머지된 PR이 번호를 가지고, 뒤 PR은 최신 `main` 위에서 다시 1 올리고 주석의 버전 목록도 이어 쓴다 |
| `src/dev/loc-baseline.json` | 손으로 합치지 않는다. `git checkout origin/main -- src/dev/loc-baseline.json`으로 main 본을 받은 뒤 `bun src/dev/check-loc.ts --update`로 줄어든 파일만 내린다. 기준선은 내려가기만 하고, 넘으면 파일을 나눈다 |
| `src/dev/loc-total.json` | 손으로 합치지 않는다. main 본을 받은 뒤 `bun src/dev/check-loc.ts --update`로 내린다. 상한은 내려가기만 한다. 넘으면 같은 PR에서 같은 양을 빼고, 올리려면 오너가 PR에 `loc-raise` 라벨을 붙여야 CI(`static`)가 통과한다(본문 선언으로는 통과하지 않는다) |
| `src/dev/layer-baseline.json`, `src/dev/pattern-baseline.json` | 같은 식으로 main 본을 받은 뒤 `bun src/dev/check-layers.ts --update`, `bun src/dev/check-patterns.ts --update`. 내려가기만 한다 |
| `spec/tla/mailbox/covered.blobs`, `spec/tla/land/covered.blobs` | 손으로 합치지 않는다. main 본을 받은 뒤, 합친 트리에서 `bun scripts/tla-check.ts --strict` 통과 → `bun scripts/tla-covered.ts --record` |
| 이 문서의 예산표(§8) | 두 PR이 같은 예산을 올렸으면 합친 트리에서 `bun run check`가 말하는 지금 값으로 맞춘다. 예산을 올린 이유는 두 PR 본문에 각각 남는다 |
| `CHANGELOG.md` `Unreleased`, `docs/guide.md` 설정·명령 표 | 양쪽 줄을 모두 남기고 표 순서를 맞춘다 |

4. **같은 결함을 두 PR이 고치면** 먼저 머지된 쪽을 기준으로 뒤 PR을 닫거나 남은 차이만 남긴다.
5. **자동 착지의 한계.** `[TASK]` PR 착지(`src/tasks/pr-land-task.ts`)는 기준 브랜치가 앞서 있으면 task 브랜치에 merge하고, 충돌이 없을 때만 TLA+ 모델 통과 뒤 `covered.blobs`를 다시 기록한다(`src/tasks/land-tla-covered.ts`). merge 충돌은 워커에게 되돌린다. 원격 호스트 TASK(`src/tasks/land-remote.ts`)와 작업 레인 PR 착지(`src/lanes/pr-land.ts`)는 이 자동 재기록을 하지 않는다. 레인 착지는 머지가 실패하면 다시 시도하지 않고 `held`로 멈춘다(I19). main 보호의 "최신 기준이어야 머지"(`strict`)는 꺼져 있고, 위 1번을 사람과 착지 코드가 지킨다. 켤지는 자동 착지가 뒤처진 기준을 되돌려 보낸 기록을 2주 본 뒤 정한다.

## 7. 알려진 구조 부채

부채는 숨기지 않고 여기에 적는다. 새 코드는 아래를 늘리지 않는다.

- **계층.** 12-06에 §2.1의 그림으로 세면 아래쪽이 위쪽을 import하는 파일 쌍이 75개(계층 쌍 23개)였다. 17-8a가 `ops`→`daemon`·`cli`, `core`→`lanes`·`monitors`, `store`→`lanes`, `omp`→`dispatch`를 0건으로 만들었고, 17-8c가 그림 전체를 규칙으로 올리며 드러난 24건 가운데 21건(`brief`→`discord`·`dashboard`, `dashboard`→`daemon`, `lanes`→`discord`, `safety`→`web`·`lanes`·`dispatch`·`monitors`, 기반 줄 `config*.ts`→위층)을 상수·타입·순수 함수를 아래로 내리거나 주입해 없앴다. 17-8b가 남은 5건(`store/db.ts`의 장부 생성 2건, 타입만 쓰는 `web`→`daemon` 2건·`brief`→`discord` 1건)을 생성 함수 등록과 좁은 인터페이스로 없애 기준선이 비었다(§2.1).
- **그림 전체가 규칙이다(17-8c).** §2.1 표는 그림에서 계산한다. 같은 줄 안의 방향(`lanes`↔`tasks`, `turn`→`core` 등)에는 규칙이 없다.
- **장부를 직접 여는 파일.** `bun:sqlite`를 import하는 파일이 53개이고 그중 37개가 `src/store/` 밖에 있다(`dashboard` 14, `ops` 10, `cli` 5 등). 표 27개는 여섯 파일이 만든다(§4의 스키마 파일 아홉 가운데 `CREATE TABLE`이 있는 다섯과 `src/ops/slo-store.ts`. 나머지 넷은 열·이전·세대를 든다). 새 코드는 장부를 `src/store/`의 함수로 읽고 쓴다.
- **전이표 밖의 상태 쓰기.** `src/store/db-epoch.ts`의 pending→discarded와 `src/store/db.ts`의 `backToPending`은 허용된 전이지만 `assertInboundTransition`을 거치지 않고 SQL로 직접 쓴다(I5). 새 직접 쓰기를 더하지 않는다.
- **TLA+가 덮지 않는 이웃 파일.** `src/core/mailbox-uncertain.ts`, `src/store/db-sending.ts`, `src/store/db-delivery-facts.ts`, `src/store/db-epoch.ts`는 I1·I4·I16의 동작을 일부 들고 있지만 `COVERED`에 없다.
- **게이트 없는 불변식.** §3에서 "게이트 없음"이 붙은 줄은 §8의 `ungated-invariants` 예산으로 세고, 늘리지 않는다.
- **캐시를 깨는 정적 구간의 변동 값.** 모니터 도구 줄의 시간대 오프셋이 정적 바닥글 안에 있다(`src/safety/floors-text.ts`). 서머타임이 있는 시간대에서는 한 해에 두 번 앞부분이 바뀐다(I25).
- **"읽기 전용"인 현황판의 부수 효과.** 현황판의 GET이 비용 원장 파일을 쓰고(`src/dashboard/cost-ledger.ts`), 사용량 조회를 켜면 바깥 `agy` 프로세스를 띄운다(`src/dashboard/usage-limits-agy.ts`). 장부(`jabbu.db`)는 바꾸지 않는다.
- **상한 없는 조각.** 오너 본문, 동적 블록, 도구 스키마 길이에는 상한이 없다. 백그라운드 일이 끝날 때 끼워 넣는 `[자동 후속]` 글은 길이가 `AUTO_FOLLOWUP_MAX_CHARS`(1000자)까지다. 넘으면 `inject`가 거부하고(자르지 않는다, D18) 코드가 대화에 경고 한 줄을 올린다. 횟수는 상한이 없고 `notify`(코드가 올리는 한 줄)로 줄인다(I26). 7일 114건이 턴 112개를 썼다. 턴이 도는 동안 와서 그 턴에 합류한 것은 2건뿐이고, 같은 대화에서 15분 안에 이어진 30건은 턴이 빈 때 와서 기다리지 않고는 묶을 수 없었다(D19). 그 가운데 이 저장소의 코드가 만든 반영 결과 알림 3건(모두 성공)은 이제 코드가 직접 올려 턴을 쓰지 않는다. 실패한 반영만 원인을 읽는 턴을 연다(I27). 나머지는 모델이 건 감시가 보낸 것이라, 줄이려면 바닥글의 끼워 넣기 안내를 고쳐야 한다(정하지 않았다).
- **같은 지시의 중복.** 승인 카드·질문 카드·파일 올리기·모니터 등록·스레드 분리 규칙이 바닥글과 도구 설명 양쪽에 있다.
- **학습 루프 계약 분리.** 개선 후보 장부(`<workspaceDir>/candidates.jsonl`)의 `seen` 생산자는 코드 밖의 자체회고 모니터·스킬에 있고, 데몬 접기·제안 경로(`src/daemon/daemon-review.ts` → `src/review/candidates.ts`·`src/review/ledger.ts`)만 저장소 안에 있다. 두 쪽이 같은 JSONL 스키마와 키 규칙에 기대지만 생산자 쪽을 코드로 강제하는 단일 진입점이 없다.

## 8. 품질 예산

예산은 상한이다. "기준선"은 적힌 날짜에 잰 값이고 참고용이다. **id가 있는 행은 `bun run check`가 지금 값을 세어 예산 칸과 견주고, 둘이 같아야 통과한다**(`src/dev/check-doc-drift-skeleton.ts`). 여유분은 두지 않는다(D12). `prompt-tokens`만 재는 법이 다르다. 예산 칸은 상한(`src/dev/prompt-size-baseline.json`의 합계 5,175 × `check`의 `--max-ratio` 0.6, 내림)과 같아야 하고, 지금 값은 그 상한 이하면 통과한다. 지금은 둘이 같아 여유가 0이다. 프롬프트를 줄여도 상한은 저절로 내려가지 않으므로, 줄인 PR은 `--max-ratio`와 이 칸을 같이 내린다. 상한을 옮기는 손잡이는 `--max-ratio` 하나이고 기준값 파일은 다시 쓰지 않는다. 이 합계에는 바닥글과 회상 블록만 든다. 오너 문서·도구 스키마 픽스처를 고쳐도 합계는 그대로다. 측정 픽스처(`scripts/prompt-size-measure.ts`)의 바닥글 입력(피어 이름·시간대 등)을 고치면 합계가 바뀌고, 그때도 같은 규칙을 따른다. 늘리는 PR은 줄이거나, 이 표의 예산을 같은 PR에서 올리고 이유를 본문에 적는다. 줄이는 PR은 예산을 같이 내린다. 그래서 예산이 바뀐 줄은 리뷰에서 반드시 보인다.

기준선 날짜는 2026-12-06이다.

| 지표 | 기준선 | 예산 | 재는 법 | 게이트 |
| --- | ---: | ---: | --- | --- |
| **토큰** | | | | |
| 픽스처 첫 호출의 jabbu 추가분, 추정 토큰 (`prompt-tokens`) | 3,105 | 3,105 | `bun run prompt-size` | `bun run check`(지금 값 ≤ 상한, 예산 칸 = 상한) |
| 운영: 새 Discord 대화 세션의 첫 호출 토큰(입력+캐시 읽기+캐시 쓰기) 중앙값 | 58,070 | 38,000(목표) | 세션 기록의 첫 usage 합, 7일 | 없음(설치본 목표. `bun src/dev/prompt-size.ts --home`으로 잰다) |
| 운영: 세션 전체에서 캐시로 읽은 비율 | 0.954 | 0.95 이상 | 같은 기록 | 없음 |
| 운영: 새 Discord 대화 세션 가운데 첫 호출이 캐시를 읽은 세션의 비율 | 55%(2026-12-07, 77세션 가운데 42) | 내려가지 않게 본다 | `bun src/dev/prompt-size.ts --home <홈> --days 7`의 "캐시 읽은 세션" 값 | 없음(설치본 관찰) |
| 운영: 받은 글 가운데 끼워 넣은 글(`[자동 후속]` 등)의 비율 | 21% | 관찰만(I27의 반영 결과 알림이 코드로 넘어간 뒤 다시 잰다) | 장부의 inbound 행, 7일 | 없음 |
| 회상 블록 | 3건·1,200바이트 | 그대로 | `src/core/recall.ts`의 상수 | `test/recall.test.ts` |
| 오너 문서 상한의 합, KiB (`owner-docs-kib`) | 40(soul 8·owner 16·컨텍스트맵 8·persona 8) | 40 | `src/safety/prompt-files.ts`의 상수 넷의 합 | `bun run check` |
| **빠르다** | | | | |
| 오너 글 → omp 전달, 운영 중앙값·p90 | 0.06초·4.05초 | 0.1초·5초 | 장부의 수신·전달 시각, 7일 | 없음 |
| 벤치: 인바운드 → prompt p50·p95 | 3.1·11.5 ms | 기준 대비 2배 | `bun run bench` | 보고만. 보고서 끝에 판정 줄(`scripts/bench/harness-report.ts`, `.github/workflows/bench.yml`) |
| 벤치: `jabbu-pocket status` p50·p95 | 7.5·18.2 ms | 기준 대비 2배 | `bun run bench` | 보고만(같은 판정 줄) |
| 벤치: 유휴 RSS·CPU | 75 MB·0.4% | 기준 대비 1.5배 | `bun run bench` | 보고만(같은 판정 줄) |
| CLI 도움말 콜드 스타트(`--help`, `<명령> --help`) | 0.10초(2026-12-07) | 0.5초 | 같은 호스트에서 번갈아 9회 | 없음 |
| CLI 짧은 명령 콜드 스타트 | 0.31초(`status`, 2026-12-07) | 0.5초 | 같은 호스트에서 번갈아 9회 | 없음 |
| `bun run check` 걸리는 시간 | 7초대 | 15초 | `time bun run check` | 없음 |
| **편하다** | | | | |
| CLI 최상위 명령 (`cli-commands`) | 32 | 32 | 사용법 출력의 명령 수 | `bun run check` |
| 채팅 명령 (`chat-commands`) | 15 | 15 | `COMMAND_TEXT`의 키 수 | `bun run check` |
| 설정 최상위 키 (`config-root-keys`) | 45 | 45 | `ROOT_KEYS`의 원소 수 | `bun run check` |
| 호스트 도구 (`host-tools`) | 12 | 12 | `src`에서 이름이 `jabbu_`로 시작하는 도구 정의 수 | `bun run check` |
| 건강 게이트 (`health-gates`) | 21 | 21 | `GATE_NAMES`의 원소 수 | `bun run check` |
| 런타임 의존 패키지 (`runtime-deps`) | 2 | 2 | `package.json`의 `dependencies` 수 | `bun run check` |
| 설치: 사람이 직접 하는 일 | 3가지 | 3가지 | README 빠른 시작 | 없음(리뷰) |
| 설치: 꼭 있어야 하는 설정 키 | 6 | 6 | `jabbu-pocket init`이 쓰는 키 | 없음(리뷰) |
| **뼈대** | | | | |
| 게이트 없는 불변식 (`ungated-invariants`) | 4 | 4 | §3에서 "게이트 없음"이 붙은 행 수 | `bun run check` |
| 상한 없는 프롬프트 조각 (`uncapped-fragments`) | 3 | 3 | §1.3 표에서 상한 칸이 `상한 없음`인 행 수(오너 본문, 동적 바닥글, 도구 스키마) | `bun run check` |
| 정했지만 코드가 아직 따르지 않는 규칙 (`pending-landings`) | 0 | 0 | 이 문서에서 착지 전 표시가 붙은 줄 수 | `bun run check` |
| 계층 역참조 기준선 (`layer-baseline`) | 0 | 0 | `src/dev/layer-baseline.json`의 항목 수. 내려가기만 한다 | `bun run check`, `src/dev/check-layers.ts` |

재는 법에 스크립트가 없는 운영 지표는 그 스크립트가 들어올 때까지 예산이 아니라 목표다. 잡음이 큰 지연 지표는 CI 필수 게이트로 넣지 않고, 벤치 보고 끝에 `verdict:` 판정 줄만 단다(예산 안이면 `within budget`, 넘으면 넘은 지표와 배수, D16). 필수 게이트는 잡음이 없는 숫자(개수·추정 토큰)에만 건다.

첫 호출 토큰은 세 주인이 나눠 가진다. **저장소가 쥔 몫**은 jabbu 추가분(`prompt-tokens`)과 오너 문서 상한이다. **설치본이 쥔 몫**은 omp 환경의 스킬 목록과 공통 규칙 파일이다. **omp가 쥔 몫**은 기본 프롬프트와 도구 정의다. 이 저장소의 게이트는 첫째 몫만 막는다. 설치본 전체 숫자(위 표의 운영 첫 호출)는 `bun src/dev/prompt-size.ts --home`으로 설치본마다 재어 보는 목표다.

## 9. 상태와 저장

- **장부가 기준이다.** 받은 글·보낸 답·승인·작업·모니터의 상태는 `jabbu.db`(SQLite, WAL) 하나에 있다. 메모리의 상태는 장부의 캐시이고, 재시작하면 버린다. 장부에 없는 것을 기억해야 하면 장부에 칸을 만든다.
- **장부 밖의 상태는 파일 하나에 일 하나다.** 설정(`config.json`), 동결 표지, 잠금, 반영 영수증, 세션 디렉터리(origin·epoch마다 하나), 데몬 생존 기록(`slo.db`, 스키마 세대와 무관). 파일은 원자적으로 쓴다(I21).
- **서로 다른 사실을 섞지 않는다.** 받았다(inbound 행), omp에 넘겼다(`dispatched`), 답을 만들었다(`answered`), 플랫폼에 보냈다(delivery `confirmed`), 일이 검증됐다(레인·`[TASK]`의 증거 판정)는 다섯 가지 다른 사실이다. 앞의 것이 뒤의 것을 증명하지 않는다. 보고·카드·현황판은 자기가 아는 사실만 말한다.
- **상태 전이.** inbound는 7개 상태·12개 전이이고 끝 상태는 `answered`·`failed_notified`·`discarded`다. delivery는 5개 상태를 사건 10종으로 옮기고 끝 상태는 `confirmed`·`expired`다(`src/store/transitions.ts`). `uncertain`과 `failed_ambiguous`는 멈춤 상태다. `failed_ambiguous`는 오너만 풀고, `uncertain`은 오너가 풀거나 닿지 않았다는 것이 증명될 때만 닫힌다(I1·I4).
- **스키마.** 세대는 `PRAGMA user_version`에 있고, 지금 값은 `src/store/schema-version.ts`의 `SCHEMA_VERSION`이다. 스키마를 바꾸는 커밋은 1 올리고 주석의 버전 목록에 한 줄을 더한다(I6). 이전은 데몬이 쓰기로 열 때 한 번 돌고, 더 새 DB는 거부한다. 코드를 되돌리면 반영 직전 스냅샷으로 장부도 되돌린다(I22).
- **이전 규칙(D15).** 기본은 더하기다(표·열·인덱스 추가). 열을 지우거나 이름·뜻을 바꾸지 않는다. 아무 코드도 읽고 쓰지 않는 표를 통째로 지우는 것만 예외이고, `src/store/removed-tables.ts`에 남긴다. 옛 코드는 더 새 장부를 열지 않으므로(I6) 되돌림은 스냅샷 복원에 기댄다(I22). 그래서 스키마를 바꾼 반영과 되돌림 사이에 쌓인 장부 행은 잃을 수 있고, 스키마 PR은 그 점을 본문에 적는다.

## 10. 하지 않는 것

아래는 만들지 않는다. 제안이 오면 이 절을 근거로 닫는다. 바꾸려면 이 절을 고치는 PR이 먼저다.

- omp를 포크하거나 패치하지 않는다(I7). 추론·도구 실행·압축·모델 폴백을 jabbu에 다시 만들지 않는다.
- 다중 사용자. 사람은 오너 한 명이다(I8).
- 루프백 밖으로 여는 HTTP, 인증 없는 쓰기 웹 UI·데스크톱 앱(I10).
- Telegram 어댑터, 음성 전사. 지운 Slack 채널을 되살리지 않는다(`src/config-removed-keys.ts`).
- 사용 통계를 모아 밖으로 보내는 텔레메트리.
- 사람이 손으로 확인해야 하는 수락 기준.
- 범용 프레임워크·플러그인 API. 확장점(§5)은 이 저장소 안의 코드가 붙는 자리이고, 밖의 코드에 약속하는 안정 인터페이스가 아니다.
- omp·agy·gjc 말고 네 번째 에이전트 런타임.
- Windows 네이티브 데몬(Linux와 WSL2만. Windows는 정적 검사와 스모크만 돈다).
- 모델을 따로 띄워 두는 감시자. 감시·점검·알림은 코드가 하고(I27), 판단이 필요할 때만 그 대화의 턴을 연다.

선택 기능(웹 대화, agy 워커, `!council` 협의, 원격 호스트 위임)은 켜지 않아도 되지만, 켜면 §3의 불변식을 똑같이 지킨다. 선택 기능이라는 이유로 느슨한 길을 두지 않는다.

## 11. 결정 기록

이미 내린 큰 결정이다. 뒤집으려면 여기 한 줄을 고치는 PR에서 이유를 적는다.

| # | 결정 | 이유 | 버린 대안 |
| --- | --- | --- | --- |
| D1 | omp는 import하지 않고 자식 프로세스의 stdio RPC로만 쓴다 | omp가 자주 바뀌어도 계약 한 곳(`src/omp/rpc-client.ts`)만 맞추면 된다. omp 판올림을 jabbu 판올림과 따로 시험한다 | omp 라이브러리로 묶기, 포크 |
| D2 | 상태는 SQLite 파일 하나에 둔다 | 오너 한 명·데몬 하나라 서버형 DB가 필요 없다. 백업·복구·되돌림이 파일 복사다 | 서버형 DB, 메모리 상태 + 주기 저장 |
| D3 | 먼저 장부에 적고 나서 일한다(write-ahead) | 죽은 자리에서 다시 시작해도 "보냈는지 모름"을 장부로 가를 수 있다 | 메모리 큐, 보낸 뒤 기록 |
| D4 | 턴은 많아야 한 번 넣는다. 모르면 멈추고 오너에게 묻는다 | 같은 지시가 두 번 실행되는 것이 한 번 빠지는 것보다 나쁘다(커밋·배포·삭제) | 적어도 한 번 + 중복 제거 |
| D5 | 대화(origin)마다 직렬 액터 하나, 대화끼리는 독립 | 순서와 단일 턴을 잠금 없이 보장한다. 한 대화의 지연이 다른 대화를 막지 않는다 | 전역 큐, 대화 안 병렬 턴 |
| D6 | 데몬은 홈마다 하나, 여러 봇은 홈을 나눈다 | 장부·세션·비밀의 주인이 하나다 | 한 데몬에 여러 봇 |
| D7 | 승인 카드는 되돌리기 어렵거나 밖으로 나가는 일에만 띄운다. 되돌릴 수 있는 일은 하고 나서 되돌리는 법을 보고한다 | 묻는 횟수가 편의를 깎는다. 카드가 많으면 읽지 않고 누른다 | 모든 쓰기에 승인, 승인 없음 |
| D8 | 건강 게이트와 하루 비용 상한은 알리기만 한다. 멈추는 것은 동결(자율 행), 쿼터 게이트(한도에 닿은 공급자의 새 레인·`[TASK]` 시작), 턴 비용 상한의 3배(그 턴)뿐이다. 하루 비용 상한을 넘어도 턴을 막지 않는다 | 감시가 틀렸을 때 오너의 일을 막으면 안 된다 | 게이트가 열리면 턴 차단 |
| D9 | 계층·줄 수·패턴은 기준선 + 악화 금지로 지킨다. 기준선은 내려가기만 한다 | 한 번에 다 고칠 수 없는 부채를 늘리지 않으면서 PR을 막지 않는다 | 전면 금지(큰 리팩터 선행), 규칙 없음 |
| D10 | 문서의 사실은 기계가 코드와 대조한다 | 문서가 낡으면 에이전트가 낡은 규칙을 따른다 | 사람 리뷰에 맡기기 |
| D11 | 긴 일은 대화 밖(레인·`[TASK]`)으로 떼고, 완료는 커밋과 다시 돌린 검사로 판정한다 | 대화 컨텍스트가 커지면 느리고 비싸다. "다 됐다"는 말은 증거가 아니다 | 한 대화에서 끝까지, 모델의 자기 보고로 완료 |
| D12 | 개수 예산(§8의 id 행)은 지금 값에 고정하고 여유분을 두지 않는다. 늘리는 PR이 같은 PR에서 숫자를 올리고 이유를 적는다 | 여유분이 있으면 그만큼은 아무도 모르게 는다 | 여유분 10%, 예산 없음 |
| D13 | 긴 일의 기본 길은 `[TASK]` 위임이다. 작업 레인은 오너가 `작업:`으로 열 때와 스레드를 따로 가져야 할 때만 쓴다. 기준 문장은 `jabbu_dispatch` 설명 한 곳에 둔다 | 길이 둘이고 기준이 두 곳에 있으면 같은 말에 다른 길이 열린다 | 모델이 그때그때 고르기, 레인을 기본으로 |
| D14 | 같은 사유로 오너에게 두 번 묻지 않는다(I28). 답이 없으면 멈추고 기다린다. 코드가 건 멈춤은 오너가 들어온 것으로 세지 않는다. 오너가 다시 돌린 뒤에만 한 번 더 물을 수 있다 | 같은 카드가 되풀이되면 읽지 않고 누르거나 아예 안 본다 | 만료 뒤 다시 띄우기, 만료를 거절로 치고 워커에게 되돌리기 |
| D15 | 장부 이전은 더하기만 한다. 열 삭제·뜻 바꾸기는 하지 않고, 되돌림은 스냅샷 복원에 기댄다(§9) | 옛 코드가 새 장부를 읽다 틀리는 것보다 열지 않는 편이 안전하다 | 내려가는 이전 스크립트, 양방향 호환 |
| D16 | 지연·자원 예산은 보고와 판정 줄로만 본다. CI 필수 게이트는 잡음 없는 숫자(개수·추정 토큰)에만 건다 | 러너 잡음으로 빨개지는 게이트는 무시되기 시작하고, 그러면 다른 게이트도 같이 무시된다 | 지연 회귀를 필수 게이트로 |
| D17 | 계층 규칙은 눈에 띄는 방향부터 막는다(§2.1 표). 그림 전체를 규칙으로 올리는 일은 `ops`를 가른 뒤에 한다(§7). `ops`는 열린 PR이 거의 없을 때 한 번에 가른다. `ops`는 갈랐다(코어가 부르는 계산은 `turn`, 원자적 쓰기는 기반) | `ops`가 코어와 서로 import하는 동안에는 층 번호가 사실과 다르다. 틀린 그림을 규칙으로 굳히면 기준선만 커진다. 반쯤 옮긴 상태가 가장 헷갈린다 | 다섯 층 전체를 지금 규칙으로 올리고 위반을 모두 기준선에 넣기, 조금씩 나눠 옮기기 |
| D18 | 네 목표가 부딪히면 말 잘 알아먹는다 > 쓸데없는 토큰 소모 없다 > 빠르다 > 편하다(개수) 순으로 고른다. 불변식은 그 앞이다(§0) | 말을 못 알아들어 다시 시키면 그 턴이 통째로 낭비라 토큰도 더 든다. 지연은 운영 중앙값이 0.06초라 급하지 않고, 개수는 게이트가 이미 막는다 | 순서를 두지 않고 그때그때 정하기, 토큰을 맨 앞에 두기 |
| D19 | 그대로 전하면 되는 알림(반영 결과)은 코드가 올린다(I27). 끼워 넣은 글은 그 대화의 턴이 도는 동안 오면 그 턴에 합류하고 턴을 따로 열지 않는다. 합치려고 기다리지는 않는다 | 영수증을 읽어 옮기기만 하는 턴은 토큰 낭비다. 모았다가 보내면 급한 알림이 늦는다 | 지금 그대로 두기, 몇 분 모았다가 한 번에 보내기 |
| D20 | 동결은 끼워 넣은 `[자동 후속]` 글도 멈춘다(I18). 오너가 손으로 끼워 넣은 글은 멈추지 않는다 | 동결은 봇이 스스로 벌이는 일을 멈추는 스위치이고, `[자동 후속]`은 봇이 스스로 연 턴이다 | 끼워 넣은 글을 전부 멈추기, 지금 그대로 두기 |
| D21 | 회고·교정은 기록에서 끝내지 않고 오너 승인·증거·반증선을 거쳐 규칙·코드·스킬로 닫는다. 봇이 규칙·성격을 자동으로 고치지 않는다 | 기록만 쌓이면 같은 문제가 되풀이되고, 자동 규칙 수정은 오판이 규칙으로 굳어 회귀를 만든다 | 기록만 남기고 수동 검토에 맡기기, 회고가 규칙·스킬을 자동으로 덮어쓰기 |

## 12. 게이트 목록

`bun run check`는 아래를 차례로 돌리고 하나라도 실패하면 멈춘다. CI(`.github/workflows/ci.yml`)의 필수 잡 `static`이 이것과 `bun run knip`, `bun scripts/check-repo-hygiene.ts`, `bun scripts/tla-check.ts --strict`를 돌리고, 필수 잡 `test`가 전체 시험을 같은 시각에 따로 돌린다.

| 게이트 | 막는 것 | 기준선·표지 |
| --- | --- | --- |
| biome, tsc | 형식·린트·타입 오류, import 순환 | `biome.json` |
| `src/dev/test-sleeps.ts` | 시험에 새로 넣은 고정 sleep | `// sleep-ok: <이유>` |
| `src/dev/check-loc.ts` | 기준선+5줄을 넘는 `src` 파일, 400줄을 넘는 새 파일, 상한을 넘는 `src`·`scripts` 총줄과 `test` 총줄(`.ts`·`.mts`·`.js`를 센다. `.json`·`.snap` 같은 생성 파일·픽스처는 세지 않는다), PR에서 `loc-raise` 라벨 없이 올린 상한 | `src/dev/loc-baseline.json`, `src/dev/loc-total.json`, 라벨 `loc-raise` |
| `src/dev/check-layers.ts` | §2.1 표의 계층 역참조, omp 패키지 import | `src/dev/layer-baseline.json` |
| `src/dev/check-patterns.ts` | 빈 catch, `as unknown as`, 손으로 짠 tmp+rename | `src/dev/pattern-baseline.json`, `// catch-ok:`, `// atomic-ok:` |
| `scripts/tla-covered.ts` | TLA+ 모델이 덮는 파일을 모델 확인 없이 바꾸기 | `spec/tla/mailbox/covered.blobs`, `spec/tla/land/covered.blobs` |
| `src/dev/prompt-size.ts` | 바닥글·회상 총량이 상한을 넘기 | `src/dev/prompt-size-baseline.json`, `check`의 `--max-ratio` |
| `src/dev/check-doc-drift.ts` | 문서가 말하는 명령·설정 키·경로·링크·환경변수·게이트가 코드에 없기, 모듈 지도에 없는 디렉터리, 모듈 지도의 파일이 그 행의 디렉터리에 없기 | — |
| `src/dev/check-doc-drift-skeleton.ts`(위 검사가 부른다) | 이 문서의 불변식 게이트 칸·TLA+ 이름·계층 규칙 표·보호 구역·이 목록이 코드와 다르기, §8의 id 행이 지금 값과 다르기, 문서에 없는 명령·호스트 도구 | 이 문서의 표 |

`bun run check` 밖에서 도는 것: `bun run knip`(쓰이지 않는 export), `scripts/check-repo-hygiene.ts`(큰 파일·충돌 표지), `scripts/tla-check.ts`(모델 검사), `scripts/check-finding-gate.ts`(리뷰 지적 PR의 게이트 선언), `scripts/main-green.ts`(연속 머지), 야간 속성 시험·UI 스모크(`.github/workflows/nightly-quality.yml`), 벤치 보고(`.github/workflows/bench.yml`).

게이트를 느슨하게 하는 변경(규칙·패턴 삭제, 기준선 올리기, 예산 올리기, 건너뛰기 조건 추가)은 그것만 담은 PR로 보내고 이유를 본문에 적는다.

## 13. 이 문서를 같이 고쳐야 하는 변경

아래에 해당하는 PR은 같은 PR에서 이 문서의 해당 절을 고친다. 고치지 않으면 대부분 `bun run check`가 먼저 실패한다.

| 변경 | 고칠 절 | 기계가 잡는가 |
| --- | --- | --- |
| `src` 바로 아래 디렉터리를 더하거나 지운다 | §2 모듈 지도, §2.1 | 예 |
| 계층 규칙을 더하거나 뺀다 | §2.1 표, §7 | 예 |
| 불변식을 더하거나, 그 게이트를 더하거나 지운다 | §3 | 예(게이트 칸의 파일·규칙이 실제로 있는지) |
| TLA+ 모델의 규칙을 더하거나 이름을 바꾼다 | §3 | 예 |
| 보호 구역 목록을 바꾼다 | §4 | 예 |
| 새 종류의 확장을 넣는다(§5 표에 없는 자리) | §5 | 아니요(리뷰) |
| CLI 명령·채팅 명령·호스트 도구·설정 키·건강 게이트·런타임 의존 패키지를 더하거나 뺀다 | §8 예산, 사용 설명서 | 예 |
| 착지 전 표시가 붙은 규칙을 코드가 따르게 한다 | 그 줄의 표시, §8 `pending-landings`, §7의 해당 부채 | 예(개수) |
| 프롬프트에 붙는 조각을 더하거나 상한을 바꾼다 | §1.3, §8 | 총량과 상한 상수 유무 |
| `bun run check`에 단계를 더하거나 뺀다 | §12 | 예 |
| 신뢰 경계를 넘는 새 길을 연다(새 소켓·포트·원격·도구) | §1.2, §4 | 아니요(리뷰) |
| §10의 "하지 않는 것"에 닿는 기능 | §10을 고치는 PR이 먼저 | 아니요(리뷰) |
| §11의 결정을 뒤집는다 | §11 | 아니요(리뷰) |
