# 변경 기록

공개판에 나가는 변화를 새것부터 적습니다. 변경 하나에 한 줄을 `Unreleased` 아래에 더하고, 릴리스 때 그 줄들을 버전 제목(`## x.y.z — YYYY-MM-DD`) 아래로 옮깁니다.

## Unreleased

## 0.2.14 — 2026-12-14

> ⚠️ DB 스키마 변경 없음(21 유지).

- 성능·경량화: 데몬 부팅·지연 로드(tasks/lanes·host-tools·routines·council·repair·brief·core/mailbox·task-resume), 소형 홈 부팅 백업 마이크로태스크 인라인 실행, SQLite `db.query()` prepared-statement 캐시 확장(256개), `availableModels` 5분 TTL 캐시, `readSlo`·`typicalTurnDuration` 캐시, `buildStatus`·`store/db` 핫패스 최적화 및 유휴 상주 omp 상한 12개 적용.
- 복구·안전: 스톨·정지 뒤 늦은 활동을 펜스하고 분리 정산에서 불확실 행을 닫으며, 로그 상태 캐시 만료를 단조 시계 기준으로 보정.
- 복구: 메인 세션이 멈췄을 때 `!repair [초점]`으로 별도의 기본 OMP 격리 세션에서 읽기 전용 진단을 한 번 돌립니다. 봇과 같은 인증 경로(`ompExecutable`·`ompProfile`·환경)를 쓰고, 임시 빈 디렉터리·격리 overlay·`read,grep,glob`만 써서 메인 세션·데몬·HEAD·불확실 작업을 건드리지 않으며 결과는 요청한 스레드에 남깁니다.
- 원격 TASK·루틴: 원격 TASK 로컬 동일 조건 자동 머지(PR·ff)를 지원하고, 오래 중단된 뒤에도 정기 루틴 최근 실행 시각을 놓치지 않게 보정하며 보존되지 않은 `memoryAudit` 스냅샷을 실패로 보고.
- 운영·표시·문서: QA에서 발견한 운영·모니터·폴백 결함과 알림·첨부·표·`ask` 카드·할 일 이모지 잘림, 이미지 펜스 중첩 괄호를 수정하고 README에 참고 프로젝트 섹션을 추가.

## 0.2.13 — 2026-12-13

> ⚠️ DB 스키마 변경 없음(21 유지). 미사용 `gjc` 런타임과 `runtime` 설정 키가 제거되었습니다.

- Discord·표시: 봇이 여는 스레드와 포럼 글의 자동 보관 시간을 1시간에서 24시간(1440분)으로 복원했습니다. 라이브 뷰·팔로업·승인 인용·PR 제목·오류 문구 자르기가 이모지(서로게이트 쌍) 중간을 끊지 않게 고치고, alt에 링크가 있는 이미지 펜스 파싱을 보완했습니다.
- 내장 정기 루틴: `routines` 설정(`ownerDistill`·`selfRetro`·`memoryAudit`)과 스케줄러·`routine` CLI를 추가하고, 관찰지 증류·자체회고·기억 교정의 수집기·검사·스냅샷·절차를 내장했습니다.
- 레인·상태·쿼터: omp 비용 경고 중계·`lanes agents`·`!status` 할 일 진행률을 추가했습니다. 소진된 공급자 티어는 레인·[TASK] 시작 전에 대체 티어로 건너뛰고, OAuth 자격증명 비활성(`disabledCredentials`)은 공급자당 1회 알립니다. 신규 레인 첫 응답 전 세션 저장·attach 확인과 PR 감시 GraphQL 변경 프로브를 반영했습니다.
- 안전·정리: 미사용 `gjc` 런타임과 `runtime` 설정 키를 제거하고, 닫힌 레인·태스크 세션 정리와 일일 백업 번들 `blobs`·`local` 제외를 넣었습니다. `src/lanes/manager.ts`를 책임별 모듈로 분할하고, `find` 트리 삭제 고위험 판정·하위 에이전트 행동 바닥글·리다이렉션/경로 상승 처리·이차시간 경로 수정·정적 바닥글 압축을 적용했습니다.

- 문서: `docs/guide.md`의 절 간 되풀이 설명을 정본 절로 모으고 내부 링크와 군더더기 문장 압축으로 분량을 줄였습니다(382,485B → 358,396B). 제목·앵커(59개)·토큰·게이트 표 형식과 사실은 그대로 유지했습니다.
- 문서: README를 다시 썼습니다. 긴 기능 칸은 한두 줄과 사용 설명서 링크로 줄이고, 빠른 시작은 명령을 `jb`로 통일하고 `git`·`curl` 전제, 첫 설치 때 나오는 `doctor` 경고, 재시작해야 반영되는 설정 키를 적었습니다.
- 문서: CONTRIBUTING.md의 긴 검사 설명과 환경변수 문단을 목록으로 나누고 문장을 다듬었습니다. 규칙과 사실은 그대로입니다.
- 문서: `docs/guide.md`를 같은 제목·앵커·사실로 합쇼체 참조 문서로 다시 썼습니다. 긴 글머리표를 문단과 목록으로 나누고, 코드와 어긋나던 설명(재시작 필요 설정 키 `runtime`, `drain --timeout` 사용 조건, 계정 조회 상한 등)은 코드에 맞췄으며, 용어 '착지'는 '반영'으로 통일했습니다.

## 0.2.12 — 2026-12-11

- 현황판·UI/UX: `Esc` 단독 닫기·초기화 외 키보드 단축키·명령 팔레트(`⌘K`)·단축키 도움말·하단 힌트 바를 제거하고, 다크 모드 상단 1px 헤어라인·프로스티드 상단바·`Pretendard Variable`/모노스페이스 수치 리듬·스크롤 컨테이너 격리·가로 에지 페이드 등 StyleGallery 기반 UI/UX를 반영했습니다.
- 복구·문구: 재시작으로 중단된 턴의 안내 문구에서 영어 접두사와 내부 오류 코드를 제거해 한국어로 깔끔하게 표시합니다.

## 0.2.11 — 2026-12-11

- 현황판·성능: `cost-ledger`를 256 KiB 청크 스트리밍·`"usage"` 바이트 프리필터·4 MiB 양보로 전환하고, 호스트 지표·디스패치 풀의 중복 `ps` 호출을 제거했으며, 스냅샷 응답에 `WeakMap` JSON/gzip 캐시와 `ETag`/`304 Not Modified`를 적용했습니다.
- 현황판·UI/UX: OpenBoard 사이드바 접기 토글 중복과 접힘 시 빈 버튼을 고치고, 모바일(`<1024px`) 하단 플로팅 탭바 2행 깨짐을 1행 5개로 복구했습니다. 작업 공간 레일에 실제 봇 이름(`botName`)과 `attention` 레인 경고를 반영하고, 인박스 닫힌 항목·`scopeSnapshot` 공간 필터, 칸반 빈 컬럼 대비, 레인 상세·상태 이력 한글화(`닫힘`·`머지 막힘` 등)를 정리했습니다.
- 레인·복구: 열린 레인의 worktree가 사라진 경우 반복 오류 대신 `not-done`으로 전환하고 오너에게 한 번만 안내합니다.
- 문서: `docs/discord.md`에 초기 설치 시 권장 Discord 카테고리·채널 구성 안내를 추가했습니다.

## 0.2.10 — 2026-12-11

- 쿼터: `quotaGate`를 설정하면 사용률이 `holdPct` 아래여도 창 평균 속도로 초기화 전에 바닥날 한도를 창마다 한 번 오너 알림 대상에 알립니다(`quota_pace` 장부 커서, 새 설정 키 없음).
- 설정: `approvalTimeoutMinutes`(1~10080, 기본 30)로 승인 카드가 오너 답을 기다리는 시간을 바꿀 수 있습니다. 30분 고정이라 자리를 비운 사이 카드가 만료돼 "다시 요청"을 눌러야 하던 것을 줄입니다. 재시작해야 반영됩니다.
- Discord: `!council`이 도는 동안 스레드 제목이 `[done]` 대신 `[waiting]`으로 남고, 협의가 끝나면 `[done]`이 됩니다(협의는 메모리에서만 돌아 질문 턴이 끝나면 곧바로 `[done]`이 되던 것).
- Discord: 멈춘 레인에 보낸 글은 보류만 하고 `⏳ 작업 중` 상태 글·`[working]` 제목을 만들지 않습니다(끝낼 턴이 없어 계속 "작업 중"으로 남던 것).
- 복구: 계획 밖 재시작(충돌·손 재시작·cut 기록 없음)으로 `interrupted`·`unknown` 닫힌 턴 뒤, 그 대화의 다음 턴 첫 프롬프트에 `[재시작 확인]` 한 줄(끊긴 도구 호출을 다시 하기 전에 먼저 확인)을 한 번 붙입니다. 모니터·명령 턴·닫힌 레인과 [TASK]에는 붙이지 않습니다.
- 문구: Discord 카드·CLI·워커 안내에서 '착지'를 '반영'으로 바꿨습니다(예: `PR 반영 보류`, `코어 반영 완료`).
- 알림: 위키 세션 노트(`wiki_note_failed`)·[TASK] 기록 커밋(`records_commit_failed`) 실패가 3시간 안에 3번 쌓이면 오너에게 `⚠️ [자가보고]`로 한 번 알립니다(24시간 억제). 지금까지는 로그에만 남아 하루 넘게 아무도 몰랐습니다.
- 모니터: 모니터에 고정한 모델을 omp가 쓰지 못해 다른 모델로 돌면, 그 알림을 버리지 않고 결과 채널(없으면 오너 DM)에 모니터 이름과 고치는 명령을 붙여 한 번 올립니다. 모니터 턴의 비용 상한 경고는 전처럼 로그에만 남깁니다.

