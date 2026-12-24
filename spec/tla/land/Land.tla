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
    BugConflictPass    \* 게이트가 기준 브랜치와의 충돌을 보고도 통과시킨다

Steps == {"gate", "leak", "push", "pr", "ci", "merge", "sync", "done"}
CiStates == {"pending", "green", "red"}

VARIABLES
    step,        \* 지금 도는 단계
    claimInBase, \* 클레임 커밋이 이미 기준 브랜치에 있다 (viewPr MERGED · merge-base --is-ancestor)
    baseConflict,   \* 앞선 기준 브랜치가 클레임과 충돌한다 (게이트에서 보면 rework 조건)
    gateSawConflict, \* 이 실행의 게이트가 충돌을 보고도 통과했다 (BugConflictPass에서만)
    ci,          \* 고정한 커밋(pushedSha)의 필수 검사 결과
    held,        \* 오너에게 넘기고 멈췄다 (CI 없음·시간 초과·head 바뀜·읽기 실패)
    reworked,    \* 워커에게 되돌렸다 (기준을 합쳐 새 커밋을 쌓게 한다)
    prOpen,      \* PR이 열려 있다
    merges,      \* 기준 브랜치가 클레임을 받아들인 횟수
    mergedGreen, \* 마지막 머지가 초록 CI 위에서 일어났다
    mergedConflict  \* 마지막 머지가 게이트에서 충돌을 본 실행에서 일어났다

vars == <<step, claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

TypeOK ==
    /\ step \in Steps
    /\ claimInBase \in BOOLEAN
    /\ baseConflict \in BOOLEAN
    /\ gateSawConflict \in BOOLEAN
    /\ ci \in CiStates
    /\ held \in BOOLEAN
    /\ reworked \in BOOLEAN
    /\ prOpen \in BOOLEAN
    /\ merges \in 0..2
    /\ mergedGreen \in BOOLEAN
    /\ mergedConflict \in BOOLEAN

Init ==
    /\ step = "gate"
    /\ claimInBase = FALSE
    /\ baseConflict = FALSE
    /\ gateSawConflict = FALSE
    /\ ci = "pending"
    /\ held = FALSE
    /\ reworked = FALSE
    /\ prOpen = FALSE
    /\ merges = 0
    /\ mergedGreen = FALSE
    /\ mergedConflict = FALSE

\* 게이트는 앞선 기준과 충돌하면 머지로 가지 않고 워커에게 되돌린다 (`gate`의 `behindOf`, git merge-tree).
\* 앞섰어도 깨끗이 합쳐지면 막지 않으므로(main 보호 strict:false, docs/architecture.md §6) 상태로 두지 않는다.
\* 충돌은 게이트에서만 본다. 그 뒤에 생긴 충돌은 GitHub가 머지를 거절해 held로 끝난다. 모델은 그 거절을
\* 넣지 않아 머지를 더 많이 허용한다(안전 규칙에는 손해가 없다) — 그래서 규칙은 게이트 시점에 걸린다.
GateOk ==
    /\ step = "gate"
    /\ (~baseConflict \/ BugConflictPass)
    /\ gateSawConflict' = baseConflict
    /\ step' = "leak"
    /\ UNCHANGED <<claimInBase, baseConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

GateConflict ==
    /\ step = "gate"
    /\ baseConflict
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, prOpen, merges, mergedGreen, mergedConflict>>

Leak ==
    /\ step = "leak"
    /\ step' = "push"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

Push ==
    /\ step = "push"
    /\ step' = "pr"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

OpenPr ==
    /\ step = "pr"
    /\ prOpen' = TRUE
    /\ step' = "ci"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, merges, mergedGreen, mergedConflict>>

\* CI가 초록이 되면 `ci-green` 단계가 저장된다.
CiGreen ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ ci' = "green"
    /\ UNCHANGED <<step, claimInBase, baseConflict, gateSawConflict, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

CiRed ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ ci' = "red"
    /\ UNCHANGED <<step, claimInBase, baseConflict, gateSawConflict, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

\* 빨강이면 반송 전에 실패한 잡을 다시 돌린다(`rerunOrRework`): 같은 커밋의 CI가 다시 대기로 돌아간다.
\* 코드는 커밋마다 한 번이지만 모델은 횟수를 묶지 않는다(더 많은 순서를 덮으니 안전 규칙에는 손해가 없다).
RerunRed ==
    /\ step = "ci"
    /\ ci = "red"
    /\ ci' = "pending"
    /\ UNCHANGED <<step, claimInBase, baseConflict, gateSawConflict, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

