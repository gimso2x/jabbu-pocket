import type { CronSchedule } from "../cron";

/** A cron monitor without `trigger.command` wakes a model turn on every fire; past this many a day it is a loop. */
export const MAX_UNGATED_CRON_FIRES_PER_DAY = 4;

/** An ungated cron costs at most hours × minutes sessions a day (fewer on a 23-hour DST day), so a schedule-only bound is clock-, zone- and DST-independent. */
export function ungatedCronFiresPerDay(parsed: CronSchedule): number {
	return parsed.hours.size * parsed.minutes.size;
}

/** Null while the schedule stays within the cap; otherwise the refusal text, naming both ways to gate the wake. */
export function ungatedCronBudgetViolation(parsed: CronSchedule): string | null {
	const fires = ungatedCronFiresPerDay(parsed);
	if (fires <= MAX_UNGATED_CRON_FIRES_PER_DAY) return null;
	return `trigger.schedule "${parsed.source}" fires up to ${fires} times a day without trigger.command; a cron monitor that runs a model turn on every fire allows at most ${MAX_UNGATED_CRON_FIRES_PER_DAY} — give trigger.command with deliver "verbatim", or use trigger.kind "script" to gate the wake`;
}
