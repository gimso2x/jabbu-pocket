import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { timezoneOfHome } from "../config";
import { callDaemon, IpcBadReply } from "../daemon/ipc";
import { staleDaemonDetail } from "../daemon/package-version";
import { renderStatusText } from "../daemon/status-render";
import { escapeControl } from "../escape-control";
import { IpcNoResponse } from "../ipc-errors";
import { gateOptionsFromConfig } from "../ops/gates";
import { readVersion } from "../ops/read-version";
import { frozenField, readStatusFromDb, type StatusReport } from "../ops/status";
import type { GatesCommandDeps } from "./gates";
import { loadConfigIfPresent } from "./home-config";

/** The fields `renderStatusText` and `--json` readers rely on; a reply without them is not a status report. */
function isStatusReport(value: unknown): value is StatusReport {
	if (typeof value !== "object" || value === null) return false;
	const report = value as Partial<Record<keyof StatusReport, unknown>>;
	const isObject = (field: unknown): boolean => typeof field === "object" && field !== null;
	return (
		typeof report.ompVersion === "string" &&
		typeof report.timezone === "string" &&
		typeof report.daemonRunning === "boolean" &&
		Array.isArray(report.origins) &&
		[report.ledger, report.inbound, report.monitors].every(isObject) &&
		Array.isArray(report.openGates)
	);
}

function isStatusResponse(value: unknown): value is { ok: true; status: StatusReport } {
	if (typeof value !== "object" || value === null) return false;
	const res = value as { ok?: unknown; status?: unknown };
	return res.ok === true && isStatusReport(res.status);
}

/** `jabbu-pocket status [--json]`: the running daemon's report, or the database's when no daemon answers. */
export async function statusCommand(
	args: string[],
	homeDir: string,
	deps: Pick<GatesCommandDeps, "hostLoad" | "statfs"> & { ipcTimeoutMs?: number } = {},
): Promise<number> {
	const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
	const socketPath = join(homeDir, "jabbu.sock");
	// No daemon answering: fall back to the database file. A timeout is not "down": the socket connected but no answer came.
	// Test seam: `ipcTimeoutMs` (see `testStatusIpc`) lets a test of the silent-daemon path skip the real 10 s.
	const timeoutMs = deps.ipcTimeoutMs ?? 10_000;
	const response = await callDaemon(socketPath, { op: "status" }, timeoutMs).catch((error) => {
		// A bad reply means the daemon answered with garbage, not that it was slow; the timeout keeps its pinned wording.
		if (error instanceof IpcNoResponse)
			process.stderr.write(
				`status: ${error instanceof IpcBadReply ? "daemon answered, but the reply was not usable JSON" : `daemon did not answer ${error.message.startsWith("ipc timeout after ") ? `within ${timeoutMs / 1000}s` : `(${error.message})`}`}; showing the database${error instanceof IpcBadReply ? "" : ", it may still be running"}\n`,
			);
		return undefined;
	});
	let report = isStatusResponse(response) ? response.status : undefined;
	// A daemon older (or newer) than this checkout may not know the ops this CLI sends; say so before the report.
	const stale = staleDaemonDetail(report?.head, report?.version);
	if (stale !== undefined) process.stderr.write(`status: daemon ${stale} — restart the daemon after pulling\n`);
	// Socket answered with a non-status reply: broken daemon/socket, not down; fall back to DB.
	if (response !== undefined && report === undefined)
		process.stderr.write("status: daemon answered a malformed status report; showing the database instead\n");
	if (!report) {
		const dbPath = join(homeDir, "jabbu.db");
		if (!existsSync(dbPath)) {
			process.stderr.write(
				`status: no daemon at ${escapeControl(socketPath)} and no database at ${escapeControl(dbPath)}\n`,
			);
			// A home before its first boot can still be frozen: the freeze is a file, not a ledger row.
			const { frozen } = frozenField(homeDir);
			if (values.json === true) process.stdout.write(`${JSON.stringify({ frozen })}\n`);
			else if (frozen !== undefined) {
				process.stdout.write(
					`FROZEN · ${frozen.since} · ${frozen.by}${frozen.reason === "" ? "" : ` · ${frozen.reason}`}\n`,
				);
			}
			return 1;
		}
		// The database is the report; a db-only (recovery) home or broken token files must not hide it.
		let config: ReturnType<typeof loadConfigIfPresent>;
		try {
			config = loadConfigIfPresent(homeDir, { checkTokens: false });
		} catch (error) {
			// A broken config.json hides nothing the ledger can say; `doctor` names the same cause.
			process.stderr.write(
				`status: config unreadable, version and gate settings unknown: ${escapeControl(String(error))}\n`,
			);
			config = undefined;
		}
		const ompVersion = config === undefined ? "unknown" : await readVersion([config.ompExecutable, "--version"]);
		const timezone = config?.timezone ?? timezoneOfHome(homeDir);
		report = readStatusFromDb(dbPath, ompVersion, timezone, gateOptionsFromConfig(config), deps.hostLoad, deps.statfs);
	}
	process.stdout.write(`${values.json ? JSON.stringify(report) : renderStatusText(report)}\n`);
	return 0;
}
