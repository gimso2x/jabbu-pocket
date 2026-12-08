import type { Database } from "bun:sqlite";
import { cutCodePointSafe } from "../channel/text";
import { LANE_BOARD_TEXT_MAX } from "./db-schema";

export interface LaneBoardPost {
	id: number;
	channel: string;
	authorOrigin: string;
	authorLabel: string;
	text: string;
	replyTo: number | null;
	/** Lane names the author called (empty = none); stored as a JSON array, NULL when empty. */
	mentions: string[];
	createdAt: number;
}

interface LaneBoardPostSql {
	id: number;
	channel: string;
	author_origin: string;
	author_label: string;
	text: string;
	reply_to: number | null;
	mentions: string | null;
	created_at: number;
}

const toLaneBoardPost = (r: LaneBoardPostSql): LaneBoardPost => ({
	id: r.id,
	channel: r.channel,
	authorOrigin: r.author_origin,
	authorLabel: r.author_label,
	text: r.text,
	replyTo: r.reply_to,
	mentions: r.mentions === null ? [] : (JSON.parse(r.mentions) as string[]),
	createdAt: r.created_at,
});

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
		const row = this.#db
			.query(
				"INSERT INTO board_posts (channel, author_origin, author_label, text, reply_to, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
			)
			.get(
				input.channel,
				input.authorOrigin,
				input.authorLabel,
				text,
				input.replyTo ?? null,
				input.mentions === undefined || input.mentions.length === 0 ? null : JSON.stringify(input.mentions),
				this.#clock.now(),
			) as LaneBoardPostSql;
		return toLaneBoardPost(row);
	}

	getPost(id: number): LaneBoardPost | undefined {
		const row = this.#db.query("SELECT * FROM board_posts WHERE id = ?").get(id) as LaneBoardPostSql | null;
		return row === null ? undefined : toLaneBoardPost(row);
	}

	/** Posts of `channel` after id `after`, oldest first, at most `limit`; `excludeAuthor`'s own posts left out. */
	listPosts(channel: string, after: number, limit: number, excludeAuthor?: string): LaneBoardPost[] {
		const rows = this.#db
			.query(
				"SELECT * FROM board_posts WHERE channel = ?1 AND id > ?2 AND (?3 IS NULL OR author_origin != ?3) ORDER BY id LIMIT ?4",
			)
			.all(channel, after, excludeAuthor ?? null, limit) as LaneBoardPostSql[];
		return rows.map(toLaneBoardPost);
	}

	cursor(originKey: string, channel: string): LaneBoardCursor {
		const row = this.#db
			.query("SELECT last_read, last_noticed FROM board_reads WHERE origin_key = ? AND channel = ?")
			.get(originKey, channel) as { last_read: number; last_noticed: number } | null;
		return { lastRead: row?.last_read ?? 0, lastNoticed: row?.last_noticed ?? 0 };
	}

	/** Moves `originKey`'s read cursor of `channel` up to `id` (never back). */
	markRead(originKey: string, channel: string, id: number): void {
		this.#db
			.query(
				"INSERT INTO board_reads (origin_key, channel, last_read) VALUES (?, ?, ?) ON CONFLICT (origin_key, channel) DO UPDATE SET last_read = MAX(last_read, excluded.last_read)",
			)
			.run(originKey, channel, id);
	}

	/** Moves `originKey`'s announced cursor of `channel` up to `id` (never back). */
	markNoticed(originKey: string, channel: string, id: number): void {
		this.#db
			.query(
				"INSERT INTO board_reads (origin_key, channel, last_noticed) VALUES (?, ?, ?) ON CONFLICT (origin_key, channel) DO UPDATE SET last_noticed = MAX(last_noticed, excluded.last_noticed)",
			)
			.run(originKey, channel, id);
	}
}
