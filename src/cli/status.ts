import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { attempt } from "../attempt";
import { timezoneOfHome } from "../config";
import { callDaemon, IpcBadReply } from "../daemon/ipc";
import { staleDaemonDetail } from "../daemon/package-version";
import { renderStatusText } from "../daemon/status-render";
import { escapeControl } from "../escape-control";
import { IpcNoResponse } from "../ipc-errors";
import { isRecord } from "../omp/type-guards";
import { gateOptionsFromConfig } from "../ops/gates";
import { readVersion } from "../ops/read-version";
import { frozenField, readStatusFromDb, type StatusReport } from "../ops/status";
import { command, out, warn } from "./command";
import type { GatesCommandDeps } from "./gates";
import { loadConfigIfPresent } from "./home-config";

/** The fields `renderStatusText` and `--json` readers rely on; a reply without them is not a status report. */
const isStatusReport = (value: unknown): value is StatusReport =>
	isRecord(value) &&
	typeof value.ompVersion === "string" &&
	typeof value.timezone === "string" &&
	typeof value.daemonRunning === "boolean" &&
	Array.isArray(value.origins) &&
	[value.ledger, value.inbound, value.monitors].every(isRecord) &&
	Array.isArray(value.openGates);

/** Why a daemon that took the question gave no usable answer; the database is shown instead. */
function noAnswer(error: IpcNoResponse, timeoutMs: number): string {
	// A bad reply means the daemon answered with garbage, not that it was slow; the timeout keeps its pinned wording.
	if (error instanceof IpcBadReply) return "daemon answered, but the reply was not usable JSON; showing the database";
	const late = error.message.startsWith("ipc timeout after ");
	const why = late ? `within ${timeoutMs / 1000}s` : `(${error.message})`;
	return `daemon did not answer ${why}; showing the database, it may still be running`;
}

type StatusDeps = Pick<GatesCommandDeps, "hostLoad" | "statfs"> & { ipcTimeoutMs?: number };

/** `jabbu-pocket status [--json]`: the running daemon's report, or the database's when no daemon answers. */
export const statusCommand = command(async (args: string[], homeDir: string, deps: StatusDeps = {}) => {
	const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
	const socketPath = join(homeDir, "jabbu.sock");
	// No daemon answering: fall back to the database file. A timeout is not "down": the socket connected but no answer came.
	// Test seam: `ipcTimeoutMs` (see `testStatusIpc`) lets a test of the silent-daemon path skip the real 10 s.
	const timeoutMs = deps.ipcTimeoutMs ?? 10_000;
	const response = await callDaemon(socketPath, { op: "status" }, timeoutMs).catch((error) => {
		if (error instanceof IpcNoResponse) warn(`status: ${noAnswer(error, timeoutMs)}`);
		return undefined;
	});
	const status = isRecord(response) && response.ok === true ? response.status : undefined;
	let report = isStatusReport(status) ? status : undefined;
	// A daemon older (or newer) than this checkout may not know the ops this CLI sends; say so before the report.
	const stale = staleDaemonDetail(report?.head, report?.version);
	if (stale !== undefined) warn(`status: daemon ${stale} — restart the daemon after pulling`);
	// Socket answered with a non-status reply: broken daemon/socket, not down; fall back to DB.
	if (response !== undefined && report === undefined)
		warn("status: daemon answered a malformed status report; showing the database instead");
	if (!report) {
		const dbPath = join(homeDir, "jabbu.db");
		if (!existsSync(dbPath)) {
			warn(`status: no daemon at ${escapeControl(socketPath)} and no database at ${escapeControl(dbPath)}`);
			// A home before its first boot can still be frozen: the freeze is a file, not a ledger row.
			const { frozen } = frozenField(homeDir);
			if (values.json === true) out(JSON.stringify({ frozen }));
			else if (frozen !== undefined)
				out(["FROZEN", frozen.since, frozen.by, ...(frozen.reason === "" ? [] : [frozen.reason])].join(" · "));
			return 1;
		}
		// The database is the report; a db-only (recovery) home or broken token files must not hide it.
		const config = attempt(
			() => loadConfigIfPresent(homeDir),
			(error) => {
				// A broken config.json hides nothing the ledger can say; `doctor` names the same cause.
				warn(`status: config unreadable, version and gate settings unknown: ${escapeControl(String(error))}`);
				return undefined;
			},
		);
		const ompVersion = config === undefined ? "unknown" : await readVersion([config.ompExecutable, "--version"]);
		const timezone = config?.timezone ?? timezoneOfHome(homeDir);
		report = readStatusFromDb(dbPath, ompVersion, timezone, gateOptionsFromConfig(config), deps.hostLoad, deps.statfs);
	}
	out(values.json ? JSON.stringify(report) : renderStatusText(report));
	return 0;
});
