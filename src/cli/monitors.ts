import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { attempt, errorMessage } from "../attempt";
import { oneLine } from "../channel/text";
import { loadConfig, SETTINGS_ONLY } from "../config";
import {
	describeMonitorTrigger,
	type MonitorLedger,
	type MonitorRow,
	monitorOptionSuffixes,
	nextFireOf,
	specBaseOfRow,
	specOfRow,
} from "../monitors/ledger";
import { maskCheckErrorMessage } from "../monitors/monitor-text";
import { runScript } from "../monitors/script";
import { MonitorSpecError, mergeMonitorSpec, parseMonitorSpec } from "../monitors/spec";
import { readFreeze } from "../ops/freeze";
import { formatLocal, hostTimezone } from "../time";
import { command, fail, out, unreadableDatabase, usageError, verbOf } from "./command";
import { monitorsLedger } from "./monitors-ledger";
import { MONITORS_USAGE } from "./usage";

type Schedule = { effectiveTimezone: string; nextFireAt: string | null };

/** One `monitors` run: what the verb was given, and the ledger, opened when the verb first asks for it. */
interface Run {
	homeDir: string;
	ctx: { scriptsRoot: string; workspaceDir: string; defaultTimezone: string };
	ledger: () => MonitorLedger;
	/** The monitor the positional argument names. */
	target: () => MonitorRow;
	/** The spec object of `--json`. */
	spec: () => unknown;
	/** `list --json`. */
	listJson: boolean;
}

const print = (value: unknown): void => out(JSON.stringify(value));

function scheduleOf(row: MonitorRow, timezone: string): Schedule {
	const next = nextFireOf(row);
	return {
		effectiveTimezone: row.trigger.kind === "cron" ? row.trigger.timezone : timezone,
		nextFireAt: next === null ? null : new Date(next).toISOString(),
	};
}

const printMonitor = (row: MonitorRow, { ctx }: Run): void =>
	print({ monitor: row, schedule: scheduleOf(row, ctx.defaultTimezone) });

function describe(row: MonitorRow, { nextFireAt, effectiveTimezone: zone }: Schedule): string {
	const local = (ms: number): string => `${formatLocal(ms, zone)} ${zone}`;
	const next = nextFireAt === null ? "-" : local(Date.parse(nextFireAt));
	// The last script check error, with how many came in a row (cleared by the next good check).
	const checkError =
		row.lastCheckError === null || row.lastCheckErrorAt === null
			? ""
			: `  checkError(x${row.checkErrorStreak})=${oneLine(maskCheckErrorMessage(row.lastCheckError), 120)} @ ${local(row.lastCheckErrorAt)}`;
	// The CLI keeps an `at` trigger's stored ISO string raw and separates fields with two spaces; the trigger text and
	// option suffixes come from the shared ledger helpers (the host tool uses the same rules with its own parameters).
	return `${row.id}  ${row.enabled ? "on " : "off"}  ${row.name}  [${describeMonitorTrigger(row, (at) => at)}]  overlap=${row.overlap}${monitorOptionSuffixes(row, "  ")}${row.deliver === "verbatim" ? "  deliver=verbatim" : ""}  next=${next}${checkError}`;
}

const VERBS: Record<string, (run: Run) => number | undefined | Promise<number>> = {
	add(run) {
		const spec = parseMonitorSpec(run.spec(), run.ctx);
		printMonitor(run.ledger().addMonitor(spec), run);
		return 0;
	},
	list({ ledger, ctx, listJson }) {
		const monitors = ledger().listMonitors();
		const scheduled = monitors.map((row) => [row, scheduleOf(row, ctx.defaultTimezone)] as const);
		if (listJson) print({ monitors, schedules: Object.fromEntries(scheduled.map(([row, at]) => [row.id, at])) });
		else out(scheduled.map(([row, at]) => describe(row, at)).join("\n") || "no monitors");
		return 0;
	},
	show(run) {
		printMonitor(run.target(), run);
		return 0;
	},
	update(run) {
		const row = run.target();
		const base = row.trigger.kind === "unsupported" ? specBaseOfRow(row) : specOfRow(row);
		const next = mergeMonitorSpec({ ...base, deliver: row.deliver }, run.spec(), run.ctx);
		printMonitor(run.ledger().updateMonitor(row.id, next), run);
		return 0;
	},
	remove({ ledger, target }) {
		const { id } = target();
		print({ removed: ledger().removeMonitor(id), id });
		return 0;
	},
	test: fireNow,
};

