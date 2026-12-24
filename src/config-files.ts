// The file-system side of the config: the bot home, its workspace, secret files, overlays and repositories.
import { spawnSync } from "node:child_process";
import {
	closeSync,
	lstatSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ConfigError, invalid } from "./config-schema";

export const HOME_MODE = 0o700;
export const SECRET_MODE = 0o600;

export function defaultHomeDir(env: Record<string, string | undefined> = process.env): string {
	// An empty value is "unset", never "" (which `resolve` would turn into the current directory).
	const raw = env.JABBU_HOME;
	if (!raw) return join(homedir(), ".jabbu");
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	// A relative value would resolve against the process cwd (and "~other/…" is never expanded): refuse it.
	if (!isAbsolute(raw)) throw new ConfigError("home_relative", "JABBU_HOME", "JABBU_HOME must be absolute");
	return raw;
}

/**
 * The realpath of `path`, or of its deepest existing ancestor with the missing rest appended (it may not exist yet).
 * `undefined` when a symlink loop (ELOOP) makes it unresolvable: such a path can never be created or used.
 */
export function realOrPending(path: string, depth = 0): string | undefined {
	if (depth >= 40) return undefined;
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") return undefined;
		try {
			if (lstatSync(absolute).isSymbolicLink())
				return realOrPending(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
			// catch-ok: not a readable link here; fall through to resolve the parent directory
		} catch {}
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		const resolved = realOrPending(parent, depth);
		return resolved === undefined ? undefined : join(resolved, basename(absolute));
	}
}

/** Whether `child` is `parent` or lies below it (both already resolved). */
function within(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Whether `workspaceDir` is the home, `config.json` or `secrets/` (or inside one), or holds the home or `secrets/`
 * below it, compared by realpath (qa-j #6/#1: a symlinked workspace or an ancestor of the home): the workspace root
 * would then hold the config or the token files (a procedure file under it could be a secret), or `mkdir` would
 * collide with config.json.
 */
export function workspaceOverlapsHome(homeDir: string, workspaceDir: string): boolean {
	const workspace = realOrPending(workspaceDir);
	const home = realOrPending(homeDir);
	const secrets = realOrPending(join(homeDir, "secrets"));
	const configFile = realOrPending(join(homeDir, "config.json"));
	// A symlink loop leaves nothing to compare (qa-l #3): the workspace cannot be created, so refuse it like an overlap.
	if (workspace === undefined || home === undefined || secrets === undefined || configFile === undefined) return true;
	return (
		within(workspace, home) || within(workspace, secrets) || within(configFile, workspace) || within(secrets, workspace)
	);
}

/** Home directories jabbu fills and empties itself: a workspace sharing one loses files to `gc`, a prune or a daemon start, or is backed up twice. */
const MANAGED_DIRS = [
	"lanes",
	"media",
	"sessions",
	"backups",
	"session-backups",
	"logs",
	"standby",
	"reviews",
	"repair",
] as const;

/** Why `workspaceDir` cannot be the workspace of `homeDir` and what to set instead; undefined when it can. */
export function workspaceConflict(homeDir: string, workspaceDir: string): string | undefined {
	const advice = `set it to ${join(homeDir, "workspace")} or a directory outside the home`;
	if (workspaceOverlapsHome(homeDir, workspaceDir)) return `overlaps the home, config.json or secrets/; ${advice}`;
	const workspace = realOrPending(workspaceDir);
	const managed = MANAGED_DIRS.find((name) => {
		const dir = realOrPending(join(homeDir, name));
		return workspace !== undefined && dir !== undefined && (within(dir, workspace) || within(workspace, dir));
	});
	return managed === undefined ? undefined : `overlaps ${managed}/, which jabbu fills and prunes; ${advice}`;
}

/** Why `overlay` cannot be handed to omp as `--config`: not a regular file or not readable (qa-l #1/#2), else undefined. */
export function overlayProblem(overlay: string): string | undefined {
	try {
		if (!statSync(overlay).isFile()) return "not a file";
		// A procfs "regular file" like /proc/self/mem stats as a file but fails to read.
		const fd = openSync(overlay, "r");
		try {
			readSync(fd, Buffer.alloc(1), 0, 1, 0);
		} finally {
			closeSync(fd);
		}
		return undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" ? "not a file" : `unreadable (${code ?? "error"})`;
	}
}

/** The home must be a directory of mode 0700 and a secret a regular file of mode 0600. */
export function checkEntry(path: string, kind: "home" | "secret"): void {
	const fail: (what: "missing" | "permissions", detail?: string) => never = (what, detail) => {
		throw new ConfigError(`${kind}_${what}`, path, detail);
	};
	let stat: Stats;
	try {
		stat = statSync(path);
	} catch {
		fail("missing");
	}
	if (kind === "home" && !stat.isDirectory()) fail("missing", "not a directory");
	// A FIFO or device in a secret's place would block its read for good.
	if (kind === "secret" && !stat.isFile()) fail("missing", "not a regular file");
	const mode = stat.mode & 0o777;
	const expected = kind === "home" ? HOME_MODE : SECRET_MODE;
	if (mode !== expected) fail("permissions", `mode=0${mode.toString(8)} expected=0${expected.toString(8)}`);
}

/** A 0600 secret file's trimmed content (`secret_missing` / `secret_permissions` otherwise). */
export function readSecretFile(path: string): string {
	checkEntry(path, "secret");
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		throw new ConfigError("secret_missing", path);
	}
}

/** A repository entry must be a git work tree with a commit now: a wrong path would otherwise fail mid-turn, long after startup. `boundMs` is how long git may take (tests shorten it). */
export function requireGitRepo(configPath: string, repo: string, field: string, boundMs = 10_000): void {
	let workTree = false;
	try {
		workTree = statSync(join(repo, ".git")).isDirectory() || statSync(join(repo, ".git")).isFile();
	} catch {
		workTree = false;
	}
	if (!workTree) invalid(configPath, field);
	// A repo without a commit never yields a HEAD (qa-l #19): require HEAD to resolve; the 10 s bound stops a wedged git hanging boot before any watchdog exists.
	if (
		spawnSync("git", ["-C", repo, "rev-parse", "--verify", "-q", "HEAD"], { stdio: "ignore", timeout: boundMs })
			.status !== 0
	)
		invalid(configPath, field);
}
