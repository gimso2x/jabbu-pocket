import { randomBytes } from "node:crypto";
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { cutCodePointSafe, errorFields } from "../channel/text";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { parseThreadRef } from "../core/normalize";
import { assertTimezone, nextFire, parseCron } from "../cron";
import { escapeDiscordMarkdown } from "../discord/format";
import { parseAt } from "../monitors/spec";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { TimerRow } from "../store/followup-timers";
import type { FollowupRow } from "../store/followups";
import { formatLocal } from "../time";
import type { DaemonContext } from "./daemon-context";
import type { recordReportNotice, settleThreads } from "./daemon-notify";
import { ingestOwnerText } from "./daemon-owner-ingest";

/** Head of a fired timer's turn text (the promise watch tells these turns from other `[자동 후속]` reports by it). */
export const TIMER_TURN_HEAD = `${AUTO_FOLLOWUP_PREFIX}] 타이머 `;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A one-shot timer is due 1 minute .. 7 days ahead (the sweep runs every 15 s, so less cannot be kept). */
const MIN_AHEAD_MS = MINUTE_MS;
const MAX_AHEAD_MS = 7 * DAY_MS;
/** Longest wake text. */
const NOTE_MAX = 800;
const OPEN_PER_ORIGIN_MAX = 16;
/** An occurrence this much past its time is announced as late. */
const LATE_MS = MINUTE_MS;
/** A timer later than this past its time is not fired but closed (`expires_at = due_at + window`). */
const EXPIRY_WINDOW_MS = DAY_MS;
const LIST_NOTE_SHOWN = 120;
const DURATION = /^(\d+d)?(\d+h)?(\d+m)?(\d+s)?$/;

/** The post and settle steps of `daemon-notify`, handed in so this module does not import it back. */
interface TimerSweepIo {
	notice: typeof recordReportNotice;
	settle: typeof settleThreads;
}

/** The thread a timer wakes, already checked by `followup arm`. */
export interface TimerBase {
	origin: string;
	threadRef: string;
	label: string;
}

type When = { dueAt: number; cron: string | null; zone: string | null } | { error: string };

/** `30m`, `2h`, `1h30m`, `45s`, `1d` to milliseconds; `undefined` for anything else or the empty string. */
function parseDelay(text: string): number | undefined {
	const m = DURATION.exec(text.trim());
	if (m === null || m[0] === "") return undefined;
	const part = (g: string | undefined, unit: number): number => (g === undefined ? 0 : Number.parseInt(g, 10) * unit);
	return part(m[1], DAY_MS) + part(m[2], HOUR_MS) + part(m[3], MINUTE_MS) + part(m[4], 1000);
}

