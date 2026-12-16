# 성능 측정

데몬 한 개의 유휴 비용과 응답 지연을 PR마다 같은 방법으로 재는 하네스가 있다.

## 재는 법

```sh
bun run bench                  # 유휴 60초
bun run bench -- --seconds 10  # 유휴 시간 지정
```

하네스(`scripts/bench/harness.ts`)는 임시 홈에 데몬 한 개를 띄우고 JSON 한 줄을 stdout에 낸다. omp는 `FakeOmpDriver`, Discord는 메모리 안의 가짜 전송이라 네트워크와 실제 omp 호출이 없다. 데몬과 가짜가 한 프로세스라 RSS·CPU는 합친 값이다. 순서는 유휴 구간 → status 50회 → 인바운드 20건, p50·p95는 nearest-rank다.

| 필드 | 뜻 |
|---|---|
| `rssMb` | 유휴 구간 끝의 프로세스 RSS(MB) |
| `cpuPct` | 유휴 구간 CPU 사용률(%, 한 코어 기준, user+system) |
| `statusP50Ms`·`statusP95Ms` | IPC `status` 왕복 50회의 p50·p95(ms) |
| `dispatchP50Ms`·`dispatchP95Ms` | 가짜 인바운드 20건이 들어와 가짜 omp가 prompt를 받기까지의 p50·p95(ms) |
| `seconds`·`statusSamples`·`dispatchSamples` | 유휴 길이와 표본 수 |

## PR 리포트

`.github/workflows/bench.yml`이 같은 러너에서 base(main)와 PR을 각각 60초로 재고 job summary에 표(`scripts/bench/harness-report.ts`)로 남긴다. 실패시키지 않고 보고만 하며, 표 끝 `verdict:` 줄이 예산(main 대비 유휴 RSS·CPU 1.5배, 지연 2배)을 넘은 지표를 이름으로 알린다. 예산은 설계 코어 §8에 있다. 공유 러너라 값이 흔들리므로 한 번의 차이보다 추세를 본다.

## 현황판 유휴 CPU

현황판(`jabbu-pocket dashboard`)이 탭 둘을 열어 둔 채 놀 때의 CPU를 재는 하네스가 따로 있다(`scripts/bench/dashboard-idle.ts`, `bun run bench`와 달리 `package.json` 스크립트는 없다).

```sh
bun scripts/bench/dashboard-idle.ts [--seconds 60] [--warmup 30] [--repo <체크아웃>]
bun scripts/bench/dashboard-idle.ts --compare-base <sha> [--runs 3] [--max-ratio 0.5] [--max-spread 0.25]
```

임시 홈에 현황판을 띄우고 탭 두 개(각각 보드·실시간 스트림을 쥐고 15초마다 `api/snapshot`을 읽음, 둘째는 7.5초 늦게)를 흉내 내, 워밍업(기본 30초) 뒤 측정 구간의 자기 CPU 틱·자식(herdr·systemctl·git) 틱·합계·RSS를 JSON 한 줄로 낸다. `--compare-base`는 기준 커밋과 이 체크아웃을 번갈아(기준, 작업, 기준, 작업, …) 재서, 작업 중앙값이 기준 중앙값의 `--max-ratio`배를 넘거나 한 커밋의 반복값 퍼짐이 `--max-spread`보다 크면 종료 코드 1로 끝난다.

## 첫 값

OCI arm64(aarch64, 4코어), Bun 1.4.5, `bun run bench -- --seconds 60`, 2026-12-02:

| 지표 | 값 |
|---|---:|
| 유휴 RSS | 75.3 MB |
| 유휴 CPU | 0.398 % |
| status p50 / p95 | 7.512 / 18.197 ms |
| 인바운드→prompt p50 / p95 | 3.063 / 11.507 ms |

## 새 대화 첫 호출을 조각별로 재는 법

보고 도구라 종료 코드는 기본 0이다. 게이트는 1단계 픽스처 합계(`bun run check`의 `--max-ratio`)와 2단계의 `--min-cache-rate R`(캐시 히트율이 R% 미만이면 rc 1)뿐이다. 운영 첫 호출 숫자는 설치본마다 달라 저장소 게이트로 만들지 않는다.

```sh
bun run prompt-size                                        # 1단계: 픽스처. 대화 종류별 호스트 도구 정의 행 포함
bun src/dev/prompt-size.ts --home <홈> --days 7            # 2단계: 운영 세션 기록(읽기 전용)
bun src/dev/prompt-size.ts --home <홈> --min-cache-rate 95 # 릴리스 지표: 전체 캐시 히트율이 95% 미만이면 rc 1
bun run prompt-size:omp                                    # 3단계: 진짜 omp + 가짜 모델(토큰 0, 네트워크 없음)
```

