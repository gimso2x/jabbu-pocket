import { GRAMMAR } from "../core/origin-key";
import { readWebChanges, readWebWatermark, type WebMessageRow } from "../store/web-messages";
import type { WebBotTarget } from "./bots";
import { renderWebMessageHtml } from "./card-html";

export type EventStreamFn = (
	request: Request,
	keepAliveMs: number,
	subscribe: (send: (chunk: string) => void) => () => void,
	maxMs?: number,
) => Response;

export interface WebStreamConfig {
	streamPollMs?: number | undefined;
	streamSchedule?: ((fn: () => void, ms: number) => () => void) | undefined;
	keepAliveMs?: number | undefined;
	/** Absolute stream lifetime (default 10 minutes, same as the board machine stream). */
	streamMaxMs?: number | undefined;
}

const DEFAULT_POLL_MS = 1_000;
const DEFAULT_KEEP_ALIVE_MS = 15_000;
/** A stream this old closes even if keep-alives keep it up: authentication is checked only when the stream
 * opens, so without a lifetime an open stream outlives the credentials behind it. Same value as the board
 * machine stream's `MAX_STREAM_MS` (`src/dashboard/board.ts`); the client re-opens with `EventSource` and
 * re-authenticates. */
const MAX_STREAM_MS = 10 * 60_000;
/** At most this many 200-row pages per poll tick: a fresh client on a large history catches up over ticks instead of blocking the event loop for the whole dump in one tick. */
const MAX_PAGES_PER_POLL = 5;
/** At most this many open `api/web/stream` streams per bot: each one polls the bot's `web_messages` DB every second. */
const MAX_WEB_STREAMS = 32;

/** Open web streams per bot home, so one bot's streams cannot starve another's. */
const openWebStreams = new Map<string, number>();

export function nonNegInt(raw: string | null): number | undefined {
	if (raw === null || raw === "") return 0;
	if (!/^\d{1,15}$/.test(raw)) return undefined;
	return Number(raw);
}

