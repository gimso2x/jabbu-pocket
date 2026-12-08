## 열린 ssukcode 포크 PR 54건 통합 (main c1d50972 위 단일 브랜치)

### 넣은 PR (49건)
1326 1327 1328 1331 1332 1333 1351 1353 1370 1373 1378 1408 1421 1428 1430 1438 1441 1442 1443 1444 1449 1452 1456 1457 1459 1460 1462 1467 1469 1471 1474 1482 1483 1485 1487 1488 1494 1503 1508 1510 1511 1514 1520 1527 1528 1531 1534 1558 1563

(`git merge-base --is-ancestor origin/pr/<n> HEAD`로 49건 모두 확인.)

### 뺀 PR (5건)과 사유: 모두 main에 이미 같은 기능이 있어 중복
- 1403, 1415, 1423: main의 `laneHostPlan`(`src/lanes/manager-host.ts`, `resolveRemoteRepo`)과 `preflightLaneStart`(`manager.ts`)가 같은 원격 레인 시작 처리를 한다.
- 1486: main의 `verifyRemoteToolCall`/`RemoteToolCallReader`(`src/lanes/progress-evidence-remote.ts`, `remote-lane-target.ts`)가 이미 같은 일을 한다.
- 1517: main의 `src/daemon/bot-driver.ts`의 `laneHostFor` 거부와 `test/omp-ssh-spawn.test.ts`가 같은 상황을 다룬다.

### 통합 중 직접 고친 것
- 1443: main의 r65 probe 구조와 설계가 달라 `-s ours`로 조상만 기록하고, 고유 부분(호스트 미등록 가드·try 확장)만 `src/lanes/outside-landing.ts`에 이식. 새 시험 `test/lane-remote-external-land.test.ts`(소스를 되돌리면 2건 실패).
- 1482: `RpcOmpDriver.stop()` 단일 비행·cleanup 정리를 PR 구조대로 넣고, `RpcOmpDriverOptions`는 `rpc-helpers.ts`에 두고 `rpc-driver.ts`에서 재export.
- 1462·1469·1474·1483·1485·1487: 서로 겹친 시험·호출부 통합 수정.
- LOC 한도 준수를 위한 분리(동작 변경 없음, 이동만): `remote-session-io.ts`, `omp-update-lock.ts`·`omp-update-link.ts`, `lane-force.ts`, `dashboard/detail-head.ts`, `mailbox-stop.ts`의 `stopScopeOf`, `RouterMailboxDeps`, `land-outside.ts` 확장. `loc-baseline.json`은 `--update`로 내리기만 했고 `covered.blobs`는 `tla-covered --record`로 재생성.
- 어느 PR이 `land-outside.ts`를 TLA+ 덮임 파일로 올려서 `protected-paths.ts`와 `docs/architecture.md` 표에 추가.

### 검증
- `bun run check` 0, `bun run knip` 0.
- `bun run test`: 9866 pass / 2 fail(전체 1회). 실패 2건은 `protected-paths`(위 보호 경로 추가로 수정, 단독 5 pass)와 부하성 시간 초과인 `fs-watch` 복원 시험(단독 재실행 13 pass).
