# jabbu-pocket 설계 코어

[← README](../README.md) · [사용 설명서](guide.md) · [기여 안내](../CONTRIBUTING.md)

PR이 수십 개 붙어도 바뀌지 않아야 하는 결정만 적는다. 동작 설명은 [사용 설명서](guide.md), 현황판 API 지도는 [기능 지도](feature-map.md), 성능 재는 법은 [성능 측정](measurements.md)에 있다.

1. **리뷰 근거.** 이 문서의 한 줄과 어긋나는 PR은 그 줄을 같은 PR에서 고치거나(§13) 받지 않는다. 문서에 없는 취향은 거절 사유가 아니다.
2. **기계가 먼저 본다.** 불변식·계층 규칙·보호 구역·예산은 `bun run check`가 코드와 대조한다(§12). "게이트 없음"인 줄만 리뷰어가 직접 본다.
3. **어긋나면 코드와 게이트가 기준.** 문서가 틀렸으면 같은 PR에서 고친다. 예외는 '착지 전' 표시가 붙은 줄이다(정했지만 코드가 아직 안 따름). 줄 수는 §8 `pending-landings`로 세고, 코드를 맞추는 PR이 표시를 지우고 예산을 내린다.
4. **번호로 가리킨다.** 불변식 `I<번호>`, 결정 `D<번호>`를 PR 본문·코드 주석·리뷰에서 인용한다. 번호는 이어 붙이고 다시 쓰지 않는다.

## 0. 품질 목표

네 목표는 §3 불변식 안에서만 겨룬다. 불변식을 깨서 빨라지거나 싸지는 변경은 받지 않는다. 부딪히면 **말 잘 알아먹는다 > 쓸데없는 토큰 소모 없다 > 빠르다 > 편하다(개수)** 순으로 고른다(D18).

| 목표 | 뜻 | 내려가는 곳 |
| --- | --- | --- |
| **빠르다** | 글이 omp에 닿기까지·명령이 뜨기까지·유휴 자원이 작다 | §8 지연·자원 예산 |
| **편하다** | 설치 단계·명령·설정 키·오너에게 묻는 횟수가 늘지 않는다. 실패하면 스스로 복구하고, 못 하면 한 번만 알린다 | §8 표면 예산, I1·I2·I17·I18·I22 |
| **말 잘 알아먹는다** | 오너의 짧은 글에 맥락(스레드·자리·지난 대화)이 정해진 순서로 붙는다. 같은 규칙을 두 곳에서 다르게 말하지 않는다 | §1.3, I25·I26 |
| **쓸데없는 토큰 소모 없다** | 모델 없이 끝낼 일은 코드가 끝낸다. 프롬프트 조각은 §1.3 표에 상한(없으면 `상한 없음`)과 함께 적고, 캐시를 깨는 변동 값은 맨 끝에만 둔다 | §8 토큰 예산, I25·I26·I27 |

## 1. 한 줄 요약

오너의 채팅 메시지를 **장부(SQLite)에 먼저 적고**, 대화(origin)마다 하나뿐인 **직렬 액터(`OriginMailbox`)** 가 그 행을 omp 자식의 턴으로 넘기고, 답을 **전달 장부(deliveries)** 에 적은 뒤 채널 어댑터의 **펌프**가 플랫폼에 보낸다. 모든 상태 변화는 장부 전이로 남아 재시작·충돌 뒤에도 같은 장부에서 이어 간다.

```
Discord ──▶ adapter ──▶ CoreSink(daemon-sink) ──▶ inbound(pending)
  OriginRouter ──▶ OriginMailbox(origin당 하나, 직렬): sending(write-ahead) → prompt/steer
  ──▶ OmpSessionDriver ──▶ omp --mode rpc (stdio) ──▶ final ──▶ answered + deliveries(pending)
  ──▶ pump(claim → send → confirm/fail/defer) ──▶ Discord
```

### 1.1 시스템 경계

- **안:** 데몬 한 개(홈마다 하나)와 그 omp·agy 자식, 장부 `jabbu.db`, 세션 디렉터리, 루프백 현황판, 같은 유닉스 사용자의 `jabbu-pocket` 명령.
- **밖:** Discord, 모델 공급자(omp가 부른다. jabbu는 직접 부르지 않는다), 원격 위임 호스트(ssh), GitHub(`gh`), 위키 클라이언트, (선택) 메모리 임베딩 서버(`jabbu-pocket omp embedding`이 설정·검사·backfill 때만 부른다. 평소 임베딩은 omp가 부른다).
- jabbu는 omp 위의 **운영 계층**이다. 추론·도구 실행·압축·모델 폴백은 omp의 일이고, jabbu는 결과를 장부로 받아 전달·승인·위임·감시를 한다.

### 1.2 신뢰 경계

경계를 넘는 입력은 넘는 자리에서 한 번 검사한다. 안쪽 코드는 다시 검사하지 않고 경계를 우회하는 길을 만들지 않는다.

| 경계 | 믿는 것 | 믿지 않는 것 | 지키는 곳 |
| --- | --- | --- | --- |
| 사람 → 채널 | 설정한 오너 한 명의 사용자 ID | 다른 사용자의 글·버튼·파일. 피어 봇(`channels.discord.peerBots`)의 글은 받되 명령·끼어들기로 치지 않고 도구를 줄인다 | `src/core/normalize.ts`(`isOwner`), `src/discord/adapter.ts`, `src/daemon/daemon-host-tools.ts`(`peerTouched`) |
| 채널 → 데몬 | 어댑터 계약(`ChannelAdapter`·`ChannelPort`)이 정규화한 행 | 인용·전달·첨부 속 글(울타리·경고를 붙여 지시로 읽지 않게 한다), 같은 메시지 id의 재전송 | `src/core/normalize.ts`(`wrapQuoted`), `src/safety/injection.ts`, `src/store/db.ts`(`recordInbound`) |
| 데몬 → omp 자식 | 공개 stdio RPC 프레임 | omp 내부 구현(import 안 함). 자식은 데몬과 같은 유닉스 사용자라 OS 권한으로 격리되지 않는다 | `src/omp/rpc-client.ts`, `src/omp/env.ts`(`buildChildEnv`: 자식 환경에서 예약 접두 변수 제거), `src/safety/prompt.ts`(바닥글) |
| omp 자식 → 데몬 | 호스트 도구 호출(`HostToolDef`)뿐 | 도구 인자(비밀 경로·위험 명령·피어가 건드린 대화). 되돌릴 수 없는 일은 승인 카드로 오너에게 돌린다 | `src/safety/host-tools.ts`, `src/safety/approval.ts`, `src/safety/forbidden-paths.ts` |
| agy 자식 → 데몬(로컬 MCP) | `127.0.0.1` + origin별 1회용 Bearer 토큰 | 비-루프백 `Host`, cross-site 요청, 도구 인자(`hostToolsFor` 가드 그대로 통과) | `src/daemon/host-mcp-server.ts`, `src/safety/host-guard.ts` |
| 로컬 프로세스 → 데몬 | 같은 사용자의 `0600` 유닉스 소켓 | 루프백 밖 HTTP, 허용 안 한 `Host`, 웹 쓰기 요청 | `src/daemon/ipc.ts`, `src/safety/host-guard.ts` |
| 데몬 → 릴리즈 원격 | 설치 체크아웃의 `origin`(`jb update`가 받는 곳) | 태그 이름(`vX.Y.Z`만 알린다). 알림은 알리기만 하고 설치는 오너가 버튼을 눌러야 한다(I8: 오너 아닌 클릭은 어댑터와 싱크가 거절). `releaseNotice: false`면 묻지 않는다 | `src/daemon/daemon-release-notice.ts`, `src/ops/release-notice.ts` |
| 데몬 → 원격 호스트 | 오너가 설정한 `dispatchHosts`의 ssh 대상 | 원격이 돌려준 글(완료 증거로 치지 않는다) | `src/dispatch/ssh-omp-runtime.ts`, `src/config-keys.ts` |
| CLI → 메모리 임베딩 서버(선택) | 오너가 고른 주소(`--url`) 또는 루프백 `127.0.0.1:<port>`의 `jabbu-embed` 컨테이너. 내려받은 모델은 고정 sha256과 같을 때만, 이미지는 digest 고정 | 입력마다 하나·같은 길이의 유한 수가 아닌 응답(저장하지 않음), 그 사이 바뀌거나 대체된 기억(옛 글의 벡터를 쓰지 않음). API 키는 omp 설정(`omp config set`의 인자)과 `--local`의 0600 키 파일에만 쓰고 출력·로그에 내지 않는다. 쓰기가 실패하면 쓰기 전 값으로 되돌린다 | `src/cli/omp-embedding-backfill.ts`(`embedTexts`), `src/cli/omp-embedding-local.ts`(`ensureModel`), `src/cli/omp-embedding.ts` |
| 비공개 → 공개 | 누출 검사를 통과한 diff | 토큰·개인 경로·denylist 낱말이 든 변경, 로그·DB·채팅으로 나가는 비밀 원문 | `src/release/leak-check.ts`, `src/redact.ts`, `src/safety/secret-index.ts` |

### 1.3 입력 계보

오너 글 하나가 모델에 닿을 때 붙는 조각과 순서는 고정이다. 새 조각은 이 표에 행과 상한을 같이 넣는다(I26).

