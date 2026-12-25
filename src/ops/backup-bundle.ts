import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildScrubbedChildEnv } from "../omp/env";
import { BackupError } from "./backup-error";
import { refuseSecretFile, secretInodes, secretLinkProblem, treeBytes } from "./backup-tree";

/**
 * What the daily bundle carries next to the ledger: the omp session originals (the bot's conversation memory), the
 * config, and the non-git `workspace/` (persona, retros) and `scripts/` (monitor collectors). `<home>/secrets` is deliberately NOT on this list — backups must never grow a copy of the tokens.
 * Exported so `jabbu-pocket doctor` can tell "nothing to bundle" (a ledger-only home) from "should have bundled".
 */
export const BUNDLE_SOURCES = ["sessions", "config.json", "workspace", "scripts"] as const;
/**
 * omp's per-session temp dirs, written next to the `.jsonl` under `sessions/<origin>/<epoch>/<session>/`: attached
 * blobs and the session's `local/` scratch space. They are reproducible droppings — most of a lived-in home's bytes —
 * and not conversation memory, so the bundle leaves them out of both the size count and the tar.
 */
const SESSION_TEMP_DIRS = ["blobs", "local"];
/**
 * Bound on the bundle's `tar -czf`: a healthy tar finishes far inside it (the bundle is capped at 512 MiB), so a
 * tar wedged on a hung filesystem or behind a lock cannot hang `jabbu backup` forever. Same bound as the
 * boot-backup worker (`BOOT_BACKUP_TIMEOUT_MS`); that path is bounded by the worker, the CLI/daily path is not.
 */
export const TAR_CREATE_TIMEOUT_MS = 10 * 60_000;
/** Bound on the bundle's `tar -tzf` verification listing: listing only decompresses, so it gets the shorter bound. */
export const TAR_LIST_TIMEOUT_MS = 5 * 60_000;

export interface PendingBundle {
	tmp: string;
	target: string;
	/** Files and directories (from the home) that were deleted while the bundle was made, so it does not carry them. */
	skipped: string[];
}

/** GNU tar's warnings that still leave a complete archive of what is there: a live file grew or went, a socket was left out. */
const LIVE_FILE_WARNING = /^tar: (.+): (?:file changed as we read it|socket ignored|(File removed before we read it))$/;
/** tar runs per bundle: another one while files go missing, since a file only renamed is reported as removed too. */
const TAR_ATTEMPTS = 3;
/** Those warnings in English whatever the host's language, with names still printed as UTF-8. */
const TAR_LOCALE = { LC_ALL: "C.UTF-8", LANGUAGE: "" };

/**
 * The names tar found deleted when `tar -c` made a complete archive: exit 0, or exit 1 whose every stderr line is a
 * live-file warning. `undefined` for anything else, a failure.
 */
function tarCreateSkipped(exitCode: number | null, stderr: string): string[] | undefined {
	if (exitCode === 0) return [];
	if (exitCode !== 1) return undefined;
	const lines = stderr.split("\n").filter((line) => line.trim() !== "");
	const warnings = lines.map((line) => LIVE_FILE_WARNING.exec(line));
	if (lines.length === 0 || warnings.includes(null)) return undefined;
	return warnings.flatMap((match) => (match?.[2] === undefined ? [] : [match[1] as string]));
}

/**
 * `Bun.spawnSync` with a `timeout` kills the child with SIGTERM and reports no exit code (verified live: a
 * `sleep 5` with a 200 ms timeout comes back `exitCode: null, signalCode: "SIGTERM"`, with no `timedOut` flag).
 * Anything else killed the same way is reported as a timeout too — the only killer on this path is the timeout.
 */
function tarTimedOut(result: { exitCode: number | null; signalCode?: unknown }): boolean {
	return result.exitCode === null && result.signalCode === "SIGTERM";
}

/** `relPath` (from the sessions root) of a session's temp dir: `/origin/epoch/session/(blobs|local)`, nothing deeper. */
function sessionTempDir(relPath: string): boolean {
	const parts = relPath.split("/");
	return parts.length === 5 && SESSION_TEMP_DIRS.includes(parts[4] as string);
}

/** tar `--exclude` patterns for one sessions root: `<root>/<origin>/<epoch>/<session>/(blobs|local)`, a glob metacharacter in `root` escaped. */
function sessionTempExcludes(root: string): string[] {
	return SESSION_TEMP_DIRS.map((name) => `--exclude=${root.replace(/[\\*?[\]]/g, "\\$&")}/*/*/*/${name}`);
}

/**
 * Tars the bundle sources (`sessions/`, `config.json`, `workspace/`, `scripts/`) of `<homeDir>` into a temp file and verifies the archive
 * lists every source. `undefined` when the home has no sources at all (a ledger-only home has nothing to bundle).
 * Anything that goes wrong fails the whole backup: a stamp must never claim a bundle that was not verified.
 */
