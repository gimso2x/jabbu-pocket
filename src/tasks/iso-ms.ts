/** Epoch ms of an ISO timestamp, `undefined` when it does not parse, is not ISO-shaped, or names an impossible date. */
export function parseIsoMs(text: string): number | undefined {
	const head = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
	if (head === null) return undefined;
	// Date.UTC normalizes an impossible day or month (2026-02-31 → 3월 3일); the round-trip rejects it instead.
	const day = new Date(Date.UTC(Number(head[1]), Number(head[2]) - 1, Number(head[3])));
	if (day.getUTCMonth() + 1 !== Number(head[2]) || day.getUTCDate() !== Number(head[3])) return undefined;
	const ms = Date.parse(text);
	return Number.isNaN(ms) ? undefined : ms;
}
