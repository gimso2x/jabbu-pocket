// `dispatchHosts` 및 `lanes.land.*.remotes` 설정 검증기: `config-validate.ts` 줄 수 상한을 지키기 위해 분리한다.
import { isAbsolute } from "node:path";
import {
	asRecord,
	type ConfigWarning,
	invalid,
	isRecordsPath,
	type LaneLandRepoConfig,
	OMP_PROFILE_PATTERN,
	optionalArgList,
	optionalString,
	SSH_TARGET,
} from "./config-validate";
import { baseProblem } from "./tasks/base-ref";

export type DispatchHostRuntime = "herdr" | "ssh-omp";

/** Pool scheduling metadata for a `dispatchHosts` entry (`M2` host picker + `config` validation). */
export interface DispatchHostPoolConfig {
	enabled: boolean;
	weight?: number;
	maxWorkers?: number;
	minFreeMemGiB?: number;
	minFreeDiskGiB?: number;
	memoryHigh?: string;
	memoryMax?: string;
}

/** Global 3-node auto-dispatch pool policy (`config.dispatchPool`, live-reloaded). */
export interface DispatchPoolConfig {
	defaultAuto?: boolean;
	probeTimeoutMs?: number;
	probeTtlMs?: number;
	healthTtlMs?: number;
	localPenalty?: number;
	/** Display name of the local node on the dashboard (`"local"` when unset, e.g. `"oci"`). */
	localLabel?: string;
	simpleOffload?: boolean;
	qaOffload?: boolean;
	qaFallbackLocal?: boolean;
	/** Offload work lanes to a `dispatchHosts` host (`jabbu_work_start` `host`); default `false` pins every lane to this machine. */
	laneOffload?: boolean;
}

/** One `dispatchHosts` entry: ssh target, remote work directory, runtime, remote binaries, pool and repo mappings. */
export interface DispatchHostConfig {
	ssh: string;
	workDir?: string;
	herdrBin?: string;
	runtime?: DispatchHostRuntime;
	ompBin?: string;
	ompProfile?: string;
	ompArgs?: string[];
	memoryHigh?: string;
	memoryMax?: string;
	pool?: DispatchHostPoolConfig;
	repos?: Record<string, string>;
	recordsDir?: string;
	/** Branch-name rules of [TASK]s in this host's repositories (see {@link BranchRule}). */
	branchRules?: BranchRule[];
	/** Directory on the host under which a remote work lane runs (`dispatchPool.laneOffload`); absent: no lane sessions here. */
	laneSessionRoot?: string;
}

/** A branch-name rule for the repositories under `repoPrefix` on a host: a new [TASK] there must give a matching `taskSpec.branch`. */
export interface BranchRule {
	/** Absolute directory on the host; matches on a path boundary, the longest prefix wins. */
	repoPrefix: string;
	/** Absolute repository paths the rule leaves out. */
	exclude?: string[];
	/** Regular expression the branch name must match. */
	pattern: string;
	/** A conforming name, shown when a branch is refused. */
	example: string;
	/** Ref a new [TASK] worktree in these repositories forks from unless `taskSpec.base` names one (default `HEAD`). */
	base?: string;
}