| 어디 | 조각(순서대로) | 언제 | 상한 | 만드는 곳 |
| --- | --- | --- | --- | --- |
| 시스템 프롬프트(자식 띄울 때 한 번) | 정적 바닥글 | 자식마다. 캐시가 살아 있으면 정적 바닥글·오너 문서는 앞서 쓴 본을 그대로 쓴다. 동적 바닥글에는 대화 종류에 따라 달라지는 줄만 든다(본문 채널, 레인 채널 없음, 온보딩, 피어, 모니터 시간대 오프셋). 스레드·시각마다 달라지는 값은 넣지 않는다(I25) | 고정 문구 | `src/safety/floors-text.ts`, `src/safety/prompt.ts`(`spawnSystemPrompt`) |
| 시스템 프롬프트(자식 띄울 때 한 번) | 오너 문서(soul·owner·컨텍스트맵·persona) | 위와 같다 | 상한 없음 | `src/safety/prompt-files.ts` |
| 시스템 프롬프트(자식 띄울 때 한 번) | 동적 바닥글(`## 이 대화`) | 위와 같다 | 상한 없음 | `src/safety/prompt.ts`(`FloorsDynamicLine`) |
| 도구 정의 | 대화 종류에 맞는 호스트 도구 스키마 | 자식 수명 동안 고정 | 상한 없음 | `src/daemon/daemon-host-tools.ts`(`hostToolsFor`) |
| 턴 글(새 턴) | `[inject 대상]` 줄(Discord 대화만. 이 대화·스레드로 글을 끼워 넣을 주소) | 조각마다 조건이 다르다. `[현재 요청]` 표지는 앞에 조각이 하나라도 붙을 때만 넣는다. 끼어든 글(steer)에는 `[inject 대상]` 줄·"앞의 답을 보기 전에 쓴 글" 안내·스레드 맥락·"마지막 답에 답을 넣으라"는 안내만 붙고 회상·자리·게시판은 붙지 않는다. `/`로 시작하는 글에는 아무것도 붙이지 않는다(omp가 명령으로 읽는다) | 고정 문구 | `src/safety/inject-target.ts` |
| 턴 글(새 턴) | 피어 안내 | 피어 봇 글이 들어온 뒤의 첫 턴 | 고정 문구 | `src/safety/prompt.ts`(`peerTouchedTurnNotice`) |
| 턴 글(새 턴) | 세션 맥락(새 세션·회전·콜드 재개의 첫 글만. 회전과 콜드 재개는 떠나는 세션의 문답을 `sessionExchanges` 하나로 고른다) | 위와 같다 | 상한 없음 | `src/core/mailbox-cold-resume.ts` |
| 턴 글(새 턴) | 플랫폼 스레드 맥락 | 위와 같다 | `MAX_THREAD_ROOT_CHARS`·`MAX_THREAD_ANSWERS` | `src/core/mailbox-thread-context.ts` |
| 턴 글(새 턴) | 자리·용도 | 위와 같다 | `TOPIC_MAX`·`PLACE_NAME_MAX` | `src/core/mailbox-thread-context.ts` |
| 턴 글(새 턴) | 회상 블록 | 위와 같다 | `MAX_BLOCK_BYTES` | `src/core/recall.ts` |
| 턴 글(새 턴) | 게시판 새 글 | 위와 같다 | `BOARD_NOTICE_POSTS`·`BOARD_NOTICE_POST_CHARS` | `src/lanes/board-notice.ts` |
| 턴 글(새 턴) | `[현재 요청]` + 오너 원문(답장 대상·인용·첨부 경로 포함) | 위와 같다 | 상한 없음 | `src/core/mailbox.ts`, `src/core/turn-prompt-guard.ts` |

맥락은 origin 단위로 이어진다. origin 키는 `플랫폼/종류/대화[/t/스레드]`(`src/core/origin-key.ts`)이고 origin마다 세션 디렉터리와 epoch가 하나다(`src/core/origin.ts`). 새 세션이 되는 길은 `!new`, `!resume`, 콜드 재개 회전(`coldResumeRotateTokens`: 식은 캐시 위의 큰 대화), 세션 파일 크기 회전, 모니터 발사뿐이다(`src/core/mailbox-cold-resume.ts`). 재시작과 모델 전환은 세션을 바꾸지 않는다.

일을 어디서 할지는 두 군데서만 정한다. **코드:** 채팅 명령(`src/core/types.ts`의 `parseCommand`), `작업:` 첫 줄(`src/lanes/trigger-format.ts`), 레인 스레드의 `멈춰`·`계속`, 일반 대화에서 도는 턴이 있을 때 메시지 전체가 `멈춰`·`그만`·`중지`·`중단`·`stop`이면 `!stop`으로 처리(첨부·편집 글 제외). **모델:** `jabbu_work_start`(작업 레인)와 `jabbu_dispatch`(단발·원격 호스트 자유 형식 worker). 모델이 고르는 갈림길의 기준 문장은 한 곳에만 둔다(I26).

긴 일의 길은 작업 레인이다(D13). 다른 저장소의 구현도 레인으로 연다(자기 worktree·브랜치에서 돌고 PR로 머지된다). 이 기준 문장은 `jabbu_dispatch` 도구 설명 한 곳에만 두고 바닥글·`jabbu_work_start` 설명에는 적지 않는다.

### 1.4 용어

| 낱말 | 뜻 |
| --- | --- |
| 홈 | 봇 하나의 상태 디렉터리(설정·장부·세션·비밀). 데몬 하나가 주인 |
| 장부 | 홈의 `jabbu.db`(inbound·deliveries·승인·작업·모니터 행) |
| origin | 대화 하나. 세션·순서·턴의 단위 |
| epoch | origin의 세션 세대. `!new` 같은 사건으로 오르고 옛 세대의 답은 버린다 |
| 끼어들기(steer) | 도는 턴에 오너 글을 넣는 것 |
| 자율 행 | 오너의 말 없이 봇이 여는 inbound 행: 피어 봇 글, 모니터 대화 행, 레인의 자동 지시, `[자동 후속]`으로 시작하는 끼워 넣은 글(`src/core/mailbox-types.ts`의 `isAutonomousRow`) |
| 끼워 넣은 글 | `jabbu-pocket inject`로 넣은 글. 그 대화의 턴이 돌고 있으면 합류(끼어들기), 없으면 턴을 연다. `[자동 후속]`(백그라운드 일이 끝났을 때)은 자율 행이고, 오너가 손으로 넣은 글은 오너 글이다 |
| 바닥글 | omp 시스템 프롬프트 뒤에 붙이는 규칙 글(`--append-system-prompt`) |
| 호스트 도구 | 데몬이 omp 자식에게 내주는 `jabbu_` 도구 |
| 작업 레인 | 스레드 하나 + 자기 worktree·브랜치에서 도는 omp 세션 |
| 자동 머지 | 레인의 변경을 PR → 검사 → 머지로 기준 브랜치에 넣는 일 |
| 동결 | 자율 행·원격 위임·자동 머지를 멈추는 스위치. 오너의 대화는 멈추지 않는다 |
| 피어 | 같은 서버의 다른 봇(오너가 아니다) |

## 2. 모듈 지도

| 디렉터리 | 맡는 일 |
| --- | --- |
| `src/main.ts`, `src/cli/` | 명령줄 진입점. 명령은 `index.ts`의 `COMMANDS` 표에 있고 모듈은 실행할 때 읽는다(§8 콜드 스타트). 실패 글과 종료 코드로 끝맺는 일은 `command.ts`, 데몬에 묻고 기다리는 일은 `ask-daemon.ts`가 맡는다. 사용법 줄은 잎 모듈 `usage.ts`에만 있어 도움말이 명령 모듈을 읽지 않는다 (파일: `src/cli/index.ts`, `command.ts`, `ask-daemon.ts`, `help.ts`, `usage.ts`) |
| `src/daemon/` | 배선: store·라우터·어댑터·유닉스 소켓·타이머, 시작 시 복구·종료 시 drain, 대화별 호스트 도구 선택, 드라이버 팩토리. 켜질 때 쓸 모듈을 모두 읽어 둬(`preload-modules.ts`) 그 뒤 설치본 파일이 바뀌어도 새 코드가 섞이지 않는다 (파일: `daemon.ts`, `recovery.ts`, `daemon-sink.ts`, `daemon-host-tools.ts`, `bot-driver.ts`, `daemon-promises.ts`) |
| `src/core/` | 대화 하나의 직렬 액터(`OriginMailbox`)·origin 라우팅, 채팅 명령, 세션 epoch, 턴 글 조립, 회상, 자식 트리 종료, 파일 감시 (파일: `mailbox.ts`, `origin.ts`, `recall.ts`, `terminate-tree.ts`, `promise-parse.ts`) |
| `src/omp/` | omp·agy 자식과의 경계. omp 패키지를 import하지 않고 공개 stdio RPC만 말한다. 새 대화용으로 미리 띄운 omp 하나도 여기서 쥔다. 모양을 모르는 값은 `type-guards.ts`의 함수(`rec`·`str`·`num`·`list`·`entriesOf`)로 읽는다. omp가 보낸 글의 모양은 `rpc-frames.ts`의 표로 읽고, 자식 하나(`Life`)와 턴 하나(`Turn`)의 상태는 `rpc-driver.ts`만 쥔다 (파일: `driver.ts`, `rpc-driver.ts`, `rpc-client.ts`, `rpc-frames.ts`, `rpc-tools.ts`, `rpc-child.ts`, `standby.ts`, `agy-driver.ts`, `type-guards.ts`) |
| `src/channel/` | 플랫폼 무관 어댑터 계약과 공용 전달 펌프 (파일: `adapter.ts`, `port.ts`, `pump.ts`) |
| `src/discord/` | Discord 어댑터(게이트웨이·REST·카드·백필) (파일: `adapter.ts`) |
| `src/store/` | 장부: 스키마, 상태 전이, 행 읽기·쓰기 (파일: `db.ts`, `table.ts`, `transitions.ts`, `schema-version.ts`) |
| `src/safety/` | 승인·질문 카드, 호스트 도구, 비밀 색인, 인젝션 경고, 바닥글, 업로드 금지 경로 (파일: `approval.ts`(카드의 생애), `open-ask.ts`(열린 물음 하나), `approval-card.ts`(카드 글·버튼), `dialog.ts`(omp 물음 하나를 카드로 묻고 답을 돌려주는 순서), `choice.ts`(물음 종류별 카드. `ask`는 `choice-ask.ts`, `form`은 `form-choice.ts`), `host-tools.ts`, `prompt.ts`) |
| `src/redact.ts`, `src/redact-json.ts` | 비밀 마스킹(로그·DB·전송 전부). 도구 인자는 `redact-json.ts`가 JSON으로 바꾸기 전에 가린다 |
| `src/atomic-write.ts` | 상태 파일의 임시 파일+rename 쓰기 |
| `src/attempt.ts` | 던진 오류를 값으로 바꾸기(`attempt`), 오류의 글과 코드 읽기(`errorMessage`·`errorCode`) |
| `src/lanes/`, `src/dispatch/` | 작업 위임: 작업 레인(worktree·검사 판정·PR·머지), `jabbu_dispatch`, 원격 호스트 위임, `!council`, `!repair` 격리 진단 (파일: 공개 함수만 단계로 잇는 `manager.ts`, 레인 관리자의 잠금과 상태가 모두 사는 `core.ts`, 단계 함수 `manager-start.ts`(시작)·`manager-settle.ts`(완료 판정과 닫기)·`manager-announce.ts`(리뷰와 카드)·`manager-landing.ts`(반영·폐기)·`manager-tick.ts`(주기 작업), 반영의 끝 `finishLanding`이 있는 `manager-result.ts`, `checker.ts`, `tool.ts`, `council.ts`, `repair.ts`) |
| `src/monitors/` | cron·at·script 트리거 모니터 (파일: `scheduler.ts`, `spec.ts`) |
| `src/turn/` | 턴마다 코어가 부르는 계산: 비용·턴 상한, 캐시 감시, 시작 여유, 사용량 읽기 (파일: `cost-cap.ts`, `turn-cap.ts`, `cache-monitor.ts`) |
| `src/ops/` | 운영 명령: apply·백업·복구·gc·건강 게이트·동결·쿼터 게이트와 한도 회복. 건강 게이트는 하나마다 판정 함수 하나이고 `gates.ts`가 모은다. `key=value` 표지 파일은 `stamp.ts`가 읽는다 (파일: `apply.ts`, `gates.ts`, `freeze.ts`, `quota-gate.ts`, `quota-recovery.ts`, `stamp.ts`) |
| `src/dashboard/` | 루프백 전용 **읽기 전용** 현황판. 공용 읽기는 `file-tail.ts`(파일 끝), `conversation-page.ts`(대화 쪽 나누기), `session-records.ts`(세션 기록 한 줄), `read-db.ts`(열어 둔 장부)에 있다 (파일: `server.ts`, `snapshot.ts`, `file-tail.ts`, `conversation-page.ts`, `session-records.ts`, `read-db.ts`) |
| `src/review/`, `src/wiki/` | 개선 후보 장부 접기·실험 장부 보관·`omp sync`의 스킬 파일 보호, 위키 노트 outbox |
| `src/onboarding/` | 첫 실행 온보딩 상태와 그동안의 쓰기 도구 가드 (파일: `state.ts`, `guard.ts`, `tools.ts`) |
| `src/brief/` | 모델 턴 없이 만드는 아침 브리핑 (파일: `collect.ts`, `render.ts`) |
| `src/release/` | 공개로 나가는 변경의 누출 검사 (파일: `leak-check.ts`) |
| `src/config*.ts` | 설정 읽기·검증·옛 키 거부 (파일: `config.ts`, `config-keys.ts`, `config-schema.ts`, `config-files.ts`) |
| `src/dev/`, `scripts/` | 저장소 게이트(§12) (파일: `check-layers.ts`, `check-patterns.ts`, `check-doc-drift.ts`) |

