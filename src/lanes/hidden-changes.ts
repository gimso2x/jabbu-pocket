import { lstatSync } from "node:fs";
import { join } from "node:path";

/** The one git call `hiddenChanges` needs (`GitRunner` of `verify.ts`, which imports this file). */
type Git = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const HIDDEN_PATHS_MAX = 200;

/** What `hiddenChanges` reads of a path on the lane's disk. */
interface DiskEntry {
	symlink: boolean;
	executable: boolean;
}

/**
 * `lstat` of one path on the disk the lane's git works on: the entry, `undefined` when nothing is there, or
 * `"unavailable"` when that disk cannot be read from here (a remote host's disk is not the bot's).
 */
export type DiskStat = (path: string) => Promise<DiskEntry | undefined | "unavailable">;

/** The bot's own disk. */
export const localDiskStat: DiskStat = async (path) => {
	try {
		const stats = lstatSync(path);
		return { symlink: stats.isSymbolicLink(), executable: (stats.mode & 0o100) !== 0 };
	} catch {
		return undefined;
	}
};

/** The git mode a path on disk has: a symlink, or a file with or without its owner's execute bit. */
function diskMode(entry: DiskEntry, fileMode: boolean): string {
	if (entry.symlink) return "120000";
	return fileMode && entry.executable ? "100755" : "100644";
}

/**
 * Paths whose index flag (`--assume-unchanged`, `--skip-worktree`) hides an edit from `git status`: the file on disk
 * differs from `HEAD`'s in content or in mode (the execute bit, unless `core.fileMode` is off, or a symlink in place
 * of a file: `hash-object` follows a link, so its content alone can match) — a path missing on disk differs only
 * under assume-unchanged; a sparse checkout leaves skip-worktree paths out on purpose. `{ failed }` when git cannot
 * say. Status alone calls such a tree clean. A `stat` of another host's disk may answer `{ unavailable }` when it
 * cannot read a flagged path: not a change, but not a clean tree either. Callers treat it as a failed claim naming
 * the path, not as an unavailable verification: the host answered git, only this path cannot be checked, so
 * retrying would never settle the claim — while a host git cannot reach still throws `VerifyUnavailableError` and
 * stays deferred.
 */
export async function hiddenChanges(git: Git, dir: string): Promise<string[] | { failed: string }>;
export async function hiddenChanges(
	git: Git,
	dir: string,
	stat: DiskStat,
): Promise<string[] | { failed: string } | { unavailable: string }>;
export async function hiddenChanges(
	git: Git,
	dir: string,
	stat: DiskStat = localDiskStat,
): Promise<string[] | { failed: string } | { unavailable: string }> {
	const flagged = await git(["-C", dir, "ls-files", "-v", "-s", "-z"]);
	if (flagged.code !== 0) return { failed: `git ls-files failed in ${dir}: ${flagged.stderr.trim().split("\n")[0]}` };
	const changed: string[] = [];
	let looked = 0;
	let fileMode: boolean | undefined;
	for (const entry of flagged.stdout.split("\0")) {
		const tag = entry[0];
		if (tag === undefined || tag === "" || !/[a-zS]/.test(tag)) continue;
		// `<tag> <mode> <object> <stage>\t<path>`
		const tab = entry.indexOf("\t");
		const mode = entry.slice(2, tab).split(" ")[0];
		const path = entry.slice(tab + 1);
		const onDisk = join(dir, path);
		const stats = await stat(onDisk);
		if (stats === "unavailable") return { unavailable: `cannot read ${path} on the lane's host` };
		const skipWorktree = tag === "S" || tag === "s";
		if (stats === undefined) {
			if (!skipWorktree) changed.push(path);
			continue;
		}
		// A gitlink (`160000`) is a directory on disk: `hash-object` cannot read it, so the submodule's own HEAD is
		// the content to compare; one git cannot read differs from HEAD's record or cannot be told apart from a change.
		if (mode === "160000") {
			const [sub, head] = [
				await git(["-C", onDisk, "rev-parse", "-q", "--verify", "HEAD"]),
				await git(["-C", dir, "rev-parse", "-q", "--verify", `HEAD:${path}`]),
			];
			if (sub.code !== 0 || head.code !== 0 || sub.stdout.trim() !== head.stdout.trim()) changed.push(path);
			continue;
		}
		if (looked >= HIDDEN_PATHS_MAX) {
			changed.push(`${path} (플래그가 ${HIDDEN_PATHS_MAX}개를 넘어 나머지는 대조하지 않았습니다)`);
			break;
		}
		looked += 1;
		const head = await git(["-C", dir, "rev-parse", "-q", "--verify", `HEAD:${path}`]);
		// A gitlink (`160000`) is a directory on disk, so `hash-object` cannot hash it: compare the submodule's
		// checked-out commit with the recorded one instead. An unreadable submodule stays conservative.
		if (mode === "160000") {
			const sub = await git(["-C", onDisk, "rev-parse", "-q", "--verify", "HEAD"]);
			if (head.code !== 0 || sub.code !== 0 || sub.stdout.trim() !== head.stdout.trim()) changed.push(path);
			continue;
		}
		const disk = await git(["-C", dir, "hash-object", "--", path]);
		if (disk.code !== 0 || head.code !== 0 || disk.stdout.trim() !== head.stdout.trim()) {
			changed.push(path);
			continue;
		}
		fileMode ??= (await git(["-C", dir, "config", "--bool", "core.fileMode"])).stdout.trim() !== "false";
		// Without `core.fileMode` the disk's execute bit is not read (diskMode says 100644), so the index's is not compared.
		const indexMode = !fileMode && mode === "100755" ? "100644" : mode;
		if (diskMode(stats, fileMode) !== indexMode) changed.push(path);
	}
	return changed;
}

