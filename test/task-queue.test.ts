import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tasksQueueCommand } from "../src/cli/tasks-queue";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { openTaskLedger, TaskLedger } from "../src/tasks/ledger";
import { migrateTaskSchema } from "../src/tasks/ledger-schema";
import { QUEUE_LIMITS, type QueueEnqueueResult, QueueError, type QueueSource } from "../src/tasks/queue";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const HOUR = 3_600_000;
const MIN = 60_000;
const START = Date.UTC(2026, 11, 14, 0, 0, 0);

const opened: TaskLedger[] = [];
afterEach(() => {
	for (const ledger of opened.splice(0)) ledger.close();
});

type EnqueueExtra = {
	spec?: Record<string, unknown>;
	task?: string;
	source?: QueueSource;
	dedupeKey?: string;
	ttlHours?: number;
};

function setup() {
	const now = { ms: START };
	const db = new Database(":memory:", { strict: true });
	const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => now.ms } });
	opened.push(ledger);
	const repo = tempDir("jabbu-queue-repo-");
	const homeDir = tempDir("jabbu-queue-home-");
	const spec = (extra: Record<string, unknown> = {}) => ({
		title: "큐 시험",
		risk: "L1",
		goal: "동작을 확인한다",
		scope: [],
		exclusions: [],
		acceptance: ["AC-1: 동작한다"],
		repo,
		...extra,
	});
	const add = (
		extra: EnqueueExtra = {},
		deps: { branchRules?: { repoPrefix: string; pattern: string; example: string }[] } = {},
	): QueueEnqueueResult =>
		ledger.queue.enqueue(
			{
				rawSpec: spec(extra.spec),
				task: extra.task ?? "작업 지시: 동작을 확인한다",
				originKey: "discord/ch/1",
				source: extra.source,
				dedupeKey: extra.dedupeKey,
				ttlHours: extra.ttlHours,
			},
			{ homeDir, ...deps },
		);
	const queued = (key?: string) => {
		const result = add({ dedupeKey: key });
		if (result.kind !== "queued") throw new Error(`queued expected: ${result.kind}`);
		return result.row;
	};
	return { now, db, ledger, queue: ledger.queue, repo, homeDir, spec, add, queued };
}

/** A bare task row in the ledger (the task a queue row is dispatched as). */
const registerTask = (ledger: TaskLedger, repo: string) =>
	ledger.register({ title: "t", risk: "L1", originKey: "o", threadRef: "", host: null, repo, acceptance: [] });

/** Narrows an enqueue result that must be held for approval to its row. */
function heldRow(result: QueueEnqueueResult) {
	expect(result.kind).toBe("needs_approval");
	if (result.kind !== "needs_approval") throw new Error(`needs_approval expected: ${result.kind}`);
	return result.row;
}

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
	const out: string[] = [],
		real = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		return { code: await run(), stdout: out.join("") };
	} finally {
		process.stdout.write = real;
	}
}

describe("AC-1 schema", () => {
	test("SCHEMA_VERSION is 24 and the queue tables survive a second migrate", () => {
		expect(SCHEMA_VERSION).toBe(24);
		const { db } = setup();
		expect(() => migrateTaskSchema(db)).not.toThrow();
		expect(() => migrateTaskSchema(db)).not.toThrow();
		const rows = db.query("SELECT name FROM sqlite_master WHERE name LIKE 'task_queue%'").all() as { name: string }[];
		const names = rows.map((row) => row.name);
		for (const name of [
			"task_queue",
			"task_queue_state",
			"task_queue_ready",
			"task_queue_active_dedupe",
			"task_queue_dedupe_hist",
		])
			expect(names).toContain(name);
	});
});