const DISPATCH_HOST_KEYS = new Set([
	"ssh",
	"workDir",
	"herdrBin",
	"runtime",
	"ompBin",
	"ompProfile",
	"ompArgs",
	"memoryHigh",
	"memoryMax",
	"pool",
	"repos",
	"recordsDir",
	"branchRules",
	"laneSessionRoot",
]);
const BRANCH_RULE_KEYS = new Set(["repoPrefix", "exclude", "pattern", "example", "base"]);
const POOL_KEYS = new Set([
	"enabled",
	"weight",
	"maxWorkers",
	"minFreeMemGiB",
	"minFreeDiskGiB",
	"memoryHigh",
	"memoryMax",
]);
const DISPATCH_POOL_KEYS = new Set([
	"defaultAuto",
	"probeTimeoutMs",
	"probeTtlMs",
	"healthTtlMs",
	"localPenalty",
	"localLabel",
	"simpleOffload",
	"qaOffload",
	"qaFallbackLocal",
	"laneOffload",
]);
const isHostPath = (value: unknown): boolean => typeof value === "string" && /^[^\p{Cc}]+$/u.test(value);
export const MEMORY_LIMIT = /^[1-9]\d*[KMG]$/;
const HOST_STRING_RULES: Record<string, (value: unknown) => boolean> = {
	workDir: isHostPath,
	herdrBin: isHostPath,
	ompBin: isHostPath,
	ompProfile: (value) => typeof value === "string" && OMP_PROFILE_PATTERN.test(value),
	recordsDir: isRecordsPath,
	laneSessionRoot: isRecordsPath,
	memoryHigh: (value) => typeof value === "string" && MEMORY_LIMIT.test(value),
	memoryMax: (value) => typeof value === "string" && MEMORY_LIMIT.test(value),
};
const FORBIDDEN_HOST_NAMES = new Set(["__proto__", "constructor", "prototype", "local", "auto"]);
export const trimTrailing = (path: string): string => path.replace(/(?<=.)\/+$/, "");

function checkBranchRules(configPath: string, value: unknown, field: string): void {
	if (!Array.isArray(value)) invalid(configPath, field);
	value.forEach((entry, index) => {
		const at = `${field}[${index}]`;
		const rule = asRecord(entry);
		if (rule === undefined) invalid(configPath, at);
		for (const key of Object.keys(rule)) if (!BRANCH_RULE_KEYS.has(key)) invalid(configPath, `${at}.${key}`);
		if (!isRecordsPath(rule.repoPrefix)) invalid(configPath, `${at}.repoPrefix`);
		const exclude = rule.exclude;
		if (exclude !== undefined && (!Array.isArray(exclude) || !exclude.every(isRecordsPath)))
			invalid(configPath, `${at}.exclude`);
		if (typeof rule.pattern !== "string" || rule.pattern === "") invalid(configPath, `${at}.pattern`);
		try {
			new RegExp(rule.pattern);
		} catch {
			invalid(configPath, `${at}.pattern`);
		}
		if (typeof rule.example !== "string" || !/^[^\p{Cc}]+$/u.test(rule.example)) invalid(configPath, `${at}.example`);
		if (rule.base !== undefined && (typeof rule.base !== "string" || baseProblem(rule.base) !== undefined))
			invalid(configPath, `${at}.base`);
	});
}

function checkHostPool(configPath: string, value: unknown, field: string): DispatchHostPoolConfig {
	const pool = asRecord(value);
	if (pool === undefined) invalid(configPath, field);
	for (const key of Object.keys(pool)) if (!POOL_KEYS.has(key)) invalid(configPath, `${field}.${key}`);
	if (typeof pool.enabled !== "boolean") invalid(configPath, `${field}.enabled`);
	const bounds: Record<string, [number, number]> = {
		weight: [-100, 100],
		maxWorkers: [1, 32],
		minFreeMemGiB: [1, 256],
		minFreeDiskGiB: [1, 1024],
	};
	const out: DispatchHostPoolConfig = { enabled: pool.enabled };
	for (const [key, [min, max]] of Object.entries(bounds)) {
		const raw = pool[key];
		if (raw !== undefined && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max))
			invalid(configPath, `${field}.${key}`);
		if (typeof raw === "number") Object.assign(out, { [key]: raw });
	}
	for (const key of ["memoryHigh", "memoryMax"] as const) {
		const raw = pool[key];
		if (raw !== undefined && (typeof raw !== "string" || !MEMORY_LIMIT.test(raw)))
			invalid(configPath, `${field}.${key}`);
		if (typeof raw === "string") out[key] = raw;
	}
	return out;
}