export function createPendingBundle(
	homeDir: string,
	backupsDir: string,
	stamp: string,
	maxBytes: number,
	tarBin: string,
	createTimeoutMs: number,
	listTimeoutMs: number,
): PendingBundle | undefined {
	// lstat, not existsSync: a dangling or cyclic top-level link is a source that must fail, not one to skip.
	const sources = BUNDLE_SOURCES.filter((name) => lstatSync(join(homeDir, name), { throwIfNoEntry: false }));
	if (sources.length === 0) return undefined;
	let tmp: string | undefined;
	try {
		const secretsDir = join(homeDir, "secrets");
		const secretsReal = existsSync(secretsDir) ? realpathSync(secretsDir) : secretsDir;
		const secrets = secretInodes(secretsReal);
		/** Top-level symlinked sources and their real targets: only that one link is followed, never links inside it. */
		const linked = new Map<string, string>();
		/** Real path of every source seen so far, plain ones included: a link into a plain source would archive it twice. */
		const reals = new Map<string, string>();
		const homeReal = realpathSync(homeDir);
		/** Directory sources that had entries before tar ran: unless all went meanwhile, their archive must carry one. */
		const nonEmpty = new Set<string>();
		const skipped: string[] = [];
		let bytes = 0;
		for (const source of sources) {
			const path = join(homeDir, source);
			let stat = lstatSync(path);
			let real = path;
			if (stat.isSymbolicLink()) {
				try {
					real = realpathSync(path);
				} catch (error) {
					throw new BackupError("bundle_failed", `${source} link does not resolve: ${(error as Error).message}`);
				}
				if (isWithin(real, secretsReal) || isWithin(secretsReal, real)) {
					throw new BackupError("bundle_failed", `${source} links to or around secrets/`);
				}
				stat = statSync(real);
				// A linked source must be what the plain one would be: config.json a file, the rest directories.
				if (stat.isDirectory() !== (source !== "config.json")) {
					throw new BackupError("bundle_failed", `${source} links to the wrong kind of file`);
				}
				linked.set(source, real);
			} else if (stat.isDirectory() !== (source !== "config.json")) {
				throw new BackupError("bundle_failed", `${source} is the wrong kind of file`);
			}
			const here = linked.get(source) ?? join(homeReal, source);
			for (const [other, otherReal] of reals) {
				if (isWithin(here, otherReal) || isWithin(otherReal, here)) {
					throw new BackupError("bundle_failed", `${source} and ${other} link to overlapping paths`);
				}
			}
			// secrets/ may itself be a link: one that lands inside a source would put the tokens into the bundle.
			if (isWithin(secretsReal, here)) {
				throw new BackupError("bundle_failed", `secrets/ resolves inside ${source}`);
			}
			reals.set(source, here);
			if (stat.isDirectory()) {
				// The session temp dirs are excluded from the count too: a tar-only `--exclude` would still trip the cap
				// below on a home whose blobs/ outgrew it.
				bytes += treeBytes(real, source, secrets, skipped, source === "sessions" ? sessionTempDir : undefined);
				if (hasMembers(real)) nonEmpty.add(source);
			} else {
				refuseSecretFile(stat, real, source, secrets);
				bytes += stat.size;
			}
		}
		if (bytes > maxBytes) throw new BackupError("bundle_too_large", `${bytes} > ${maxBytes}`);

		const target = join(backupsDir, `jabbu-bundle-${stamp}.tar.gz`);
		if (existsSync(target)) throw new BackupError("target_exists", target);
		tmp = `${target}.tmp-${crypto.randomUUID()}`;
		// No global -h: that would follow links inside the sources too (out of home, into secrets/). A linked source is
		// archived from / as `./<real path>` - a name no plain source under -C home can carry - and GNU tar's
		// --transform (global, not positional) renames it back to the source name; S leaves symlink targets alone.
		// GNU tar --transform takes a POSIX basic regex: `+ ? ( ) | { }` are literal there, so only the BRE
		// metacharacters (`. * [ ] ^ $ \`, plus `,` — the transform's delimiter) are escaped. Escaping the
		// ERE full set would turn `+`/`(`/`)` into quantifiers/groups and break the match (r43 F8).
		const transforms = [...linked].map(
			([source, real]) =>
				`--transform=s,^\\./${real.slice(1).replace(/[\\.[\]*^$,]/g, "\\$&")}\\(/\\|$\\),${source}\\1,S`,
		);
		const plain = sources.filter((source) => !linked.has(source));
		// tar matches `--exclude` against the name it stores, not the transformed one: a plain source is
		// `sessions/...`, a linked one `./<real path>/...`, so each sessions root gets its own anchored patterns. Only
		// four levels are excluded (`--no-wildcards-match-slash`): a `blobs/` someone puts deeper stays in the bundle.
		const sessionsRoots = [
			...(plain.includes("sessions") ? ["sessions"] : []),
			...[...linked].filter(([source]) => source === "sessions").map(([, real]) => `.${real}`),
		];
		const excludes = sessionsRoots.flatMap(sessionTempExcludes);
		const command = [
			tarBin,
			"-czf",
			tmp,
			// GNU tar unquotes backslash escapes in member names given on the command line: a literal `\` in a real path must stay one.
			"--no-unquote",
			...(excludes.length > 0 ? ["--anchored", "--no-wildcards-match-slash", ...excludes] : []),
			...transforms,
			...(plain.length > 0 ? ["-C", homeDir, ...plain] : []),
			...(linked.size > 0 ? ["-C", "/", ...[...linked.values()].map((real) => `.${real}`)] : []),
		];
		const env = buildScrubbedChildEnv(TAR_LOCALE);
		const started = Date.now();
		const gone: string[] = [];
		for (let attempt = 1; ; attempt += 1) {
			const create = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", timeout: createTimeoutMs, env });
			if (tarTimedOut(create)) {
				throw new BackupError("bundle_failed", `tar -czf timed out after ${createTimeoutMs}ms`);
			}
			const removed = tarCreateSkipped(create.exitCode, create.stderr.toString());
			if (removed === undefined) {
				throw new BackupError("bundle_failed", create.stderr.toString().trim().slice(0, 200));
			}
			gone.push(...removed);
			// A slow tar is not repeated: the backup service has ten minutes for the whole run.
			if (removed.length === 0 || attempt === TAR_ATTEMPTS || Date.now() - started > createTimeoutMs / 4) break;
		}
		// tar names a linked source by its real path, the rest of the run by its name in the home.
		for (const name of gone) {
			const link = [...linked].find(([, real]) => isWithin(name, `.${real}`));
			skipped.push(link === undefined ? name : `${link[0]}${name.slice(link[1].length + 1)}`);
		}
		const list = Bun.spawnSync([tarBin, "-tzf", tmp], { stdout: "pipe", stderr: "pipe", timeout: listTimeoutMs, env });
		if (tarTimedOut(list)) {
			throw new BackupError("bundle_failed", `tar -tzf timed out after ${listTimeoutMs}ms`);
		}
		if (list.exitCode !== 0) {
			throw new BackupError("bundle_failed", list.stderr.toString().trim().slice(0, 200));
		}
		const entries = list.stdout.toString().split("\n");
		for (const source of sources) {
			const listed = entries.some((line) => line === source || line.startsWith(`${source}/`));
			if (!listed) throw new BackupError("bundle_failed", `archive is missing ${source}`);
			if (
				nonEmpty.has(source) &&
				!entries.some((line) => line.startsWith(`${source}/`) && line.length > source.length + 1) &&
				hasMembers(linked.get(source) ?? join(homeDir, source))
			) {
				throw new BackupError("bundle_failed", `archive is missing the contents of ${source}`);
			}
		}
		chmodSync(tmp, 0o600);
		return { tmp, target, skipped: [...new Set(skipped)] };
	} catch (error) {
		if (tmp !== undefined) rmSync(tmp, { force: true });
		if (error instanceof BackupError) throw error;
		throw new BackupError("bundle_failed", error instanceof Error ? error.message : String(error));
	}
}

