import { type Cell, type Col, col, flag, hidden, type RowOf, Table } from "./table";
import type { DeliveryState, InboundState, UncertainReason } from "./transitions";

type Text = string | null;
type Num = number | null;

export const ORIGINS = new Table("origins", {
	originKey: col<string>("TEXT PRIMARY KEY"),
	epoch: col<number>("INTEGER NOT NULL"),
	sessionDir: col<string>("TEXT NOT NULL"),
	updatedAt: col<number>("INTEGER NOT NULL"),
	/** Session file pinned by `/resume-jabbu`; opened instead of the newest session of `sessionDir`. */
	sessionFile: col<Text>("TEXT"),
	/** `provider/model` chosen with `/model-jabbu`; applied every time the omp child opens the session. */
	model: col<Text>("TEXT"),
	/** Thinking level chosen for this conversation; applied like `model`, cleared by `!preset`. */
	thinking: col<Text>("TEXT"),
});
export type OriginRow = RowOf<typeof ORIGINS>;
/** Per-origin runtime settings kept across idle release, restarts and `/new-jabbu`. */
export type OriginSettings = Pick<OriginRow, "model" | "thinking">;

/**
 * The inbound ledger. `sending` is written right before a prompt or steer; `uncertain` parks an input that may already
 * have reached the omp child. A ledger without either is rebuilt (`db-sending.ts`).
 */
export const INBOUND_COLUMNS = {
	inboundId: col<number>("INTEGER PRIMARY KEY AUTOINCREMENT"),
	platformMessageId: col<string>("TEXT NOT NULL UNIQUE"),
	originKey: col<string>("TEXT NOT NULL REFERENCES origins(origin_key)"),
	epoch: col<number>("INTEGER NOT NULL"),
	textRef: col<string>("TEXT NOT NULL"),
	state: col<InboundState>(`TEXT NOT NULL DEFAULT 'pending'
		CHECK (state IN ('pending','sending','dispatched','answered','failed_notified','discarded','uncertain'))`),
	createdAt: col<number>("INTEGER NOT NULL"),
	dispatchedAt: col<Num>("INTEGER"),
	opRef: col<Text>("TEXT"),
	/** omp session `leafId` (entry-id string) read right before dispatch; null when the session had no entries. */
	entryCursor: col<Text>("TEXT"),
	/** Thread the reply goes to (`<channel>:<thread_ts>`); backfilled from platform_message_id for pre-migration rows. */
	threadRef: {
		ddl: "TEXT",
		read: (cell: Cell, raw: Record<string, Cell>) => (cell ?? raw.platform_message_id) as string,
		write: (value: string) => value,
	} satisfies Col<string>,
	lastEventAt: hidden(col<Num>("INTEGER")),
	/** User id of the peer bot that wrote this row; null for every owner row (and rows from before the column). */
	peerUserId: col<Text>("TEXT"),
	/** Set while `state` is `uncertain` (and kept after retry/close): why the input was parked, and when. */
	uncertainReason: col<UncertainReason | null>("TEXT"),
	uncertainAt: col<Num>("INTEGER"),
	/** Put in by `jabbu-pocket inject` (`OwnerIngest.injected`), not typed by the owner: never answers an ask card. */
	injected: flag,
	failReason: hidden(col<Text>("TEXT")),
};
export const INBOUND = new Table("inbound", { ...INBOUND_COLUMNS, inboundId: hidden(INBOUND_COLUMNS.inboundId) });
export type InboundRow = RowOf<typeof INBOUND>;

