/** A host whose entry declares no `laneSessionRoot`: the lane cannot run there until the entry is fixed. Terminal,
 * not a transient outage — its message is the owner-facing reason. */
export class LaneSessionRootGoneError extends Error {
	constructor(host: string) {
		super(`호스트 ${host}에 laneSessionRoot가 없어 레인을 둘 수 없습니다`);
		this.name = "LaneSessionRootGoneError";
	}
}

/** True for a `LaneSessionRootGoneError`. */
export function isLaneSessionRootGoneError(error: unknown): error is LaneSessionRootGoneError {
	return error instanceof LaneSessionRootGoneError;
}
