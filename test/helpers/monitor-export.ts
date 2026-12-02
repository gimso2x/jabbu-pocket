/**
 * A stale export as an old run leaves it: a full monitor spec (`name`, `trigger`, `instruction` — what an export
 * always writes) whose monitor is gone since. Only such a file is removed by the export's stale cleanup; `{}` and
 * other owner JSON stay.
 */
export const STALE_EXPORT = `${JSON.stringify({
	name: "gone",
	trigger: { kind: "cron", schedule: "30 9 * * *" },
	instruction: "x",
})}\n`;
