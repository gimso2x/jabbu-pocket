/**
 * The TASK path (`jabbu_dispatch` taskSpec registration, its four documents, sweeps, cards, the backlog queue and the
 * `tasks` CLI) is removed: long implementation runs in a work lane. This file is the one place for the removal notice
 * and for the names of the removed surface, so every old entry point refuses with the same wording and runs nothing.
 */

/** The one wording of the removal notice; it names the lane as the route for long implementation. */
export const TASK_REMOVED_NOTICE =
	"TASK 기능이 제거됐습니다. 긴 구현은 작업 레인으로 하세요(jabbu_work_start, 또는 채팅 첫 줄 `작업:`).";

/** `jabbu_dispatch` arguments of the removed TASK path (`taskSpec`, `enqueueOnFull`, `force`). */
const REMOVED_DISPATCH_ARGS = ["taskSpec", "enqueueOnFull", "force"] as const;

/** Why a `jabbu_dispatch` call carries a removed argument (the first one present), else undefined. */
export function removedDispatchArg(params: Record<string, unknown>): string | undefined {
	const key = REMOVED_DISPATCH_ARGS.find((name) => Object.hasOwn(params, name));
	return key === undefined ? undefined : `${key} 인자는 없어졌습니다. ${TASK_REMOVED_NOTICE}`;
}

/** A `mode=worker` call with no `host`: local workers were TASK workers only, so there is nothing to start or read. */
export const LOCAL_WORKER_REMOVED = `로컬 worker는 없습니다(원격 worker는 host와 name을 주세요). ${TASK_REMOVED_NOTICE}`;

/** Button ids of TASK cards already posted (`jabbu:task:<action>:<id>`). */
const REMOVED_TASK_BUTTON_PREFIX = "jabbu:task:";

/** A click on an old TASK card's button: answered with the notice, nothing runs. */
export const isRemovedTaskButton = (customId: string): boolean => customId.startsWith(REMOVED_TASK_BUTTON_PREFIX);

/** An IPC request of an older CLI's `tasks` command (`tasks_pause`, `tasks_land`, `tasks_check`, …). */
export const isRemovedTaskIpcOp = (op: unknown): boolean => typeof op === "string" && op.startsWith("tasks_");

/** Exit code of `jabbu-pocket tasks …` (a usage error: the command no longer exists). */
export const TASK_REMOVED_EXIT = 2;
