import type { ProcessRunner } from "../omp/process-runner-types";
import { isRecord } from "../omp/type-guards";
import type { UsageResetCredits } from "../omp/usage-json";
import type { Section } from "../ops/section";
import { cleanError, sectionCache } from "../ops/section-cache";
import { collectAgyAccounts, parseAgy, runBounded, type UsageAccount, type UsageRow } from "../ops/usage-limits-agy";
import { redact } from "../redact";
import { maskText } from "./trace-transcript";
import { parseOmp, parseOmpResetCredits } from "./usage-limits-omp";

export { parseAgy, parseOmp, type UsageAccount, type UsageRow };

/**
 * The "모델 한도" card: config `dashboard.usageLimits` runs `omp usage --json -r -p <provider>` (Claude, GLM)
 * and `agy -p /usage` (Antigravity). Each source fails alone without leaking account identifiers or secrets.
 */

/** A run is reused this long, failed runs too: the dashboard polls every 60 seconds even from a hidden tab. */
export const USAGE_LIMITS_TTL_MS = 15 * 60_000;
const COMMAND_TIMEOUT_MS = 20_000;
const STDOUT_CAP = 1_000_000;

/** `account`: the Antigravity account label from config `agyAccount` (the agy output names none). */
export type UsageSource = { name: string; account?: string; accounts?: UsageAccount[]; stale?: true } & (
	| { ok: true; rows: UsageRow[]; resetCredits?: UsageResetCredits }
	| { ok: false; error: string }
);

export interface UsageLimitsInfo {
	sources: UsageSource[];
}

export interface UsageLimitsConfig {
	omp?: string[][];
	agy?: string[];
	/** A command printing the logged-in agy account's label on its first line (e.g. `cat ~/.agy-accounts/current`). */
	agyAccount?: string[];
	/** Directory containing `order` and `<name>.token` files; queries the listed accounts, at most 4 at a time. */
	agyAccountsDir?: string;
}

type Kind = "omp" | "agy";

const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", zai: "GLM" };

const cache = sectionCache<UsageLimitsInfo>(USAGE_LIMITS_TTL_MS);
/** Test seam: the module-level cache (shared TTL, real clock) would carry one test's run into the next, so tests drop it. */
export const clearUsageLimitsCache = (): void => cache.clear();
/** The card's section, one run per config within {@link USAGE_LIMITS_TTL_MS}. Never rejects. */
export function readUsageLimits(
	config: UsageLimitsConfig,
	run: ProcessRunner,
	now: () => number,
): Promise<Section<UsageLimitsInfo>> {
	return cache.read(JSON.stringify(config), now, async () => ({ ok: true, sources: await collect(config, run) }));
}

async function readAgySource(config: UsageLimitsConfig, run: ProcessRunner): Promise<UsageSource | undefined> {
	if (config.agy === undefined) return undefined;
	const activeLabel = config.agyAccount === undefined ? undefined : await readAccount(config.agyAccount, run);
	if (config.agyAccountsDir !== undefined) {
		// The collector cuts a failed command's stderr short: mask it first, or a cut address would no longer be recognized.
		const maskedRun: ProcessRunner = async (argv, options) => {
			const out = await run(argv, options);
			return out.stderr === undefined ? out : { ...out, stderr: maskText(out.stderr) };
		};
		const multi = await collectAgyAccounts(config.agy, config.agyAccountsDir, activeLabel, maskedRun, {
			allowStaleOnFailure: true,
		});
		if (multi !== undefined) {
			const accounts = multi.accounts.map((entry) => (entry.ok ? entry : { ...entry, error: maskText(entry.error) }));
			const primary = accounts.find((entry) => entry.active) ?? accounts[0];
			const account = multi.account ?? primary?.name;
			const base = {
				name: "Antigravity",
				...(account === undefined ? {} : { account }),
				accounts,
				...(multi.stale === true ? { stale: true as const } : {}),
			};
			if (primary === undefined || !primary.ok)
				return { ...base, ok: false, error: primary?.error ?? "유효한 계정 없음" };
			return { ...base, ok: true, rows: primary.rows };
		}
	}
	const source = await readSource("agy", config.agy, run);
	return activeLabel === undefined ? source : { ...source, account: activeLabel };
}

