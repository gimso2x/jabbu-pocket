import { CARD_ANSWERS_DDL } from "./card-answers";
import { APPROVALS, BOARD_POSTS, DELIVERIES, INBOUND, ORIGINS } from "./db-rows";
import { FOLLOWUPS_DDL } from "./followups";
import { LANE_RESERVATIONS, LANES } from "./lane-rows";
import { PROMISES_DDL } from "./promises";

export const APPROVALS_DDL = APPROVALS.create(["mirror_ref"]);

export const LANES_DDL = LANES.create();

/** Lane start reservations; `notice` and `lane_name` are the ledger's own bookkeeping. */
const LANE_RESERVATIONS_DDL = `${LANE_RESERVATIONS.create()}
CREATE INDEX IF NOT EXISTS lane_reservations_state ON lane_reservations(state);`;

/**
 * Wiki result notes (`src/wiki`). `wiki_notes`: one row per note `source_id`, a `draft` (collected before a landing
 * removes its worktree and branch) until the note is written, then `sent`: a unit is written once, restarts included.
 * `wiki_turn_notes`: conversation turns an older version recorded. Nothing writes it now; the old rows are only pruned
 * by age (`pruneWikiNotes`).
 */
const WIKI_NOTES_DDL = `CREATE TABLE IF NOT EXISTS wiki_notes (
	source_id TEXT PRIMARY KEY,
	state TEXT NOT NULL CHECK (state IN ('draft','sent')),
	draft TEXT,
	at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wiki_turn_notes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	origin_key TEXT NOT NULL,
	op_ref TEXT NOT NULL,
	repo TEXT NOT NULL,
	thread_ref TEXT NOT NULL,
	group_key TEXT NOT NULL,
	day TEXT NOT NULL,
	inbound TEXT NOT NULL,
	conclusion TEXT NOT NULL,
	commits_json TEXT NOT NULL,
	ended_at INTEGER NOT NULL,
	sent_at INTEGER,
	UNIQUE (origin_key, op_ref, repo)
);
CREATE INDEX IF NOT EXISTS wiki_turn_notes_unsent ON wiki_turn_notes(sent_at, day);`;

/**
 * The last instructions given to workers, for the dashboard card's 마지막 지시 line
 *: one masked one-line preview per prompt, never the text itself.
 * `host` is '' for a local worker.
 * The table name is historical (D15): it holds the prompts of every worker runtime.
 */
const HERDR_PROMPTS_DDL = `CREATE TABLE IF NOT EXISTS herdr_prompts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	host TEXT NOT NULL,
	agent TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('start','followup','remind')),
	preview TEXT NOT NULL,
	origin_key TEXT,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS herdr_prompts_agent ON herdr_prompts(agent, id);`;

/**
 * One peer bot mentioned by one confirmed delivery: `pending` until a post of that
 * peer in the thread (`answered`), the silence alert (`alerted`) or the alert switched off (`skipped`). UNIQUE keeps
 * a re-confirmed delivery from adding a second call.
 */
const PEER_CALLS_DDL = `CREATE TABLE IF NOT EXISTS peer_calls (
	call_id INTEGER PRIMARY KEY,
	thread_ref TEXT NOT NULL,
	peer_user_id TEXT NOT NULL,
	delivery_id INTEGER NOT NULL,
	called_at INTEGER NOT NULL,
	state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','answered','alerted','skipped')),
	settled_at INTEGER,
	UNIQUE (delivery_id, peer_user_id)
);
CREATE INDEX IF NOT EXISTS peer_calls_state_called ON peer_calls(state, called_at);
CREATE INDEX IF NOT EXISTS peer_calls_thread_peer ON peer_calls(thread_ref, peer_user_id, state);`;
/** Settled calls are kept this long (the sweep prunes older ones). */
export const PEER_CALL_KEEP_MS = 30 * 24 * 60 * 60_000;

/** Same message id re-received with other content (`Store.recordInbound`), counted for `jabbu-pocket gates`. */
const INBOUND_CONFLICTS_DDL = `CREATE TABLE IF NOT EXISTS inbound_conflicts (
	conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
	platform_message_id TEXT NOT NULL,
	origin_key TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbound_conflicts_at ON inbound_conflicts(created_at);`;

