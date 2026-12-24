# 기여 안내

이슈와 PR 모두 환영합니다. 원본 저장소는 <https://github.com/gimso2x/jabbu-pocket>이고, 받아들인 PR은 이 저장소에서 그대로 머지합니다. 모든 PR과 main push에서 CI(`.github/workflows/ci.yml`)가 돕니다.

## 개발 환경

필요한 것은 [사용 설명서 › 요구 사항](docs/install.md#요구-사항)과 같습니다(Linux, Bun, bun 패키지로 설치한 omp).

```sh
bun install
bun test                          # 0 fail이어야 합니다(실제 omp E2E는 기본으로 건너뜁니다)
bun run test                      # 전체 단위 테스트(scripts/heavy-run으로 호스트당 한 번에 하나, 작업자는 코어 수의 절반·3~8개)
bun run test:related              # 바꾼 코드에 닿는 테스트만(--base <기준>, 기본 origin/main)
bun run check                     # 린트·타입·구조 검사와 문서 정합성 검사
bun run knip                      # 쓰이지 않는 export 검사
bun run test:omp-mock             # 진짜 omp와 가짜 모델로 RPC E2E(토큰 비용 없음)
bun run smoke-omp                 # omp 업그레이드 뒤 RPC 계약·채팅 명령 확인(모델 비용 발생)
bun run test:prop                 # 속성 기반 테스트(고정 seed; JABBU_PROP_SEED·JABBU_PROP_RUNS로 바꿈)
bun scripts/tla-check.ts --strict # 메일박스·반영 TLA+ 모델 전부(Java 필요, CI와 같음)
bun run ui-smoke                  # 루프백 현황판 JSON API 스모크(CI 필수 잡 dashboard-smoke)
```

`bun run check`는 biome check → tsc → test-sleeps → check-layers → check-patterns → tla-covered → prompt-size → check-structural-perf → check-doc-drift 순서로 돕니다. check-doc-drift는 문서의 명령·설정 키·경로·링크·게이트 이름과 개수가 코드와 맞는지, 설계 코어의 표(모듈 지도·계층·보호 구역·예산)가 코드와 같은지 봅니다.

실제 omp를 띄우는 E2E는 `JABBU_E2E_OMP=1 bun test`로 돌립니다(모델 호출 비용 발생). 시험·개발 도구가 읽는 환경변수는 다음과 같고, 이 목록도 문서 정합성 검사가 코드와 맞춥니다.

- `JABBU_OMP_EXECUTABLE`(omp 실행 파일 절대경로), `JABBU_OMP_EXPECT_VERSION`(정확한 `x.y.z`): `src/dev/check-test-fixtures.ts`가 CI에 설치된 omp를 검사할 때 씁니다.
- `JABBU_GITLEAKS`(gitleaks 경로): 같은 검사와 누출 검사가 씁니다. 없으면 PATH에서 찾고, 누출 검사는 `~/.local/bin/gitleaks`까지 봅니다.

운영자용 환경변수(`JABBU_HOME`·`JABBU_LOG_LEVEL` 등)는 [운영 안내](docs/operations.md#환경변수)에 있습니다.

## 품질 지표와 야간 게이트

`.github/workflows/nightly-quality.yml`이 매일 04:15 KST에 네 가지를 돌립니다(UI·PBT·핫스팟·소크 경로 PR·수동 실행에서도).

| job | 하는 일 |
| --- | --- |
| `pbt-nightly` | 무작위 seed로 `bun run test:prop`. seed는 job summary에 남고 `JABBU_PROP_SEED=<seed>`로 재현됩니다 |
| `fuzz-hotspots` | `scripts/hotspot-review.ts`로 반복 수정이 많은 디렉터리 표를 냅니다 |
| `ui-smoke` | `bun run ui-smoke`로 현황판 JSON API 경로를 요청하고 `summary.json`·`summary.md`를 아티팩트로 남깁니다(7일). 같은 검사를 모든 PR·main push의 필수 잡 `dashboard-smoke`(`.github/workflows/ci.yml`)가 이미 돌며, 이 야간 잡은 요약을 아티팩트로 보관하는 역할입니다 |
| `soak-nightly` | `bun scripts/soak.ts --cycles 200`(수동 실행은 `soak_cycles`)으로 구간 기울기 기반 FD·활성 리소스·SQLite 미결 행 누수를 검사합니다 |

이력 지표는 보고 전용입니다(실패시키지 않음). 반복 결함 종류는 `src/dev/finding-classes.json`에 있고 `scripts/quality-metrics.ts`가 재발 횟수를 셉니다.

```sh
bun scripts/quality-metrics.ts --commits 500   # 테스트 동반율·재수정률(파일 손길 나이 보정)·수정 범위·결함 종류
bun scripts/hotspot-review.ts --top 10         # 반복 수정이 많은 디렉터리와 그 PR이 적을 Gate:/Class:
```

## PR을 보내기 전에

- 코드를 고치면 먼저 [설계 코어](docs/architecture.md)를 읽습니다. 불변식(§3)·보호 구역(§4)을 건드리는 PR은 거기 적힌 검사를 같이 돌리고, 명령·설정 키·도구·게이트 개수를 바꾸면 §8 예산 숫자도 같이 고칩니다.
- PR 하나에는 한 가지 일만 담고, 머지 전에 최신 `main`을 합쳐 CI를 다시 돌립니다([동시 PR 규칙](docs/architecture.md#6-여러-pr이-동시에-들어올-때)).
- `bun run check`, `bun run knip`, `bun run test:related`가 모두 통과해야 합니다. 전체 테스트는 PR의 CI가 판정합니다.
- `test:related`는 `merge-base(<기준>, HEAD)`부터 지금 작업 트리까지 바뀐 파일(커밋 안 한 것·새 파일·지운 파일 포함)에 닿는 테스트를 고릅니다. 직접 import, `test/helpers`를 거친 import(닿는 테스트가 20개 이하인 helper), 직접 import하는 테스트가 없는 소스의 한 층 위 import, 파일 이름을 문자열로 담은 테스트, 바뀐 파일이 든 저장소 폴더를 훑는 테스트입니다. `package.json`·`bun.lock`·`bunfig.toml`·`tsconfig.json`·`test/preload.ts`·`scripts/heavy-run`·`.github/**`가 바뀌거나 기준을 못 찾으면 전체를 돌립니다.
- 동작을 바꾸면 그 동작을 확인하는 테스트를 같은 PR에 넣습니다(문구만 바꾼 변경은 불필요).
- 리뷰 지적을 고치는 PR(제목 `(rNN Fk)`)은 본문에 `Gate: test|property|lint|tla`(쉼표로 여러 개)와 `Class: <종류 id>`를 적고 그 게이트에 맞는 변경을 같이 넣습니다. 같은 종류(`src/dev/finding-classes.json`)가 3회째면 test만으로는 부족하고 property 또는 lint가 필요합니다(CI `finding-gate`).
- 설정 키·명령·출력 형식이 바뀌면 [사용 설명서](docs/guide.md) 문서 지도에서 그 주제 문서를 같이 고칩니다.
- 토큰, 실제 Discord ID, 호스트 이름 같은 개인 식별자는 넣지 않습니다. 예시에는 `111111111111111111` 같은 자리표시자를 씁니다.

## 증거 적는 법

"고쳤다"는 말보다 "이 명령을 돌려 이 줄이 나왔다"는 기록을 믿습니다. PR 본문이든 작업 보고든 다음 네 가지를 적습니다.

1. **실행한 명령과 마지막 수정 뒤 다시 돌린 범위.** 결과 줄은 실제 출력에서 그대로 옮깁니다(`42 pass`). 일부만 다시 돌렸다면 무엇을 다시 돌렸고 무엇이 옛 실행인지 나눠 적고, 따로 돌린 조각을 모아 "전체 통과"로 적지 않습니다.
2. **실행 대역**과 가짜로 바꾼 것:
   - `mock`: 모델·플랫폼·외부 서비스를 가짜로 바꾼 실행. 빠르고 비용이 없지만 실물 동작은 증명하지 못합니다.
   - `loopback`: 진짜 바이너리와 DB를 쓰되 네트워크·플랫폼은 `127.0.0.1` 같은 로컬에서 끝낸 실행.
   - `live`: 실제 모델·Discord·원격 저장소까지 닿은 실행. 토큰과 실계정이 필요하고 비용이 듭니다.
3. **확인하지 않은 부분.** 돌리지 못한 검사, 건너뛴 테스트(`JABBU_E2E_OMP=1`이 없어 건너뛴 E2E, root·gitleaks·실제 omp가 필요한 검사 등), 손으로 보지 않은 화면을 이유와 함께 적습니다. 적지 않은 칸은 "확인 안 함"으로 읽습니다.
4. **외부 코드 출처.** 다른 저장소의 코드·문구·그림이 있으면 원본 URL, 파일 경로, 리비전, 라이선스를 적고, 없으면 `없음`이라고 씁니다. 재배포를 허락하지 않는 라이선스는 넣을 수 없습니다.

## 보안 문제

공개 이슈 대신 [SECURITY.md](SECURITY.md)에 적힌 방법으로 알려 주세요.
