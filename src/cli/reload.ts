import { LIVE_DISCORD_KEYS } from "../daemon/discord-policy";
import { ipcErrorSuffix } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { isRecord } from "../omp/type-guards";
import { askDaemonNow } from "./ask-daemon";
import { command, fail, out } from "./command";

const CHANNELS_HELD = `channels waits for a restart as a whole: ${LIVE_DISCORD_KEYS.join(", ")} edited together with it are not applied yet either`;

const isNames = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");
const isWarnings = (value: unknown): value is Array<{ field: string; reason: string }> =>
	Array.isArray(value) &&
	value.every((w) => isRecord(w) && typeof w.field === "string" && typeof w.reason === "string");

/** `jabbu-pocket reload`: the running daemon re-reads config.json (same as SIGHUP); exit 1 when it kept the old config. */
export const reloadCommand = command(async (homeDir: string) => {
	const answer = await askDaemonNow("reload", homeDir, { op: "reload" });
	if (!isRecord(answer)) fail("reload: unexpected daemon answer");
	if (answer.ok === false) {
		const why = "error" in answer ? escapeControl(String(answer.error)) : "unknown";
		const suffix = escapeControl(ipcErrorSuffix(answer));
		if (suffix !== "") fail(`reload refused by an older daemon: ${why}${suffix}`);
		if (answer.partial === true)
			fail(`reload partially applied: ${why} — check the running config; restart to apply cleanly`);
		fail(`reload failed, config unchanged: ${why}`);
	}
	const { changed, restartRequired, cli, warnings = [] } = answer;
	if (answer.ok !== true || !isNames(changed) || !isNames(restartRequired) || !isNames(cli) || !isWarnings(warnings))
		fail("reload: unexpected daemon answer");
	const list = (fields: string[]) => (fields.length === 0 ? "-" : fields.join(","));
	out(`config_reloaded changed=${list(changed)} restart_required=${list(restartRequired)} cli=${list(cli)}`);
	// Discord's connection policy keys apply live only when nothing else under `channels` changed; say what waits.
	if (restartRequired.includes("channels")) out(CHANNELS_HELD);
	// Warnings ride a later line: the first line's shape is pinned by tests, and the operator is looking at the
	// config right now — a typo'd key must not pass as a silent success.
	if (warnings.length > 0)
		out(`config_warnings: ${warnings.map((w) => `${escapeControl(w.field)} (${escapeControl(w.reason)})`).join(", ")}`);
	return 0;
});