const LANE_BOARD_DDL = `${BOARD_POSTS.create()}
CREATE INDEX IF NOT EXISTS board_posts_channel_id ON board_posts(channel, id);
CREATE TABLE IF NOT EXISTS board_reads (
	origin_key TEXT NOT NULL,
	channel TEXT NOT NULL,
	last_read INTEGER NOT NULL DEFAULT 0,
	last_noticed INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (origin_key, channel)
);`;
/** Longest stored board post (UTF-16 units), cut after redaction. */
export const LANE_BOARD_TEXT_MAX = 2_000;

export const INBOUND_DDL = INBOUND.create();

export const INBOUND_INDEXES_DDL = `CREATE INDEX IF NOT EXISTS inbound_origin_state ON inbound(origin_key, state);
CREATE INDEX IF NOT EXISTS inbound_state ON inbound(state);
CREATE INDEX IF NOT EXISTS inbound_origin_op ON inbound(origin_key, op_ref);
CREATE INDEX IF NOT EXISTS inbound_origin_created ON inbound(origin_key, created_at);
CREATE INDEX IF NOT EXISTS inbound_created ON inbound(created_at);
CREATE INDEX IF NOT EXISTS inbound_state_dispatched ON inbound(state, dispatched_at);`;

/** Created by `migrate`, not `SCHEMA`: a pre-`thread_ref` ledger has no such column when `SCHEMA` runs. */
export const INBOUND_THREAD_INDEX_DDL = "CREATE INDEX IF NOT EXISTS inbound_thread ON inbound(thread_ref)";

export const INBOUND_INDEX_NAMES = [
	"inbound_origin_state",
	"inbound_state",
	"inbound_origin_op",
	"inbound_origin_created",
	"inbound_created",
	"inbound_state_dispatched",
	"inbound_thread",
] as const;

export const SCHEMA = `
${ORIGINS.create(["session_file", "model", "thinking"])}
${INBOUND_DDL}
${INBOUND_INDEXES_DDL}
${DELIVERIES.create([], "UNIQUE (origin_key, op_ref, part)")}
CREATE INDEX IF NOT EXISTS deliveries_state_next ON deliveries(state, next_at);
CREATE INDEX IF NOT EXISTS deliveries_created ON deliveries(created_at);
CREATE INDEX IF NOT EXISTS deliveries_thread ON deliveries(thread_ref);
${LANES_DDL}
${LANE_RESERVATIONS_DDL}
CREATE TABLE IF NOT EXISTS slack_cursors (
	cursor_key TEXT PRIMARY KEY,
	last_ts TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
${APPROVALS_DDL}
CREATE TABLE IF NOT EXISTS alert_incidents (
	incident_id INTEGER PRIMARY KEY AUTOINCREMENT,
	scope TEXT NOT NULL,
	signature TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'alerted' CHECK (status IN ('alerted','resolved')),
	count INTEGER NOT NULL DEFAULT 1,
	first_at INTEGER NOT NULL,
	last_at INTEGER NOT NULL,
	alerted_at INTEGER NOT NULL,
	UNIQUE (scope, signature)
);
CREATE TABLE IF NOT EXISTS owner_home (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	platform TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	set_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_daily (
	day TEXT NOT NULL,
	origin_key TEXT NOT NULL,
	cost REAL NOT NULL,
	calls INTEGER NOT NULL,
	PRIMARY KEY(day, origin_key)
);
CREATE TABLE IF NOT EXISTS auto_choices (
	id INTEGER PRIMARY KEY,
	origin_key TEXT,
	thread_ref TEXT,
	question TEXT NOT NULL,
	chosen TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auto_choices_at ON auto_choices(created_at);
${WIKI_NOTES_DDL}
${HERDR_PROMPTS_DDL}
${PEER_CALLS_DDL}
${LANE_BOARD_DDL}
${INBOUND_CONFLICTS_DDL}
${CARD_ANSWERS_DDL}
${FOLLOWUPS_DDL}
${PROMISES_DDL}
`;
