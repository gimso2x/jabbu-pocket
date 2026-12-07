import { join } from "node:path";
import { planPathsIn } from "../lanes/declared";
import { defaultGit, type GitRunner } from "../lanes/verify";
import { taskDocsCommitTitle } from "./docs";
import type { TaskHostOps } from "./host";
import type { TaskRow } from "./ledger";
import { readRegularFile } from "./read-regular-file";
import { recordNow } from "./records";
import { insideWorktree } from "./records-closed";

/** The worker prompt's view of the documents: where they are and whether the worker commits them with its steps. */
export const promptDocsOf = (row: Pick<TaskRow, "worktree" | "docsDir">) => ({
	docsDir: row.docsDir,
	recordsInRepo: insideWorktree(row),
});

/** What an agy worker trusts: its worktree, and the records directory when the documents are outside it. */
export const agyWorkspacesOf = (row: Pick<TaskRow, "worktree" | "docsDir">): string[] =>
	insideWorktree(row) ? [row.worktree] : [row.worktree, row.docsDir];

/**
 * Writes a new task's four documents to its `docsDir` and records them: the branch's first commit (`commitDocs`), or in
 * records mode the spec plans copied beside them and a records commit (only logged when it fails: the task goes on).
 * `recorded`: a records commit exists that a failed start must undo.
 */
export async function writeTaskDocs(
	row: TaskRow,
	ops: Pick<TaskHostOps, "writeFile" | "readFile" | "commitDocs" | "pathExists">,
	input: {
		docs: ReadonlyArray<readonly [string, string]>;
		recordsRepo: string | undefined;
		log: { warn(event: string, fields?: Record<string, unknown>): void };
	},
	git: GitRunner = defaultGit,
): Promise<{ ok: true; plans: string[]; recorded: boolean } | { ok: false; error: string }> {
	for (const [name, content] of input.docs) {
		const written = await ops.writeFile(`${row.docsDir}/${name}`, content);
		if (!written.ok) return written;
	}
	const { recordsRepo } = input;
	if (recordsRepo === undefined || insideWorktree(row)) {
		const committed = await ops.commitDocs({ worktree: row.worktree, taskId: row.taskId, branch: row.branch });
		return committed.ok ? { ok: true, plans: [], recorded: false } : committed;
	}
	const named = planPathsIn(input.docs.map(([, content]) => content).join("\n"));
	const plans = await copyPlans(named, row.docsDir, recordsRepo, ops);
	const records = await recordNow(row, ops, { recordsRepo, message: taskDocsCommitTitle(row.taskId) }, git);
	if (records.state !== "committed") input.log.warn("records_commit_failed", { task: row.taskId, ...records });
	return { ok: true, plans, recorded: records.state === "committed" };
}

/**
 * The `doc/plans/<name>.md` files a task names, read from the records checkout (a regular file inside it) and copied to
 * `<docsDir>/plans/<name>.md` so the worker reads the spec beside its documents. Returns the copied paths; a plan that
 * cannot be read or written is left out (the integrity check still reads it from `recordsRepo`).
 */
export async function copyPlans(
	paths: readonly string[],
	docsDir: string,
	recordsRepo: string,
	ops: Pick<TaskHostOps, "writeFile">,
): Promise<string[]> {
	const copied: string[] = [];
	for (const path of paths) {
		const text = await readRegularFile(join(recordsRepo, path), recordsRepo).catch(() => undefined);
		if (text === undefined) continue;
		const target = `${docsDir}/plans/${path.slice("doc/plans/".length)}`;
		if ((await ops.writeFile(target, text.toString("utf8"))).ok) copied.push(target);
	}
	return copied;
}
