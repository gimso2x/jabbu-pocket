// Config field-validation primitives (the `ConfigError` contract and the field parsers `loadConfig` judges with):
// messages carry the offending path and field names only, never file contents or values.
import { isAbsolute } from "node:path";
import { escapeControl } from "./escape-control";
import { LANE_MODEL_TIERS } from "./model-tiers";
import { PROMPT_LANGUAGES, type PromptLanguage } from "./prompt-language";
import { SHELL_SAFE_PATH } from "./ref-safety";

export type ConfigErrorCode =
	| "home_missing"
	| "home_permissions"
	| "home_relative"
	| "config_missing"
	| "config_unreadable"
	| "config_invalid_json"
	| "config_invalid"
	| "secret_missing"
	| "secret_permissions";

export class ConfigError extends Error {
	readonly code: ConfigErrorCode;
	readonly path: string;

	constructor(code: ConfigErrorCode, path: string, detail?: string) {
		super(`${code}: ${path}${detail ? ` (${detail})` : ""}`);
		this.name = "ConfigError";
		this.code = code;
		this.path = path;
	}
}

/** `taskAutoLand.review.timeoutMs`: upper bound of one lane review run. */
export const LANE_REVIEW_TIMEOUT_MAX_MS = 1_800_000;

export interface ConfigWarning {
	field: string;
	reason:
		| "unknown_key"
		| "unsafe_name"
		| "unusable"
		| "config_key_ignored"
		| "unknown_thinking_level"
		| "non_agy_model"
		| "never_fires";
}

/** `loadConfig` options: `checkTokens: false` skips reading the token files; `bootChecks: false` skips the boot-only existence checks (omp overlay, wiki repos) and the git-repo checks for `taskAutoLand.repos` / `lanes.land` keys — for a live-field reload, which validates `config.json` only, and for callers that report those repos themselves. */
export interface LoadConfigOptions {
	checkTokens?: boolean;
	bootChecks?: boolean;
}

export function invalid(path: string, field: string): never {
	// `field` can carry a key name out of the file, which the CLI and status print as it is.
	throw new ConfigError("config_invalid", path, `field=${escapeControl(field)}`);
}

/** `promptLanguage`: one of `PROMPT_LANGUAGES`; absent stays absent (the floors read it as "both"). */
export function promptLanguageOf(configPath: string, value: unknown): PromptLanguage | undefined {
	if (value === undefined) return undefined;
	const language = PROMPT_LANGUAGES.find((candidate) => candidate === value);
	if (language === undefined) invalid(configPath, "promptLanguage");
	return language;
}

/** A gate's optional `timeoutMs`: a positive integer of at most `LANE_REVIEW_TIMEOUT_MAX_MS`. */
export function gateTimeoutMs(configPath: string, value: unknown, field: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > LANE_REVIEW_TIMEOUT_MAX_MS)
		invalid(configPath, field);
	return value;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	const record = typeof value === "object" && value !== null && !Array.isArray(value);
	return record ? (value as Record<string, unknown>) : undefined;
}

/** `value` as a record, else `field` is invalid. */
export function recordAt(configPath: string, value: unknown, field: string): Record<string, unknown> {
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, field);
	return record;
}

/** Refuses the first key of `record` that is not in `allowed`, as `<field>.<key>`. */
export function rejectUnknownKeys(
	configPath: string,
	record: Record<string, unknown>,
	field: string,
	allowed: Iterable<string>,
): void {
	const known = new Set(allowed);
	for (const key of Object.keys(record)) if (!known.has(key)) invalid(configPath, `${field}.${key}`);
}

/** `fields` without its `undefined` values: the optional parts of a parsed block, in their given order. */
export function definedOnly<T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
		[K in keyof T]?: Exclude<T[K], undefined>;
	};
}

/** Control characters (NUL included) never belong in a path, argument or name that later reaches spawn or the filesystem. */
export const CONTROL_CHARS = /\p{Cc}/u;

/** omp's own profile name rule (`OMP_PROFILE`): `ompProfile` and `dispatchHosts.<h>.ompProfile` must match it. */
export const OMP_PROFILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** An ssh target (`alias` or `user@host`) usable unquoted in an ssh argv: no leading `-` (option injection), no whitespace or control characters. */
export const SSH_TARGET = /^[^\s-][^\s\p{Cc}]*$/u;

