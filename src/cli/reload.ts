import { join } from "node:path";
import { LIVE_DISCORD_KEYS } from "../daemon/discord-policy";
import { callDaemon, ipcErrorSuffix } from "../daemon/ipc";
import { escapeControl } from "../escape-control";

const CHANNELS_HELD = `channels waits for a restart as a whole: ${LIVE_DISCORD_KEYS.join(", ")} edited together with it are not applied yet either`;

/** `jabbu-pocket reload`: the running daemon re-reads config.json (same as SIGHUP); exit 1 when it kept the old config. */
export async function reloadCommand(homeDir: string): Promise<number> {
	let answer: unknown;
	try {
		answer = await callDaemon(join(homeDir, "jabbu.sock"), { op: "reload" }, 10_000);
	} catch (error) {
		process.stderr.write(`reload: daemon not reachable (${error instanceof Error ? error.message : String(error)})\n`);
		return 1;
	}
	if (typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === false) {
		const why = "error" in answer ? escapeControl(String(answer.error)) : "unknown";
		const suffix = escapeControl(ipcErrorSuffix(answer));
		if (suffix !== "") process.stderr.write(`reload refused by an older daemon: ${why}${suffix}\n`);
		else if ("partial" in answer && answer.partial === true)
			process.stderr.write(`reload partially applied: ${why} — check the running config; restart to apply cleanly\n`);
		else process.stderr.write(`reload failed, config unchanged: ${why}\n`);
		return 1;
	}
	const isNames = (value: unknown): value is string[] =>
		Array.isArray(value) && value.every((item) => typeof item === "string");
	const isWarnings = (value: unknown): value is Array<{ field: string; reason: string }> =>
		Array.isArray(value) &&
		value.every(
			(w) =>
				typeof w === "object" &&
				w !== null &&
				typeof (w as { field: unknown }).field === "string" &&
				typeof (w as { reason: unknown }).reason === "string",
		);
	if (typeof answer !== "object" || answer === null) {
		process.stderr.write("reload: unexpected daemon answer\n");
		return 1;
	}
	const response: { ok?: unknown; changed?: unknown; restartRequired?: unknown; cli?: unknown; warnings?: unknown } =
		answer;
	if (
		response.ok !== true ||
		!isNames(response.changed) ||
		!isNames(response.restartRequired) ||
		!isNames(response.cli) ||
		(response.warnings !== undefined && !isWarnings(response.warnings))
	) {
		process.stderr.write("reload: unexpected daemon answer\n");
		return 1;
	}
	const list = (fields: string[]) => (fields.length === 0 ? "-" : fields.join(","));
	process.stdout.write(
		`config_reloaded changed=${list(response.changed)} restart_required=${list(response.restartRequired)} cli=${list(response.cli)}\n`,
	);
	// Discord's connection policy keys apply live only when nothing else under `channels` changed; say what waits.
	if (response.restartRequired.includes("channels")) process.stdout.write(`${CHANNELS_HELD}\n`);
	// Warnings ride a later line: the first line's shape is pinned by tests, and the operator is looking at the
	// config right now — a typo'd key must not pass as a silent success.
	const warnings = response.warnings ?? [];
	if (warnings.length > 0) {
		process.stdout.write(
			`config_warnings: ${warnings.map((w) => `${escapeControl(w.field)} (${escapeControl(w.reason)})`).join(", ")}\n`,
		);
	}
	return 0;
}
