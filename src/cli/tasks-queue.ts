import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, timezoneOfHome } from "../config";
import { escapeControl } from "../escape-control";
import { openTaskLedger, type TaskLedger } from "../tasks/ledger";
import {
	QUEUE_SOURCES,
	QUEUE_STATUSES,
	type QueueEnqueueInput,
	type QueueEnqueueResult,
	QueueError,
	type QueueRow,
	type QueueSource,
	type QueueStatus,
} from "../tasks/queue";
import { TASKS_USAGE } from "./usage";

const QUEUE_SUBS = ["list", "add", "cancel", "resume"];

const ADD_OPTIONS = {
	origin: { type: "string" },
	spec: { type: "string" },
	task: { type: "string" },
	priority: { type: "string" },
	campaign: { type: "string" },
	dedupe: { type: "string" },
	source: { type: "string" },
	"ttl-hours": { type: "string" },
	host: { type: "string" },
	thread: { type: "string" },
	worker: { type: "string" },
	json: { type: "boolean" },
} as const;

/** What the sub-command parsers hand on: flag values by name and the positional words. */
interface QueueArgs {
	values: Record<string, string | boolean | (string | boolean)[] | undefined>;
	positionals: string[];
}

/** Output lines: user and DB strings are escaped as a whole, then the newline is added, so none can forge a line. */
const OUT = (text: string): void => {
	process.stdout.write(`${escapeControl(text)}\n`);
};
const ERR = (text: string): void => {
	process.stderr.write(`${escapeControl(text)}\n`);
};

/** One `tasks queue list` line. */
function describe(row: QueueRow): string {
	return `${row.queueId}  ${row.status}  ${row.risk}  ${row.title}  [${row.originKey}]  attempts=${row.attempts}/${row.maxAttempts}`;
}

/** `--task` is a file path when a regular file exists there, otherwise the brief text itself. */
function taskTextOf(value: string): string {
	try {
		if (statSync(value).isFile()) return readFileSync(value, "utf8");
	} catch {
		// Not a readable file: the value is the text.
	}
	return value;
}

function enqueueConfigOf(
	homeDir: string,
	host: string | undefined,
): {
	workspaceDir?: string;
	branchRules?: ReturnType<typeof loadConfig>["dispatchHosts"] extends infer D
		? D extends Record<string, { branchRules?: infer B }>
			? B
			: undefined
		: undefined;
	extraDenyCommands?: string[];
	extraForbiddenPaths?: string[];
} {
	if (!existsSync(join(homeDir, "config.json"))) return {};
	const cfg = loadConfig(homeDir, { bootChecks: false });
	const branchRules = host === undefined ? undefined : cfg.dispatchHosts?.[host]?.branchRules;
	return {
		workspaceDir: cfg.workspaceDir,
		...(branchRules === undefined ? {} : { branchRules }),
		...(cfg.hostTools?.extraDenyCommands === undefined ? {} : { extraDenyCommands: cfg.hostTools.extraDenyCommands }),
		...(cfg.hostTools?.extraForbiddenPaths === undefined
			? {}
			: { extraForbiddenPaths: cfg.hostTools.extraForbiddenPaths }),
	};
}

function listCommand(ledger: TaskLedger, status: QueueStatus | "all", json: boolean): number {
	let rows: QueueRow[] = [];
	try {
		rows = ledger.queue.list(status);
	} catch (error) {
		// A ledger written by an older build has no `task_queue` table: that reads as an empty queue.
		if (!(error instanceof Error && /no such table: task_queue/.test(error.message))) throw error;
	}
	if (json) OUT(JSON.stringify({ queue: rows }));
	else if (rows.length === 0) OUT("no queued items");
	else for (const row of rows) OUT(describe(row));
	return 0;
}

