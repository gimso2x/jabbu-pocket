import type { Database } from "bun:sqlite";
import { cutCodePointSafe } from "../channel/text";
import { BOARD_POSTS } from "./db-rows";
import { LANE_BOARD_TEXT_MAX } from "./db-schema";
import { insertInto, type RowOf } from "./table";

export type LaneBoardPost = RowOf<typeof BOARD_POSTS>;

/** Where one reader stands in one channel: the last post read and the last one a turn prompt announced (0 = none). */
interface LaneBoardCursor {
	lastRead: number;
	lastNoticed: number;
}

/** Lane board posts and per-reader cursors (`board_posts`·`board_reads`); shares the daemon `Store` connection. */
export class LaneBoardStore {
	readonly #db: Database;
	readonly #clock: { now(): number };
	readonly #redact: (text: string) => string;

	constructor(db: Database, clock: { now(): number }, redact: (text: string) => string) {
		this.#db = db;
		this.#clock = clock;
		this.#redact = redact;
	}

	/**
	 * Stores one lane board post. The text is redacted first and cut to {@link LANE_BOARD_TEXT_MAX} after: cut first, a
	 * secret split at the limit would no longer match its shape and its head would stay.
	 */
	addPost(input: {
		channel: string;
		authorOrigin: string;
		authorLabel: string;
		text: string;
		replyTo?: number | undefined;
		mentions?: readonly string[] | undefined;
	}): LaneBoardPost {
		const text = cutCodePointSafe(this.#redact(input.text), LANE_BOARD_TEXT_MAX);
		const mentions = [...(input.mentions ?? [])];
		return BOARD_POSTS.on(this.#db).insert({ ...input, text, mentions, createdAt: this.#clock.now() });
	}

	getPost(id: number): LaneBoardPost | undefined {
		return BOARD_POSTS.on(this.#db).get({ id });
	}

	/** Posts of `channel` after id `after`, oldest first, at most `limit`; `excludeAuthor`'s own posts left out. */
	listPosts(channel: string, after: number, limit: number, excludeAuthor?: string): LaneBoardPost[] {
		const others = "AND id > ? AND author_origin IS NOT ? ORDER BY id LIMIT ?";
		return BOARD_POSTS.on(this.#db).list({ channel }, others, after, excludeAuthor ?? null, limit);
	}

	cursor(originKey: string, channel: string): LaneBoardCursor {
		const row = this.#db
			.query(
				"SELECT last_read AS lastRead, last_noticed AS lastNoticed FROM board_reads WHERE origin_key = ? AND channel = ?",
			)
			.get(originKey, channel) as LaneBoardCursor | null;
		return row ?? { lastRead: 0, lastNoticed: 0 };
	}

	/** Moves `originKey`'s read cursor of `channel` up to `id` (never back). */
	markRead(originKey: string, channel: string, id: number): void {
		this.#advance("last_read", { originKey, channel, lastRead: id });
	}

	/** Moves `originKey`'s announced cursor of `channel` up to `id` (never back). */
	markNoticed(originKey: string, channel: string, id: number): void {
		this.#advance("last_noticed", { originKey, channel, lastNoticed: id });
	}

	#advance(cursor: "last_read" | "last_noticed", values: Record<string, string | number>): void {
		const forward = `ON CONFLICT (origin_key, channel) DO UPDATE SET ${cursor} = MAX(${cursor}, excluded.${cursor})`;
		insertInto(this.#db, "board_reads", values, forward);
	}
}