\* 기준 브랜치가 클레임과 충돌하게 앞선다: 게이트 전이면 게이트가 보고, 그 뒤면 CI를 기다리는 사이의 일이다.
BaseConflicts ==
    /\ ~baseConflict
    /\ step \in {"gate", "leak", "push", "pr", "ci"}
    /\ baseConflict' = TRUE
    /\ UNCHANGED <<step, claimInBase, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

\* CI가 돌지 않거나(체크 없음) 시간이 넘으면 오너에게 넘긴다. 착지는 여기서 멈추고 다시 돌지 않는다.
Hold ==
    /\ step = "ci"
    /\ ci = "pending"
    /\ held' = TRUE
    /\ UNCHANGED <<step, claimInBase, baseConflict, gateSawConflict, ci, reworked, prOpen, merges, mergedGreen, mergedConflict>>

\* 빨강 CI는 워커에게 되돌린다(반송).
ReworkRed ==
    /\ step = "ci"
    /\ ci = "red"
    /\ reworked' = TRUE
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, prOpen, merges, mergedGreen, mergedConflict>>

\* 머지 가드: PR이 열려 있고, 이 커밋의 필수 검사가 초록이고, 오너에게 넘긴 상태가 아니고,
\* 클레임이 아직 기준에 없을 때만 머지한다. 충돌은 여기서 다시 보지 않는다(게이트와 GitHub 몫).
CanMerge ==
    /\ step = "ci"
    /\ prOpen
    /\ ~claimInBase
    /\ merges < 2
    /\ (~held \/ BugHeldRetry)
    /\ (ci = "green" \/ (BugMergeOnRed /\ ci = "red"))

Merge ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = (ci = "green")
    /\ mergedConflict' = gateSawConflict
    /\ step' = "merge"
    /\ UNCHANGED <<baseConflict, gateSawConflict, ci, held, reworked, prOpen>>

\* 머지와 그 기록 사이에 끊긴 실행: 다음 실행이 같은 단계에서 다시 시작한다.
MergeUnrecorded ==
    /\ CanMerge
    /\ merges' = merges + 1
    /\ claimInBase' = TRUE
    /\ mergedGreen' = (ci = "green")
    /\ mergedConflict' = gateSawConflict
    /\ step' = "ci"
    /\ UNCHANGED <<baseConflict, gateSawConflict, ci, held, reworked, prOpen>>

\* 다시 시작한 실행이 클레임이 이미 기준에 있는 것을 보고 머지를 건너뛴다.
ReMergeSkip ==
    /\ step = "ci"
    /\ claimInBase
    /\ ~BugMergeOnRerun
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

ReMergeAgain ==
    /\ step = "ci"
    /\ claimInBase
    /\ BugMergeOnRerun
    /\ merges < 2
    /\ merges' = merges + 1
    /\ step' = "merge"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, mergedGreen, mergedConflict>>

Sync ==
    /\ step = "merge"
    /\ step' = "sync"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

Done ==
    /\ step = "sync"
    /\ step' = "done"
    /\ UNCHANGED <<claimInBase, baseConflict, gateSawConflict, ci, held, reworked, prOpen, merges, mergedGreen, mergedConflict>>

Next ==
    \/ GateOk \/ GateConflict \/ Leak \/ Push \/ OpenPr
    \/ CiGreen \/ CiRed \/ RerunRed \/ BaseConflicts \/ Hold \/ ReworkRed
    \/ Merge \/ MergeUnrecorded \/ ReMergeSkip \/ ReMergeAgain
    \/ Sync \/ Done

Spec == Init /\ [][Next]_vars

\* 1. 클레임 커밋은 기준 브랜치에 많아야 한 번 들어간다. 머지와 기록 사이에 끊겨도 같다.
LandAtMostOnce == merges <= 1

\* 2. 고정한 커밋의 필수 검사가 초록일 때만 머지한다 (빨강 CI로는 머지하지 않는다).
NoMergeOnRedMain == merges > 0 => mergedGreen

\* 3. 오너에게 넘긴(held) 착지는 머지하지 않는다.
HeldNotRetried == held => merges = 0

\* 4. 게이트가 기준과의 충돌을 본 실행은 머지하지 않는다 (워커에게 되돌린다).
\*    게이트 뒤에 생긴 충돌은 이 규칙 밖이다 (위 GateOk 주석).
ConflictReworked == mergedConflict = FALSE
=============================================================================
