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
    BugMergeOnRed,     \* 고정한 커밋의 필수 검사가 빨강이어도 머지한다
    BugHeldRetry,      \* held로 멈춘 착지를 다시 돌려 머지한다
    BugStaleMerge      \* 기준 브랜치가 앞선 채로 머지한다

Steps == {"gate", "leak", "push", "pr", "ci", "merge", "sync", "done"}
CiStates == {"pending", "green", "red"}

VARIABLES
    step,        \* 지금 도는 단계
    claimInBase, \* 클레임 커밋이 이미 기준 브랜치에 있다 (viewPr MERGED · merge-base --is-ancestor)
    baseMoved,   \* 기준 브랜치가 클레임의 기준보다 앞섰다 (rework 조건)
    ci,          \* 고정한 커밋(pushedSha)의 필수 검사 결과
    held,        \* 오너에게 넘기고 멈췄다 (CI 없음·시간 초과·head 바뀜·읽기 실패)
    reworked,    \* 워커에게 되돌렸다 (기준을 합쳐 새 커밋을 쌓게 한다)
    prOpen,      \* PR이 열려 있다
    merges,      \* 기준 브랜치가 클레임을 받아들인 횟수
    mergedGreen, \* 마지막 머지가 초록 CI 위에서 일어났다
    mergedStale  \* 마지막 머지가 앞선 기준 위에서 일어났다

vars == <<step, claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

TypeOK ==
    /\ step \in Steps
    /\ claimInBase \in BOOLEAN
    /\ baseMoved \in BOOLEAN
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
    /\ ci = "pending"
    /\ held = FALSE
    /\ reworked = FALSE
    /\ prOpen = FALSE
    /\ merges = 0
    /\ mergedGreen = FALSE
    /\ mergedStale = FALSE

\* 게이트는 기준이 앞섰으면 머지하지 않고 워커에게 되돌린다 (`gate`의 ancestor.code = 1).
GateOk ==
    /\ step = "gate"
    /\ ~baseMoved
    /\ step' = "leak"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

GateStale ==
    /\ step = "gate"
    /\ baseMoved
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, prOpen, merges, mergedGreen, mergedStale>>

Leak ==
    /\ step = "leak"
    /\ step' = "push"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

Push ==
    /\ step = "push"
    /\ step' = "pr"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

OpenPr ==
    /\ step = "pr"
    /\ prOpen' = TRUE
    /\ step' = "ci"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, merges, mergedGreen, mergedStale>>

\* CI가 초록이 되면 `ci-green` 단계가 저장된다.
CiGreen ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ ci' = "green"
    /\ UNCHANGED <<step, claimInBase, baseMoved, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

CiRed ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ ci' = "red"
    /\ UNCHANGED <<step, claimInBase, baseMoved, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

\* CI를 기다리는 사이 기준 브랜치가 앞선다.
BaseMove ==
    /\ ~baseMoved
    /\ step \in {"leak", "push", "pr", "ci"}
    /\ baseMoved' = TRUE
    /\ UNCHANGED <<step, claimInBase, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

\* CI가 돌지 않거나(체크 없음) 시간이 넘으면 오너에게 넘긴다. 착지는 여기서 멈추고 다시 돌지 않는다.
Hold ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ held' = TRUE
    /\ UNCHANGED <<step, claimInBase, baseMoved, ci, reworked, prOpen, merges, mergedGreen, mergedStale>>

\* 빨강 CI는 워커에게 되돌린다(반송).
ReworkRed ==
    /\ step = "ci"
    /\ ci = "red"
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, prOpen, merges, mergedGreen, mergedStale>>

\* 기준이 앞선 채로는 머지하지 않고 되돌린다 (`gate`·`prepareLocal`의 rework).
ReworkStale ==
    /\ step = "ci"
    /\ baseMoved
    /\ ~claimInBase
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, prOpen, merges, mergedGreen, mergedStale>>

\* 머지 가드: PR이 열려 있고, 이 커밋의 필수 검사가 초록이고, 오너에게 넘긴 상태가 아니고,
\* 기준이 앞서지 않았고, 클레임이 아직 기준에 없을 때만 머지한다.
CanMerge ==
    /\ step = "ci"
    /\ prOpen
    /\ ~claimInBase
    /\ merges < 2
    /\ (~baseMoved \/ BugStaleMerge)
    /\ (~held \/ BugHeldRetry)
    /\ (ci = "green" \/ (BugMergeOnRed /\ ci = "red"))

Merge ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = (ci = "green")
    /\ mergedStale' = baseMoved
    /\ step' = "merge"
    /\ UNCHANGED <<baseMoved, ci, held, reworked, prOpen>>

\* 머지와 그 기록 사이에 끊긴 실행: 다음 실행이 같은 단계에서 다시 시작한다.
MergeUnrecorded ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = (ci = "green")
    /\ mergedStale' = baseMoved
    /\ step' = "ci"
    /\ UNCHANGED <<baseMoved, ci, held, reworked, prOpen>>

\* 다시 시작한 실행이 클레임이 이미 기준에 있는 것을 보고 머지를 건너뛴다.
ReMergeSkip ==
    /\ step = "ci"
    /\ claimInBase
    /\ ~BugMergeOnRerun
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

ReMergeAgain ==
    /\ step = "ci"
    /\ claimInBase
    /\ BugMergeOnRerun
    /\ merges < 2
    /\ merges' = merges + 1
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, mergedGreen, mergedStale>>

Sync ==
    /\ step = "merge"
    /\ step' = "sync"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

Done ==
    /\ step = "sync"
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseMoved, ci, held, reworked, prOpen, merges, mergedGreen, mergedStale>>

Next ==
    \/ GateOk \/ GateStale \/ Leak \/ Push \/ OpenPr
    \/ CiGreen \/ CiRed \/ BaseMove \/ Hold \/ ReworkRed \/ ReworkStale
    \/ Merge \/ MergeUnrecorded \/ ReMergeSkip \/ ReMergeAgain
    \/ Sync \/ Done

Spec == Init /\ [][Next]_vars

\* 1. 클레임 커밋은 기준 브랜치에 많아야 한 번 들어간다. 머지와 기록 사이에 끊겨도 같다.
LandAtMostOnce == merges <= 1

\* 2. 고정한 커밋의 필수 검사가 초록일 때만 머지한다 (빨강 CI로는 머지하지 않는다).
NoMergeOnRedMain == merges > 0 => mergedGreen

\* 3. 오너에게 넘긴(held) 착지는 머지하지 않는다.
HeldNotRetried == held => merges = 0

\* 4. 기준 브랜치가 앞선 채로 머지하지 않는다 (앞서면 워커에게 되돌린다).
StaleBaseReworked == mergedStale = FALSE
=============================================================================
