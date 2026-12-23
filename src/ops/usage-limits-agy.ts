import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchEnv } from "../dispatch/omp";
import { tokenEmail, tokenExpiryMs } from "../omp/agy-account-pool";
import type { ProcessRunner } from "../omp/process-runner-types";
import { isRecord } from "../omp/type-guards";
import { redact } from "../redact";
import { protectedDirs } from "../safety/forbidden-paths";
import { isInside } from "../safety/inside";
import { classifyAgyLogin } from "./agy-login-expired";
import type { Section } from "./section";
import { cleanError } from "./section-cache";

const AGY_ACCOUNT_TIMEOUT_MS = 30_000;
const STDOUT_CAP = 1_000_000;
/** At most this many accounts are queried at once; the rest wait for a free slot. */
export const USAGE_QUERY_CONCURRENCY = 4;
/** At most this many names are read from the `order` file; further names are skipped. */
const MAX_AGY_ACCOUNTS = 32;
const ACCOUNT_CHARS = 40;
const ACCOUNT_NAME = /^[A-Za-z0-9_-]+$/;
const DEFAULT_APP_DATA_PREFIX = "antigravity-cli-acct-";
const STALE_LAST_GOOD_TTL_MS = 24 * 60 * 60_000;
const STALE_LAST_GOOD_LIMIT = 32;

export interface CollectAgyAccountsOptions {
	geminiDir?: string;
	appDataPrefix?: string;
	allowStaleOnFailure?: boolean;
	now?: () => number;
}

export interface CollectedAgyAccounts {
	account?: string;
	accounts: UsageAccount[];
	stale?: true;
}

export interface UsageRow {
	label: string;
	window: "5h" | "weekly" | "other";
	windowLabel: string;
	remainingPct: number;
	/** Epoch ms of the window's reset, when the source tells. */
	resetsAt?: number;
}

/** One Antigravity account's quota snapshot under `~/.agy-accounts` (`active`: currently selected slot). */
export type UsageAccount = { name: string; active?: boolean; blockedUntil?: number } & (
	| { ok: true; rows: UsageRow[] }
	| { ok: false; error: string }
);

/** Runtime quota-switch overlay read from `<home>/config.json` -> `agyAccounts.statePath`. */
export interface AgyBlockedOverlay {
	current?: string;
	blocked: Record<string, number>;
}

/** The fields of a peer install the blocked overlay reads. */
export interface AgyPeerHome {
	readonly home: string;
	readonly ssh?: string;
}

export function clampPct(pct: number): number {
	return Math.min(100, Math.max(0, pct));
}

/**
 * `agy -p /usage` lines `group\tlimit name\tremaining %\tISO time`. Assumes non-TTY pipe output (a terminal run draws a
 * different layout). Blank lines are skipped; `disabled` in the remaining field (when an upper window such as weekly is
 * exhausted) parses as `0%` without a reset time; any other non-percentage or wrong-column line fails the whole source.
 */
export function parseAgy(stdout: string): UsageRow[] | string {
	const rows: UsageRow[] = [];
	for (const [i, line] of stdout.split("\n").entries()) {
		if (line.trim() === "") continue;
		const cols = line.replace(/\r$/, "").split("\t");
		const [group, limit, pct, time] = cols;
		if (cols.length !== 4 || group === undefined || limit === undefined || pct === undefined || time === undefined) {
			return `${i + 1}번째 줄 칸 수`;
		}
		const rawPct = pct.trim();
		let remainingPct: number;
		if (/^disabled$/i.test(rawPct)) {
			remainingPct = 0;
		} else {
			const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(rawPct);
			if (match?.[1] === undefined) return `${i + 1}번째 줄 남은 %`;
			remainingPct = clampPct(Math.round(Number(match[1])));
		}
		const resetsAt = Date.parse(time.trim());
		rows.push({
			label: group,
			window: /five hour/i.test(limit) ? "5h" : /weekly/i.test(limit) ? "weekly" : "other",
			windowLabel: limit,
			remainingPct,
			...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
		});
	}
	return rows.length === 0 ? "빈 출력" : rows;
}

function readOrderAccounts(accountsDir: string): string[] | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(accountsDir, "order"), "utf8");
	} catch {
		return undefined;
	}
	const names: string[] = [];
	const seen = new Set<string>();
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const name = trimmed.split(/\s+/)[0] ?? "";
		if (!ACCOUNT_NAME.test(name) || seen.has(name)) continue;
		if (!existsSync(join(accountsDir, `${name}.token`))) continue;
		seen.add(name);
		names.push(name);
		if (names.length >= MAX_AGY_ACCOUNTS) break;
	}
	return names.length === 0 ? undefined : names;
}

