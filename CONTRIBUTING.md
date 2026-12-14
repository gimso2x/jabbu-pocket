# 기여 안내

이슈와 PR 모두 환영합니다. 원본 저장소는 <https://github.com/gimso2x/jabbu-pocket>이고, 받아들인 PR은 이 저장소에서 그대로 머지합니다. 모든 PR과 main push에서 CI(`.github/workflows/ci.yml`)가 돕니다.

## 개발 환경

필요한 것은 [사용 설명서 › 요구 사항](docs/install.md#요구-사항)과 같습니다(Linux, Bun, bun 패키지로 설치한 omp).

```sh
bun install
bun test                          # 0 fail이어야 합니다(실제 omp E2E는 기본으로 건너뜁니다)
bun run test                      # 전체 단위 테스트(scripts/heavy-run으로 호스트당 한 번에 하나, 작업자는 코어 수의 절반·3~8개)
bun run check                     # 린트·타입·구조 검사와 문서 정합성 검사
bun run knip                      # 쓰이지 않는 export 검사
bun run test:omp-mock             # 진짜 omp와 가짜 모델로 RPC E2E(토큰 비용 없음)
bun run smoke-omp                 # omp 업그레이드 뒤 RPC 계약·채팅 명령 확인(모델 비용 발생)
bun run test:prop                 # 속성 기반 테스트(고정 seed; JABBU_PROP_SEED·JABBU_PROP_RUNS로 바꿈)
bun scripts/tla-check.ts --strict # 메일박스·반영 TLA+ 모델 전부(Java 필요, CI와 같음)
bun run ui-smoke                  # 루프백 현황판을 헤드리스 Chrome으로 순회
```

`bun run check`는 biome check → tsc → test-sleeps → check-loc → check-layers → check-patterns → tla-covered → prompt-size → check-doc-drift 순서로 돕니다. 마지막 check-doc-drift는 두 가지를 봅니다.

- 문서에 적힌 명령·설정 키·경로·링크·게이트 이름과 개수가 코드와 맞는지
- 설계 코어의 표(모듈 지도·계층·보호 구역·예산)가 코드와 같은지

실제 omp를 띄우는 E2E는 `JABBU_E2E_OMP=1 bun test`로 돌립니다. 모델 호출 비용이 듭니다.

시험·개발 도구가 읽는 환경변수는 다음과 같습니다. 이 목록도 `bun run check`의 문서 정합성 검사가 코드와 맞춥니다.

- `JABBU_OMP_EXECUTABLE`(omp 실행 파일 절대경로), `JABBU_OMP_EXPECT_VERSION`(정확한 `x.y.z`): `src/dev/check-test-fixtures.ts`가 고정 omp·최신 omp 검사에 씁니다.
- `JABBU_GITLEAKS`(gitleaks 경로): 같은 검사와 누출 검사가 함께 씁니다. 없으면 PATH에서 찾고, 누출 검사는 `~/.local/bin/gitleaks`까지 봅니다.

운영자용 환경변수(`JABBU_HOME`·`JABBU_LOG_LEVEL` 등)는 [운영 안내](docs/operations.md#환경변수)에 있습니다.

## 품질 지표와 야간 게이트

`.github/workflows/nightly-quality.yml`이 매일 04:15 KST에 세 가지를 돌립니다(UI·PBT·핫스팟 경로 PR·수동 실행에서도).

| job | 하는 일 |
| --- | --- |
| `pbt-nightly` | 무작위 seed로 `bun run test:prop`. seed는 job summary에 남고 `JABBU_PROP_SEED=<seed>`로 재현됩니다 |
| `fuzz-hotspots` | `scripts/hotspot-review.ts`로 반복 수정이 많은 디렉터리 표를 냅니다 |
| `ui-smoke` | `bun run ui-smoke`로 화면을 순회하고 스크린샷을 아티팩트로 남깁니다(7일) |

이력 지표는 따로 돌립니다(보고 전용, 실패시키지 않음). 반복 결함 종류는 `src/dev/finding-classes.json`에 있고 `scripts/quality-metrics.ts`가 재발 횟수를 셉니다.

```sh
bun scripts/quality-metrics.ts --commits 500   # 테스트 동반율·재수정률(파일 손길 나이 보정)·수정 범위·결함 종류
bun scripts/hotspot-review.ts --top 10         # 반복 수정이 많은 디렉터리와 그 PR이 적을 Gate:/Class:
```

## PR을 보내기 전에

- 코드를 고치면 먼저 [설계 코어](docs/architecture.md)를 읽어 주세요. 코어 불변식(§3)과 보호 구역(§4)을 건드리는 PR은 거기 적힌 검사를 같이 돌립니다. 명령·설정 키·도구·게이트 개수를 바꾸는 PR은 §8 예산 숫자도 같이 고칩니다.
- PR 하나에는 한 가지 일만 담습니다. 머지 전에 최신 `main`을 합쳐 CI를 다시 돌립니다([동시 PR 규칙](docs/architecture.md#6-여러-pr이-동시에-들어올-때)).
- `bun test`, `bun run check`, `bun run knip`이 모두 통과해야 합니다.
- 동작을 바꾸면 그 동작을 확인하는 테스트를 같은 PR에 넣어 주세요. 문구만 바꾼 변경에는 테스트가 필요 없습니다.
- 리뷰 지적을 고치는 PR(제목 `(rNN Fk)`)은 본문에 `Gate: test|property|lint|tla`(쉼표로 여러 개)와 `Class: <종류 id>`를 적고, 선언한 게이트에 맞는 변경을 같이 넣어 주세요. 같은 종류(`src/dev/finding-classes.json`)가 3회째면 test만으로는 부족하고 property 또는 lint가 필요합니다. CI의 `finding-gate`가 확인합니다.
- 설정 키·명령·출력 형식이 바뀌면 [사용 설명서](docs/guide.md)의 문서 지도에서 그 주제 문서를 찾아 같이 고쳐 주세요.
- 토큰, 실제 Discord ID, 호스트 이름 같은 개인 식별자는 넣지 마세요. 예시에는 `111111111111111111` 같은 자리표시자를 씁니다.

## 증거 적는 법

이 저장소는 "고쳤다"는 말보다 "이 명령을 돌려 이 줄이 나왔다"는 기록을 믿습니다. PR 본문이든 작업 보고든 증거에는 다음 네 가지를 적습니다.

1. **실행한 명령과 마지막 수정 뒤 다시 돌린 범위.** 결과 줄은 실제 출력에서 그대로 옮깁니다(`42 pass`처럼). 고친 뒤 일부만 다시 돌렸다면 무엇을 다시 돌렸고 무엇이 옛 실행인지 나눠 적습니다. 따로 돌린 조각들을 모아 "전체 통과"로 적지 않습니다.
2. **실행 대역.** 그 명령이 어디까지 실제로 돌았는지 셋 가운데 하나로 밝히고, 무엇을 가짜로 바꿨는지도 적습니다. "테스트 통과"만으로는 어느 대역인지 알 수 없습니다.
   - `mock`: 모델·플랫폼·외부 서비스를 가짜로 바꿔 끼운 실행입니다. 빠르고 비용이 없지만 실물 동작은 증명하지 못합니다.
   - `loopback`: 진짜 바이너리와 진짜 DB를 쓰되, 네트워크·플랫폼은 `127.0.0.1` 같은 로컬 대역에서 끝낸 실행입니다.
   - `live`: 실제 모델 호출·실제 Discord·원격 저장소까지 닿은 실행입니다. 토큰과 실계정이 필요하고 비용이 듭니다.
3. **확인하지 않은 부분.** 돌리지 못한 검사, 건너뛴 테스트, 손으로 보지 않은 화면이나 경로를 이유와 함께 적습니다. 예를 들어 `JABBU_E2E_OMP=1`이 없어 건너뛴 E2E, root·gitleaks·실제 omp가 필요한 검사가 여기에 들어갑니다. 적지 않은 칸은 "확인했음"이 아니라 "확인 안 함"으로 읽습니다.
4. **외부 코드 출처.** 다른 저장소에서 가져오거나 변형한 코드·문구·그림이 있으면 원본 URL, 파일 경로, 리비전, 라이선스를 적습니다. 없으면 `없음`이라고 씁니다. 라이선스가 재배포를 허락하지 않는 것은 이 저장소에 넣을 수 없습니다.

## 보안 문제

공개 이슈 대신 [SECURITY.md](SECURITY.md)에 적힌 방법으로 알려 주세요.
