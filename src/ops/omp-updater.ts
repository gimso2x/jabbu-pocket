// UP-08: 안전한 omp 업데이터 — 스냅샷 → 심볼릭 링크 원자 교체 → trial 검증 → 실패 시 자동 원복.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeExclusiveNoFollow, writeFileAtomic } from "../atomic-write";

/** `<home>/omp-update.lock`: the pid + start of the `omp update` holding the snapshot→swap→trial→rollback sequence. */
export const OMP_UPDATE_LOCK = "omp-update.lock";

/** A lock whose owner is gone (or whose content is unreadable and old) may be taken over after this long. */
const LOCK_STALE_MS = 3_600_000;

/** `<home>/omp-update.json`: the last update's install point, previous link target and version (`--rollback` reads it). */
export const OMP_UPDATE_STATE = "omp-update.json";

/** One executable as the updater sees it: the path, whether the install point is a symlink, its stored target and version. */
export interface OmpExeInfo {
	path: string;
	/** True when the install point is a symlink; `target` is then its stored link text. */
	symlink: boolean;
	/** `readlinkSync` of the install point (verbatim, may be relative). */
	target?: string;
	/** First line of `--version`. */
	version?: string;
}

/** The install point, previous target and version recorded before a swap; a rollback restores this. */
export interface OmpUpdateSnapshot {
	stamp: number;
	executable: string;
	target: string;
	version: string;
}

/** How an update ended: the structured result the CLI maps to its exit code (0 ok, 1 otherwise). */
export interface OmpUpdateOutcome {
	ok: boolean;
	mode: "dry-run" | "apply" | "rollback";
	/** The install point as preflight saw it; absent when even that could not be read. */
	current?: OmpExeInfo;
	/** The candidate executable (from `--target` or PATH `omp`); absent in rollback mode. */
	candidate?: OmpExeInfo;
	/** The planned steps (`dry-run`) or the performed ones, one line each. */
	steps: string[];
	/** The trial verdict on the install point after a swap. */
	trial?: { ok: boolean; detail: string };
	/** The restore of the previous target (automatic after a failed trial, manual with `--rollback`). */
	rollback?: { ok: boolean; detail: string };
	/** Clear reason when `ok` is false and no trial ran (preflight refusal, missing snapshot, failed swap). */
	error?: string;
}

/** Everything the updater touches, injected: the file operations stay real, the processes and the clock come from the bot. */
export interface OmpUpdaterDeps {
	homeDir: string;
	/** The install point: config `ompExecutable` — must be a symlink for a swap. */
	executable: string;
	/** The bot env (the PATH lookup for the default candidate). */
	env: Record<string, string | undefined>;
	/** First line of `exe --version`; throws with the reason when it cannot be read. */
	versionOf: (exe: string) => Promise<string>;
	/** The bot's trial for an executable (runtime check, one RPC turn, one `omp -p`). */
	trial: (exe: string) => Promise<{ ok: boolean; detail: string }>;
	/** PATH lookup of `omp` for the default candidate; null when PATH has none. */
	ompOnPath: () => string | null;
	out: (line: string) => void;
	now: () => number;
}

const statePath = (homeDir: string): string => join(homeDir, OMP_UPDATE_STATE);

const lockPath = (homeDir: string): string => join(homeDir, OMP_UPDATE_LOCK);

/** Whether `pid` is a live process (`EPERM` means alive but owned by someone else; `ESRCH` means gone). */
const pidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

interface OmpUpdateLock {
	release: () => void;
}

/**
 * Takes the update lock (`O_CREAT | O_EXCL`, never following a link at the path) for the whole apply/rollback
 * sequence, so two concurrent `omp update` runs cannot overwrite each other's snapshot, swap or rollback. A lock
 * whose owner pid is gone is reclaimed; one whose content is unreadable is reclaimed only once it is old. Throws
 * when another run holds the lock.
 */
