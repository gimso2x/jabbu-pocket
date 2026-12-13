import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ROUTINE_CRONS, isRoutineName, ROUTINE_NAMES } from "../config-routines";
import { callDaemon } from "../daemon/ipc";
import { readStampFields } from "../ops/stamp";
import { nextRoutineFire } from "../routines/checks";
import { ROUTINES, type RoutineStage } from "../routines/registry";
import { hostTimezone } from "../time";
import { loadConfigIfPresent } from "./home-config";
import { ROUTINE_USAGE } from "./usage";

/**
 * `jabbu-pocket routine`: `list`는 데몬 없이 설정과 스탬프만 읽고, `run`은 돌고 있는 데몬에 한 번 실행을 맡기며,
 * stage(`collect|check|verify|snapshot`)는 이 프로세스에서 레지스트리 결과를 그대로 보고한다.
 */
export async function routineCommand(
	args: string[],
	homeDir: string,
	deps: { call?: (request: unknown, timeoutMs: number) => Promise<unknown>; now?: () => number } = {},
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		options: { json: { type: "boolean" } },
		allowPositionals: true,
	});
	const [sub, name] = positionals;
	if (sub === "list") return listRoutines(homeDir, values.json === true, (deps.now ?? Date.now)());
	if (sub === "run") return await runRoutine(name, homeDir, deps);
	if (sub !== undefined && isStage(sub)) return stageRoutine(sub, name);
	process.stderr.write(`routine: unknown subcommand: ${sub ?? ""}\n${ROUTINE_USAGE}`);
	return 2;
}

/** One row per built-in routine: on/off, its cron, the next fire only while enabled, and the last run stamp. */
function listRoutines(homeDir: string, json: boolean, now: number): number {
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const timezone = config?.timezone ?? hostTimezone();
	const rows = ROUTINE_NAMES.map((routine) => {
		const cfg = config?.routines?.[routine];
		const enabled = cfg?.enabled === true;
		const next = enabled && cfg ? nextRoutineFire(cfg, timezone, now) : undefined;
		const last = readStampFields(join(homeDir, "routines", `${routine}.stamp`))?.ts.getTime();
		return {
			name: routine,
			enabled,
			cron: cfg?.cron ?? DEFAULT_ROUTINE_CRONS[routine],
			next,
			last,
			implemented: ROUTINES[routine].implemented,
		};
	});
	if (json) {
		const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());
		process.stdout.write(
			`${JSON.stringify({ routines: rows.map((r) => ({ ...r, next: iso(r.next), last: iso(r.last) })) })}\n`,
		);
		return 0;
	}
	for (const r of rows) {
		const next = r.next === undefined ? "-" : new Date(r.next).toISOString();
		const last = r.last === undefined ? "-" : new Date(r.last).toISOString();
		const implemented = r.implemented ? "yes" : "no";
		process.stdout.write(
			`${r.name}\t${r.enabled ? "on" : "off"}\tcron=${r.cron}\tnext=${next}\tlast=${last}\timplemented=${implemented}\n`,
		);
	}
	return 0;
}

/** `routine run <name>`: the daemon owns the model turn; a 30분 timeout covers a slow routine. */
async function runRoutine(
	name: string | undefined,
	homeDir: string,
	deps: { call?: (request: unknown, timeoutMs: number) => Promise<unknown> },
): Promise<number> {
	if (name === undefined || !isRoutineName(name)) {
		process.stderr.write(`routine: unknown routine: ${name ?? ""}\n${ROUTINE_USAGE}`);
		return 2;
	}
	const call =
		deps.call ?? ((request: unknown, timeoutMs: number) => callDaemon(join(homeDir, "jabbu.sock"), request, timeoutMs));
	let response: unknown;
	try {
		response = await call({ op: "routine_run", name }, 30 * 60_000);
	} catch (error) {
		process.stderr.write(`routine: daemon not reachable (${error})\n`);
		return 1;
	}
	const outcome = routineOutcome(response);
	if (outcome === undefined) {
		process.stderr.write("routine: unexpected daemon reply\n");
		return 1;
	}
	(outcome.ok ? process.stdout : process.stderr).write(`${outcome.text}\n`);
	return outcome.ok ? 0 : 1;
}

/** A registry stage in this process: the collected text goes to stdout on success, stderr otherwise. */
function stageRoutine(stage: RoutineStage, name: string | undefined): number {
	if (name === undefined || !isRoutineName(name)) {
		process.stderr.write(`routine: unknown routine: ${name ?? ""}\n${ROUTINE_USAGE}`);
		return 2;
	}
	const result = ROUTINES[name].stage(stage);
	(result.ok ? process.stdout : process.stderr).write(`${result.text}\n`);
	return result.ok ? 0 : 1;
}

const STAGES: readonly RoutineStage[] = ["collect", "check", "verify", "snapshot"];

function isStage(value: string): value is RoutineStage {
	return (STAGES as readonly string[]).includes(value);
}

/** The daemon's `{ ok, text }` reply, or undefined for any other shape. */
function routineOutcome(value: unknown): { ok: boolean; text: string } | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const fields = value as { ok?: unknown; text?: unknown };
	return typeof fields.ok === "boolean" && typeof fields.text === "string"
		? { ok: fields.ok, text: fields.text }
		: undefined;
}