export const DELIVERIES = new Table("deliveries", {
	deliveryId: col<number>("INTEGER PRIMARY KEY AUTOINCREMENT"),
	originKey: col<string>("TEXT NOT NULL"),
	opRef: col<string>("TEXT NOT NULL"),
	part: col<number>("INTEGER NOT NULL"),
	threadRef: col<string>("TEXT NOT NULL"),
	body: col<string>("TEXT NOT NULL"),
	state: col<DeliveryState>(`TEXT NOT NULL DEFAULT 'pending'
		CHECK (state IN ('pending','inflight','confirmed','failed_ambiguous','expired'))`),
	attempts: col<number>("INTEGER NOT NULL DEFAULT 0"),
	nextAt: col<number>("INTEGER NOT NULL"),
	redelivered: flag,
	createdAt: col<number>("INTEGER NOT NULL"),
	lastError: col<Text>("TEXT"),
	/** Messages of this row already posted before a rate limit cut the send (resume skips them); 0 when none. */
	sentParts: col<number>("INTEGER", 0),
	/** Top-level answer cut after part 1: the ts parts 2+ reply under. */
	replyTs: col<Text>("TEXT"),
	/** The one automatic resend after a verified absence was written before posting again. */
	autoResent: flag,
	expiredHandedAt: hidden(col<Num>("INTEGER")),
});
export type DeliveryRow = RowOf<typeof DELIVERIES>;

/** Work lane board posts (`LaneBoardStore`). */
export const BOARD_POSTS = new Table("board_posts", {
	id: col<number>("INTEGER PRIMARY KEY"),
	channel: col<string>("TEXT NOT NULL"),
	authorOrigin: col<string>("TEXT NOT NULL"),
	authorLabel: col<string>("TEXT NOT NULL"),
	text: col<string>("TEXT NOT NULL"),
	replyTo: col<number | null>("INTEGER"),
	/** Lane names the author called (empty = none); stored as a JSON array, NULL when empty. Only NULL reads as none. */
	mentions: {
		ddl: "TEXT",
		read: (cell: Cell) => (cell === null ? [] : JSON.parse(cell as string)) as string[],
		write: (names: readonly string[]) => (names.length === 0 ? null : JSON.stringify(names)),
	} satisfies Col<string[]>,
	createdAt: col<number>("INTEGER NOT NULL"),
});

/** One ledger row a recall search may quote: an owner message (`inbound`) or a confirmed bot answer (`delivery`). */
export interface RecallCandidate {
	kind: "inbound" | "delivery";
	threadRef: string;
	createdAt: number;
	/** First 1200 characters of the message or answer. */
	text: string;
	opRef: string | null;
}

/** One prompt a worker took; `host` null = the local machine. */
export interface WorkerPromptInput {
	host: string | null;
	agent: string;
	/** start: a new agent (a resume that starts one too) · followup: a prompt to a running one · remind: the sweep's nudge. */
	kind: "start" | "followup" | "remind";
	/** The prompt as sent; only its masked preview is stored. */
	text: string;
	originKey: string | null;
}

/**
 * Approval card ledger. `originKey`/`originThreadRef` map a card back to the conversation that asked (NULL on rows
 * from before the mapping existed), `replyTs`/`replyText` hold the owner's thread reply that settled it as `replied`.
 * `detailJson` holds the card's redacted, cut structured sections and `cardUrl`/`originUrl` the card and asking-thread
 * permalinks, for the dashboard (all NULL on older rows, when absent or when the permalink lookup failed).
 */
export const APPROVALS = new Table("approvals", {
	approvalId: col<string>("TEXT PRIMARY KEY"),
	channel: col<string>("TEXT NOT NULL"),
	messageTs: col<string>("TEXT NOT NULL"),
	/** The request text as the card shows it (redacted, cut). */
	summary: col<string>("TEXT NOT NULL"),
	status: col<"pending" | "approved" | "denied" | "expired" | "replied">(`TEXT NOT NULL DEFAULT 'pending'
		CHECK (status IN ('pending','approved','denied','expired','replied'))`),
	createdAt: hidden(col<number>("INTEGER NOT NULL")),
	expiresAt: hidden(col<number>("INTEGER NOT NULL")),
	decidedAt: hidden(col<Num>("INTEGER")),
	originKey: col<Text>("TEXT"),
	originThreadRef: col<Text>("TEXT"),
	replyTs: col<Text>("TEXT"),
	replyText: col<Text>("TEXT"),
	detailJson: hidden(col<Text>("TEXT")),
	cardUrl: hidden(col<Text>("TEXT")),
	originUrl: hidden(col<Text>("TEXT")),
	/** `<channel>:<ts>` of the card's mirror in the asking thread (added by `migrate`); null without one. */
	mirrorRef: col<Text>("TEXT"),
});
export type ApprovalRow = RowOf<typeof APPROVALS>;