const acquireOmpUpdateLock = (deps: OmpUpdaterDeps): OmpUpdateLock => {
	const path = lockPath(deps.homeDir);
	const content = JSON.stringify({ pid: process.pid, startedAt: deps.now() });
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			writeExclusiveNoFollow(path, content, { mode: 0o600 });
			return {
				release: () => {
					rmSync(path, { force: true });
				},
			};
		} catch (error) {
			if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		// Someone holds it (or left it): reclaim only a stale one, else refuse.
		let stale: boolean | undefined;
		let holder = "unknown";
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
			if (typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0) {
				holder = `pid ${raw.pid}`;
				stale = !pidAlive(raw.pid);
			}
		} catch {
			stale = undefined;
		}
		if (stale === undefined) {
			try {
				stale = Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS;
			} catch {
				stale = false;
			}
		}
		if (!stale)
			throw new Error(
				`another omp update is already running (lock ${path}, holder ${holder}); wait for it or remove the lock if its process is gone`,
			);
		rmSync(path, { force: true });
	}
	throw new Error(`could not take the omp update lock at ${path} after 3 attempts`);
};

/** The stored snapshot, or undefined when none is readable (missing or unparsable — a rollback refuses both). */
export function readOmpUpdateSnapshot(homeDir: string): OmpUpdateSnapshot | undefined {
	let text: string;
	try {
		text = readFileSync(statePath(homeDir), "utf8");
	} catch {
		return undefined;
	}
	try {
		const snap = JSON.parse(text) as OmpUpdateSnapshot;
		return typeof snap.executable === "string" && typeof snap.target === "string" ? snap : undefined;
	} catch {
		return undefined;
	}
}

/** Re-points an install symlink at `target` atomically: link at an unpredictable side name, then rename(2) over it. */
const swapSymlink = (path: string, target: string): void => {
	// atomic-ok: an install-point re-point is a link swap via rename(2), not a state-file write
	const side = `${path}.swap-${randomUUID()}`;
	symlinkSync(target, side);
	try {
		renameSync(side, path);
	} catch (error) {
		rmSync(side, { force: true });
		throw error;
	}
};

/** The install point as it stands: existence, link text when it is a symlink, and the version it answers. */
const exeInfo = async (deps: OmpUpdaterDeps, path: string): Promise<OmpExeInfo> => {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (st === undefined) throw new Error(`${path}: not found`);
	const symlink = st.isSymbolicLink();
	return {
		path,
		symlink,
		...(symlink ? { target: readlinkSync(path) } : {}),
		version: await deps.versionOf(path),
	};
};

/** A candidate must be an existing executable file (a symlink to one is fine — `stat` follows). */
const candidateInfo = async (deps: OmpUpdaterDeps, path: string): Promise<OmpExeInfo> => {
	if (!isAbsolute(path)) throw new Error(`${path}: --target must be an absolute path`);
	const st = statSync(path, { throwIfNoEntry: false });
	if (st === undefined || !st.isFile()) throw new Error(`${path}: not a regular file`);
	if ((st.mode & 0o111) === 0) throw new Error(`${path}: not executable (no x bit)`);
	return { path, symlink: lstatSync(path).isSymbolicLink(), version: await deps.versionOf(path) };
};

/** Preflight both sides: the install point must be a symlink, the candidate named (or found on PATH) and executable. */
const preflight = async (
	deps: OmpUpdaterDeps,
	opts: { target?: string },
): Promise<{ current: OmpExeInfo; candidate: OmpExeInfo; already: boolean }> => {
	const current = await exeInfo(deps, deps.executable);
	if (!current.symlink) throw new Error(`${current.path}: not a symlink; this updater only re-points symlink installs`);
	const chosen = opts.target ?? deps.ompOnPath();
	if (chosen === null || chosen === undefined)
		throw new Error("no --target and no omp on PATH; name the candidate with --target <abs>");
	const candidate = await candidateInfo(deps, chosen);
	// `already`: the install link already re-points at the candidate (no-op update).
	const already =
		current.target !== undefined && resolve(dirname(current.path), current.target) === resolve(candidate.path);
	return { current, candidate, already };
};