async function fireNow({ homeDir, ctx, ledger, target }: Run): Promise<number> {
	const row = target();
	// A removed trigger kind (watcher/webhook) never fires; a manual fire would queue an event for nothing.
	if (row.trigger.kind === "unsupported") fail(`monitors test: ${row.name}: 지원하지 않는 트리거라 실행할 수 없습니다`);
	// Read when the event is made: a script can run long enough for a freeze to start or end.
	const isFrozen = () => readFreeze(homeDir) !== undefined;
	// While frozen the daemon skips this event instead of prompting it; say so (the exit code stays 0).
	const fired = (event: { eventId: number; stage: string }, frozen: boolean): number => {
		print({ fired: true, eventId: event.eventId, stage: event.stage, frozen: frozen || undefined });
		return 0;
	};
	if (row.trigger.kind !== "script") {
		const frozen = isFrozen();
		return fired(ledger().admitManual(row.id), frozen);
	}
	const result = await runScript(row.trigger.command, {
		scriptsRoot: ctx.scriptsRoot,
		cwd: ctx.workspaceDir,
		monitorId: row.id,
		homeDir,
	});
	const unmet = !result.fired && result.exitCode !== null && !result.timedOut && result.error === undefined;
	const frozen = isFrozen();
	// A check that could not decide (timeout, spawn failure) changes nothing in the ledger.
	const recorded =
		result.fired || unmet
			? ledger().recordManualCheck({
					ran: row,
					outcome: unmet ? "unmet" : "met",
					payload: result.stdout,
					hash: result.outputHash,
					unseen: result.wakeOff ? "wake_gate" : frozen ? "frozen" : undefined,
				})
			: undefined;
	if (recorded?.status === "changed") {
		print({ fired: false, dropped: "monitor_changed" });
		return 1;
	}
	if (!result.fired) {
		const { exitCode, timedOut, error, stderr } = result;
		print({ fired: false, exitCode, timedOut, error: error || undefined, stderr: stderr || undefined });
		return 1;
	}
	if (recorded?.status === "admitted") return fired(recorded.event, frozen);
	// The scheduler drops a check whose last stdout line is the wake gate; a manual fire follows the same rule.
	print({ fired: false, suppressed: "wake_gate" });
	return 0;
}

/** `jabbu-pocket monitors ...` against the ledger file directly; the running daemon picks changes up on its next sweep. */
export const monitorsCommand = command(async (args: string[], homeDir: string) => {
	const [sub = "", ...rest] = args;
	const verb = verbOf("monitors", VERBS, args[0], MONITORS_USAGE, "<subcommand>");
	const name = `monitors ${sub}`;
	// The config the checks validate against; a home without a usable config (missing, broken, wrong
	// permissions) has none and the ledger commands still work there.
	const config = attempt(
		() => loadConfig(homeDir, SETTINGS_ONLY),
		() => undefined,
	);
	// The ledger file is created on open, which fails with a raw SQLite error when the directory is not there.
	if (!existsSync(homeDir)) fail("monitors: home not initialized");
	// `list --json` is a flag, every other subcommand takes the JSON text; a `--json=<v>` spelling would fall into the string option and silently print text, so read it here first.
	const isJson = (arg: string): boolean => sub === "list" && (arg === "--json" || arg.startsWith("--json="));
	const jsonArg = rest.find(isJson);
	if (jsonArg !== undefined && !["--json", "--json=true", "--json=false"].includes(jsonArg))
		usageError(`monitors list: --json must be true or false, got ${jsonArg}`);
	const { values, positionals } = parseArgs({
		args: rest.filter((arg) => !isJson(arg)),
		allowPositionals: true,
		options: { json: { type: "string" } },
	});
	if (positionals.length > (sub === "add" || sub === "list" ? 0 : 1)) usageError(`${name}: too many arguments`);
	let opened: MonitorLedger | undefined;
	const ledger = () => (opened ??= monitorsLedger(sub, homeDir));
	try {
		return await verb({
			homeDir,
			ctx: {
				scriptsRoot: join(homeDir, "scripts"),
				// `test` runs checks where the sweep does (cwd = config.workspaceDir); a home without a usable config uses the home.
				workspaceDir: config?.workspaceDir ?? homeDir,
				// A home without a usable config takes the zone a config without `timezone` gets.
				defaultTimezone: config?.timezone ?? hostTimezone(),
			},
			ledger,
			target() {
				const book = ledger();
				if (positionals[0] === undefined) throw new MonitorSpecError("monitor id or name required");
				const row = book.getMonitor(positionals[0]);
				if (!row) throw new MonitorSpecError(`monitor not found: ${positionals[0]}`);
				return row;
			},
			spec() {
				const { json } = values;
				if (json === undefined) throw new MonitorSpecError(`${name} needs --json <object>`);
				return attempt(
					() => JSON.parse(json) as unknown,
					(error) => {
						throw new MonitorSpecError(`--json is not valid JSON: ${errorMessage(error)}`);
					},
				);
			},
			listJson: jsonArg === "--json" || jsonArg === "--json=true",
		});
	} catch (error) {
		if (error instanceof MonitorSpecError) fail(`${name}: ${error.message}`);
		// A corrupt jabbu.db throws a raw SQLiteError from the ledger open; name the file (r26 F7).
		throw unreadableDatabase(name)(error) ?? error;
	} finally {
		opened?.close();
	}
});
