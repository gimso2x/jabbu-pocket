// Discord missed-message recovery (live gateway + `after=<watermark>` pagination per Discord conversation).
import {
	BOOTSTRAP_LOOKBACK_MS,
	countsTowardDeadLetter,
	DISCORD_QUARANTINE_RETRY_MS,
	DISCORD_SEEN_PREFIX,
	discordQuarantineKey,
	discordSeenKey,
	MAX_MESSAGE_ATTEMPTS,
	MAX_PAGES,
	SingleFlightBackfill,
} from "../channel/backfill";
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { DISCORD_EPOCH_MS, snowflakeAt } from "../channel/discord-ids";
import { errorFields, errorText } from "../channel/text";
import type { IngestOutcome } from "../channel/types";
import type { Logger } from "../log";
import { redact } from "../redact";
import { isTransientStorageError } from "../store/sqlite-error";
import { type BackfillBatch, type BackfillPage, plainPage } from "./backfill-page";
import type { DiscordMessageEvent, DiscordTransport } from "./transport";
import type { TypingTimers } from "./typing";

/** Discord's `limit` maximum for a channel's message list. */
export const PAGE_LIMIT = 100;
/** Discord JSON error codes of a channel the bot cannot read: Unknown Channel, Missing Access. */
const UNREADABLE_CODES: ReadonlySet<number> = new Set([10003, 50001]);
const NEW_CHANNEL_MAX_RETRIES = 2;
const MAX_PENDING_NEW_CHANNELS = 256;
/** A channel stopped by a transient failure is read again after this long, doubled each time up to the cap. */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const TIMEOUT_TIMERS: TypingTimers = {
	set: (fn, ms) => setTimeout(fn, ms).unref(),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The watermark key of a channel; the removed Slack backfill used `ch:` / `thr:`, so the two never share a row. */
export const discordCursorKey = (channelId: string): string => `dc:${channelId}`;

/** Epoch milliseconds a snowflake id was minted at. */
export const snowflakeTime = (id: string): number => Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);

