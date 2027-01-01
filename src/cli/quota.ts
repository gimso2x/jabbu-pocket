// `jabbu-pocket quota status|lift|clear` CLI 명령.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { attempt } from "../attempt";
import { escapeControl } from "../escape-control";
import { AgyAccountPool } from "../omp/agy-account-pool";
import {
	clearQuotaLift,
	type QuotaLiftEntry,
	readQuotaGateSnapshot,
	readQuotaLifts,
	staleQuotaMinutes,
	writeQuotaLift,
} from "../ops/quota-gate";
import { QUOTA_RECOVERY_CURSOR, QuotaRecoveryTracker, type RuntimeQuotaHold } from "../ops/quota-recovery";
import { command, fail, out, parseUpTo, usageError, verbOf, wholeNumber } from "./command";
import { loadConfigIfPresent } from "./home-config";
import { QUOTA_USAGE } from "./usage";

const DEFAULT_LIFT_MINUTES = 60;
const MAX_LIFT_MINUTES = 1440;
const PROVIDER_ARG = /^(?:\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

const iso = (ms: number): string => new Date(ms).toISOString();

/** The daemon's stored hold cursor; undefined without a database, a cursor table or a cursor, and when unreadable. */
function storedHolds(homeDir: string): string | undefined {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return undefined;
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		// A home without the cursor table throws here like an unreadable one: both hold nothing.
		return db
			.query<{ last_ts: string }, [string]>("SELECT last_ts FROM slack_cursors WHERE cursor_key = ?")
			.get(QUOTA_RECOVERY_CURSOR)?.last_ts;
	} finally {
		db.close();
	}
}

/**
 * Runtime quota holds the daemon restored from the store cursor (`quota_recovery:holds`), still blocking at `now`.
 * Gate holds live in `quota-gate.json`; this is the queue-blocking side `quota status` omitted. A missing DB,
 * missing cursor table, or unreadable cursor means none — status never fails over it.
 */
function readRuntimeQuotaHolds(
	homeDir: string,
	now: number,
	lifts: ReadonlyMap<string, QuotaLiftEntry>,
): RuntimeQuotaHold[] {
	const raw = attempt(
		() => storedHolds(homeDir),
		() => undefined,
	);
	if (raw === undefined) return [];
	const tracker = new QuotaRecoveryTracker();
	tracker.restore(raw);
	return tracker.listHolds().filter((hold) => tracker.holdForProvider(hold.provider, now, lifts) !== undefined);
}

/**
 * Unblocks the exhausted accounts of an `agent: "agy"` bot (`account`, or `*` for all): its pool knows no provider
 * hold, only the blocks in its state file, which the daemon reads again before every pick. `undefined` = no agy bot.
 */
function unblockAgyAccounts(
	homeDir: string,
	account: string,
	now: number,
): { cleared: string[]; stuck: string[] } | undefined {
	const config = loadConfigIfPresent(homeDir);
	if (config?.agent !== "agy") return undefined;
	const pool = new AgyAccountPool({
		config: () => config.agyAccounts,
		// The daemon's own pool file (src/daemon/run.ts); `agyAccounts.statePath` replaces both.
		statePath: join(homeDir, "agy-quota-state.json"),
		now: () => now,
	});
	const cleared = pool.clearBlocked(account, now);
	// The pool only logs a failed save: read the file back so a block that stayed is not reported as cleared.
	return { cleared, stuck: cleared.filter((name) => pool.isBlocked(name, now)) };
}

/** The optional `<provider>` argument (or `*`), as typed. */
function providerArg(name: string, raw: string | undefined): string | undefined {
	if (raw !== undefined && !PROVIDER_ARG.test(raw)) usageError(`${name}: invalid provider ${raw}`, QUOTA_USAGE);
	return raw;
}

function needHome(name: string, homeDir: string): void {
	if (!existsSync(homeDir)) fail(`${name}: home directory does not exist: ${escapeControl(homeDir)}`);
}

