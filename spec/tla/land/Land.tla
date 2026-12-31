------------------------------ MODULE Land ------------------------------
(***************************************************************************)
(* jabbu 착지(PR 착지·직접 ff 착지)의 머지 가드. 덮는 소스는 covered.blobs에 *)
(* 적힌 파일이고, 규칙 표와 모델 가정은 README.md에 있다.                     *)
(*                                                                         *)
(* 한 번의 착지는 단계(gate → leak → push → pr → ci → merge → sync)를 지나고 *)
(* 각 단계의 결과는 다음 실행을 위해 저장된다. 프로세스가 머지와 그 기록     *)
(* 사이에서 끊기면(MergeUnrecorded) 다음 실행은 같은 단계에서 다시 시작하고, *)
(* 그때 머지가 또 일어나지 않는지가 LandAtMostOnce다.                       *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    BugMergeOnRerun,   \* 이미 머지된 클레임을 다시 머지한다 (is-ancestor·MERGED 가드 없음)
    BugMergeOnRed,     \* 필수 검사가 초록이 아니어도(빨강·push 실행만 초록) 머지한다
    BugHeldRetry,      \* held로 멈춘 착지를 다시 돌려 머지한다
    BugStaleMerge      \* 게이트가 되돌려야 할 앞선 기준을 보고도 통과시킨다

Steps == {"gate", "leak", "push", "pr", "ci", "merge", "sync", "done"}
CiStates == {"pending", "pushGreen", "green", "red"}

VARIABLES
    step,        \* 지금 도는 단계
    claimInBase, \* 클레임 커밋이 이미 기준 브랜치에 있다 (viewPr MERGED · merge-base --is-ancestor)
    baseMoved,   \* 기준 브랜치가 클레임의 기준보다 앞섰다
    conflict,    \* 지금의 기준이 클레임과 충돌하거나 merge-tree가 판정하지 못한다
    prCi,        \* 필수 검사가 `pull_request`에서 돈다고 확인된 저장소다 (실행 동안 바뀌지 않는다)
    gateSawStale, \* 이 실행의 게이트가 되돌려야 할 앞선 기준을 통과시켰다 (BugStaleMerge에서만)
    ci,          \* 고정한 커밋(pushedSha)의 필수 검사 결과. pushGreen은 `push` 실행만 초록이다
    held,        \* 오너에게 넘기고 멈췄다 (CI 없음·시간 초과·head 바뀜·올린 커밋이 안 보임·읽기 실패)
    reworked,    \* 워커에게 되돌렸다 (기준을 합쳐 새 커밋을 쌓게 한다)
    prOpen,      \* PR이 열려 있다
    merges,      \* 기준 브랜치가 클레임을 받아들인 횟수
    mergedGreen, \* 마지막 머지가 초록으로 치는 CI 위에서 일어났다
    mergedStale  \* 마지막 머지가 게이트에서 되돌려야 할 기준을 본 실행에서 일어났다

vars == <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
          mergedGreen, mergedStale>>

TypeOK ==
    /\ step \in Steps
    /\ claimInBase \in BOOLEAN
    /\ baseMoved \in BOOLEAN
    /\ conflict \in BOOLEAN
    /\ prCi \in BOOLEAN
    /\ gateSawStale \in BOOLEAN
    /\ ci \in CiStates
    /\ held \in BOOLEAN
    /\ reworked \in BOOLEAN
    /\ prOpen \in BOOLEAN
    /\ merges \in 0..2
    /\ mergedGreen \in BOOLEAN
    /\ mergedStale \in BOOLEAN

Init ==
    /\ step = "gate"
    /\ claimInBase = FALSE
    /\ baseMoved = FALSE
    /\ conflict = FALSE
    /\ prCi \in BOOLEAN
    /\ gateSawStale = FALSE
    /\ ci = "pending"
    /\ held = FALSE
    /\ reworked = FALSE
    /\ prOpen = FALSE
    /\ merges = 0
    /\ mergedGreen = FALSE
    /\ mergedStale = FALSE

\* 이 저장소에서 필수 검사가 초록으로 쳐진다: `pull_request` 확인 저장소는 그 실행까지 초록이어야 하고,
\* 그 밖의 저장소는 `push` 실행의 초록으로도 충분하다.
CiOk == ci = "green" \/ (ci = "pushGreen" /\ ~prCi)

\* 아직 판정이 없어 기다린다.
CiWaiting == ci \in {"pending", "pushGreen"} /\ ~CiOk

\* 앞선 기준을 워커에게 되돌려야 한다: 충돌(또는 판정 불가)이거나, 합친 결과를 CI가 시험한다고 확인할 수 없다.
MustRework == baseMoved /\ (conflict \/ ~prCi)

\* 게이트(`gate`)는 기준이 앞섰으면 `git merge-tree --write-tree`로 묻는다. 충돌이 없고 필수 검사가
\* `pull_request`에서 돈다고 확인되면 같은 클레임 커밋으로 계속 가고, 아니면 워커에게 되돌린다.
\* CI가 초록이 된 뒤의 앞선 기준은 다시 보지 않고 머지한다 (main 보호 strict:false,
\* docs/architecture.md §6-4).
GateOk ==
    /\ step = "gate"
    /\ (~MustRework \/ BugStaleMerge)
    /\ gateSawStale' = MustRework
    /\ step' = "leak"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, ci, held, reworked, prOpen, merges, mergedGreen,
                   mergedStale>>

GateStale ==
    /\ step = "gate"
    /\ MustRework
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, prOpen, merges, mergedGreen,
                   mergedStale>>

Leak ==
    /\ step = "leak"
    /\ step' = "push"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

Push ==
    /\ step = "push"
    /\ step' = "pr"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

OpenPr ==
    /\ step = "pr"
    /\ prOpen' = TRUE
    /\ step' = "ci"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, merges, mergedGreen,
                   mergedStale>>

\* `push` 실행만 먼저 초록이 된다.
CiPushGreen ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ ci' = "pushGreen"
    /\ UNCHANGED <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

\* CI가 초록이 되면 `ci-green` 단계가 저장된다.
CiGreen ==
    /\ step = "ci"
    /\ CiWaiting
    /\ ci' = "green"
    /\ UNCHANGED <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

CiRed ==
    /\ step = "ci"
    /\ CiWaiting
    /\ ci' = "red"
    /\ UNCHANGED <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

\* 빨강이면 반송 전에 실패한 잡을 다시 돌린다(`rerunFailedJobs`): 같은 커밋의 CI가 다시 대기로 돌아간다.
\* 코드는 커밋마다 한 번이지만 모델은 횟수를 묶지 않는다(더 많은 순서를 덮으니 안전 규칙에는 손해가 없다).
RerunRed ==
    /\ step = "ci"
    /\ ci = "red"
    /\ ci' = "pending"
    /\ UNCHANGED <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

\* 기준 브랜치가 앞선다: 게이트 전이면 게이트가 보고, 그 뒤면 CI를 기다리는 사이의 일이다.
\* 여러 번 앞설 수 있고, 앞설 때마다 충돌 여부가 새로 정해진다.
BaseMove ==
    /\ step \in {"gate", "leak", "push", "pr", "ci"}
    /\ baseMoved' = TRUE
    /\ conflict' \in BOOLEAN
    /\ UNCHANGED <<step, claimInBase, prCi, gateSawStale, ci, held, reworked, prOpen, merges, mergedGreen,
                   mergedStale>>

\* CI가 돌지 않거나(체크 없음) 시간이 넘으면, 또는 PR이 올린 커밋을 끝내 보여 주지 않으면(PR을 여는
\* 단계에서도 생긴다) 오너에게 넘긴다. 착지는 여기서 멈추고 다시 돌지 않는다.
Hold ==
    /\ step \in {"pr", "ci"}
    /\ CiWaiting
    /\ held' = TRUE
    /\ UNCHANGED <<step, claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

\* 판정을 기다리는 사이에 기준이 앞서 충돌하면 워커에게 되돌린다
\* (GitHub는 충돌한 PR에서 CI를 시작하지 않는다).
ReworkConflict ==
    /\ step = "ci"
    /\ CiWaiting
    /\ conflict
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, prOpen, merges, mergedGreen,
                   mergedStale>>

\* 빨강 CI는 워커에게 되돌린다(반송).
ReworkRed ==
    /\ step = "ci"
    /\ ci = "red"
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, prOpen, merges, mergedGreen,
                   mergedStale>>

\* 머지 가드: PR이 열려 있고, 이 커밋의 필수 검사가 초록으로 쳐지고, 오너에게 넘긴 상태가 아니고,
\* 클레임이 아직 기준에 없을 때만 머지한다. 기준 앞섬·충돌은 여기서 다시 보지 않는다.
CanMerge ==
    /\ step = "ci"
    /\ prOpen
    /\ ~claimInBase
    /\ merges < 2
    /\ (~held \/ BugHeldRetry)
    /\ (CiOk \/ (BugMergeOnRed /\ ci \in {"red", "pushGreen"}))

Merge ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = CiOk
    /\ mergedStale' = gateSawStale
    /\ step' = "merge"
    /\ UNCHANGED <<baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen>>

\* 머지와 그 기록 사이에 끊긴 실행: 다음 실행이 같은 단계에서 다시 시작한다.
MergeUnrecorded ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = CiOk
    /\ mergedStale' = gateSawStale
    /\ step' = "ci"
    /\ UNCHANGED <<baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen>>

\* 다시 시작한 실행이 클레임이 이미 기준에 있는 것을 보고 머지를 건너뛴다.
ReMergeSkip ==
    /\ step = "ci"
    /\ claimInBase
    /\ ~BugMergeOnRerun
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

ReMergeAgain ==
    /\ step = "ci"
    /\ claimInBase
    /\ BugMergeOnRerun
    /\ merges < 2
    /\ merges' = merges + 1
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, mergedGreen,
                   mergedStale>>

Sync ==
    /\ step = "merge"
    /\ step' = "sync"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

Done ==
    /\ step = "sync"
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, conflict, prCi, gateSawStale, ci, held, reworked, prOpen, merges,
                   mergedGreen, mergedStale>>

Next ==
    \/ GateOk \/ GateStale \/ Leak \/ Push \/ OpenPr
    \/ CiPushGreen \/ CiGreen \/ CiRed \/ RerunRed \/ BaseMove \/ Hold \/ ReworkConflict \/ ReworkRed
    \/ Merge \/ MergeUnrecorded \/ ReMergeSkip \/ ReMergeAgain
    \/ Sync \/ Done

Spec == Init /\ [][Next]_vars

\* 1. 클레임 커밋은 기준 브랜치에 많아야 한 번 들어간다. 머지와 기록 사이에 끊겨도 같다.
LandAtMostOnce == merges <= 1

\* 2. 이 저장소에서 필수 검사가 초록으로 쳐질 때만 머지한다 (빨강 CI나, `pull_request` 확인 저장소의
\*    `push` 실행만 초록인 상태로는 머지하지 않는다).
NoMergeOnRedMain == merges > 0 => mergedGreen

\* 3. 오너에게 넘긴(held) 착지는 머지하지 않는다.
HeldNotRetried == held => merges = 0

\* 4. 게이트가 충돌하는 기준, 또는 합친 결과의 CI를 확인할 수 없는 앞선 기준을 본 실행은 머지하지
\*    않는다 (워커에게 되돌린다). CI가 초록이 된 뒤에 앞선 기준은 이 규칙 밖이다 (strict:false).
StaleBaseReworked == mergedStale = FALSE
=============================================================================