/** Validates the one of `in` / `at` / `cron` a request carries and computes the first due time; no I/O. */
export function parseTimerWhen(request: Record<string, unknown>, timezone: string, now: number): When {
	const given = (["in", "at", "cron"] as const).filter((key) => request[key] !== undefined);
	if (given.length !== 1) return { error: "followup arm timer takes exactly one of --in, --at, --cron" };
	const kind = given[0] as "in" | "at" | "cron";
	const value = request[kind];
	const zoneArg = request.zone;
	if (typeof value !== "string" || (zoneArg !== undefined && typeof zoneArg !== "string"))
		return { error: `followup arm --${kind} and --zone must be strings` };
	if (zoneArg !== undefined && kind !== "cron") return { error: "followup arm --zone goes with --cron only" };
	try {
		if (kind === "cron") {
			const zone = zoneArg ?? timezone;
			assertTimezone(zone);
			const dueAt = nextFire(parseCron(value), zone, now);
			if (dueAt === undefined) return { error: `followup arm cron never fires: ${value}` };
			return { dueAt, cron: value.trim(), zone };
		}
		const delay = kind === "in" ? parseDelay(value) : undefined;
		if (kind === "in" && delay === undefined)
			return { error: `followup arm --in is like 30m, 2h, 1h30m, 45s: ${value}` };
		const dueAt = delay === undefined ? parseAt(value, timezone) : now + delay;
		if (dueAt < now + MIN_AHEAD_MS || dueAt > now + MAX_AHEAD_MS)
			return { error: "followup arm time must be 1 minute to 7 days ahead" };
		return { dueAt, cron: null, zone: null };
	} catch (error) {
		return { error: `followup arm --${kind}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** The timer branch of IPC `followup_arm`: `base` is the checked thread, `request` carries in/at/cron/zone/text/closeOnPeer. */
export function armTimer(ctx: DaemonContext, request: Record<string, unknown>, base: TimerBase): unknown {
	const store = ctx.store;
	if (store === undefined) return { ok: false, error: "daemon not started" };
	const { text, closeOnPeer } = request;
	if (typeof text !== "string" || (closeOnPeer !== undefined && typeof closeOnPeer !== "boolean"))
		return { ok: false, error: "followup arm timer needs --text" };
	const note = redact(text.replace(/\s+/g, " ").trim());
	if (note === "") return { ok: false, error: "followup arm timer needs a non-empty --text" };
	if (note.length > NOTE_MAX) return { ok: false, error: `followup arm --text is ${NOTE_MAX} chars at most` };
	const now = ctx.clock.now();
	const tz = ctx.options.config.timezone;
	const when = parseTimerWhen(request, tz, now);
	if ("error" in when) return { ok: false, error: when.error };
	const timers = store.followups.timers;
	if (timers.hasOpenLabel(base.threadRef, base.label))
		return { ok: false, error: `followup arm label ${base.label} is already armed in this thread: disarm it first` };
	if (timers.openCountOfOrigin(base.origin) >= OPEN_PER_ORIGIN_MAX)
		return { ok: false, error: `followup arm: ${OPEN_PER_ORIGIN_MAX} open timers in this conversation already` };
	const id = timers.arm({
		...base,
		note,
		cron: when.cron,
		zone: when.zone,
		dueAt: when.dueAt,
		expiresAt: when.dueAt + EXPIRY_WINDOW_MS,
		closeOnPeer: closeOnPeer === true,
		now,
	});
	ctx.log.info("followup_timer_armed", { id, origin: base.origin, due: when.dueAt, cron: when.cron !== null });
	return { ok: true, id, next: formatLocal(when.dueAt, tz) };
}

/** IPC `followup_list`: one line per open timer in due order (`request.origin` narrows to one conversation). */
export function listTimers(ctx: DaemonContext, request: Record<string, unknown>): unknown {
	const store = ctx.store;
	if (store === undefined) return { ok: false, error: "daemon not started" };
	const origin = request.origin;
	if (origin !== undefined && typeof origin !== "string")
		return { ok: false, error: "followup_list origin must be a string" };
	const tz = ctx.options.config.timezone;
	const lines = store.followups.timers.open(origin).map((row) => {
		const note =
			row.note.length > LIST_NOTE_SHOWN
				? `${cutCodePointSafe(row.note, LIST_NOTE_SHOWN)}(${[...row.note].length}자)`
				: row.note;
		return [
			`#${row.id}`,
			row.label,
			row.dueAt === null ? "-" : formatLocal(row.dueAt, tz),
			row.cron === null ? "once" : `cron ${row.cron} ${row.zone ?? tz}`,
			`fired=${row.fired}`,
			...(row.closeOnPeer ? ["peer-close"] : []),
			note,
		].join(" | ");
	});
	return { ok: true, text: lines.length === 0 ? "타이머 없음" : lines.join("\n") };
}

/** The expiry warning of a timer row that sat 24 h past its time (the wait rows keep their own text). */
export function timerExpiryText(ctx: DaemonContext, row: FollowupRow): string {
	const planned = formatLocal(row.expiresAt - EXPIRY_WINDOW_MS, ctx.options.config.timezone);
	return `⚠️ 타이머 ${row.label}이 예정 시각(${planned})보다 24시간 넘게 늦어 발사하지 않고 닫았습니다`;
}

/**
 * A cron timer past its 24 h window skips just the missed occurrence instead of closing the series: its next
 * occurrence moves to the first fire after now (as `claimOccurrence` does for a fired one). One-shots keep the
 * close behaviour. `whileAdvanced` records the skip warning inside the move's transaction (the `expire()` pattern),
 * so a warning that fails to record rolls the move back. The skipped row and its new due time, or `undefined`
 * when it is not a cron timer past its time.
 */
