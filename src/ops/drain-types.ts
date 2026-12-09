/** Unfinished work a restart drain waits for; the drain completes when all three are 0. */
export interface DrainCounts {
	turns: number;
	hostTools: number;
	approvals: number;
}

export type DrainWaitResult =
	| { ok: true; cut?: true; counts: DrainCounts }
	| { ok: false; reason: "cancelled_elsewhere" | "timeout"; counts: DrainCounts }
	| { ok: false; reason: "unreachable"; error: string };
