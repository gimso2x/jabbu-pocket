# REVIEW.md

jabbu-pocket 코드 리뷰·QA 판정 기준이다. 상세 불변식(I1~I29)과 보호 구역은 `docs/architecture.md` §3·§4를 따른다.

## 규칙 / Rules

- **R-01** · `src/core/mailbox*.ts`, `src/store/transitions.ts`, `src/daemon/recovery.ts`, `src/channel/pump.ts` · 메일박스·전달 불변식(I1~I5, I15~I17, I29)과 `Mailbox.tla` 덮개(`COVERED`)를 깨지 않는다. · 확인: `bun scripts/tla-check.ts --strict && bun scripts/tla-covered.ts`
- **R-02** · `src/lanes/pr-land*.ts`, `src/tasks/pr-land-task.ts`, `src/tasks/protected-paths.ts` · 자동 착지 불변식(I19)과 보호 구역 위험 하한(L3/L4)을 낮추지 않는다. · 확인: `bun test test/lane-pr-land.test.ts test/protected-paths.test.ts`
- **R-03** · `src/redact.ts`, `src/safety/**`, `src/release/leak-check.ts` · 비밀값 마스킹(I9)과 승인 카드 영속성(I11, I28)을 우회·완화하지 않는다. · 확인: `bun test test/redact.test.ts test/release-leak-check.test.ts test/approval-durable.test.ts`
- **R-04** · `src/dashboard/**`, `src/web/auth.ts`, `src/daemon/ipc.ts`, `src/lock.ts` · 루프백 전용 바인드·Host 검사·웹 인증/CSRF·0600 IPC(I10)를 유지한다. · 확인: `bun test test/dashboard.test.ts test/web-auth.test.ts test/lock.test.ts`
- **R-05** · `src/store/*schema*.ts`, `src/store/schema-version.ts` · DB 스키마 변경 시 `SCHEMA_VERSION`을 1 올리고 이전 시험을 넣는다(I6). · 확인: `bun test test/schema-version.test.ts`
- **R-06** · `src/omp/**` · omp를 포크·패치·직접 import하지 않고 공개 stdio RPC만 사용한다(I7). · 확인: `bun run test:omp-mock`
- **R-07** · `src/daemon/reload-fields.ts`, `src/config*.ts` · 새 설정 키는 `LIVE_FIELDS`·`RESTART_FIELDS`·`CLI_FIELDS` 중 하나에 분류한다(I12). · 확인: `bun test test/reload.test.ts test/config.test.ts`
- **R-08** · `test/**`, `src/**` · 고정 sleep 금지(I14), LOC 기준선+5·계층 역참조·doc-drift·미사용 export 0건(I13). · 확인: `bun run check && bun run knip`

## PR 분류 / Triage

테스트 통과만으로 머지하지 않고 아래 4단계로 나눈다(근거: `docs/architecture.md`).

- **MERGE** · §3·§10·§11, 위 규칙(R-01~R-08), 기본 게이트를 모두 통과한 PR.
- **CHERRY_PICK** · 핵심 수정은 유효하나 범위가 섞였거나(§6.2) 과설계·중복이 포함된 PR. 최신 `main`에서 새 브랜치로 필요한 변경만 이식해 별도 PR(`#N`)을 올리고(포크 PR이면 이식 커밋에 `Co-authored-by` 표기), 원본 PR에는 `핵심만 #N으로 반영` 댓글을 남기고 닫는다.
- **REVISE** · 방향은 맞고 원본 PR을 직접 고치는 편이 이식보다 간단할 때.
- **CLOSE** · §10(하지 않는 것) 위반, §11 결정 충돌, 불변식(§3) 훼손, 선행 PR과 중복(§6.4). 근거 절 번호 한 줄을 남기고 닫는다.

## 검사 / Checks

- 기본 게이트: `bun test && bun run check && bun run knip`
- PR 위험 점수 분류: `bun scripts/pr-risk-score.ts --base main --head HEAD`
- 핫스팟 결함 종류 확인: `bun scripts/hotspot-review.ts --top 10`
- omp RPC 계약: `bun run test:omp-mock`
- 보호 구역 TLA+ 검증: `bun scripts/tla-check.ts --strict`
