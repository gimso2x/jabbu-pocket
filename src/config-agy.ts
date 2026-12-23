// `config.json` keys of the agy agent and worker, parsed here to keep `config.ts` within its size ratchet.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	CONTROL_CHARS,
	type ConfigWarning,
	checkTopModel,
	definedOnly,
	invalid,
	MODEL_ID,
	OMP_THINKING_LEVELS,
	optionalBool,
	optionalString,
	recordAt,
	rejectUnknownKeys,
} from "./config-validate";

/** `thinking` levels the agy driver accepts (`thought_level` values of agy 1.5.16; a model may offer fewer, or none). */
export const AGY_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;

/** Account pool for `agent: "agy"` (`order` + `<name>.token` directory + per-account `--app-data-dir` prefix). */
export interface AgyAccountsConfig {
	dir: string;
	appDataPrefix?: string;
	statePath?: string;
	autoResumeMidTurn?: boolean;
	/** omp model id (`provider/id`) a conversation turn runs on when every pool account is blocked; unset = no fallback. */
	fallbackModel?: string;
}

/** Commands and optional multi-account dir for the dashboard's "모델 한도" strip. */
export interface DashboardUsageLimitsConfig {
	omp?: string[][];
	agy?: string[];
	agyAccount?: string[];
	agyAccountsDir?: string;
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const argvOk = (value: unknown): value is string[] =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.every((part) => typeof part === "string" && part !== "" && !CONTROL_CHARS.test(part));
const APP_DATA_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

function resolveUserDir(configPath: string, field: string, raw: unknown): string {
	if (!nonEmpty(raw) || /\p{Cc}/u.test(raw)) invalid(configPath, field);
	if (raw === "~") return resolve(homedir());
	if (raw.startsWith("~/")) return resolve(join(homedir(), raw.slice(1)));
	if (raw.startsWith("~") || !isAbsolute(raw)) invalid(configPath, field);
	return resolve(raw);
}

function resolveUserFile(configPath: string, field: string, raw: unknown): string {
	if (!nonEmpty(raw) || /\p{Cc}/u.test(raw) || raw === "~" || raw.endsWith("/")) invalid(configPath, field);
	if (raw.startsWith("~/")) return resolve(join(homedir(), raw.slice(2)));
	if (raw.startsWith("~") || !isAbsolute(raw)) invalid(configPath, field);
	return resolve(raw);
}

/** `agyExecutable`: optional absolute path to the agy CLI binary. */
export function agyExecutableOf(configPath: string, root: Record<string, unknown>): string | undefined {
	const executable = optionalString(configPath, root, "agyExecutable");
	if (executable !== undefined && !isAbsolute(executable)) invalid(configPath, "agyExecutable");
	return executable;
}

/** `agyAccounts`: `{ dir, appDataPrefix?, statePath?, autoResumeMidTurn?, fallbackModel? }`; expands `~/` in `dir`/`statePath` and refuses unsafe paths. */
export function agyAccountsOf(configPath: string, value: unknown): AgyAccountsConfig | undefined {
	if (value === undefined) return undefined;
	const record = recordAt(configPath, value, "agyAccounts");
	rejectUnknownKeys(configPath, record, "agyAccounts", [
		"dir",
		"appDataPrefix",
		"statePath",
		"autoResumeMidTurn",
		"fallbackModel",
	]);
	const dir = resolveUserDir(configPath, "agyAccounts.dir", record.dir);
	const appDataPrefix = record.appDataPrefix;
	if (
		appDataPrefix !== undefined &&
		(typeof appDataPrefix !== "string" || !APP_DATA_PREFIX.test(appDataPrefix) || appDataPrefix.includes(".."))
	) {
		invalid(configPath, "agyAccounts.appDataPrefix");
	}
	const statePath =
		record.statePath === undefined ? undefined : resolveUserFile(configPath, "agyAccounts.statePath", record.statePath);
	const autoResumeMidTurn = optionalBool(configPath, record, "autoResumeMidTurn", "agyAccounts.autoResumeMidTurn");
	const fallbackModel = record.fallbackModel;
	if (fallbackModel !== undefined && (typeof fallbackModel !== "string" || !MODEL_ID.test(fallbackModel))) {
		invalid(configPath, "agyAccounts.fallbackModel");
	}
	return { dir, ...definedOnly({ appDataPrefix, statePath, autoResumeMidTurn, fallbackModel }) };
}

/** `dashboard.usageLimits`: validates `omp`, `agy`, `agyAccount`, and optional `agyAccountsDir` (`~/` expanded). */
export function usageLimitsOf(configPath: string, value: unknown): DashboardUsageLimitsConfig | undefined {
	if (value === undefined) return undefined;
	const limits = recordAt(configPath, value, "dashboard.usageLimits");
	if (limits.omp !== undefined && !(Array.isArray(limits.omp) && limits.omp.every(argvOk))) {
		invalid(configPath, "dashboard.usageLimits.omp");
	}
	if (limits.agy !== undefined && !argvOk(limits.agy)) invalid(configPath, "dashboard.usageLimits.agy");
	if (limits.agyAccount !== undefined && !argvOk(limits.agyAccount)) {
		invalid(configPath, "dashboard.usageLimits.agyAccount");
	}
	const agyAccountsDir =
		limits.agyAccountsDir === undefined
			? undefined
			: resolveUserDir(configPath, "dashboard.usageLimits.agyAccountsDir", limits.agyAccountsDir);
	rejectUnknownKeys(configPath, limits, "dashboard.usageLimits", ["omp", "agy", "agyAccount", "agyAccountsDir"]);
	return definedOnly({
		omp: limits.omp as string[][] | undefined,
		agy: limits.agy as string[] | undefined,
		agyAccount: limits.agyAccount as string[] | undefined,
		agyAccountsDir,
	});
}

/**
 * Top-level `model` and `thinking`, judged together: `thinking` depends on `agent` (the agy levels are agy-only).
 * Can push a warning, so callers attach `config.warnings` only after calling this.
 */
export function modelThinkingOf(
	configPath: string,
	root: Record<string, unknown>,
	agent: string | undefined,
	warnings: ConfigWarning[],
): { model: string | undefined; thinking: string | undefined } {
	const model = checkTopModel(configPath, optionalString(configPath, root, "model"));
	// Loads as before, but `run.ts` hands agy only a bare or `agy/` id: any other provider runs agy's default model.
	if (agent === "agy" && model?.includes("/") && !model.startsWith("agy/"))
		warnings.push({ field: "model", reason: "non_agy_model" });
	return {
		model,
		thinking: checkThinking(configPath, optionalString(configPath, root, "thinking"), agent, warnings),
	};
}

/**
 * Top-level `thinking`: for `agent: "agy"` it must be one of the driver's levels — the driver silently drops
 * anything else, so the file would claim a level no turn runs. For omp the levels are model-dependent (and `auto`
 * is a live selector), so an undocumented value only warns instead of refusing the boot.
 */
export function checkThinking(
	configPath: string,
	thinking: string | undefined,
	agent: string | undefined,
	warnings: ConfigWarning[],
): string | undefined {
	if (thinking === undefined) return undefined;
	if (agent === "agy") {
		if (!(AGY_THINKING_LEVELS as readonly string[]).includes(thinking)) invalid(configPath, "thinking");
	} else if (!(OMP_THINKING_LEVELS as readonly string[]).includes(thinking)) {
		warnings.push({ field: "thinking", reason: "unknown_thinking_level" });
	}
	return thinking;
}
