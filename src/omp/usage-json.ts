// Ported from dbc-hbin/omp-superagent src/omp-usage.ts (MIT).
//
// The accounts' limits: one `omp usage --json --redact --no-extensions` call covers every configured provider. The quota
// gate and the dashboard read the parsed response; token/cost totals come from jabbu's own session files
// (src/turn/usage.ts) instead.

import { redactThenClip } from "../redact";
import type { ProcessRunner, RunProcessOptions } from "./process-runner-types";

/** The ceiling of one metered window, as much of it as its readers use. */
export interface UsageLimit {
	label: string;
	amount: {
		unit: string;
		used?: number;
		limit?: number;
		remaining?: number;
		usedFraction?: number;
		remainingFraction?: number;
	};
	window?: {
		id: string;
		label: string;
		resetsAt?: number;
		durationMs?: number;
		resetLabel?: string;
	};
	status?: string;
}

/** One provider's report: every account of it contributes one entry of `limits`. */
export interface UsageReport {
	provider: string;
	/** When omp read this report from the provider (epoch ms). omp answers from a 5-minute cache, so it can be older
	 * than the response's `generatedAt`; absent when omp did not send one. */
	fetchedAt?: number;
	limits: UsageLimit[];
}

/** The `omp usage --json` answer, cut down to what its readers use. */
export interface UsageResponse {
	generatedAt?: number;
	reports: UsageReport[];
	accountsWithoutUsage?: Array<{ provider: string; usageAuthRejected?: number }>;
	disabledCredentials?: Array<{ provider: string }>;
}

/** A whole run is 30 s at most (an omp child that hangs must not hold its caller). */
export const OMP_USAGE_TIMEOUT_MS = 30_000;
/** `omp usage --json` of every provider is ~30 KB; the cap leaves room for more accounts. */
export const OMP_USAGE_STDOUT_CAP = 4 * 1024 * 1024;

/** Display names the chat uses: the provider ids are the wire's, not the owner's words. */
export const PROVIDER_NAMES: Record<string, string> = {
	"openai-codex": "Codex",
	anthropic: "Claude",
	zai: "ZAI",
};

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function limitAmount(value: unknown): UsageLimit["amount"] | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const unit = str(record.unit);
	if (unit === undefined) return undefined;
	const amount: UsageLimit["amount"] = { unit };
	for (const key of ["used", "limit", "remaining", "usedFraction", "remainingFraction"] as const) {
		const value = num(record[key]);
		if (value !== undefined) amount[key] = value;
	}
	return amount;
}

function limitWindow(value: unknown): UsageLimit["window"] | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const id = str(record.id);
	const label = str(record.label);
	if (id === undefined || label === undefined) return undefined;
	const durationMs = num(record.durationMs);
	const window: NonNullable<UsageLimit["window"]> = { id, label, ...(durationMs !== undefined && { durationMs }) };
	const resetsAt = num(record.resetsAt);
	const resetLabel = str(record.resetLabel);
	if (resetsAt !== undefined) window.resetsAt = resetsAt;
	if (resetLabel !== undefined) window.resetLabel = resetLabel;
	return window;
}

function limitOf(value: unknown): UsageLimit | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const label = str(record.label);
	const amount = limitAmount(record.amount);
	if (label === undefined || amount === undefined) return undefined;
	const window = limitWindow(record.window);
	const status = str(record.status);
	return { label, amount, ...(window === undefined ? {} : { window }), ...(status === undefined ? {} : { status }) };
}

function reportOf(value: unknown): UsageReport | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const provider = str(record.provider);
	if (provider === undefined || !Array.isArray(record.limits)) return undefined;
	const limits = record.limits.map(limitOf);
	if (limits.includes(undefined)) return undefined;
	const fetchedAt = num(record.fetchedAt);
	return { provider, ...(fetchedAt === undefined ? {} : { fetchedAt }), limits: limits as UsageLimit[] };
}

