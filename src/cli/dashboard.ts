import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Server } from "bun";
import { errorMessage } from "../attempt";
import { loadConfig, SETTINGS_ONLY } from "../config";
import { callDaemon } from "../daemon/ipc";
import { readThreadLive } from "../dashboard/agy-conversation";
import { readDiff } from "../dashboard/diff";
import { readMonitorDetail } from "../dashboard/monitor-detail";
import { resolvePeers } from "../dashboard/peers";
import { POLL_SUMMARY_MS, requestLog } from "../dashboard/request-log";
import { startDashboardServer } from "../dashboard/server";
import { hasConfig, snapshotReader } from "../dashboard/snapshot-assembly";
import { readThreadConversation } from "../dashboard/thread-conversation";
import { readJobTraceByName, readTurnTrace } from "../dashboard/trace";
import { realProcessRunner } from "../dispatch/omp";
import { redact } from "../redact";
import { indexEnvSecrets } from "../safety/secret-index";
import { hostTimezone } from "../time";
import { badArguments, command, fail, out, usageError, warn, wholeNumber } from "./command";
import { sourceAgentDir } from "./omp";
import { DASHBOARD_USAGE } from "./usage";

function refuse(message: string): never {
	usageError(`dashboard: ${message}`, DASHBOARD_USAGE);
}

/** `jabbu-pocket dashboard`: separate status server (and web chat API when configured). */
export const dashboardCommand = command(serve, badArguments("dashboard", DASHBOARD_USAGE));

async function serve(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({ args, options: { port: { type: "string" }, bind: { type: "string" } } });
	const badPort = "dashboard: --port must be 1-65535";
	if (values.port !== undefined && values.port.length > 5) usageError(badPort, DASHBOARD_USAGE);
	const flagPort = wholeNumber(values.port, undefined, badPort, 1, 65_535, DASHBOARD_USAGE);
	if (values.bind !== undefined && !["127.0.0.1", "::1"].includes(values.bind))
		refuse("--bind must be 127.0.0.1 or ::1");

	const config = hasConfig(homeDir) ? loadConfig(homeDir, SETTINGS_ONLY) : undefined;
	const port = flagPort ?? config?.dashboard?.port;
	if (port === undefined) refuse("no port: pass --port or set config dashboard.port");
	const hostname = values.bind ?? config?.dashboard?.bind ?? "127.0.0.1";
	// Value masking like the daemon's, minus the token files this process does not read.
	indexEnvSecrets(process.env);

	const now = () => Date.now();
	const timezone = config?.timezone ?? hostTimezone();
	const requests = requestLog((line) => process.stderr.write(line), now);
	const sessionWhere = () => ({
		userHome: process.env.HOME ?? homedir(),
		sessionsRoot: join(sourceAgentDir(process.env), "sessions"),
	});
	const snapshot = snapshotReader({
		homeDir,
		config,
		now,
		callDaemon,
		run: realProcessRunner,
		usageLimits: true,
	});

	let server: Server<undefined>;
	const peers = () => resolvePeers(config?.dashboard, timezone);
	try {
		server = startDashboardServer({
			port,
			hostname,
			allowedHosts: config?.dashboard?.allowedHosts,
			snapshot,
			trace: (inboundId) => readTurnTrace(homeDir, inboundId, now()),
			jobTrace: (name) =>
				readJobTraceByName(homeDir, name, {
					...sessionWhere(),
					now: now(),
					timezone,
				}),
			conversation: (origin, before) => readThreadConversation(homeDir, origin, before, { peers: peers() }),
			// The daemon's procedure file roots (MonitorScheduler in daemon.ts).
			monitorDetail: (id) =>
				readMonitorDetail(
					homeDir,
					{
						workspaceDir: config?.workspaceDir,
						scriptsRoot: join(homeDir, "scripts"),
						timezone,
					},
					id,
					peers(),
				),
			diff: (subject) => readDiff(homeDir, subject),
			// 800 ms bound: a wedged daemon must not hold a read past the next tick (callDaemon defaults to 120 s).
			live: (origin) => readThreadLive(homeDir, origin, callDaemon, peers()),
			onError: (error) => warn(`dashboard snapshot_failed: ${redact(errorMessage(error))}`),
			onRequest: (kind, view) => requests.heard(kind, view),
		});
	} catch (error) {
		fail(`dashboard: cannot listen on ${hostname}:${port}: ${String(error)}`);
	}
	const host = hostname.includes(":") ? `[${hostname}]` : hostname;
	out(`dashboard listening url=http://${host}:${server.port}/`);

	const pollTimer = setInterval(() => requests.flush(), POLL_SUMMARY_MS).unref();

	const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
	process.once("SIGTERM", () => stop());
	process.once("SIGINT", () => stop());
	await stopped;
	clearInterval(pollTimer);
	requests.flush();
	server.stop(true);
	return 0;
}
