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
| `NoMergeOnRedMain` | 고정한 커밋(`pushedSha`)의 필수 검사가 초록으로 쳐질 때만 머지한다. `pull_request`에서 돈다고 확인된 저장소는 그 실행의 통과가 초록이고 `push` 실행만 초록이면 계속 기다린다. 그 밖의 저장소는 전과 같다. | 빨강 CI 커밋이 기준 브랜치에 들어간다. |
| `HeldNotRetried` | 오너에게 넘긴(`held`) 착지는 자동으로 다시 돌지 않는다. | CI가 돌지 않거나 head가 바뀐 PR을, 멈춘 줄 알았는데 자동 머지가 다시 집어간다. |
| `StaleBaseReworked` | 게이트가 충돌하는 기준, 또는 합친 결과를 CI가 시험한다고 확인할 수 없는 앞선 기준을 본 실행은 머지로 가지 않고 워커에게 되돌린다. 게이트(`gate`)는 기준이 앞섰으면 `git merge-tree --write-tree`로 묻고, 충돌이 없고 필수 검사가 `pull_request`에서 돈다고 확인될 때만 같은 클레임 커밋으로 계속 간다. CI가 초록이 된 **뒤**에 앞선 기준은 다시 보지 않고 머지하므로 이 규칙 밖이다(main 보호 `strict:false`, `docs/architecture.md` §6-4). | 충돌하거나 합친 결과를 시험하지 않은 브랜치가 착지한다. |

## 일부러 깬 모델 (`broken-*.cfg`)

| 파일 | 깬 것 | 잡아야 할 규칙 |
| --- | --- | --- |
| `broken-double-merge.cfg` | 다시 시작한 실행이 클레임이 이미 기준에 있는 것을 보지 못한다(`is-ancestor`·`MERGED` 가드 없음) | `LandAtMostOnce` |
| `broken-merge-on-red.cfg` | CI 결과를 보지 않고 머지한다(빨강, `push` 실행만 초록) | `NoMergeOnRedMain` |
| `broken-held-retry.cfg` | `held`로 멈춘 착지를 자동으로 다시 돌린다 | `HeldNotRetried` |
| `broken-stale-merge.cfg` | 게이트가 되돌려야 할 앞선 기준(충돌·CI 확인 불가)을 보고도 통과시킨다 | `StaleBaseReworked` |

## 모델 범위와 줄인 것

- 단계는 `gate → leak → push → pr → ci → merge → sync`이고, 각 단계의 결과는 다음 실행을 위해 저장된다(`src/lane-meta-deps.ts`의 `PrStep`). 코드의 단계표(`pr-land.ts`의 `OPEN`·`POLL`)와는 이렇게 짝짓는다.

  | 저장된 단계 | 다음 실행이 부르는 함수 | 모델의 단계 |
  | --- | --- | --- |
  | (없음) | `gate`(기준 확인 `checkBase`, 누출 검사 `checkLeaks`) | `gate`, `leak` |
  | `leak-checked` | `pushBranch` | `push` |
  | `pushed` | `ensurePr` | `pr` |
  | `pr-created` | `watchCi`(판정 `judgeCi`) | `ci` |
  | `ci-green`, `merging` | `mergePr` | `merge` |
  | `merged` | `syncBase` | `sync` |
  | `synced` | `finish` | `done` |

- 모델이 보는 경합: 게이트 전·CI 대기 중에 기준 브랜치가 (여러 번, 충돌 없이 또는 충돌하며) 앞서는 경우, CI가 `push` 실행만 초록/초록/빨강/멈춤으로 갈리는 경우, 빨강을 다시 돌려(`RerunRed`) 대기로 돌아가는 경우, 머지와 기록 사이의 끊김, 다시 시작한 실행이 같은 단계에서 도는 경우.
- 게이트 뒤: CI 판정을 기다리는 중에 기준이 다시 앞서 충돌하면 워커에게 되돌린다(`ReworkConflict`, GitHub는 충돌한 PR에서 CI를 시작하지 않는다). CI가 초록이 된 뒤에는 충돌과 CI를 다시 보지 않는다. 자동 머지만 머지 직전에 정책과 합친 결과의 위험 하한을 다시 보고(`autoStop`·`mergedRiskRise`) 걸리면 `held`로 멈춘다. 머지를 줄일 뿐 새 머지 경로를 만들지 않아 모델에는 두지 않으며, `test/lane-landing-holds.test.ts`와 `test/lane-land-judge-merged.test.ts`가 덮는다.
- 저장소가 `pull_request`에서 필수 검사를 돈다고 확인되는지(`prCi`)는 실행마다 처음에 정해지고 바뀌지 않는다.
- 줄인 것: 누출 검사·push·PR 생성의 내부 실패(각각 `blocked`로 끝나 머지에 닿지 않는다), 반송 횟수 상한(`BOUNCES_MAX`), 로컬 기준 브랜치 동기화(`syncLocalBase`)의 부분 실패. 이들은 머지 가드가 아니라 그 앞뒤의 실패 처리이고 테스트가 덮는다.
- PR이 방금 올린 커밋을 head로 보여 줄 때까지의 기다림(`awaitHead`, 최대 3분)은 상태로 두지 않는다. `pr`·`ci` 단계에 그대로 머물며 다음 주기에 다시 보는 것이라 새 머지 경로를 만들지 않는다. 한도를 넘기면 `held`이고, 이것이 `pr` 단계에서도 생기므로 `Hold`는 두 단계에서 모두 일어난다. 기다리는 동안 머지가 없고 확인 뒤 한 번만 머지되는 것은 `test/lane-pr-land-head-wait.test.ts`가 덮는다.
- 오너의 `멈춰`와 동결은 모델에 없다. `mergePr`가 머지 전에 물러나 다음 실행이 같은 단계에서 다시 보는 것이라 머지를 늦출 뿐 새 머지 경로를 만들지 않는다. `test/lane-pause-landing.test.ts`가 덮는다.
- `sync`·`done` 단계는 머지 뒤 정리이므로 규칙에 들어가지 않는다.

## 덮인 파일 게이트

`covered.blobs`는 `scripts/tla-covered.ts`의 `LAND_COVERED` 목록에 있는 파일 6개(위 네 반영 소스와 `src/lanes/pr-ci.ts`·`src/lanes/gh-read.ts`)의 `git hash-object` 값이다. `bun run check`의 `bun scripts/tla-covered.ts`가 작업 트리와 대조해, 하나라도 바뀌면 바뀐 파일 이름을 출력하고 실패한다. 바뀐 동작이 모델과 맞는지 다시 보고 `bun scripts/tla-check.ts`로 확인한 뒤 `--record`로 다시 기록한다.