### 2.1 계층과 의존 방향

import는 아래 그림의 아래쪽으로만 향한다. 위가 필요하면 공용 타입·순수 함수를 아래로 내리거나, 아래가 인터페이스를 선언하고 위가 주입한다.

```
진입     main.ts · cli
배선     daemon
표면     discord · dashboard
작업     monitors · dispatch · lanes · review · wiki · ops · onboarding · brief
코어     store · channel · omp · safety · core · turn
기반     src 바로 아래 파일(config · log · redact · time · atomic-write · attempt) · release
   (dev는 어느 런타임 층도 import하지 않는다)
```

`ops`는 작업 줄이다(코어가 부르는 계산은 `turn`, 원자적 쓰기는 `atomic-write`로 갈랐다). `ops`가 import하는 `daemon`·`cli`는 없다.

`src/dev/check-layers.ts`가 **막는** 것은 아래 표가 전부다. 표는 그림에서 계산한다(`LAYER_ROWS`): 각 층은 자기보다 위 층을 import할 수 없다. 같은 줄 안은 규칙이 없고, 표면 줄의 `discord`→`dashboard`만 막는다. `src/main.ts`는 진입층 `main`이다. 층 번호 없는 디렉터리에 파일이 생기면 검사가 실패한다. 이 표는 그 파일의 `FORBIDDEN_LAYERS`와 같아야 한다(`src/dev/check-doc-drift-skeleton.ts`).

