// UP-08: 안전한 omp 업데이터 — 스냅샷 → 후보 trial → 심볼릭 링크 원자 교체 → 설치점 확인 → 실패 시 자동 원복.
import { randomUUID } from "node:crypto";
import {
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";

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
	/** The trial verdict on the candidate before the swap. */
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
	/** Short install-point check after swap or rollback (runtime check + `--version`); absent: `--version` through the link. */
	verifyInstall?: (exe: string) => Promise<{ ok: boolean; detail: string }>;
	/** PATH lookup of `omp` for the default candidate; null when PATH has none. */
	ompOnPath: () => string | null;
	out: (line: string) => void;
	now: () => number;
}

const statePath = (homeDir: string): string => join(homeDir, OMP_UPDATE_STATE);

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
	// The version is display-only: the snapshot needs the link target (readlink), not the version, so a broken
	// install (dangling target) still updates instead of refusing at preflight.
	const version = await deps.versionOf(path).catch(() => "unknown");
	return {
		path,
		symlink,
		...(symlink ? { target: readlinkSync(path) } : {}),
		version,
	};
};

/** Whether following `path`'s symlinks passes through `target` (a candidate naming the install point itself). */
const passesThrough = (path: string, target: string): boolean => {
	let next = resolve(path);
	const resolvedTarget = resolve(target);
	for (let hop = 0; hop < 10; hop += 1) {
		if (next === resolvedTarget) return true;
		const st = lstatSync(next, { throwIfNoEntry: false });
		if (st === undefined || !st.isSymbolicLink()) return false;
		next = resolve(dirname(next), readlinkSync(next));
	}
	return false;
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
	// A candidate that IS the install point (or a symlink to it) would re-point the link at itself: a
	// self-referential, dangling link. Reject it here instead of reporting a mysterious trial failure.
	if (passesThrough(candidate.path, current.path))
		throw new Error(
			`${candidate.path}: the candidate is the install point itself (or a symlink to it); name the real omp binary`,
		);
	// `already`: the install link already re-points at the candidate (no-op update). Compared by realpath so a
	// candidate that is a symlink to the current target counts too; a dangling install can never be `already`.
	let already = false;
	try {
		already = realpathSync(candidate.path) === realpathSync(current.path);
	} catch {
		already = false;
	}
	return { current, candidate, already };
};

const planDryRun = (
	deps: OmpUpdaterDeps,
	current: OmpExeInfo,
	candidate: OmpExeInfo,
	already: boolean,
): OmpUpdateOutcome => {
	// The trial runs against the candidate before the swap; only a short install-point check follows it.
	const steps = already
		? [
				`snapshot ${statePath(deps.homeDir)} (target=${current.target} version=${current.version})`,
				"swap skipped: already at the candidate",
				`trial ${current.path} (runtime, one RPC turn, one omp -p)`,
			]
		: [
				`snapshot ${statePath(deps.homeDir)} (target=${current.target} version=${current.version})`,
				`trial ${candidate.path} (runtime, one RPC turn, one omp -p)`,
				`swap link ${current.target} -> ${candidate.path}`,
				`verify ${current.path} (runtime check, --version)`,
				"auto-rollback to the snapshot target when the trial or the install-point check fails",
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
	// Verify the restored link (runtimeCheck + --version when wired, else --version) so broken rollbacks fail loud.
	const check = deps.verifyInstall
		? await deps
				.verifyInstall(snap.executable)
				.catch((err) => ({ ok: false, detail: err instanceof Error ? err.message : String(err) }))
		: await deps.versionOf(snap.executable).then(
				(detail) => ({ ok: true, detail }),
				(err) => ({ ok: false, detail: `--version failed: ${err instanceof Error ? err.message : String(err)}` }),
			);
	if (!check.ok) {
		const failed = `restored link to ${snap.target} but ${check.detail}`;
		steps.push(`rollback failed: ${failed}`);
		deps.out(`omp_update stage=rollback ok=false detail=${failed}`);
		return { ok: false, detail: failed };
	}
	steps.push(`rollback to ${snap.target} (version ${check.detail})`);
	deps.out(`omp_update stage=rollback ok=true target=${snap.target} version=${check.detail}`);
	return { ok: true, detail: `restored ${snap.target} (version ${check.detail})` };
};

/**
 * The short install-point check after a swap: the link resolves and the binary answers. The full trial already ran
 * against the candidate, so this only proves the installed link serves it. `verifyInstall` (the CLI's runtime check
 * + `--version`) wins when provided; otherwise `--version` through the link is the check.
 */
const verifyInstallPoint = async (
	deps: OmpUpdaterDeps,
	exe: OmpExeInfo,
	steps: string[],
): Promise<{ ok: boolean; detail: string }> => {
	let result: { ok: boolean; detail: string };
	if (deps.verifyInstall !== undefined) {
		result = await deps.verifyInstall(exe.path);
	} else {
		try {
			result = { ok: true, detail: await deps.versionOf(exe.path) };
		} catch (error) {
			result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
		}
	}
	steps.push(`verify ${exe.path}: ${result.ok ? "ok" : `failed (${result.detail})`}`);
	deps.out(
		`omp_update stage=verify ok=${result.ok}${result.ok ? ` version=${result.detail}` : ` detail=${result.detail}`}`,
	);
	return result;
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
	// Trial the candidate itself before it goes live: until it passes, no session can meet an unverified binary.
	const trial = await runTrial(deps, candidate.path, steps);
	if (!trial.ok) {
		const error = `trial failed: ${trial.detail}`;
		deps.out(`omp update failed: ${error}`);
		return {
			ok: false,
			mode: "apply",
			current,
			candidate,
			steps,
			trial,
			rollback: { ok: false, detail: "nothing was swapped" },
			error,
		};
	}
	try {
		swapSymlink(current.path, candidate.path);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		deps.out(
			`omp update failed: swap (${detail}); the snapshot at ${statePath(deps.homeDir)} keeps the previous target`,
		);
		return { ok: false, mode: "apply", current, candidate, steps, trial, error: `swap failed: ${detail}` };
	}
	steps.push(`swap link ${snap.target} -> ${candidate.path}`);
	deps.out(`omp_update stage=swap from=${snap.target} to=${candidate.path}`);
	const verify = await verifyInstallPoint(deps, current, steps);
	if (verify.ok) {
		deps.out(`omp_update ok executable=${current.path} version=${candidate.version}`);
		return { ok: true, mode: "apply", current, candidate, steps, trial };
	}
	const rollback = await restore(deps, snap, steps);
	const error = `install-point check failed: ${verify.detail}; ${rollback.ok ? `rolled back to ${snap.target}` : `ROLLBACK FAILED: ${rollback.detail}`}`;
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
 * install point, trials the candidate itself, re-points the symlink atomically at it and runs a short install-point
 * check; a failed check rolls the link back at once and the outcome reports both. `rollback` restores the target
 * recorded in the last snapshot and removes it (the restore was its purpose). Every refusal and failure lands in
 * `error` (or `rollback`) with the failed stage.
 */
export async function runOmpUpdate(
	deps: OmpUpdaterDeps,
	opts: { mode: "dry-run" | "apply" | "rollback"; target?: string },
): Promise<OmpUpdateOutcome> {
	try {
		if (opts.mode === "rollback") return await runRollback(deps);
		const { current, candidate, already } = await preflight(deps, opts);
		if (opts.mode === "dry-run") return planDryRun(deps, current, candidate, already);
		return await applyUpdate(deps, current, candidate, already);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deps.out(`omp update failed: ${message}`);
		return { ok: false, mode: opts.mode, steps: [], error: message };
	}
}
