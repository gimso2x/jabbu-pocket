import type { RunProcessResult } from "../omp/process-runner-types";
import { blobId } from "./hidden-changes";

/** One command on a lane's host (`exec` of `host.ts`). */
export type HostExec = (argv: string[], timeoutMs: number) => Promise<RunProcessResult>;

const HIDDEN_PATHS_MAX = 200;

/**
 * Whether a host worktree carries an edit `git status` cannot see: an index flag (`--assume-unchanged`,
 * `--skip-worktree`) hides a path whose disk content or mode differs from HEAD's. The local path asks
 * `hiddenChanges` (src/lanes/hidden-changes.ts), which stats the disk itself — a host worktree's disk is not
 * the bot's, so every probe here is a host command (git, plus `stat` for the disk mode and `readlink`).
 * `true` also when a probe cannot answer: a cleanliness gate that cannot tell must refuse, never assume clean.
 * A path missing on disk differs only under assume-unchanged; a sparse checkout leaves skip-worktree paths out on purpose.
 */
export async function hiddenOnHost(exec: HostExec, worktree: string, timeoutMs: number): Promise<boolean> {
	const git = (...args: string[]) => exec(["git", "-C", worktree, ...args], timeoutMs);
	const flagged = await git("ls-files", "-v", "-s", "-z");
	if (flagged.code !== 0 || flagged.timedOut) return true;
	let fileMode: boolean | undefined;
	let looked = 0;
	for (const entry of flagged.stdout.split("\0")) {
		const tag = entry[0];
		if (tag === undefined || tag === "" || !/[a-zS]/.test(tag)) continue;
		// `<tag> <mode> <object> <stage>\t<path>`
		const tab = entry.indexOf("\t");
		const mode = entry.slice(2, tab).split(" ")[0] ?? "";
		const path = entry.slice(tab + 1);
		// A gitlink (`160000`) is a directory on disk: `hash-object` cannot read it, so the submodule's own HEAD
		// answers the content question. One git cannot read keeps the refusal: cannot answer, never assume clean.
		if (mode === "160000") {
			const [sub, recorded] = await Promise.all([
				exec(["git", "-C", `${worktree}/${path}`, "rev-parse", "-q", "--verify", "HEAD"], timeoutMs),
				git("rev-parse", "-q", "--verify", `HEAD:${path}`),
			]);
			if (sub.code !== 0 || sub.timedOut || recorded.code !== 0 || sub.stdout.trim() !== recorded.stdout.trim())
				return true;
			continue;
		}
		// The raw mode (`%f`) says the kind of file in any locale, without following a link.
		const [stat, head] = await Promise.all([
			exec(["stat", "-c", "%f", `${worktree}/${path}`], timeoutMs),
			git("rev-parse", "-q", "--verify", `HEAD:${path}`),
		]);
		if (stat.timedOut) return true;
		if (stat.code !== 0) {
			if (tag !== "S" && tag !== "s") return true;
			continue;
		}
		if (head.code !== 0) return true;
		const recorded = head.stdout.trim();
		const bits = Number.parseInt(stat.stdout.trim(), 16);
		const kind = bits & 0o170000;
		if (looked >= HIDDEN_PATHS_MAX) return true;
		looked += 1;
		// `hash-object` follows a link and blocks on a FIFO or a device: only a regular file the index also holds as one.
		if (kind === 0o120000) {
			const link = await exec(["readlink", "-n", `${worktree}/${path}`], timeoutMs);
			if (mode !== "120000" || link.code !== 0 || blobId(Buffer.from(link.stdout), recorded) !== recorded) return true;
			continue;
		}
		if (kind !== 0o100000 || mode === "120000") return true;
		const disk = await git("hash-object", "--", path);
		if (disk.code !== 0 || disk.stdout.trim() !== recorded) return true;
		fileMode ??= (await git("config", "--bool", "core.fileMode")).stdout.trim() !== "false";
		// Without `core.fileMode` the disk's execute bit is not read, so the index's is not compared.
		const indexMode = !fileMode && mode === "100755" ? "100644" : mode;
		if ((fileMode && (bits & 0o100) !== 0 ? "100755" : "100644") !== indexMode) return true;
	}
	return false;
}
