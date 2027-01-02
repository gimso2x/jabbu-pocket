// What the store needs of the monitor ledger above it (answer markers, check-error alert, settlement view `MonitorLedger` implements).

export const NO_REPORT = "NO_REPORT";
/** Entire-response / first-line / last-line answer that skips the chat delivery. */
export const SILENT = "[SILENT]";
/** The whole-response / first-line / last-line markers that keep a monitor answer off the chat delivery. */
const SILENT_MARKERS: ReadonlySet<string> = new Set([NO_REPORT, SILENT]);
const isMarkerLine = (line: string | undefined): boolean => SILENT_MARKERS.has(line?.trim() ?? "");
/** Whether the first or last line of the answer is `NO_REPORT` / `[SILENT]` (the monitor has nothing to deliver). */
export const isSilentAnswer = (answer: string): boolean => {
	const lines = answer.trim().split("\n");
	return isMarkerLine(lines[0]) || isMarkerLine(lines[lines.length - 1]);
};

/** The answer without its leading / trailing `NO_REPORT` / `[SILENT]` marker lines (what a silent copy keeps). */
export const withoutMarkerLines = (answer: string): string => {
	const lines = answer.trim().split("\n");
	if (isMarkerLine(lines[0])) lines.shift();
	if (isMarkerLine(lines[lines.length - 1])) lines.pop();
	return lines.join("\n").trim();
};

/**
 * A monitor report whose model stopped right after opening bold (`**`), a heading (`##`..`######`), or a fenced code
 * block (```` ``` ````) with no letter, digit, or underscore in any script (e.g. `"🔍 **"`). Normal short replies
 * (`"OK"`, `"42"`, `"½"`, `"✅"`, `"#"`, `"***"`, `"[SILENT]"`, `"🔍 **Report"`) return false.
 */
const UNFINISHED_MARKDOWN_ANSWER = /^[^\p{L}\p{N}_*#`]*(?:\*\*|#{2,6}|```)$/u;

/** Whether a monitor turn answer is only an unfinished Markdown opener with no content behind it. */
export const isUnfinishedMarkdownAnswer = (answer: string): boolean => UNFINISHED_MARKDOWN_ANSWER.test(answer.trim());

/** Check errors in a row that tell the owner (once per streak; a good check ends the streak). */
export const CHECK_ERROR_ALERT_STREAK = 3;

/** A script check or watch that kept failing (`CHECK_ERROR_ALERT_STREAK` in a row). */
export interface CheckErrorAlert {
	monitorId: string;
	monitorName: string;
	/** The latest error, redacted. */
	error: string;
	streak: number;
	/** How often this incident alerted (>1: it came back after its repeat window). */
	count: number;
}

/** A settled monitor event as the store reads it (`SettleAnswer` / `SettleFailure`, narrowed). */
type Settled = {
	event: { monitorId: string; answer: string | null; error: string | null; attempts: number };
	monitorName: string;
};
/** Where a monitor's report and its copy go (`MonitorRow`, narrowed). */
export type MonitorChannels = { channel: string | null; copyChannel: string | null };
/** The monitor ledger as the store settles it inside its own transactions (the store sits below `monitors`). */
export interface MonitorSettlement {
	transaction<T>(fn: () => T): T;
	getMonitor(idOrName: string): MonitorChannels | undefined;
	getEvent(eventId: number): { monitorId: string; error: string | null } | undefined;
	settleAnswered(eventId: number, answer: string): (Settled & { report: boolean }) | undefined;
	settleVerbatim(eventId: number, opRef: string, output?: string): (Settled & { report: boolean }) | undefined;
	settleFailed(
		eventId: number,
		error: string,
		options: { retry?: boolean; minDelayMs?: number; toolsMayHaveRun?: boolean },
	): (Settled & { terminal: boolean }) | undefined;
	attachDelivery(eventId: number, deliveryId: number): void;
	clearCheckError(monitorId: string): void;
	resolveMonitorIncidents(monitorId: string, signature?: string): void;
	recordMonitorIncident(monitorId: string, error: string, now: number): { notify: boolean; count: number };
}
