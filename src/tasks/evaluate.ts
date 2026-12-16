import type { TaskCheck, TaskCheckRequest } from "../lane-meta-deps";
import { planPathsIn } from "../lanes/declared";
import { type OldBlockAt, oldBlockLookup } from "../lanes/old-block-lookup";
import { redactThenClip } from "../redact";
import { compileCommandGlob, matchDeniedArgv } from "../safety/command-glob";
import type { TaskCheckRunner } from "./check-runner";
import { checkTask, type TaskChecksPending, type TaskChecksRun, type TaskJudgement } from "./checker";
import { docsDirOf } from "./docs";
import type { TaskHostOps } from "./host";
import type { TaskChecks, TaskLedger, TaskRow } from "./ledger";
import { diffFiles, pathRiskFloor } from "./protected-paths";
import {
	CHECK_JOB_TIMEOUT_MS,
	CHECK_TIMEOUT_MS,
	JOB_TIMEOUT_DETAIL,
	parseSignal,
	runSignal,
	type Signal,
	type SignalCheck,
	SignalFileRejected,
} from "./signals";

export type ExtraDenyCommands = readonly string[] | (() => readonly string[] | undefined);

export type TaskEvaluation = { ok: true; judgement: TaskJudgement } | { ok: false; error: string };

/**
 * Where a task's check results at one HEAD are kept between judgements (a new HEAD replaces the entry): the sweep's
 * `ledgerTaskChecks` survive a restart, and the merge-time re-judgement reads the same ledger cache, so a check that
 * passed at this HEAD is not run again; `memoryTaskChecks` is the fresh-cache variant for callers without a ledger.
 */
export interface TaskCheckCache {
	read(taskId: string): TaskChecks | null;
	write(taskId: string, value: TaskChecks): void;
}

/** The sweep's cache: the task's `check_json`, read fresh at each judgement. */
export function ledgerTaskChecks(ledger: TaskLedger): TaskCheckCache {
	return {
		read: (taskId) => ledger.get(taskId)?.checks ?? null,
		write: (taskId, value) => ledger.recordChecks(taskId, value),
	};
}

/** A cache that starts empty and forgets with the object; nothing reaches the ledger. */
export function memoryTaskChecks(): TaskCheckCache {
	const entries = new Map<string, TaskChecks>();
	return { read: (taskId) => entries.get(taskId) ?? null, write: (taskId, value) => void entries.set(taskId, value) };
}

const CHECK_CHANGED_WORKTREE =
	"[check:] 명령이 worktree를 변경했습니다(커밋·파일 생성) — 검사는 worktree를 바꾸지 않아야 합니다. 변경을 정리(커밋하거나 지움)한 뒤 다시 알리세요";
const UNCOMMITTED = "미커밋 변경이 있어 check를 미룹니다";
const WORKTREE_MOVED = "판정 도중 worktree가 바뀌었습니다 — 다음 스윕에서 다시 봅니다";

/**
 * Runs the checks at `worktree`'s HEAD; uncommitted changes defer them. `resultsAt(head)` hands back the signal
 * results already known at that HEAD (filled in place as signals run, except inconclusive ones), so the same commit is
 * never checked twice — a timed-out signal is run again.
 * Shared by the task sweep and the work lanes; host failures throw. An aborted `signal` kills the running check and
 * throws before the next one (what ran is then no verdict). `verified` skips the start HEAD read.
 */
