// 결정적 구조 성능 게이트: 러너 속도에 흔들리는 시간·RSS 대신 턴당 SQLite 쓰기, 읽기 전용 status 쓰기,
// 변경 없는 cost-ledger 재읽기 바이트 같은 구조 카운터만 상한·하한(탐침 바닥)과 대조한다(docs/architecture.md D16).
// `--update`: 실측값이 상한보다 작아진 항목만 기준 파일을 내린다. `--write-baseline`: 현재 실측값으로 기준 파일을 다시 쓴다.
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { updateCostLedger } from "../src/dashboard/cost-ledger";
import { createLogger } from "../src/log";
import "../src/monitors/store-ledgers";
import { FakeOmpDriver, FakeSessionStore } from "../test/helpers/fake-driver";
import { redact } from "../src/redact";
import { discordBinding, makeHome, OWNER_DM, WaitingDiscordTransport } from "../test/helpers/bot-home";
import { testDaemonOptions } from "../test/helpers/disk";
import { turnPrompt } from "../test/helpers/turn-prompt";

export interface CounterBound {
	/** 0 측정(탐침 누락)이 거짓 통과하지 않도록 거는 최소값. */
	min?: number;
	/** 회귀를 막는 상한. */
	max: number;
	description: string;
}

export interface StructuralBudget {
	version: number;
	notes: string[];
	counters: Record<string, CounterBound>;
}

const BUDGET_PATH = join(import.meta.dir, "structural-perf-budget.json");
const ORIGIN = `discord/dm/${OWNER_DM}`;
const ACTIVE_INBOUND_SQL = "SELECT COUNT(*) AS n FROM inbound WHERE state IN ('pending', 'sending', 'dispatched')";
const ACTIVE_DELIVERY_SQL = "SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('pending', 'claimed', 'sending', 'handed')";

class CountingDriver extends FakeOmpDriver {
	static prompts = 0;
	override async prompt(text: string): Promise<string> {
		CountingDriver.prompts += 1;
		return super.prompt(text);
	}
}

interface WriteCounter {
	reset(): void;
	count(): number;
	isQuiescent(): boolean;
	close(): void;
}

function readRowCount(row: unknown): number {
	if (typeof row === "object" && row !== null && "n" in row && typeof row.n === "number") return row.n;
	throw new Error("unexpected SQLite count row");
}

function installWriteCounter(dbPath: string): WriteCounter {
	const db = new Database(dbPath);
	db.exec("CREATE TABLE IF NOT EXISTS _perf_writes (tbl TEXT NOT NULL, op TEXT NOT NULL)");
	const tables = db
		.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '_perf_writes'")
		.all() as Array<{ name: string }>;
	for (const { name } of tables) {
		const quoted = `"${name.replaceAll('"', '""')}"`;
		for (const op of ["INSERT", "UPDATE", "DELETE"] as const) {
			const trig = `"_perf_${name.replaceAll('"', '')}_${op}"`;
			const lit = name.replaceAll("'", "''");
			db.exec(`CREATE TRIGGER IF NOT EXISTS ${trig} AFTER ${op} ON ${quoted} BEGIN INSERT INTO _perf_writes VALUES ('${lit}', '${op}'); END;`);
		}
	}
	const clearStmt = db.query("DELETE FROM _perf_writes");
	const countStmt = db.query("SELECT COUNT(*) AS n FROM _perf_writes");
	const inStmt = db.query(ACTIVE_INBOUND_SQL);
	const delStmt = db.query(ACTIVE_DELIVERY_SQL);
	return {
		reset: () => {
			clearStmt.run();
		},
		count: () => readRowCount(countStmt.get()),
		isQuiescent: () => readRowCount(inStmt.get()) === 0 && readRowCount(delStmt.get()) === 0,
		close: () => db.close(),
	};
}