- **1단계.** 호스트 도구 정의 행은 고정 범위라 jabbu 추가분 합계(3,105)에 들어가지 않는다. `[TASK]` 일꾼은 호스트 도구가 없어 행이 없다.
- **2단계.**
  - 홈의 세션 디렉터리에서 기간 안에 시작한 세션(파일 이름의 시각)의 첫 모델 호출(입력 + 캐시 읽기 + 캐시 쓰기)을 대화 종류(Discord 대화·`[TASK]`·모니터)별 가운데값·최소·최대와 캐시 히트율(첫 호출 토큰 가운데 캐시로 읽은 몫, %)로 낸다.
  - `--min-cache-rate R`은 표본 전체 비율이 R% 미만이면 rc 1이다(잴 세션이 없으면 통과시키지 않는다).
  - 첫 호출이 캐시를 읽은 세션 수, 고정 사본(`pinned-owner-docs.txt`)·첫 사용자 글·첫 호출 앞 `custom_message`의 바이트, 잰 조각의 합과 나머지도 낸다.
  - 호출 토큰은 기록의 실제 값이고 조각 토큰은 바이트에 둘째 호출의 증가분 ÷ 그 사이 글 바이트를 곱한 추정이다.
  - 글 본문은 출력하지 않는다.
  - 기록에는 시스템 프롬프트·도구 정의가 없어 "나머지"를 omp 몫과 설치본 몫으로 가르지 못한다.
- **3단계.**
  - 가짜 모델이 받은 첫 요청에서 시스템 프롬프트·도구 정의(도구별)·첫 메시지 바이트를 재고, jabbu 바닥글 위치로 omp 몫·설치본 몫·jabbu 몫을 가른다.
  - `--agent-dir <디렉터리>`를 주면 그 설치본의 설정·규칙 파일·스킬·확장을 임시 agent 디렉터리로 복사해(링크하지 않는다) 설치본 몫까지 잰다.
  - 빈 agent 디렉터리 실행은 CI `e2e-omp-mock`과 같은 조건이다.
  - 운영 agent 디렉터리 실행은 오너 승인 뒤에만 한다(운영 확장이 시작할 때 자기 서버에 읽기 요청을 보낼 수 있다): `JABBU_E2E_OMP_MOCK=1 bun src/dev/prompt-size.ts --omp --agent-dir "$HOME/.omp/agent" --config-overlay <홈>/omp-overlay.yml`. omp 19.4.2에서 호스트 도구는 요청의 도구 목록에 없어 3단계 표의 도구 행은 omp 기본 도구만 센다(호스트 도구 크기는 1단계 행).

## 큰 세션 파일 읽기

세션 jsonl에서 읽는 쪽이 관심 있는 낱말을 담지 않은 줄(256바이트 초과, `}`로 닫힘)은 `JSON.parse`를 건너뛴다(`src/omp/session-line-gate.ts`). 리더마다 얼마를 아끼는지 재는 하네스:

```sh
bun scripts/bench/session-read.ts
```

12MB가 넘는 합성 세션(긴 `toolResult` 300KB, 사용량을 담은 긴 assistant 메시지, `model_change`, edit 호출)을 "게이트 전"(모든 줄 파싱)과 "게이트 후"(배포된 리더)로 번갈아 9번씩 읽고 리더별 가운데값과 배율을 JSON 한 줄로 낸다. 표본 앞마다 전체 `gc`를 돌리고, 양쪽 결과가 다르면 오류로 끝난다. `heal-recovery`는 15MB를 읽고 15MB와 백업을 쓰므로 파싱 몫이 작다(게이트가 복구 경로에 손해를 주지 않는지 보는 행).

OCI arm64(4코어), Bun 1.4.5, 15.12MB·1441줄, 2026-12-10:

| 리더 | 게이트 전 | 게이트 후 | 배율 |
|---|---:|---:|---:|
| `usage-summary`(`src/turn/usage.ts`) | 42.1 ms | 31.5 ms | 1.33 |
| `cursor-search`(`src/turn/session-tail.ts`) | 37.0 ms | 27.9 ms | 1.33 |
| `ledger-appended`(`src/dashboard/cost-ledger.ts`) | 41.9 ms | 35.3 ms | 1.19 |
| `write-tools`(`src/dashboard/edit-overlap.ts`) | 41.5 ms | 35.8 ms | 1.16 |
| `jsonl-stream`(`src/dashboard/jsonl.ts`) | 42.6 ms | 35.7 ms | 1.19 |
| `heal-recovery`(`src/omp/session-heal.ts`) | 90.7 ms | 74.9 ms | 1.21 |

공유 4코어라 배율은 ±0.2 안에서 움직인다. 파일 읽기와 UTF-8 디코딩이 15MB에 10~16ms를 차지해 배율의 바닥이 되고, 파싱만 떼어 재면 2배 안팎이다.