| 계층 | import하면 안 되는 계층 |
| --- | --- |
| `main` | (없음) |
| `cli` | (없음) |
| `daemon` | `main` `cli` |
| `discord` | `main` `cli` `daemon` `dashboard` |
| `dashboard` | `main` `cli` `daemon` |
| `monitors` | `main` `cli` `daemon` `discord` `dashboard` |
| `dispatch` | `main` `cli` `daemon` `discord` `dashboard` |
| `lanes` | `main` `cli` `daemon` `discord` `dashboard` |
| `review` | `main` `cli` `daemon` `discord` `dashboard` |
| `wiki` | `main` `cli` `daemon` `discord` `dashboard` |
| `ops` | `main` `cli` `daemon` `discord` `dashboard` |
| `onboarding` | `main` `cli` `daemon` `discord` `dashboard` |
| `brief` | `main` `cli` `daemon` `discord` `dashboard` |
| `store` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `channel` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `omp` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `safety` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `core` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `turn` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` |
| `(root)` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` `store` `channel` `omp` `safety` `core` `turn` |
| `release` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` `store` `channel` `omp` `safety` `core` `turn` |
| `dev` | `main` `cli` `daemon` `discord` `dashboard` `monitors` `dispatch` `lanes` `review` `wiki` `ops` `onboarding` `brief` `store` `channel` `omp` `safety` `core` `turn` `(root)` `release` |

- 같은 검사가 omp 패키지 import(I7)도 막는다.
- 역참조 기준선 `src/dev/layer-baseline.json`은 비었고 줄어들기만 한다(`layer-baseline`, §8).
- `src/store/db.ts`는 위층 장부를 import하지 않는다: `src/monitors/store-ledgers.ts`가 import될 때 `registerStoreLedgers`로 생성 함수를 등록하고 `declare module`로 `store.monitors`·`store.tasks` 타입을 붙인다.
- `Store` 생성자가 `migrateSchema` 뒤·`recoverInflight` 앞에 그 함수를 부르고(실패하면 연결을 닫는다), 모니터 정산은 좁은 뷰 `MonitorSettlement`(`src/store/monitor-settlement.ts`)로만 본다.
- `Store`를 만드는 두 모듈(`src/daemon/daemon-store.ts`, `src/ops/restore-verify.ts`; `check-backup-migrates`는 후자를 부른다)과 시험 preload(`test/preload.ts`), `scripts/ui-smoke.ts`, `scripts/soak.ts`, `scripts/check-structural-perf.ts`, `scripts/bench/harness.ts`가 그 파일을 import하며, 등록 없이 `Store`를 만들면 오류로 끝난다. `src/main.ts`는 import하지 않는다: `--version`·`--help`는 `config`도 `store-ledgers`도 로드하지 않는다(`src/cli/index.ts` fast-path).
- `brief`는 `DiscordTransport` 대신 자기가 읽는 필드만 담은 타입을 선언한다.

## 3. 코어 불변식

PR이 아래 중 하나를 깨면 기능이 맞아 보여도 받지 않는다. "게이트"는 깨질 때 실패하는 검사로, 실제로 있는 파일·TLA+ 규칙·스크립트만 적는다. 검사가 없거나 일부만 덮으면 "게이트 없음"으로 적고 리뷰어가 본다.

| # | 불변식 | 게이트 |
| --- | --- | --- |
| I1 | inbound 행은 omp 턴에 많아야 한 번 들어간다(`src/core/mailbox-sending.ts`의 write-ahead `sending`). 닿았을 수 있는 행은 `uncertain`으로 남고 자동 재전송하지 않는다. 부팅 복구만 `sending` 행을 세션 파일 증거(보내기 직전의 `entry_cursor` 뒤 entry, 다른 omp 프로세스의 점유 확인)로 가른다: 닿았음이 증명된 행은 `dispatched`로 되돌려 같은 복구가 답이나 끊김 공지로 정리하고, 닿지 않았음이 증명된 행은 재전송 기록(`uncertain_reason = boot_resend`)을 쓴 뒤 `pending`으로 돌려 행마다 한 번만 자동 재전송하며, 증거가 모자라면(entry를 남기지 않을 수 있는 omp 명령 `/…` 포함) `uncertain`이다. 푸는 길은 오너의 `!queue retry`·`!queue close`와, 도구를 안 부르고 실패했음이 세션 기록으로 증명될 때의 자동 닫기(`src/core/tool-free-recovery.ts`)뿐이다. 살아 있는 자식에 대한 런타임 park는 바뀌지 않는다 (지키는 곳: `src/daemon/recovery.ts`, `src/core/mailbox-boot-proof.ts`) | TLA+ `DispatchAtMostOnce`, `test/mailbox-sending.test.ts`, `test/boot-send-proof.test.ts` |
| I2 | pending 행은 결국 pending을 벗어난다(재시작 drain 중 들어온 행 포함). 동결 중인 자율 행은 풀릴 때까지 기다린다. `resumePending`을 시작 시와 60초마다(`src/daemon/daemon-pending-sweep.ts`) 부른다 (지키는 곳: `src/core/mailbox.ts`(`resumePending`)) | TLA+ `NoLostRow` |
| I3 | 한 origin의 새 턴은 받은 순서대로 시작하고 동시에 하나뿐이다. 순서 예외: 동결·쿼터로 보류된 행, 턴이 빌 때까지 기다리는 피어·!followup·`[자동 후속]` 행, 끼어들기 상한(4개) 초과로 다음 턴으로 넘긴 글, 명령, `!queue retry`로 되살린 행. 재시작 이어가기 행(`cut-<id>`)은 끊긴 턴의 자리에서, 재시작 동안 기다린 글보다 먼저 간다. 끊긴 턴 뒤에 온 `!stop`·`!new`가 같은 스레드에서 기다리고 있으면 이어가기 행을 만들지 않고(이미 있으면 버리고) 끊긴 행을 그 명령으로 닫는다 (지키는 곳: `src/core/mailbox.ts`(단일 promise 체인), `src/daemon/recovery.ts`(`heldCancelOf`)) | TLA+ `OriginFifo`·`SingleTurnPerOrigin` |
| I4 | 전달은 많아야 한 번 `confirmed`. Discord 답이 불확실하게 끝나면 그 스레드·채널 이력에서 이 봇이 시도 시각(시계 오차 5분 전) 뒤에 올린 메시지(webhook 아님, 일반 글 type 0 또는 같은 대상에 단 답글 type 19)로 본문·embed가 렌더 결과와 정확히 같은 것을 찾는다: 정확히 하나면(같은 대상에 본문·embed가 같은 다른 확인된 전달이 대조 창 안에 있으면 확정하지 않고 모름으로 둔다) 그 id로 `confirmed`(방금 실패한 한 파트만 확정으로 보고, 남은 파트가 있으면 그 진행을 원장에 먼저 쓴 뒤 거기서부터 이어서 보낸다), 0건이고 시도 시각에서 시계 오차만큼 뺀 범위까지 끝까지 읽었으며 같은 행에 자동 재전송 표지가 없을 때만 원장에 `auto_resend`를 먼저 쓰고 한 번 다시 보낸다. 2건 이상·같은 본문의 앞 파트가 있어 구분 못 함·못 읽음(권한 없음, 빈 페이지, 범위 부족)·순서 이상·봇 계정 불일치는 `failed_ambiguous`로 남아 오너(`ack`·`resend`)만 옮긴다. 429는 시도 횟수를 올리지 않는다. 확정 실패 5회, 또는 만든 지 24시간(429 대기 중이어도)이면 `expired` (지키는 곳: `src/store/transitions.ts`(`transitionDelivery`), `src/channel/pump.ts`, `src/discord/history-match.ts`) | TLA+ `DeliveryAtMostOnce`, `test/store-transitions.prop.test.ts`, `test/discord-delivery.test.ts` |
| I5 | 장부 상태는 정해진 전이로만 바뀐다(`INBOUND_TRANSITIONS`, `transitionDelivery`, `src/store/transitions.ts`). 새 상태·전이는 표와 TLA+ 모델을 같이 고친다 | `test/store-transitions.prop.test.ts`, `test/inbound-sending.test.ts` |
| I6 | 스키마(표·컬럼·인덱스)를 바꾸면 `SCHEMA_VERSION`(`src/store/schema-version.ts`)을 1 올린다. 더 새 스키마 DB는 쓰기 열기에서 `newer_schema`로 거부한다 (지키는 곳: `src/store/db-schema.ts`) | `test/schema-version.test.ts` |
| I7 | omp를 포크·패치·import하지 않는다. 공개 stdio RPC로만 말한다 (지키는 곳: `src/omp/rpc-client.ts`, `src/dev/check-layers.ts`) | `test/omp-mock.e2e.test.ts`(CI `e2e-omp-mock`: 진짜 omp + 가짜 모델). `test/omp-rpc.contract.test.ts`는 `JABBU_E2E_OMP=1`일 때만 돈다 |
| I8 | 사람은 오너 한 명만 받는다(`src/core/normalize.ts`의 `isOwner`). 오너가 아닌 사용자의 메시지·버튼·파일은 무시하거나 거절한다. 예외는 설정한 피어 봇(`channels.discord.peerBots`)의 서버 채널 멘션뿐이고, 그 글은 명령·끼어들기가 아니며, 피어 봇이 쓴 대화에서 새로 뜨는 자식은 줄어든 호스트 도구(파일 올리기·승인 요청·위임)만 받는다(재시작 뒤에도). 이미 떠 있던 자식은 제한 도구를 부르는 순간 거절된다. 등록 피어의 `wakeCommand`는 오너·이 봇·등록 피어의 멘션으로만 실행된다 (지키는 곳: 표 아래 I8 각주) | `test/discord-adapter.test.ts`, `test/peer-inbound.test.ts`. 오너가 아닌 사람의 첨부를 받지 않는 것을 직접 보는 시험은 없다 |
| I9 | 비밀값은 로그·DB·채팅 전송에 원문으로 나가지 않는다(omp 자식 환경은 `buildChildEnv`가 예약 접두 변수를 지운다). 마스킹은 끄는 스위치가 없다(`readUploadable` 포함). 공개로 나가는 diff는 머지 직전 누출 검사를 거친다 (지키는 곳: `src/redact.ts`, `src/safety/secret-index.ts`, `src/safety/host-tools.ts`(`readUploadable`), `src/release/leak-check.ts`) | `test/redact.test.ts`, `test/secret-index.test.ts` |
| I10 | 루프백 밖으로 여는 HTTP는 없다. `bind`는 `127.0.0.1`·`::1`만 허용한다(설정과 명령줄에서 거른다). 모든 요청의 `Host`를 먼저 보고, 현황판 라우트는 GET·HEAD만 받고 쓰기는 405다. 데몬 IPC는 `0600` 유닉스 소켓, 데몬은 홈마다 하나(`src/lock.ts` 잠금) (지키는 곳: `src/dashboard/server.ts`, `src/safety/host-guard.ts`, `src/config-keys.ts`, `src/cli/dashboard.ts`, `src/daemon/ipc.ts`) | `test/config.test.ts`, `test/dashboard.test.ts` |
| I11 | 되돌릴 수 없거나 밖으로 나가는 일은 승인 카드를 거친다. 승인 장부는 영속이고 두 번 눌러도 한 번만 반영한다 (지키는 곳: `src/safety/approval.ts`) | `test/approval-durable.test.ts`. "모두 카드를 거친다"는 쪽은 게이트 없음(리뷰) |
| I12 | 새 설정 키는 `LIVE`·`RESTART`·`CLI`(`src/config-keys.ts`) 중 하나에 선언한다. 지운 키는 조용히 무시하지 않는다. `removed`로 적은 키는 거부하고 `ignored`로 적은 키는 경고한다(`REMOVED`). `config.json` 저장(파일 감시)·SIGHUP·`reload`는 같은 `reloadConfig` 규칙으로 반영한다 (지키는 곳: `src/config-keys.ts`, `src/daemon/reload.ts`) | 컴파일(`JabbuConfig`가 선언에서 나온다), `test/reload.test.ts` |
| I13 | 모듈 import 순환 0건, 금지된 계층 역참조 신규 0건(§2.1), 쓰이지 않는 export 없음(`@public` 제외), 빈 catch·`as unknown as`·손으로 짠 tmp+rename 신규 0건, 문서가 말하는 명령·설정 키·경로·링크·게이트가 코드에 있음 (지키는 곳: `src/dev/check-layers.ts`, `src/dev/check-patterns.ts`, `src/dev/check-doc-drift.ts`) | `bun run check`, `bun run knip` |
| I14 | 시험은 시간 운에 기대지 않는다(고정 sleep·동기 계산의 벽시계 상한 금지) (지키는 곳: `src/dev/test-sleeps.ts`) | `src/dev/test-sleeps.ts`, `test/test-sleeps.test.ts` |
| I15 | 같은 플랫폼 메시지 id는 inbound 행 하나다(`recordInbound`). 다시 들어오면 첫 행을 두고, 내용이 다르면 충돌로 적는다 (지키는 곳: `src/store/db.ts`(`recordInbound`)) | `test/mailbox.test.ts`, `test/channel-routing.test.ts` |
| I16 | 세션 epoch가 오르면(`!new` 등) 옛 자식의 뒤늦은 답은 버리고(`final_ignored`), 옛 epoch의 행은 닫아 답을 만들지 않는다. epoch 올림과 pending 행 처리(버림·새 epoch로 이동)는 한 트랜잭션이다(`src/store/db.ts`의 `bumpEpoch`) (지키는 곳: `src/core/mailbox.ts`(`final_ignored`)) | `test/mailbox.test.ts`, `test/store.test.ts` |
| I17 | 시작 순서: 잠금 → 장부 복구(죽은 프로세스의 `inflight`·`sending`·`dispatched` 정리, 복구용 자식 포함) → 어댑터 → IPC → 새 자식. 종료는 IPC·어댑터를 먼저 멈추고 도는 턴을 제한 시간 안에서 기다린 뒤 장부를 닫는다 (지키는 곳: `src/daemon/daemon.ts`, `src/daemon/recovery.ts`, `src/daemon/shutdown.ts`) | `test/recovery.test.ts`, `test/daemon.test.ts`(잠금 거부 때 장부 그대로) |
| I18 | 동결(`jabbu-pocket freeze`)은 파일이 있으면(읽지 못해도) 켜진 것이다. 켜지면 자율 행(모니터·레인·피어, `[자동 후속]` 글)·원격 위임·자동 머지가 멈추고, 오너의 대화 턴과 오너가 손으로 끼워 넣은 글은 계속 돈다. 멈춘 행은 pending으로 기다렸다 풀리면 간다(I2) (지키는 곳: `src/ops/freeze.ts`, `src/core/mailbox-types.ts`, `src/core/mailbox.ts`, `src/monitors/scheduler.ts`, `src/lanes/pr-land.ts`, `src/lanes/trigger.ts`(닫힌 레인 스레드의 `[자동 후속]` 머리말), `src/lanes/manager-result.ts`(머지 되돌림 보류)) | `test/freeze.test.ts`, `test/recovery.test.ts`, `test/lane-followup-quote.test.ts`, `test/lane-pause-landing.test.ts` |
| I19 | 자동 머지는 같은 변경을 기준 브랜치에 많아야 한 번 넣는다. 올린 커밋의 필수 검사가 초록일 때만 그 커밋에 머지한다. 자동 요청은 머지 직전에 정지(`autoland.hold`)와 정책을 다시 보고, 지금 기준과 합친 결과가 완료 때보다 높은 위험 하한의 파일을 바꾸면 멈춘다(`mergedRiskRise`). 레인의 작업이 기준 브랜치에 모두 있을 때만(`workLanded`) 반영으로 적고 브랜치를 지운다. 시작할 때 기준이 앞서 있으면, 합쳐도 충돌이 없고 필수 검사가 `pull_request`로 돈다고 확인될 때만 같은 커밋으로 계속 가고 아니면 워커에게 되돌린다. 그런 저장소에서는 `pull_request` 실행이 통과해야 초록이다. 검사를 기다리는 동안 기준과 충돌하게 되면 되돌리고, 초록이 된 뒤에는 충돌을 다시 보지 않는다(§6). 멈춘(`held`) 머지는 스스로 다시 시도하지 않는다. 보호 구역(§4)에 닿은 변경은 위험 하한을 올리고 내리지 않는다 (지키는 곳: 표 아래 I19 각주) | TLA+ `LandAtMostOnce`·`NoMergeOnRedMain`·`HeldNotRetried`·`StaleBaseReworked`(한 번만 머지, 초록일 때만 머지, 충돌하거나 시험을 확인할 수 없는 앞선 기준 되돌림, 멈춘 머지), `test/lane-pr-land-open.test.ts`·`test/lane-pr-land-poll.test.ts`, `test/lane-landing-ci-verdict.test.ts`(CI 판정), `test/lane-landing-holds.test.ts`(머지 직전 재확인), `test/lane-landing-work-reached.test.ts`·`test/lane-land-judge-outside.test.ts`(작업이 모두 있는지), `test/lane-land-judge-ci.test.ts`(재사용 워크플로), `test/lane-land-judge-merged.test.ts`(합친 결과의 하한) |
| I20 | 모니터 슬롯(모니터, 예정 시각)은 사건 하나다. 틱이 겹치거나 커서가 되감겨도 두 번 깨우지 않는다 (지키는 곳: `src/monitors/ledger.ts`, `src/monitors/scheduler.ts`) | `test/monitors.test.ts` |
| I21 | 상태 파일은 임시 파일에 쓴 뒤 rename으로 바꾸고(`src/atomic-write.ts`), 쓰는 길에서 심볼릭 링크를 따라가지 않는다. 손으로 짠 tmp+rename은 새로 넣지 않는다 | `test/atomic-write.test.ts`, `src/dev/check-patterns.ts` |
| I22 | 코드를 되돌릴 때 장부가 그 코드보다 새 스키마면, 다시 띄우기 전에 반영 직전 스냅샷으로 장부를 되돌린다. 되돌릴 스냅샷이 없거나 그 코드보다 새것이면 코드도 되돌리지 않고 이유를 알린다. 되돌리다 실패하면 띄우지 않고 복구 명령을 알린다(`src/ops/apply-rollback-db.ts`) (지키는 곳: `src/ops/apply.ts`, `src/ops/restore-verify.ts`) | `test/apply-rollback-db.test.ts`, `test/apply-remote-council-apply.test.ts`, `test/schema-version.test.ts` |
| I23 | 마감·정지 판정(drain, 멈춘 턴, 게이트 평가, 동결 해제 유예)은 단조 시계로 잰다. 벽시계는 달력·기록에만 쓴다. 장부에 벽시계로 적힌 시각의 나이는 `JumpGuardedClock`이 벽시계 점프를 뺀 실제 경과로 잰다 (지키는 곳: `src/core/origin.ts`, `src/daemon/daemon-sweeps.ts`, `src/ops/gates.ts`, `src/ops/heartbeat-clock.ts`) | `test/gate-sweep.test.ts`, `test/monitor-daemon-clock-jump.test.ts`, `src/dev/check-patterns.ts`(`wallclock-deadline`)가 단조 시계 파일 목록(`MONOTONIC_FILES`)의 `Date.now()`·`new Date()`를 막는다. 게이트 없음: 목록 밖 파일과 시계를 감싼 함수 |
| I24 | 자식을 끝낼 때는 프로세스 그룹과 미리 적어 둔 그룹 밖 자손까지 끝낸다. 시작 시각이 같은 pid에만 신호를 보낸다 (지키는 곳: `src/core/terminate-tree.ts`) | `test/terminate-tree.test.ts` |
| I25 | 시스템 프롬프트에서 대화 종류에 따라 바뀌는 글은 맨 끝 동적 블록에만 둔다. 그 앞(정적 바닥글·오너 문서)은 같은 설치본·같은 종류 대화에서 바이트까지 같다. 스레드·메시지마다 달라지는 값은 턴 글에 싣는다 (지키는 곳: `src/safety/prompt.ts`(`spawnSystemPrompt`, `FloorsDynamicLine`), `src/safety/inject-target.ts`) | `test/spawn-prompt.test.ts`(동적 블록이 맨 끝, 동적 줄·시간대 오프셋만 바뀌면 앞부분 그대로, 한 채널 두 스레드의 글 전체가 바이트까지 같음) |
| I26 | 프롬프트 조각은 §1.3 표에 있고 상한 상수가 있거나 `상한 없음`이다. 같은 지시를 바닥글과 도구 설명에 따로 적지 않는다(기준 문장은 한 곳) (지키는 곳: `src/core/recall.ts`, `src/core/mailbox-thread-context.ts`, `src/safety/prompt-files.ts`, `src/safety/floors-text.ts`) | 바닥글 총량 `src/dev/prompt-size.ts`, 회상 상한 `test/recall.test.ts`, 표의 상한 상수 존재·`상한 없음` 칸 수 `src/dev/check-doc-drift-skeleton.ts`. 게이트 없음: 같은 지시의 중복, 표에 없는 새 조각 |
| I27 | 모델 없이 끝낼 수 있는 일은 코드가 끝낸다(채팅 명령, `작업:` 시작, 글자 그대로 올리는 모니터, 아침 브리핑, 레인 재실행 검사 판정, 게이트 알림, 반영(`apply`) 결과 알림, 새 버전 알림). 이런 길에 모델 턴을 새로 끼우지 않는다. 반영이 실패하면 결과 줄을 코드가 올린 뒤 원인을 읽는 턴을 따로 연다 (지키는 곳: 표 아래 I27 각주) | 게이트 없음(리뷰). 반영 결과 알림만 `test/apply.test.ts` |
| I28 | 같은 사유로 오너에게 두 번 묻지 않는다. 코드가 띄우는 같은 대상·같은 사유의 승인 카드는 오너가 그 일에 다시 들어오기 전에는 한 번만 띄운다. 만료되면 그 일은 멈추고 오너의 말을 기다리며 같은 카드를 다시 띄우지 않는다. 예외: 오너가 멈춘 일을 다시 돌린 뒤(`계속`)는 한 번 더 물을 수 있다. 재시작으로 끊긴 카드를 다시 띄우는 것은 두 번째 물음이 아니다. 승인한 레인 완료 무결성 카드는 커밋이 바뀌어도 근거(분류·파일·줄 원문, 해시와 개수로 저장)가 그 승인 안에 있으면 다시 묻지 않고, 새 근거가 생기거나 개수가 늘면 무엇이 새로운지 적어 다시 묻는다. 온전히 읽지 못한 판정의 승인은 같은 커밋·같은 거부에만 쓴다. 코어가 되돌린 레인은 승인을 유지하고, 오너가 다시 열거나 완료 주장에 답하면 지운다. 재실행 검사 확인 불가 카드는 커밋마다 한 번이다. 모델이 스스로 부르는 승인 요청은 코드가 같은 물음인지 가릴 수 없어 규칙 밖이다(리뷰) (지키는 곳: 표 아래 I28 각주) | `test/lane-integrity-approval.test.ts`, `test/lane-integrity-reuse.test.ts`, `test/lane-pause.test.ts` |
| I29 | 한 스레드의 답은 만든 순서대로 나간다. 앞선 답이 다시 보내기를 기다리는 동안 뒤의 답은 앞지르지 않는다(`hasEarlierPending`) (지키는 곳: `src/channel/pump.ts`(`hasEarlierPending`), `src/store/delivery-claim.ts`) | `test/delivery-pump.test.ts`, `test/discord-delivery.test.ts` |

지키는 곳 보충(위 표에서 줄인 행):

- I8: `src/discord/adapter.ts`(`handleMessage`가 `observe`를 부르고 판정은 `src/discord/peer-wake.ts`가 진다), `src/daemon/daemon-host-tools.ts`(`peerTouched`·`hostToolsFor`)
- I19: `src/lanes/pr-land.ts`(단계표 `OPEN`·`POLL`), `src/lanes/pr-land-steps.ts`(`meetBase`·`mergedRiskRise`), `src/lanes/pr-ci.ts`(`readCi`, `requiredOnPullRequest`), `src/lanes/gh-read.ts`(`shaped`, `pagesOf`), `src/lanes/land-outside.ts`(`workLanded`, `standingProofs`), `src/lanes/manager-landing.ts`(자동 머지 재확인), `src/lanes/protected-paths.ts`
- I27: `src/ops/apply.ts`, `src/ops/apply-report.ts`, `src/daemon/daemon-release-notice.ts`, `src/core/mailbox-commands.ts`, `src/daemon/daemon-sink.ts`, `src/monitors/scheduler.ts`, `src/brief/collect.ts`, `src/lanes/checker.ts`
- I28: `src/safety/approval.ts`, `src/lanes/manager-settle.ts`, `src/lanes/integrity-approval.ts`

## 4. 보호 구역

아래 파일은 불변식을 직접 든다. 고치는 PR은 한 단계 더 한다. 경로 기준은 `src/lanes/protected-paths.ts`다. 변경 파일이 닿으면 위험 하한이 L3(`src/release/leak-check.ts`는 L4)이 된다. 레인은 닫을 때 위험 등급을 그 하한까지 올린다(내리지 않는다). 변경 파일을 읽지 못하면 자동 머지를 막는다. 표의 백틱 경로는 그 파일의 글롭을 빠짐없이 담아야 한다(게이트: `src/dev/check-doc-drift-skeleton.ts`).

| 파일 | 함께 할 일 |
| --- | --- |
| `src/core/mailbox*.ts`, `src/store/transitions.ts`, `src/store/db.ts`, `src/daemon/recovery.ts`, `src/channel/pump.ts`. 메일박스 모델이 덮는 파일은 `scripts/tla-covered.ts`의 `COVERED` 목록 | `Mailbox.tla`가 바뀐 동작을 여전히 모델링하는지 보고, `bun scripts/tla-check.ts --strict` 통과 뒤에만 `bun scripts/tla-covered.ts --record`. 실패하면 기록하지 않는다. 모델이 다루는 소스를 새로 만들거나 쪼개면 `COVERED`에도 넣는다. |
| `spec/tla/land/Land.tla`(머지 모델) | `LAND_COVERED`를 위와 같은 절차로 덮는다 |
| 스키마 정의 파일: `src/store/db-schema.ts`, `src/store/table.ts`, `src/store/db-rows.ts`, `src/store/lane-rows.ts`, `src/store/followup-timers.ts`, `src/store/card-answers.ts`, `src/store/db-sending.ts`, `src/store/rename-migration.ts`, `src/store/removed-tables.ts`, `src/store/schema-version.ts`, `src/store/followups.ts`, `src/store/promises.ts`, `src/monitors/ledger.ts` | I6의 버전 올림과 이전 시험(§9) |
| `src/release/leak-check.ts` | 누출 검사를 느슨하게 하는 변경(패턴 삭제·건너뛰기 조건 추가)은 이유와 대체 검사를 PR 본문에 적는다 |
| `src/dashboard/server.ts`, `src/safety/host-guard.ts`, `src/allowed-hosts.ts`, `src/daemon/ipc.ts`, `src/daemon/host-mcp-server.ts`, `src/lock.ts` | I10. 바인드 주소·권한·Host 검사·잠금을 느슨하게 하지 않는다. 바꾸면 거부 경우의 시험을 같이 넣는다 |
| `src/omp/rpc-client.ts`, `src/omp/rpc-driver.ts`, `src/omp/rpc-frames.ts`, `src/omp/rpc-tools.ts`, `src/omp/driver.ts` | `bun run test:omp-mock`(토큰 비용 없음)으로 omp RPC 계약 확인 |
| `src/redact.ts`, `src/safety/**`, `src/prompt-language.ts` | 비밀이 새는 길·승인 우회 길이 생기지 않는지 적대 시험 추가 |
| `src/channel/adapter.ts`, `src/channel/port.ts`, `src/channel/types.ts` | 어댑터 계약: Discord 어댑터와 테스트 전송(`src/discord/test-transport.ts`)을 같은 PR에서 맞춘다 |
| `src/lanes/pr-land.ts`, `src/lanes/pr-land-steps.ts`, `src/lanes/pr-ci.ts`, `src/lanes/gh-read.ts`, `src/lanes/land.ts`, `src/lanes/land-outside.ts` | I19. `Land.tla`가 덮는 파일(`LAND_COVERED`). 첫 행과 같은 절차로 모델을 확인하고, 머지가 두 번 일어나거나 빨간 기준에 머지되는 경우의 시험을 같이 넣는다 |
| `spec/tla/**`, `scripts/tla-covered.ts`, `src/lanes/protected-paths.ts` | 게이트 자신이다. 모델·덮는 목록·보호 목록을 줄이는 변경은 이유를 PR 본문에 적는다 |
| 저장소 CI·에이전트 메타데이터: `.github/workflows/**`, `.husky/**`, `.omp/**`, `.claude/**`, `.codex/**`, `.agents/**`, `.gitmodules`, `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `**/AGENTS.md`, `**/GEMINI.md`, `**/CLAUDE.md` | 프롬프트 인젝션·CI 우회 방지. L0~L2 워커의 자동 머지를 막고 오너 확인을 거친다 |

## 5. 확장점

코어(메일박스·장부 전이)를 고치지 않고 붙일 수 있으면 그 길을 고른다. 표에 없는 자리면 그 PR에서 행을 더한다.

| 넣는 것 | 건드리는 곳 | 같이 맞출 것 | 하지 않는 것 |
| --- | --- | --- | --- |
| 채널 어댑터 | `ChannelAdapter`(`src/channel/adapter.ts`)·`ChannelPort`(`src/channel/port.ts`) 구현. 전달은 공용 펌프(`src/channel/pump.ts`)에 플랫폼별 보내기 함수만 넘긴다 | origin 키의 플랫폼(`src/core/origin-key.ts`), 테스트 전송 | 어댑터에서 장부 상태 직접 바꾸기, 자기만의 재시도 루프 |
| 에이전트 드라이버 | `OmpSessionDriver`(`src/omp/driver.ts`) 구현, 팩토리 `src/daemon/bot-driver.ts` | 가짜 드라이버(`test/helpers/fake-driver.ts`)와 같은 계약 시험 | 메일박스가 드라이버 종류를 알게 하기 |
| 모델 공급자 | jabbu에 공급자 코드는 없다. omp 설정으로 더한다. jabbu는 캐시 TTL(`src/turn/cache-monitor.ts`)·쿼터 게이트(`src/ops/quota-gate.ts`)에서만 공급자 이름을 안다 | 그 두 곳 | 공급자 API 직접 호출 |
| 호스트 도구 | `HostToolDef`(`src/safety/host-tools.ts`), 대화 종류별 선택은 `src/daemon/daemon-host-tools.ts` | 피어가 건드린 대화의 축소 목록, 사용 설명서, §8 `host-tools` | 바닥글과 같은 규칙을 설명에 적기(I26), 승인 없이 밖으로 나가는 도구 |
| 모니터 트리거 | `src/monitors/spec.ts`, `src/monitors/scheduler.ts` | 슬롯 한 번(I20), 동결(I18) | 모델 없이 끝낼 트리거에 턴 끼우기(I27) |
| 채팅 명령 | `src/core/types.ts`(`COMMAND_TEXT`·`parseCommand`), `src/core/mailbox-commands.ts` | 사용 설명서 명령 표, §8 `chat-commands` | 피어 봇 글을 명령으로 읽기(I8) |
| CLI 명령 | `src/cli/index.ts`의 `COMMANDS` 표 한 줄(명령 모듈은 `await import`), 본문은 `src/cli/command.ts`의 `command`로 감싸고 실패는 `fail`·`usageError`로 끝낸다, 데몬 요청은 `src/cli/ask-daemon.ts`, 사용법 `src/cli/usage.ts`, 목록·`<명령> --help` `src/cli/help.ts` | 사용 설명서, §8 `cli-commands` | 진입점 머리에서 명령 모듈 미리 읽기(§8 콜드 스타트), `usage.ts`가 명령 모듈 import, 명령마다 try/catch로 같은 실패 글 다시 적기 |
| 설정 키 | `src/config-keys.ts` 선언 한 줄(적용 분류 I12) → 사용 설명서 설정 표 | §8 `config-root-keys` | 기본값으로 충분한 것을 키로 만들기, 환경변수로 같은 것을 또 열기 |
| 건강 게이트 | `src/ops/gates.ts`(`GATE_NAMES`와 판정 함수 하나. 장부를 읽는 게이트는 `LEDGER_JUDGES` 표에 넣는다), 문턱 `src/ops/gate-thresholds.ts` | 사용 설명서 게이트 표·README 개수, §8 `health-gates` | 게이트가 턴을 막게 하기(D8) |
| 스키마 | §4의 스키마 파일, `SCHEMA_VERSION` | I6·I22, §9 | 버전 안 올리기, 한 PR에 스키마 변경 둘 |
| 프롬프트 조각 | 시스템 쪽 `src/safety/floors-text.ts`, 턴 쪽 `src/core/mailbox.ts` 블록 | §1.3 표, 상한 상수, §8 `prompt-tokens` | 정적 구간에 바뀌는 값 넣기(I25), 상한 없는 조각 |

## 6. 여러 PR이 동시에 들어올 때

`main`은 PR 필수·선형 이력(squash만)이고 `strict`는 꺼져 있다(저장소 밖 GitHub 설정이라 게이트 없음. 2026-12-06에 읽어 확인했고 바꾸면 이 절을 고친다). 필수 체크(`test`·`static`·`e2e-omp-mock`·`dashboard-smoke`, 묶음 `ci-required`)는 PR 브랜치 기준이라, 서로 모르는 두 PR이 각각 초록이어도 합친 결과는 검사되지 않았을 수 있다. `pull_request` 실행은 그때의 `main`과 합친 커밋을 검사하므로, 남는 틈은 그 실행이 시작된 뒤 들어온 변경뿐이고 main push의 CI가 잡는다.

1. **`main`이 앞섰어도 충돌이 없으면 합치지 않는다. 충돌할 때만 최신 `main`을 합치고(merge. rebase·force push 아님) CI가 다시 초록일 때 머지한다.** 여러 PR을 이어 머지할 때는 사이마다 `bun scripts/main-green.ts --wait`로 직전 머지의 main CI를 보고, 빨간 main 위에는 main을 고치는 PR만 합친다. 이 스크립트는 모든 job이 끝난 가장 최근 main 실행의 비필수 `test-wsl`이 실패했으면 경고 한 줄을 내지만 종료 코드는 바꾸지 않는다.
2. **한 PR은 한 가지 일만 한다.** 리팩터·동작 변경·서로 다른 결함 수정을 섞지 않는다. 같은 결함을 두 PR이 고치면 먼저 머지된 쪽을 기준으로 뒤 PR을 닫거나 남은 차이만 남긴다.
3. **자주 겹치는 자리:**

| 자리 | 충돌 때 할 일 |
| --- | --- |
| `SCHEMA_VERSION`(`src/store/schema-version.ts`) | 스키마 PR은 한 번에 하나만 연다. 먼저 머지된 PR이 번호를 갖고, 뒤 PR은 최신 `main` 위에서 다시 1 올리고 주석의 버전 목록도 이어 쓴다 |
| `src/dev/layer-baseline.json`, `src/dev/pattern-baseline.json` | 같은 식으로 main 본을 받은 뒤 `bun src/dev/check-layers.ts --update`, `bun src/dev/check-patterns.ts --update` |
| `spec/tla/mailbox/covered.blobs`, `spec/tla/land/covered.blobs` | 손으로 합치지 않는다. main 본을 받고 합친 트리에서 `bun scripts/tla-check.ts --strict` 통과 → `bun scripts/tla-covered.ts --record` |
| 이 문서의 예산표(§8) | 두 PR이 같은 예산을 올렸으면 합친 트리에서 `bun run check`가 말하는 지금 값으로 맞춘다. 올린 이유는 두 PR 본문에 각각 남는다 |
| 변경 기록 | `CHANGELOG.md`는 고치지 않는다. PR마다 `changelog.d/<주제>.md`를 따로 더해 겹치지 않게 하고, 릴리스 때 `bun scripts/changelog.ts release <버전> <날짜>`가 옮긴다 |
| `docs/install.md` 설정 표, `docs/usage.md` 명령 표 | 양쪽 줄을 모두 남기고 표 순서를 맞춘다 |

4. **자동 머지의 한계.** 작업 레인 PR 머지(`src/lanes/pr-land.ts`)는 기준이 앞섰어도 충돌이 없고 필수 검사가 `pull_request`로 돌면 되돌리지 않는다(I19). CI가 끝난 뒤 앞선 기준과의 조합은 시험하지 않은 채 머지된다. 코어는 `covered.blobs`를 다시 기록하지 않고, 머지 실패 시 다시 시도하지 않고 `held`로 멈춘다(I19). `strict`를 켜면 기준이 앞설 때마다 다시 합쳐야 하므로 이 동작과 함께 쓸 수 없다.

## 7. 알려진 구조 부채

새 코드는 아래를 늘리지 않는다.

- **계층.** 규칙이 그림 전체(§2.1)로 올라갔고 기준선은 비었다. 같은 줄 안의 방향(`lanes`↔`dispatch`, `turn`→`core` 등)에는 규칙이 없다.
- **장부를 직접 여는 파일.** `bun:sqlite`를 값으로 import하는(`Database`를 여는) 파일 30개 가운데 27개가 `src/store/` 밖에 있다(`dashboard` 9, `ops` 9, `cli` 6 등). 새 장부의 표 26개는 여섯 파일이 만든다(§4 스키마 파일 중 `CREATE TABLE`을 직접 적는 셋, `src/store/followups.ts`, `src/store/promises.ts`, `src/ops/slo-store.ts`. 본 장부(`db-rows.ts`·`lane-rows.ts`의 표)와 `promises`, `followups`, `src/monitors/ledger.ts`의 `monitors`·`monitor_events`는 글을 `src/store/table.ts`가 열 선언에서 만든다). 없앤 TASK 기능의 표 넷(`tasks` 등)은 옛 장부에만 남고 아무 기능도 읽지 않는다(`src/store/retained-task-rows.ts`가 기동 때 남은 행 수만 센다). 새 코드는 장부를 `src/store/`의 함수로 읽고 쓴다.
- **TLA+가 덮지 않는 이웃 파일.** `src/core/mailbox-uncertain.ts`, `src/store/db-sending.ts`, `src/store/db-delivery-facts.ts`는 I1·I4 동작을 일부 들지만 `COVERED`에 없다.
- **게이트 없는 불변식.** §8 `ungated-invariants`로 세고 늘리지 않는다.
- **"읽기 전용"인 현황판의 부수 효과.** 사용량 조회를 켜면 GET이 바깥 `agy` 프로세스를 띄운다(`src/ops/usage-limits-agy.ts`). 비용 원장(`src/dashboard/cost-ledger.ts`)은 증분 오프셋을 메모리(`Map`)에만 두어 GET이 파일을 쓰지 않는다. `jabbu.db`는 바꾸지 않는다.
- **상한 없는 조각.** 오너 본문·오너 문서·세션 맥락·동적 블록·도구 스키마 길이에는 상한이 없다. `[자동 후속]` 글도 길이 상한이 없어 거부하거나 자르지 않는다. 횟수 상한은 없고 `notify`(코드가 올리는 한 줄)로 줄인다(I26). 7일간 114건이 턴 112개를 썼다(턴이 도는 동안 합류한 것 2건, 15분 안에 이어진 30건은 턴이 빈 때 와서 묶을 수 없었다, D19). 코드가 만든 반영 결과 알림 3건은 이제 코드가 직접 올리고, 실패한 반영만 원인 읽는 턴을 연다(I27). 나머지는 모델이 건 감시가 보낸 것이라 줄이려면 바닥글의 끼워 넣기 안내를 고쳐야 한다(정하지 않았다).
- **같은 지시의 중복.** 승인 카드·질문 카드·파일 올리기·모니터 등록·스레드 분리 규칙이 바닥글과 도구 설명 양쪽에 있다.
- **학습 루프 계약 분리.** 개선 후보 장부(`<workspaceDir>/candidates.jsonl`)의 `seen` 생산자는 코드 밖 자체회고 모니터·스킬에 있고, 데몬 접기 경로(`src/daemon/daemon-review.ts` → `src/review/ledger.ts`)만 저장소 안에 있다. 생산자를 코드로 강제하는 단일 진입점이 없다.

## 8. 품질 예산

예산은 상한이다. "기준선"은 적힌 날짜에 잰 참고값이다. **id가 있는 행은 `bun run check`가 지금 값을 세어 예산 칸과 견주고 같아야 통과한다**(`src/dev/check-doc-drift-skeleton.ts`, 여유분 없음, D12). 늘리는 PR은 줄이거나 같은 PR에서 예산을 올리고 이유를 본문에 적고, 줄이는 PR은 예산을 같이 내린다.

`prompt-tokens`만 다르다. 예산 칸은 상한(`src/dev/prompt-size-baseline.json` 합계 5,175 × `check`의 `--max-ratio` 0.5262, 내림)과 같아야 하고, 지금 값은 상한 이하면 통과한다(지금은 같아 여유 0). 프롬프트를 줄여도 상한은 저절로 내려가지 않으므로 줄인 PR이 `--max-ratio`와 이 칸을 같이 내린다. 기준값 파일은 다시 쓰지 않는다. 합계에는 바닥글과 회상 블록만 든다(오너 문서·도구 스키마 픽스처를 고쳐도 그대로). 측정 픽스처(`scripts/prompt-size-measure.ts`)의 바닥글 입력(피어 이름·시간대 등)을 고치면 합계가 바뀌고 같은 규칙을 따른다.

기준선 날짜는 2026-12-06이다.

| 지표 | 기준선 | 예산 | 재는 법 | 게이트 |
| --- | ---: | ---: | --- | --- |
| **토큰** | | | | |
| 픽스처 첫 호출의 jabbu 추가분, 추정 토큰 (`prompt-tokens`) | 2,720 | 2,723 | `bun run prompt-size` | `bun run check`(지금 값 ≤ 상한, 예산 칸 = 상한) |
| 운영: 새 Discord 대화 세션의 첫 호출 토큰(입력+캐시 읽기+캐시 쓰기) 중앙값 | 58,070 | 38,000(목표) | 세션 기록의 첫 usage 합, 7일 | 없음(설치본 목표. `bun src/dev/prompt-size.ts --home`) |
| 운영: 세션 전체에서 캐시로 읽은 비율 | 0.954 | 0.95 이상 | `bun src/dev/prompt-size.ts --home <홈> --min-cache-rate 95` | 없음(릴리스 지표. 하한 미만이면 rc 1) |
| 운영: 새 Discord 대화 세션 가운데 첫 호출이 캐시를 읽은 세션 비율 | 55%(2026-12-07, 77세션 중 42) | 내려가지 않게 본다 | `bun src/dev/prompt-size.ts --home <홈> --days 7`의 "캐시 읽은 세션" | 없음(관찰) |
| 운영: 받은 글 가운데 끼워 넣은 글(`[자동 후속]` 등) 비율 | 21% | 관찰만(I27의 반영 결과 알림이 코드로 넘어간 뒤 다시 잰다) | 장부의 inbound 행, 7일 | 없음 |
| 회상 블록 | 3건·1,200바이트 | 그대로 | `src/core/recall.ts`의 상수 | `test/recall.test.ts` |
| **빠르다** | | | | |
| 오너 글 → omp 전달, 운영 중앙값·p90 | 0.06초·4.05초 | 0.1초·5초 | 장부의 수신·전달 시각, 7일 | 없음 |
| 벤치: 인바운드 → prompt p50·p95 | 3.1·11.5 ms | 기준 대비 2배 | `bun run bench` | 보고만. 보고서 끝에 판정 줄(`scripts/bench/harness-report.ts`, `.github/workflows/bench.yml`) |
| 벤치: `jabbu-pocket status` p50·p95 | 7.5·18.2 ms | 기준 대비 2배 | `bun run bench` | 보고만 |
| 벤치: 유휴 RSS·CPU | 75 MB·0.4% | 기준 대비 1.5배 | `bun run bench` | 보고만 |
| CLI 콜드 스타트: 도움말(`--help`, `<명령> --help`) / 짧은 명령(`status`) | 0.10초 / 0.31초(2026-12-07) | 0.5초 | 같은 호스트에서 번갈아 9회 | 없음 |
| `bun run check` 걸리는 시간 | 7초대 | 15초 | `time bun run check` | 없음 |
| **편하다** | | | | |
| CLI 최상위 명령 (`cli-commands`) | 27 | 27 | 사용법 출력의 명령 수 | `bun run check` |
| 채팅 명령 (`chat-commands`) | 14 | 14 | `COMMAND_TEXT`의 키 수 | `bun run check` |
| 설정 최상위 키 (`config-root-keys`) | 43 | 43 | `src/config-keys.ts`가 선언한 최상위 키 수 | `bun run check` |
| 호스트 도구 (`host-tools`) | 13 | 14 | `src`에서 이름이 `jabbu_`로 시작하는 도구 정의 수 | `bun run check` |
| 건강 게이트 (`health-gates`) | 20 | 21 | `GATE_NAMES`의 원소 수 | `bun run check` |
| 런타임 의존 패키지 (`runtime-deps`) | 2 | 3 | `package.json`의 `dependencies` 수 | `bun run check` |
| 설치: 사람이 직접 하는 일 | 3가지 | 3가지 | README 빠른 시작 | 없음(리뷰) |
| 설치: 꼭 있어야 하는 설정 키 | 6 | 6 | `jabbu-pocket init`이 쓰는 키 | 없음(리뷰) |
| **뼈대** | | | | |
| 게이트 없는 불변식 (`ungated-invariants`) | 4 | 4 | §3에서 "게이트 없음"이 붙은 행 수 | `bun run check` |
| 상한 없는 프롬프트 조각 (`uncapped-fragments`) | 3 | 5 | §1.3 표에서 상한 칸이 `상한 없음`인 행 수(오너 본문, 오너 문서, 세션 맥락, 동적 바닥글, 도구 스키마) | `bun run check` |
| 정했지만 코드가 아직 따르지 않는 규칙 (`pending-landings`) | 0 | 0 | 이 문서에서 착지 전 표시가 붙은 줄 수 | `bun run check` |
| 계층 역참조 기준선 (`layer-baseline`) | 0 | 0 | `src/dev/layer-baseline.json`의 항목 수. 내려가기만 한다 | `bun run check`, `src/dev/check-layers.ts` |

재는 스크립트가 없는 운영 지표는 예산이 아니라 목표다. 지연 지표는 CI 필수 게이트가 아니라 벤치 보고 끝의 `verdict:` 줄(예산 안이면 `within budget`, 넘으면 넘은 지표와 배수, D16)로만 본다.

첫 호출 토큰은 세 주인이 나눈다: **저장소 몫**(jabbu 추가분 `prompt-tokens`), **설치본 몫**(스킬 목록·공통 규칙 파일), **omp 몫**(기본 프롬프트·도구 정의). 저장소 게이트는 첫째만 막고, 운영 첫 호출 숫자는 `bun src/dev/prompt-size.ts --home`으로 잰다.

## 9. 상태와 저장

- **장부가 기준이다.** 받은 글·보낸 답·승인·작업·모니터의 상태는 `jabbu.db`(SQLite, WAL) 하나에 있다. 메모리 상태는 장부의 캐시이고 재시작하면 버린다. 장부에 없는 것을 기억해야 하면 장부에 칸을 만든다.
- **장부 밖 상태는 파일 하나에 일 하나다.** 설정(`config.json`), 동결 표지, 잠금, 반영 영수증, 세션 디렉터리(origin·epoch마다), 데몬 생존 기록(`slo.db`, 스키마 세대와 무관), 미리 띄운 omp의 시작 파일(`standby/`, 데몬이 시작할 때 비운다). 파일은 원자적으로 쓴다(I21).
- **다른 사실을 섞지 않는다.** 받았다(inbound 행) / omp에 넘겼다(`dispatched`) / 답을 만들었다(`answered`) / 플랫폼에 보냈다(delivery `confirmed`) / 일이 검증됐다(레인 증거 판정)는 서로 증명하지 않는다. 보고·카드·현황판은 자기가 아는 사실만 말한다.
- **상태 전이.** inbound는 7개 상태·12개 전이, 끝 상태는 `answered`·`failed_notified`·`discarded`. delivery는 5개 상태를 사건 11종으로 옮기고 끝 상태는 `confirmed`·`expired`(`src/store/transitions.ts`). `auto_resend`는 `inflight`를 유지한 채 자동 재전송 표지(`deliveries.auto_resent`)를 남긴다. `uncertain`·`failed_ambiguous`는 멈춤 상태다: `failed_ambiguous`는 오너가 `ack`·`resend`로 풀어야 한다(Discord 답은 붙잡기 전, 실패한 시도 직후 같은 펌프 안에서 행이 `inflight`인 채로 채널 이력을 보아 확정하거나 부재가 증명되면 한 번만 다시 보내므로, 붙잡힌 행을 이력으로 다시 열지 않는다). `uncertain`은 오너가 풀거나 닿지 않았음이 증명될 때만 닫힌다(I1·I4).
- **스키마.** 세대는 `PRAGMA user_version`이고 지금 값은 `SCHEMA_VERSION`(`src/store/schema-version.ts`)이다. 바꾸는 커밋은 1 올리고 주석의 버전 목록에 한 줄을 더한다(I6). 이전은 데몬이 쓰기로 열 때 한 번 돌고 더 새 DB는 거부한다. 코드를 되돌리면 반영 직전 스냅샷으로 장부도 되돌린다(I22).
- **이전 규칙(D15).** 기본은 더하기(표·열·인덱스 추가)다. 열을 지우거나 이름·뜻을 바꾸지 않는다. 아무 코드도 안 읽고 쓰는 표를 통째로 지우는 것만 예외이고 `src/store/removed-tables.ts`에 남긴다. 옛 코드는 더 새 장부를 열지 않으므로(I6) 되돌림은 스냅샷 복원에 기댄다(I22). 스키마를 바꾼 반영과 되돌림 사이에 쌓인 장부 행은 잃을 수 있고, 스키마 PR은 그 점을 본문에 적는다.

## 10. 하지 않는 것

제안이 오면 이 절을 근거로 닫는다. 바꾸려면 이 절을 고치는 PR이 먼저다.

- omp 포크·패치(I7). 추론·도구 실행·압축·모델 폴백을 jabbu에 다시 만들지 않는다.
- 다중 사용자(I8). 루프백 밖 HTTP, 인증 없는 쓰기 웹 UI·데스크톱 앱(I10).
- Telegram 어댑터, 음성 전사. 지운 Slack 채널을 되살리지 않는다(`src/config-keys.ts`).
- 사용 통계를 밖으로 보내는 텔레메트리. 사람이 손으로 확인해야 하는 수락 기준.
- 범용 프레임워크·플러그인 API. 확장점(§5)은 이 저장소 안의 코드가 붙는 자리이지 밖의 코드에 약속하는 인터페이스가 아니다.
- omp·agy 말고 세 번째 에이전트 런타임. Windows 네이티브 데몬(Linux와 WSL2만. Windows는 정적 검사와 스모크만 돈다).
- 모델을 따로 띄워 두는 감시자. 감시·점검·알림은 코드가 하고(I27), 판단이 필요할 때만 그 대화의 턴을 연다.

선택 기능(agy, `!council`, 원격 호스트 위임)은 켜면 §3의 불변식을 똑같이 지킨다. 느슨한 길을 두지 않는다.

## 11. 결정 기록

뒤집으려면 여기 한 줄을 고치는 PR에서 이유를 적는다.

| # | 결정 |
| --- | --- |
| D1 | omp는 import하지 않고 자식 프로세스의 stdio RPC로만 쓴다 |
| D2 | 상태는 SQLite 파일 하나 |
| D3 | 먼저 장부에 적고 일한다(write-ahead) |
| D4 | 턴은 많아야 한 번 넣는다. 모르면 멈추고 오너에게 묻는다 |
| D5 | 대화(origin)마다 직렬 액터 하나, 대화끼리는 독립 |
| D6 | 데몬은 홈마다 하나, 여러 봇은 홈을 나눈다 |
| D7 | 승인 카드는 되돌리기 어렵거나 밖으로 나가는 일에만. 되돌릴 수 있는 일은 하고 되돌리는 법을 보고한다 |
| D8 | 건강 게이트와 하루 비용 상한은 알리기만 한다. 멈추는 것은 동결(자율 행), 쿼터 게이트(한도에 닿은 공급자의 새 레인 시작), 턴 비용 상한의 3배(그 턴)뿐이다 |
| D9 | 계층·줄 수·패턴은 기준선 + 악화 금지. 기준선은 내려가기만 한다 |
| D10 | 문서의 사실은 기계가 코드와 대조한다 |
| D11 | 긴 일은 대화 밖(작업 레인)으로 떼고 완료는 커밋과 다시 돌린 검사로 판정한다 |
| D12 | 개수 예산(§8 id 행)은 지금 값에 고정하고 여유분을 두지 않는다. 늘리는 PR이 숫자를 올리고 이유를 적는다 |
| D13 | 긴 일의 길은 작업 레인 하나다(`[TASK]` 위임은 없앴다). 기준 문장은 `jabbu_dispatch` 설명 한 곳 |
| D14 | 같은 사유로 오너에게 두 번 묻지 않는다(I28). 코드가 건 멈춤은 오너가 들어온 것으로 세지 않고, 오너가 다시 돌린 뒤에만 한 번 더 물을 수 있다 |
| D15 | 장부 이전은 더하기만 한다. 되돌림은 스냅샷 복원에 기댄다(§9) |
| D16 | 지연·자원 예산은 보고와 판정 줄로만 본다. CI 필수 게이트는 잡음 없는 숫자(개수·추정 토큰)에만 건다 |
| D17 | 계층 규칙은 `ops`를 갈라(코어 계산은 `turn`, 원자적 쓰기는 기반) 그림 전체로 올렸다(§2.1) |
| D18 | 목표가 부딪히면 말 잘 알아먹는다 > 토큰 > 빠르다 > 편하다(개수) 순이다. 불변식은 그 앞(§0) |
| D19 | 그대로 전하면 되는 알림(반영 결과)은 코드가 올린다(I27). 끼워 넣은 글은 그 대화의 턴이 도는 동안 오면 합류하고, 합치려고 기다리지는 않는다 |
| D20 | 동결은 `[자동 후속]` 글도 멈춘다(I18). 오너가 손으로 끼워 넣은 글은 멈추지 않는다 |
| D21 | 회고·교정은 오너 승인·증거·반증선을 거쳐 규칙·코드·스킬로 닫는다. 봇이 규칙·성격을 자동으로 고치지 않는다 |
| D22 | 답 속 시각 약속("30분 뒤에 알려드릴게요")은 규칙으로 읽고(모델·외부 LLM 판정 없음), 전달이 확정된 오너 턴의 답만 장부(`promises`)에 올린다. 기한 + 유예에도 같은 대화에 다른 오너 턴의 답이나 `[자동 후속]`으로 넣은 턴의 답(약속 감시·타이머가 연 턴과 피어 봇이 연 턴은 제외)·그 스레드의 타이머·그 채널의 모니터가 없으면 그 대화에 `[자동 후속]` 턴을 약속마다 한 번만 넣는다. 약속한 턴이 아직 돌면 그 점검은 건너뛰고, `!stop`·`!new`는 그 대화의 열린 약속을 닫는다. 반복·작업 종료 약속은 읽지 않는다 |

## 12. 게이트 목록

`bun run check`는 아래를 차례로 돌리고 하나라도 실패하면 멈춘다. CI(`.github/workflows/ci.yml`)의 필수 잡 `static`이 이것과 `bun run knip`, `bun scripts/check-repo-hygiene.ts`, `bun scripts/tla-check.ts --strict`를 돌리고, 필수 잡 `test`가 전체 시험을 같은 시각에 따로 돌린다. 필수 잡 `dashboard-smoke`는 `bun run ui-smoke`를 모든 PR·main push에서 돌린다: 임시 홈에 루프백 현황판 JSON API 서버를 띄워 `docs/feature-map.md`의 API 경로를 요청하고 `summary.json`·`summary.md`를 남긴다(Chrome·스크린샷·클라이언트 스크립트 없음). 필수 잡은 모두 `ci-required`가 묶어 판정한다.

| 게이트 | 막는 것 | 기준선·표지 |
| --- | --- | --- |
| biome, tsc | 형식·린트·타입 오류, import 순환 | `biome.json` |
| `src/dev/test-sleeps.ts` | 시험에 새로 넣은 고정 sleep과 벽시계 상한(`expect(performance.now() - t).toBeLess…`) | `// sleep-ok: <이유>`, `// wall-ok: <이유>` |
| `src/dev/check-layers.ts` | §2.1 표의 계층 역참조, omp 패키지 import | `src/dev/layer-baseline.json` |
| `src/dev/check-patterns.ts` | 빈 catch, `as unknown as`, 손으로 짠 tmp+rename | `src/dev/pattern-baseline.json`, `// catch-ok:`, `// atomic-ok:` |
| `src/dev/check-tool-params.ts` | 호스트 도구 스키마(`parameters.properties`)와 실행 함수의 `params.*` 읽기 불일치, 따라갈 수 없는 `params` 통째 전달 | `// unused-param: <이유>` |
| `scripts/tla-covered.ts` | TLA+ 모델이 덮는 파일을 모델 확인 없이 바꾸기 | `spec/tla/mailbox/covered.blobs`, `spec/tla/land/covered.blobs` |
| `src/dev/prompt-size.ts` | 바닥글·회상 총량이 상한 초과 | `src/dev/prompt-size-baseline.json`, `check`의 `--max-ratio` |
| `scripts/check-structural-perf.ts` | 턴당 SQLite 쓰기·`status` 쓰기·변경 없는 `cost-ledger` 재읽기 바이트 같은 구조 카운터 회귀 | `scripts/structural-perf-budget.json` |
| `src/dev/check-doc-drift.ts` | 문서가 말하는 명령·설정 키·경로·링크·환경변수·게이트가 코드에 없기, 모듈 지도에 없는 디렉터리, 모듈 지도의 파일이 그 행의 디렉터리에 없기 | — |
| `src/dev/check-doc-drift-skeleton.ts`(위 검사가 부른다) | 이 문서의 불변식 게이트 칸·TLA+ 이름·계층 규칙 표·보호 구역·이 목록이 코드와 다르기, §8 id 행이 지금 값과 다르기, 문서에 없는 명령·호스트 도구 | 이 문서의 표 |

