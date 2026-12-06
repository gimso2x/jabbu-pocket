# 성능 측정

성능이 나빠져도 PR에서 보이도록, 데몬 한 개의 유휴 비용과 응답 지연을 같은 방법으로 재는 하네스가 있다.

## 재는 법

```sh
bun run bench                  # 유휴 60초
bun run bench -- --seconds 10  # 유휴 시간 지정
```

하네스(`scripts/bench/harness.ts`)는 임시 홈에 데몬 한 개를 띄우고 JSON 한 줄을 stdout에 낸다. omp는 실제 바이너리 대신 `FakeOmpDriver`를, Discord는 메모리 안의 가짜 전송을 쓴다. 네트워크와 실제 omp 호출은 없다. 데몬과 가짜들이 한 프로세스에서 돌아서 RSS·CPU는 둘을 합친 값이다.

| 필드 | 뜻 |
|---|---|
| `rssMb` | 유휴 구간이 끝난 시점의 프로세스 RSS(MB) |
| `cpuPct` | 유휴 구간의 CPU 사용률(%, 한 코어 기준, user+system) |
| `statusP50Ms`·`statusP95Ms` | IPC `status` 왕복 50회의 p50·p95(ms) |
| `dispatchP50Ms`·`dispatchP95Ms` | 가짜 인바운드 20건이 들어와 가짜 omp가 prompt를 받기까지의 p50·p95(ms) |
| `seconds`·`statusSamples`·`dispatchSamples` | 유휴 길이와 표본 수 |

순서는 유휴 구간 → status 50회 → 인바운드 20건이다. p50·p95는 정렬한 표본의 nearest-rank 값이다.

## PR 리포트

`.github/workflows/bench.yml`이 같은 러너에서 base(main)와 PR을 각각 60초로 재고, job summary에 표(`scripts/bench/harness-report.ts`)로 남긴다. 처음에는 실패시키지 않고 보고만 한다. 표 끝의 `verdict:` 줄이 예산(main 대비 유휴 RSS·CPU 1.5배, 지연 2배)을 넘은 지표를 이름으로 알린다. 실패시키지는 않는다. 예산은 설계 코어 §8에 있다. 공유 러너라 값이 흔들리므로 한 번의 차이보다 추세를 본다.

## 첫 값

OCI arm64(aarch64, 4코어), Bun 1.4.5, `bun run bench -- --seconds 60`, 2026-12-02:

| 지표 | 값 |
|---|---:|
| 유휴 RSS | 75.3 MB |
| 유휴 CPU | 0.398 % |
| status p50 / p95 | 7.512 / 18.197 ms |
| 인바운드→prompt p50 / p95 | 3.063 / 11.507 ms |

## 새 대화 첫 호출을 조각별로 재는 법

첫 호출 토큰은 세 단계로 잰다. 보고 도구라 종료 코드는 항상 0이고, 게이트는 1단계 픽스처의 합계(`bun run check`의 `--max-ratio`)만 걸린다. 운영 첫 호출 숫자는 설치본마다 달라 저장소 게이트로 만들지 않는다(설치본 목표).

```sh
bun run prompt-size                                        # 1단계: 픽스처. 대화 종류별 호스트 도구 정의 행 포함
bun src/dev/prompt-size.ts --home <홈> --days 7            # 2단계: 운영 세션 기록(읽기 전용)
bun run prompt-size:omp                                    # 3단계: 진짜 omp + 가짜 모델(토큰 0, 네트워크 없음)
```

- **1단계.** 호스트 도구 정의 행은 모두 고정 범위라 jabbu 추가분 합계(3,105)에 들어가지 않는다. `[TASK]` 일꾼은 호스트 도구가 없어 행이 없다.
- **2단계.** 홈의 세션 디렉터리에서 기간 안에 시작한 세션(파일 이름의 시각)의 첫 모델 호출(입력 + 캐시 읽기 + 캐시 쓰기)을 대화 종류(Discord 대화·`[TASK]`·모니터)별로 가운데값·최소·최대로 낸다. 첫 호출이 캐시를 읽은 세션 수, 고정 사본(`pinned-owner-docs.txt`)·첫 사용자 글·첫 호출 앞 `custom_message`의 바이트, 잰 조각의 합과 나머지를 같이 낸다. 호출 토큰은 기록의 실제 값이고 조각 토큰은 바이트에 둘째 호출의 증가분 ÷ 그 사이 글 바이트를 곱한 추정이다. 글 본문은 출력하지 않는다. 세션 기록에는 시스템 프롬프트와 도구 정의가 없어서 "나머지"를 omp 몫과 설치본 몫으로 가르지는 못한다.
- **3단계.** 가짜 모델이 받은 첫 요청에서 시스템 프롬프트와 도구 정의(도구별)·첫 메시지 바이트를 재고, jabbu 바닥글 위치로 omp 몫·설치본 몫·jabbu 몫을 가른다. `--agent-dir <디렉터리>`를 주면 그 설치본의 설정·규칙 파일·스킬·확장을 임시 agent 디렉터리로 복사해(링크하지 않는다) 설치본 몫까지 잰다. 빈 agent 디렉터리로 도는 실행은 CI의 `e2e-omp-mock`과 같은 조건이다. 운영 agent 디렉터리로 도는 실행은 오너 승인 뒤에만 한다(운영 확장이 시작할 때 자기 서버에 읽기 요청을 보낼 수 있다): `JABBU_E2E_OMP_MOCK=1 bun src/dev/prompt-size.ts --omp --agent-dir "$HOME/.omp/agent" --config-overlay <홈>/omp-overlay.yml`. omp 19.4.2에서 호스트 도구는 요청의 도구 목록에 들어 있지 않아 3단계 표의 도구 행은 omp 기본 도구만 센다. 호스트 도구 정의의 크기는 1단계 행으로 본다.
