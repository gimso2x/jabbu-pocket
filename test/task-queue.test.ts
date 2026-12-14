import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tasksQueueCommand } from "../src/cli/tasks-queue";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { openTaskLedger, TaskLedger } from "../src/tasks/ledger";
import { migrateTaskSchema } from "../src/tasks/ledger-schema";
import { QUEUE_LIMITS, type QueueEnqueueResult, QueueError, type QueueSource } from "../src/tasks/queue";
import { makeHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const HOUR = 3_600_000;
const MIN = 60_000;
const START = Date.UTC(2026, 11, 14, 0, 0, 0);

function setup() {
	const now = { ms: START };
	const db = new Database(":memory:", { strict: true });
	const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => now.ms } });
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
		extra: {
			spec?: Record<string, unknown>;
			task?: string;
			source?: QueueSource;
			dedupeKey?: string;
			ttlHours?: number;
		} = {},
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

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
	const out: string[] = [];
	const real = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		out.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		const code = await run();
		return { code, stdout: out.join("") };
	} finally {
		process.stdout.write = real;
	}
}

describe("AC-1 schema", () => {
	test("SCHEMA_VERSION is 22 and the queue tables survive a second migrate", () => {
		expect(SCHEMA_VERSION).toBe(22);
		const { db, ledger } = setup();
		expect(() => migrateTaskSchema(db)).not.toThrow();
		expect(() => migrateTaskSchema(db)).not.toThrow();
		const names = (
			db.query("SELECT name FROM sqlite_master WHERE name LIKE 'task_queue%'").all() as { name: string }[]
		).map((row) => row.name);
		for (const name of [
			"task_queue",
			"task_queue_state",
			"task_queue_ready",
			"task_queue_active_dedupe",
			"task_queue_dedupe_hist",
		])
			expect(names).toContain(name);
		ledger.close();
	});
});

describe("AC-2 claim and reconcile", () => {
	test("claimNext claims once, the second claim is empty", () => {
		const { queue, now, queued, ledger } = setup();
		const row = queued();
		const first = queue.claimNext();
		expect(first.kind).toBe("claimed");
		if (first.kind !== "claimed") return;
		expect(first.row.queueId).toBe(row.queueId);
		expect(first.row.status).toBe("dispatching");
		expect(first.row.claimedAt).toBe(now.ms);
		expect(queue.claimNext().kind).toBe("empty");
		ledger.close();
	});

	test("reconcile: dispatched when the task exists, kept under 5 minutes, requeued after", () => {
		const { queue, now, db, ledger, repo, queued } = setup();
		const withTask = queued();
		const kept = queued();
		const stale = queued();
		const spent = queued();
		const task = ledger.register({
			title: "t",
			risk: "L1",
			originKey: "o",
			threadRef: "",
			host: null,
			repo,
			acceptance: [],
		});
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
		expect(queue.get(stale.queueId)?.status).toBe("queued");
		expect(queue.get(stale.queueId)?.claimedAt).toBeNull();
		expect(queue.get(spent.queueId)?.status).toBe("failed");
		ledger.close();
	});
});

describe("AC-2 dedupe and cooldown", () => {
	test("the same dedupeKey twice is a duplicate with one row", () => {
		const { queue, add, db, ledger } = setup();
		expect(add({ dedupeKey: "same" }).kind).toBe("queued");
		const second = add({ dedupeKey: "same" });
		expect(second.kind).toBe("duplicate");
		expect(queue.list().length).toBe(1);
		expect(db.query("SELECT COUNT(*) AS n FROM task_queue").get()).toEqual({ n: 1 });
		ledger.close();
	});

	test("a failed key cools down for 24h", () => {
		const { queue, add, now, db, queued, ledger } = setup();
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
		ledger.close();
	});

	test("a finished task cools its key down for 1h", () => {
		const { queue, add, now, queued, ledger, repo } = setup();
		const row = queued("done-key");
		expect(queue.claimNext().kind).toBe("claimed");
		const task = ledger.register({
			title: "t",
			risk: "L1",
			originKey: "o",
			threadRef: "",
			host: null,
			repo,
			acceptance: [],
		});
		queue.markDispatched(row.queueId, task.taskId);
		ledger.transition(task.taskId, "done", "human", "끝");
		const blocked = add({ dedupeKey: "done-key" });
		expect(blocked.kind).toBe("cooldown");
		now.ms += HOUR - 1;
		expect(add({ dedupeKey: "done-key" }).kind).toBe("cooldown");
		now.ms += 2;
		expect(add({ dedupeKey: "done-key" }).kind).toBe("queued");
		ledger.close();
	});
});