function readCurrentFile(accountsDir: string): string | undefined {
	try {
		const line = readFileSync(join(accountsDir, "current"), "utf8")
			.split(/\r?\n/)
			.find((part) => part.trim() !== "")
			?.trim();
		return line === undefined ? undefined : redact(line).slice(0, ACCOUNT_CHARS);
	} catch {
		return undefined;
	}
}

function mtimeMsOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return -1;
	}
}

function tokenPreferable(
	candidateMtime: number,
	candidateExpiry: number | undefined,
	bestMtime: number,
	bestExpiry: number | undefined,
): boolean {
	if (candidateExpiry !== undefined && bestExpiry !== undefined && candidateExpiry !== bestExpiry) {
		return candidateExpiry > bestExpiry;
	}
	return candidateMtime > bestMtime;
}

/** Prefers an isolated `--app-data-dir` token or active live token over `<name>.token` when its email matches and expiry (then mtime) is newer. */
function pickTokenSource(
	accountsDir: string,
	name: string,
	active: boolean,
	geminiDir: string,
	appDataPrefix: string,
): string {
	const slot = join(accountsDir, `${name}.token`);
	const slotEmail = tokenEmail(slot);
	let best = slot;
	let bestMtime = mtimeMsOf(slot);
	let bestExpiry = tokenExpiryMs(slot);
	const isolated = join(geminiDir, `${appDataPrefix}${name}`, "antigravity-oauth-token");
	if (existsSync(isolated) && slotEmail !== undefined && tokenEmail(isolated) === slotEmail) {
		const mtime = mtimeMsOf(isolated);
		const expiry = tokenExpiryMs(isolated);
		if (tokenPreferable(mtime, expiry, bestMtime, bestExpiry)) {
			best = isolated;
			bestMtime = mtime;
			bestExpiry = expiry;
		}
	}
	if (active) {
		const live = join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
		if (existsSync(live) && slotEmail !== undefined && tokenEmail(live) === slotEmail) {
			const mtime = mtimeMsOf(live);
			const expiry = tokenExpiryMs(live);
			if (tokenPreferable(mtime, expiry, bestMtime, bestExpiry)) {
				best = live;
				bestMtime = mtime;
				bestExpiry = expiry;
			}
		}
	}
	return best;
}

async function queryAgyAccount(
	argv: string[],
	accountsDir: string,
	name: string,
	active: boolean,
	run: ProcessRunner,
	geminiDir: string,
	appDataPrefix: string,
): Promise<UsageAccount> {
	const fail = (error: string): UsageAccount => ({
		name,
		...(active ? { active: true } : {}),
		ok: false,
		error: cleanError(error),
	});
	const tmp = mkdtempSync(join(tmpdir(), "jabbu-agy-usage-"));
	try {
		let out: Awaited<ReturnType<ProcessRunner>>;
		try {
			chmodSync(tmp, 0o700);
			const cliDir = join(tmp, ".gemini", "antigravity-cli");
			mkdirSync(cliDir, { recursive: true, mode: 0o700 });
			chmodSync(cliDir, 0o700);
			const dst = join(cliDir, "antigravity-oauth-token");
			copyFileSync(pickTokenSource(accountsDir, name, active, geminiDir, appDataPrefix), dst);
			chmodSync(dst, 0o600);
			out = await run(argv, {
				timeoutMs: AGY_ACCOUNT_TIMEOUT_MS,
				stdoutCap: STDOUT_CAP,
				env: { ...dispatchEnv(process.env), HOME: tmp },
			});
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		if (out.timedOut) return fail(`${AGY_ACCOUNT_TIMEOUT_MS / 1000}초 안에 끝나지 않음`);
		if (out.code !== 0) {
			const reason = (out.stderr ?? "").trim().split("\n").at(-1) ?? "";
			return fail(`종료 코드 ${out.code}${reason === "" ? "" : `: ${reason}`}`);
		}
		if (out.stdout.trim() === "") return fail("빈 출력");
		const rows = parseAgy(out.stdout);
		return typeof rows === "string"
			? fail(`응답 형식 오류: ${rows}`)
			: { name, ...(active ? { active: true } : {}), ok: true, rows };
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** Runs `jobs` with at most `limit` in flight (default {@link USAGE_QUERY_CONCURRENCY}), keeping result order. */
export async function runBounded<T>(
	jobs: ReadonlyArray<() => Promise<T>>,
	limit: number = USAGE_QUERY_CONCURRENCY,
): Promise<T[]> {
	const results: T[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, jobs.length) }, async () => {
			for (;;) {
				const index = next;
				next += 1;
				if (index >= jobs.length) return;
				const job = jobs[index];
				if (job === undefined) return;
				results[index] = await job();
			}
		}),
	);
	return results;
}