export function skipMissedCronTimer(
	ctx: DaemonContext,
	id: number,
	now: number,
	whileAdvanced: (row: TimerRow, nextAt: number) => void,
): { row: TimerRow; nextAt: number } | undefined {
	const store = ctx.store;
	if (store === undefined) return undefined;
	const row = store.followups.timers.get(id);
	if (row === undefined || row.cron === null || row.expiresAt > now) return undefined;
	const zone = row.zone ?? ctx.options.config.timezone;
	const nextAt = nextFire(parseCron(row.cron), zone, now);
	if (nextAt === undefined) return undefined;
	const moved = store.followups.timers.advancePastExpiry(id, nextAt, nextAt + EXPIRY_WINDOW_MS, now, whileAdvanced);
	return moved === undefined ? undefined : { row, nextAt };
}

/** The skip warning of a cron timer that missed one occurrence (the series stays armed). */
export function timerSkippedText(ctx: DaemonContext, row: TimerRow, nextAt: number): string {
	const planned = formatLocal(row.dueAt ?? row.expiresAt - EXPIRY_WINDOW_MS, ctx.options.config.timezone);
	const next = formatLocal(nextAt, ctx.options.config.timezone);
	return `⚠️ 타이머 ${row.label} 한 회차를 건너뛰었습니다 — 예정 시각(${planned})이 24시간 넘게 지나 다음 회차(${next})에 울립니다`;
}

/** Sweep ①: occurrences claimed but never posted (`fired > injected`) are settled with one warning line each, once. */
export async function settleMissedTimers(ctx: DaemonContext, io: TimerSweepIo): Promise<void> {
	const store = ctx.store;
	if (store === undefined) return;
	const closedThreads: string[] = [];
	const now = ctx.clock.now();
	// A claimed occurrence whose turn was recorded but `markInjected` never ran (a crash after ingest returned, or
	// a status-post throw after the inbound row): its marker links it to the inbound row, so it was delivered —
	// catch `injected` up silently instead of warning it missed. A one-shot closes as `fired`, not `missed`.
	for (const row of store.followups.timers.unsettledMarked()) {
		if (row.firedMarkerTs === null || store.getInbound(row.firedMarkerTs) === undefined) continue;
		if (!store.followups.timers.markInjected(row.id, row.fired)) continue;
		if (row.cron === null && store.followups.close(row.id, "fired", now) !== undefined)
			closedThreads.push(row.threadRef);
	}
	// The warning is recorded inside the settle's transaction (the `expire()` pattern): a notice that fails to record
	// throws, the settle rolls back, and the next sweep retries it instead of losing the warning forever.
	const { settled, failed } = store.followups.timers.settleMissed(now, ({ row, n }) => {
		const notice = io.notice(ctx, {
			origin: row.origin,
			thread: parseThreadRef(row.threadRef)?.threadTs,
			text: `⚠️ 타이머 ${row.label} #${n} 발사가 끝까지 가지 못했습니다`,
		});
		if (!notice.ok) throw new Error(`missed-timer notice not recorded: ${notice.error}`);
	});
	for (const { row, closed } of settled) if (closed) closedThreads.push(row.threadRef);
	for (const { row, error } of failed)
		ctx.log.warn("timer_missed_notice_failed", { id: row.id, ...errorFields(error) });
	await io.settle(ctx, closedThreads);
}

/** Rate-limited timers waiting out Discord's `retryAfterMs` before retrying (in-memory; a restart retries sooner). */
const rateLimitedTimers = new WeakMap<Store, Map<number, number>>();
const rateLimitedOf = (store: Store): Map<number, number> => {
	const known = rateLimitedTimers.get(store);
	if (known !== undefined) return known;
	const made = new Map<number, number>();
	rateLimitedTimers.set(store, made);
	return made;
};