/** `child` is `parent` or below it (`/` as parent holds everything: `${parent}/` would be `//`). */
function isWithin(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

/** Whether tar has anything to archive below `dir`: it leaves sockets out. */
function hasMembers(dir: string): boolean {
	return readdirSync(dir, { withFileTypes: true }).some((entry) => !entry.isSocket());
}

/**
 * Why the next bundle of `homeDir` fails on a `secrets/` symlink, for `doctor`: the failed backup leaves the last good
 * stamp in place, which stays fresh for a day. `undefined` when no link leads into a bundled source.
 */
export function bundledSecretLink(homeDir: string): string | undefined {
	const real = (path: string): string | undefined => (existsSync(path) ? realpathSync(path) : undefined);
	const secrets = real(join(homeDir, "secrets"));
	if (secrets === undefined) return undefined;
	const sources = BUNDLE_SOURCES.map((name) => ({ name, root: real(join(homeDir, name)) }));
	for (const { real: file, link } of secretInodes(secrets).values()) {
		if (link === undefined) continue;
		for (const { name, root } of sources) {
			if (root === undefined || !isWithin(file, root)) continue;
			// A session's temp dirs are left out of the bundle, and so is everything below them.
			const below = file.slice(root.length).split("/").slice(0, 5).join("/");
			if (name !== "sessions" || !sessionTempDir(below)) return secretLinkProblem(link);
		}
	}
	return undefined;
}