async function waitQuiescent(check: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error("timed out waiting for SQLite quiescence");
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

async function measureDaemonCounters(): Promise<Record<string, number>> {
	const home = makeHome("jabbu-struct-perf-");
	const transport = new WaitingDiscordTransport();
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.UTC(2026, 11, 14, 0, 0, 0) };
	CountingDriver.prompts = 0;
	const daemon = new Daemon(
		testDaemonOptions({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-struct 0",
			bootId: "struct-boot",
			driverFactory: (_origin, sessionDir) => new CountingDriver({ sessionDir, store: sessions }),
		}),
	);
	let counter: WriteCounter | undefined;
	try {
		await daemon.start();
		counter = installWriteCounter(join(home.dir, "jabbu.db"));
		// 워밍업 턴으로 origin/세션 초기화 쓰기를 제외한 정상 상태 턴 쓰기를 잰다.
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "warmup" });
		await transport.waitForPosts((posted) => posted.includes(`ECHO ${turnPrompt(ORIGIN, "warmup")}`));
		await waitQuiescent(counter.isQuiescent);

		counter.reset();
		await callDaemon(daemon.socketPath, { op: "status" });
		const statusDbWrites = counter.count();

		CountingDriver.prompts = 0;
		counter.reset();
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "probe" });
		await transport.waitForPosts((posted) => posted.includes(`ECHO ${turnPrompt(ORIGIN, "probe")}`));
		await waitQuiescent(counter.isQuiescent);
		return {
			turnPromptCalls: CountingDriver.prompts,
			turnDbWrites: counter.count(),
			statusDbWrites,
		};
	} finally {
		counter?.close();
		await daemon.stop();
		rmSync(home.dir, { recursive: true, force: true });
	}
}

async function measureCostLedgerCounters(): Promise<Record<string, number>> {
	const home = makeHome("jabbu-struct-cost-");
	try {
		const now = Date.now();
		const ts = new Date(now).toISOString();
		const dir = join(home.dir, "sessions", encodeURIComponent(ORIGIN), "e0");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "session.jsonl");
		const line = (id: string, cost: number) =>
			`${JSON.stringify({ type: "message", id, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, cost: { total: cost, cacheWrite: 0.001 } } } })}\n`;
		const initial = `${line("a1", 0.01)}${line("a2", 0.02)}`;
		writeFileSync(file, initial);
		const cold = await updateCostLedger(home.dir, now, "Asia/Seoul");
		const unchanged = await updateCostLedger(home.dir, now, "Asia/Seoul");
		const appended = line("a3", 0.03);
		appendFileSync(file, appended);
		const delta = await updateCostLedger(home.dir, now, "Asia/Seoul");
		return {
			costLedgerColdBytes: cold.bytesRead,
			costLedgerUnchangedBytes: unchanged.bytesRead,
			costLedgerAppendOverheadBytes: delta.bytesRead - Buffer.byteLength(appended),
		};
	} finally {
		rmSync(home.dir, { recursive: true, force: true });
	}
}

/** 실측값을 예산 상한·탐침 하한과 비교해 위반 문장 목록을 반환한다. */
export function evaluateStructuralBudget(
	measured: Readonly<Record<string, number>>,
	budget: StructuralBudget,
): string[] {
	const failures: string[] = [];
	for (const [name, bound] of Object.entries(budget.counters)) {
		const value = measured[name];
		if (value === undefined || !Number.isFinite(value)) {
			failures.push(`${name}: 측정값 없음`);
			continue;
		}
		if (bound.min !== undefined && value < bound.min) {
			failures.push(`${name}: ${value} < 탐침 하한 ${bound.min} (측정이 실제로 돌지 않음)`);
		}
		if (value > bound.max) {
			failures.push(`${name}: ${value} > 상한 ${bound.max}`);
		}
	}
	return failures;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const measured: Record<string, number> = {
		...(await measureDaemonCounters()),
		...(await measureCostLedgerCounters()),
	};
	if (args.includes("--print")) {
		console.log(JSON.stringify(measured, null, "\t"));
		return;
	}
	const budget = JSON.parse(readFileSync(BUDGET_PATH, "utf8")) as StructuralBudget;
	if (args.includes("--update") || args.includes("--write-baseline")) {
		const force = args.includes("--write-baseline");
		let changed = 0;
		for (const [name, bound] of Object.entries(budget.counters)) {
			const value = measured[name];
			if (value === undefined) continue;
			const next = force ? value : Math.min(bound.max, value);
			if (next !== bound.max) {
				bound.max = next;
				changed += 1;
			}
		}
		writeFileSync(BUDGET_PATH, `${JSON.stringify(budget, null, "\t")}\n`);
		console.log(`[structural-perf] 기준선 갱신 ${changed}건`);
	}
	const failures = evaluateStructuralBudget(measured, budget);
	for (const [name, bound] of Object.entries(budget.counters)) {
		const value = measured[name];
		const range = bound.min === undefined ? `<=${bound.max}` : `${bound.min}..${bound.max}`;
		const ok = value !== undefined && value <= bound.max && (bound.min === undefined || value >= bound.min);
		console.log(`[structural-perf] ${name}=${value} (${range}) ${ok ? "PASS" : "FAIL"}`);
	}
	for (const line of failures) console.error(`[structural-perf] FAIL: ${line}`);
	process.exitCode = failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	await main();
	process.exit(process.exitCode ?? 0);
}
