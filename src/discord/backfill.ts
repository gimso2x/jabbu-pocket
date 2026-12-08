// Discord missed-message recovery (live gateway + `after=<watermark>` pagination per Discord conversation).
import {
	BOOTSTRAP_LOOKBACK_MS,
	countsTowardDeadLetter,
	MAX_MESSAGE_ATTEMPTS,
	MAX_PAGES,
	SingleFlightBackfill,
} from "../channel/backfill";
import { errorFields, errorText } from "../channel/text";
import type { IngestOutcome } from "../channel/types";
import type { Logger } from "../log";
import { redact } from "../redact";
import { type BackfillBatch, type BackfillPage, plainPage } from "./backfill-page";
import {
	DiscordCallError,
	type DiscordMessageEvent,
	DiscordRateLimitedError,
	type DiscordTransport,
} from "./transport";

/** Discord's `limit` maximum for a channel's message list. */
export const PAGE_LIMIT = 100;
/** Discord JSON error codes of a channel the bot cannot read: Unknown Channel, Missing Access. */
const UNREADABLE_CODES: ReadonlySet<number> = new Set([10003, 50001]);
/** First millisecond of the Discord epoch (2015-01-01T00:00:00Z); a snowflake's top 42 bits count from here. */
const DISCORD_EPOCH_MS = 1_420_070_400_000n;

/** The watermark key of a channel; the removed Slack backfill used `ch:` / `thr:`, so the two never share a row. */
export function discordCursorKey(channelId: string): string {
	return `dc:${channelId}`;
}