async function collect(config: UsageLimitsConfig, run: ProcessRunner): Promise<UsageSource[]> {
	const ompJobs = (config.omp ?? []).map((argv) => () => readSource("omp", argv, run));
	const [ompSources, agySource] = await Promise.all([runBounded(ompJobs), readAgySource(config, run)]);
	return agySource === undefined ? ompSources : [...ompSources, agySource];
}

const ACCOUNT_CHARS = 40;

/** The first non-empty stdout line, cut to {@link ACCOUNT_CHARS}; a failed or empty run reads `계정 확인 실패`. */
async function readAccount(argv: string[], run: ProcessRunner): Promise<string> {
	const unknown = "계정 확인 실패";
	try {
		const out = await run(argv, { timeoutMs: COMMAND_TIMEOUT_MS });
		if (out.timedOut || out.code !== 0) return unknown;
		const line = out.stdout
			.split("\n")
			.find((part) => part.trim() !== "")
			?.trim();
		return line === undefined ? unknown : redact(line).slice(0, ACCOUNT_CHARS);
	} catch {
		return unknown;
	}
}

/** The provider after `-p` in an omp argv; `omp` when there is none. */
function providerOf(argv: string[]): string {
	const i = argv.indexOf("-p");
	return (i >= 0 ? argv[i + 1] : undefined) ?? "omp";
}

const displayName = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;

async function readSource(kind: Kind, argv: string[], run: ProcessRunner): Promise<UsageSource> {
	const name = kind === "agy" ? "Antigravity" : displayName(providerOf(argv));
	const failed = (error: string): UsageSource => ({ name, ok: false, error: cleanError(maskText(error)) });
	let out: Awaited<ReturnType<ProcessRunner>>;
	try {
		out = await run(argv, { timeoutMs: COMMAND_TIMEOUT_MS, stdoutCap: STDOUT_CAP });
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
	if (out.timedOut) return failed(`${COMMAND_TIMEOUT_MS / 1000}초 안에 끝나지 않음`);
	if (out.code !== 0) {
		const reason = (out.stderr ?? "").trim().split("\n").at(-1) ?? "";
		return failed(`종료 코드 ${out.code}${reason === "" ? "" : `: ${reason}`}`);
	}
	if (out.stdout.trim() === "") return failed("빈 출력");
	if (kind === "agy") {
		const rows = parseAgy(out.stdout);
		return typeof rows === "string" ? failed(`응답 형식 오류: ${rows}`) : { name, ok: true, rows };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(out.stdout);
	} catch {
		return failed("JSON이 아닌 출력");
	}
	const rows = parseOmp(parsed);
	if (typeof rows !== "string") {
		const resetCredits = parseOmpResetCredits(parsed);
		return { name, ok: true, rows, ...(resetCredits === undefined ? {} : { resetCredits }) };
	}
	return failed((rows === "reports" ? ompEmptyReason(parsed) : undefined) ?? `응답 형식 오류: ${rows}`);
}

function ompEmptyReason(value: unknown): string | undefined {
	if (!isRecord(value) || !Array.isArray(value.reports) || value.reports.length > 0) return undefined;
	if (Array.isArray(value.disabledCredentials) && value.disabledCredentials.length > 0) {
		const causes = value.disabledCredentials
			.map((item) => (isRecord(item) && typeof item.cause === "string" ? item.cause.trim() : ""))
			.filter(Boolean);
		if (causes.some((c) => /invalid_grant|refresh token expired|token refresh failed/i.test(c))) {
			return "인증 만료 (재로그인 필요)";
		}
		return causes[0] ? `인증 비활성: ${causes[0]}` : "인증 비활성 (재로그인 필요)";
	}
	if (!Array.isArray(value.accountsWithoutUsage) || value.accountsWithoutUsage.length === 0) return undefined;
	const rejected = value.accountsWithoutUsage.find(
		(item): item is { usageAuthRejected: number } =>
			isRecord(item) && typeof item.usageAuthRejected === "number" && Number.isFinite(item.usageAuthRejected),
	)?.usageAuthRejected;
	return rejected !== undefined ? `인증 거절 (${rejected} · 재로그인 필요)` : "한도 정보 없음";
}