/** Handles `GET/HEAD /api/web/stream` by polling the target bot's `web_messages` watermark. */
export function handleWebStream(
	request: Request,
	url: URL,
	config: WebStreamConfig,
	target: WebBotTarget,
	head: boolean,
	commonHeaders: Record<string, string>,
	eventStream: EventStreamFn,
): Response {
	const err = (code: string, status = 400) =>
		new Response(head ? null : JSON.stringify({ error: code }), {
			status,
			headers: { ...commonHeaders, "content-type": "application/json; charset=utf-8" },
		});
	const conversationParam = url.searchParams.get("c");
	const conversation = conversationParam === null || conversationParam === "" ? undefined : conversationParam;
	if (conversation !== undefined && !GRAMMAR.web.conversation.test(conversation)) return err("invalid_conversation");
	const after = nonNegInt(url.searchParams.get("after"));
	const afterEdited = nonNegInt(url.searchParams.get("afterEdited"));
	if (after === undefined || afterEdited === undefined) return err("invalid_cursor");
	if (head) {
		return new Response(null, { headers: { ...commonHeaders, "content-type": "text/event-stream; charset=utf-8" } });
	}
	if ((openWebStreams.get(target.homeDir) ?? 0) >= MAX_WEB_STREAMS) {
		return err("too_many_web_streams", 429);
	}
	const schedule =
		config.streamSchedule ??
		((fn: () => void, ms: number) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		});
	const pollMs = config.streamPollMs ?? DEFAULT_POLL_MS;
	const keepAliveMs = config.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
	const maxMs = config.streamMaxMs ?? MAX_STREAM_MS;

	return eventStream(
		request,
		keepAliveMs,
		(send) => {
			let open = true;
			let cancel: (() => void) | undefined;
			let lastId = after;
			let lastEditedAt = afterEdited;
			// Where the next tick resumes a capped catch-up: rows up to this id were
			// already delivered, so the next tick must skip them without re-asking
			// from the (unchanged) edit cursor. Reset to 0 once a tick completes.
			let pageAfterId = 0;
			// Where phase 1 resumes a capped edit scan: edited rows up to this id were
			// already delivered, so the next tick continues after them. Reset to 0 once
			// a scan completes and lastEditedAt advances past them.
			let editAfterId = 0;

			const sendRows = (rows: WebMessageRow[]): void => {
				const enriched = rows.map((row) => ({ ...row, html: renderWebMessageHtml(row, { botId: target.id }) }));
				send(`event: messages\ndata: ${JSON.stringify({ messages: enriched })}\n\n`);
			};

			const poll = (): void => {
				cancel = undefined;
				if (!open) return;
				const mark = readWebWatermark(target.homeDir, conversation);
				if (mark.maxId < lastId || mark.maxEditedAt < lastEditedAt) {
					// The ledger's watermark regressed (a backup restore replaced jabbu.db while this stream
					// was open): the cursors point past the ledger, so new rows below them would never match.
					// Fall back to the watermark — never forward, so rows still to deliver are not skipped —
					// and tell the client to re-fetch from after=0; later rows then flow through the normal
					// two-phase pass, and the next stream opens with fresh cursors.
					lastId = Math.min(lastId, mark.maxId);
					lastEditedAt = Math.min(lastEditedAt, mark.maxEditedAt);
					pageAfterId = 0;
					editAfterId = 0;
					send(`event: reset\ndata: ${JSON.stringify({ reason: "ledger_regressed" })}\n\n`);
				}
				if (mark.maxId > lastId || mark.maxEditedAt > lastEditedAt) {
					// Two phases share the MAX_PAGES_PER_POLL budget. Phase 1 delivers edits
					// to rows the id cursor already passed; phase 2 delivers new rows by id.
					// The split is what keeps an edit to an old row from being skipped: the
					// old single enumeration resumed from pageAfterId, so an edit below it
					// matched neither cursor once the tick advanced lastEditedAt to the
					// tick-start watermark.
					let pages = 0;
					// Phase 1 — edits to already-delivered rows (id <= ceiling, where ceiling
					// is lastId at tick start). A returned row at or below the ceiling
					// necessarily has edited_at > lastEditedAt: it cannot match by id, so it
					// must have matched by edit. Rows above the ceiling are new rows, phase
					// 2's job — they are read but not sent here, and the scan cursor advances
					// only over delivered old rows, so a new row edited later is still found.
					// The scan ends when a page holds no old row (only new rows remain beyond
					// it) or returns fewer than 200 rows (no matching rows left).
					const ceiling = lastId;
					let editsDone = false;
					while (open && !editsDone) {
						const rows = readWebChanges(target.homeDir, lastId, lastEditedAt, conversation, 200, editAfterId);
						const old = rows.filter((row) => row.id <= ceiling);
						if (old.length > 0) sendRows(old);
						const editTail = old.at(-1);
						if (editTail !== undefined) editAfterId = editTail.id;
						if (rows.length < 200 || old.length === 0) {
							editsDone = true;
						} else {
							pages += 1;
							if (pages >= MAX_PAGES_PER_POLL) break;
						}
					}
					// Advance the edit cursor only once phase 1 has scanned the whole
					// delivered range: every row edited since the old cursor and at or below
					// the ceiling was just delivered, and rows above it are still covered by
					// the id cursor, so jumping to the tick-start watermark cannot skip
					// anything. Edits made during this tick have edited_at above the watermark
					// (edit() advances it monotonically, src/store/web-messages.ts) and stay
					// pending for the next tick.
					if (editsDone) {
						lastEditedAt = Math.max(lastEditedAt, mark.maxEditedAt);
						editAfterId = 0;
					}
					// Phase 2 — new rows by id, resuming from pageAfterId after a capped tick.
					// At most MAX_PAGES_PER_POLL pages per tick across both phases: the rest
					// waits for the next tick.
					while (open && pages < MAX_PAGES_PER_POLL) {
						const changes = readWebChanges(target.homeDir, lastId, lastEditedAt, conversation, 200, pageAfterId);
						if (changes.length > 0) sendRows(changes);
						const tail = changes.at(-1);
						// Advance only over rows actually delivered: rows left behind always
						// have a larger id than the delivered tail, so the next tick still
						// catches them by id.
						if (tail !== undefined) lastId = Math.max(lastId, tail.id);
						if (changes.length < 200 || tail === undefined) {
							pageAfterId = 0;
							break;
						}
						pageAfterId = tail.id;
						pages += 1;
					}
				}
				if (open) cancel = schedule(poll, pollMs);
			};

			send(": web\n\n");
			openWebStreams.set(target.homeDir, (openWebStreams.get(target.homeDir) ?? 0) + 1);
			cancel = schedule(poll, 0);
			return () => {
				open = false;
				cancel?.();
				cancel = undefined;
				const left = (openWebStreams.get(target.homeDir) ?? 0) - 1;
				if (left <= 0) openWebStreams.delete(target.homeDir);
				else openWebStreams.set(target.homeDir, left);
			};
		},
		maxMs,
	);
}