/** Epoch milliseconds a snowflake id was minted at. */
export function snowflakeTime(id: string): number {
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

/** When the owner sent the message a row stands for: `<channel>:<snowflake>` (a resumed `cut-` row by its original id, an edited row by its edit time — the edit, not the original post, is what the turn answers; an unparseable edit time stays unknown, never the original snowflake time; a `#handoff` row by its source message's snowflake — the thread is opened on that message); lanes and web ids are unknown. */
export function discordSentAt(platformMessageId: string): number | undefined {
	const [, flake, edit] = /^(?:cut-)?\d+:(\d+)(?:#(?:edit:(.+)|handoff))?$/.exec(platformMessageId) ?? [];
	const at = edit !== undefined ? Date.parse(edit) : flake === undefined ? undefined : snowflakeTime(flake);
	return at === undefined || Number.isNaN(at) ? undefined : at;
}

/** The smallest snowflake of `ms`: `after=` it lists everything posted from that moment on. */
export function snowflakeAt(ms: number): string {
	const since = BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS;
	return String(since > 0n ? since << 22n : 0n);
}

/**
 * Ledger row holding the epoch ms a channel was quarantined at, so a deleted or left channel is not read again on
 * every daemon restart. Not under the `dc:` prefix: it is not a watermark.
 */
export function discordQuarantineKey(channelId: string): string {
	return `bfq:dc:${channelId}`;
}

/** A quarantined channel is read again once a day, so a restored channel or re-invited bot comes back by itself. */
export const QUARANTINE_RETRY_MS = 24 * 60 * 60 * 1000;

export interface BackfillCursors {
	getCursor(key: string): string | undefined;
	setCursor(key: string, value: string): void;
	deleteCursor(key: string): void;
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

	constructor(deps: DiscordBackfillDeps) {
		super();
		this.#deps = deps;
	}

	protected failed(err: unknown): void {
		this.#deps.log.error("discord_backfill_failed", { ...errorFields(err) });
	}

	protected async pass(): Promise<void> {
		const { log } = this.#deps;
		if (!(await this.#deps.ready())) return log.warn("discord_backfill_skipped", { reason: "not_ready" });
		const targets = new Map<string, BackfillTarget>();
		for (const target of this.#deps.targets())
			if (targets.get(target.channelId)?.dm === undefined) targets.set(target.channelId, target);
		let scanned = 0,
			recovered = 0,
			skipped = 0;
		for (const target of targets.values()) {
			if (this.#isQuarantined(target.channelId)) {
				skipped += 1;
				continue;
			}
			try {
				const result = await this.#scan(target);
				scanned += result.scanned;
				recovered += result.recovered;
			} catch (err) {
				// A rate limit stops the pass: the route is parked, so the next target would fail the same way.
				if (!(err instanceof DiscordRateLimitedError)) throw err;
				log.warn("backfill_rate_limited", { channelId: target.channelId, retryAfterMs: err.retryAfterMs });
				break;
			}
		}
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
		if (!Number.isFinite(at) || this.#deps.now() - at >= QUARANTINE_RETRY_MS) {
			this.#quarantined.delete(channelId);
			return false;
		}
		this.#quarantined.set(channelId, at);
		return true;
	}

	/** The first failure warns; the daily retry of a channel still unreadable is logged as info only. */
	#quarantine(key: string, channelId: string, error: string): void {
		const at = this.#deps.now();
		const again = this.#deps.cursors.getCursor(discordQuarantineKey(channelId)) !== undefined;
		this.#quarantined.set(channelId, at);
		this.#deps.cursors.setCursor(discordQuarantineKey(channelId), String(at));
		if (again) this.#deps.log.info("backfill_requarantined", { target: key, error });
		else this.#deps.log.warn("backfill_quarantined", { target: key, error });
	}

	/** One channel's scan, then the recovery notice when it recorded anything. */
	async #scan(target: BackfillTarget): Promise<{ scanned: number; recovered: number }> {
		const recovered: string[] = [];
		const place: { dm: boolean } = { dm: target.dm === true };
		const scanned = await this.#read(target, recovered, place);
		const notify = this.#deps.notify;
		if (recovered.length > 0 && notify !== undefined) {
			try {
				await notify({ channelId: target.channelId, dm: place.dm, recovered });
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
	async #read(target: BackfillTarget, recovered: string[], place: { dm: boolean }): Promise<number> {
		const { cursors, log } = this.#deps;
		const key = discordCursorKey(target.channelId);
		const done = { scanned: 0 };
		let guildId: string | undefined;
		if (target.dm !== true) {
			try {
				const located = await this.#deps.locate(target.channelId);
				if (located === undefined) {
					this.#quarantine(key, target.channelId, "unknown channel");
					return done.scanned;
				}
				guildId = located.dm ? undefined : located.guildId;
				place.dm = located.dm;
			} catch (err) {
				// After a restart the channel cache is empty, so a left server answers here first (403 50001).
				if (err instanceof DiscordRateLimitedError) throw err;
				if (unreadable(err)) this.#quarantine(key, target.channelId, redact(errorText(err)));
				else log.warn("backfill_read_failed", { target: key, error: redact(errorText(err)) });
				return done.scanned;
			}
		}
		const stored = cursors.getCursor(key);
		let watermark = stored ?? snowflakeAt(this.#deps.now() - BOOTSTRAP_LOOKBACK_MS);
		const maxPages = this.#deps.maxPages ?? MAX_PAGES;
		let carried: BackfillBatch | undefined;
		for (let page = 0; page < maxPages; page++) {
			let messages: DiscordMessageEvent[];
			try {
				messages = await this.#deps.transport.listMessages({
					channelId: target.channelId,
					after: carried?.watermarkId ?? watermark,
					limit: PAGE_LIMIT,
				});
			} catch (err) {
				if (err instanceof DiscordRateLimitedError) throw err;
				if (unreadable(err)) this.#quarantine(key, target.channelId, redact(errorText(err)));
				else log.warn("backfill_read_failed", { target: key, error: redact(errorText(err)) });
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
					// History rows name no server: the target's is put back, so a server message never reads as a DM.
					const outcome = await this.#deps.ingest({ ...message, channel_id: target.channelId, guild_id: guildId });
					if (outcome === "recorded") recovered.push(message.id);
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
		return done.scanned;
	}
}