function addCommand(ledger: TaskLedger, { values }: QueueArgs, homeDir: string): number {
	const str = (key: string): string | undefined =>
		typeof values[key] === "string" ? (values[key] as string) : undefined;
	const origin = str("origin");
	const specPath = str("spec");
	const task = str("task");
	if (origin === undefined || specPath === undefined || task === undefined) {
		ERR("tasks queue add: --origin, --spec and --task are required");
		return 2;
	}
	const source = str("source") ?? "manual";
	if (!(QUEUE_SOURCES as readonly string[]).includes(source)) {
		ERR(`tasks queue add: --source must be ${QUEUE_SOURCES.join("|")}`);
		return 2;
	}
	const worker = str("worker");
	if (worker !== undefined && worker !== "agy") {
		ERR("tasks queue add: --worker must be agy");
		return 2;
	}
	let rawSpec: unknown;
	try {
		rawSpec = JSON.parse(readFileSync(specPath, "utf8"));
	} catch {
		// The file's text is never echoed: it may hold a secret.
		ERR(`tasks queue add: --spec ${specPath} is not readable JSON`);
		return 2;
	}
	const priority = str("priority");
	const ttlHours = str("ttl-hours");
	const host = str("host");
	const input: QueueEnqueueInput = {
		rawSpec,
		task: taskTextOf(task),
		originKey: origin,
		source: source as QueueSource,
		...(str("thread") !== undefined && { threadRef: str("thread") }),
		...(str("dedupe") !== undefined && { dedupeKey: str("dedupe") }),
		...(priority !== undefined && { priority: Number(priority) }),
		...(str("campaign") !== undefined && { campaignId: str("campaign") }),
		...(ttlHours !== undefined && { ttlHours: Number(ttlHours) }),
		...(host !== undefined && { requestedHost: host }),
		...(worker === "agy" && { workerKind: "agy" as const }),
	};
	let enqueueConfig: ReturnType<typeof enqueueConfigOf>;
	try {
		enqueueConfig = enqueueConfigOf(homeDir, host);
	} catch (error) {
		ERR(`tasks queue add: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	let result: QueueEnqueueResult;
	try {
		result = ledger.queue.enqueue(input, { homeDir, ...enqueueConfig });
	} catch (error) {
		if (!(error instanceof QueueError)) throw error;
		ERR(`tasks queue add: ${error.message}`);
		return 1;
	}
	const row = "row" in result ? result.row : undefined;
	OUT(
		JSON.stringify({
			kind: result.kind,
			...(row && { queueId: row.queueId, status: row.status, risk: row.risk }),
			...((result.kind === "needs_approval" || result.kind === "refused") && { reasons: result.reasons }),
			...(result.kind === "cooldown" && { until: result.until }),
		}),
	);
	if (result.kind === "refused") {
		ERR(`tasks queue add: refused — ${result.reasons.join("; ")}`);
		return 1;
	}
	if (result.kind === "needs_approval") ERR("tasks queue add: 오너 승인 카드로만 승인됩니다(CLI 승인 없음)");
	return 0;
}

/** `jabbu-pocket tasks queue ...`: the backlog queue in the ledger file. There is deliberately no `approve`: a held brief is released by the owner card only. */
export async function tasksQueueCommand(args: string[], homeDir: string): Promise<number> {
	const [sub, ...rest] = args;
	if (rest.includes("--help") || sub === "--help") {
		process.stdout.write(TASKS_USAGE);
		return 0;
	}
	if (!QUEUE_SUBS.includes(sub ?? "")) {
		ERR(`tasks queue: ${sub ?? "(missing)"} — ${QUEUE_SUBS.join("|")}`);
		return 2;
	}
	let parsed: QueueArgs;
	try {
		parsed = parseArgs({
			args: rest,
			allowPositionals: true,
			options:
				sub === "add" ? ADD_OPTIONS : sub === "list" ? { status: { type: "string" }, json: { type: "boolean" } } : {},
		});
	} catch (error) {
		ERR(`tasks queue ${sub}: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
	const { values, positionals } = parsed;
	const status = typeof values.status === "string" ? values.status : "all";
	if (sub === "list" && status !== "all" && !(QUEUE_STATUSES as readonly string[]).includes(status)) {
		ERR(`tasks queue list: --status must be ${[...QUEUE_STATUSES, "all"].join("|")}`);
		return 2;
	}
	const wanted = sub === "cancel" ? 1 : 0;
	if (positionals.length !== wanted) {
		ERR(`tasks queue ${sub}: ${wanted === 1 ? "exactly one <queue_id> is required" : "too many arguments"}`);
		return 2;
	}
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) {
		// A read must not create a ledger file.
		if (sub !== "list") {
			ERR(`tasks queue ${sub}: ledger ${dbPath} not found`);
			return 1;
		}
		OUT(values.json === true ? JSON.stringify({ queue: [] }) : "no queued items");
		return 0;
	}
	let ledger: TaskLedger;
	try {
		ledger = openTaskLedger(dbPath, timezoneOfHome(homeDir), undefined, { readonly: sub === "list" });
	} catch (error) {
		ERR(`tasks queue ${sub}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	try {
		if (sub === "list") return listCommand(ledger, status as QueueStatus | "all", values.json === true);
		if (sub === "add") return addCommand(ledger, parsed, homeDir);
		if (sub === "cancel") {
			const row = ledger.queue.cancel(positionals[0] as string);
			OUT(JSON.stringify({ cancelled: row.queueId, status: row.status }));
			return 0;
		}
		// Owner action: lifts the circuit breaker that 3 consecutive failures opened.
		const state = ledger.queue.resume();
		OUT(
			JSON.stringify({ resumed: true, circuitOpen: state.circuitOpen, consecutiveFailures: state.consecutiveFailures }),
		);
		return 0;
	} catch (error) {
		ERR(`tasks queue ${sub}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	} finally {
		ledger.close();
	}
}