function status(args: string[], homeDir: string, now: () => number): void {
	const { values } = parseUpTo(0, "quota status", args, { json: { type: "boolean" } }, QUOTA_USAGE);
	const at = now();
	const snapshot = readQuotaGateSnapshot(homeDir, at);
	const liftsMap = readQuotaLifts(homeDir, at);
	const lifts = [...liftsMap.values()].sort((a, b) => a.provider.localeCompare(b.provider));
	const runtimeHolds = readRuntimeQuotaHolds(homeDir, at, liftsMap);
	if (values.json === true) {
		out(JSON.stringify({ ...snapshot, lifts, runtimeHolds }));
		return;
	}
	const updated = snapshot.updatedAt === null ? "never" : iso(snapshot.updatedAt);
	const mode = snapshot.mode === "warn" ? " mode=warn" : "";
	const err = snapshot.lastError === undefined ? "" : ` last_error=${JSON.stringify(snapshot.lastError)}`;
	const staleMin = staleQuotaMinutes(snapshot.updatedAt, at);
	const stale = staleMin === undefined ? "" : ` stale_min=${staleMin}`;
	out(
		`quota_status held=${snapshot.held.length} runtime_held=${runtimeHolds.length} lifts=${lifts.length} updated=${updated}${mode}${err}${stale}`,
	);
	for (const hold of snapshot.held) {
		const causes = hold.causes.map((c) => `${c.label}:${Math.round(c.usedPct)}%->${iso(c.releaseAt)}`).join(",");
		out(`hold provider=${hold.provider} causes=${causes}`);
	}
	for (const { provider, origins, resetAt } of runtimeHolds)
		out(
			`runtime_hold provider=${provider} origins=${origins.length}${resetAt === undefined ? "" : ` reset=${iso(resetAt)}`}`,
		);
	for (const lift of lifts) out(`lift provider=${lift.provider} until=${iso(lift.untilMs)}`);
	const credits = Object.entries(snapshot.resetCredits ?? {}).sort(([a], [b]) => a.localeCompare(b));
	for (const [provider, { availableCount, redeemableCount, soonestExpiryAt }] of credits) {
		const expiry = soonestExpiryAt === undefined ? "" : ` soonest_expiry=${iso(soonestExpiryAt)}`;
		out(`reset_credits provider=${provider} available=${availableCount} redeemable=${redeemableCount}${expiry}`);
	}
}

function lift(args: string[], homeDir: string, now: () => number): void {
	const { values, positionals } = parseUpTo(1, "quota lift", args, { minutes: { type: "string" } }, QUOTA_USAGE);
	const target = providerArg("quota lift", positionals[0]) ?? "*";
	const minutes = wholeNumber(
		values.minutes,
		DEFAULT_LIFT_MINUTES,
		`quota lift: --minutes must be an integer between 1 and ${MAX_LIFT_MINUTES}`,
		1,
		MAX_LIFT_MINUTES,
	);
	needHome("quota lift", homeDir);
	const at = now();
	const entry = writeQuotaLift(homeDir, {
		provider: target.toLowerCase(),
		untilMs: at + minutes * 60_000,
		now: at,
	});
	out(`quota_lifted provider=${entry.provider} minutes=${minutes} until=${iso(entry.untilMs)}`);
	const agy = unblockAgyAccounts(homeDir, target, at);
	if (agy === undefined) return;
	if (agy.stuck.length > 0)
		fail(`quota lift: could not save the agy account state (still blocked: ${agy.stuck.join(",")})`);
	out(`agy_unblocked accounts=${agy.cleared.join(",") || "none"}`);
}

function clear(args: string[], homeDir: string): void {
	const { positionals } = parseUpTo(1, "quota clear", args, {}, QUOTA_USAGE);
	const provider = providerArg("quota clear", positionals[0])?.toLowerCase();
	// `clear` is the destructive half of the pair: like `lift`, refuse a home that was never initialized
	// instead of reporting a successful clear of nothing.
	needHome("quota clear", homeDir);
	const count = clearQuotaLift(homeDir, provider);
	out(`quota_cleared provider=${provider ?? "*"} count=${count}`);
}

/** `jabbu-pocket quota <status|lift|clear>` 실행기. */
export const quotaCommand = command((args: string[], homeDir: string, now: () => number = Date.now) => {
	const [sub, ...rest] = args;
	verbOf("quota", { status, lift, clear }, sub, QUOTA_USAGE)(rest, homeDir, now);
	return 0;
});