describe("AC-2 claim and reconcile", () => {
	test("claimNext claims once, the second claim is empty", () => {
		const { queue, now, queued } = setup();
		const row = queued();
		const first = queue.claimNext();
		expect(first.kind).toBe("claimed");
		if (first.kind !== "claimed") return;
		expect(first.row).toMatchObject({ queueId: row.queueId, status: "dispatching", claimedAt: now.ms });
		expect(queue.claimNext().kind).toBe("empty");
	});

	test("reconcile: dispatched when the task exists, kept under 5 minutes, requeued after", () => {
		const { queue, now, db, ledger, repo, queued } = setup();
		const withTask = queued();
		const kept = queued();
		const stale = queued();
		const spent = queued();
		const task = registerTask(ledger, repo);
		db.query("UPDATE task_queue SET task_id = ? WHERE queue_id = ?").run(task.taskId, withTask.queueId);
		db.query("UPDATE task_queue SET attempts = 1, max_attempts = 1 WHERE queue_id = ?").run(spent.queueId);
		// One repo can only have one live claim, so the four stranded claims are set up directly.
		db.query("UPDATE task_queue SET status = 'dispatching', claimed_at = ?").run(now.ms);
		db.query("UPDATE task_queue SET claimed_at = ? WHERE queue_id IN (?, ?)").run(
			now.ms - QUEUE_LIMITS.staleClaimMs,
			stale.queueId,
			spent.queueId,
		);
		db.query("UPDATE task_queue SET claimed_at = ? WHERE queue_id = ?").run(now.ms - 4 * MIN, kept.queueId);
		expect(queue.reconcile()).toEqual({ dispatched: 1, requeued: 1, failed: 1, kept: 1 });
		expect(queue.get(withTask.queueId)?.status).toBe("dispatched");
		expect(queue.get(kept.queueId)?.status).toBe("dispatching");
		expect(queue.get(stale.queueId)).toMatchObject({ status: "queued", claimedAt: null });
		expect(queue.get(spent.queueId)?.status).toBe("failed");
	});
});

describe("AC-2 dedupe and cooldown", () => {
	test("the same dedupeKey twice is a duplicate with one row", () => {
		const { queue, add, db } = setup();
		expect(add({ dedupeKey: "same" }).kind).toBe("queued");
		const second = add({ dedupeKey: "same" });
		expect(second.kind).toBe("duplicate");
		expect(queue.list().length).toBe(1);
		expect(db.query("SELECT COUNT(*) AS n FROM task_queue").get()).toEqual({ n: 1 });
	});

	test("a failed key cools down for 24h", () => {
		const { queue, add, now, db, queued } = setup();
		const row = queued("fail-key");
		db.query("UPDATE task_queue SET max_attempts = 1 WHERE queue_id = ?").run(row.queueId);
		expect(queue.claimNext().kind).toBe("claimed");
		const failed = queue.markFailed(row.queueId, "boom");
		expect(failed.status).toBe("failed");
		const blocked = add({ dedupeKey: "fail-key" });
		expect(blocked.kind).toBe("cooldown");
		if (blocked.kind === "cooldown") expect(blocked.until).toBe(failed.updatedAt + 24 * HOUR);
		now.ms += 24 * HOUR + 1;
		expect(add({ dedupeKey: "fail-key" }).kind).toBe("queued");
	});

	test("a finished task cools its key down for 1h", () => {
		const { queue, add, now, queued, ledger, repo } = setup();
		const row = queued("done-key");
		expect(queue.claimNext().kind).toBe("claimed");
		const task = registerTask(ledger, repo);
		queue.markDispatched(row.queueId, task.taskId);
		ledger.transition(task.taskId, "done", "human", "끝");
		const blocked = add({ dedupeKey: "done-key" });
		expect(blocked.kind).toBe("cooldown");
		now.ms += HOUR - 1;
		expect(add({ dedupeKey: "done-key" }).kind).toBe("cooldown");
		now.ms += 2;
		expect(add({ dedupeKey: "done-key" }).kind).toBe("queued");
	});
});

describe("AC-3 approval boundary", () => {
	test("a protected scope path needs approval from manual and retro alike", () => {
		const { add } = setup();
		for (const source of ["manual", "retro"] as const) {
			const row = heldRow(add({ source, spec: { scope: ["src/safety/prompt.ts"], risk: "L1" } }));
			expect(row.risk).toBe("L3");
			expect(row.status).toBe("needs_approval");
		}
	});

	test("a protected directory scope (with or without a trailing slash) needs approval", () => {
		const { add } = setup();
		for (const scope of ["src/store", "src/safety/"]) {
			expect(heldRow(add({ spec: { scope: [scope], risk: "L1" } })).risk).toBe("L3");
		}
	});

	test("an irreversible brief needs approval; the CLI cannot approve, the owner card can", () => {
		const { add, queue } = setup();
		const id = heldRow(add({ task: "git push --force origin task/x" })).queueId;
		expect(() => queue.approve(id, "cli")).toThrow(QueueError);
		expect(queue.get(id)?.status).toBe("needs_approval");
		expect(queue.claimNext().kind).toBe("empty");
		expect(queue.approve(id, "owner-card").status).toBe("queued");
		const claim = queue.claimNext();
		expect(claim.kind).toBe("claimed");
		if (claim.kind === "claimed") expect(claim.row.queueId).toBe(id);
	});

	test("a secrets directory repo and a missing branch under a branch rule are refused", () => {
		const { add, repo, homeDir } = setup();
		const secrets = join(homeDir, "secrets");
		mkdirSync(secrets, { recursive: true });
		expect(add({ spec: { repo: secrets } }).kind).toBe("refused");
		const rule = { repoPrefix: repo, pattern: "^task/", example: "task/x" };
		expect(add({}, { branchRules: [rule] }).kind).toBe("refused");
		expect(add({ spec: { branch: "task/x" } }, { branchRules: [rule] }).kind).toBe("queued");
	});
});