/** `dispatchPool`: global auto-host selection, probe timeout/TTL, local penalty and offload flags. */
export function dispatchPoolOf(configPath: string, value: unknown): DispatchPoolConfig | undefined {
	if (value === undefined) return undefined;
	const pool = asRecord(value);
	if (pool === undefined) invalid(configPath, "dispatchPool");
	for (const key of Object.keys(pool)) if (!DISPATCH_POOL_KEYS.has(key)) invalid(configPath, `dispatchPool.${key}`);
	const out: DispatchPoolConfig = {};
	for (const key of ["defaultAuto", "simpleOffload", "qaOffload", "qaFallbackLocal", "laneOffload"] as const) {
		const raw = pool[key];
		if (raw !== undefined && typeof raw !== "boolean") invalid(configPath, `dispatchPool.${key}`);
		if (typeof raw === "boolean") out[key] = raw;
	}
	const bounds: Record<"probeTimeoutMs" | "probeTtlMs" | "healthTtlMs" | "localPenalty", [number, number]> = {
		probeTimeoutMs: [500, 30_000],
		probeTtlMs: [0, 300_000],
		healthTtlMs: [60_000, 86_400_000],
		localPenalty: [-200, 500],
	};
	for (const [key, [min, max]] of Object.entries(bounds) as Array<[keyof typeof bounds, [number, number]]>) {
		const raw = pool[key];
		if (raw !== undefined && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max))
			invalid(configPath, `dispatchPool.${key}`);
		if (typeof raw === "number") out[key] = raw;
	}
	const label = optionalString(configPath, pool, "localLabel", "dispatchPool.localLabel");
	if (label !== undefined) {
		// The dashboard shows this as the local node's name; control characters would break markup and
		// "local"/"auto" would collide with reserved dispatchHosts keys.
		if (!/^[^\p{Cc}]+$/u.test(label) || FORBIDDEN_HOST_NAMES.has(label)) invalid(configPath, "dispatchPool.localLabel");
		out.localLabel = label;
	}
	return out;
}

/**
 * `laneOffload: true` with no host that can take a lane (`laneSessionRoot`): the switch reads as on while no host
 * can run a remote lane. A warning, not a rejection — the switch is dead config in 1단계 (remote starts are refused
 * anyway), so a config that loads today keeps loading; the warning surfaces at boot and on every live reload.
 */
export function warnLaneOffloadWithoutHosts(
	pool: DispatchPoolConfig | undefined,
	hosts: Record<string, DispatchHostConfig> | undefined,
	warnings: ConfigWarning[],
): void {
	if (pool?.laneOffload !== true) return;
	if (Object.values(hosts ?? {}).some((entry) => entry.laneSessionRoot !== undefined)) return;
	warnings.push({ field: "dispatchPool.laneOffload", reason: "lane_offload_no_host" });
}

function checkHostRepos(configPath: string, value: unknown, field: string): Record<string, string> {
	const repos = asRecord(value);
	if (repos === undefined) invalid(configPath, field);
	const out: Record<string, string> = {};
	const seen = new Set<string>();
	for (const [localRepo, remoteRepo] of Object.entries(repos)) {
		if (!isRecordsPath(localRepo) || !isRecordsPath(remoteRepo)) invalid(configPath, `${field}.${localRepo}`);
		// Two distinct keys that trim to one ("/srv/a" and "/srv/a/") would silently overwrite each other.
		const local = trimTrailing(localRepo);
		if (seen.has(local)) invalid(configPath, `${field}.${localRepo}`);
		seen.add(local);
		out[local] = trimTrailing(remoteRepo as string);
	}
	return out;
}

/** Whether `herdr` is required (extra herdr-only fields, empty `dispatchHosts`, or any non-`ssh-omp` host). */
export function requiresHerdrForHosts(
	hosts: Record<string, DispatchHostConfig> | undefined,
	...extras: unknown[]
): boolean {
	if (extras.some((value) => value !== undefined)) return true;
	if (hosts === undefined) return false;
	const entries = Object.values(hosts);
	return entries.length === 0 || entries.some((entry) => entry.runtime !== "ssh-omp");
}

/** `herdr` switch validation: `ssh-omp`-only `dispatchHosts` and `taskAutoLand` work without `herdr`. */
export function herdrOf(
	configPath: string,
	herdrRaw: unknown,
	dispatchHosts: Record<string, DispatchHostConfig> | undefined,
	...herdrOnlyFields: unknown[]
): { bin?: string } | undefined {
	if (herdrRaw !== undefined) {
		const record = asRecord(herdrRaw);
		if (record === undefined) invalid(configPath, "herdr");
		for (const key of Object.keys(record)) if (key !== "bin") invalid(configPath, `herdr.${key}`);
		const bin = optionalString(configPath, record, "bin", "herdr.bin");
		if (bin !== undefined && !isAbsolute(bin)) invalid(configPath, "herdr.bin");
		return bin === undefined ? {} : { bin };
	}
	if (requiresHerdrForHosts(dispatchHosts, ...herdrOnlyFields)) invalid(configPath, "herdr");
	return undefined;
}

