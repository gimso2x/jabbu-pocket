import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { dispatchEnv, type ProcessRunner, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { redactThenClip } from "../redact";

export const DEFAULT_HEALTH_TTL_MS = 600_000;
/** After a failed ssh check the host is not asked again for this long, whatever the TTL. */
export const HEALTH_FAILURE_BACKOFF_MS = 60_000;
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_TAGS = ["OMP", "VER", "SDRUN", "CWD", "PROFILE"];

export type HostHealthProblem =
	| "ssh"
	| "omp_missing"
	| "systemd_run_missing"
	| "cwd_missing"
	| "cwd_not_dir"
	| "profile_missing"
	| "unparsable";

/** One light check of a dispatch host: reachability, omp, systemd-run, working directory and omp profile. */
export interface HostHealth {
	host: string;
	ssh: string;
	checkedAt: number;
	reachable: boolean;
	ok: boolean;
	problems: HostHealthProblem[];
	ompVersion: string | null;
	/** The remote `realpath` of the checked directory (`null` when none was asked or it is unusable). */
	resolvedCwd: string | null;
	error?: string;
}

export interface HostHealthInput {
	cwd?: string;
	ompBin: string;
	ompProfile?: string;
	systemdRun: boolean;
}

export interface HostHealthOptions {
	/** Directory to verify (`~` and `~/…` are expanded on the host); absent → no directory check. */
	cwd?: string;
	timeoutMs?: number;
	run?: ProcessRunner;
	now?: () => number;
}

type HealthEntry = Pick<DispatchHostConfig, "ssh" | "runtime" | "ompBin" | "ompProfile">;
type ReadOptions = HostHealthOptions & { ttlMs?: number };

/** The `export` lines that make a remote omp run under profile `ompProfile` (none → the host account's own agent dir). */
export const profileExportLines = (ompProfile: string | undefined): string[] =>
	ompProfile === undefined ? [] : ["unset PI_CODING_AGENT_DIR", `export OMP_PROFILE=${remoteShellQuote(ompProfile)}`];

/** Single-shot read-only remote script: emits one `TAG value` line each for omp, version, systemd-run, cwd, profile. */
export function buildHostHealthScript(input: HostHealthInput): string {
	const { cwd, ompProfile } = input;
	return [
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`P=$(command -v ${remoteShellQuote(input.ompBin)} 2>/dev/null || true)`,
		`if [ -n "$P" ]; then V=$("$P" --version 2>/dev/null | head -n 1); printf "OMP %s\\nVER %s\\n" "$P" "\${V:-none}"; else printf "OMP missing\\nVER none\\n"; fi`,
		input.systemdRun
			? 'if command -v systemd-run >/dev/null 2>&1; then echo "SDRUN ok"; else echo "SDRUN missing"; fi'
			: 'echo "SDRUN skip"',
		...(cwd === undefined
			? ['echo "CWD skip"']
			: [
					`RAW=${remoteShellQuote(cwd)}`,
					`case "$RAW" in ""|"~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#"~/"}" ;; *) WD="$RAW" ;; esac`,
					`if [ -d "$WD" ]; then R=$(realpath -- "$WD" 2>/dev/null || (cd -P -- "$WD" && pwd -P)); printf "CWD %s\\n" "\${R:-missing}"; elif [ -e "$WD" ]; then echo "CWD notdir"; else echo "CWD missing"; fi`,
				]),
		ompProfile === undefined
			? 'echo "PROFILE skip"'
			: `if [ -d "$HOME/.omp/profiles/"${remoteShellQuote(ompProfile)}"/agent" ]; then echo "PROFILE ok"; else echo "PROFILE missing"; fi`,
	].join("\n");
}

function unreachable(host: string, ssh: string, checkedAt: number, error: string): HostHealth {
	return {
		host,
		ssh,
		checkedAt,
		reachable: false,
		ok: false,
		problems: ["ssh"],
		ompVersion: null,
		resolvedCwd: null,
		error,
	};
}

/** Parses {@link buildHostHealthScript}'s stdout: unknown lines are dropped, a missing tag is `unparsable`. */
export function parseHostHealth(host: string, ssh: string, stdout: string, checkedAt: number): HostHealth {
	const tags = new Map<string, string>();
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		const tag = line.split(" ", 1)[0] ?? "";
		if (HEALTH_TAGS.includes(tag) && !tags.has(tag)) tags.set(tag, line.slice(tag.length).trim());
	}
	const cwd = tags.get("CWD");
	const resolvedCwd = cwd?.startsWith("/") ? cwd : null;
	const problems: HostHealthProblem[] = [];
	const known = cwd === undefined || resolvedCwd !== null || ["missing", "notdir", "skip"].includes(cwd);
	if (HEALTH_TAGS.some((tag) => !tags.has(tag)) || !known) problems.push("unparsable");
	if (tags.get("OMP") === "missing") problems.push("omp_missing");
	if (tags.get("SDRUN") === "missing") problems.push("systemd_run_missing");
	if (cwd === "missing") problems.push("cwd_missing");
	if (cwd === "notdir") problems.push("cwd_not_dir");
	if (tags.get("PROFILE") === "missing") problems.push("profile_missing");
	const version = tags.get("VER");
	return {
		host,
		ssh,
		checkedAt,
		reachable: true,
		ok: problems.length === 0,
		problems,
		ompVersion: version === undefined || version === "none" || version === "" ? null : version,
		resolvedCwd,
	};
}