/** Lateness of one minute and up as `N분` or `N시간 M분`. */
function lateText(lateMs: number): string {
	const minutes = Math.floor(lateMs / MINUTE_MS);
	return minutes < 60 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

/** One occurrence: claim its number in the ledger first, then post; a failed post stays `fired > injected` for sweep ①. */
async function fireOne(ctx: DaemonContext, io: TimerSweepIo, row: TimerRow): Promise<void> {
	const store = ctx.store;
	const target = parseThreadRef(row.threadRef);
	if (store === undefined || target === undefined) return;
	// Read fresh per row: a slow post for an earlier row must not stale this row's next occurrence or its lateness.
	const now = ctx.clock.now();
	const timers = store.followups.timers;
	const n = row.fired + 1;
	const zone = row.zone ?? ctx.options.config.timezone;
	const nextAt = row.cron === null ? undefined : nextFire(parseCron(row.cron), zone, now);
	const next = nextAt === undefined ? null : { dueAt: nextAt, expiresAt: nextAt + EXPIRY_WINDOW_MS };
	if (!timers.claimOccurrence(row.id, row.fired, next)) return;
	const late = now - (row.dueAt ?? now);
	const head = `${TIMER_TURN_HEAD}${row.label} #${n}${late >= LATE_MS ? ` — ${lateText(late)} 늦음` : ""}`;
	const marker = `🧪 inject ${randomBytes(6).toString("hex")}\n> ${escapeDiscordMarkdown(`타이머 ${row.label} #${n}`)}`;
	const posted: { ts?: string; onPosted?: (markerTs: string) => void } = {};
	posted.onPosted = (postedTs) => timers.recordFiredMarker(row.id, n, `${target.channel}:${postedTs}`);
	try {
		const { outcome } = await ingestOwnerText(
			ctx,
			{ channel: target.channel, threadTs: target.threadTs, kind: "ch", injected: true },
			`${head}: ${row.note}`,
			marker,
			undefined,
			posted,
		);
		if (outcome !== "recorded" && outcome !== "duplicate") {
			ctx.log.warn("timer_fire_rejected", { id: row.id, n, outcome });
			return;
		}
	} catch (error) {
		// The turn was recorded and only a later step threw (e.g. the ⏳ status post): the occurrence was
		// delivered, so mark it injected quietly instead of logging a failure and warning "missed" next sweep.
		if (posted.ts !== undefined && store.getInbound(`${target.channel}:${posted.ts}`) !== undefined) {
			if (timers.markInjected(row.id, n)) {
				if (next === null && store.followups.close(row.id, "fired", ctx.clock.now()) !== undefined)
					await io.settle(ctx, [row.threadRef]);
			}
			return;
		}
		if (
			posted.ts === undefined &&
			error instanceof DiscordRateLimitedError &&
			timers.releaseOccurrence(row.id, n, { dueAt: row.dueAt, expiresAt: row.expiresAt })
		) {
			const retryAfterMs = Math.max(0, error.retryAfterMs);
			rateLimitedOf(store).set(row.id, ctx.clock.now() + retryAfterMs);
			ctx.log.warn("timer_fire_rate_limited", {
				id: row.id,
				n,
				retry_after_ms: retryAfterMs,
				global: error.global,
			});
			return;
		}
		// The thread is gone (or the bot lost access to it): the timer can never fire there again, so it closes
		// on the first definitive failure instead of warning once per occurrence forever. A definitive 404 covers
		// both the transport-level 10003 and the port's own codeless `destination()` throw for a thread the gateway
		// reported deleted or the ledger knows is gone.
		if (
			error instanceof DiscordCallError &&
			(error.code === 10003 || error.code === 50001 || (error.kind === "definitive" && error.status === 404))
		) {
			if (store.followups.close(row.id, "thread_gone", ctx.clock.now()) !== undefined) {
				ctx.log.warn("timer_thread_gone", { id: row.id, n, ...errorFields(error) });
				await io.settle(ctx, [row.threadRef]);
			}
			return;
		}
		ctx.log.warn("timer_fire_failed", { id: row.id, n, ...errorFields(error) });
		return;
	}
	// A failed mark leaves the row open for the settler: it reconciles the occurrence from its marker instead of
	// this fire closing it as `fired` while `injected` never caught up.
	if (!timers.markInjected(row.id, n)) return;
	if (next !== null) return;
	if (store.followups.close(row.id, "fired", ctx.clock.now()) !== undefined) await io.settle(ctx, [row.threadRef]);
}

/** Sweep ③: due timers fire one after another, at most once per occurrence; nothing fires while the daemon drains. */
export async function fireDueTimers(ctx: DaemonContext, io: TimerSweepIo): Promise<void> {
	const store = ctx.store;
	const draining = (): boolean => ctx.router?.draining === true;
	if (store === undefined || draining()) return;
	const now = ctx.clock.now();
	const deferred = rateLimitedOf(store);
	for (const [id, until] of deferred) if (until <= now) deferred.delete(id);
	for (const row of store.followups.timers.due(now)) {
		// A drain that began during the previous row's post must not claim (and so lose) this one.
		if (draining()) return;
		if ((deferred.get(row.id) ?? 0) > now) continue;
		await fireOne(ctx, io, row);
	}
}