interface RawCollected {
	accounts: UsageAccount[];
}

const agyUsageInFlight = new Map<string, Promise<RawCollected>>();
const agyUsageLastGood = new Map<string, { at: number; accounts: UsageAccount[] }>();

/** Test seam: drops the module-level single-flight and last-good caches. */
export function resetAgyUsageCache(): void {
	agyUsageInFlight.clear();
	agyUsageLastGood.clear();
}

function shapeCollected(
	accounts: UsageAccount[],
	active: string | undefined,
): { account?: string; accounts: UsageAccount[] } {
	return {
		...(active === undefined ? {} : { account: active }),
		accounts: accounts.map((account) => {
			const { active: _oldActive, ...rest } = account;
			return (account.name === active ? { ...rest, active: true } : rest) as UsageAccount;
		}),
	};
}

/** Queries every valid `<name>.token` listed in `<accountsDir>/order` (at most {@link MAX_AGY_ACCOUNTS}, at most
 * {@link USAGE_QUERY_CONCURRENCY} at once) using isolated temp `HOME` dirs. Concurrent callers sharing the same
 * collection environment share one underlying run; stale last-good results are opt-in for transient failures. */
export async function collectAgyAccounts(
	argv: string[],
	accountsDir: string,
	activeName: string | undefined,
	run: ProcessRunner,
	options?: CollectAgyAccountsOptions,
): Promise<CollectedAgyAccounts | undefined> {
	const names = readOrderAccounts(accountsDir);
	if (names === undefined) return undefined;
	const geminiDir = options?.geminiDir ?? join(homedir(), ".gemini");
	const appDataPrefix = options?.appDataPrefix ?? DEFAULT_APP_DATA_PREFIX;
	const now = options?.now ?? (() => Date.now());
	const cacheKey = `${accountsDir}\0${argv.join("\0")}\0${geminiDir}\0${appDataPrefix}`;
	let flight = agyUsageInFlight.get(cacheKey);
	if (flight === undefined) {
		const queryActive = activeName ?? readCurrentFile(accountsDir);
		const started = (async (): Promise<RawCollected> => {
			const accounts = await runBounded(
				names.map(
					(name) => () => queryAgyAccount(argv, accountsDir, name, name === queryActive, run, geminiDir, appDataPrefix),
				),
				USAGE_QUERY_CONCURRENCY,
			);
			if (accounts.some((account) => account.ok)) {
				if (!agyUsageLastGood.has(cacheKey) && agyUsageLastGood.size >= STALE_LAST_GOOD_LIMIT) {
					const oldest = agyUsageLastGood.keys().next().value;
					if (oldest !== undefined) agyUsageLastGood.delete(oldest);
				}
				agyUsageLastGood.set(cacheKey, { at: now(), accounts });
			}
			return { accounts };
		})();
		flight = started.finally(() => {
			agyUsageInFlight.delete(cacheKey);
		});
		agyUsageInFlight.set(cacheKey, flight);
	}
	const raw = await flight;
	const resolvedActive = activeName ?? readCurrentFile(accountsDir);
	if (
		options?.allowStaleOnFailure === true &&
		raw.accounts.length > 0 &&
		raw.accounts.every((account) => !account.ok) &&
		raw.accounts.every((account) => classifyAgyLogin(account) !== "expired")
	) {
		const good = agyUsageLastGood.get(cacheKey);
		if (good !== undefined && now() - good.at <= STALE_LAST_GOOD_TTL_MS) {
			return { ...shapeCollected(good.accounts, resolvedActive), stale: true };
		}
	}
	return shapeCollected(raw.accounts, resolvedActive);
}

const currentHome = (): string => process.env.HOME || homedir();

