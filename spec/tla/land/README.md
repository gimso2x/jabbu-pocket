# 착지 TLA+ 모델

PR 착지(`src/lanes/pr-land.ts`·`pr-land-steps.ts`)와 직접 ff 착지(`src/lanes/land.ts`·`land-outside.ts`)의 **머지 가드**를 `Land.tla`로 모델링하고 TLC로 모든 끼어들기 순서를 검사한다. 테스트가 몇 가지 순서만 덮는 경합(머지와 기록 사이의 끊김, 다시 시작한 실행)을 모델 검사로 덮는 것이 목적이다.

## 실행

```sh
bun scripts/tla-check.ts            # Java가 없으면 skip (종료 코드 0)
bun scripts/tla-check.ts --strict   # Java가 없으면 실패. CI 환경변수가 있어도 같다
bun scripts/tla-covered.ts          # 덮인 파일 게이트 (bun run check에 들어 있다)
bun scripts/tla-covered.ts --record # 모델을 다시 본 뒤 covered.blobs를 새로 기록
```

- TLC: `spec/tla/mailbox/README.md`와 같은 `v1.7.4` `tla2tools.jar`(같은 캐시·같은 sha256)를 쓴다.
- `Land.cfg`는 위반 없이 끝나야 한다.
- `broken-*.cfg`는 머리의 `\* expect: <규칙>`이 위반돼야 한다. 하나라도 어긋나면 종료 코드 1이다.
- CI(`.github/workflows/ci.yml`)의 test 잡이 temurin 21을 깔고 `--strict`로 두 모델을 함께 돌린다.

## 규칙

| 규칙 | 뜻 | 깨지면 생기는 일 |
| --- | --- | --- |
| `LandAtMostOnce` | 클레임 커밋은 기준 브랜치에 많아야 한 번 들어간다. 머지와 그 기록 사이에 프로세스가 끊겨(`MergeUnrecorded`) 다음 실행이 같은 단계에서 다시 시작해도 같다. | 같은 클레임이 두 번 머지돼 기준 브랜치 이력이 갈라지거나, 이미 들어간 변경을 다시 합치려다 충돌한다. |
| `NoMergeOnRedMain` | 고정한 커밋(`pushedSha`)의 필수 검사가 초록일 때만 머지한다. | 빨강 CI 커밋이 기준 브랜치에 들어간다. |
| `HeldNotRetried` | 오너에게 넘긴(`held`) 착지는 자동으로 다시 돌지 않는다. | CI가 돌지 않거나 head가 바뀐 PR을, 멈춘 줄 알았는데 자동 머지가 다시 집어간다. |
| `ConflictReworked` | 게이트(`gate`의 `behindOf`, `git merge-tree --write-tree`)가 앞선 기준 브랜치와의 충돌을 본 실행은 머지로 가지 않고 워커에게 되돌린다. 앞섰어도 깨끗이 합쳐지면 통과한다(main 보호 `strict:false`, `docs/architecture.md` §6). 게이트 **뒤**(CI 대기 중)에 생긴 충돌은 다시 보지 않으므로 이 규칙 밖이고, GitHub가 머지를 거절해 `held`로 끝난다. | 합칠 수 없는 브랜치로 PR이 열려 CI가 돌지 않거나 머지 단계에서야 막히고, 고칠 수 있는 워커는 그 사실을 모른다. |

## 일부러 깬 모델 (`broken-*.cfg`)

| 파일 | 깬 것 | 잡아야 할 규칙 |
| --- | --- | --- |
| `broken-double-merge.cfg` | 다시 시작한 실행이 클레임이 이미 기준에 있는 것을 보지 못한다(`is-ancestor`·`MERGED` 가드 없음) | `LandAtMostOnce` |
| `broken-merge-on-red.cfg` | CI 결과를 보지 않고 머지한다 | `NoMergeOnRedMain` |
| `broken-held-retry.cfg` | `held`로 멈춘 착지를 자동으로 다시 돌린다 | `HeldNotRetried` |
| `broken-conflict-pass.cfg` | 게이트가 기준 브랜치와의 충돌을 보고도 통과시킨다 | `ConflictReworked` |

## 모델 범위와 줄인 것

- 단계는 `gate → leak → push → pr → ci → merge → sync`이고, 각 단계의 결과는 다음 실행을 위해 저장된다(`pr-land-types.ts`의 `PrStep`).
- 모델이 보는 경합: 게이트 전·CI 대기 중에 기준 브랜치가 충돌하게 앞서는 경우, CI가 초록/빨강/멈춤으로 갈리는 경우, 빨강을 다시 돌려(`RerunRed`) 대기로 돌아가는 경우, 머지와 기록 사이의 끊김, 다시 시작한 실행이 같은 단계에서 도는 경우.
- 충돌 없이 앞선 기준은 상태로 두지 않는다. 게이트도 그 뒤도 막지 않기 때문이다. 게이트 뒤에 생긴 충돌은 코드에 머지 직전 재확인이 없고(`mergePr`는 `--match-head-commit`만 건다) GitHub가 거절하는데, 모델은 그 거절을 넣지 않아 실제보다 머지를 더 많이 허용한다.
- 줄인 것: 누출 검사·push·PR 생성의 내부 실패(각각 `blocked`로 끝나 머지에 닿지 않는다), 반송 횟수 상한(`BOUNCES_MAX`), 로컬 기준 브랜치 동기화(`syncLocalBase`)의 부분 실패. 이들은 머지 가드가 아니라 그 앞뒤의 실패 처리이고 테스트가 덮는다.
- 오너의 `멈춰`와 동결은 모델에 없다. `mergePr`가 머지 전에 물러나 다음 실행이 같은 단계에서 다시 보는 것이라 머지를 늦출 뿐 새 머지 경로를 만들지 않는다. `test/lane-pause-landing.test.ts`가 덮는다.
- `sync`·`done` 단계는 머지 뒤 정리이므로 규칙에 들어가지 않는다.

## 덮인 파일 게이트

`covered.blobs`는 `scripts/tla-covered.ts`의 `LAND_COVERED` 목록에 있는 파일 4개의 `git hash-object` 값이다. `bun run check`의 `bun scripts/tla-covered.ts`가 작업 트리와 대조해, 하나라도 바뀌면 바뀐 파일 이름을 출력하고 실패한다. 바뀐 동작이 모델과 맞는지 다시 보고 `bun scripts/tla-check.ts`로 확인한 뒤 `--record`로 다시 기록한다.
