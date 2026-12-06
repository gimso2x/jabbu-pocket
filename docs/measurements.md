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