/** When the owner sent the message a row stands for: `<channel>:<snowflake>` (a resumed `cut-` row by its original id, an edited row by its edit time — the edit, not the original post, is what the turn answers; an unparseable edit time stays unknown, never the original snowflake time; a `#handoff` row by its source message's snowflake — the thread is opened on that message); a slash command's `slash:<interaction id>` by that snowflake; lanes, web ids and the bot's own `slash:<channel>:<hex>` are unknown. */
export function discordSentAt(platformMessageId: string): number | undefined {
	const [, flake, edit] = /^(?:cut-)?(?:\d+|slash):(\d+)(?:#(?:edit:(.+)|handoff))?$/.exec(platformMessageId) ?? [];
	const at = edit !== undefined ? Date.parse(edit) : flake === undefined ? undefined : snowflakeTime(flake);
	return at === undefined || Number.isNaN(at) ? undefined : at;
}

/** A quarantined channel is read again once a day, so a restored channel or re-invited bot comes back by itself. */
export const QUARANTINE_RETRY_MS = DISCORD_QUARANTINE_RETRY_MS;

export interface BackfillCursors {
	getCursor(key: string): string | undefined;
	setCursor(key: string, value: string): void;
	deleteCursor(key: string): void;
	/** Absent: seen marks are never pruned. */
	listCursorKeys?(prefix: string): string[];
}

/** One channel to read: a DM (`dm: true`), a server channel or thread (`false`), or not known yet (`undefined`). */
export interface BackfillTarget {
	channelId: string;
	dm?: boolean | undefined;
}

export interface DiscordBackfillDeps {
	transport: Pick<DiscordTransport, "listMessages">;
	cursors: BackfillCursors;
	log: Logger;
	now(): number;
	/** Read fresh at every pass. */
	targets(): BackfillTarget[];
	/** Whether the adapter can take messages: false (gateway never came up) skips the pass, or the watermark would move over dropped ones. */
	ready(): Promise<boolean>;
	/**
	 * The channel as the adapter's cache knows it: `dm`, the server it belongs to (history rows carry none), or
	 * `undefined` when Discord has no such channel for the bot.
	 */
	locate(channelId: string): Promise<{ dm: true } | { dm: false; guildId: string } | undefined>;
	/** The live ingest path; a throw stops the target before that message (it is read again next pass). */
	ingest(event: DiscordMessageEvent): Promise<IngestOutcome>;
	/** Optional page transform (split peer replies joined into one): `held` is a closing answer left for the next page when `hold` allows it. */
	preparePage?(msgs: readonly DiscordMessageEvent[], carried: BackfillBatch | undefined, hold: boolean): BackfillPage;
	/**
	 * Once per target scan that recorded messages: `recovered` are their ids, oldest first; `dm` whether the channel is a
	 * DM. A throw is logged (`backfill_notice_failed`); the watermark has already moved.
	 */
	notify?(target: { channelId: string; dm: boolean; recovered: readonly string[] }): Promise<void>;
	maxPages?: number | undefined;
	/** One-shot timers of the retry after a transient failure (tests fire them by hand). Default `setTimeout`, unref'd. */
	timers?: TypingTimers | undefined;
}

/** Unknown Channel / Missing Access: the bot cannot read the channel at all. */
function unreadable(err: unknown): boolean {
	return err instanceof DiscordCallError && err.code !== undefined && UNREADABLE_CODES.has(err.code);
}

/** Single-flight recovery. An unreadable channel is quarantined for a day (kept in the ledger across restarts): one failed read a day. */
export class DiscordBackfill extends SingleFlightBackfill {
	readonly #deps: DiscordBackfillDeps;
	/** Channel → epoch ms it was quarantined at; an entry older than `QUARANTINE_RETRY_MS` is dropped when next asked. */
	readonly #quarantined = new Map<string, number>();
	readonly #timers: TypingTimers;
	/** The one pending retry timer of a channel, and its consecutive transient failures (the backoff step). */
	readonly #retries = new Map<string, unknown>();
	readonly #failures = new Map<string, number>();
	/** Newly seen channels from live intake awaiting short retries before 24h quarantine (channelId → timer reads). */
	readonly #pendingNewChannels = new Map<string, number>();
	/** What the next pass reads: every target after `trigger()`, else the channels whose retry timer fired. */
	#all = false;
	#due = new Set<string>();
	#stopped = false;

	constructor(deps: DiscordBackfillDeps) {
		super();
		this.#deps = deps;
		this.#timers = deps.timers ?? TIMEOUT_TIMERS;
	}

	override trigger(): void {
		if (this.#stopped) return;
		this.#all = true;
		super.trigger();
	}

	/** Cancels every pending retry; nothing is read until `resume()`. */
	stop(): void {
		this.#stopped = true;
		for (const handle of this.#retries.values()) this.#timers.clear(handle);
		this.#retries.clear();
		this.#failures.clear();
		this.#pendingNewChannels.clear();
		this.#due.clear();
	}

	resume(): void {
		this.#stopped = false;
	}

	/** Marks a newly seen live channel so transient lookup 404s retry before 24h quarantine. */
	noteNewChannel(channelId: string): void {
		if (this.#stopped || this.#pendingNewChannels.has(channelId)) return;
		if (this.#pendingNewChannels.size >= MAX_PENDING_NEW_CHANNELS) {
			const oldest = this.#pendingNewChannels.keys().next().value;
			if (oldest !== undefined) this.#pendingNewChannels.delete(oldest);
		}
		this.#pendingNewChannels.set(channelId, 0);
	}

	protected failed(err: unknown): void {
		this.#deps.log.error("discord_backfill_failed", { ...errorFields(err) });
	}

	/** Clears unreadable-channel quarantine for `channelIds` (or all known targets); returns the count cleared. */
	clearQuarantine(channelIds?: readonly string[]): number {
		const targets =
			channelIds !== undefined
				? new Set(channelIds)
				: new Set([...this.#quarantined.keys(), ...this.#deps.targets().map((t) => t.channelId)]);
		let cleared = 0;
		for (const channelId of targets) {
			this.#pendingNewChannels.delete(channelId);
			const key = discordQuarantineKey(channelId);
			const inMemory = this.#quarantined.delete(channelId);
			const inLedger = this.#deps.cursors.getCursor(key) !== undefined;
			if (inLedger) this.#deps.cursors.deleteCursor(key);
			if (inMemory || inLedger) cleared += 1;
		}
		return cleared;
	}

	/** Schedules one read of the channel after a transient failure: Discord's `retryAfterMs`, else capped backoff. */
	#retry(channelId: string, err: unknown): void {
		if (this.#stopped || this.#retries.has(channelId)) return;
		let delay: number;
		if (err instanceof DiscordRateLimitedError) delay = err.retryAfterMs;
		else {
			const failures = this.#failures.get(channelId) ?? 0;
			this.#failures.set(channelId, failures + 1);
			delay = Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
		}
		const handle = this.#timers.set(() => {
			if (this.#stopped) return;
			this.#retries.delete(channelId);
			this.#due.add(channelId);
			super.trigger();
		}, delay);
		this.#retries.set(channelId, handle);
	}

	/** The channel needs no retry any more (read to the end, or quarantined). */
	#settled(channelId: string): void {
		if (this.#retries.has(channelId)) this.#timers.clear(this.#retries.get(channelId));
		this.#retries.delete(channelId);
		this.#failures.delete(channelId);
		this.#pendingNewChannels.delete(channelId);
	}

	/**
	 * Defers quarantine for newly seen channels with short retries; quarantines existing or exhausted channels. Only a
	 * `timed` read (its retry timer asked for it) counts: every failed live post starts a full pass of its own.
	 */
	#deferNewChannelOrQuarantine(key: string, channelId: string, error: string, timed: boolean, err?: unknown): void {
		// A read that outlived `stop()` can schedule nothing, and must not leave a day-long quarantine in the ledger.
		if (this.#stopped) return;
		const counted = this.#pendingNewChannels.get(channelId);
		if (counted !== undefined) {
			const reads = timed ? counted + 1 : counted;
			if (reads < NEW_CHANNEL_MAX_RETRIES) {
				this.#pendingNewChannels.set(channelId, reads);
				// A waiting timer, or a fired one whose pass is still to come, already stands for the next read.
				if (this.#retries.has(channelId) || this.#due.has(channelId)) return;
				this.#deps.log.warn("backfill_new_channel_retry", { target: key, attempt: reads + 1, error });
				this.#retry(channelId, err ?? new Error(error));
				return;
			}
		}
		this.#quarantine(key, channelId, error);
	}

	/** A failed Discord read: an unreadable channel is quarantined (new channels retry first), anything but a definitive refusal is retried. */
	#readFailed(key: string, channelId: string, err: unknown, timed: boolean): void {
		if (unreadable(err)) this.#deferNewChannelOrQuarantine(key, channelId, redact(errorText(err)), timed, err);
		else {
			this.#deps.log.warn("backfill_read_failed", { target: key, error: redact(errorText(err)) });
			if (!(err instanceof DiscordCallError && err.kind === "definitive")) this.#retry(channelId, err);
		}
	}

	/** Drops the seen marks no pass reads again: behind the channel's watermark, or, without one, past the bootstrap window. */
	#pruneSeen(): void {
		const { cursors } = this.#deps;
		const oldest = this.#deps.now() - BOOTSTRAP_LOOKBACK_MS;
		for (const key of cursors.listCursorKeys?.(DISCORD_SEEN_PREFIX) ?? []) {
			const [channelId = "", id = ""] = key.slice(DISCORD_SEEN_PREFIX.length).split(":");
			const watermark = cursors.getCursor(discordCursorKey(channelId));
			if (watermark === undefined ? snowflakeTime(id) < oldest : BigInt(watermark) >= BigInt(id))
				cursors.deleteCursor(key);
		}
	}

	protected async pass(): Promise<void> {
		const { log } = this.#deps;
		if (this.#stopped) return;
		if (!(await this.#deps.ready())) return log.warn("discord_backfill_skipped", { reason: "not_ready" });
		const all = this.#all;
		const due = this.#due;
		this.#all = false;
		this.#due = new Set();
		const targets = new Map<string, BackfillTarget>();
		for (const target of this.#deps.targets())
			if ((all || due.has(target.channelId)) && targets.get(target.channelId)?.dm === undefined)
				targets.set(target.channelId, target);
		let scanned = 0,
			recovered = 0,
			skipped = 0;
		const queue = [...targets.values()];
		for (const [index, target] of queue.entries()) {
			if (this.#stopped) return;
			if (this.#isQuarantined(target.channelId)) {
				skipped += 1;
				continue;
			}
			try {
				const result = await this.#scan(target, due.has(target.channelId));
				scanned += result.scanned;
				recovered += result.recovered;
			} catch (err) {
				// A rate limit stops the pass: the route is parked, so the next target would fail the same way.
				const limited = err instanceof DiscordRateLimitedError;
				// This target and the ones not reached are read again later.
				if (limited || isTransientStorageError(err))
					for (const rest of queue.slice(index))
						if (!this.#isQuarantined(rest.channelId)) this.#retry(rest.channelId, err);
				if (!limited) throw err;
				log.warn("backfill_rate_limited", { channelId: target.channelId, retryAfterMs: err.retryAfterMs });
				break;
			}
		}
		this.#pruneSeen();
		log.info("discord_backfill", {
			targets: targets.size,
			scanned,
			recovered,
			quarantined: this.#quarantined.size,
			skipped,
		});
	}

	#isQuarantined(channelId: string): boolean {
		const at =
			this.#quarantined.get(channelId) ?? Number(this.#deps.cursors.getCursor(discordQuarantineKey(channelId)));
		const fresh = Number.isFinite(at) && this.#deps.now() - at < QUARANTINE_RETRY_MS;
		if (fresh) this.#quarantined.set(channelId, at);
		else this.#quarantined.delete(channelId);
		return fresh;
	}

	/** A channel that cannot be read (deleted or revoked) is skipped for a day; logged as info. */
	#quarantine(key: string, channelId: string, error: string): void {
		const at = this.#deps.now();
		this.#settled(channelId);
		this.#quarantined.set(channelId, at);
		this.#deps.cursors.setCursor(discordQuarantineKey(channelId), String(at));
		this.#deps.log.info("backfill_quarantined", { target: key, error });
	}

	/** One channel's scan, then the recovery notice when it recorded anything. */
	async #scan(target: BackfillTarget, timed: boolean): Promise<{ scanned: number; recovered: number }> {
		const recovered: string[] = [];
		const place: { dm: boolean } = { dm: target.dm === true };
		const scanned = await this.#read(target, recovered, place, timed);
		if (recovered.length > 0 && this.#deps.notify !== undefined) {
			try {
				await this.#deps.notify({ channelId: target.channelId, dm: place.dm, recovered });
			} catch (err) {
				// The notice is best effort: the messages are already handled and the watermark moved.
				this.#deps.log.warn("backfill_notice_failed", {
					target: discordCursorKey(target.channelId),
					error: redact(errorText(err)),
				});
			}
		}
		return { scanned, recovered: recovered.length };
	}

	/**
	 * Reads one channel oldest-first from its watermark, page after page, moving the watermark over handled messages;
	 * a pass that stops at the page cap schedules one follow-up pass. Recorded ids go to `recovered`; `place.dm` ends up true for a DM. Resolves the number of messages read.
	 */
	async #read(target: BackfillTarget, recovered: string[], place: { dm: boolean }, timed: boolean): Promise<number> {
		const { cursors, log } = this.#deps;
		const key = discordCursorKey(target.channelId);
		const done = { scanned: 0 };
		let guildId: string | undefined;
		if (target.dm !== true) {
			try {
				const located = await this.#deps.locate(target.channelId);
				if (located === undefined) {
					this.#deferNewChannelOrQuarantine(key, target.channelId, "unknown channel", timed);
					return done.scanned;
				}
				guildId = located.dm ? undefined : located.guildId;
				place.dm = located.dm;
			} catch (err) {
				// After a restart the channel cache is empty, so a left server answers here first (403 50001).
				if (err instanceof DiscordRateLimitedError) throw err;
				this.#readFailed(key, target.channelId, err, timed);
				return done.scanned;
			}
		}
		const stored = cursors.getCursor(key);
		let watermark = stored ?? snowflakeAt(this.#deps.now() - BOOTSTRAP_LOOKBACK_MS);
		const maxPages = this.#deps.maxPages ?? MAX_PAGES;
		let carried: BackfillBatch | undefined;
		for (let page = 0; page < maxPages && !this.#stopped; page++) {
			let messages: DiscordMessageEvent[];
			try {
				messages = await this.#deps.transport.listMessages({
					channelId: target.channelId,
					after: carried?.watermarkId ?? watermark,
					limit: PAGE_LIMIT,
				});
			} catch (err) {
				if (err instanceof DiscordRateLimitedError) throw err;
				this.#readFailed(key, target.channelId, err, timed);
				return done.scanned;
			}
			// Readable again (restored channel, re-invited bot): drop the day-long quarantine left by an earlier failure.
			if (page === 0) cursors.deleteCursor(discordQuarantineKey(target.channelId));
			done.scanned += messages.length;
			const { batches, held } = this.#deps.preparePage?.(messages, carried, page + 1 < maxPages) ?? plainPage(messages);
			carried = held;
			for (const { event: message, watermarkId } of batches) {
				const attemptKey = `bfa:dc:${target.channelId}:${message.id}`;
				try {
					// The live path already judged and left it: a verdict that would differ now must not run it.
					if (cursors.getCursor(discordSeenKey(target.channelId, message.id)) === undefined) {
						// History rows name no server: the target's is put back, so a server message never reads as a DM.
						const outcome = await this.#deps.ingest({ ...message, channel_id: target.channelId, guild_id: guildId });
						if (outcome === "recorded") recovered.push(message.id);
					}
					cursors.deleteCursor(attemptKey);
				} catch (err) {
					const platform =
						err instanceof DiscordRateLimitedError
							? false
							: err instanceof DiscordCallError
								? err.kind === "definitive"
								: undefined;
					if (!countsTowardDeadLetter(err, platform)) {
						// Rate limit, Discord 5xx/network or a busy ledger: not the message's fault, the next pass retries it.
						log.warn("backfill_message_retryable", { target: key, id: message.id, error: redact(errorText(err)) });
						this.#retry(target.channelId, err);
						if (watermark !== stored) cursors.setCursor(key, watermark);
						return done.scanned;
					}
					const prev = Number(cursors.getCursor(attemptKey));
					const attempts = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
					if (attempts < MAX_MESSAGE_ATTEMPTS) {
						cursors.setCursor(attemptKey, String(attempts));
						log.warn("backfill_message_failed", {
							target: key,
							id: message.id,
							attempts,
							error: redact(errorText(err)),
						});
						if (watermark !== stored) cursors.setCursor(key, watermark);
						return done.scanned;
					}
					cursors.deleteCursor(attemptKey);
					log.error("backfill_dead_letter", { target: key, id: message.id, ...errorFields(err) });
				}
				// The larger snowflake wins, by value: ids differ in length, so a string compare would get it wrong.
				watermark = BigInt(watermark) >= BigInt(watermarkId) ? watermark : watermarkId;
			}
			// The cursor waits before a held answer: the next page is read past it, not from the cursor.
			if (carried === undefined) cursors.setCursor(key, watermark);
			if (messages.length < PAGE_LIMIT) break;
			if (page === maxPages - 1) log.warn("backfill_page_capped", { target: key, watermark });
			if (page === maxPages - 1) this.trigger();
		}
		this.#settled(target.channelId);
		return done.scanned;
	}
}
