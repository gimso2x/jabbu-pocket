export interface WebOwnerTurnInfo {
	kind: "approval" | "choice";
	channel: string;
	messageId: string;
	summary: string;
	originKey?: string | undefined;
}

/** Builds a `WebOwnerTurnInfo` payload concisely for callers with strict LOC budgets. */
export function ownerTurnInfo(
	kind: "approval" | "choice",
	channel: string,
	messageId: string,
	summary: string,
	originKey?: string,
): WebOwnerTurnInfo {
	return { kind, channel, messageId, summary, ...(originKey === undefined ? {} : { originKey }) };
}