export function requiredString(configPath: string, obj: Record<string, unknown>, key: string, field = key): string {
	const value = obj[key];
	if (typeof value !== "string" || value.trim() === "" || CONTROL_CHARS.test(value)) invalid(configPath, field);
	return value;
}

export function optionalString(
	configPath: string,
	obj: Record<string, unknown>,
	key: string,
	field = key,
): string | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "" || CONTROL_CHARS.test(value)) invalid(configPath, field);
	return value;
}

/** An optional boolean field; rejects any other non-undefined value as `field`. */
export function optionalBool(
	configPath: string,
	obj: Record<string, unknown>,
	key: string,
	field = key,
): boolean | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") invalid(configPath, field);
	return value;
}

/** A required safe integer in `[min, max]`; any other value (absent included) is invalid as `field`. */
export function requiredInt(
	configPath: string,
	obj: Record<string, unknown>,
	key: string,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
	field = key,
): number {
	const value = obj[key];
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
		invalid(configPath, field);
	return value;
}

/** An optional safe integer in `[min, max]`. */
export function optionalInt(
	configPath: string,
	obj: Record<string, unknown>,
	key: string,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
	field = key,
): number | undefined {
	return obj[key] === undefined ? undefined : requiredInt(configPath, obj, key, min, max, field);
}

/** An optional argument list: an array of non-empty strings without a NUL byte (copied), else `field` is invalid. */
export function optionalArgList(
	configPath: string,
	obj: Record<string, unknown>,
	key: string,
	field: string = key,
): string[] | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (
		!Array.isArray(value) ||
		value.some((arg) => typeof arg !== "string" || arg.trim() === "" || arg.includes("\0"))
	) {
		invalid(configPath, field);
	}
	return [...(value as string[])];
}

/**
 * `provider/id`: a non-empty provider before the first `/`, then a non-empty id that may itself hold `/`
 * (proxy providers expose ids like `gemini-web/gemini-4-neon`); no whitespace/control chars. The runtime
 * `setModel` (`rpc-driver.ts`, `agy-driver.ts`) splits on the first `/` the same way.
 */
export const MODEL_ID = /^[^/\s\p{Cc}]+\/[^\s\p{Cc}]+$/u;

/** `lanes.models`: each tier one of `LANE_MODEL_TIERS`, each model `provider/id`. */
export function checkLaneModels(configPath: string, value: unknown, field: string = "lanes.models"): void {
	const models = recordAt(configPath, value, field);
	for (const [tier, model] of Object.entries(models)) {
		if (!(LANE_MODEL_TIERS as readonly string[]).includes(tier)) invalid(configPath, `${field}.${tier}`);
		if (typeof model !== "string" || !MODEL_ID.test(model)) invalid(configPath, `${field}.${tier}`);
	}
}

/**
 * Top-level `model`: `provider/id` (the `MODEL_ID` shape `checkLaneModels` also requires) or a bare id, which
 * omp also accepts: it lists provider-less models (`doctor.test.ts` pins `local-y`), and `run.ts` passes a bare
 * model through as-is.
 */
const BARE_MODEL_ID = /^[^/\s\p{Cc}]+$/u;
export function checkTopModel(
	configPath: string,
	model: string | undefined,
	field: string = "model",
): string | undefined {
	if (model === undefined) return undefined;
	if (!MODEL_ID.test(model) && !BARE_MODEL_ID.test(model)) invalid(configPath, field);
	return model;
}

/** `thinking` values that load without a warning for `agent: "omp"` (or unset): the documented union (`docs/guide.md`) plus `auto`, a live omp selector (`src/omp/driver.ts`). */
export const OMP_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"] as const;

/**
 * How one repository's closed lanes land (`lanes.land[<absolute repo path>]`): `ff`
 * (default) merges and pushes the base branch; `pr` pushes the lane branch to `remote`, opens a PR, waits for its
 * GitHub Actions CI (`requiredChecks`, else the jobs of `.github/workflows/ci.yml`) and squash-merges it.
 */
export interface LaneLandRepoConfig {
	mode: "ff" | "pr";
	/** Remote the lane branch is pushed to and `gh` works on (default `origin`). */
	remote?: string;
	/** After the push, no check run at all still counts as pending this long (default 5 minutes). */
	ciGraceMs?: number;
	/** CI not green this long after the push: the landing is held for the owner (default 1 hour). */
	ciTimeoutMs?: number;
	requiredChecks?: string[];
	/** `false`: the PR is left open after CI (the owner merges it); omitted means the core squash-merges it. */
	autoMerge?: boolean;
	/**
	 * Where this repository lives on a `dispatchHosts` host (host name → absolute path). Checked at load and kept;
	 * nothing reads it now.
	 */
	remotes?: Record<string, string>;
}