function expandOverlayPath(raw: string, userHome = currentHome()): string | undefined {
	if (raw.includes("secrets")) return undefined;
	const resolved = raw === "~" ? userHome : raw.startsWith("~/") ? join(userHome, raw.slice(2)) : raw;
	return resolved.startsWith("/") && !resolved.includes("secrets") ? resolved : undefined;
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeOverlayFile(raw: string, homeDir: string, userHome = currentHome()): string | undefined {
	const statePath = expandOverlayPath(raw, userHome);
	if (statePath === undefined) return undefined;
	let realPath: string;
	try {
		const stat = lstatSync(statePath);
		if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
		realPath = realpathSync(statePath);
	} catch {
		return undefined;
	}
	if (realPath.includes("secrets")) return undefined;
	if (protectedDirs(homeDir, userHome).some((dir) => isInside(realPath, dir))) return undefined;
	return realPath;
}

/** `agyAccounts` of `<homeDir>/config.json`, BOM stripped as `loadConfig` does; `undefined` without a readable block. */
export function readAgyAccountsBlock(homeDir: string): Record<string, unknown> | undefined {
	try {
		const cfg: unknown = JSON.parse(readFileSync(join(homeDir, "config.json"), "utf8").replace(/^\uFEFF/, ""));
		return isRecord(cfg) && isRecord(cfg.agyAccounts) && !Array.isArray(cfg.agyAccounts) ? cfg.agyAccounts : undefined;
	} catch {
		return undefined;
	}
}

/** The daemon's quota-state file: `agyAccounts.statePath`, or `<homeDir>/agy-quota-state.json` when it is omitted. */
export function readAgyStatePath(homeDir: string): string | undefined {
	const block = readAgyAccountsBlock(homeDir);
	if (block === undefined) return undefined;
	const raw = block.statePath === undefined ? join(homeDir, "agy-quota-state.json") : block.statePath;
	return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

/** Reads the quota-state file (`{ current, blocked }`) across primary and peer homes; rejects symlinks & protected paths. */
export function readAgyBlockedOverlay(homeDir: string, peers: readonly AgyPeerHome[], now: number): AgyBlockedOverlay {
	const overlay: AgyBlockedOverlay = { blocked: {} };
	for (const dir of [homeDir, ...peers.filter((p) => p.ssh === undefined).map((p) => p.home)]) {
		const configured = readAgyStatePath(dir);
		if (configured === undefined) continue;
		const statePath = safeOverlayFile(configured, dir);
		if (statePath === undefined) continue;
		try {
			const state = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
			if (typeof state !== "object" || state === null || Array.isArray(state)) continue;
			const { current, blocked } = state as { current?: unknown; blocked?: unknown };
			if (overlay.current === undefined && typeof current === "string" && current.trim() !== "") {
				overlay.current = redact(current.trim()).slice(0, ACCOUNT_CHARS);
			}
			if (typeof blocked === "object" && blocked !== null && !Array.isArray(blocked)) {
				for (const [acct, until] of Object.entries(blocked)) {
					if (UNSAFE_OBJECT_KEYS.has(acct)) continue;
					if (typeof until === "number" && Number.isFinite(until) && until > now) {
						const prev = Object.hasOwn(overlay.blocked, acct) ? (overlay.blocked[acct] ?? 0) : 0;
						overlay.blocked[acct] = Math.max(prev, until);
					}
				}
			}
		} catch {
			// ignore unreadable or malformed quota-state file
		}
	}
	return overlay;
}

/** Shallow-copies `section` to attach active `blockedUntil` timestamps and live `current` slot without mutating cache. */
export function applyAgyBlockedOverlay<
	T extends { sources: Array<{ name: string; account?: string; accounts?: UsageAccount[] }> },
>(section: Section<T>, overlay: AgyBlockedOverlay, now: number): Section<T> {
	if (!section.ok) return section;
	if (overlay.current === undefined && Object.keys(overlay.blocked).length === 0) return section;
	let changed = false;
	const sources = section.sources.map((source) => {
		if (source.name !== "Antigravity" || source.accounts === undefined) return source;
		const hasCurrent = overlay.current !== undefined && source.accounts.some((a) => a.name === overlay.current);
		const accounts = source.accounts.map((acct): UsageAccount => {
			const rawUntil = Object.hasOwn(overlay.blocked, acct.name) ? overlay.blocked[acct.name] : undefined;
			const until = rawUntil !== undefined && rawUntil > now ? rawUntil : undefined;
			const active = hasCurrent ? acct.name === overlay.current : acct.active;
			const { active: _oldActive, blockedUntil: _oldBlk, ...rest } = acct;
			return {
				...rest,
				...(active === true ? { active: true } : {}),
				...(until === undefined ? {} : { blockedUntil: until }),
			} as UsageAccount;
		});
		changed = true;
		return {
			...source,
			...(hasCurrent && overlay.current !== undefined ? { account: overlay.current } : {}),
			accounts,
		};
	});
	return changed ? { ...section, sources } : section;
}

/** Convenience wrapper combining {@link readAgyBlockedOverlay} and {@link applyAgyBlockedOverlay}. */
export function withAgyBlockedOverlay<
	T extends { sources: Array<{ name: string; account?: string; accounts?: UsageAccount[] }> },
>(section: Section<T>, homeDir: string, peers: readonly AgyPeerHome[] | undefined, now: number): Section<T> {
	return applyAgyBlockedOverlay(section, readAgyBlockedOverlay(homeDir, peers ?? [], now), now);
}
