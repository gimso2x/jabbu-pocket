/** A gateway field that should be an object, as one (empty for anything else). */
export function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Whether a Dispatch carries the fields its handler reads (`MESSAGE_CREATE`/`UPDATE`, `INTERACTION_CREATE`); others pass. */
export function usableDispatch(type: string, d: Record<string, unknown>): boolean {
	if (type !== "MESSAGE_CREATE" && type !== "MESSAGE_UPDATE" && type !== "INTERACTION_CREATE") return true;
	if (type === "INTERACTION_CREATE") return typeof d.id === "string" && typeof d.token === "string";
	if (typeof d.id !== "string" || typeof d.channel_id !== "string") return false;
	return type !== "MESSAGE_CREATE" || (typeof record(d.author).id === "string" && typeof d.content === "string");
}
