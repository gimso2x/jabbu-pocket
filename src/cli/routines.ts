import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_ROUTINE_CRONS, isRoutineName, ROUTINE_NAMES, type RoutineConfig } from "../config-routines";
import { callDaemon } from "../daemon/ipc";
import { readStampFields } from "../ops/stamp";
import { nextRoutineFire } from "../routines/checks";
import {
	type CorrectionLedgerOptions,
	correctionAdd,
	type LedgerResult,
	ledgerReport,
	ledgerValidate,
	ruleAdd,
} from "../routines/correction-ledger";
import { ROUTINES, type RoutineStage, routineContext } from "../routines/registry";
import { hostTimezone } from "../time";
import { loadConfigIfPresent } from "./home-config";
import { ROUTINE_USAGE } from "./usage";

/**
 * `jabbu-pocket routine`: `list`는 데몬 없이 설정과 스탬프만 읽고, `run`은 돌고 있는 데몬에 한 번 실행을 맡기며,
 * stage(`collect|check|verify|snapshot`)와 `corrections`는 이 프로세스에서 config.json·플래그로 컨텍스트를 만들어
 * 레지스트리·교정 장부 결과를 그대로 보고한다. 같은 이름의 플래그가 있으면 설정값을 덮어쓴다.
 */
export async function routineCommand(
	args: string[],
	homeDir: string,
	deps: { call?: (request: unknown, timeoutMs: number) => Promise<unknown>; now?: () => number } = {},
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			json: { type: "boolean" },
			hours: { type: "string" },
			"after-id": { type: "string" },
			"max-bytes": { type: "string" },
			"max-decisions": { type: "string" },
			id: { type: "string" },
			text: { type: "string" },
			source: { type: "string" },
			"inbound-id": { type: "string" },
			rule: { type: "string" },
			miss: { type: "string" },
			days: { type: "string" },
			min: { type: "string" },
		},
		allowPositionals: true,
		strict: true,
	});
	const flags = values as RoutineFlags;
	const [sub, name] = positionals;
	if (sub === "list") return listRoutines(homeDir, flags.json === true, (deps.now ?? Date.now)());
	if (sub === "run") return await runRoutine(name, homeDir, deps);
	if (sub === "corrections") return correctionsCommand(positionals.slice(1), homeDir, flags, deps);
	if (sub !== undefined && isStage(sub)) return stageRoutine(sub, name, args, homeDir, flags, deps);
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

/** parseArgs가 받는 플래그. 문자열 플래그는 단계·장부가 정수나 글자로 직접 읽는다. */
type RoutineFlags = {
	json?: boolean | undefined;
	hours?: string | undefined;
	"after-id"?: string | undefined;
	"max-bytes"?: string | undefined;
	"max-decisions"?: string | undefined;
	id?: string | undefined;
	text?: string | undefined;
	source?: string | undefined;
	"inbound-id"?: string | undefined;
	rule?: string | undefined;
	miss?: string | undefined;
	days?: string | undefined;
	min?: string | undefined;
};

/** 레지스트리 단계를 이 프로세스에서 돌린다: 성공한 결과는 stdout, 실패는 stderr로 보낸다. */
function stageRoutine(
	stage: RoutineStage,
	name: string | undefined,
	args: string[],
	homeDir: string,
	flags: RoutineFlags,
	deps: { now?: () => number },
): number {
	if (name === undefined || !isRoutineName(name)) {
		process.stderr.write(`routine: unknown routine: ${name ?? ""}\n${ROUTINE_USAGE}`);
		return 2;
	}
	// 플래그는 config 블록의 같은 키를 덮어쓴다: 정수가 아니면 실행하지 않고 사용법만 알린다.
	const overrides: { hours?: number; maxBytes?: number; maxDecisions?: number } = {};
	const ints = [
		["--hours", flags.hours, "hours"],
		["--max-bytes", flags["max-bytes"], "maxBytes"],
		["--max-decisions", flags["max-decisions"], "maxDecisions"],
	] as const;
	for (const [flag, raw, key] of ints) {
		if (raw === undefined) continue;
		if (!/^\d+$/.test(raw)) {
			process.stderr.write(`routine: invalid ${flag}\n`);
			return 2;
		}
		overrides[key] = Number(raw);
	}
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const base: RoutineConfig = config?.routines?.[name] ?? { enabled: false, cron: DEFAULT_ROUTINE_CRONS[name] };
	const ctx = routineContext(name, {
		homeDir,
		workspaceDir: config?.workspaceDir ?? join(homeDir, "workspace"),
		timezone: config?.timezone ?? hostTimezone(),
		config: { ...base, ...overrides },
		now: (deps.now ?? Date.now)(),
		args: args.slice(args.indexOf(name) + 1),
	});
	const result = ROUTINES[name].stage(stage, ctx);
	(result.ok ? process.stdout : process.stderr).write(`${result.text}\n`);
	return result.ok ? 0 : 1;
}

/** `routine corrections ...`: 규칙 표·기록 줄을 다루고, 돌려받은 줄을 성공이면 stdout·실패면 stderr로 보낸다. */
function correctionsCommand(
	positionals: string[],
	homeDir: string,
	flags: RoutineFlags,
	deps: { now?: () => number },
): number {
	const [sub] = positionals;
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const options: CorrectionLedgerOptions = {
		homeDir,
		workspaceDir: config?.workspaceDir ?? join(homeDir, "workspace"),
		timezone: config?.timezone ?? hostTimezone(),
		now: (deps.now ?? Date.now)(),
	};
	let result: LedgerResult;
	if (sub === "rule-add") {
		result = ruleAdd(options, { id: flags.id ?? "", text: flags.text ?? "", source: flags.source ?? "" });
	} else if (sub === "add") {
		const inboundId = Number(flags["inbound-id"]);
		if (!Number.isInteger(inboundId) || inboundId <= 0) {
			process.stderr.write(`routine: invalid --inbound-id\n${ROUTINE_USAGE}`);
			return 2;
		}
		result = correctionAdd(options, { inboundId, rule: flags.rule ?? "", miss: flags.miss ?? "" });
	} else if (sub === "validate") {
		result = ledgerValidate(options);
	} else if (sub === "report") {
		result = ledgerReport(options, {
			days: Number(flags.days ?? 14),
			min: Number(flags.min ?? 1),
			json: flags.json === true,
		});
	} else {
		process.stderr.write(`routine: unknown corrections subcommand\n${ROUTINE_USAGE}`);
		return 2;
	}
	(result.ok ? process.stdout : process.stderr).write(`${result.messages.join("\n")}\n`);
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