function providersOf(value: unknown): Array<{ provider: string; usageAuthRejected?: number }> | undefined {
	if (value === undefined || !Array.isArray(value)) return undefined;
	const providers: Array<{ provider: string; usageAuthRejected?: number }> = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null) return undefined;
		const provider = str((entry as Record<string, unknown>).provider);
		if (provider === undefined) return undefined;
		const rejected = num((entry as Record<string, unknown>).usageAuthRejected);
		providers.push(rejected === undefined ? { provider } : { provider, usageAuthRejected: rejected });
	}
	return providers;
}

/**
 * The response as its readers take it, or undefined when it is not this shape at all (`omp usage` answers from
 * another version, or something that is not omp at all). A missing `reports` is a shape failure, never "no limits".
 */
export function parseUsageResponse(value: unknown): UsageResponse | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (!Array.isArray(record.reports)) return undefined;
	const reports: UsageReport[] = [];
	for (const entry of record.reports) {
		const report = reportOf(entry);
		if (report === undefined) return undefined;
		reports.push(report);
	}
	const response: UsageResponse = { reports };
	const generatedAt = num(record.generatedAt);
	if (generatedAt !== undefined) response.generatedAt = generatedAt;
	const withoutUsage = providersOf(record.accountsWithoutUsage);
	const disabled = providersOf(record.disabledCredentials);
	if (withoutUsage !== undefined) response.accountsWithoutUsage = withoutUsage;
	if (disabled !== undefined) response.disabledCredentials = disabled;
	return response;
}

export interface OmpUsageOptions {
	/** The bot's omp executable (`config.ompExecutable`). */
	executable: string;
	/** `--profile=<name>` of config `ompProfile` (absent: the inherited agent dir). */
	profile?: string;
	/** `--config <overlay>` of config `ompConfigOverlay` (absent: omp's own config). */
	overlayConfig?: string;
	/** The child's whole environment (already stripped by the caller: this is not `dispatchEnv`). */
	env: Record<string, string>;
	/** The omp child's cwd; `--no-env-file` does not exist for omp, so the dir only matters for relative paths. */
	cwd?: string;
	timeoutMs?: number;
	run: ProcessRunner;
}

/**
 * The argv of `omp usage`: `--redact` keeps account emails to their shortest unique prefix, `--no-extensions` keeps an
 * extension's load time out of the 30 s. The overlay is a global flag, so it comes before the subcommand.
 */
export function ompUsageArgs(options: Pick<OmpUsageOptions, "executable" | "profile" | "overlayConfig">): string[] {
	return [
		options.executable,
		...(options.overlayConfig === undefined ? [] : ["--config", options.overlayConfig]),
		...(options.profile === undefined ? [] : [`--profile=${options.profile}`]),
		"usage",
		"--json",
		"--redact",
		"--no-extensions",
	];
}

/**
 * Runs `omp usage` and parses its answer. Rejections carry the reason only; the caller redacts what it shows.
 */
export async function readOmpUsage(options: OmpUsageOptions): Promise<UsageResponse> {
	const runOptions: RunProcessOptions = {
		env: options.env,
		timeoutMs: options.timeoutMs ?? OMP_USAGE_TIMEOUT_MS,
		stdoutCap: OMP_USAGE_STDOUT_CAP,
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
	};
	const result = await options.run(ompUsageArgs(options), runOptions);
	const said = redactThenClip(result.stderr?.trim().split("\n").at(-1) ?? "", 160);
	if (result.timedOut)
		throw new Error(`omp usage timed out after ${(options.timeoutMs ?? OMP_USAGE_TIMEOUT_MS) / 1000}s`);
	if (result.code !== 0)
		throw new Error(`omp usage exited ${result.code ?? "without a code"}${said === "" ? "" : `: ${said}`}`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		throw new Error("omp usage answered no JSON");
	}
	const response = parseUsageResponse(parsed);
	if (response === undefined) throw new Error("unsupported omp usage response");
	return response;
}
