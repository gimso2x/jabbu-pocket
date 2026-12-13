// omp's own spend warning, read from the session event it arrives on so the owner hears it through the existing
// turn-warning path. omp 19.4.11 emits it once per session as `emitNotice("warning", "Cost warning: …",
// "cost-gate")` (cli-pcrbhjgm.js, `Wee.record`), and a notice reaches the host as `{ type: "notice", level,
// message, source }`.
import { redact } from "../redact";
import type { OmpEvent } from "./driver";

/** Longest text kept from omp's warning; the amount and the threshold are in the head, so a cut loses nothing read. */
const MAX_CHARS = 400;

/** omp's own prefix on the warning; dropped so the owner-facing line is not "cost warning: Cost warning: …". */
const OMP_PREFIX = /^cost warning:\s*/i;

/** The owner-facing text of omp's spend warning in `event`; undefined for every other event and notice. */
export function costWarningText(event: OmpEvent): string | undefined {
	if (event.type !== "notice" || event.source !== "cost-gate") return undefined;
	if (typeof event.message !== "string") return undefined;
	const message = redact(event.message).replace(/\s+/g, " ").trim().replace(OMP_PREFIX, "");
	if (message === "") return undefined;
	return `⚠️ omp 비용 경고 — ${message.slice(0, MAX_CHARS)}`;
}
