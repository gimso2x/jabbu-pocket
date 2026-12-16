import { closeSync, fstatSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { JabbuConfig } from "../config";
import { killTree } from "../core/terminate-tree";
import type { Logger } from "../log";
import { openRegularFile } from "../safety/prompt-files";

/**
 * The HEAD of each configured repository before and after a conversation turn: a turn that moved one (it committed)
 * reaches the wiki turn notes. Only `git rev-parse HEAD` runs; the index, HEAD and the work tree are never touched. A
 * failed read is logged and skipped — it never blocks the turn.
 */

/**
 * The repositories a conversation turn reads the HEAD of for its turn note: `wikiNotes.repos` when listed, otherwise
 * the bot's own work repositories `taskAutoLand.repos` (a list of every repository would be unbounded and "all" cannot
 * be read). No `wikiNotes`, no repository: no git.
 */
export function turnNoteRepos(config: Pick<JabbuConfig, "wikiNotes" | "taskAutoLand">): string[] {
	const notes = config.wikiNotes;
	if (notes === undefined || notes.turns === false) return [];
	return notes.repos?.length ? notes.repos : (config.taskAutoLand?.repos ?? []);
}

export interface GitOutcome {
	code: number;
	stdout: string;
	stderr: string;
}

export interface GitRunOptions {
	/** Extra environment for this call. */
	env?: Record<string, string>;
	timeoutMs?: number;
}

export type GitRunner = (repo: string, args: readonly string[], options?: GitRunOptions) => Promise<GitOutcome>;

/** How long one git call may take before that repository is skipped. */
const GIT_TIMEOUT_MS = 5_000;

/** No call here means a pathspec pattern: a file named `:(glob)**` is that one file, not every file (qa-d M-1). */
const LITERAL_PATHSPECS = { GIT_LITERAL_PATHSPECS: "1" };

/**
 * Runs git in `repo`; a timeout is a non-zero outcome, never a throw (the caller decides what a failure means). An
 * inherited `GIT_*` (`GIT_DIR`, `GIT_WORK_TREE`) would point git at another repository, so none is passed on; extra
 * environment comes in through `options.env` only (qa-j #23). git runs in its own process group: at the deadline the
 * whole tree (a clean filter and what it started, which hold the pipes) is killed and the pipes are abandoned
 * (qa-j #70/#22).
 */
export const runGit: GitRunner = async (repo, args, options = {}) => {
	const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
	// The daemon's environment without any `GIT_*`: an inherited `GIT_DIR`/`GIT_WORK_TREE` would retarget git.
	const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	let timer: Timer | undefined;
	try {
		const proc = Bun.spawn(["git", "-C", repo, ...args], {
			env: { ...inherited, ...options.env, ...LITERAL_PATHSPECS },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
		});
		const timedOut = Promise.withResolvers<"timeout">();
		timer = setTimeout(() => {
			killTree(proc.pid, "SIGKILL");
			timedOut.resolve("timeout");
		}, timeoutMs);
		const finished = Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		] as const);
		const outcome = await Promise.race([finished, timedOut.promise]);
		if (outcome === "timeout") {
			finished.catch(() => undefined);
			return { code: 124, stdout: "", stderr: `git ${args[0] ?? ""} timed out after ${timeoutMs}ms` };
		}
		const [stdout, stderr, code] = outcome;
		return { code: code ?? 1, stdout, stderr };
	} catch (error) {
		return { code: 124, stdout: "", stderr: `git ${args[0] ?? ""} failed: ${String(error)}` };
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Only the HEAD of each repository, in parallel (a commit moves the head; uncommitted work does not count). A
 * repository that fails is logged as `turn_head_failed` and left out.
 */
const HEX_SHA = /^[0-9a-f]{40}$/i;

/** Reads a repo's HEAD SHA directly from .git (loose ref or detached); returns undefined to fall back to git. */
export function readGitHeadFast(repo: string): string | undefined {
	try {
		const dotGit = join(repo, ".git");
		const st = statSync(dotGit);
		let gitDir = dotGit;
		if (st.isFile()) {
			const raw = readSmallFile(dotGit)?.trim();
			if (raw === undefined || !raw.startsWith("gitdir:")) return undefined;
			gitDir = resolve(repo, raw.slice("gitdir:".length).trim());
		} else if (!st.isDirectory()) {
			return undefined;
		}
		const head = readSmallFile(join(gitDir, "HEAD"))?.trim();
		if (head === undefined) return undefined;
		if (HEX_SHA.test(head)) return head;
		if (!head.startsWith("ref:")) return undefined;
		const ref = head.slice("ref:".length).trim();
		if (!ref.startsWith("refs/") || ref.includes("..")) return undefined;
		for (const base of [gitDir, commonGitDir(gitDir)]) {
			if (!base) continue;
			// Loose ref may live in commondir or packed-refs; an unreadable one falls through.
			const sha = readSmallFile(join(base, ref))?.trim();
			if (sha !== undefined && HEX_SHA.test(sha)) return sha;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function commonGitDir(gitDir: string): string | undefined {
	const rel = readSmallFile(join(gitDir, "commondir"))?.trim();
	return rel ? resolve(gitDir, rel) : undefined;
}

const MAX_GIT_FILE_BYTES = 4096;

/** A git metadata file's text; undefined when it is not a regular file (a FIFO never blocks), over 4 KiB or unreadable. */
function readSmallFile(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openRegularFile(path);
		const size = fstatSync(fd).size;
		if (size > MAX_GIT_FILE_BYTES) return undefined;
		const buffer = Buffer.alloc(size);
		let got = 0;
		while (got < size) {
			const n = readSync(fd, buffer, got, size - got, got);
			if (n === 0) break;
			got += n;
		}
		return buffer.subarray(0, got).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export async function captureHeads(
	repos: readonly string[],
	options: { run?: GitRunner; log?: Logger } = {},
): Promise<Map<string, string>> {
	const run = options.run ?? runGit;
	const heads = new Map<string, string>();
	await Promise.all(
		repos.map(async (repo) => {
			if (options.run === undefined) {
				const fast = readGitHeadFast(repo);
				if (fast !== undefined) {
					heads.set(repo, fast);
					return;
				}
			}
			const outcome = await run(repo, ["rev-parse", "HEAD"]);
			if (outcome.code === 0) heads.set(repo, outcome.stdout.trim());
			else
				options.log?.warn("turn_head_failed", {
					repo,
					error: `git rev-parse HEAD: ${outcome.stderr.trim() || `exit ${outcome.code}`}`,
				});
		}),
	);
	return heads;
}

/** A turn's commits per repository, as `WikiNotes.recordTurn` takes them. */
export interface CommittedTurn {
	originKey: string;
	opRef: string;
	threadRef: string;
	rows: readonly { repo: string; headBefore: string; headAfter: string; endedAt: number }[];
	/** The dead turn had an answer to record even with no commits (a `repo=''` row). */
	answered?: boolean;
}

/** The rows of `before` whose HEAD moved in `after`: the commits a turn made. */
export function changedHeadRows(
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
	endedAt: number,
): CommittedTurn["rows"] {
	return [...before].flatMap(([repo, headBefore]) => {
		const headAfter = after.get(repo);
		return headAfter === undefined || headAfter === headBefore ? [] : [{ repo, headBefore, headAfter, endedAt }];
	});
}

/** The cursor holding a turn's before-HEADs: `wiki-turn-heads:<opRef>`, so its commits survive a restart. */
const TURN_HEADS_CURSOR_PREFIX = "wiki-turn-heads:";
const turnHeadsCursorKey = (opRef: string): string => `${TURN_HEADS_CURSOR_PREFIX}${opRef}`;

/** Persists a turn's before-HEADs under its op_ref; nothing when there are none to keep. */
export function saveTurnHeads(
	cursors: { setCursor(key: string, value: string): void },
	opRef: string,
	heads: ReadonlyMap<string, string> | undefined,
): void {
	if (heads !== undefined) cursors.setCursor(turnHeadsCursorKey(opRef), JSON.stringify([...heads]));
}

/** Drops a turn's before-HEADs when the turn ends: a restart must not record its commits again. */
export function dropTurnHeads(cursors: { deleteCursor(key: string): void }, opRef: string): void {
	cursors.deleteCursor(turnHeadsCursorKey(opRef));
}

/** The before-HEADs a cursor holds (`[[repo, sha], …]`); undefined when the stored value is not that shape. */
function parseTurnHeads(raw: string): Map<string, string> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed)) return undefined;
	const heads = new Map<string, string>();
	for (const entry of parsed) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string")
			return undefined;
		heads.set(entry[0], entry[1]);
	}
	return heads;
}

/**
 * Records a dead turn's commits in the wiki turn notes from its persisted before-HEADs: reads the current HEADs,
 * records the repositories that moved, and drops the cursor once the note is recorded (or once there is nothing to
 * record — a turn with no commits leaves nothing unless it was answered). A failed record keeps the cursor for the
 * next boot, so a crash during capture or record cannot lose the turn's commits. `endedAt` dates the rows — the
 * dispatch time, not the recovery time, so a turn cut before midnight is not filed under the recovery day; without a
 * recorder nothing is read.
 */
export async function flushDeadTurnHeads(
	deps: {
		store: {
			getCursor(key: string): string | undefined;
			deleteCursor(key: string): void;
			setCursor?(key: string, value: string): void;
		};
		headRunner?: GitRunner;
		log: Logger;
		now?: () => number;
		recordDeadTurnHeads?: (turn: CommittedTurn) => Promise<void>;
	},
	originKey: string,
	opRef: string,
	threadRef: string,
	options?: { endedAt?: number; answered?: boolean },
): Promise<void> {
	const raw = deps.store.getCursor(turnHeadsCursorKey(opRef));
	if (raw === undefined || deps.recordDeadTurnHeads === undefined) return;
	const before = parseTurnHeads(raw);
	if (before === undefined) {
		// Nothing to record from a corrupt cursor: dropping it only stops the warning repeating every boot.
		deps.store.deleteCursor(turnHeadsCursorKey(opRef));
		deps.log.warn("turn_head_cursor_bad", { origin: originKey, opRef });
		return;
	}
	try {
		const after = await captureHeads([...before.keys()], { run: deps.headRunner, log: deps.log });
		const rows = changedHeadRows(before, after, options?.endedAt ?? (deps.now ?? Date.now)());
		if (rows.length > 0 || options?.answered === true)
			await deps.recordDeadTurnHeads({ originKey, opRef, threadRef, rows, answered: options?.answered });
		const failedBefore = new Map([...before].filter(([repo]) => !after.has(repo)));
		if (failedBefore.size === 0) {
			deps.store.deleteCursor(turnHeadsCursorKey(opRef));
			return;
		}
		// A repo whose HEAD could not be read keeps its before-HEAD: the next boot retries only it.
		if (deps.store.setCursor !== undefined)
			saveTurnHeads({ setCursor: deps.store.setCursor.bind(deps.store) }, opRef, failedBefore);
		deps.log.warn("turn_head_capture_partial", { origin: originKey, opRef, repos: [...failedBefore.keys()] });
	} catch (error) {
		deps.log.warn("turn_head_failed", { origin: originKey, opRef, error: String(error) });
	}
}

/**
 * Drops `wiki-turn-heads:` cursors whose turn has no live row left. A record-then-delete crash window (a turn
 * recorded, then the process died before its cursor was dropped) leaves an orphan cursor behind, and nothing else
 * consumes it: the row is already settled, so no later boot re-reads it. Only a `pending`/`sending`/`dispatched`
 * row keeps a cursor — a live turn's before-HEADs must survive for its own record. Runs at boot, before any new
 * turn starts, so it never races a live turn. Returns how many cursors were dropped.
 */
export function sweepOrphanTurnHeads(deps: {
	store: {
		listCursorKeys(prefix: string): string[];
		listInbound(): Array<{ opRef: string | null; state: string }>;
		deleteCursor(key: string): void;
	};
	log: Logger;
}): number {
	const live = new Set(
		deps.store
			.listInbound()
			.filter((row) => row.state === "pending" || row.state === "sending" || row.state === "dispatched")
			.map((row) => row.opRef)
			.filter((opRef): opRef is string => opRef !== null),
	);
	let swept = 0;
	for (const key of deps.store.listCursorKeys(TURN_HEADS_CURSOR_PREFIX)) {
		const opRef = key.slice(TURN_HEADS_CURSOR_PREFIX.length);
		if (live.has(opRef)) continue;
		deps.store.deleteCursor(key);
		swept += 1;
		deps.log.info("turn_head_orphan_swept", { opRef });
	}
	return swept;
}