/** Runs one ssh check; a failure or timeout is `reachable: false` with a masked reason, never a throw. */
export async function checkHostHealth(
	host: string,
	entry: HealthEntry,
	opts: HostHealthOptions = {},
): Promise<HostHealth> {
	const now = opts.now ?? Date.now;
	if (entry.ssh.startsWith("-")) return unreachable(host, entry.ssh, now(), "unsafe ssh target");
	const timeoutMs = opts.timeoutMs ?? HEALTH_TIMEOUT_MS;
	const script = buildHostHealthScript({
		...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
		ompBin: entry.ompBin ?? "omp",
		...(entry.ompProfile === undefined ? {} : { ompProfile: entry.ompProfile }),
		systemdRun: entry.runtime === "ssh-omp",
	});
	const argv = [
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${Math.max(1, Math.ceil(timeoutMs / 1000))}`,
		"--",
		entry.ssh,
		"bash",
		"-lc",
		remoteShellQuote(script),
	];
	try {
		const res = await (opts.run ?? realProcessRunner)(argv, { timeoutMs, env: dispatchEnv(process.env) });
		const checkedAt = now();
		if (res.timedOut) return unreachable(host, entry.ssh, checkedAt, "timed out");
		if (res.code !== 0) {
			const why = res.stderr?.trim() || res.stdout.trim() || `exit ${res.code}`;
			return unreachable(host, entry.ssh, checkedAt, redactThenClip(why, 160));
		}
		return parseHostHealth(host, entry.ssh, res.stdout, checkedAt);
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		return unreachable(host, entry.ssh, now(), redactThenClip(why, 160));
	}
}

export interface HostHealthCache {
	read(host: string, entry: HealthEntry, opts?: ReadOptions): Promise<HostHealth>;
	/** Checks the hosts one after another (never a parallel ssh burst), each at its `workDir`. */
	readMany(
		entries: ReadonlyArray<readonly [string, HealthEntry & Pick<DispatchHostConfig, "workDir">]>,
		opts?: Omit<ReadOptions, "cwd">,
	): Promise<Map<string, HostHealth>>;
	clear(): void;
}

/**
 * TTL cache of {@link checkHostHealth} keyed by (host, ssh, cwd, omp bin, profile, runtime), merging concurrent reads of
 * one key. A host defect the operator can fix on the host (a missing or non-directory cwd, a missing omp,
 * systemd-run or profile) is never stored, so a fix passes at once instead of being refused for the whole TTL; a
 * failed ssh check is not repeated for {@link HEALTH_FAILURE_BACKOFF_MS} regardless of the key or TTL.
 */
export function createHostHealthCache(): HostHealthCache {
	const fresh = new Map<string, HostHealth>();
	const inflight = new Map<string, Promise<HostHealth>>();
	const failed = new Map<string, HostHealth>();

	async function read(host: string, entry: HealthEntry, opts: ReadOptions = {}): Promise<HostHealth> {
		const now = opts.now ?? Date.now;
		const hostKey = `${host}\0${entry.ssh}`;
		const key = JSON.stringify([hostKey, opts.cwd, entry.ompBin, entry.ompProfile, entry.runtime]);
		const within = (health: HostHealth | undefined, limitMs: number): health is HostHealth =>
			health !== undefined && now() - health.checkedAt >= 0 && now() - health.checkedAt < limitMs;
		const down = failed.get(hostKey);
		if (within(down, HEALTH_FAILURE_BACKOFF_MS)) return down;
		const hit = fresh.get(key);
		if (within(hit, opts.ttlMs ?? DEFAULT_HEALTH_TTL_MS)) return hit;
		const pending = inflight.get(key);
		if (pending !== undefined) return pending;
		const promise = checkHostHealth(host, entry, opts)
			.then((health) => {
				if (health.reachable) failed.delete(hostKey);
				else failed.set(hostKey, health);
				const fixableProblem = health.problems.some(
					(p) =>
						p === "cwd_missing" ||
						p === "cwd_not_dir" ||
						p === "omp_missing" ||
						p === "systemd_run_missing" ||
						p === "profile_missing",
				);
				if (health.reachable && !fixableProblem) fresh.set(key, health);
				else fresh.delete(key);
				return health;
			})
			.finally(() => {
				if (inflight.get(key) === promise) inflight.delete(key);
			});
		inflight.set(key, promise);
		return promise;
	}

	return {
		read,
		async readMany(entries, opts = {}) {
			const out = new Map<string, HostHealth>();
			for (const [host, entry] of entries) {
				const cwd = entry.workDir === undefined ? {} : { cwd: entry.workDir };
				out.set(host, await read(host, entry, { ...opts, ...cwd }));
			}
			return out;
		},
		clear() {
			fresh.clear();
			inflight.clear();
			failed.clear();
		},
	};
}

/** One cache for the daemon process, shared by the dispatch preflight and the dashboard pool nodes. */
export const defaultHostHealthCache: HostHealthCache = createHostHealthCache();