/**
 * `lanes.land.<repo>.remotes` against `dispatchHosts` (parsed apart from `lanes`, so the file's key order does not
 * matter): every host must be configured, and one (host, path) may belong to one repository only.
 */
export function checkLaneLandRemotes(
	configPath: string,
	land: Record<string, LaneLandRepoConfig> | undefined,
	dispatchHosts: Record<string, DispatchHostConfig> | undefined,
): void {
	const seen = new Set<string>();
	for (const [repo, entry] of Object.entries(land ?? {})) {
		for (const [host, path] of Object.entries(entry.remotes ?? {})) {
			const field = `lanes.land.${repo}.remotes.${host}`;
			if (dispatchHosts === undefined || !Object.hasOwn(dispatchHosts, host)) invalid(configPath, field);
			const key = JSON.stringify([host, path]);
			if (seen.has(key)) invalid(configPath, field);
			seen.add(key);
		}
	}
}

/** `dispatchHosts`: each entry's ssh target, paths and arguments judged; `undefined` when the key is absent. */
export function dispatchHostsOf(
	configPath: string,
	value: unknown,
	warnings: ConfigWarning[],
): Record<string, DispatchHostConfig> | undefined {
	if (value === undefined) return undefined;
	const hosts = asRecord(value);
	if (hosts === undefined) invalid(configPath, "dispatchHosts");
	const out: Record<string, DispatchHostConfig> = {};
	for (const [name, entry] of Object.entries(hosts)) {
		if (name.trim() === "" || FORBIDDEN_HOST_NAMES.has(name)) invalid(configPath, `dispatchHosts.${name}`);
		const record = asRecord(entry);
		if (record === undefined || typeof record.ssh !== "string" || !SSH_TARGET.test(record.ssh))
			invalid(configPath, `dispatchHosts.${name}.ssh`);
		const runtime = record.runtime;
		if (runtime !== undefined && runtime !== "herdr" && runtime !== "ssh-omp")
			invalid(configPath, `dispatchHosts.${name}.runtime`);
		for (const [key, valid] of Object.entries(HOST_STRING_RULES)) {
			if (record[key] !== undefined && !valid(record[key])) invalid(configPath, `dispatchHosts.${name}.${key}`);
		}
		const ompArgs = optionalArgList(configPath, record, "ompArgs", `dispatchHosts.${name}.ompArgs`);
		const pool =
			record.pool === undefined ? undefined : checkHostPool(configPath, record.pool, `dispatchHosts.${name}.pool`);
		const repos =
			record.repos === undefined ? undefined : checkHostRepos(configPath, record.repos, `dispatchHosts.${name}.repos`);
		if (record.branchRules !== undefined)
			checkBranchRules(configPath, record.branchRules, `dispatchHosts.${name}.branchRules`);
		for (const key of Object.keys(record))
			if (!DISPATCH_HOST_KEYS.has(key)) invalid(configPath, `dispatchHosts.${name}.${key}`);
		out[name] = {
			ssh: record.ssh,
			...Object.fromEntries(
				Object.keys(HOST_STRING_RULES).flatMap((key) => (record[key] === undefined ? [] : [[key, record[key]]])),
			),
			...(runtime !== undefined ? { runtime } : {}),
			...(ompArgs !== undefined ? { ompArgs } : {}),
			...(pool !== undefined ? { pool } : {}),
			...(repos !== undefined ? { repos } : {}),
			...(Array.isArray(record.branchRules) ? { branchRules: record.branchRules as BranchRule[] } : {}),
		};
	}
	if (Object.keys(hosts).some((name) => /[\p{Cc}\p{Cf}]/u.test(name))) {
		warnings.push({ field: "dispatchHosts", reason: "unsafe_name" });
	}
	return out;
}
