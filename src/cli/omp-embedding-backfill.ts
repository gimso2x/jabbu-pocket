/**
 * `jabbu-pocket omp embedding backfill`: puts every live mnemopi memory under the active embedding model.
 *
 * mnemopi rebuilds a whole bank when the model changes, but only in the background of an omp session and all at once:
 * one 64-text request must answer inside its 30 s timeout, which a CPU embedding server does not, so the rebuild is
 * dropped and the bank stays half on the old model. This pass embeds a few texts per request with a long timeout,
 * commits each batch (a rerun resumes), and only when nothing failed or was skipped removes the old model's vectors
 * the way mnemopi's own rebuild does. It writes the same row mnemopi writes (`memory_embeddings`, one per memory id) under the same
 * liveness guard: a memory superseded or edited while its vector was in flight keeps no stale vector.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** An OpenAI-compatible embedding endpoint (`<url>/embeddings`). */
export interface EmbeddingEndpoint {
	url: string;
	model: string;
	key?: string;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** How long one `/embeddings` request may take: a long text on a 4-core CPU server takes tens of seconds. */
const REQUEST_TIMEOUT_MS = 180_000;
/** Texts per request and their total characters (after the first cut): small enough for a CPU server. */
const BATCH_ITEMS = 8;
const BATCH_CHARS = 6000;
/** Per-text cuts, tried in order: mnemopi's own input cap, then shorter — only after the server said the text is too long. */
const TEXT_LIMITS = [8192, 2000, 500] as const;
const PROGRESS_EVERY = 25;

/** One `/embeddings` request: the vectors in input order, or why there are none. Never carries the key. */
export async function embedTexts(
	endpoint: EmbeddingEndpoint,
	texts: readonly string[],
	fetchImpl: FetchLike,
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<number[][] | string> {
	let res: Response;
	try {
		res = await fetchImpl(`${endpoint.url.replace(/\/+$/, "")}/embeddings`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(endpoint.key === undefined ? {} : { Authorization: `Bearer ${endpoint.key}` }),
			},
			body: JSON.stringify({ model: endpoint.model, input: texts }),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return `request failed: ${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`;
	}
	if (!res.ok) return `http ${res.status}: ${(await res.text().catch(() => "")).trim().slice(0, 200)}`;
	const body = (await res.json().catch(() => undefined)) as { data?: unknown } | undefined;
	const rows = Array.isArray(body?.data) ? (body.data as { index?: unknown; embedding?: unknown }[]) : undefined;
	if (rows === undefined || rows.length !== texts.length) return "response does not carry one embedding per input";
	const vectors: unknown[] = new Array(texts.length);
	for (const row of rows) {
		const at = row.index;
		if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at >= texts.length || vectors[at] !== undefined)
			return "response index does not match the batch";
		vectors[at] = row.embedding;
	}
	const dim = Array.isArray(vectors[0]) ? vectors[0].length : 0;
	const valid = (v: unknown): v is number[] =>
		Array.isArray(v) && v.length === dim && v.every((x) => typeof x === "number" && Number.isFinite(x));
	if (dim === 0 || !vectors.every(valid)) return "response carries an empty or malformed embedding";
	return vectors as number[][];
}

/** Auth and timeout failures repeat for every text: a pass stops on them instead of retrying each one. */
const isFatal = (reason: string): boolean =>
	/^http (401|403)\b|^request failed: (TimeoutError|AbortError)/.test(reason);
/** The server's own "this text is too long" rejection (the only reason to retry a text cut shorter). */
const isTooLong = (reason: string): boolean =>
	/^http (400|413|422)\b|too (large|long)|context|batch size/i.test(reason);

/** The main db and every bank db (`banks/<name>/mnemopi.db`) beside it that exists, in a stable order. */
export function mnemopiDbs(mainDb: string): string[] {
	const banks = join(dirname(mainDb), "banks");
	const bankDbs = existsSync(banks)
		? readdirSync(banks)
				.sort()
				.map((name) => join(banks, name, "mnemopi.db"))
				.filter((path) => existsSync(path))
		: [];
	return [...(existsSync(mainDb) ? [mainDb] : []), ...bankDbs];
}

const hasTable = (db: Database, name: string): boolean =>
	db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(name) !== null;
const hasColumn = (db: Database, table: string, column: string): boolean =>
	(db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);

const isMnemopiDb = (db: Database): boolean =>
	["working_memory", "episodic_memory", "memory_embeddings"].every((t) => hasTable(db, t));

/** Live memories of `model`'s vectors: how many there are, how many carry one, and the other models' counts. */
export interface EmbeddingCounts {
	live: number;
	current: number;
	other: Record<string, number>;
}

/** Read-only counts for `status`; `undefined` when the file is not a mnemopi bank. */
export function embeddingCounts(path: string, model: string): EmbeddingCounts | undefined {
	const db = new Database(path, { readonly: true, strict: true });
	try {
		db.run("PRAGMA busy_timeout = 30000");
		if (!isMnemopiDb(db)) return undefined;
		const live = db
			.query(
				`SELECT (SELECT count(*) FROM working_memory WHERE superseded_by IS NULL)
					+ (SELECT count(*) FROM episodic_memory WHERE superseded_by IS NULL) AS n`,
			)
			.get() as { n: number };
		const rows = db
			.query(
				`SELECT COALESCE(model, '(none)') AS model, count(*) AS n FROM memory_embeddings
				WHERE memory_id IN (SELECT id FROM working_memory WHERE superseded_by IS NULL
					UNION ALL SELECT id FROM episodic_memory WHERE superseded_by IS NULL)
				GROUP BY model`,
			)
			.all() as { model: string; n: number }[];
		const other: Record<string, number> = {};
		for (const row of rows) if (row.model !== model) other[row.model] = row.n;
		return { live: live.n, current: rows.find((r) => r.model === model)?.n ?? 0, other };
	} finally {
		db.close();
	}
}

export interface BackfillResult {
	db: string;
	pending: number;
	embedded: number;
	failed: number;
	/** Memories whose vector was not stored because they changed or were superseded while it was in flight. */
	skipped: number;
	/** Old-model vectors removed after a complete pass (0 when anything failed or was skipped: they stay until a rerun completes). */
	staleRemoved: number;
	note?: string;
}

interface PendingRow {
	id: string;
	text: string;
}

const cut = (text: string, limit: number): string => (text.length > limit ? text.slice(0, limit) : text);

/** Groups rows into requests of at most `BATCH_ITEMS` texts and about `BATCH_CHARS` characters. */
function batches(rows: readonly PendingRow[]): PendingRow[][] {
	const out: PendingRow[][] = [];
	let current: PendingRow[] = [];
	let chars = 0;
	for (const row of rows) {
		const size = Math.min(row.text.length, TEXT_LIMITS[0]);
		if (current.length > 0 && (current.length >= BATCH_ITEMS || chars + size > BATCH_CHARS)) {
			out.push(current);
			current = [];
			chars = 0;
		}
		current.push(row);
		chars += size;
	}
	if (current.length > 0) out.push(current);
	return out;
}

/** Re-embeds the live memories of one bank that have no `endpoint.model` vector yet. */
export async function backfillDb(
	path: string,
	endpoint: EmbeddingEndpoint,
	deps: { fetch: FetchLike; out: (line: string) => void },
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<BackfillResult> {
	const db = new Database(path, { strict: true });
	try {
		db.run("PRAGMA busy_timeout = 30000");
		if (!isMnemopiDb(db))
			return { db: path, pending: 0, embedded: 0, failed: 0, skipped: 0, staleRemoved: 0, note: "not a mnemopi bank" };
		// The text mnemopi embeds for a working memory: `embed_text` when the bank has that column, else `content`.
		const text = hasColumn(db, "working_memory", "embed_text") ? "COALESCE(embed_text, content)" : "content";
		// Stale vectors at the start: their binary twins and sqlite-vec rows are reset once the pass completes,
		// even when every one of them was replaced in place (one row per memory id) and none is left to delete.
		const hadStale =
			db.query("SELECT 1 FROM memory_embeddings WHERE model IS NOT ? LIMIT 1").get(endpoint.model) !== null;
		const pending = db
			.query(
				`SELECT id, text FROM (
					SELECT id, ${text} AS text FROM working_memory WHERE superseded_by IS NULL
					UNION ALL SELECT id, content AS text FROM episodic_memory WHERE superseded_by IS NULL
				) WHERE trim(text) <> '' AND id NOT IN (SELECT memory_id FROM memory_embeddings WHERE model = ?)`,
			)
			.all(endpoint.model) as PendingRow[];
		const insert = db.prepare(
			`INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model)
			SELECT ?, ?, ? WHERE EXISTS (
				SELECT 1 FROM working_memory WHERE id = ? AND superseded_by IS NULL AND ${text} = ?
			) OR EXISTS (SELECT 1 FROM episodic_memory WHERE id = ? AND superseded_by IS NULL AND content = ?)`,
		);
		/** Rows written: the liveness guard writes nothing for a memory that changed or was superseded. */
		const store = db.transaction((items: { row: PendingRow; vector: number[] }[]): number => {
			let written = 0;
			for (const { row, vector } of items) {
				// Stored as mnemopi stores it: float32 values as a JSON array.
				const json = JSON.stringify(Array.from(Float32Array.from(vector)));
				written += insert.run(row.id, json, endpoint.model, row.id, row.text, row.id, row.text).changes;
			}
			return written;
		});
		deps.out(`backfill start db=${path} pending=${pending.length} model=${endpoint.model}`);
		let embedded = 0;
		let failed = 0;
		let skipped = 0;
		const groups = batches(pending);
		const done = (n: number, size: number) => {
			embedded += n;
			skipped += size - n;
		};
		for (const [i, group] of groups.entries()) {
			const vectors = await embedTexts(
				endpoint,
				group.map((r) => cut(r.text, TEXT_LIMITS[0])),
				deps.fetch,
				timeoutMs,
			);
			if (typeof vectors !== "string") {
				done(store(group.map((row, j) => ({ row, vector: vectors[j] ?? [] }))), group.length);
			} else if (isFatal(vectors)) {
				failed = pending.length - embedded - skipped;
				deps.out(`backfill failed reason=${vectors}; pass stopped`);
				break;
			} else {
				// One text the server rejects must not sink its neighbours: each is retried alone, cut shorter only
				// when the server called it too long.
				for (const row of group) {
					let reason = vectors;
					for (const limit of TEXT_LIMITS) {
						const one = await embedTexts(endpoint, [cut(row.text, limit)], deps.fetch, timeoutMs);
						if (typeof one !== "string") {
							done(store([{ row, vector: one[0] ?? [] }]), 1);
							reason = "";
							break;
						}
						reason = one;
						if (isFatal(one) || !isTooLong(one)) break;
					}
					if (reason !== "") {
						failed += 1;
						deps.out(`backfill failed id=${row.id} reason=${reason}`);
					}
				}
			}
			if ((i + 1) % PROGRESS_EVERY === 0 && i + 1 < groups.length)
				deps.out(`backfill progress db=${path} done=${embedded + failed}/${pending.length} failed=${failed}`);
		}
		if (failed > 0 || skipped > 0)
			return { db: path, pending: pending.length, embedded, failed, skipped, staleRemoved: 0 };
		let note: string | undefined;
		const staleRemoved = db.transaction(() => {
			const removed = db.query("DELETE FROM memory_embeddings WHERE model IS NOT ?").run(endpoint.model).changes;
			if (!hadStale) return removed;
			if (hasColumn(db, "episodic_memory", "binary_vector")) db.run("UPDATE episodic_memory SET binary_vector = NULL");
			if (hasTable(db, "vec_episodes")) {
				try {
					db.run("DELETE FROM vec_episodes");
				} catch (error) {
					note = `vec_episodes not cleared (${error instanceof Error ? error.message : String(error)})`;
				}
			}
			return removed;
		})();
		return {
			db: path,
			pending: pending.length,
			embedded,
			failed,
			skipped,
			staleRemoved,
			...(note === undefined ? {} : { note }),
		};
	} finally {
		db.close();
	}
}
