# 완성도 10점 — 운영 로그 결함 D1~D8 정리 (레인 기록)

스펙: 기록 저장소 `doc/plans/jabbu-completeness-10-20261215.md`(2판, 기준 main `fed103ef`). 레인 브랜치 `lane/L-20261215-101`.
근거 로그: 2026-12-14 00:51Z~19:10Z 운영 유닛 로그(logfmt, 24시간 창)와 같은 시각의 db 상태. 경로·계정·저장소 이름은 이 문서에서 가린다.

## 판정표 (AC-8)

| ID | 판정 | 근거 |
|---|---|---|
| D1 | 고침 | `recordInbound`가 닫힌 레인 질문 접두사를 붙여 저장한 행(`textRef`)과 접두사 없는 `identityText`를 비교해, 같은 글이 다시 들어올 때마다 충돌로 판정했다. 경고의 `stored`/`received`는 둘 다 `textRef` 해시라 같게 찍혀 원인을 가렸다. 수정: 양쪽 접두사를 벗긴 내용 신원으로 비교하고, 다른 필드는 `field=`로 이름을 남긴다(오리진·스레드 비교 추가). 재현·회귀 시험 `test/completeness-defects.test.ts` "D1 …". |
| D2 | 고침 | 반응 요청이 어댑터의 단일 `react` 게이트 키를 공유해 한 채널의 한도가 모든 채널을 막았고, 한도가 남았다는 응답 헤더는 전송 계층 밖으로 나오지 않아 다음 요청이 곧바로 실패했다. 수정: 전송이 `RateLimitInfo`(remaining·reset-after)를 돌려주고, 같은 채널 버킷의 반응을 직렬로 보내며 남은 대기만큼 기다린다(상한 있음). 게이트 키도 채널별. 시험 "D2 …". |
| D3 | 관측 장치 추가 | `failed_notified`로 끝난 입수 행에 실패 사유 칸이 없어 12-14 5건의 원인을 되짚을 수 없었다. 수정: `inbound.fail_reason TEXT`(스키마 23)와 턴 실패 경로의 사유 기록, `status --json`의 `inboundFailures24h`. 옛 NULL 행은 `unknown`으로 센다. 시험 "D3 …". |
| D4 | 고침 | `laneSnapshot`이 `git -C <worktree> rev-parse HEAD`를 필수로 돌려, 워크트리 폴더만 지워진 레인은 브랜치가 남아 있어도 맥락을 통째로 건너뛰었다. 수정: 워크트리가 없거나 못 쓰면 저장소에서 `refs/heads/<branch>`로 sha·diff를 읽고, 워크트리 전용 정보(미커밋 변경)만 생략한다고 머리말에 적는다. 브랜치까지 없으면 지금처럼 건너뛰고 경고한다. 시험 "D4 …". |
| D5 | 고침 | 증거 파일을 워크트리 루트 한 곳에서만 찾아 레인 작업 폴더(하위 경로)에 있는 파일을 놓쳤고, 이미 보존한 항목과 같은 판정이 한 번 더 기록됐다(같은 ms 2줄). 수정: 워크트리 루트와 레인 작업 폴더를 차례로 찾고, 같은 (파일, 사유) 판정은 한 번만 기록하며 보존된 항목은 다시 검사하지 않는다. 시험 "D5 …". |
| D6 | 고침 | `checkHerdrHealth`가 5분마다 같은 원인을 그대로 기록해 6줄이 쌓였다. 수정: 원인이 바뀌거나 성공 뒤 다시 실패할 때만 경고하고, `fails` 카운터·스탬프·게이트 임계는 그대로 둔다. 시험 "D6 …". |
| D7 | 정상 | 게이트 스윕이 갈 곳이 없으면 알림을 건너뛰고 한 줄만 남기는 설계다(`daemon-sweeps.ts`의 스로틀 뒤 `return`). 4줄 모두 신규 홈 부팅 직후(00:53:51Z·00:54:13Z·00:59:28Z·00:59:47Z)에 나왔고, 오너 라우트가 생긴 뒤 18시간 동안 0건이다. 갈 곳이 생기면 스스로 멈춘다. |
| D8 | 이미 고쳐짐 | `ec0723c1`(#1847). 4014 영구 거절이면 `startRefusedForGood`이 참이 되어 데몬이 `EXIT_START_REFUSED`(78)로 끝나고, 유닛은 `RestartPreventExitStatus=78`로 재시작을 막는다. 시험 `test/discord-start-refused.test.ts` "D8 a 4014 close is refused for good, so the daemon exits 78 and the unit refuses to restart on it"와 "a start the gateway refused for good (4014 intents) behind the daemon's two wrappers counts as refused for good". |
| recovery_cursor_failed | 정상 | 1건(01:28:38Z). 부팅 복구가 커서 읽기에 실패하면 `lastAnswerParts`로 대체하고 한 줄만 남긴다. 대체 경로가 있어 턴이 사라지지 않고, 다음 부팅에서 재발하지 않았다. |
| provider_limit_hit | 정상 | 2건(01:42:21Z·01:42:22Z). 턴마다 1회로 래치되는 한도 소진 표시다. |
| provider_limit_notified | 정상 | 1건. 사고 알림은 첫 발생과 24시간 반복 규칙으로만 나간다(같은 사고를 계속 울리지 않는다). |
| card_spec_invalid | 정상 | 1건(02:13:19Z, `root must be a Card`). 잘못된 카드는 평문으로 대체해 보내고 한 번만 기록한다. |
| omp_version_changed | 정상 | 1건(02:26:38Z). 부팅 때 기록된 omp 버전과 실제 버전이 다를 때 1회. |
| interaction_ack_failed | 이미 고쳐짐 | `2d4340b9`(#1831). 빈 본문 ACK(50006)을 없앴고, 마지막 04:18:01Z 뒤 15시간 0건이다. 가드 시험 `test/discord-interactions.test.ts` "the owner's /preset claude in a channel is ACKed and taken as !preset claude"가 ACK 본문에 내용이 실리는 것을 고정한다. |
| ack_failed | 정상 | 1건(05:38:00Z, rate limited 198ms). 👀 반응 하나가 실패해도 턴은 그대로 진행한다. 같은 원인의 빈도는 D2 수정으로 줄어든다. |
| lane_land_unavailable | 정상 | 1건(06:14:49Z). 랜딩 실패는 3회까지 다시 시도하고 그 뒤에야 `blocked`로 남긴다. |
| config_reload_failed | 정상 | 1건(07:38:40Z, `field=council.noToolModels`). 그때 돌던 빌드가 새 키를 몰라서 난 경고이고, 지금 코드는 그 키를 안다(`src/config-council.ts`). 옛 빌드에서만 나는 경고다. |
| stop_drain_timeout | 정상 | 2건(01:28:36Z·07:44:03Z). 종료 드레인이 20초 상한을 넘기면 남은 턴을 남기고 멈춘다(상한 있는 종료). |
| model_mismatch | 정상 | 3건(07:52Z~07:54Z). 세션 모델이 기대와 다를 때 쌍마다 1회, 오너 알림은 같은 쌍을 다시 울리지 않는다. |
| session_resume_mismatch | 정상 | 4건, 모두 재시작 구간(01:28Z~01:29Z·08:49Z). 재시작으로 세션 파일이 바뀐 사실을 한 번 알리고, 오너 알림은 epoch로 중복을 막는다. |
| lane_integrity_overridden | 정상 | 3건. 오너가 무결성 경고를 넘겨 승인한 사실을 남기는 설계된 경고다. |

잔여 이벤트 13종은 모두 정상 판정이라 D9 이후 번호가 붙은 결함은 없다(스펙 규칙: 결함으로 분류한 것만 D9부터).

## 재현 근거 (수정 전 실패)

각 회귀 시험은 수정 전 코드(`git stash` 한 수정 전 트리, 같은 시험 파일)에서 먼저 돌려 실패를 확인했다. 시험은 한 파일 `test/completeness-defects.test.ts`에 모았고, 결함마다 이름이 `D<번호>`로 시작한다.

- D1: 6건 중 6건 실패 — 첫 사례 `D1 wrapped stored vs raw incoming is not a conflict`가 `conflict: true`를 받았다(닫힌 레인 접두사가 붙은 저장 행 vs 접두사 없는 재입수). 다른 필드 비교가 없어 `D1 a different origin or thread …`는 경고 자체가 나오지 않았다.
- D2: `D2 five reactions on one channel all succeed, waiting 300 ms between them, none rate limited`가 `Expected length: 5, Received length: 1`로 실패(5건 중 1건만 통과, 나머지는 429). `D2 a reaction on another channel does not wait …`도 실패(다른 채널이 같은 게이트 키를 기다렸다).
- D3: 사유 칸이 없어 3건 모두 실패 — `fail_reason` 조회가 `null`, `inboundFailures24h`가 `undefined`였다.
- D4: 첫 시험 `D4 a deleted worktree falls back to the lane branch …`가 실패 — 워크트리 HEAD 조회가 `LaneContextSkip`으로 끝나 저장소 브랜치 폴백 없이 경고를 냈다(머리말 줄도 없었다).
- D5: 5건 중 4건 실패 — 같은 파일이 하위 폴더(`lane.cwd`)에 있으면 `artifact_drift`가 났고, 같은 파일이 두 번 적힌 증거는 `artifact_drift`가 2줄, 보존된 항목은 재검사로 또 한 줄이 쌓였다.
- D6: 12번 검사에서 경고 12줄(같은 원인), 원인이 바뀐 경우 6줄, 성공 뒤 재실패 4줄 — 기대값 1·2·2줄. 수정 뒤 `fails` 카운터·스탬프·게이트 임계는 그대로다.

## 게이트

- `bun test test/completeness-defects.test.ts` 22건 통과(수정 뒤). AC별 확인 명령(`-t D1`~`-t D6`)도 각각 통과한다.
- `bun run check` 0(바이옴·tsc·잠금 시험·LOC·계층·패턴·TLA 덮인 파일·프롬프트 크기·구조 성능·문서 정합성).
- `bun scripts/tla-covered.ts` 0(바꾼 `src/core/mailbox.ts`·`src/store/db.ts`·`src/daemon/recovery.ts`를 `spec/tla/mailbox/covered.blobs`에 다시 기록).

# 디스코드 피어 봇 멘션 깨우기 훅 (`peerBots[].wakeCommand`) (레인 기록)

스펙: 기록 저장소의 계획 문서 2판. 레인 브랜치 `lane/L-20261215-104`, 기준 main `d1153513`. 위의 완성도-10점 기록은 그대로 둔다.

## 만든 것

- `src/discord/peer-wake.ts`(새): 실시간 서버 글 하나로 판정한다 — `wakeCommand` 있는 피어가 없으면 즉시 반환, DM·`guildIds` 밖 길드·로그 채널 제외, 작성자는 오너·이 봇·등록 피어만, 피어별로 `<@id>`·`<@!id>`·관리 역할·`mentions` 멘션 판정, 120초 창·진행 중 무시(스킵한 멘션은 창을 옮기지 않는다). 실행은 셸 없이 argv 그대로, stdio 셋 다 `ignore`, env·cwd 상속, 180초 상한(SIGTERM, 5초 유예 뒤 SIGKILL). `observe`는 동기·무예외, `stopAll()`은 진행 중 자식에 SIGTERM·타이머 해제·이후 무시.
- `src/config-peer-bots.ts`(새): `peerBots` 파싱을 `src/config.ts`에서 옮기고 `wakeCommand` 검증(배열 1~16개, 각 원소 1~512자 문자열, 공백만·NUL 거부, 그 밖 키 거부)을 더했다. 오너를 피어로 넣는 기존 거부는 그대로다.
- `src/discord/message-ref.ts`(새): 어댑터의 `#refInOtherChannel`·`#refMismatch`(인스턴스 상태를 쓰지 않는 순수 함수)를 모듈 함수로 옮겼다.
- `src/discord/adapter.ts`: 필드 1줄, 생성 시 `peerWakeFor(...)` 9줄, `handleMessage`의 `observe` 1줄, `stop()`의 `stopAll` 1줄, import 2줄만 더하고 위 두 헬퍼 14줄을 뺐다 — 1275줄 → 1275줄(증감 0, AC-9 통과).
- 타입: `PeerBotConfig.wakeCommand`(`src/config-peer-bots.ts`), `PeerBotList = ReadonlyArray<PeerBotConfig>`(`src/channel/inbound.ts`), `DiscordAdapterOptions.peerWake`(테스트 seam, `src/discord/adapter-options.ts`).
- 문서: `docs/discord.md` 피어 봇 절에 `wakeCommand` 단락, `docs/architecture.md` I8 행에 "등록 피어의 `wakeCommand`는 오너·이 봇·등록 피어의 멘션으로만 실행된다"와 지키는 곳에 `src/discord/peer-wake.ts`.
- 시험: `test/discord-peer-wake.test.ts`(신규 17건, 가짜 spawn·시계·타이머 주입), `test/config.test.ts`(wakeCommand 수락 1건 + 거부 8건).

## 재현 근거 (수정 전 실패, AC-8)

회귀 시험을 먼저 쓰고 수정 전 트리(기준 main `d1153513` 그대로)에서 돌려 실패를 확인했다.

- `bun test test/discord-peer-wake.test.ts` → `2 pass / 15 fail`.
- AC-2 실패 줄: `(fail) discord peer wake > AC-2 one mention runs the configured command once > an owner post that mentions the peer spawns the configured argv with every stdio ignored, and is dropped as before [6.23ms]` — `expect(runs).toHaveLength(1)`에서 `error: expect(received).toHaveLength(expected) / Expected length: 1 / Received length: 0` (`test/discord-peer-wake.test.ts:211`). 가짜 spawn이 한 번도 불리지 않았다.
- 같은 실행에서 AC-3·AC-5·AC-6·AC-7 시험도 실패했다(멘션 훅이 없어 spawn 0회·`peer_wake_*` 로그 0건). AC-4의 제외 시험은 수정 전에도 통과한다(애초에 아무것도 띄우지 않으므로) — 수정 뒤에도 통과하는 것으로 확인했다.

## 게이트 (수정 뒤)

- `bun test test/discord-peer-wake.test.ts` → 17 pass / 0 fail.
- `bun test test/config.test.ts` → 353 pass / 0 fail.
- `bun run test`(전체) → 10185 pass / 30 skip / 0 fail (295 파일, 166초).
- `bun run check` → 0(바이옴·tsc·잠금 시험·LOC·계층·패턴·TLA 덮인 파일·프롬프트 크기·구조 성능, `doc-drift: 0건`).
- `bun run knip` → 출력 없음(쓰이지 않는 export 0).
- AC-9: `d=$(( $(wc -l < src/discord/adapter.ts) - $(git show <base>:src/discord/adapter.ts | wc -l) ))` = 0 → 통과.
- `bun src/dev/check-loc.ts --update` → `src/config.ts` 기준선 1048 → 1030(파싱을 옮겨 줄었다). `src/discord/adapter.ts` 1270 기준선은 그대로.

## 병합 뒤 재검증 (main이 앞서 되돌아온 뒤)

`origin/main`이 한 커밋 앞서 있어(모니터·회상 레인) `git merge origin/main`으로 합쳤다(충돌 0건, 내가 고친 파일과 겹치는 파일 없음; rebase·amend 없음).

- `bun run check` → exit 0(`doc-drift: 0건`).
- `bun test test/discord-peer-wake.test.ts test/config.test.ts` → 370 pass / 0 fail.
- `bun run test`(전체) → 10188 pass / 30 skip / 0 fail(296 파일).
- `bun run knip` → 출력 없음.
- AC-9 재계산: merge-base가 `d2213c23`으로 바뀌었고 `src/discord/adapter.ts` 증감은 여전히 0.
