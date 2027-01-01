import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { failureLine, GitOutputCapError, type GitResult, type GitRunner, gitRunner } from "../lanes/verify";
import { redact } from "../redact";
import { unquoteGitPath } from "./git-quoted-path";

/**
 * `api/diff?lane=<name>`: the change an owner is about to merge, read-only, per request, never cached. The range is
 * the one the independent review and the auto-land gate judge: the lane's `merge-base(base, sha)..sha` (not
 * `meta.baseSha`, which `!reopen` moves).
 */

export const DIFF_TOTAL_MAX = 400 * 1024;
export const DIFF_FILE_MAX = 60 * 1024;
const GIT_TIMEOUT_MS = 10_000;

export interface DiffFile {
	/** Repository-relative. */
	path: string;
	added: number;
	deleted: number;
	binary: boolean;
	/** Masked unified hunks (`@@ … @@` and the lines after); empty for a binary file. */
	hunks: string;
}

export type DiffSubject = { lane: string };

type Miss = {
	ok: false;
	error: "no_database" | "unknown_lane" | "no_claim";
};
export type DiffAnswer =
	| { ok: true; subject: string; base: string; sha: string; files: DiffFile[]; truncated: boolean }
	| Miss
	| { ok: false; error: "diff_too_large" };

interface Range {
	repo: string;
	/** Full ref of the branch the change lands on. */
	baseRef: string;
	sha: string;
	label: string;
}

/** Cuts at a line start under `max` characters. */
function cut(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, Math.max(text.lastIndexOf("\n", max), 0) || max);
}

/** The path of a `diff --git a/P b/P` header remainder (renames are off, so both sides name the same path). */
function headerPath(rest: string): string {
	if (!rest.startsWith('"')) return rest.slice(2, (rest.length - 5) / 2 + 2);
	return unquoteGitPath(rest)?.replace(/^a\//, "") ?? rest.slice(3);
}

/** Splits `git diff` output only at LF boundaries before `diff --git ` (never after bare `\r`, `\u2028`, or `\u2029`). */
function splitDiffChunks(text: string): string[] {
	const header = "diff --git ";
	const needle = `\n${header}`;
	const starts = text.startsWith(header) ? [0] : [];
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
		starts.push(at + 1);
	}
	return starts.map((start, index) => text.slice(start + header.length, starts[index + 1]));
}

/** Splits `git diff` output into files; counts come from the whole text, the hunks are masked and capped. */
export function parseDiff(text: string): { files: DiffFile[]; truncated: boolean } {
	const files: DiffFile[] = [];
	let truncated = false;
	let budget = DIFF_TOTAL_MAX;
	for (const chunk of splitDiffChunks(text)) {
		const lines = chunk.split("\n");
		const first = lines.shift() ?? "";
		const binary = lines.some((line) => line.startsWith("Binary files ") || line === "GIT binary patch");
		const at = lines.findIndex((line) => line.startsWith("@@"));
		const body = binary || at < 0 ? [] : lines.slice(at);
		let added = 0;
		let deleted = 0;
		for (const line of body) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) deleted++;
		}
		let hunks = redact(body.join("\n").trimEnd());
		const room = Math.min(DIFF_FILE_MAX, Math.max(budget, 0));
		if (hunks.length > room) truncated = true;
		hunks = cut(hunks, room);
		budget -= hunks.length;
		files.push({ path: headerPath(first), added, deleted, binary, hunks });
	}
	return { files, truncated };
}

function resolveLane(db: Database, name: string): Range | Miss {
	const row = db.query<{ meta: string }, [string]>("SELECT meta FROM lanes WHERE name = ?").get(name);
	if (row === null) return { ok: false, error: "unknown_lane" };
	const meta = JSON.parse(row.meta) as { repo?: string; baseBranch?: string; sha?: string };
	if (meta.sha === undefined || meta.repo === undefined || meta.baseBranch === undefined)
		return { ok: false, error: "no_claim" };
	return {
		repo: meta.repo,
		baseRef: `refs/heads/${meta.baseBranch}`,
		sha: meta.sha,
		label: `lane:${name}`,
	};
}

/** Throws when git fails (the server answers 500 `diff_failed`); a diff past the raw cap answers `diff_too_large`. */
export async function readDiff(
	homeDir: string,
	subject: DiffSubject,
	git: GitRunner = gitRunner(GIT_TIMEOUT_MS, DIFF_TOTAL_MAX * 4, { localReadOnly: true }),
): Promise<DiffAnswer> {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, error: "no_database" };
	const db = new Database(dbPath, { readonly: true, strict: true });
	let range: Range | Miss;
	try {
		range = resolveLane(db, subject.lane);
	} finally {
		db.close();
	}
	if ("ok" in range) return range;
	const merge = await git(["-C", range.repo, "merge-base", range.baseRef, range.sha]);
	const base = merge.stdout.trim();
	if (merge.code !== 0 || base === "")
		throw new Error(`merge-base failed in ${range.repo} (${range.baseRef}..${range.sha}): ${failureLine(merge)}`);
	const full: GitResult | undefined = await git([
		"-C",
		range.repo,
		"-c",
		"core.quotepath=false",
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"--no-renames",
		"--unified=3",
		`${base}..${range.sha}`,
	]).catch((error: unknown) => {
		if (error instanceof GitOutputCapError) return undefined;
		throw error;
	});
	if (full === undefined) return { ok: false, error: "diff_too_large" };
	if (full.code !== 0)
		throw new Error(`git diff failed in ${range.repo} (${base}..${range.sha}): ${failureLine(full)}`);
	return { ok: true, subject: range.label, base, sha: range.sha, ...parseDiff(full.stdout) };
}