export async function runWorktreeChecks(
	ops: TaskHostOps,
	worktree: string,
	resultsAt: (head: string) => Map<string, SignalCheck>,
	requests: readonly TaskCheckRequest[],
	signal?: AbortSignal,
	verified?: { sha: string; clean: boolean },
	extraDenyCommands?: ExtraDenyCommands,
): Promise<TaskChecksRun> {
	const startedAt = Date.now();
	const head = verified ?? (await ops.headOf(worktree));
	if (!head.clean) return { deferred: UNCOMMITTED, head: head.sha };
	const known = resultsAt(head.sha);
	const denyRaw = typeof extraDenyCommands === "function" ? extraDenyCommands() : extraDenyCommands;
	const denyGlobs = (denyRaw ?? [])
		.map((pattern) => compileCommandGlob(pattern))
		.filter((glob): glob is NonNullable<typeof glob> => glob !== null);
	const denied = (rawSignal: string): SignalCheck | undefined => {
		if (denyGlobs.length === 0) return undefined;
		let parsed: Signal;
		try {
			parsed = parseSignal(rawSignal);
		} catch {
			return undefined;
		}
		if (parsed.kind !== "command") return undefined;
		const hit = denyGlobs.find((glob) => matchDeniedArgv(glob, parsed.argv));
		if (hit === undefined) return undefined;
		return {
			signal: rawSignal,
			ok: false,
			detail: redactThenClip(`owner_deny: ${hit.pattern} — ${parsed.argv.join(" ")}`, 240),
		};
	};
	const io = {
		runCheck: (argv: string[]) =>
			ops.runCheck({ worktree, argv, timeoutMs: CHECK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }),
		readBytes: async (path: string) => {
			const read = await ops.readBytes(`${worktree}/${path}`, worktree);
			// A guard refusal (symlink, non-regular, too large, outside the worktree) is the same on every read: a failed check.
			if (!read.ok && read.deterministic === true) throw new SignalFileRejected(redactThenClip(read.error, 240));
			if (!read.ok) throw new Error(`cannot read ${path}: ${read.error}`);
			return read.value;
		},
	};
	const results: TaskCheck[] = [];
	const ran: string[] = [];
	// One at a time: two test suites racing in one worktree would judge each other.
	for (const request of requests) {
		const blocked = denied(request.signal);
		let result: SignalCheck | undefined;
		if (blocked !== undefined) {
			known.delete(request.signal);
			result = blocked;
		} else result = known.get(request.signal);
		if (result === undefined && Date.now() - startedAt >= CHECK_JOB_TIMEOUT_MS)
			result = { signal: request.signal, ok: false, detail: JOB_TIMEOUT_DETAIL, inconclusive: true };
		if (result === undefined) {
			signal?.throwIfAborted();
			result = await runSignal(request.signal, io);
			// A killed, timed-out or tool-missing (exit 127) check is not remembered: the next judgement runs it again.
			signal?.throwIfAborted();
			if (!result.inconclusive && !result.toolMissing) {
				known.set(request.signal, result);
				ran.push(request.signal);
			}
		}
		results.push({
			id: request.id,
			signal: request.signal,
			ok: result.ok,
			detail: result.detail,
			...(result.inconclusive ? { inconclusive: true as const } : {}),
			...(result.toolMissing ? { toolMissing: true as const } : {}),
		});
	}
	// A worktree that changed during the run (a commit, a written file) judged a tree that is no longer the claim:
	// its results are not remembered, and the judgement says why instead of blaming the next, "uncommitted" tree.
	const after = await ops.headOf(worktree);
	if (after.sha !== head.sha || !after.clean) {
		for (const text of ran) known.delete(text);
		return { deferred: ran.length === 0 ? WORKTREE_MOVED : CHECK_CHANGED_WORKTREE, head: head.sha };
	}
	return { head: head.sha, results };
}

/**
 * The task's checks through `cache`: stored results count only at the HEAD they ran at, a new HEAD starts empty. A
 * finished run stores that HEAD's results in one write (replacing the entry even when none is left); an aborted or
 * failed run stores nothing, an uncommitted worktree never reaches the HEAD read and keeps the entry.
 */
export async function runTaskChecks(
	row: TaskRow,
	ops: TaskHostOps,
	cache: TaskCheckCache,
	requests: readonly TaskCheckRequest[],
	signal?: AbortSignal,
	verified?: { sha: string; clean: boolean },
	extraDenyCommands?: ExtraDenyCommands,
): Promise<TaskChecksRun> {
	const stored = cache.read(row.taskId);
	let at: { head: string; known: Map<string, SignalCheck> } | undefined;
	const run = await runWorktreeChecks(
		ops,
		row.worktree,
		(head) => {
			const known = new Map<string, SignalCheck>();
			if (stored?.head === head) for (const result of stored.results) known.set(result.signal, result);
			at = { head, known };
			return known;
		},
		requests,
		signal,
		verified,
		extraDenyCommands,
	);
	if (at !== undefined) cache.write(row.taskId, { head: at.head, results: [...at.known.values()] });
	return run;
}

/** Checks for a task through the runner: results already cached at the HEAD answer at once, otherwise a job is asked
 * for and the judgement is `pending` — it never waits for a check process. A job that ended without a verdict answers
 * with its run (or throws its error) until it may run again. The runner must serve the task's host (local and remote
 * tasks have separate queues); without one the checks run in place, as before. */
async function queuedTaskChecks(
	row: TaskRow,
	ops: TaskHostOps,
	cache: TaskCheckCache,
	requests: readonly TaskCheckRequest[],
	runner: TaskCheckRunner,
	extraDenyCommands?: ExtraDenyCommands,
): Promise<TaskChecksRun | TaskChecksPending> {
	const head = await ops.headOf(row.worktree);
	if (!head.clean) return { deferred: UNCOMMITTED };
	const stored = cache.read(row.taskId);
	const cached = stored?.head === head.sha ? stored.results : [];
	if (requests.every((request) => cached.some((result) => result.signal === request.signal)))
		return runTaskChecks(row, ops, cache, requests, undefined, head, extraDenyCommands);
	const state = runner.request(row.taskId, head.sha);
	if (state.state === "settled") return state.run;
	if (state.state === "failed") throw new Error(state.error);
	if (state.state === "stopped") return { pending: "check 중단됨" };
	return { pending: state.state === "running" ? "check 실행 중" : `check 대기 ${state.position}번째` };
}

