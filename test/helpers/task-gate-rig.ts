import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchEnv } from "../../src/dispatch/omp";
import { receiptNowOf } from "../../src/lanes/land";
import { defaultGit } from "../../src/lanes/verify";
import { createLogger } from "../../src/log";
import type { ProcessRunner } from "../../src/omp/process-runner-types";
import { redact } from "../../src/redact";
import type { AutoLandPolicy } from "../../src/tasks/auto-land-policy";
import type { TaskJudgement } from "../../src/tasks/checker";
import {
	exhaustedReason,
	gateRuntimeKey,
	type TaskGateDeps,
	type TaskGateEnd,
	type TaskGateHooks,
	TaskGateRunner,
} from "../../src/tasks/gate";
import { TaskLedger, type TaskRow } from "../../src/tasks/ledger";
import { within } from "./within";

/** Fixed clock of the rig: the receipts and notices all carry this instant. */
export const GATE_RIG_NOW = Date.parse("2026-12-03T00:00:00Z");
export const GATE_REVIEW_MODEL = "rev/model";
export const GATE_QA_MODEL = "qa/model";
/** A confident CLEAR the stubbed reviewer answers with. */
export const GATE_CLEAR90 = "스펙 충족\nCONFIDENCE: 0.90\nVERDICT: CLEAR";

/** One reached L3 task on its own branch tip, in `review`, with a real git repo behind it. */
export interface GateRig {
	root: string;
	repo: string;
	ledger: TaskLedger;
	row: TaskRow;
	tip: string;
	policy: AutoLandPolicy;
	cleanup(): void;
}

const git = (dir: string, ...args: string[]): string =>
	execFileSync("git", ["-C", dir, ...args], { env: dispatchEnv(process.env), encoding: "utf8" }).trim();

export function makeGateRig(): GateRig {
	const root = mkdtempSync(join(tmpdir(), "jabbu-task-gate-"));
	const repo = join(root, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo], { env: dispatchEnv(process.env) });
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@example.test");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "README.md"), "readme\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "init");
	const overlay = join(root, "qa.omp.yml");
	writeFileSync(overlay, "{}\n");
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => GATE_RIG_NOW },
	});
	const row = ledger.register({
		title: "게이트",
		risk: "L3",
		originKey: "discord/dm/200000000000000001",
		threadRef: "c:1",
		host: null,
		repo,
		acceptance: [{ id: "AC-1", text: "하나" }],
	});
	git(repo, "worktree", "add", "-q", "-b", row.branch, row.worktree, "main");
	writeFileSync(join(row.worktree, "a.txt"), "a\n");
	git(row.worktree, "add", "a.txt");
	git(row.worktree, "commit", "-q", "-m", "feat: a");
	ledger.transition(row.taskId, "review", "bot");
	const tip = git(repo, "rev-parse", row.branch);
	const policy: AutoLandPolicy = {
		repos: [repo],
		maxRisk: "L2",
		review: { model: GATE_REVIEW_MODEL, timeoutMs: 1000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
		qa: { minRisk: "L3", overlay, model: GATE_QA_MODEL, timeoutMs: 1000 },
	};
	return {
		root,
		repo,
		ledger,
		row: ledger.require(row.taskId),
		tip,
		policy,
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/** What one driven gate run returns: the decision, the end the `ended` hook got, and the runtime key. */
export interface GateRun {
	runner: TaskGateRunner;
	decideResult: Awaited<ReturnType<TaskGateRunner["decide"]>>;
	end: TaskGateEnd;
	/** The `rt` of this run's notice keys. */
	rt: string;
}

/**
 * Drives one gate run on the rig: pre-records `qaStartsUsed` QA start notices (the QA starts the run would claim),
 * decides (the review starts free, CLEARs, and the run moves to QA), and awaits the `ended` hook. The QA itself
 * never runs: with no QA worktrees dir the runner records an inconclusive receipt — except when both starts are
 * already used, where the run ends on the exhausted claim instead.
 */
export async function runGateWithQaStarts(rig: GateRig, qaStartsUsed: number): Promise<GateRun> {
	const { ledger, tip, policy } = rig;
	const rt = gateRuntimeKey(receiptNowOf(policy));
	for (let n = 1; n <= qaStartsUsed; n++) ledger.recordNotice(rig.row.taskId, `gate:${tip}:${rt}:qa:${n}`);
	const ended = Promise.withResolvers<TaskGateEnd>();
	const run: ProcessRunner = async () => ({ code: 0, stdout: GATE_CLEAR90, timedOut: false });
	const deps: TaskGateDeps = {
		ledger,
		slot: async () => () => {},
		reviewer: {
			ompBin: "omp",
			systemPromptAppendix: "",
			reviewsDir: join(rig.root, "reviews"),
			run,
			git: defaultGit,
		},
		headOf: async () => ({ sha: tip, clean: true }),
		git: defaultGit,
		now: () => GATE_RIG_NOW,
		log: createLogger({ sink: () => {}, clock: { now: () => GATE_RIG_NOW }, redact }),
		// The run ends on blockers, so the landing never runs; the stub only guards the shape.
		land: async () => ({ state: "held", reasons: [] }),
	};
	const runner = new TaskGateRunner(deps);
	const hooks: TaskGateHooks = {
		judgement: {
			checks: [],
			problems: [],
			integrityWarnings: [],
			evidence: {},
			steps: [],
			summary: ["요약"],
		} as Partial<TaskJudgement> as TaskJudgement,
		gating: async () => undefined,
		ended: async (end) => {
			ended.resolve(end);
		},
	};
	const decideResult = await runner.decide(ledger.require(rig.row.taskId), hooks, policy);
	const end = await within(ended.promise, 10_000, "task gate end");
	return { runner, decideResult, end, rt };
}

/** The QA exhausted reason this run ends with when both QA starts were already used. */
export const gateQaExhaustedReason = (): string => exhaustedReason("qa");