describe("AC-4 CLI", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome();
		openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul").close();
	});
	afterEach(() => home.remove());
	const cli = (...args: string[]) => capture(() => tasksQueueCommand(args, home.dir));

	test("add, list, cancel, resume and the approve refusal", async () => {
		const repo = tempDir("jabbu-queue-cli-repo-");
		const rawSpec = {
			title: "CLI 시험",
			risk: "L1",
			goal: "g",
			scope: [],
			exclusions: [],
			acceptance: ["AC-1: 동작한다"],
			repo,
		};
		const specPath = join(home.dir, "spec.json"),
			briefPath = join(home.dir, "brief.txt");
		writeFileSync(specPath, JSON.stringify(rawSpec));
		writeFileSync(briefPath, "작업 지시: 확인한다");
		const flags = ["--origin", "discord/ch/1", "--spec", specPath, "--task", briefPath, "--dedupe", "k1"];
		const added = await cli("add", ...flags);
		expect(added.code).toBe(0);
		const parsed = JSON.parse(added.stdout);
		expect(parsed.kind).toBe("queued");
		const id = parsed.queueId as string;
		expect(typeof id).toBe("string");
		const listed = await cli("list", "--json");
		expect(listed.code).toBe(0);
		expect((JSON.parse(listed.stdout).queue as { queueId: string }[]).map((row) => row.queueId)).toContain(id);
		expect((await cli("resume")).code).toBe(0);
		expect((await cli("cancel", id)).code).toBe(0);
		const check = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul");
		expect(check.queue.get(id)?.status).toBe("cancelled");
		// A held row stays held when the CLI tries to approve it.
		const held = heldRow(
			check.queue.enqueue({ rawSpec, task: "git push --force origin task/x", originKey: "o" }, { homeDir: home.dir }),
		);
		check.close();
		expect((await cli("approve", held.queueId)).code).toBe(2);
		const after = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul", undefined, { readonly: true });
		expect(after.queue.get(held.queueId)?.status).toBe("needs_approval");
		after.close();
	});

	test("main delegates tasks queue to the queue command", async () => {
		const result = await runMain(home.dir, ["tasks", "queue", "list", "--status", "queued"]);
		expect(result.code).toBe(0);
	});
});

describe("AC-4 limits", () => {
	test("the 4th retro item of the day is refused", () => {
		const { add } = setup();
		for (let i = 0; i < QUEUE_LIMITS.dailyAutoPerSource; i++) expect(add({ source: "retro" }).kind).toBe("queued");
		expect(add({ source: "retro" }).kind).toBe("refused");
		expect(add({ source: "manual" }).kind).toBe("queued");
	});

	test("the 51st active manual item is refused", () => {
		const { add } = setup();
		for (let i = 0; i < QUEUE_LIMITS.maxActive; i++) expect(add().kind).toBe("queued");
		expect(add().kind).toBe("refused");
	});

	test("an expired row is cancelled with lastError expired on the next claim", () => {
		const { add, queue, now } = setup();
		const result = add({ ttlHours: 1 });
		if (result.kind !== "queued") throw new Error("queued expected");
		now.ms += 2 * HOUR;
		expect(queue.claimNext().kind).toBe("empty");
		expect(queue.get(result.row.queueId)).toMatchObject({ status: "cancelled", lastError: "expired" });
	});
});

describe("AC-4 circuit breaker", () => {
	test("three consecutive failures open the circuit until resume", () => {
		const { queue, now, queued } = setup();
		const row = queued();
		for (let i = 0; i < QUEUE_LIMITS.circuitFailures; i++) {
			now.ms += 10 * MIN;
			expect(queue.claimNext().kind).toBe("claimed");
			queue.markFailed(row.queueId, `fail ${i}`);
		}
		expect(queue.state().circuitOpen).toBe(true);
		const other = queued();
		now.ms += 10 * MIN;
		expect(queue.claimNext().kind).toBe("circuit_open");
		expect(queue.resume().circuitOpen).toBe(false);
		const claim = queue.claimNext();
		expect(claim.kind).toBe("claimed");
		if (claim.kind === "claimed") expect(claim.row.queueId).toBe(other.queueId);
	});
});