const planDryRun = (
	deps: OmpUpdaterDeps,
	current: OmpExeInfo,
	candidate: OmpExeInfo,
	already: boolean,
): OmpUpdateOutcome => {
	const steps = [
		`snapshot ${statePath(deps.homeDir)} (target=${current.target} version=${current.version})`,
		already ? "swap skipped: already at the candidate" : `swap link ${current.target} -> ${candidate.path}`,
		`trial ${already ? current.path : candidate.path} (runtime, one RPC turn, one omp -p)`,
		...(already ? [] : ["auto-rollback to the snapshot target when the trial fails"]),
	];
	deps.out(`omp_update dry-run executable=${current.path} target=${current.target} version=${current.version}`);
	deps.out(
		`omp_update dry-run candidate=${candidate.path} version=${candidate.version}${already ? " (already the current target)" : ""}`,
	);
	for (const step of steps) deps.out(`omp_update dry-run step=${step}`);
	return { ok: true, mode: "dry-run", current, candidate, steps };
};

const runTrial = async (
	deps: OmpUpdaterDeps,
	exe: string,
	steps: string[],
): Promise<{ ok: boolean; detail: string }> => {
	let trial: { ok: boolean; detail: string };
	try {
		trial = await deps.trial(exe);
	} catch (error) {
		trial = { ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
	steps.push(`trial ${exe}: ${trial.ok ? "ok" : `failed (${trial.detail})`}`);
	deps.out(`omp_update stage=trial ok=${trial.ok}${trial.ok ? "" : ` detail=${trial.detail}`}`);
	return trial;
};

/** Re-points the install link at the snapshot target and re-reads the version; the verdict says which side failed. */
const restore = async (
	deps: OmpUpdaterDeps,
	snap: OmpUpdateSnapshot,
	steps: string[],
): Promise<{ ok: boolean; detail: string }> => {
	try {
		swapSymlink(snap.executable, snap.target);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		steps.push(`rollback failed: ${detail}`);
		deps.out(`omp_update stage=rollback ok=false detail=${detail}`);
		return { ok: false, detail };
	}
	const version = await deps
		.versionOf(snap.executable)
		.catch((error) => `unknown (${error instanceof Error ? error.message : String(error)})`);
	steps.push(`rollback to ${snap.target} (version ${version})`);
	deps.out(`omp_update stage=rollback ok=true target=${snap.target} version=${version}`);
	return { ok: true, detail: `restored ${snap.target} (version ${version})` };
};

/** The install link's current target when it no longer points at `candidate.path`, else undefined. */
const linkMovedFrom = (current: OmpExeInfo, candidate: OmpExeInfo): string | undefined => {
	let target: string;
	try {
		target = readlinkSync(current.path);
	} catch {
		return "(unreadable)";
	}
	const resolved = resolve(dirname(current.path), target);
	return resolved === resolve(candidate.path) ? undefined : target;
};

const applyUpdate = async (
	deps: OmpUpdaterDeps,
	current: OmpExeInfo,
	candidate: OmpExeInfo,
	already: boolean,
): Promise<OmpUpdateOutcome> => {
	const steps: string[] = [];
	if (already) {
		// Already at the candidate: no snapshot, no swap — the trial still proves the install works.
		steps.push("swap skipped: already at the candidate");
		deps.out(`omp_update stage=swap skipped (already at ${candidate.path})`);
		const trial = await runTrial(deps, current.path, steps);
		if (trial.ok) return { ok: true, mode: "apply", current, candidate, steps, trial };
		deps.out("omp_update stage=rollback skipped (nothing was swapped)");
		return {
			ok: false,
			mode: "apply",
			current,
			candidate,
			steps,
			trial,
			rollback: { ok: false, detail: "nothing was swapped" },
			error: `trial failed: ${trial.detail}`,
		};
	}
	const snap: OmpUpdateSnapshot = {
		stamp: deps.now(),
		executable: current.path,
		target: current.target ?? "",
		version: current.version ?? "",
	};
	writeFileAtomic(statePath(deps.homeDir), `${JSON.stringify(snap, null, 2)}\n`, PRIVATE_DURABLE);
	steps.push(`snapshot ${statePath(deps.homeDir)} (target=${snap.target} version=${snap.version})`);
	deps.out(`omp_update stage=snapshot path=${statePath(deps.homeDir)} target=${snap.target} version=${snap.version}`);
	try {
		swapSymlink(current.path, candidate.path);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		deps.out(
			`omp update failed: swap (${detail}); the snapshot at ${statePath(deps.homeDir)} keeps the previous target`,
		);
		return { ok: false, mode: "apply", current, candidate, steps, error: `swap failed: ${detail}` };
	}
	steps.push(`swap link ${snap.target} -> ${candidate.path}`);
	deps.out(`omp_update stage=swap from=${snap.target} to=${candidate.path}`);
	const trial = await runTrial(deps, current.path, steps);
	if (trial.ok) {
		deps.out(`omp_update ok executable=${current.path} version=${candidate.version}`);
		return { ok: true, mode: "apply", current, candidate, steps, trial };
	}
	// The link may have moved under a concurrent run (or a hand edit): rolling back now would undo someone
	// else's install, so skip the rollback and say so.
	const moved = linkMovedFrom(current, candidate);
	if (moved !== undefined) {
		const detail = `ROLLBACK SKIPPED: link moved (now points at ${moved})`;
		steps.push(detail);
		deps.out(`omp_update stage=rollback skipped detail=${detail}`);
		const error = `trial failed: ${trial.detail}; ${detail}`;
		deps.out(`omp update failed: ${error}`);
		return { ok: false, mode: "apply", current, candidate, steps, trial, rollback: { ok: false, detail }, error };
	}
	const rollback = await restore(deps, snap, steps);
	const error = `trial failed: ${trial.detail}; ${rollback.ok ? `rolled back to ${snap.target}` : `ROLLBACK FAILED: ${rollback.detail}`}`;
	deps.out(`omp update failed: ${error}`);
	return { ok: false, mode: "apply", current, candidate, steps, trial, rollback, error };
};

const runRollback = async (deps: OmpUpdaterDeps): Promise<OmpUpdateOutcome> => {
	const steps: string[] = [];
	const snap = readOmpUpdateSnapshot(deps.homeDir);
	if (snap === undefined) throw new Error(`no readable snapshot at ${statePath(deps.homeDir)}; nothing to roll back`);
	steps.push(`snapshot ${statePath(deps.homeDir)} (target=${snap.target} version=${snap.version})`);
	deps.out(`omp_update stage=snapshot path=${statePath(deps.homeDir)} target=${snap.target} version=${snap.version}`);
	const st = lstatSync(snap.executable, { throwIfNoEntry: false });
	if (st === undefined || !st.isSymbolicLink())
		throw new Error(`${snap.executable}: not a symlink anymore; restore it by hand (snapshot wants ${snap.target})`);
	const rollback = await restore(deps, snap, steps);
	if (!rollback.ok) throw new Error(`rollback failed: ${rollback.detail}`);
	unlinkState(steps, deps);
	deps.out(`omp_update ok executable=${snap.executable} target=${snap.target}`);
	return {
		ok: true,
		mode: "rollback",
		current: { path: snap.executable, symlink: true, target: snap.target },
		steps,
		rollback,
	};
};

/** The manual rollback consumed the snapshot: the restore was its purpose, so the state file goes. */
const unlinkState = (steps: string[], deps: OmpUpdaterDeps): void => {
	rmSync(statePath(deps.homeDir), { force: true });
	steps.push(`snapshot removed (${statePath(deps.homeDir)})`);
};

/**
 * `jabbu-pocket omp update` in one of three modes. `dry-run` plans without touching a file. `apply` snapshots the
 * install point, re-points the symlink atomically at the candidate and trials it; a failed trial rolls the link back
 * at once and the outcome reports both. `rollback` restores the target recorded in the last snapshot and removes it
 * (the restore was its purpose). Every refusal and failure lands in `error` (or `rollback`) with the failed stage.
 */
export async function runOmpUpdate(
	deps: OmpUpdaterDeps,
	opts: { mode: "dry-run" | "apply" | "rollback"; target?: string },
): Promise<OmpUpdateOutcome> {
	try {
		// A dry-run touches nothing, so it takes no lock; apply/rollback hold the lock for the whole sequence.
		const lock = opts.mode === "dry-run" ? undefined : acquireOmpUpdateLock(deps);
		try {
			if (opts.mode === "rollback") return await runRollback(deps);
			const { current, candidate, already } = await preflight(deps, opts);
			if (opts.mode === "dry-run") return planDryRun(deps, current, candidate, already);
			return await applyUpdate(deps, current, candidate, already);
		} finally {
			lock?.release();
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deps.out(`omp update failed: ${message}`);
		return { ok: false, mode: opts.mode, steps: [], error: message };
	}
}
