/**
 * [TASK] records outside the code repository: with `recordsRepo` set, a task's four
 * documents live in that checkout's `docs/tasks/<id>` (a remote task: its host's plain `recordsDir`, mirrored here) and
 * only the bot commits them there. A worker never commits them, and no task branch ever carries them.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText } from "../channel/text";
import { planPathsIn } from "../lanes/declared";
import { defaultGit, type GitRunner } from "../lanes/verify";
import { redactThenClip } from "../redact";
import { docsDirOf, docsDirUnder, type ParsedProgress, parseProgress } from "./docs";
import { type HostResult, resolveTaskHost, type TaskHostOps, type TaskResumeOps } from "./host";
import type { TaskRow } from "./ledger";
import {
	closedRecordsNoticeKey,
	insideWorktree,
	RECORDS_CLOSE_RETRY_MS,
	RECORDS_CLOSED_SKIP_BACKOFF_MS,
	RECORDS_TICKER_MAX_TRACKED,
	type RecordStatusResult,
	type RecordsCommit,
	recordClosedTasks,
} from "./records-closed";
import { checkResume, type ResumeCheck } from "./resume-check";

export {
	closedRecordsNoticeKey,
	insideWorktree,
	RECORDS_CLOSE_RETRY_MS,
	RECORDS_CLOSED_SKIP_BACKOFF_MS,
	type RecordsCommit,
	recordClosedTasks,
};

/** A host read that throws (unsafe input, ssh spawn) is a failed read like any other. */
export async function settled<T>(read: () => Promise<HostResult<T>>): Promise<HostResult<T>> {
	try {
		return await read();
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
}

/**
 * The pre-resume check (`checkResume` over PROGRESS.md and `progressLag`) and the `restated` value PROGRESS.md had
 * at this resume (`undefined` when it could not be read). Never throws: a failed read becomes a note.
 */
export async function readResumeCheck(
	ops: TaskHostOps & TaskResumeOps,
	row: TaskRow,
): Promise<{ check: ResumeCheck; restated: string | undefined }> {
	const file = await settled(() => ops.readFile(`${docsDirOf(row)}/PROGRESS.md`));
	const progress: HostResult<ParsedProgress> = !file.ok
		? file
		: file.value === undefined
			? { ok: false, error: "PROGRESS.md 없음" }
			: { ok: true, value: parseProgress(file.value) };
	const progressFile = `${docsDirOf(row)}/PROGRESS.md`;
	const lag = await settled(() => ops.progressLag({ worktree: row.worktree, taskId: row.taskId, progressFile }));
	return { check: checkResume(progress, lag), restated: progress.ok ? progress.value.restated : undefined };
}

/** The four documents of a task, in the order they are written. */
export const TASK_DOC_NAMES = ["context.md", "spec.md", "PROGRESS.md", "outcome.md"] as const;
/** A working task's records are committed at most this often (when their content changed). */
export const RECORDS_COMMIT_INTERVAL_MS = 30 * 60_000;
/** `index.lock` held by somebody else (the owner committing a spec in the same checkout): tries before giving up. */
const LOCK_TRIES = 3;

/** The records root a task's `docsDir` is under: `recordsRepo` for a local task, a host's `recordsDir` for a remote one. */
export function recordsRootOf(row: Pick<TaskRow, "taskId" | "docsDir">): string {
	return row.docsDir.slice(0, row.docsDir.length - docsDirUnder("", row.taskId).length);
}

/** One records commit at a time in this process: two tasks committing to one checkout would race on `index.lock`. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Commits `docs/tasks/<taskId>` of the records checkout as `message`, path-limited (the owner's other changes there are
 * never touched); nothing to commit is `clean`. Refuses unless `main` is checked out. Never throws: a records commit
 * failing must not fail the task, so the caller only logs it.
 */
export function commitRecords(
	input: { recordsRepo: string; taskId: string; message: string; prepare?: () => void },
	git: GitRunner = defaultGit,
): Promise<RecordsCommit> {
	const run = queue.then(() => commitNow(input, git));
	queue = run.catch(() => undefined);
	return run;
}

async function commitNow(
	{
		recordsRepo,
		taskId,
		message,
		prepare,
	}: { recordsRepo: string; taskId: string; message: string; prepare?: () => void },
	git: GitRunner,
): Promise<RecordsCommit> {
	if (!/^T-\d{8}-\d{2,}$/.test(taskId)) return { state: "failed", error: `unsafe task id: ${taskId}` };
	const dir = `docs/tasks/${taskId}`;
	const failed = (step: string, out: { stdout: string; stderr: string }): RecordsCommit => ({
		state: "failed",
		error: `git ${step}: ${redactThenClip(`${out.stderr}${out.stdout}`.trim(), 200)}`,
	});
	try {
		const head = await git(["-C", recordsRepo, "symbolic-ref", "-q", "--short", "HEAD"]);
		if (head.code !== 0 || head.stdout.trim() !== "main")
			return { state: "failed", error: `기록 저장소가 main이 아님(${head.stdout.trim() || "detached"})` };
		// A prepare step runs here, inside the queue: the write and its commit are one serialized unit.
		prepare?.();
		const status = await git(["-C", recordsRepo, "status", "--porcelain", "--untracked-files=all", "--", dir]);
		if (status.code !== 0) return failed("status", status);
		if (status.stdout.trim() === "") return { state: "clean" };
		for (let attempt = 1; ; attempt++) {
			const added = await git(["-C", recordsRepo, "add", "-A", "--", dir]);
			const committed =
				added.code === 0
					? await git(["-C", recordsRepo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message, "--", dir])
					: added;
			if (committed.code === 0) break;
			if (attempt >= LOCK_TRIES || !`${committed.stderr}${committed.stdout}`.includes("index.lock"))
				return failed(added.code === 0 ? "commit" : "add", committed);
			await Bun.sleep(200 * attempt); // sleep-ok: backing off another process's index.lock, not a test wait
		}
		const sha = await git(["-C", recordsRepo, "rev-parse", "HEAD"]);
		return sha.code === 0 ? { state: "committed", sha: sha.stdout.trim() } : failed("rev-parse", sha);
	} catch (error) {
		return { state: "failed", error: errorText(error) };
	}
}

/**
 * A remote task's records (its host's `recordsDir`) copied over `<recordsRepo>/docs/tasks/<id>` and committed there,
 * including the spec's `doc/plans` files. The remote copy is the original; a host that cannot be read skips this
 * round (`skipped`), the local snapshot stays. A document gone from the host is removed from the local copy (a read
 * that failed is not a missing document; a read that failed only for size mirrors a one-line note naming it
 * instead of skipping the round) — but all four gone at once means the host directory itself is gone, not four
 * deletions: the mirror skips then, so the local snapshot survives exactly when the first copy vanished. The mirror
 * is staged beside the task directory and swapped in by the commit queue's prepare step, so a failed write leaves the
 * local copy untouched and a commit never captures a half-written directory. Stale staging dirs (a kill between
 * staging and the cleanup) are reaped by the next mirror, when older than an hour.
 */
export async function mirrorRecords(
	row: Pick<TaskRow, "taskId" | "docsDir">,
	ops: Pick<TaskHostOps, "readFile" | "pathExists">,
	input: { recordsRepo: string; message: string },
	git: GitRunner = defaultGit,
): Promise<RecordsCommit | { state: "skipped"; error: string }> {
	reapStaleMirrorStaging(input.recordsRepo);
	const local = docsDirUnder(input.recordsRepo, row.taskId);
	const texts: Array<[string, string]> = [];
	const missing: string[] = [];
	for (const name of TASK_DOC_NAMES) {
		const read = await ops.readFile(`${row.docsDir}/${name}`);
		if (!read.ok && !read.error.endsWith(" is too large to read")) return { state: "skipped", error: read.error };
		if ((!read.ok ? read.error : read.value) === undefined) missing.push(name);
		else texts.push([name, (!read.ok ? read.error : read.value) as string]);
	}
	if (missing.length === TASK_DOC_NAMES.length) {
		const dir = await ops.pathExists(row.docsDir);
		if (!dir.ok) return { state: "skipped", error: dir.error };
		if (!dir.value) return { state: "skipped", error: `host records dir gone: ${row.docsDir}` };
	}
	// The spec's `doc/plans` files are part of the record too: mirror them like the four documents (an unreadable plan skips the round; a missing one is deleted from the local copy, and so is one the spec no longer names — an absent spec names none).
	const planTexts: Array<[string, string]> = [];
	const missingPlans: string[] = [];
	const spec = texts.find(([name]) => name === "spec.md")?.[1] ?? "";
	for (const path of planPathsIn(spec)) {
		const name = path.slice("doc/plans/".length);
		const read = await ops.readFile(`${row.docsDir}/plans/${name}`);
		if (!read.ok && !read.error.endsWith(" is too large to read")) return { state: "skipped", error: read.error };
		if ((!read.ok ? read.error : read.value) === undefined) missingPlans.push(name);
		else planTexts.push([name, (!read.ok ? read.error : read.value) as string]);
	}
	const staging = join(input.recordsRepo, "docs", "tasks", `.tmp-${row.taskId}-${randomUUID()}`);
	try {
		mkdirSync(staging, { recursive: true });
		for (const [name, text] of texts) writeFileSync(join(staging, name), text);
		if (planTexts.length > 0) mkdirSync(join(staging, "plans"), { recursive: true });
		for (const [name, text] of planTexts) writeFileSync(join(staging, "plans", name), text);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		return { state: "failed", error: errorText(error) };
	}
	try {
		return await commitRecords(
			{
				recordsRepo: input.recordsRepo,
				taskId: row.taskId,
				message: input.message,
				prepare: () => {
					mkdirSync(local, { recursive: true });
					if (planTexts.length > 0) mkdirSync(join(local, "plans"), { recursive: true });
					for (const [name] of texts) renameSync(join(staging, name), join(local, name)); // atomic-ok: 기록 미러(staging 디렉터리)를 파일별로 옮기는 교체다
					for (const [name] of planTexts) renameSync(join(staging, "plans", name), join(local, "plans", name));
					for (const name of missing) rmSync(join(local, name), { force: true });
					for (const name of missingPlans) rmSync(join(local, "plans", name), { force: true });
					// A plan the spec no longer names leaves the record with the host-deleted ones.
					const kept = new Set(planTexts.map(([name]) => name));
					if (existsSync(join(local, "plans"))) {
						for (const name of readdirSync(join(local, "plans")))
							if (name.endsWith(".md") && !kept.has(name)) rmSync(join(local, "plans", name), { force: true });
					}
				},
			},
			git,
		);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** A kill between staging and the `finally` leaves `docs/tasks/.tmp-*` behind: reap ones older than an hour. */
const STALE_MIRROR_STAGING_MS = 60 * 60_000;
function reapStaleMirrorStaging(recordsRepo: string): void {
	try {
		const dir = join(recordsRepo, "docs", "tasks");
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith(".tmp-")) continue;
			const path = join(dir, entry.name);
			if (Date.now() - statSync(path).mtimeMs >= STALE_MIRROR_STAGING_MS)
				rmSync(path, { recursive: true, force: true });
		}
	} catch {
		// Best-effort cleanup only: an unreadable tasks dir must not fail the mirror.
	}
}

/** The records of a task right now: the local checkout's copy, or a mirror of a remote task's. */
export function recordNow(
	row: Pick<TaskRow, "taskId" | "docsDir" | "host">,
	ops: Pick<TaskHostOps, "readFile" | "pathExists">,
	input: { recordsRepo: string; message: string },
	git: GitRunner = defaultGit,
): Promise<RecordsCommit | { state: "skipped"; error: string }> {
	// A local task's documents live under the repo they were registered in: when `recordsRepo` moved (a documented
	// reload), committing in the new repo would report `clean` for a directory that is not there at all.
	if (row.host === null && !row.docsDir.startsWith(`${input.recordsRepo.replace(/\/+$/, "")}/`))
		return Promise.resolve({
			state: "skipped",
			error: `records_repo_mismatch: ${row.taskId} lives under ${recordsRootOf(row)}, not ${input.recordsRepo}`,
		});
	return row.host === null
		? commitRecords({ recordsRepo: input.recordsRepo, taskId: row.taskId, message: input.message }, git)
		: mirrorRecords(row, ops, input, git);
}

/**
 * The sweep's records commits of a records-mode task: at once when its status differs from the one last recorded
 * (`review`, `blocked`, a resume), otherwise at most every `RECORDS_COMMIT_INTERVAL_MS` (a clean directory commits
 * nothing), reading `recordsRepo` from the live config. A failed or skipped commit is only logged; the next round tries
 * again — so a failure records no attempt, instead of buying the task 30 minutes of silence. Memory only: a restart
 * records once. The remembered attempts are bounded: closed tasks never visit the sweep again.
 */
export function recordsTicker(
	ctx: {
		options: { config: { recordsRepo?: string; dispatchHosts?: Record<string, { ssh: string }> } };
		clock: { now(): number };
		log: { warn(event: string, fields?: Record<string, unknown>): void };
	},
	ops: (row: TaskRow) => Pick<TaskHostOps, "readFile" | "pathExists">,
	git: GitRunner = defaultGit,
): (row: TaskRow) => Promise<RecordStatusResult> {
	const last = new Map<string, { status: string; at: number }>();
	return async (row) => {
		const repo = ctx.options.config.recordsRepo;
		if (repo === undefined || insideWorktree(row)) return;
		// A removed host is terminal (the close path already decided so): skip it here instead of letting
		// `resolveTaskHost` throw out of the ticker and abort the whole closed-retry pass.
		if (row.host !== null && !Object.hasOwn(ctx.options.config.dispatchHosts ?? {}, row.host)) return;
		const seen = last.get(row.taskId);
		const at = ctx.clock.now();
		if (seen?.status === row.status && at - seen.at < RECORDS_COMMIT_INTERVAL_MS) return;
		const result = await recordStatus(row, ops(row), repo, git);
		if (result?.state === "failed" || result?.state === "skipped") {
			// Not marked: the next round tries again instead of waiting out the interval on a transient failure.
			ctx.log.warn("records_commit_failed", { task: row.taskId, ...result });
			return result;
		}
		if (result === undefined) return;
		last.set(row.taskId, { status: row.status, at });
		if (last.size > RECORDS_TICKER_MAX_TRACKED) {
			const oldest = last.keys().next().value;
			if (oldest !== undefined) last.delete(oldest);
		}
		return result;
	};
}

/** The task host ops of `host` under a config's `dispatchHosts`, reading `doc/plans` from its `recordsRepo`. */
export const taskHostOf = (
	config: { dispatchHosts?: Record<string, { ssh: string }>; recordsRepo?: string },
	host: string | null,
) => resolveTaskHost(host, config.dispatchHosts, { recordsRepo: config.recordsRepo });

/**
 * `recordStatus` with the ops and `recordsRepo` of a config: the last commit of a closed task (`closeTaskAgent`). A
 * failed or skipped commit is warned here: the sweep never visits a closed task, so nobody else would see it.
 */
export const recordWithConfig = async (
	config: Parameters<typeof taskHostOf>[0],
	row: TaskRow,
	log: { warn(event: string, fields?: Record<string, unknown>): void },
	ledger?: { get?: (taskId: string) => TaskRow | undefined; recordNotice(taskId: string, key: string): boolean },
) => {
	const current = ledger?.get?.(row.taskId) ?? row;
	const result = await recordStatus(current, taskHostOf(config, current.host), config.recordsRepo);
	if (result !== undefined && (result.state === "failed" || result.state === "skipped"))
		log.warn("records_commit_failed", { task: current.taskId, ...result });
	else if (
		(current.status === "done" || current.status === "cancelled") &&
		(result?.state === "committed" || result?.state === "clean")
	)
		ledger?.recordNotice(current.taskId, closedRecordsNoticeKey(current.status));
	return result;
};

/**
 * One records commit of a records-mode task as it is now (`docs(task): <id> <status> 기록`); `undefined` outside records
 * mode. Never throws: a host that cannot be reached is a `failed` result. Also the last commit at a close (`done` by
 * the core landing, `tasks close`).
 */
export async function recordStatus(
	row: TaskRow,
	ops: Pick<TaskHostOps, "readFile" | "pathExists">,
	recordsRepo: string | undefined,
	git: GitRunner = defaultGit,
): Promise<RecordsCommit | { state: "skipped"; error: string } | undefined> {
	if (recordsRepo === undefined || insideWorktree(row)) return undefined;
	const message = `docs(task): ${row.taskId} ${row.status} 기록`;
	return await recordNow(row, ops, { recordsRepo, message }, git).catch((error: unknown) => ({
		state: "failed" as const,
		error: String(error),
	}));
}

/**
 * Undoes the records of a task whose start failed (records mode only; the worktree's own copy goes with the worktree):
 * the documents (the remote copy too) are removed, and when they were already committed, a commit removing them follows
 * (history is never rewritten). Best-effort per side: a failed remote removal still attempts the local removal and
 * the removal commit, and warns which side survived instead of aborting the whole rollback. Whether a removal commit
 * is needed is asked of the repo, not of the caller's `committed` flag: the sweep ticker can commit the same directory
 * first, so a flag from `writeTaskDocs` alone would leave the checkout dirty — committed history with the files gone.
 */
export async function rollbackRecords(
	row: Pick<TaskRow, "taskId" | "docsDir" | "worktree">,
	ops: Pick<TaskHostOps, "removeRecords">,
	recordsRepo: string | undefined,
	committed: boolean,
	git: GitRunner = defaultGit,
	log: { warn(event: string, fields?: Record<string, unknown>): void } = { warn: () => {} },
): Promise<RecordsCommit | undefined> {
	if (recordsRepo === undefined || insideWorktree(row)) return undefined;
	try {
		await ops.removeRecords(row.docsDir);
	} catch (error) {
		log.warn("records_rollback_failed", { task: row.taskId, side: "remote", error: errorText(error) });
	}
	try {
		rmSync(docsDirUnder(recordsRepo, row.taskId), { recursive: true, force: true });
	} catch (error) {
		log.warn("records_rollback_failed", { task: row.taskId, side: "local", error: errorText(error) });
	}
	if (!committed) {
		const tracked = await git(["-C", recordsRepo, "ls-files", "--", `docs/tasks/${row.taskId}`]);
		if (tracked.code !== 0) {
			// The probe itself failed: whether a removal commit is needed is unknown, so say so instead of
			// quietly leaving the checkout dirty — the caller cannot tell the removal was never recorded.
			log.warn("records_rollback_failed", {
				task: row.taskId,
				side: "local",
				error: `git ls-files failed: ${redactThenClip(`${tracked.stderr}${tracked.stdout}`.trim(), 200)}`,
			});
			return undefined;
		}
		if (tracked.stdout.trim() === "") return undefined;
	}
	const message = `docs(task): ${row.taskId} 시작 실패로 기록 되돌림`;
	const removed = await commitRecords({ recordsRepo, taskId: row.taskId, message }, git);
	if (removed.state === "failed")
		log.warn("records_rollback_failed", { task: row.taskId, side: "commit", error: removed.error });
	return removed;
}

/**
 * Where a new task's records go: `undefined` = its worktree (no `recordsRepo`), the records root otherwise, `null` =
 * refused (a remote host without `recordsDir`: records mode never falls back to a docs commit on the branch).
 */
export function recordsRootFor(
	recordsRepo: string | undefined,
	host: string | null,
	entry: { recordsDir?: string } | undefined,
): string | null | undefined {
	if (recordsRepo === undefined) return undefined;
	return host === null ? recordsRepo : (entry?.recordsDir ?? null);
}