const LANE_LAND_KEYS = new Set([
	"mode",
	"remote",
	"ciGraceMs",
	"ciTimeoutMs",
	"requiredChecks",
	"autoMerge",
	"remotes",
]);

/** Default CI wait bounds of a landed PR; `lanes.pr-land` falls back to these when the config leaves them unset. */
export const CI_GRACE_MS = 300_000;
export const CI_TIMEOUT_MS = 3_600_000;
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** `lanes.land`, keyed by absolute repository path (trailing slashes dropped). */
export function laneLandOf(configPath: string, value: unknown): Record<string, LaneLandRepoConfig> {
	const record = recordAt(configPath, value, "lanes.land");
	const land: Record<string, LaneLandRepoConfig> = {};
	const seen = new Set<string>();
	for (const [repo, raw] of Object.entries(record)) {
		const field = `lanes.land.${repo}`;
		const entry = asRecord(raw);
		if (!isAbsolute(repo) || CONTROL_CHARS.test(repo) || entry === undefined) invalid(configPath, field);
		rejectUnknownKeys(configPath, entry, field, LANE_LAND_KEYS);
		const mode = entry.mode === undefined ? "ff" : entry.mode;
		if (mode !== "ff" && mode !== "pr") invalid(configPath, `${field}.mode`);
		const autoMerge = optionalBool(configPath, entry, "autoMerge", `${field}.autoMerge`);
		if (autoMerge !== undefined && mode !== "pr") invalid(configPath, `${field}.autoMerge`);
		const remote = optionalString(configPath, entry, "remote", `${field}.remote`);
		if (remote !== undefined && !REMOTE_NAME.test(remote)) invalid(configPath, `${field}.remote`);
		const ms = (key: "ciGraceMs" | "ciTimeoutMs"): number | undefined => {
			const ms = entry[key];
			if (ms !== undefined && (typeof ms !== "number" || !Number.isInteger(ms) || ms <= 0))
				invalid(configPath, `${field}.${key}`);
			return ms;
		};
		const ciGraceMs = ms("ciGraceMs");
		const ciTimeoutMs = ms("ciTimeoutMs");
		// A grace longer than the timeout inverts the CI wait: a PR with no check runs at all waits longer than
		// one whose checks are merely still running. The effective values count: an unset side falls back to its
		// default, so setting only one of the two can invert the wait just the same.
		if ((ciGraceMs ?? CI_GRACE_MS) > (ciTimeoutMs ?? CI_TIMEOUT_MS))
			invalid(configPath, ciGraceMs !== undefined ? `${field}.ciGraceMs` : `${field}.ciTimeoutMs`);
		const required = entry.requiredChecks;
		if (
			required !== undefined &&
			(!Array.isArray(required) || required.some((name) => typeof name !== "string" || name.trim() === ""))
		) {
			invalid(configPath, `${field}.requiredChecks`);
		}
		const remotesRaw =
			entry.remotes === undefined ? undefined : recordAt(configPath, entry.remotes, `${field}.remotes`);
		const remotes = Object.entries(remotesRaw ?? {}).map(([host, path]) => {
			if (!isRecordsPath(path)) invalid(configPath, `${field}.remotes.${host}`);
			return [host, (path as string).replace(/(?<=.)\/+$/, "")] as const;
		});
		// Two distinct keys that normalise to one ("/repo" and "/repo/") would silently overwrite each other.
		const key = repo.replace(/(?<=.)\/+$/, "");
		if (seen.has(key)) invalid(configPath, field);
		seen.add(key);
		land[key] = {
			mode,
			...definedOnly({
				remote,
				ciGraceMs,
				ciTimeoutMs,
				requiredChecks: required === undefined ? undefined : [...(required as string[])],
				autoMerge,
				remotes: remotesRaw === undefined ? undefined : Object.fromEntries(remotes),
			}),
		};
	}
	return land;
}

/** `recordsRepo` / a `remotes` path: absolute, shell-inert, no `..`. */
export const isRecordsPath = (value: unknown): boolean =>
	typeof value === "string" && SHELL_SAFE_PATH.test(value) && !value.includes("..");
