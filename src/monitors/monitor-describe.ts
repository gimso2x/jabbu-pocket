import { displayWatchRoot } from "../redact";
import { nextFire, parseCron } from "./cron";
import type { MonitorRow } from "./ledger";
import { parseAt } from "./spec";

/** Pure row presentation for monitors (moved out of `ledger.ts`, which is at its LOC limit): no storage reads. */

/** The next time `row` can fire, or `null` (disabled, finished one-shot, no match, past the `Date` range). */
export function nextFireOf(row: MonitorRow): number | null {
	if (!row.enabled) return null;
	const { trigger } = row;
	if (trigger.kind === "cron") return nextFire(parseCron(trigger.schedule), trigger.timezone, row.cursorAt) ?? null;
	// A stored `at` is always a UTC ISO string (`…Z`), so the fallback zone is never consulted.
	if (trigger.kind === "at") return parseAt(trigger.at, "UTC");
	if (trigger.kind === "unsupported" || trigger.kind === "fswatch") return null;
	const next = row.cursorAt + trigger.intervalMs;
	// A row stored before `intervalMs` had an upper bound may point past what a `Date` can hold.
	return Number.isFinite(new Date(next).getTime()) ? next : null;
}

/**
 * The `[...]` trigger text of a monitor row, shared by the CLI `monitors list` and the `jabbu_monitor_list` tool — the
 * single place a trigger kind is described. `formatAt` renders an `at` trigger's stored ISO instant (the CLI keeps it
 * raw, the tool shows the bot's wall clock); a script monitor with fire=edge shows its last check state.
 */
export function describeMonitorTrigger(row: MonitorRow, formatAt: (at: string) => string): string {
	const { trigger } = row;
	if (trigger.kind === "cron") {
		const command =
			trigger.command === undefined
				? ""
				: ` command=${trigger.command.join(" ")}${trigger.timeoutMs === undefined ? "" : ` timeout=${trigger.timeoutMs / 1000}s`}`;
		return `cron "${trigger.schedule}" ${trigger.timezone}${command}`;
	}
	if (trigger.kind === "at") return `at ${formatAt(trigger.at)}`;
	if (trigger.kind === "unsupported") return `지원 안 함 (${trigger.was})`;
	if (trigger.kind === "fswatch") return `fswatch ${displayWatchRoot(trigger.root)} debounce=${trigger.debounceMs}ms`;
	const { fire = "edge", once = false } = trigger;
	return `script ${trigger.command.join(" ")} every ${trigger.intervalMs / 1000}s fire=${fire}${once ? " once" : ""}${fire === "every" ? "" : ` state=${row.lastScriptState ?? "-"}`}`;
}

/** The `channel=` / `copyChannel=` / `model=` / `thinking=` tail of a monitor row, each part prefixed by `sep`. */
export function monitorOptionSuffixes(
	row: Pick<MonitorRow, "channel" | "copyChannel" | "model" | "thinking" | "procedureFiles">,
	sep: string,
): string {
	return [
		row.channel === null ? "" : `${sep}channel=${row.channel}`,
		row.copyChannel === null ? "" : `${sep}copyChannel=${row.copyChannel}`,
		row.model === null ? "" : `${sep}model=${row.model}`,
		row.thinking === null ? "" : `${sep}thinking=${row.thinking}`,
		row.procedureFiles.length === 0 ? "" : `${sep}procedureFiles=${row.procedureFiles.length}`,
	].join("");
}
