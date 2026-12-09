import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type DispatchHostConfig, trimTrailing } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";

/**
 * Returns the main checkout root when `dir` is a linked git worktree (`.git` file pointing into
 * `<common>/worktrees/<name>` or carrying a `commondir` file). Non-worktrees, submodules, and unreadable paths
 * return `undefined`.
 */
export function resolveWorktreeMainRepo(dir: string): string | undefined {
	let dotGit: string;
	try {
		dotGit = readFileSync(join(dir, ".git"), "utf8");
	} catch {
		// catch-ok: main checkout has a `.git` directory or path does not exist
		return undefined;
	}
	const gitdir = /^gitdir:\s*(.+)$/m.exec(dotGit)?.[1]?.trim();
	if (gitdir === undefined || gitdir === "") return undefined;
	const absGitDir = isAbsolute(gitdir) ? resolve(gitdir) : resolve(dir, gitdir);

	let commonDir: string | undefined;
	try {
		const rawCommon = readFileSync(join(absGitDir, "commondir"), "utf8").trim();
		if (rawCommon !== "") commonDir = isAbsolute(rawCommon) ? resolve(rawCommon) : resolve(absGitDir, rawCommon);
	} catch {
		// catch-ok: fall back to worktrees/<name> layout when commondir is absent
		if (basename(dirname(absGitDir)) === "worktrees") commonDir = resolve(absGitDir, "..", "..");
	}
	if (commonDir === undefined) return undefined;
	if (basename(commonDir) === ".git") return dirname(commonDir);
	// A main repo with `--separate-git-dir`: its git dir is `commonDir` itself, and `core.worktree` names the
	// checkout. No worktree entry means a bare repo: nothing to map.
	return coreWorktreeOf(commonDir);
}

/** A `core.worktree` value: a quoted value is unescaped per git's quoting and may carry a trailing comment; an unquoted value ends at `#`/`;`. */
function worktreeValueOf(raw: string): string {
	const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(raw);
	if (quoted !== null) return unescapeQuoted(quoted[1] ?? "");
	return raw.replace(/\s*[#;].*$/, "");
}

/** The escapes git allows in a quoted config value (`\"`, `\\`, `\n`, `\t`, `\b`); anything else keeps its backslash. */
function unescapeQuoted(inner: string): string {
	const unescaped: Record<string, string> = { n: "\n", t: "\t", b: "\b", '"': '"', "\\": "\\" };
	return inner.replace(/\\(.)/g, (_match, ch: string) => unescaped[ch] ?? `\\${ch}`);
}

/** `core.worktree` of a git dir's config (the checkout root of a `--separate-git-dir` main repo); a relative value
 * resolves against the git dir. Absent outside `[core]`, or an unreadable config, means bare / no checkout. */
function coreWorktreeOf(gitDir: string): string | undefined {
	let config: string;
	try {
		config = readFileSync(join(gitDir, "config"), "utf8");
	} catch {
		// catch-ok: no config to read a worktree from
		return undefined;
	}
	let inCore = false;
	let found: string | undefined;
	for (const line of config.split("\n")) {
		if (/^\s*\[/.test(line)) {
			// A trailing comment on the header still names the section (`[core] # note`).
			inCore = /^\s*\[core\]\s*(?:[#;].*)?$/i.test(line);
			continue;
		}
		if (!inCore) continue;
		const raw = /^\s*worktree\s*=\s*(.+?)\s*$/i.exec(line)?.[1];
		if (raw === undefined) continue;
		const value = worktreeValueOf(raw);
		if (value === "") continue;
		// Git is last-value-wins for a single-valued key: a hand-edited config keeps the stale line
		// above the corrected one, and the first match would map the worktree to the old checkout.
		found = value;
	}
	if (found === undefined) return undefined;
	return isAbsolute(found) ? resolve(found) : resolve(gitDir, found);
}

function matchExactRemoteRepo(
	needle: string,
	host: string,
	entry: Pick<DispatchHostConfig, "repos">,
	lanesLand?: Record<string, LaneLandRepoConfig>,
): string | undefined {
	for (const [local, remote] of Object.entries(entry.repos ?? {}))
		if (trimTrailing(local) === needle) return trimTrailing(remote);
	for (const [local, land] of Object.entries(lanesLand ?? {})) {
		if (trimTrailing(local) === needle) {
			const remote = land.remotes?.[host];
			if (remote !== undefined) return trimTrailing(remote);
		}
	}
	return undefined;
}

/**
 * Resolves a local repo path to the target host's checkout (`entry.repos` first, `lanes.land.*.remotes` fallback).
 * When `localRepo` is a linked git worktree not listed directly, resolves its main checkout root and retries.
 */
export function resolveRemoteRepo(
	localRepo: string,
	host: string,
	entry: Pick<DispatchHostConfig, "repos">,
	lanesLand?: Record<string, LaneLandRepoConfig>,
): string | undefined {
	const needle = trimTrailing(localRepo);
	const direct = matchExactRemoteRepo(needle, host, entry, lanesLand);
	if (direct !== undefined) return direct;
	const mainRepo = resolveWorktreeMainRepo(needle);
	if (mainRepo === undefined) return undefined;
	const normalizedMain = trimTrailing(mainRepo);
	if (normalizedMain === needle) return undefined;
	return matchExactRemoteRepo(normalizedMain, host, entry, lanesLand);
}
