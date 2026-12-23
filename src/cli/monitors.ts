import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { oneLine } from "../channel/text";
import { type JabbuConfig, loadConfig, SETTINGS_ONLY } from "../config";
import {
	describeMonitorTrigger,
	type MonitorEventRow,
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
import { reportUnreadableDatabase } from "./db-error";
import { monitorsLedger } from "./monitors-ledger";
import { MONITORS_USAGE } from "./usage";

type Schedule = { effectiveTimezone: string; nextFireAt: string | null };

function scheduleOf(row: MonitorRow, timezone: string): Schedule {
	const next = nextFireOf(row);
	return {
		effectiveTimezone: row.trigger.kind === "cron" ? row.trigger.timezone : timezone,
		nextFireAt: next === null ? null : new Date(next).toISOString(),
	};
}

function parseJson(text: string | undefined, what: string): unknown {
	if (text === undefined) throw new MonitorSpecError(`${what} needs --json <object>`);
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new MonitorSpecError(`--json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function describe(row: MonitorRow, schedule: Schedule): string {
	const next =
		schedule.nextFireAt === null
			? "-"
			: `${formatLocal(Date.parse(schedule.nextFireAt), schedule.effectiveTimezone)} ${schedule.effectiveTimezone}`;
	// The last script check error, with how many came in a row (cleared by the next good check).
	const checkError =
		row.lastCheckError === null || row.lastCheckErrorAt === null
			? ""
			: `  checkError(x${row.checkErrorStreak})=${oneLine(maskCheckErrorMessage(row.lastCheckError), 120)} @ ${formatLocal(row.lastCheckErrorAt, schedule.effectiveTimezone)} ${schedule.effectiveTimezone}`;
	// The CLI keeps an `at` trigger's stored ISO string raw and separates fields with two spaces; the trigger text and
	// option suffixes come from the shared ledger helpers (the host tool uses the same rules with its own parameters).
	return `${row.id}  ${row.enabled ? "on " : "off"}  ${row.name}  [${describeMonitorTrigger(row, (at) => at)}]  overlap=${row.overlap}${monitorOptionSuffixes(row, "  ")}${row.deliver === "verbatim" ? "  deliver=verbatim" : ""}  next=${next}${checkError}`;
}

function need(ledger: MonitorLedger, idOrName: string | undefined): MonitorRow {
	if (idOrName === undefined) throw new MonitorSpecError("monitor id or name required");
	const row = ledger.getMonitor(idOrName);
	if (!row) throw new MonitorSpecError(`monitor not found: ${idOrName}`);
	return row;
}

/** The config the checks below validate against; a home without a usable config (missing, broken, wrong
 * permissions) has none and the ledger commands still work there. */
function configOf(homeDir: string): JabbuConfig | undefined {
	try {
		return loadConfig(homeDir, SETTINGS_ONLY);
	} catch {
		return undefined;
	}
}

/** `jabbu-pocket monitors ...` against the ledger file directly; the running daemon picks changes up on its next sweep. */
export async function monitorsCommand(args: string[], homeDir: string): Promise<number> {
	const [sub, ...rest] = args;
	const scriptsRoot = join(homeDir, "scripts");
	const config = configOf(homeDir);
	// `test` runs checks where the sweep does (cwd = config.workspaceDir); a home without a usable config uses the home.
	const workspaceDir = config?.workspaceDir ?? homeDir;
	const ctx = {
		scriptsRoot,
		workspaceDir,
		// A home without a usable config takes the zone a config without `timezone` gets.
		defaultTimezone: config?.timezone ?? hostTimezone(),
	};
	if (!["add", "list", "show", "update", "remove", "test"].includes(sub ?? "")) {
		// No subcommand is a usage error; an unknown one is a one-line usage error like every other command.
		process.stderr.write(
			sub === undefined
				? `usage: jabbu-pocket monitors <subcommand>\n${MONITORS_USAGE}`
				: `monitors: unknown subcommand ${sub} (jabbu-pocket --help)\n`,
		);
		return 2;
	}
	// The ledger file is created on open, which fails with a raw SQLite error when the directory is not there.
	if (!existsSync(homeDir)) {
		process.stderr.write("monitors: home not initialized\n");
		return 1;
	}
	// `list --json` is a flag, every other subcommand takes the JSON text; a `--json=<v>` spelling would fall into the string option and silently print text, so read it here first.
	const jsonArg = sub === "list" ? rest.find((arg) => arg === "--json" || arg.startsWith("--json=")) : undefined;
	if (jsonArg !== undefined && !["--json", "--json=true", "--json=false"].includes(jsonArg)) {
		process.stderr.write(`monitors list: --json must be true or false, got ${jsonArg}\n`);
		return 2;
	}
	const listJson = jsonArg === "--json" || jsonArg === "--json=true";
	const { values, positionals } = parseArgs({
		args: sub === "list" ? rest.filter((arg) => arg !== "--json" && !arg.startsWith("--json=")) : rest,
		allowPositionals: true,
		options: { json: { type: "string" } },
	});
	if (positionals.length > (sub === "add" || sub === "list" ? 0 : 1)) {
		process.stderr.write(`monitors ${sub}: too many arguments\n`);
		return 2;
	}
	let ledger: MonitorLedger | undefined;
	try {
		const addSpec = sub === "add" ? parseMonitorSpec(parseJson(values.json, "monitors add"), ctx) : undefined;
		ledger = monitorsLedger(sub ?? "", homeDir);
		const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
		if (addSpec !== undefined) {
			const row = ledger.addMonitor(addSpec);
			out({ monitor: row, schedule: scheduleOf(row, ctx.defaultTimezone) });
			return 0;
		}
		if (sub === "list") {
			const monitors = ledger.listMonitors();
			const schedules = Object.fromEntries(monitors.map((row) => [row.id, scheduleOf(row, ctx.defaultTimezone)]));
			if (listJson) out({ monitors: monitors, schedules });
			else if (monitors.length === 0) process.stdout.write("no monitors\n");
			else for (const row of monitors) process.stdout.write(`${describe(row, schedules[row.id] as Schedule)}\n`);
			return 0;
		}
		const row = need(ledger, positionals[0]);
		if (sub === "show") {
			out({ monitor: row, schedule: scheduleOf(row, ctx.defaultTimezone) });
			return 0;
		}
		if (sub === "update") {
			const base = row.trigger.kind === "unsupported" ? specBaseOfRow(row) : specOfRow(row);
			const current = { ...base, deliver: row.deliver };
			const next = mergeMonitorSpec(current, parseJson(values.json, "monitors update"), ctx);
			const updated = ledger.updateMonitor(row.id, next);
			out({ monitor: updated, schedule: scheduleOf(updated, ctx.defaultTimezone) });
			return 0;
		}
		if (sub === "remove") {
			out({ removed: ledger.removeMonitor(row.id), id: row.id });
			return 0;
		}
		// A removed trigger kind (watcher/webhook) never fires; a manual fire would queue an event for nothing.
		if (row.trigger.kind === "unsupported") {
			process.stderr.write(`monitors test: ${row.name}: 지원하지 않는 트리거라 실행할 수 없습니다\n`);
			return 1;
		}
		// Read when the event is made: a script can run long enough for a freeze to start or end.
		const isFrozen = () => readFreeze(homeDir) !== undefined;
		let frozen: boolean;
		let event: MonitorEventRow;
		if (row.trigger.kind === "script") {
			const result = await runScript(row.trigger.command, {
				scriptsRoot,
				cwd: workspaceDir,
				monitorId: row.id,
				homeDir,
			});
			const unmet = !result.fired && result.exitCode !== null && !result.timedOut && result.error === undefined;
			frozen = isFrozen();
			// A check that could not decide (timeout, spawn failure) changes nothing in the ledger.
			const recorded =
				result.fired || unmet
					? ledger.recordManualCheck({
							ran: row,
							outcome: unmet ? "unmet" : "met",
							payload: result.stdout,
							hash: result.outputHash,
							unseen: result.wakeOff ? "wake_gate" : frozen ? "frozen" : undefined,
						})
					: undefined;
			if (recorded?.status === "changed") {
				out({ fired: false, dropped: "monitor_changed" });
				return 1;
			}
			if (!result.fired) {
				out({
					fired: false,
					exitCode: result.exitCode,
					timedOut: result.timedOut,
					...(result.error ? { error: result.error } : {}),
					...(result.stderr ? { stderr: result.stderr } : {}),
				});
				return 1;
			}
			// The scheduler drops a check whose last stdout line is the wake gate; a manual fire follows the same rule.
			if (recorded?.status !== "admitted") {
				out({ fired: false, suppressed: "wake_gate" });
				return 0;
			}
			event = recorded.event;
		} else {
			frozen = isFrozen();
			event = ledger.admitManual(row.id);
		}
		// While frozen the daemon skips this event instead of prompting it; say so (the exit code stays 0).
		out({
			fired: true,
			eventId: event.eventId,
			stage: event.stage,
			...(frozen ? { frozen: true } : {}),
		});
		return 0;
	} catch (error) {
		// A corrupt jabbu.db throws a raw SQLiteError from the ledger open; name the file (r26 F7).
		if (reportUnreadableDatabase(error, `monitors ${sub}`)) return 1;
		if (!(error instanceof MonitorSpecError)) throw error;
		process.stderr.write(`monitors ${sub}: ${error.message}\n`);
		return 1;
	} finally {
		ledger?.close();
	}
}