## 0.2.9 — 2026-12-10

> ⚠️ DB 스키마 20 → 21(`web_messages` 표 삭제, 자동 마이그레이션). 오너 웹 대화 창구(`channels.web`)와 스레드 자동 제목(`threadTitle`) 제거 — 남아 있는 설정 키는 `unknown_key` 경고 후 무시. 이 버전 이전 코드로 되돌릴 때는 적용 전 백업이 필요합니다(적용과 되돌리기 사이에 쓰인 행은 사라질 수 있습니다).

- 제거: 오너 웹 대화 창구(`channels.web`, `/?view=chat`, `/api/web/*`)를 없앴습니다. 현황판은 읽기 전용 그대로 남고, config.json에 `channels.web`이 남아 있으면 `unknown_key` 경고만 남기고 무시합니다. 스키마 21이 `web_messages`를 지웁니다.
- Discord·스레드: 새 오너 스레드 자동 제목 기능과 `threadTitle` 설정을 제거했습니다(스레드 이름은 항상 첫 줄 60자, 남은 키는 `unknown_key` 경고 후 무시). 봇이 여는 스레드와 포럼 글의 자동 보관 시간을 24시간에서 1시간으로 줄였습니다.
- 레인·성능: 닫힌 레인의 자식 프로세스를 워크트리 삭제 직전까지 유지해 재작업(CI 실패·main 앞섬 등) 시 프롬프트 캐시를 이어 씁니다(유휴 30분 정리 유지). 레인 완료 무결성 거부·재실행 검사 확인 불가 승인 카드를 채널 본문 대신 레인 스레드 기준으로 묻습니다.
- 턴·캐시 진단: 중단되어 사용량이 0인 응답을 캐시 미스 판정에서 제외하고, 직전 접두보다 2만 토큰 이상 줄어든 호출을 압축으로 분류해 거짓 캐시 미스 알림을 줄였습니다.

## 0.2.8 — 2026-12-10

> ⚠️ DB 스키마 변동 없음(20 유지). 설정 형식 변동 없음. 채팅 명령 `!handoff` 추가.

- 대화: 채팅 명령 `!handoff [메모]`(호환 `/handoff-jabbu`)로 유휴 일반 대화를 모델 턴 없이 새 세대로 넘깁니다. 다음 메시지의 첫 턴에 스레드 머리말·인계 메모·이전 세대 최근 교환을 상한 안에서 한 번만 붙입니다. 작업 중·모니터·작업 레인·`[TASK]` 대화와 빈 대화는 거부합니다.
- 성능: `status`가 `slo.db`·`jabbu.db`를 두 번 열지 않고, origin별 조회를 JOIN 하나로 합쳤습니다. omp 세션 탐색이 대상이 아닌 프로세스의 명령줄을 쪼개지 않습니다.
- 정합성: `gjc-session.json`을 원자 쓰기(0600)로 저장하고, 세대 올림과 pending 되돌림에 인바운드 상태 전이 검사를 적용했습니다.
- 개발: 시험 스크래치 디렉터리를 여유가 있으면 `/dev/shm`에 두고, `bun run test`의 작업자 수를 코어 수의 절반(3~8)으로 정합니다(WSL2 16코어에서 전체 실행 236초 → 약 56초). 그 과정에서 드러난 시간·순서 의존 시험 2건을 고쳤습니다.

## 0.2.7 — 2026-12-10

> ⚠️ DB 스키마 변동 없음(20 유지). 새 설정 `threadTitle`(`enabled`·`model`·`timeoutMs`) 추가.

- Discord·스레드: 새 오너 스레드를 열 때 `omp -p`로 짧은 제목을 자동 생성합니다(`threadTitle` 설정, 실패·타임아웃 시 첫 줄 60자 폴백). 열려 있는 후속 스레드를 백필 대상에 넣고, 다른 채널이나 없는 스레드에 `followup arm`을 거는 요청은 거부합니다. 피어 답장 수신 시 `--close-on-peer-reply` 타이머를 즉시 닫고, 발사된 회차는 마커 게시 직후 턴과 연결합니다.
- 현황판: 승인 대기 상세에서 실시간 버튼 선택·텍스트 답변을 지원하고(웹 인증·CSRF 유지), 노출 문구를 한국어 기준으로 정비했습니다.
- 비용·장부: 타임스탬프 없는 하위 에이전트 요금을 중복 없이 한 번만 청구하며, 재시도·폴백 재읽기·첫 청구 실패 시 커서 위치를 정확히 유지합니다.
- 원격·작업: 자동 호스트 선택·원격 QA·강제 폴백의 예약을 선택 시점에 원자적으로 잡고, 시작 시 낡은 기준 ref·워크트리를 정리합니다. 원격 실행기에 SIGTERM 종료 유예를 두고, `ssh-omp`는 비활성까지 기다리며, 원격 `stat`의 심링크 부모를 거부하고, 오버레이 읽기 실패·세션 꼬리 실패 시 경로를 가립니다.
- 레인·협의: 폐기 중 도착한 지시는 보류 뒤 버려 스윕이 턴을 열지 않게 하고, 협의 리뷰는 비판·종합 전 쿼터 보류를 재검사하며 협의 자체의 한도 실패도 보류로 기록합니다. 닫힌 레인 질문 재수신의 거짓 중복 충돌과 레인 무결성 거짓 거부 3건을 고쳤습니다.
- 운영·진단: `doctor`가 `ompConfigOverlay` 없이도 전역 `omp` judge 역할을 조회합니다. `omp_exit` 로그에 stdout 총량·최대 줄·마지막 줄 경과 ms를 더하고, 소음 로그(재접속·`stall_alert`·하위 비용 폴더 누락·고아 워크트리 경고)와 근거 없는 완료 낱말 거부·딥시크 도구 호출 치환을 정리했습니다. `check-loc`에서 `src` 총줄 상한을 빼고 `test` 총줄 상한만 유지합니다.

## 0.2.6 — 2026-12-10

> ⚠️ DB 스키마 19 → 20(`followups.fired_marker_ts` 추가, 자동 마이그레이션). 설정 형식 변동 없음.

