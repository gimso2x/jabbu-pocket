# AGENTS.md

jabbu-pocket 저장소에서 일하는 에이전트가 지킬 규칙이다. 개요와 설치는 `README.md`, 동작 전체는 `docs/guide.md`(주제별 문서 목차), Discord 봇 설정은 `docs/discord.md`, 기여 절차는 `CONTRIBUTING.md`에 있다. 코드를 고치기 전에 `docs/architecture.md`(모듈 지도·코어 불변식·보호 구역·동시 PR 규칙)를 읽는다.

## 검증

- `bun test`(전체는 `bun run test`), `bun run check`(biome·tsc·시험 sleep·계층 경계·패턴·TLA+ 덮인 파일·프롬프트 크기 `src/dev/prompt-size.ts`·구조 성능 `scripts/check-structural-perf.ts`·문서↔코드 정합성 `src/dev/check-doc-drift.ts`, 설계 코어의 표와 예산 `src/dev/check-doc-drift-skeleton.ts`), `bun run knip`(미사용 export), `bun run test:related`(바꾼 코드에 닿는 시험만, 기준은 `origin/main`, `--base <기준>`으로 바꾼다). PR 전에는 `check`·`knip`·`test:related`가 0으로 끝나야 하고, 전체 시험은 PR의 CI가 판정한다.
- 모든 PR과 main push에서 `.github/workflows/ci.yml`이 같은 명령을 돌린다.
- `src/dashboard/`를 바꾸는 PR은 `bun run ui-smoke` 요약(Markdown)을 PR 본문에 붙인다. 경로 지도는 `docs/feature-map.md`(읽기 전용 JSON API). 같은 명령이 모든 PR과 main push에서 필수 잡 `dashboard-smoke`(`ci-required`가 묶는다)로 돌며, 임시 홈에 루프백 JSON API 서버를 띄워 지도의 경로를 요청하고 `summary.json`·`summary.md`를 만든다. Chrome은 필요 없다.

## 범위 밖 (만들지 않는다)

- omp를 포크하거나 패치하지 않는다. omp는 한 줄도 고치지 않고 공개 stdio RPC로만 말한다.
- Telegram 어댑터, 다중 사용자, 루프백 밖으로 여는 HTTP 엔드포인트, 무인증 쓰기 웹 UI·데스크톱 앱, 음성 전사.
- 텔레메트리, 범용 플러그인 API, omp·agy 말고 세 번째 에이전트 런타임, Windows 네이티브 데몬, 따로 띄워 두는 감시자 모델. 선택 기능(agy·`!council`·원격 위임)도 불변식은 똑같이 지킨다.
- 허용: 루프백에만 여는 읽기 전용 현황판(`jabbu-pocket dashboard`), 오너 한 명의 DM·서버 채널만 받는 Discord 어댑터.
- 사람이 손으로 확인해야 하는 수락 기준.

## 비밀값

- 설치본 홈의 `secrets/*` 내용을 읽거나 출력하지 않는다. 로그·오류·시험 출력에 비밀값을 남기지 않는다.
- 시험의 봇 토큰 파일은 `TEST-discord-0` 같은 가짜 값만 쓰고(`test/helpers/bot-home.ts`), 마스킹 시험의 토큰 모양 문자열도 `xoxb-TEST-0`처럼 가짜로 만든다. 실제 토큰을 쓰는 시험 고정값을 두지 않는다.

## 작업 규칙

- 커밋은 파일 이름을 지정해 add한다. `git add -A`, `git add .`, `git commit -a`를 쓰지 않는다.
- 시간 의존 시험 금지: 고정 sleep 대신 이벤트를 구독하고 제한 시간을 둔 대기를 쓴다. 새 시험의 고정 sleep은 `bun run check`(`src/dev/test-sleeps.ts`)가 막는다. 부득이하면 그 줄이나 바로 앞 줄에 `// sleep-ok: <이유>` 표지를 붙인다. 동기 계산의 상한은 벽시계가 아니라 `cpuNow()`(`test/helpers/cpu-time.ts`)로 재고, 기다림 자체를 재는 단언만 `// wall-ok: <이유>`를 붙인다.
- 시험 임시 파일은 `tmpdir()` 밑에 두고 실행이 끝나면 통째로 지운다.
- 스키마(표·컬럼·인덱스)를 바꾸는 커밋은 `src/store/schema-version.ts`의 `SCHEMA_VERSION`을 1 올린다. 더 새 스키마 DB는 쓰기 열기에서 `newer_schema`로 거부된다.
- 새 export는 쓰이거나 `@public`이어야 한다(`bun run knip`).
- 리뷰 지적 PR(제목에 `(rNN Fk)`)은 본문에 `Gate: test|property|lint|tla`와 `Class: <종류 id>`를 적고 대응 변경(시험·`src/dev` 검사·`spec/tla`)을 담는다. 같은 종류가 `src/dev/finding-classes.json`에 2회 기록돼 있으면 3회째부터 property 또는 lint가 필요하다(`scripts/check-finding-gate.ts`, CI `finding-gate`).
- PR 하나에 한 가지 일만 담는다. `main`이 앞섰어도 충돌이 없으면 합치지 않는다. 충돌할 때만 최신 `main`을 합치고(rebase·force push 아님) CI가 다시 초록인지 본다. `covered.blobs`는 손으로 합치지 않는다. `git checkout origin/main -- <파일>`로 main 본을 받은 뒤 `bun scripts/tla-check.ts --strict` 통과 뒤 `bun scripts/tla-covered.ts --record`로 다시 만든다(`docs/architecture.md` §6).
- 변경 기록은 `CHANGELOG.md`를 고치지 않고 `- `로 시작하는 줄을 담은 `changelog.d/<주제>.md`를 하나 더한다. 릴리스 때 `bun scripts/changelog.ts release <버전> <날짜>`가 옮긴다.
- PR을 연달아 머지할 때는 머지할 때마다 `bun scripts/main-green.ts --wait`가 0으로 끝난 뒤 다음 PR을 합친다(직전 머지의 main `ci-required`가 초록). 빨강(1)이면 main을 고치는 PR만 머지한다.
- `docs/architecture.md` §13 표에 있는 변경은 같은 PR에서 그 문서의 해당 절을 함께 고친다. 불변식(§3)을 바꾸면 게이트(테스트·TLA+ 모델)도 함께 고친다. §8의 id가 있는 예산은 지금 값과 같아야 한다: 개수를 늘리거나 줄이면 같은 PR에서 그 숫자를 고치고, 늘릴 때는 이유를 본문에 적는다.
- PR 본문·코드 주석에서 불변식은 `I<번호>`, 결정은 `D<번호>`로 가리킨다.
- 오너 승인 없이 push·npm publish·외부 배포를 하지 않는다.
