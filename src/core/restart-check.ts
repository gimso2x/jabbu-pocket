// The one-line check carried into the next turn of an origin whose turn an unplanned restart (crash, hand restart,
// no cut record) cut off: recovery marks it in a ledger cursor, the next turn's first prompt reads it, and the
// mailbox spends it only once `driver.prompt()` went through (`spendTurnContextCursors`).
import type { Store } from "../store/db";

type CursorStore = Pick<Store, "getCursor" | "setCursor" | "deleteCursor">;

/** What a cut-off tool call may have left behind; shared by the planned resume prompt and the unplanned check line. */
export const CUT_CALL_CHECK =
	"끊기기 직전 도구 호출은 결과가 없거나 반쯤 실행됐을 수 있으니, 다시 하기 전에 상태(파일·프로세스·git)를 먼저 확인하세요. 외부로 나가는 " +
	"동작(push·게시·메일·API 쓰기)은 이미 됐는지 먼저 확인하고 확인할 수 없으면 오너에게 묻습니다.";

/** The line put in front of the next turn after an unplanned restart closed the previous one. */
export const RESTART_CHECK_NOTE = `[재시작 확인] 직전 턴이 jabbu 재시작으로 중간에 끊겼고 자동으로 이어지지 않았습니다. ${CUT_CALL_CHECK}`;

const restartCheckKey = (originKey: string): string => `restart_check:${originKey}`;

export function markRestartCheck(store: CursorStore, originKey: string, opRef: string): void {
	store.setCursor(restartCheckKey(originKey), opRef);
}

/** Reads only: the cursor stays until {@link clearRestartCheck}, so a failed prompt's retry carries the line again. */
export function restartCheckNote(store: CursorStore, originKey: string): string | null {
	return store.getCursor(restartCheckKey(originKey)) === undefined ? null : RESTART_CHECK_NOTE;
}

export function clearRestartCheck(store: CursorStore, originKey: string): void {
	store.deleteCursor(restartCheckKey(originKey));
}