/** The branch diff from `integrityBase` else `baseSha` (a failed read defers the classification) and the declared text: context.md and the `doc/plans/*.md` it names. */
async function readBranchDiff(
	row: TaskRow,
	ops: TaskHostOps,
	spec: string | undefined,
	integrityBase?: string | (() => Promise<string | undefined>),
): Promise<{ diff: string; declared: string; oldBlockAt?: OldBlockAt } | { error: string }> {
	if (row.baseSha === null) return { error: "no_base" };
	const base = (typeof integrityBase === "function" ? await integrityBase() : integrityBase) ?? row.baseSha;
	const read = await ops.branchDiff({ worktree: row.worktree, branch: row.branch, baseSha: base });
	if (!read.ok) return { error: read.error };
	const context = await ops.readFile(`${docsDirOf(row)}/context.md`);
	const texts = [context.ok ? (context.value ?? "") : ""];
	for (const path of planPathsIn(`${spec ?? ""}\n${texts[0]}`)) {
		const plan = await ops.readPlan(path, row.worktree);
		if (plan.ok && plan.value !== undefined) texts.push(plan.value);
	}
	// Old files are read at `base` only for hunks that delete a guard word; a failed read leaves that file unknown.
	const readOld = async (path: string): Promise<string | undefined> => {
		const shown = await ops.fileAtBase?.({ worktree: row.worktree, baseSha: base, path });
		return shown?.ok ? shown.value : undefined;
	};
	return { diff: read.value, declared: texts.join("\n"), oldBlockAt: await oldBlockLookup(read.value, readOld) };
}

/**
 * Reads spec.md, PROGRESS.md and outcome.md from the task's host and judges them. Any read that cannot be answered
 * (host down, timeout) is a failed evaluation — never a verdict; a file that is simply absent is judged as absent.
 * `checks` (the sweep's cache) turns on the `[check: …]` runs and the branch-diff integrity read (from `integrityBase`,
 * else `baseSha`); other readers (CLI, dashboard) judge the documents only. With a `runner`, a task's missing check
 * results are queued there (the judgement is pending); without one they run in place.
 */
export async function evaluateTask(
	row: TaskRow,
	ops: TaskHostOps,
	checks?: TaskCheckCache,
	runner?: TaskCheckRunner,
	integrityBase?: string | (() => Promise<string | undefined>),
	extraDenyCommands?: ExtraDenyCommands,
): Promise<TaskEvaluation> {
	const dir = docsDirOf(row);
	const { baseSha, worktree, branch } = row;
	try {
		const [spec, progress, outcome] = await Promise.all(
			["spec.md", "PROGRESS.md", "outcome.md"].map((name) => ops.readFile(`${dir}/${name}`)),
		);
		for (const read of [spec, progress, outcome])
			if (read === undefined || !read.ok) return { ok: false, error: read?.ok === false ? read.error : "read failed" };
		const text = (read: typeof spec): string | undefined => (read?.ok ? read.value : undefined);
		// The integrity read's diff also gives the branch's protected-path floor (the auto-merge's `pathFloorBlockers`).
		let changed: string[] | undefined;
		const integrity = async () => {
			const read = await readBranchDiff(row, ops, text(spec), integrityBase);
			if ("diff" in read) changed = diffFiles(read.diff);
			return read;
		};
		const judgement = await checkTask({
			snapshot: row.acceptance,
			spec: text(spec),
			progress: text(progress),
			outcome: text(outcome),
			commitCheck: async (hash) =>
				baseSha === null ? "no_base" : ops.commitOnTaskBranch({ worktree, branch, baseSha, hash }),
			...(checks === undefined
				? {}
				: {
						runChecks: (requests) =>
							runner !== undefined
								? queuedTaskChecks(row, ops, checks, requests, runner, extraDenyCommands)
								: runTaskChecks(row, ops, checks, requests, undefined, undefined, extraDenyCommands),
						integrity,
					}),
		});
		// A branch touching no protected path leaves the judgement exactly as without the integrity read.
		const pathRisk = changed === undefined ? undefined : pathRiskFloor(changed);
		const unprotected = pathRisk === undefined || pathRisk.floor === "L0";
		return { ok: true, judgement: unprotected ? judgement : { ...judgement, pathRisk } };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