/**
 * Why an empty rebase must not `reset --hard` in `dir`: a hidden edit survives the rebase, but the reset would
 * destroy it. `undefined` = nothing hidden, so the reset may run; a check that could not run is also a reason to skip.
 */
export async function hiddenResetNote(git: Git, dir: string): Promise<string | undefined> {
	const hidden = await hiddenChanges(git, dir);
	if ("failed" in hidden) return `숨긴 변경 확인 실패(${hidden.failed}) — reset --hard를 건너뜀`;
	if (hidden.length === 0) return undefined;
	return `숨긴 변경 ${hidden.slice(0, 5).join("; ")}${hidden.length > 5 ? "; ..." : ""}이 있어 reset --hard를 건너뜀`;
}

/**
 * Whether every file the claim (`baseSha..sha`) changed is also changed by the branch tip (`baseSha..tip`): the tip
 * can only stand in for the claim when it carries the claim's work. A claim with no file changes covers nothing.
 * Throws when git cannot list the files.
 */
export async function claimCoveredByTip(
	git: Git,
	dir: string,
	baseSha: string,
	sha: string,
	tip: string,
): Promise<boolean> {
	const files = async (to: string): Promise<Set<string>> => {
		const diff = await git(["-C", dir, "diff", "--name-only", baseSha, to]);
		if (diff.code !== 0)
			throw new Error(`git diff --name-only ${baseSha} ${to} 실패: ${diff.stderr.trim().split("\n")[0] ?? ""}`);
		return new Set(
			diff.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== ""),
		);
	};
	const claimFiles = await files(sha);
	if (claimFiles.size === 0) return false;
	// The claim is the tip: the same diff twice would list the same files.
	if (sha === tip) return true;
	const tipFiles = await files(tip);
	return [...claimFiles].every((file) => tipFiles.has(file));
}

/**
 * Why `origin` must not be pushed to: it is a local path (or `file://` URL) to a repository whose
 * `receive.denyCurrentBranch` is `ignore` or `updateInstead` and whose checked-out branch is the one being pushed —
 * a push would move its branch under its owner. `baseBranch` is the branch the push targets (the callers pass it);
 * without one it is read from `origin/HEAD`, and when that is missing the refusal stays conservative. A bare
 * repository, a checkout on another branch, and a detached HEAD are fine: nothing is checked out to move. A HEAD
 * that cannot be read in a non-bare repository stays a refusal. `undefined` = no `origin`, a remote URL, or
 * nothing dangerous. The task landing's `maybeLiveCheckout` is not reused: it would refuse every local bare
 * repository, and this module cannot import it (tasks/land.ts imports this module).
 */
export async function liveCheckoutRefusal(git: Git, repo: string, baseBranch?: string): Promise<string | undefined> {
	const origin = await git(["-C", repo, "remote", "get-url", "origin"]);
	if (origin.code !== 0) return undefined;
	const url = origin.stdout.trim().replace(/\/+$/, "");
	const path = url.startsWith("file://") ? url.slice("file://".length).replace(/^localhost/, "") : url;
	// A remote URL is not a local checkout; only an scp-like `host:path` without a `.git` ending is refused, as the
	// task landing refuses it. A `.git` ending is a bare repository by convention.
	if (!url.startsWith("file://") && url.includes("://")) return undefined;
	if (/^[^/\s]+:/.test(path)) {
		return path.endsWith(".git") ? undefined : `비베어 원격 가능성: origin ${url}`;
	}
	const deny = await git(["-C", repo, "-C", path, "config", "--get", "receive.denyCurrentBranch"]);
	const value = deny.stdout.trim();
	if (value !== "ignore" && value !== "updateInstead") return undefined;
	// A bare repository has no checkout to move: its HEAD is a symref, not a checked-out branch.
	const bare = await git(["-C", repo, "-C", path, "rev-parse", "--is-bare-repository"]);
	if (bare.stdout.trim() === "true") return undefined;
	// Only pushing the branch that is checked out in the origin endangers it.
	const branch = baseBranch ?? (await originHeadBranch(git, repo));
	const head = await git(["-C", repo, "-C", path, "symbolic-ref", "-q", "HEAD"]);
	const headRef = head.stdout.trim();
	if (head.code === 0 && headRef !== "") {
		if (branch === undefined) return `비베어 원격 가능성: origin ${url} (receive.denyCurrentBranch=${value})`;
		return headRef === `refs/heads/${branch}`
			? `비베어 원격 가능성: origin ${url} (receive.denyCurrentBranch=${value}, ${branch} 체크아웃 중)`
			: undefined;
	}
	// HEAD is not a symref: detached (HEAD itself resolves) or unreadable (it does not).
	const resolved = await git(["-C", repo, "-C", path, "rev-parse", "--verify", "-q", "HEAD"]);
	if (resolved.code === 0) return undefined;
	return `비베어 원격 가능성: origin ${url} (receive.denyCurrentBranch=${value})`;
}

/** The branch `origin/HEAD` names in `repo`, if it names one. */
async function originHeadBranch(git: Git, repo: string): Promise<string | undefined> {
	const head = await git(["-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
	if (head.code !== 0) return undefined;
	const branch = head.stdout.trim().replace(/^origin\//, "");
	return branch === "" ? undefined : branch;
}