`bun run check` 밖: `bun run knip`(쓰이지 않는 export), `scripts/check-repo-hygiene.ts`(큰 파일·충돌 표지), `scripts/tla-check.ts`(모델 검사), `scripts/check-finding-gate.ts`(리뷰 지적 PR의 게이트 선언), `scripts/main-green.ts`(연속 머지), 야간 속성 시험·API 스모크 요약(`summary.json`·`summary.md`)을 남기는 UI 스모크(`.github/workflows/nightly-quality.yml`), 벤치 보고(`.github/workflows/bench.yml`).

게이트를 느슨하게 하는 변경(규칙·패턴 삭제, 기준선·예산 올리기, 건너뛰기 조건 추가)은 그것만 담은 PR로 보내고 이유를 본문에 적는다.

## 13. 이 문서를 같이 고쳐야 하는 변경

해당 PR은 같은 PR에서 해당 절을 고친다. 안 고치면 대부분 `bun run check`가 먼저 실패한다.

| 변경 | 고칠 절 | 기계가 잡는가 |
| --- | --- | --- |
| `src` 바로 아래 디렉터리를 더하거나 지운다 | §2, §2.1 | 예 |
| 계층 규칙을 더하거나 뺀다 | §2.1 표, §7 | 예 |
| 불변식·그 게이트·TLA+ 규칙 이름을 더하거나 지우거나 바꾼다 | §3 | 예(게이트 칸의 파일·규칙이 실제로 있는지) |
| 보호 구역 목록을 바꾼다 | §4 | 예 |
| §5 표에 없는 새 종류의 확장을 넣는다 | §5 | 아니요(리뷰) |
| CLI 명령·채팅 명령·호스트 도구·설정 키·건강 게이트·런타임 의존 패키지를 더하거나 뺀다 | §8 예산, 사용 설명서 | 예 |
| 착지 전 표시가 붙은 규칙을 코드가 따르게 한다 | 그 줄의 표시, §8 `pending-landings`, §7 해당 부채 | 예(개수) |
| 프롬프트 조각을 더하거나 상한을 바꾼다 | §1.3, §8 | 총량과 상한 상수 유무 |
| `bun run check`에 단계를 더하거나 뺀다 | §12 | 예 |
| 신뢰 경계를 넘는 새 길을 연다(새 소켓·포트·원격·도구) | §1.2, §4 | 아니요(리뷰) |
| §10에 닿는 기능, §11 결정 뒤집기 | §10·§11을 고치는 PR이 먼저 | 아니요(리뷰) |
