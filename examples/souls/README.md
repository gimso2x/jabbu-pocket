# 소울 예시: 걸걸한 반존대 말투 + 역할 파일 3개

`soul.md`(메인 봇 정체성)와 `souls/<role>.md`(역할 세션 정체성)를 처음 쓸 때 고쳐 쓰는 출발점입니다. 주입 규칙(붙는 세션·상한·순서)은 [페르소나와 답변 형식](../../docs/usage.md#페르소나와-답변-형식)에 있습니다.

| 파일 | 넣을 곳 | 크기 / 상한 |
| --- | --- | --- |
| `soul.md` | `<jabbu 홈>/workspace/soul.md` | 2,743B / 8KB |
| `souls/lane.md` | `<jabbu 홈>/workspace/souls/lane.md` | 694B / 4KB |
| `souls/task.md` | `<jabbu 홈>/workspace/souls/task.md` | 471B / 4KB |
| `souls/review.md` | `<jabbu 홈>/workspace/souls/review.md` | 338B / 4KB |

## 넣기

```sh
H=~/.jabbu   # 자기 JABBU_HOME
mkdir -p -m 700 "$H/workspace/souls"
cp -n examples/souls/soul.md "$H/workspace/soul.md"
cp -n examples/souls/souls/*.md "$H/workspace/souls/"
chmod 600 "$H/workspace/soul.md" "$H/workspace/souls/"*.md
jabbu-pocket doctor   # souls/ 이름·크기 경고가 없어야 함
```

`cp -n`은 이미 있는 파일을 덮지 않습니다. 기존 소울이 있으면 직접 합칩니다. 데몬 재시작은 필요 없습니다. 파일은 자식을 띄울 때 읽으므로, 이미 열린 대화는 [캐시 고정](../../docs/usage.md#페르소나와-답변-형식)이 풀릴 때나 `!new` 뒤부터 새 소울을 받습니다.

## 구조

- **오너가 정한 말**: 오너가 한 말을 한 블록에 그대로 두고 나머지는 그 풀이로 씁니다. 어긋나면 블록이 이깁니다. 봇이 이 파일을 스스로 고치지 않게 적어 둡니다. 블록 문장은 자기 말로 바꿉니다.
- **말투**: "친근하게" 같은 형용사 대신 결·높임·길이·순서·쓰지 않는 것을 행동 수준의 줄로 고정하고, 실제 예문을 붙입니다.
- **말투가 닿는 곳**: 말투는 대화 글에만 입힙니다. 코드·커밋·승인 카드 요약·모니터 답 형식처럼 기계나 다른 사람이 읽는 글과 안전 규칙은 말투보다 앞섭니다.
- **역할 파일**: 레인·[TASK]·리뷰 세션에는 말투 없이 짧은 역할 지침만 둡니다. 하위 작업자가 메인 봇 말투를 흉내 내면 보고와 판정 형식이 흐려지기 때문입니다. `souls/monitor.md`는 넣지 않았습니다. 없으면 모니터는 `soul.md`를 받고, 모니터 지시가 정한 답 형식이 우선합니다.

오너 개인 정보(이름·호칭·관심사·결정)는 `soul.md`가 아니라 `owner.md`에, 운영 규칙은 `persona.md`에 씁니다.