describe("AC-3 approval boundary", () => {
	test("a protected scope path needs approval from manual and retro alike", () => {
		const { add, ledger } = setup();
		for (const source of ["manual", "retro"] as const) {
			const result = add({ source, spec: { scope: ["src/safety/prompt.ts"], risk: "L1" } });
			expect(result.kind).toBe("needs_approval");
			if (result.kind === "needs_approval") {
				expect(result.row.risk).toBe("L3");
				expect(result.row.status).toBe("needs_approval");
			}
		}
		ledger.close();
	});

	test("a protected directory scope (with or without a trailing slash) needs approval", () => {
		const { add, ledger } = setup();
		for (const scope of ["src/store", "src/safety/"]) {
			const result = add({ spec: { scope: [scope], risk: "L1" } });
			expect(result.kind).toBe("needs_approval");
			if (result.kind === "needs_approval") expect(result.row.risk).toBe("L3");
		}
		ledger.close();
	});

	test("an irreversible brief needs approval; the CLI cannot approve, the owner card can", () => {
		const { add, queue, ledger } = setup();
		const result = add({ task: "git push --force origin task/x" });
		expect(result.kind).toBe("needs_approval");
		if (result.kind !== "needs_approval") return;
		const id = result.row.queueId;
		expect(() => queue.approve(id, "cli")).toThrow(QueueError);
		expect(queue.get(id)?.status).toBe("needs_approval");
		expect(queue.claimNext().kind).toBe("empty");
		expect(queue.approve(id, "owner-card").status).toBe("queued");
		const claim = queue.claimNext();
		expect(claim.kind).toBe("claimed");
		if (claim.kind === "claimed") expect(claim.row.queueId).toBe(id);
		ledger.close();
	});

	test("a secrets directory repo and a missing branch under a branch rule are refused", () => {
		const { add, repo, homeDir, ledger } = setup();
		const secrets = join(homeDir, "secrets");
		mkdirSync(secrets, { recursive: true });
		expect(add({ spec: { repo: secrets } }).kind).toBe("refused");
		const rule = { repoPrefix: repo, pattern: "^task/", example: "task/x" };
		expect(add({}, { branchRules: [rule] }).kind).toBe("refused");
		expect(add({ spec: { branch: "task/x" } }, { branchRules: [rule] }).kind).toBe("queued");
		ledger.close();
	});
});

describe("AC-4 CLI", () => {
	test("add, list, cancel, resume and the approve refusal", async () => {
		const home = makeHome();
		try {
			openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul").close();
			const repo = tempDir("jabbu-queue-cli-repo-");
			const specPath = join(home.dir, "spec.json");
			const briefPath = join(home.dir, "brief.txt");
			writeFileSync(
				specPath,
				JSON.stringify({
					title: "CLI 시험",
					risk: "L1",
					goal: "g",
					scope: [],
					exclusions: [],
					acceptance: ["AC-1: 동작한다"],
					repo,
				}),
			);
			writeFileSync(briefPath, "작업 지시: 확인한다");
			const added = await capture(() =>
				tasksQueueCommand(
					["add", "--origin", "discord/ch/1", "--spec", specPath, "--task", briefPath, "--dedupe", "k1"],
					home.dir,
				),
			);
			expect(added.code).toBe(0);
			const parsed = JSON.parse(added.stdout);
			expect(parsed.kind).toBe("queued");
			const id = parsed.queueId as string;
			expect(typeof id).toBe("string");
			const listed = await capture(() => tasksQueueCommand(["list", "--json"], home.dir));
			expect(listed.code).toBe(0);
			expect((JSON.parse(listed.stdout).queue as { queueId: string }[]).map((row) => row.queueId)).toContain(id);
			expect((await capture(() => tasksQueueCommand(["resume"], home.dir))).code).toBe(0);
			const cancelled = await capture(() => tasksQueueCommand(["cancel", id], home.dir));
			expect(cancelled.code).toBe(0);
			const check = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul");
			expect(check.queue.get(id)?.status).toBe("cancelled");
			// A held row stays held when the CLI tries to approve it.
			const held = check.queue.enqueue(
				{
					rawSpec: { title: "h", risk: "L1", goal: "g", scope: [], exclusions: [], acceptance: ["AC-1: x"], repo },
					task: "git push --force origin task/x",
					originKey: "o",
				},
				{ homeDir: home.dir },
			);
			expect(held.kind).toBe("needs_approval");
			if (held.kind !== "needs_approval") return;
			check.close();
			const approve = await capture(() => tasksQueueCommand(["approve", held.row.queueId], home.dir));
			expect(approve.code).toBe(2);
			const after = openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul", undefined, { readonly: true });
			expect(after.queue.get(held.row.queueId)?.status).toBe("needs_approval");
			after.close();
		} finally {
			home.remove();
		}
	});

	test("main delegates tasks queue to the queue command", async () => {
		const home = makeHome();
		try {
			openTaskLedger(join(home.dir, "jabbu.db"), "Asia/Seoul").close();
			const result = await runMain(home.dir, ["tasks", "queue", "list", "--status", "queued"]);
			expect(result.code).toBe(0);
		} finally {
			home.remove();
		}
	});
});

describe("AC-4 limits", () => {
	test("the 4th retro item of the day is refused", () => {
		const { add, ledger } = setup();
		for (let i = 0; i < QUEUE_LIMITS.dailyAutoPerSource; i++) expect(add({ source: "retro" }).kind).toBe("queued");
		expect(add({ source: "retro" }).kind).toBe("refused");
		expect(add({ source: "manual" }).kind).toBe("queued");
		ledger.close();
	});

	test("the 51st active manual item is refused", () => {
		const { add, ledger } = setup();
		for (let i = 0; i < QUEUE_LIMITS.maxActive; i++) expect(add().kind).toBe("queued");
		expect(add().kind).toBe("refused");
		ledger.close();
	});

	test("an expired row is cancelled with lastError expired on the next claim", () => {
		const { add, queue, now, ledger } = setup();
		const result = add({ ttlHours: 1 });
		if (result.kind !== "queued") throw new Error("queued expected");
		now.ms += 2 * HOUR;
		expect(queue.claimNext().kind).toBe("empty");
		const row = queue.get(result.row.queueId);
		expect(row?.status).toBe("cancelled");
		expect(row?.lastError).toBe("expired");
		ledger.close();
	});
});

describe("AC-4 circuit breaker", () => {
	test("three consecutive failures open the circuit until resume", () => {
		const { queue, now, queued, ledger } = setup();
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
		ledger.close();
	});
});
