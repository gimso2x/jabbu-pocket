import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { oneLine } from "../channel/text";
import { type JabbuConfig, loadConfig } from "../config";
import {
	describeMonitorTrigger,
	type MonitorLedger,
	type MonitorRow,
	monitorOptionSuffixes,
	nextFireOf,
} from "../monitors/ledger";
import { PortableApplyError, type PortableContext, specBaseOfRow, specOfRow } from "../monitors/portable";
import { PortableUsageError } from "../monitors/portable-files";
import { runScript } from "../monitors/script";
import { MonitorSpecError, mergeMonitorSpec, parseMonitorSpec } from "../monitors/spec";
import { readFreeze } from "../ops/freeze";
import { formatLocal, hostTimezone } from "../time";
import { reportUnreadableDatabase } from "./db-error";
import { applyPortableMonitors, exportPortableMonitors, monitorsLedger } from "./monitors-ledger";

export const MONITORS_USAGE = `  monitors add --json <spec>     create a monitor ({name, trigger (cron|at|script; a cron with command [+timeoutMs] runs that script per slot and needs deliver "verbatim"), instruction, overlap?, enabled?, channel?, copyChannel?, model?, thinking?, deliver?, procedureFiles? (<=5 files in the workspace or scripts dir, re-read on every fire)}
  monitors list [--json]         monitors with effective time zone and next fire
  monitors update <id|name> --json <patch>   change fields (a new trigger restarts its schedule)
  monitors show <id|name>        one monitor as JSON
  monitors remove <id|name>      delete a monitor with its slots and events
  monitors test <id|name>        fire once now (a script monitor runs its check first)
  monitors export --dir <d> [--with-files]   write one portable <name>.json per monitor (paths as @SCRIPTS@/ and @WORKSPACE@/, no ids) and delete stale *.json there; --with-files also copies the referenced scripts and procedure files to <d>/files/
  monitors apply --dir <d> [--prune] [--dry-run]   add or update monitors from <d>/*.json by name (equal ones untouched); --prune removes monitors without a file; any invalid file changes nothing (exit 2)
`;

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
			: `  checkError(x${row.checkErrorStreak})=${oneLine(row.lastCheckError, 120)} @ ${formatLocal(row.lastCheckErrorAt, schedule.effectiveTimezone)} ${schedule.effectiveTimezone}`;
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
		return loadConfig(homeDir);
	} catch {
		return undefined;
	}
}

/** `monitors export|apply`: portable monitor files for an instance repository. Usage errors and invalid files exit 2. */
function portableCommand(sub: "export" | "apply", args: string[], homeDir: string, ctx: PortableContext): number {
	let values: { dir?: string; "with-files"?: boolean; prune?: boolean; "dry-run"?: boolean };
	try {
		({ values } = parseArgs({
			args,
			options:
				sub === "export"
					? { dir: { type: "string" }, "with-files": { type: "boolean" } }
					: { dir: { type: "string" }, prune: { type: "boolean" }, "dry-run": { type: "boolean" } },
		}));
	} catch (error) {
		process.stderr.write(
			`monitors ${sub}: ${error instanceof Error ? error.message : String(error)}\n${MONITORS_USAGE}`,
		);
		return 2;
	}
	if (values.dir === undefined || values.dir === "") {
		process.stderr.write(`monitors ${sub}: --dir <dir> is required\n${MONITORS_USAGE}`);
		return 2;
	}
	const dir = resolve(values.dir);
	try {
		if (sub === "export") {
			const result = exportPortableMonitors(dir, homeDir, ctx, { withFiles: values["with-files"] === true });
			for (const warning of result.warnings) process.stderr.write(`monitors export: warning: ${warning}\n`);
			const failed = result.failed > 0 ? ` failed=${result.failed}` : "";
			process.stdout.write(`exported=${result.written} removed=${result.removed}${failed}\n`);
			return result.failed > 0 ? 1 : 0;
		}
		const result = applyPortableMonitors(dir, homeDir, ctx, {
			prune: values.prune === true,
			dryRun: values["dry-run"] === true,
		});
		for (const warning of result.warnings) process.stderr.write(`monitors apply: warning: ${warning}\n`);
		process.stdout.write(
			`added=${result.added} updated=${result.updated} unchanged=${result.unchanged} removed=${result.removed}\n`,
		);
		return 0;
	} catch (error) {
		// A corrupt jabbu.db throws a raw SQLiteError from the ledger open; name the file (r26 F7).
		if (reportUnreadableDatabase(error, `monitors ${sub}`)) return 1;
		if (error instanceof PortableUsageError) {
			process.stderr.write(`monitors ${sub}: ${error.message}\n`);
			return 2;
		}
		if (!(error instanceof PortableApplyError)) throw error;
		for (const problem of error.problems) process.stderr.write(`monitors apply: ${problem}\n`);
		process.stderr.write(`monitors apply: ${error.message}; nothing was changed\n`);
		return 2;
	}
}

/** `jabbu-pocket monitors ...` against the ledger file directly; the running daemon picks changes up on its next sweep. */
export async function monitorsCommand(args: string[], homeDir: string): Promise<number> {
	const [sub, ...rest] = args;
	const scriptsRoot = join(homeDir, "scripts");
	const config = configOf(homeDir);
	// The sweep runs script checks with cwd = config.workspaceDir (monitors/scheduler.ts); `test` must verify the same
	// conditions, so a home without a usable config falls back to the home itself.
	const workspaceDir = config?.workspaceDir ?? homeDir;
	const ctx = {
		scriptsRoot,
		workspaceDir,
		// A home without a usable config takes the zone a config without `timezone` gets.
		defaultTimezone: config?.timezone ?? hostTimezone(),
	};
	if (!["export", "apply", "add", "list", "show", "update", "remove", "test"].includes(sub ?? "")) {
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
	if (sub === "export" || sub === "apply") {
		// Without the config there is no workspace to anchor `@WORKSPACE@` to; the home itself would put `secrets/` under it.
		if (config === undefined) {
			process.stderr.write(`monitors ${sub}: config.json을 읽지 못했습니다 — 설정을 고친 뒤 다시 실행하세요\n`);
			return 2;
		}
		return portableCommand(sub, rest, homeDir, ctx);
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
			const current = {
				...(row.trigger.kind === "unsupported" ? specBaseOfRow(row) : specOfRow(row)),
				deliver: row.deliver,
			};
			const next = mergeMonitorSpec(current, parseJson(values.json, "monitors update"), ctx);
			const updated = ledger.updateMonitor(row.id, next);
			out({ monitor: updated, schedule: scheduleOf(updated, ctx.defaultTimezone) });
			return 0;
		}
		if (sub === "remove") {
			out({ removed: ledger.removeMonitor(row.id), id: row.id });
			return 0;
		}
		let payload: string | undefined;
		if (row.trigger.kind === "script") {
			const result = await runScript(row.trigger.command, {
				scriptsRoot,
				cwd: workspaceDir,
				monitorId: row.id,
				homeDir,
			});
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
			if (result.wakeOff) {
				out({ fired: false, suppressed: "wake_gate" });
				return 0;
			}
			payload = result.stdout;
		}
		const event = ledger.admitManual(row.id, payload);
		// While frozen the daemon skips this event instead of prompting it; say so (the exit code stays 0).
		out({
			fired: true,
			eventId: event.eventId,
			stage: event.stage,
			...(readFreeze(homeDir) === undefined ? {} : { frozen: true }),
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
