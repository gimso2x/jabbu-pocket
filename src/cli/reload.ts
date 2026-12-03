import { join } from "node:path";
import { callDaemon, ipcErrorSuffix } from "../daemon/ipc";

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
		const why = "error" in answer ? String(answer.error) : "unknown";
		const suffix = ipcErrorSuffix(answer);
		if (suffix !== "") process.stderr.write(`reload refused by an older daemon: ${why}${suffix}\n`);
		else if ("partial" in answer && answer.partial === true)
			process.stderr.write(`reload partially applied: ${why} — check the running config; restart to apply cleanly\n`);
		else process.stderr.write(`reload failed, config unchanged: ${why}\n`);
		return 1;
	}
	const isNames = (value: unknown): value is string[] =>
		Array.isArray(value) && value.every((item) => typeof item === "string");
	if (typeof answer !== "object" || answer === null) {
		process.stderr.write("reload: unexpected daemon answer\n");
		return 1;
	}
	const response: { ok?: unknown; changed?: unknown; restartRequired?: unknown; cli?: unknown } = answer;
	if (
		response.ok !== true ||
		!isNames(response.changed) ||
		!isNames(response.restartRequired) ||
		!isNames(response.cli)
	) {
		process.stderr.write("reload: unexpected daemon answer\n");
		return 1;
	}
	const list = (fields: string[]) => (fields.length === 0 ? "-" : fields.join(","));
	process.stdout.write(
		`config_reloaded changed=${list(response.changed)} restart_required=${list(response.restartRequired)} cli=${list(response.cli)}\n`,
	);
	return 0;
}