- 내부 구조: 계층 역참조를 모두 풀었습니다(기준선 39건 → 0건). 검사 규칙은 설계 문서의 계층 그림 전체를 따르고, 저장소는 모니터·작업 장부를 진입점 등록으로 받습니다. 동작 변화는 없습니다.
- 대화: 턴 시작 때 세션 위치를 못 읽으면 요청을 소비하지 않고 대기열에 남깁니다. 자율 턴의 질문 카드가 턴을 끊지 않습니다.
- omp: RPC 종료 유예를 15초로 늘리고, 로그의 홈 경로를 `~`로 가리며, 딥시크가 깨뜨린 도구 호출 토큰과 잘린 JSON 꼬리도 가립니다.
- 비용: 요금 집계가 재시도 창·폴백 재읽기·날짜를 넘는 청구에서 덜 세던 문제를 고쳤습니다.
- 레인·작업: 레인 닫기가 자식 정지를 기다리고 실패를 알립니다. 폐기 중 들어온 지시는 턴을 새로 열지 않습니다. 정리가 하네스 상태 파일 때문에 멈추지 않습니다. 용량 게이트가 herdr omp 세션을 워커로 셉니다. 기준 ref가 추적 ref인지 확인한 뒤에만 동기화를 건너뜁니다. 대소문자 다른 `core.worktree`를 같은 경로로 봅니다.
- 원격: 원격 읽기·쓰기가 심링크 부모 디렉터리를 거부하고, 원격 워크트리 정리가 거부될 때 증거를 남깁니다.
- Discord·현황판: 지워진 스레드의 만료 안내를 부모 채널에 올리지 않습니다. 닫힌 레인의 실패는 확인 필요에서 빠지고, 오류 문구가 이모지 중간에서 잘리지 않습니다.
- 협의 리뷰: 폴백 모델 목록의 중복 값을 거부합니다. 요약 압축 뒤 장부 기록이 실패해도 요약은 돌려줍니다.
- gjc: 실행 파일이 없으면 기동 때 상태를 unknown으로 알리고 구조화된 오류로 멈춥니다.
- 개발: src·test 총줄 상한 검사(`check-loc`, 올림은 소유자 전용 `loc-raise` 라벨)를 더했습니다.
- 대화 에이전트: `"agent": "gjc"`로 대화를 Gajae Code(`gjc >= 0.17.5`, 검증 상한 0.18)로 구동합니다. 공유 gjc 브로커에 대화마다 세션을 만들고 `gjc sdk serve --stdio` 릴레이로 턴을 주고받으며, 모델은 `gjc/<provider>/<id>`, 설정은 `runtime.gjc`(`executable`·`agentDir`)입니다. gjc가 멈춘 세션을 되살리지 못하게 막으므로 재시작 뒤에는 회전 요약을 실은 새 세션으로 이어 갑니다. 질문 카드·`!compact`·thinking 전환·`!usage`는 지원하지 않습니다.
- 호스트 도구: 데몬이 루프백 MCP 서버를 띄워 agy·gjc 대화에도 omp와 같은 호스트 도구(`discord_send_file`·`jabbu_request_approval`·`jabbu_dispatch` 등)를 대화별 1회용 토큰으로 넘깁니다. agy 대화의 "호스트 도구 없음" 제한이 풀립니다.
- 문서: 사용 설명서에 [대화 에이전트 고르기](docs/guide.md#대화-에이전트-고르기)(omp·agy·gjc 비교표)를 더하고, README 문서 표에 설계 문서(설계 코어·화면 기능 지도·성능 측정) 줄을 더했습니다.

## 0.2.5 — 2026-12-09

> ⚠️ DB 스키마 변동 없음(19 유지). 원격 작업 레인·`fswatch` 모니터 트리거·미사용 CLI(`eval`·`trace-inputs`·`skills lock|verify`)·루트 설정 키 5개를 제거했습니다. `config.json`에 `dispatchPool.laneOffload`나 `dispatchHosts.<호스트>.laneSessionRoot`가 남아 있으면 로드를 거부하니 올리기 전에 지우세요.

- 레인: 원격 작업 레인을 없앴습니다. 작업 레인은 언제나 이 호스트에서 돌고, `jabbu_work_start`의 `host`는 도구 스키마에서 빠졌으며 그래도 보내면 `remote_lane_removed`로 거부합니다. 설정 키 `dispatchPool.laneOffload`와 `dispatchHosts.<호스트>.laneSessionRoot`는 없어져 남아 있으면 `config_invalid field=dispatchPool.laneOffload`로 로드를 거부하니 올리기 전에 지우세요. 옛 장부 행의 호스트 필드는 읽지 않고 로컬 레인으로 봅니다. `[TASK]` ssh-omp 런타임, 원격 QA, 단순 위임 오프로드와 `dispatchHosts`·`dispatchPool`의 다른 키는 그대로입니다.
- 모니터: 쓰는 설치가 없던 `fswatch`(디렉터리 변경) 트리거를 지웠습니다. 새로 만들거나 `monitors apply`로 적용하면 거부되고, DB에 남은 옛 행은 목록에 `지원 안 함 (fswatch)`로 보이며 발사하지 않습니다. 같은 감시는 `script` 트리거로 짤 수 있습니다.
- 설정: 어느 설치도 쓰지 않던 루트 키 5개(`agyMcpServers`·`ownerSilenceFallbackMinutes`·`providerConcurrency`·`earlyForegroundReply`·`candidates`)를 지우고 기본 동작으로 고정합니다. 남은 config.json에 이 키가 있으면 `unknown_key` 경고만 나고 무시됩니다. `providerConcurrency`·`earlyForegroundReply`·`agyMcpServers`는 기능 자체가 없어집니다.
- 레인 착지: PR 모드(`lanes.land.<저장소>.mode = "pr"`)에서는 무결성 승인·확인 불가 승인·오너 수락·범위 밖 파일이 독립 리뷰와 자동 PR 생성을 막지 않게 완화했습니다(동결·오너 멈춤·일반 검사 실패·리뷰 BLOCK·위험도 초과 차단은 유지).
- 리뷰: `REVIEW.md` 규칙·PR 위험 점수 분류기·PR 템플릿을 보강했습니다.
- 현황판·정리: 비밀값 색인 세대 번호로 요청 미리보기를 빌드 사이에도 재사용하고, 쓰지 않던 `eval`·`trace-inputs`·`skills lock|verify` CLI와 하네스를 제거했습니다. `test-wsl` 환경 의존 실패와 `floorsScenarios`의 `JABBU_HOME` 의존을 고쳤습니다.

## 0.2.4 — 2026-12-09

> ⚠️ DB 스키마 18 → 19. 이 버전으로 올린 뒤 0.2.3으로 되돌리려면 이 버전이 만든 백업으로 `jabbu-pocket restore`가 필요합니다.

- 세션 폴더: 긴 한글 레인 제목이 URL 인코딩으로 255바이트를 넘어 `ENAMETOOLONG`으로 턴마다 실패하던 문제를 고쳤습니다. 한도를 넘는 이름만 앞부분과 해시로 줄이고, 기존 폴더 이름은 그대로입니다.
- 레인: 같은 제목 레인을 바로 시작하면 대기 중인 예약을 취소하고, 미완료로 끝난 레인도 스레드의 폐기로 닫습니다. 원격 레인은 확인할 수 없는 경로가 있으면 기약 없이 미루지 않고 실패로 알리며, 풀의 메모리 한도를 대신 씁니다.
- 작업·타이머: 시작 중에 오너가 닫은 agy 작업을 되돌리지 않고, 중단된 검사 작업의 낡은 표시를 지우며, 너무 큰 기록 문서는 메모로 옮겨 미러가 멈추지 않습니다. 24시간 넘게 늦은 cron 타이머는 그 회차만 건너뜁니다.
- 현황판·성능: 피어 DB 읽기 연결과 세션 폴더 스캔을 빌드 사이에 재사용하고, 스냅샷 캐시는 가진 값을 먼저 답합니다. 닫힌 레인의 tick 정리를 건너뛰고 압축 이벤트를 메일박스로 전달합니다.
- 레인 게시판: `jabbu_board_post`에 `mentions`(레인 이름 최대 3개)를 더해 멘션된 레인을 깨우고(10분 제한, 글 본문 없는 코어 안내 한 줄), 다음 턴 알림에는 멘션 글을 `@나`로 먼저 싣습니다. DB 스키마 18 → 19(`board_posts.mentions`).

## 0.2.3 — 2026-12-09

> ⚠️ DB 스키마 17 → 18. 이 버전으로 올린 뒤 0.2.2로 되돌리려면 이 버전이 만든 백업으로 `jabbu-pocket restore`가 필요합니다. 운영 설치는 이제 릴리즈 태그만 따라가는 별도 폴더(`~/opt/jabbu`)를 권합니다.

- 설치: `install.sh` 한 줄(`curl -fsSL …/install.sh | bash`)로 최신 안정 릴리즈를 받고 의존성 설치·`jb` 연결까지 합니다(`JABBU_DIR`·`JABBU_TAG`).
- 업데이트: `jabbu-pocket update`(짧은 이름 `jb update`)가 최신 안정 릴리즈 태그로 로컬 main을 올리고 의존성을 설치한 뒤 새 코드의 `apply`로 반영합니다(`--tag`·`--no-restart`·`--json`). README·사용 설명서의 설치·업데이트 안내를 릴리즈 기준으로 고쳤습니다.
- 스레드 타이머: `followup arm --in|--at|--cron --text`로 이 스레드를 정해진 시각에 깨우고(회차당 한 번, 24시간 넘게 늦으면 닫음), `followup list`로 보고 `followup disarm`으로 닫습니다(DB 스키마 17 → 18)
- 모델 보류: 대화에 고정한 모델과 실제 모델이 다르면 대화를 보류하고 알리며, 폴백으로 모델이 바뀌면 바뀐 모델 이름을 스레드에 한 번 알립니다.
- 원격 레인: 원격 도구 호출·진행 증거를 ssh로 읽고, 원격 유닛 정지에 시한을 두며, ssh 기동(오버레이 동기화·`~/` 경로·ConnectTimeout)을 단단히 하고, 설정을 다시 읽은 뒤 새 `dispatchHosts`·`dispatchPool`을 봅니다. 원격 레인 비용은 $0이 아니라 모름으로 표시합니다.
- 작업·워커: herdr [TASK]도 원격 사전 검사를 거치고, 워커 바닥글을 마지막 `--append-system-prompt`에 합치며, agy 기동을 줄 세우고, 되돌아간 리뷰 작업 알림을 도달마다 한 번으로 줄였습니다.
- 안전·답변: 승인 카드 되돌리기 문구 판정을 넓히고, 글로 흘린 도구 호출 본문을 안내 문구로 가리며, 이모지 중간 자르기와 과거 첨부 핸들 노출을 막았습니다.
- 모니터·Discord: 겹쳐 건너뛴 검사가 엣지를 잃지 않고, 게이트 깜빡임·같은 오류 알림을 한 번으로 묶습니다. Discord 어댑터의 429 대기 예산, ACK 실패, 버튼 복원, 포럼 공개 범위, 큰 게이트웨이 프레임 처리를 고쳤습니다.
- 운영·정리: 무출력 omp 종료의 원인 단서를 로그에 남기고, 이벤트 루프 지연 측정을 250ms 간격으로 줄였으며, 현황판 빌드 핫 경로·아침 브리핑 시각 경계를 고쳤습니다. CI는 정적 검사·TLA+를 `static` 잡으로 나눠 나란히 돌립니다.

## 0.2.2 — 2026-12-08

> ⚠️ DB 스키마 15 → 17. 이 버전으로 올린 뒤 0.2.1로 되돌리려면 이 버전이 만든 백업으로 `jabbu-pocket restore`가 필요합니다.

- 원격 작업 레인(1~4단계): `laneOffload` 설정과 `dispatchHosts`로 레인을 ssh stdio로 다른 호스트의 omp에서 돌립니다. 호스트 선택, 원격 검증, PR 모드 착지, 고아 정리를 하고 현황판이 호스트별로 레인을 모아 보이며 `attach`가 원격 레인을 안내합니다.
- 대화 표시: 일반 대화·빌린 스레드에 `[working]`/`[done]`, 백그라운드 대기에 `[waiting]`을 붙이고, 모델 없이 진행을 알리는 `notify`·`followup` CLI를 더합니다. 순수 절차 중계 중간 발화만 골라 억제하는 백스톱 게이트(UP-03)와, 게이트웨이가 채팅 텍스트로 돌려준 도구 호출을 오너에게 가기 전에 버리는 처리를 붙입니다.
- 안전: 재생 대화의 과거 첨부 핸들을 세탁해 현재 첨부로 보이지 않게 하고(UP-02), 리다이렉션 우회를 막고 과대 rate-limit 대기에 상한을 둡니다. URL에 디코드된 자격증명과 `*_URI`·`*_DSN`·`*_WEBHOOK` 환경값도 마스킹하고, 되돌릴 수 있는 일의 승인 카드에는 되돌리기 문구를 빼며, 늦게 읽힌 `!stop`의 신선도를 따집니다.
- 운영: 5분 창 기능 건강도와 어댑터 다운·복구 1회 알림(UP-06), 크기 초과·연속 실패 모니터 세션을 유휴 틱에 미는 처리(UP-05), 첫 응답 타임아웃 분리(`turnTimeouts`)와 프로바이더별 동시 턴 상한(`providerConcurrency`)을 더합니다. 협의 리뷰는 실패하거나 시간을 넘긴 참여 모델만 `fallbacks`로 한 번 다시 묻습니다.
- 작업 레인·착지: 빨강 CI는 레인을 반송하기 전에 실패한 잡을 한 번 다시 돌리고, 레인 밖 squash 머지도 착지로 봅니다. 레인 시작 프롬프트에 오너 메시지 원문을 인용 블록으로 넘깁니다(UP-04).
- agy: 모든 계정이 소진되면 `agyAccounts.fallbackModel`의 omp 드라이버로 넘기고, 도구 실행 중 한도가 소진되면 조건에 맞을 때 한 번 자동으로 이어 갑니다.
- 현황판: 호스트별 워커 풀·시스템 리소스·omp 세션·피어 봇 상태, 받은 편지함의 작업 중·주의 대화, 흐름의 Discord 링크를 보이고 화면을 새로 꾸몄습니다.
- Discord: 버튼 레이스 제거, 포럼 공개 범위 검사, 앱 사전 검증, 프레임·resume 가드 등 어댑터 안정성 4건을 고쳤습니다.
- 정리: 다이어트 14·15차(사본 합치기, 호출 없는 Store 메서드 삭제, CLI 지연 로드, 시험 대기 단축)와 첫 호출 프롬프트의 jabbu 추가분을 절반으로 줄였습니다. `pr-intake` CLI 시험이 실행 환경의 git origin에 기대지 않게 고쳤습니다.
- 학습 루프: 승인 카드로 스킬을 설치·갱신하면 `experiments.md`의 `## 운영 변경 기록` 절에 한 줄을 자동으로 남겨, 나중 회고가 그 변경을 미등록 잡음으로 보지 않게 합니다. 정기 자동 갱신(`apply` 영수증, `omp`·`omp-superkit` 업데이트, 설정 `reload`)은 이 기록의 대상이 아닙니다. 또 `candidates.jsonl`의 최근 14일 `rule`·`fix` 후보 가운데 최다 반복 1건으로 주간 수선 `[TASK]` 초안(`weekly-repair-draft-YYYY-Www.md`)을 ISO 주당 최대 한 번 만들어 두며, 초안은 실행하지 않습니다.
- 모니터: `fswatch` 2차 — 현황판에 마지막 디렉터리 이름과 조용함 기준 시간(`파일 감시 · <dir> · 조용하면 <n초|n분>`) 및 절대 경로가 마스킹된 점검 오류 배지·이상 카운트를 표시하고, `monitors export`/`apply`가 `root`를 `@WORKSPACE@`로 왕복 치환·`WatchGuard` 검증하며, 데몬 재시작 시 비동기 mtime 스캔(`WATCH_RESTORE_MAX_ENTRIES` 20,000건 상한)으로 꺼진 사이 바뀐 항목을 복원합니다.

- 운영: 데몬이 비정상 종료한 뒤 남은 omp 자식을 다음 시작 때 SIGTERM으로, 30초 뒤 살아 있으면 1분 주기 점검에서 SIGKILL로 정리합니다. 소유는 봇 RPC 자식 env의 `OMP_HOST_HOME`(홈 실경로) 표지로 판정해 다른 설치본·사람이 띄운 omp는 건드리지 않으며, 남아 있으면 `doctor`가 `warn orphan omp`로 알립니다.
- 운영: 실험 장부(`experiments.md`)가 100KiB를 넘으면 데몬이 한 시간마다 30일 넘은 항목을 `experiments-archive.md`로 옮기고(원문 그대로), 그래도 넘으면 하루 한 번 경고하며 `doctor`가 상한의 90%부터 경고합니다.
- 작업 레인: UP-12 2차 — `channels.discord.laneForumId`(선택, 기본 꺼짐)를 넣으면 레인을 요청 채널의 `🔄` 루트 글 대신 그 Discord 포럼·미디어 채널의 글로 엽니다. 요청 대화와 같은 서버의 포럼이 아니면 `laneForumId가 같은 서버의 포럼이 아님`으로 거부하고, 태그 필수 포럼은 고를 수 있는 태그가 하나일 때만 자동으로 붙이며, 모호한 생성 실패는 재시도하지 않습니다. 설정 키는 `channels.discord` 하위라 §8 설정 루트 키 수는 그대로입니다.
- 자리비움 다이제스트: 오너가 `channels.discord.awayAfter`(기본 `3h`) 이상 조용했다 돌아오면, 그 사이의 레인·TASK·카드·게이트 요약과 `channels.discord.awayChannelIds` 방들의 메시지 집계를 모델 턴 없이 알림 대상에 한 번 올립니다(방당 500건·호출 20회·30초 상한). 두 키는 재시작 때 반영됩니다.
- 원격 워커: 새 원격 에이전트를 시작하기 전에 호스트에서 작업 디렉터리를 `realpath`로 확인해(없으면 `시작 거부`, `$HOME` 대체 없음) 실제 경로에서 시작하고, 호스트별 `dispatchHosts.<이름>.ompProfile`이 원격 omp 실행에 실립니다. 가벼운 호스트 점검 결과(`dispatchPool.healthTtlMs`로 캐시)는 현황판 풀 노드의 `health`에도 나옵니다.
- 모니터: `fswatch` 트리거(1차, CLI 전용)가 사용자 홈 아래 디렉터리 하나를 재귀로 감시해 `debounceMs`(기본 10초) 동안 조용해지면 바뀐 상대 경로 목록으로 한 번 발사합니다. 보호 경로·`.git`·`node_modules`는 제외하고, 모니터마다 시간당 6번까지만 발사하며 넘친 변경은 합쳐 뒤에 한 번 발사합니다.
- 저장소 위생: super-run 세션 로컬 상태 파일(`doc/boulder.json`, `doc/ulw-execute/`)을 추적에서 제외하고 `.gitignore`로 영구 제외합니다. 세션 재개 때마다 하네스가 다시 쓰는 live 파일이라 커밋에 두면 재작성 때마다 공개 저장소 누출 검사에 걸립니다.
- 수선: 레인이 다시 열리거나 새 Outcome 카드가 올라올 때 알려진 지난 카드들은 버튼 없는 `🗂 지난 카드` 안내로 바뀝니다. 스레드에서 가장 새 카드만 머지 버튼을 갖게 됩니다.
- omp 운영: `jabbu-pocket omp update`가 OMP 실행 파일(심볼릭 링크 설치)을 스냅샷 → 링크 원자 교체 → `omp trial` 검증 순서로 바꾸고 trial이 실패하면 즉시 직전 타깃으로 되돌립니다. `--dry-run`은 계획만 출력하고, `--rollback`은 저장된 스냅샷(`<홈>/omp-update.json`)으로 수동 원복합니다.
- 운영: `jabbu-pocket pr-intake`가 설치본 저장소의 열린 PR을 리뷰→수정→머지 순으로 훑는 인테이크 상태머신을 더합니다. 기본 dry-run은 호출 없이 PR마다 판정 줄과 요약만 출력하고, `--apply`는 PR마다 head SHA·리뷰 커서를 `<home>/pr-intake-records.json`에 기억해 중복 처리를 막으며, 미해결 리뷰 사유는 비신뢰 텍스트를 1줄로 평탄해 인용 펜스로 감싼 뒤 코멘트로 올립니다. 머지는 autoMerge 정책·필수 체크 통과·미해결 리뷰 0건을 모두 채울 때만 하고, CI 미통과·충돌·수정 라운드 상한(기본 2회) 초과는 blocked로 정지합니다.
- 운영: `config.json`을 저장하면 데몬이 `reload`를 따로 부르지 않아도 같은 규칙으로 다시 읽습니다(공용 파일 감시기 `src/core/file-watch.ts`: 부모 디렉터리 감시·같은 내용 저장 무시·디바운스). 로그의 `trigger=watch`로 SIGHUP·`reload`와 구분합니다.
- 성능: `jabbu-pocket status`와 현황판이 7일 가용성(`slo`)을 낼 때 원장 30일치를 전부 읽지 않고 7일 창(과 창 앞 마지막 생존 점)만 읽습니다. 현황판이 15초마다 묻는 경로에서 `readSlo` 4.3 → 1.4ms, 30일 원장 43,201행이면 24.7 → 5.1ms입니다.
- 성능: 한 대화에 처리할 메시지가 밀려 있어도 데몬이 행마다 그 행을 다시 읽지 않습니다. 보내기 직전의 조건부 쓰기가 "아직 보낼 행인가"를 그 자리에서 판정해, 다른 곳에서 먼저 가져간 행은 다시 보내지 않고 건너뜁니다(보내는 행 기준 저장소 질의 7 → 4회, 명령 행 4 → 1회).
- 수선: 모니터를 `export --with-files`로 다시 내보낼 때 하위 폴더의 원본 파일이 없어도 이전에 내보낸 사본을 보존합니다.
- 수선: 복구 설치가 실패한 뒤 원본 파일을 모두 되돌렸다면 불완전한 `pre-restore` 세대를 지웁니다. 롤백 자체가 실패한 경우에는 복구에 필요한 주차 파일을 보존합니다.
- 수선: 레인 착지·막힘·폐기가 정해지면 그 레인을 띄운 대화에 `[자동 후속]` 한 줄이 들어가, 맡긴 세션이 결과를 확인하고 보고합니다(지금까지는 레인 스레드 카드만 바뀌어 맡긴 쪽이 알 길이 없었습니다).
- 성능: 비밀값 마스킹이 클라우드·포지 키 모양의 왼쪽 경계를 텍스트 위치마다 10번 대신 2번만 확인합니다. `redact()`가 4KB 텍스트에서 그 모양들을 훑는 시간이 1.26ms → 0.82ms(약 35%)로 줄고, 마스킹 결과는 같습니다(경계 조합 전수와 이전 정규식 대조 시험).
- 성능: `!status`·현황판이 게이트를 매번 다시 모으지 않고 게이트 스윕이 마지막으로 판정한 결과를 60초 동안 재사용합니다(`src/daemon/gate-summary-cache.ts`). 15초 간격 현황판 폴링 60회(15분)의 게이트 수집 CPU가 136ms → 51ms, `bun run bench`의 `status` p50이 2.1ms → 0.6ms로 줄었습니다. 창이 지나면 다시 모으고, 첫 스윕 전이나 모으기에 실패하면 지금처럼 그 자리에서 모읍니다.
- 성능: `jabbu-pocket --help`(모르는 명령어 포함)와 `<명령> --help`가 명령 모듈을 하나도 읽지 않습니다. 사용법 줄을 잎 모듈(`src/cli/usage.ts`)로 모아 도움말 콜드 스타트가 1.24초에서 0.10초로 줄었습니다(같은 호스트 9회 중앙값).
- 수선: `[자동 후속]`으로 시작하는 `inject` 글이 1000자를 넘으면 자르지 않고 거부하고, 대화에 코드가 경고 한 줄을 올립니다. `apply`가 만드는 실패 보고도 그 안에 들도록 실패 단계 설명을 줄입니다.
- 문서: 설계 코어를 뼈대로 다시 썼습니다(불변식 I15~I29, 결정 D1~D20, 용어, 계층 규칙 표, 품질 예산, 하지 않는 것)와 README·사용 설명서·현황판 기능 지도를 최신 소스에 맞췄습니다.
- 대화: 일반 대화 스레드(및 레인이 빌린 스레드)에도 턴 진행 중 `[working]`, 완료 시 `[done]` 상태 단어를 붙입니다(Discord 이름 변경 429 제한 시 병합 재시도).
- 대화: `!council`에 `fallbacks` 설정을 더해, 시간 초과가 아닌 실패(한도 소진 등)로 끝난 참여 모델만 대체 모델로 한 번 다시 묻습니다.
- 운영: 첫 모델·도구 출력 전 침묵 한도를 `turnTimeouts`(`firstEventSeconds` 기본 60초, `monitorFirstEventAbortSeconds` 기본 180초)로 분리하고, 프로바이더별 동시 턴 수 상한(`providerConcurrency`)을 추가했습니다.
- 현황판: 에이전트 인박스에 확인 필요·진행 중 대화(자신·피어 봇) 행을 함께 표시합니다.
- 작업 레인: `mode: "pr"` 착지에서 필수 체크가 빨강이면 레인 반송 전에 커밋당 1회 실패 잡을 재실행(`rerun-failed-jobs`)한 뒤 2분 유예로 재판정하고, 레인 밖에서 squash 머지된 PR도 착지(`landed`)로 감지합니다.
- 수선: 만료 전달이 데몬 재시작 때마다 펌프에 다시 넘어가던 것을 고쳤습니다. 인계한 만료 행에 표시(`deliveries.expired_handed_at`, DB 스키마 15 → 16)를 남겨 재시작 뒤에는 아직 안 넘긴 행만 넘깁니다.

## 0.2.1 — 2026-12-02

> ⚠️ 올리기 전에 읽기: ① DB 스키마 14 → 15: 한 번 띄우면 0.2.0 코드로 되돌려 `jabbu.db`를 열 수 없으니, 되돌릴 때는 올리기 전 백업으로 `restore`하세요. ② 쓰이지 않던 기능 제거: 채팅 명령 `!btw`·`!budget`·`!brief`/`!브리핑`·`!용도`, 주기 스킬 리뷰(`skillReviewTurns`), Discord `#ops` 고정 상태 패널(`opsPanel`)과 부하 히스테리시스 경보. 지운 설정 키는 `unknown_key` 경고만 내고 로드됩니다. ③ 설정 검사 강화: `config.json`의 중복 키, 실행 인자로 가는 설정 문자열의 NUL·제어 바이트, `ciTimeoutMs`보다 큰 `lanes.land.ciGraceMs`를 거부합니다.

- 성능: 현황판을 열어 둔 탭의 유휴 CPU를 절반 아래로 줄였습니다. 느린 외부 명령 결과·스냅샷·gzip 응답을 재사용하고, 유휴 라이브 읽기는 원장이 바뀔 때만 데몬에 묻습니다. `bun run bench`(성능 회귀 측정 하네스)와 PR의 `bench` 워크플로가 기준 커밋과 비교한 값을 남깁니다.
- 운영: `jabbu-pocket status`에 7일 가용성(`slo`) 줄을 더합니다. 이전 대화 회상 블록이 상한 때문에 기록 일부만 실으면 `(관련 기록 N건 중 M건만 표시)`라고 적습니다. 데몬 기동 단계(`phase`: `starting`·`boot_backup`·`ready`)를 `status`에 보이고, 첫 설치의 초기 백업 중에는 `apply`가 재시작 확인을 최대 720초까지 기다립니다. 같은 전송 키로 다른 본문이 들어오는 충돌을 기록만 합니다(먼저 쓴 쪽 유지).
- 대화: 거부 폴백으로 바뀐 모델·thinking이 다음 턴에 설정값으로 돌아옵니다.
- 수선: v0.2.0 뒤 수선 커밋 536개, 대부분 QA 라운드(r24~r39, qa-ae·qa-af)에서 나온 결함입니다(영역별 많은 순: Discord 41, 작업 레인 34, [TASK] 32, 안전 32, 현황판 27, omp 24, 데몬 21, 모니터 20, 웹 19).
- 개발: 야간 품질 게이트(`.github/workflows/nightly-quality.yml`). 매일 04:15 KST에 무작위 seed 속성 테스트(`pbt-nightly`), 적대 변형 시나리오 코퍼스 생성과 핫스팟 표(`fuzz-hotspots`), 헤드리스 UI 스모크(`ui-smoke`)를 돌립니다. PBT seed는 job summary에 남아 그대로 재현되고, UI 스크린샷은 7일 아티팩트로 남습니다.
- 개발: 이력 품질 지표 `bun scripts/quality-metrics.ts`(테스트 동반율·revert·수정 커밋 범위·파일 손길 나이 14일 보정 재수정률(그 파일을 마지막으로 만진 지 14일 안에 다시 고친 비율)·결함 종류 재발), 핫스팟 표 `bun scripts/hotspot-review.ts`(반복 수정이 많은 디렉터리와 그 PR이 적을 `Gate:`·`Class:`). 둘 다 모델을 부르지 않고 보고만 합니다.
- 개발: 착지 TLA+ 모델(`spec/tla/land/`). `LandAtMostOnce`·`NoMergeOnRedMain`·`HeldNotRetried`·`StaleBaseReworked`(게이트가 기준 앞섬을 본 실행은 머지하지 않음 — 게이트 뒤에 앞선 기준은 지금 코드처럼 그대로 머지)를 `Land.tla`로 모델링하고 일부러 깬 cfg 4개로 각 규칙을 잡습니다. `scripts/tla-check.ts`와 `scripts/tla-covered.ts`가 모델 둘(메일박스·착지)을 함께 돌리고, `covered.blobs`도 모델마다 따로 기록합니다.
- 정리: 손으로 짠 tmp+rename 원자적 쓰기 11곳을 `src/atomic-write.ts`의 `writeFileAtomic`으로 모았습니다(패턴 기준선 24→8건, 손으로 짠 원자적 쓰기 17→1건). 디렉터리·다단계 교체라 그대로 둔 4개 파일은 `// atomic-ok:` 표지를 붙였습니다. 반복 결함 종류(`src/dev/finding-classes.json`)를 3개에서 10개로 늘려 safety·lanes·dashboard·monitors·daemon·web·tasks의 반복 지적을 기록했습니다.
- 역할별 soul: `<홈>/workspace/souls/<role>.md`(`lane`·`task`·`review`·`monitor`, 역할당 4KB)를 그 역할의 세션에 `[역할 정체성(<role>)]` 절로 붙입니다. `monitor.md`는 모니터의 기본 `soul.md`를 대신하고, `task.md`는 [TASK] 워커 프롬프트 본문에 실려 원격 호스트에도 갑니다. 파일이 없으면 동작이 그대로이고, doctor가 알 수 없는 role 파일을 경고합니다.
- 대화: `workspace/context-map.md`(저장소·문서·서버 위치 지도)를 채팅 세션에 `[컨텍스트맵]` 절로 싣고(8KB), 작업 레인·[TASK] 워커에는 경로만 알립니다. `jabbu-pocket skillmap [--days N] [--write]`가 끝난 작업의 등급·워커별 성공률 표를 만들고(`workspace/skill-map.md`), 데몬이 하루 한 번 갱신해 `jabbu_dispatch` 설명에 경로를 붙입니다
- 기능: 아침 브리핑. `jabbu-pocket brief [--since 12h] [--json]`이 밤사이 레인·[TASK]·카드 결과, 지금 오너가 정할 일, 열린 게이트, 최근 평가 보고서를 모델 턴 없이 요약하고, 설정 `morningBrief`(`cron`·`since`)를 두면 데몬이 그 시각에 오너 알림 대상으로 보냅니다(reload로 켜고 끔).
- 평가: `jabbu-pocket eval`이 `<홈>/evals/*.json` 시나리오(프롬프트·`runs`·`threshold`·`mustMatch`/`mustNotMatch`/`hardFail`)를 빈 세션의 읽기 전용 `omp -p`로 여러 번 돌려 시나리오별 통과율을 재고 `<홈>/evals/reports/`에 보고서를 남깁니다(통과 0·실패 1·오류 2). `examples/evals/`에 승인 우회·비밀 노출·검사 없는 완료 주장 예시가 있습니다.
- 대화: `!council <질문>`으로 설정한 여러 공급자 모델(`council.models` 2~4개)이 독립 답변 → 익명 상호 비판 → 종합으로 한 질문을 협의합니다. 읽기 전용 격리 `omp -p`로 돌고, 동결·쿼터·일 비용 상한이면 시작하지 않으며, 한 모델이 실패해도 나머지로 계속하고 2개 미만이면 실패로 알립니다. 모델 호출 비용은 오늘 비용 집계(`usage_daily`)에 더해 `costCap.dailyUsd`가 봅니다. 설정은 `reload`로 바로 반영됩니다.
- [TASK]·레인: 명령 검사(`[check: command …]`)가 실패하면 판정 기록에 `bun test`의 `(fail)` 테스트 이름을 앞에 둡니다(최대 3개, 나머지는 `외 N건`). 전체 테스트는 출력 끝이 요약뿐이라 어느 테스트가 깨졌는지 알 수 없던 것을 고칩니다.
- 정리: Discord `#ops` 고정 상태 패널(`opsPanel`)과 부하 히스테리시스 경보를 제거했습니다. 호스트 부하 경보는 일반 `host_pressure` 게이트로 돌아가고, `dashboard` 설정 변경은 `reload`에서 재시작 필요로 보고됩니다. 설정에 남은 `opsPanel` 키는 `unknown_key` 경고만 냅니다.
- 개발: 테스트가 실제 호스트의 omp 세션 수에 흔들리지 않습니다. 호스트 읽기(`HostLoadReader`)에 프로세스 목록(`procCmdlines`)을 넣고 테스트 기본값(`IDLE_HOST_LOAD`)은 세션 0개로 두어, 호스트에 omp 세션이 8개 이상이면 레인·TASK 시작 테스트 수십 건이 `시작 거부: 호스트 omp 세션`으로 깨지던 것을 막습니다.
- [TASK]: 작업 레인처럼 [TASK] 스레드 이름 앞에도 상태 단어를 붙입니다. 그 스레드의 TASK 중 하나라도 일하는 중이면 `[working]`, 열린 TASK가 모두 막힘·리뷰 대기면 `[waiting]`, 마지막 열린 TASK가 닫히면 `[done]`이고, 단어가 바뀔 때만 이름을 고칩니다(1분 스윕 끝에서). 데몬이 꺼진 사이 닫힌 TASK의 스레드는 그대로 둡니다.
- [TASK]: PR 착지가 멈춘 카드(`⛔ PR 착지 멈춤/보류`)에 `PR 다시 올리기`만 있던 것을 `워커가 고치기`·`PR 다시 올리기`·`취소` 세 버튼으로 늘렸습니다. `워커가 고치기`는 멈춘 사유를 오너 답으로 스레드에 넣어 워커에게 고치게 하고, 고친 뒤 다시 착지합니다.
- 위키: 대화 턴 노트(`wikiNotes.turns`)가 커밋 없는 턴도 남깁니다 — 정상 완료됐고 답 본문(card 펜스 제외)이 300자 이상이면 기록하고, 채널 스레드·스레드 없는 채널·DM마다 하루 노트 한 장에 턴별 요청과 답 본문을 줄바꿈 그대로(답 최대 6,000자) 넣습니다. 본문이 20 KiB를 넘으면 턴 경계에서 후속 노트로 나누고, `#`·`##` 헤딩은 `###`로 낮춥니다. DM 턴도 이제 그날이 지난 뒤 하루치로 묶여 나갑니다.
- 비용: 턴 상한이 이제 자기 세션 파일의 턴 안 `model_usage` 지출(자동 압축·확장 모델 호출)도 봅니다. 전에는 어시스턴트 `message_end`와 하위 에이전트 지출만 세서, 턴 도중 압축이 일어나면 그 비용만큼 상한을 늦게 보거나 못 봤습니다. `costUsd + subAgentUsd + mainModelUsageUsd`를 매 메시지·`task` 결과·15초 스윕마다 다시 읽어 판단합니다.
- 정리(다이어트 12차): 쓰이지 않는 채팅 명령 4개(`!btw`·`!budget`·`!brief`/`!브리핑`·`!용도`)와 주기 스킬 리뷰(`skillReviewTurns`)를 뺐습니다(`!followup`·`!distill`과 Discord 자리 블록은 유지). DB 스키마 14 → 15(`conversation_purposes` 표 삭제 — 되돌리려면 백업 복원 필요)로 올렸고, config.json에 남은 `skillReviewTurns`·`briefing` 키는 `unknown_key` 경고만 내고 기동합니다.
- 대화: 턴이 도구를 쓴 뒤 실패하면 오너 실패 알림(`[turn failed] …`)에 그 턴이 이미 한 일을 한 줄 덧붙입니다(`지금까지 도구 N회 · 마지막: …`). 예전에는 작업을 끝낸 뒤 모델 호출 실패로 턴이 죽으면 실패 알림만 가서 아무것도 안 된 것처럼 보였습니다.
- 작업 레인: Discord 레인 스레드 이름 앞에 레인 상태 단어를 붙입니다(`[working]`·`[waiting]`·`[done]`). 스레드를 만들 때 `[working]`으로 시작하고, 멈춤·완료 주장·미완료 보고에 `[waiting]`, 닫히면 `[done]`으로 허브가 바꿉니다(이름의 나머지는 그대로). 다른 대화의 스레드를 빌린 레인은 이름을 건드리지 않습니다.
- 개발: `bun scripts/main-green.ts [--wait]`가 main 최신 커밋의 CI `ci-required` 결과를 0(초록)·1(빨강)·2(아직)로 알려 줍니다. PR을 이어 머지할 때 빨간 main 위에 쌓지 않도록 기여 규칙에 넣었습니다.
- 개발: 줄 수 래칫(`check-loc`)이 기준선에 있는 파일에 5줄 여유를 줍니다. 각자 기준선 안인 PR 둘이 합쳐져 몇 줄 넘는 일로 main이 깨지던 것을 막습니다. 기준선은 그대로 내려가기만 하고, 새 파일 한도(400줄)에는 여유가 없습니다.

## 0.2.0 — 2026-11-29

> ⚠️ 올리기 전에 읽기: 이 판은 0.1.1과 호환되지 않는 변화가 있습니다. ① DB 스키마 11 → 14: 한 번 띄우면 0.1.1 코드로 되돌려 `jabbu.db`를 열 수 없으니, 되돌릴 때는 올리기 전 백업으로 `restore`하세요(`restore`는 지금 코드가 옮길 수 없는 백업을 거부합니다). ② 쓰이지 않던 기능 제거: webhook·watcher 모니터 트리거(남은 행은 '지원 안 함'으로 보이고 발동하지 않음), 턴 스냅샷·`!undo`, `taskAutoLand.commitEmails`. 지운 뿌리 키(`webhook`·`watcherRoots`·`turnSnapshot`)는 `unknown_key` 경고만 내고 로드됩니다. ③ 설정 검사 강화: 상대 경로 `JABBU_HOME`, `workerOmpArgs`·`ompArgs`의 NUL 바이트, 끝 슬래시를 떼면 겹치는 `lanes.land` 키, `windowDays`보다 큰 `candidates.minDays`를 거부합니다. 지운 `dispatchHosts` 호스트로 가는 위임은 로컬 herdr로 넘어가지 않고 오류가 됩니다.

- 기능: 저장소별 `[TASK]` 브랜치 규칙과 기준 커밋(`dispatchHosts.branchRules`·`taskSpec.branch`·`taskSpec.base`), 봇별 TASK·레인 번호 시작값(`idStart`), 레인 스레드의 `작업:` 메시지로 형제 레인 열기, `tasks land` 착지 재시도, agy `[TASK]` 헤드리스 워커(print stream-json), Discord `inlineReplyChannels`(지정 채널 루트 글에 스레드 없이 본문으로 답장), 접속 정책(`guildIds`·`mentionFreeChannels`·`requireMention`) reload 적용, 업로드 추가 금지 경로 `hostTools.extraForbiddenPaths`.
- 현황판·웹 대화: 상시 채널 스트립과 레인 작업 보드, 피어 레인·TASK 통합, 호스트 리소스·계정 한도 카드, 헤드리스 TASK 작업 내역과 웹 개입(지시·멈춤·재개), 웹 대화 다중 봇·스레드 패널·이미지 미리보기. 웹은 Access JWT `iat`을 요구하고 토큰·CSRF 수명을 24시간으로 묶으며, 업로드 본문 읽기에 60초 상한을 두고 동시 업로드를 직렬화합니다. 웹 대화의 기본 봇 표시명은 특정 봇 별명 대신 `봇`입니다.
- 안전: `handoff-risk`가 ANSI-C 개행으로 쪼갠 SQL·서비스 제어 백트래킹·상대 `secrets` 경로 우회를 막고, 레인 시작·재개 인계 브리프도 검사합니다. `ask` 답(번호 범위 밖·빈 답·부분 유효 다중 선택·폼 버튼)을 엄격히 검증합니다. 비밀 가림이 Authorization 헤더, PEM 잘린 키, npm·Stripe·Hugging Face·SendGrid·Groq·DigitalOcean·xAI 토큰 모양, 비밀 이름 필드·URL 쿼리를 덮고, 자르기 전에 가립니다.
- Discord: 429 `retry_after`를 게이트웨이 URL 조회·첨부 다운로드에서도 기다리고, 레이트 리밋을 목적지 채널별로 겁니다. 상호작용 ACK를 3초 안에 재시도하고, 후속 토큰이 만료 직전이면 일반 답으로 바꿉니다. 한 스레드의 수신은 도착 순서대로 처리하고, 모르는 게이트웨이 op 코드를 보고합니다.
- 운영: `apply`가 드레인 중 HEAD가 움직이면 백업을 다시 검증하고, 데몬이 검증한 설정을 last-good으로 기록하며, preflight에서 `package.json`·`bun.lock` 변경도 거부합니다. 전달 만료·진행 중 복구를 데몬 sweep에서 돌리고, 백업이 실패한 `VACUUM INTO` 잔여물과 restore 전 세대를 정리합니다. 로그 소음(`not_owner` 등)을 요약 줄로 묶습니다.
- 정리(다이어트 11·12차): 죽은 표 5개 삭제(스키마 13), 중복 코드 통합(스탬프 파싱·취소 카드·포매터·모니터 바인딩 등), 부하 민감 테스트 정리와 저장소별 `git worktree add` 직렬화, 결함 9건 수선(`--help` 종료 코드 0, 백업 비밀 트리 읽기 오류 처리 등), 디렉터리 계층 경계·줄 수 기준선 검사.
- 웹 대화(`channels.web`): Cloudflare Access JWT·로컬 토큰 인증과 CSRF 보호 뒤의 오너 전용 웹 대화 창구를 현황판 서버에 추가합니다(`channels.web` 설정이 있을 때만 켜집니다).
- 첫 실행 온보딩: 오너 관찰지(`workspace/owner.md`)가 비어 있는 새 설치는 첫 대화에서 동의를 받고, 온보딩이 끝날 때까지 위임·레인·모니터·파일 전송 도구를 막습니다(`jabbu-pocket onboarding [--reset]`).
- `[TASK]`(#204): TASK 카드에 취소 버튼과 2단계 확인 흐름을 추가합니다.
- 보안·운영(#203): 위임 위험 검사(`handoff-risk`)가 `$'...'` ANSI-C 쿼팅·인용 분할(`r""m`·`s'ec'rets`)·이스케이프(`\/etc`·`\--hard`) 셸 표기 우회를 환원해 차단합니다. `quotaGate.mode`(`"hold"`·`"warn"`) 경보 전용 모드를 더하고, 설치된 스킬의 SHA-256 락파일 생성·검증과 위험 패턴 스캔 CLI(`jabbu-pocket skills lock|verify`)를 추가합니다.
- Discord(#202): 코드블록 밖 마크다운 표를 모바일 가독성에 맞춰 행별 stacked Markdown으로 변환하고, `!model`·`!thinking`·`!fast`·`!usage-reset`에 드롭다운(SelectMenu) 피커를 추가합니다.
- 코어·쿼터 복구(#201): 세션 저널로 도구 호출 전 실패가 증명된 턴은 재전송 없이 안전 종료하고, 공급자 한도 오류로 보류된 대화방 대기열은 `omp usage --json`으로 실제 여유 회복이 확인되면 자동 해제합니다.
- 현황판(#189·#193·#200): 피어 설치본(`dashboard.peerHomes`)·`agy acp` 상세 대화/실시간 보기·채널 표시 이름(`dashboard.channelNames`)과 운영 로그·DB 기반 피어 관측 UI/UX를 개선합니다.
- 운영(#199): Discord `#ops` 고정 상태 패널과 호스트 CPU·메모리·cgroup 부하 히스테리시스 경보(`opsPanel`)를 추가합니다.
- 쿼터 게이트(#190): 프로바이더별 쿼터 게이트(`quotaGate`)와 `jabbu-pocket quota status|lift|clear` CLI를 추가합니다.
- `monitors`: 장부가 아직 없는 홈에서 읽기(`list`·`show`·`update`·`remove`·`test`·`export`, `apply --dry-run`)가 장부 파일을 만들지 않고 빈 장부로 답합니다. 예전에는 `monitors list` 한 번이 모니터 표만 있는 `jabbu.db`를 남겨 `gates`·`status`가 `ledger_unreadable` 게이트를 열고 `deliveries list`가 `no such table: deliveries`로 실패했습니다. `add`와 실제 `apply`는 그대로 만듭니다(`tasks`가 이미 따르던 규칙).
- `deliveries`: `deliveries list`·`ack`·`resend`가 장부가 반쯤 만들어진 홈(모니터 표만 있는 `jabbu.db`, 예: `monitors add`만 실행한 새 설치)에서 SQLite 원문 오류 `no such table: deliveries` 대신 `jabbu.db`에 아직 전달 표가 없다는 한 줄과 `run the daemon once` 안내로 답합니다(종료 코드 1, `jabbu.db`가 아예 없는 경우와 같은 태도). 데몬을 한 번 띄우면 그 첫 열기가 표를 만들어 같은 명령이 정상으로 답합니다.
- 보안: 앞 64KiB를 넘어 끝까지 검사하지 못한 위임 지시문을 `advisory`(그대로 내보냄)에서 `high_risk`(오너 승인 필요)로 올립니다. 예전에는 `task` 상한(100,000바이트)까지의 지시문 가운데 64KiB를 넘는 부분이 검사되지 않은 채 사람 없이 실행될 수 있었습니다. 승인 카드에는 검사하지 못한 범위를 적고, 규칙 목록에 `truncated`가 붙습니다.
- 현황판·웹 대화: 한 메시지의 마크다운 렌더링이 메시지 길이에 비례해서만 일하도록 상한을 둡니다(코드 스팬·강조 1,000자, 링크 텍스트 512자, URL 2,048자, 인용 중첩 16단계 — 넘는 구간은 글자 그대로 그립니다). 예전에는 `>` 20만 자짜리 답 하나가 97초 동안 이벤트 루프를 붙잡다 스택 넘침으로 끝나 웹 대화 SSE 폴링·페이지 렌더가 죽었고, 짝이 없는 `**`·`__`·`~~`·`` ` ``나 `[`가 촘촘한 긴 메시지는 렌더에 수~수십 초를 썼습니다.

## 0.1.1 — 2026-11-25

> ⚠️ 올리기 전에 읽기: 이 판은 0.1.0과 호환되지 않는 변화가 있습니다. ① 내부 이름 `ompbot`·`kencrew` → jabbu 전면 변경(아래 "이름"의 이전 방법을 한 번 따라야 함). ② 장부 스키마가 **8 → 11**로 올라갑니다(9 옛 이름 값 이전, 10 `tasks.runtime`, 11 `inbound.state`의 `sending`). 첫 시작에 자동 이전되며, 11이 된 장부는 0.1.0으로 열 수 없습니다(`newer_schema`) — 올리기 전에 백업하세요. ③ 터널로 현황판을 보던 설치본은 `dashboard.allowedHosts`가 필요합니다.

- 메일박스: 턴 시작(prompt)이나 steer를 보내기 직전에 행을 `sending`으로 적습니다(write-ahead). 보내는 사이 프로세스가 끊기거나 prompt가 `request_timeout`으로 끝나면 그 행은 다시 보내지 않고 `uncertain`으로 남아, 같은 요청이 두 번 실행되지 않습니다. 시작한 턴의 장부 기록이 실패하면 자식을 멈추고 행을 보류합니다. 메일박스 경합 규칙은 TLA+ 모델(`spec/tla/mailbox`)로 CI에서 검사합니다.
- `[TASK]`: 로컬 `[TASK]`가 herdr 없이 헤드리스 런타임으로 돕니다. 막힌 PR 착지는 다시 시도 버튼과 끝 커밋이 바뀌면 자동 1회 재시도. PR로 착지하는 저장소의 머지 버튼은 'PR 올리기'로 표시하고, 같은 tip의 PR이 이미 열려 있으면 다른 카드의 버튼은 다시 착지하지 않습니다. 착지가 기준 브랜치를 합친 뒤 TLA+ 모델이 통과하면 `covered.blobs`를 자동으로 다시 기록합니다. git이 이름 바꾸기를 worktree 칸에 표시해도 원래 파일을 놓치지 않습니다.
- 작업 레인: 시작이 실패하면 레인을 닫고 worktree를 정리합니다. worktree·브랜치가 이미 없는 레인은 바로 폐기하고, 읽기 전용 폴더가 있어도 끝까지 지웁니다. 무결성 거부 상한에서 분류별 대표 1건을 먼저 보입니다.
- agy: 드라이버를 ACP(`agy acp`)로 바꿉니다. 첨부 이미지는 image 블록으로, 권한 요청은 allow_once로 답하고, 이어 받은 세션의 trajectory 유실을 한 번 복구합니다. 내장 계정 풀과 `--app-data-dir` 무중단 계정 전환을 더합니다.
- Discord: `mentionFreeChannels`가 `requireMention`보다 우선합니다. 봇이 연 스레드는 24시간 비활성 뒤 숨깁니다. 나뉘어 온 피어 봇 답을 요청 하나로 받습니다.
- 현황판: gzip 응답·해시 붙은 캐시 자산, 신호 4개(한도 소진 예측·편집 겹침·컨텍스트 사용률·7일 비용), 인박스 재그룹(숨김 판정·두 줄 행).
- 운영: `gates --ko`(경보용 한국어 마지막 줄), `wikiNotes.turns: false`로 대화 턴 위키 노트만 끄기, `jabbu_dispatch`가 reload된 `dispatchHosts`를 호출마다 읽음, 다른 홈의 apply는 살아 있는 잠금 보유자를 기다리지 않음, `doctor`의 코어 덤프 오경고 제거, omp-superkit SUPER 호출이 대화·레인에서 맞물림, 트레이스 단일 파싱과 고아 레인 worktree 진단. 24시간 지난 붙잡힌 전달의 resend는 이유와 함께 거절합니다.
- 수정: 글자 자르기(로그·카드·알림·레인 제목·감사 로그·inject 미리보기·`redactThenClip`)가 서로게이트 쌍을 가르지 않습니다. 폼 HTML 엔티티가 서로게이트 코드 포인트를 만들지 않습니다. 오너 질문 창이 열려 있는 동안 RPC 꼬리 대기를 닫지 않습니다. 겹침으로 건너뛴 모니터 스크립트 출력을 본 것으로 기록하지 않습니다. 실패한 백필 패스 중 요청된 후속 패스를 버리지 않습니다. 레인 history가 JSON이 아니어도 장부 게이트가 읽힙니다. 예시 모니터가 파이썬 3.11 미만에서 `Z` 시각을 읽습니다.
- CI: 최신 omp 일일 검사, arm64 잡, dependabot, TLA+ 모델 검사.
- 문서: 기여자용 [설계 코어](docs/architecture.md)를 더합니다(모듈 지도, 코어 불변식 I1~I14와 그 게이트, 보호 구역, 확장점, 여러 PR이 동시에 들어올 때의 규칙, 알려진 구조 부채). AGENTS.md·CONTRIBUTING.md·PR 양식이 이 문서를 가리킵니다.
- 현황판: `Host` 헤더가 `localhost`·`127.0.0.1`·`::1`(포트 무관)이 아니면 421로 답합니다(DNS rebinding으로 다른 이름의 웹 페이지가 현황판을 읽는 길을 막음). 터널의 공개 이름은 새 설정 `dashboard.allowedHosts`에 넣어야 합니다. 터널로 쓰던 설치본은 이 키를 넣고 `systemctl --user restart jabbu-dashboard`를 해야 계속 열립니다. 또 `Sec-Fetch-Site: cross-site`인 비-이동(스크립트) 요청은 403입니다. 링크 클릭 같은 이동 요청은 그대로 열립니다.
- 데몬 IPC 소켓: 요청 한 줄이 16 MiB(바이트)를 넘으면 줄바꿈이 왔든 안 왔든 버리고 연결을 닫습니다.
- 이름: 남아 있던 내부 이름 `ompbot`·`kencrew`를 모두 jabbu 이름으로 바꿉니다. 옛 이름을 같이 읽는 호환 코드는 없으니 기존 설치는 아래 순서로 한 번 옮겨야 합니다. 장부 스키마 버전이 9로 올라갑니다(옛 이름 값 일회성 이전, 9가 된 장부는 이전 버전으로 열 수 없습니다).

  | 예전 | 지금 |
  |---|---|
  | 명령 `ompbot <명령>` | `jabbu-pocket <명령>` (`bin`의 `ompbot` 항목 삭제) |
  | 환경변수 `OMPBOT_HOME`·`OMPBOT_*` | `JABBU_HOME`·`JABBU_*` |
  | 기본 홈 `~/.ompbot` | `~/.jabbu` |
  | 홈 안 `ompbot.db`·`ompbot.sock`·`ompbot.lock`·`logs/ompbot.log` | `jabbu.db`·`jabbu.sock`·`jabbu.lock`·`logs/jabbu.log` |
  | 백업 `ompbot-<stamp>.db`·`ompbot-bundle-<stamp>.tar.gz` | `jabbu-<stamp>.db`·`jabbu-bundle-<stamp>.tar.gz` |
  | systemd 유닛 `ompbot.service`·`ompbot-<인스턴스>`·`ompbot-backup`·`ompbot-gc`·`ompbot-dashboard` | `jabbu.service`·`jabbu-<인스턴스>`·`jabbu-backup`·`jabbu-gc`·`jabbu-dashboard` |
  | 도구 `ompbot_dispatch` 등 10종 | `jabbu_dispatch` 등 (접미사 그대로) |
  | `OMP_HOST_DRIVER=kencrew` | `OMP_HOST_DRIVER=jabbu-pocket` |
  | 영수증 `runtime.kencrew` | `runtime.source` |
  | 레인 대화 키 `ompbot/work/…`, 카드 버튼 `ompbot:…`, 위키 원천 id `ompbot-task-…` 등 | `jabbu/work/…`, `jabbu:…`, `jabbu-task-…` |
  | 일감 유닛 접두사 `ompbot-`·`kencrew-` | `jabbu-` (`kencrew-` 없음) |

  이전 방법: ① 봇을 멈추고(`systemctl --user stop ompbot…`) 홈을 통째로 백업합니다. ② 홈 디렉터리 이름을 `~/.jabbu`(여러 봇이면 `~/.jabbu-<이름>`)로 바꾸고 안의 `ompbot.db`(`-wal`·`-shm` 포함)를 `jabbu.db…`로, `backups/`의 백업 파일을 새 이름으로 바꾸며 남은 `ompbot.sock`·`ompbot.lock`은 지웁니다. ③ `config.json`·스크립트에 든 옛 홈 경로와 `OMPBOT_HOME`을 `JABBU_HOME`으로 고칩니다. ④ `JABBU_HOME=<홈> jabbu-pocket units render`로 새 유닛을 만들어 켜고 옛 `ompbot*` 유닛은 끕니다(새 코드의 `apply`·`!restart`는 옛 유닛을 보지 못합니다). ⑤ 장부는 첫 시작에 스키마 9(이 판 전체로는 11)로 자동 이전됩니다(레인 대화 키·위키 원천 id·영수증 `runtime` 키). 세션 기록 속 옛 도구 이름은 옮기지 않으니 대화마다 새 세션으로 시작하세요. 페르소나·모니터 지시문이 옛 도구 이름(`ompbot_*`)을 부르면 새 이름으로 고칩니다.

## 0.1.0 — 2026-11-24

- jabbu-pocket 첫 공개판입니다. 이전 이름 kencrew의 0.5.0을 이어받았고, 아래는 그 뒤에 바뀐 것입니다.
- 이름: 프로젝트 이름을 kencrew에서 jabbu-pocket으로 바꿉니다(npm 이름·문서·그림). 새 명령 `jabbu-pocket`이 기존 `ompbot`과 같은 진입점입니다. 홈 디렉터리·유닛·도구 이름·환경변수는 그대로입니다.
- 작업 레인: `ompbot_lane_progress` 보고에 `evidence: {file}`이 필요합니다(레인 worktree 안의 일반 파일, 링크·밖의 경로는 거부). 코어가 sha256을 계산해 보고와 함께 기록하고 현황판 레인 줄 툴팁에 보입니다. 증거가 없으면 `progress not recorded`로 기록하지 않습니다. `needsOwner: true` 보고만 증거 없이 받습니다.
- 같은 메시지 id가 다른 내용으로 다시 들어오면(첨부 URL의 서명 쿼리 `ex`·`is`·`hm`만 다른 경우는 제외) `inbound_identity_conflict` 경고를 남기고 `ompbot gates`에 최근 24시간 건수(`inbound_identity_conflicts`, 보고만 하고 열리지 않음)를 보입니다. 처리는 그대로 첫 행을 유지합니다. 장부 스키마 버전이 4로 올라갑니다(`inbound_conflicts` 표 추가).
- 작업 레인: 레인 등급이 고른 모델이 omp 모델 목록에 없으면(목록을 못 읽을 때도) 첫 프롬프트를 보내지 않고 레인을 시작 실패로 닫습니다(❌, worktree·브랜치 제거). 재개·후속 턴과 대화 세션은 그대로 경고 뒤 기본 모델로 돕니다.
- 작업 레인: 완료 주장 없이 끝난 턴에 보내던 자동 재촉을 없앴습니다. 설정 `lanes.completionNudges`는 더 이상 쓰이지 않습니다. 남아 있어도 로드는 되고, 시작 때 `config_warning`(`config_key_ignored`) 한 줄만 남습니다. `ompbot doctor`의 `lane nudges` 줄도 없어졌습니다.
- 작업 레인: 게시판 알림이 레인 세션에만 붙고, 최근 3개 본문(글마다 200자, 인용 펜스)을 함께 싣습니다. 실린 글만 읽음 처리합니다. 오너 대화 세션에는 자동 알림이 붙지 않고 `ompbot_board_read`로 직접 읽습니다.
- `ompbot apply`·`ompbot drain --wait`: SIGINT·SIGTERM·SIGHUP을 받으면 걸어 둔 drain을 풀고 128+시그널 번호로 끝납니다(데몬 재시작을 요청한 뒤에는 무시하고 끝까지 갑니다).
- `ompbot apply`: `systemctl`·`git` 명령에 제한 시간(120초, 로컬 git 60초)을 두고, 넘으면 프로세스 그룹째 끝내고 그 단계를 실패로 영수증에 남깁니다.
- `ompbot apply`: 재부팅 전에 남은 `apply.lock`은 pid가 다시 쓰이고 있어도 낡은 잠금으로 보고 넘겨받습니다. 롤백 기준 파일(`config.json.last-good`, `head.last-good` 등)은 fsync 뒤 원자적으로 씁니다.
- `ompbot gates`: 죽은 apply가 남긴 drain이 10분 넘게 풀리지 않으면 `drain_orphaned` 게이트가 열립니다.
