import { Database } from "bun:sqlite";
import { failureNoticeBody } from "../channel/failure-notice";
import { mentionToken } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { parseThreadRef, platformOfThreadRef, THREAD_LINK_PREFIX, TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import {
	type ChatPlatform,
	chatOriginKey,
	chatPlatformOf,
	parseChatOrigin,
	platformOfConversationId,
} from "../core/origin-key";
import { isTaskOrigin, LANE_ORIGIN_PREFIX, MONITOR_ORIGIN_PREFIX, monitorOrigin } from "../core/origin-prefixes";
import { previewLine } from "../core/preview-line";
import { COMMAND_OP_REF, parseCommand } from "../core/types";
import { stripToolCallMarkup } from "../omp/tool-markup";
import type { ApprovalDetail, ApprovalInput, AutoChoiceInput, ExpiredApproval } from "../safety/approval";
import { type CardAnswerVerdict, insertCardAnswer, judgeCardAnswer } from "./card-answers";
import { claimPendingDispatched, claimPendingSending, type DispatchInput, markRowDispatched } from "./db-claim";
import { type DeliveryConflict, DeliveryConflictTracker } from "./db-delivery-conflict";
import { applyDeliveryFacts, listAmbiguousDeliveries, markExpiredHanded } from "./db-delivery-facts";
import { bumpEpoch } from "./db-epoch";
import { migrateSchema } from "./db-migrate";
import {
	type ApprovalRow,
	type ApprovalSql,
	type DeliveryRow,
	type DeliverySql,
	type InboundRow,
	type InboundSql,
	type LaneReservationSql,
	type OriginRow,
	type OriginSettings,
	type RecallCandidate,
	toDelivery,
	toInbound,
	toLane,
	toLaneReservation,
	toOrigin,
	toWikiTurn,
	type WikiTurnInput,
	type WikiTurnRow,
	type WorkerPromptInput,
} from "./db-rows";
import { PEER_CALL_KEEP_MS, SCHEMA } from "./db-schema";
import { countInboundFailuresSince, listFailedTurnNoticesSince, listInboundOriginsWithEpoch } from "./db-status";
import { deliveryClaimWhere, hasEarlierPendingDelivery } from "./delivery-claim";
import { FollowupLedger } from "./followups";
import { inboundDifference } from "./inbound-conflict";
import { countIncident, incidentSignature, resolveIncidents } from "./incidents";
import { LaneBoardStore } from "./lane-board";
import { laneDurationSamples, TURN_SAMPLE_LIMIT, TURN_SAMPLE_WINDOW_MS } from "./lane-duration";
import { listLaneRows } from "./lane-list";
import type { LaneMeta } from "./lane-meta";
import {
	assertLaneTransition,
	type LaneHistoryEntry,
	type LaneReservation,
	type LaneRow,
	type LaneStatus,
	type ReservationState,
} from "./lane-rows";
import {
	CHECK_ERROR_ALERT_STREAK,
	type CheckErrorAlert,
	type MonitorChannels,
	type MonitorSettlement,
	withoutMarkerLines,
} from "./monitor-settlement";
import { checkSchemaVersion, stampSchemaVersion } from "./schema-version";
import {
	assertInboundTransition,
	type DeliveryEvent,
	type DeliveryFacts,
	type DeliveryState,
	FRESHNESS_MS,
	type InboundState,
	StoreError,
	transitionDelivery,
	type UncertainReason,
} from "./transitions";

/** Words a placeholder answer uses when omp returned no text (mailbox writes it); a monitor treats it as a failure. */
const EMPTY_ANSWER = "(응답 없음)";
/** Op ref suffix of the copy delivery of a completion report / monitor event (same origin, distinct unique key). */
export const LOG_COPY_SUFFIX = ":log-copy";
/** Op ref infix of the pointer a steered message's own thread gets (`<opRef>:steer:<n>`). */
const STEER_NOTICE_SUFFIX = ":steer:";
const STEER_NOTICE_HEAD = "↪ 이 요청은 진행 중이던 작업에 합쳐져서 답을 다른 스레드에 올렸어";
/** Op ref infix of a text a running turn sent before its end (`<opRef>:interim:<n>`); it never finishes the status. */
export const INTERIM_INFIX = ":interim:";
/** How far back recall candidates reach. */
const RECALL_WINDOW_MS = 90 * 24 * 60 * 60_000;
/** Expired rows kept for `takeExpired` at most (a platform without an adapter never takes its rows). */
const EXPIRED_HANDOFF_MAX = 200;
/** Origin-key prefixes of every chat platform (`chatPlatformOf`): the turns typical durations are read from. */
const CHAT_ORIGIN_PREFIXES = Object.keys({ discord: 1, web: 1 } satisfies Record<ChatPlatform, 1>).map((p) => `${p}/%`);
/** First line of a chat answer that closes a task: only these are copied to the log channel. */
const COMPLETION_MARKER = /^(?:✅|:white_check_mark:) 완료/;
/** The same alert scope+sign stays quiet for this long after an owner notice (monitor incident cadence). */
export const ALERT_INCIDENT_REPEAT_MS = 24 * 60 * 60_000;

/** Outcome of counting one alert occurrence: whether to notify the owner now, and how the condition has stood. */
interface AlertIncident {
	notify: boolean;
	/** Occurrences counted in this alert period (first alert included). */
	count: number;
	/** When this alert period started; `now - firstAt` is how long the condition has stood. */
	firstAt: number;
	/** True when this same condition already alerted the owner and never resolved; a restart reads it to keep "an alerted open reports its recovery" across processes. */
	standing: boolean;
}

export type { DeliveryConflict } from "./db-delivery-conflict";
export type { DeliveryState, InboundState, UncertainReason } from "./transitions";
export { StoreError } from "./transitions";

/** Inbound rows per state; a `sending` row (mid-send) counts as `dispatched`, the running turn it starts or joins. */
export const INBOUND_COUNT_SQL =
	"SELECT CASE state WHEN 'sending' THEN 'dispatched' ELSE state END AS state, COUNT(*) AS n FROM inbound GROUP BY 1";

/** Newest owner rows of one origin after a stamp, capped (onboarding evidence reads). */
const OWNER_SAID_SQL =
	"SELECT * FROM inbound WHERE origin_key = ? AND peer_user_id IS NULL AND created_at > ? ORDER BY inbound_id DESC LIMIT ?";

const OWNER_INBOUND_COUNT_SQL = "SELECT COUNT(*) AS n FROM inbound WHERE peer_user_id IS NULL AND injected = 0";
/** Per-state delivery row counts (`GROUP BY`). */
const DELIVERY_COUNT_SQL = "SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state";

/** Pending owner notices on one thread for one normalized error, oldest first. */
const PENDING_AGGREGATE_SQL =
	"SELECT * FROM deliveries WHERE thread_ref = ? AND state = 'pending' AND op_ref LIKE ? ORDER BY delivery_id";

const PEER_INBOUND_SQL = "SELECT 1 FROM inbound WHERE origin_key = ? AND peer_user_id IS NOT NULL LIMIT 1";

const PEER_INBOUND_SINCE_SQL =
	"SELECT COUNT(*) AS n FROM inbound WHERE thread_ref = ? AND peer_user_id IS NOT NULL AND created_at >= ?";

/** Whether the thread has an inbound row recorded before the given one. */
const INBOUND_THREAD_BEFORE_SQL =
	"SELECT 1 FROM inbound WHERE thread_ref = ? AND inbound_id < (SELECT inbound_id FROM inbound WHERE platform_message_id = ?) LIMIT 1";

interface StoreClock {
	now(): number;
}

/** The #log channel of each platform that has one (Discord: `channels.discord.logChannelId`). */
export interface LogChannels {
	discord?: string | undefined;
}

/** Op ref prefix of a peer silence alert (`peer-silence:<first call_id>`); it never finishes a thread's status. */
export const PEER_SILENCE_OP_PREFIX = "peer-silence:";
/** Op ref prefix of a terminal monitor failure notice (`monitor-notice:<event_id>`). */
export const MONITOR_NOTICE_OP_PREFIX = "monitor-notice:";
/** Op ref prefix of a check-error notice (`monitor-check-error:<ms>`). */
export const MONITOR_CHECK_ERROR_OP_PREFIX = "monitor-check-error:";
/** Cross-monitor aggregation (r61 F6): monitors alerting on the same normalized error share one owner notice while the first notice is still pending. */
const MONITOR_NOTICE_AGGREGATE_MS = 10 * 60_000;
/** Key no monitor id can be (`m` + 8 hex): the aggregate identity of a normalized error across monitors. */
const MONITOR_AGGREGATE_KEY = "*";
/** Op ref prefix of the one owner notice a held delivery gets (`ambiguous-notice:<delivery_id>`); like a peer alert it never finishes a thread's status. */
export const AMBIGUOUS_NOTICE_OP_PREFIX = "ambiguous-notice:";

/** When a confirmed delivery is a call a peer bot must answer (`peer_calls`) and how its silence is reported; absent means the alert is off. */
export interface PeerCallPolicy {
	/** Discord peer bots (`channels.discord.peerBots`): a thread post mentioning one is a call to it. */
	peers: ReadonlyArray<{ userId: string; name: string }>;
	/** Conversations whose posts are no calls (the Discord #log channel). */
	skipConversations: readonly string[];
	/** The Discord owner the alert mentions. */
	ownerUserId: string;
	/** Silence after the call before the alert; positive. */
	silenceMs: number;
}

export interface StoreOptions {
	path: string;
	clock: StoreClock;
	/** The bot's zone (`config.timezone`): task ids are dated in it. */
	timezone: string;
	/** Applied to every body / text / error string before it is stored. */
	redact: (text: string) => string;
	/** The #log ledger channel of each platform: a completion report is copied to its own platform's; a platform without one gets no copies. */
	logChannel?: LogChannels | undefined;
	hooks?: {
		afterInboundAnswered?: () => void; // inside the answer transaction after inbound rows became `answered`, before delivery rows exist
		/** Observes every delivery state change (`from` is "new" for a freshly inserted row). Must not throw. */
		onDeliveryState?: (change: { deliveryId: number; from: DeliveryState | "new"; to: DeliveryState }) => void;
		onDeliveryConflict?: (info: DeliveryConflict) => void; // duplicate (origin, opRef, part) with differing body/thread/parts; must not throw
		onInboundConflict?: (info: InboundConflict) => void; // a message id came again with other content (the first row stays); must not throw
		onOwnerNoticeUnroutable?: (info: { originKey: string; opRef: string }) => void; // an owner notice had no destination and was not recorded; must not throw
		onExpiredDropped?: (dropped: readonly DeliveryRow[]) => void; // expired rows trimmed from the handoff; must not throw
	};
}

/** What a re-received message id shows of the two texts: a digest prefix and the length of each. */
export interface InboundConflict {
	platformMessageId: string;
	originKey: string;
	storedSha: string;
	newSha: string;
	storedLength: number;
	newLength: number;
	/** Which of `origin`, `text`, `thread`, `peer`, `injected` differ; the digests and lengths are of the texts compared. */
	fields: string[];
}

/** A turn closed as failed: the dialog line it answers and the notice the owner gets instead. */
type FailureInput = { originKey: string; opRef: string; threadRef: string; notice: string };

/** Where owner notices go when nothing else names a conversation (`Store.ownerHome()`). */
interface OwnerHome {
	platform: ChatPlatform;
	conversationId: string;
}

/** Rows kept per agent. */
const WORKER_PROMPT_ROWS_KEPT = 20;
/** Rows older than this are dropped on the next record. */
const WORKER_PROMPT_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Longest stored preview. */
export const WORKER_PROMPT_PREVIEW_CHARS = 120;

/** The registry keeps the newest entries only; a lane that lives for weeks must not grow without bound. */
const MAX_LANE_HISTORY = 200;

type DailyUsageInput = { day: string; originKey: string; cost: number; calls: number };

/** Whether a recall row is bookkeeping (a chat command, command answer, failure notice or steer pointer). */
const isRecallBookkeeping = (row: { kind: string; text: string; opRef: string | null }): boolean =>
	row.kind === "inbound"
		? parseCommand(row.text) !== undefined
		: (row.opRef !== null && COMMAND_OP_REF.test(row.opRef)) ||
			row.text.startsWith(STEER_NOTICE_HEAD) ||
			failureNoticeBody(row.text);

/** Permalink suffix for a thread answer, or "" at the top level. */
const threadLink = (ref: { channel: string; threadTs: string } | undefined): string =>
	ref === undefined || ref.threadTs === TOP_LEVEL_TS ? "" : `${THREAD_LINK_PREFIX}${ref.channel}:${ref.threadTs}}}`;

/** Parameters a multi-row select accepts. */
type SqlParams = (string | number | null)[];

/** Monitor ledger hooks the store answers: a check-error alert to post, and whether it has a destination. */
type MonitorAlerts = { onCheckErrorAlert: (alert: CheckErrorAlert) => void; canAlert: (monitorId: string) => boolean };
/** Builds the ledgers above the store on its connection (db, options, alerts); they become `store.monitors` / `store.tasks`. */
type LedgerMaker = (db: Database, o: StoreOptions, a: MonitorAlerts) => { monitors: MonitorSettlement; tasks: object };
let makeLedgers: LedgerMaker | undefined;
/** `monitors/store-ledgers` registers the maker on import and types the two fields (`declare module`): the store cannot import a layer above it. */
export function registerStoreLedgers(make: LedgerMaker): void {
	makeLedgers = make;
}

export class Store {
	private readonly db: Database;
	private readonly clock: StoreClock;
	private readonly redact: (text: string) => string;
	private readonly hooks: NonNullable<StoreOptions["hooks"]>;
	/** Deliveries that were inflight when the previous process died; re-queued with redelivered=1 at open. */
	readonly recoveredInflight: number;
	/** `store.monitors` seen as the settlement view; shares this connection so answers settle in the same transaction. */
	private readonly settlement: MonitorSettlement;
	/** Lane board posts and per-reader cursors; shares this connection. */
	readonly laneBoard: LaneBoardStore;
	/** Armed background follow-ups (a thread with an open one shows `[waiting]`); shares this connection. */
	readonly followups: FollowupLedger;
	readonly deliveryConflicts: DeliveryConflictTracker;
	private logChannels: LogChannels = {};
	private alertChannels: LogChannels = {};
	/** Rows `sweepExpired` expired that no adapter took yet (`takeExpired`); taking one marks it in the ledger (`expired_handed_at`), so a restart hands it over no more. Re-seeded from untaken `expired` rows at open, so a restart before any pump took them does not lose their status finish. */
	private expiredUnfinished: DeliveryRow[] = [];
	private peerCallPolicy: PeerCallPolicy | undefined;
	/** Closed lanes the lane tick found settled (name → `updated_at` read, see `tickLanes`); any write to a lane forgets it. */
	readonly settledLanes = new Map<string, number>();

	/**
	 * Start and config reload: confirmed deliveries from now on are recorded as peer calls under `policy`. `undefined`
	 * switches the alert off: nothing is recorded and the calls still pending are `skipped`, so switching it back on
	 * never reports an old silence.
	 */
	setPeerCallPolicy(policy: PeerCallPolicy | undefined): void {
		this.peerCallPolicy = policy;
		if (policy !== undefined) return;
		this.db
			.query("UPDATE peer_calls SET state = 'skipped', settled_at = ? WHERE state = 'pending'")
			.run(this.clock.now());
	}

	/** Config reload: answers recorded from now on copy to the new #log channels. */
	setLogChannel(channel: LogChannels | undefined): void {
		this.logChannels = { ...channel };
	}

	/** Start and config reload: monitor failure notices go to the Discord alert channel when set, else the owner home. */
	setAlertChannel(channel: LogChannels | undefined): void {
		this.alertChannels = { ...channel };
	}

	constructor(options: StoreOptions) {
		this.clock = options.clock;
		this.setLogChannel(options.logChannel);
		this.redact = options.redact;
		this.hooks = options.hooks ?? {};
		this.db = new Database(options.path, { create: true, strict: true });
		try {
			this.db.run("PRAGMA busy_timeout = 5000");
			checkSchemaVersion(this.db);
		} catch (error) {
			this.db.close();
			throw error;
		}
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA synchronous = NORMAL");
		this.db.run("PRAGMA foreign_keys = ON");
		this.db.run(SCHEMA);
		try {
			migrateSchema(this.db);
			if (makeLedgers === undefined) throw new Error("store ledgers not registered: import monitors/store-ledgers");
			const ledgers = makeLedgers(this.db, options, {
				onCheckErrorAlert: (alert) => this.postCheckErrorNotice(alert),
				canAlert: (id) => Boolean(this.alertChannels.discord ?? this.ownerHome()) || this.noteUnroutableCheckError(id),
			});
			this.settlement = ledgers.monitors;
			Object.assign(this, ledgers);
		} catch (error) {
			this.db.close();
			throw error;
		}
		this.laneBoard = new LaneBoardStore(this.db, options.clock, options.redact);
		this.followups = new FollowupLedger(this.db);
		this.deliveryConflicts = new DeliveryConflictTracker(this.db, this.hooks.onDeliveryConflict);
		stampSchemaVersion(this.db);
		this.recoveredInflight = this.recoverInflight();
		// Already-`expired` rows never taken re-join the hand-off (newest 200, like the trim); a restart must not lose their finish.
		this.expiredUnfinished = this.selectDeliveries(
			"state = 'expired' AND expired_handed_at IS NULL ORDER BY delivery_id DESC LIMIT ?",
			[EXPIRED_HANDOFF_MAX],
		).reverse();
	}

	close(): void {
		this.db.close();
	}

	// ---- origins ----

	ensureOrigin(originKey: string, sessionDir: string): OriginRow {
		const existing = this.getOrigin(originKey);
		if (existing !== undefined) return existing;
		this.db
			.query(
				"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT DO NOTHING",
			)
			.run(originKey, sessionDir, this.clock.now());
		return this.requireOrigin(originKey);
	}

	/** One row from a single-row query, converted, or undefined when it matches nothing. */
	#row<Sql, Row>(sql: string, convert: (row: Sql) => Row, ...params: Array<string | number>): Row | undefined {
		const row = this.db.query(sql).get(...params) as Sql | null;
		return row ? convert(row) : undefined;
	}

	/** Rows of a multi-row query, converted. */
	private selectRows<Sql, Row>(sql: string, convert: (row: Sql) => Row, ...params: SqlParams): Row[] {
		return (this.db.query(sql).all(...params) as Sql[]).map(convert);
	}

	getOrigin(originKey: string): OriginRow | undefined {
		return this.#row("SELECT * FROM origins WHERE origin_key = ?", toOrigin, originKey);
	}

	/** Backfill watermark for a target (`ch:<channel>` / `thr:<channel>:<rootTs>`); undefined before the first pass. */
	getCursor(cursorKey: string): string | undefined {
		const row = this.db.query("SELECT last_ts FROM slack_cursors WHERE cursor_key = ?").get(cursorKey) as
			| { last_ts: string }
			| undefined;
		return row?.last_ts;
	}

	/** Advances a backfill watermark (INSERT OR REPLACE); callers only move it forward. */
	setCursor(cursorKey: string, lastTs: string): void {
		this.db
			.query(
				"INSERT INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at",
			)
			.run(cursorKey, lastTs, this.clock.now());
	}

	deleteCursor(cursorKey: string): void {
		this.db.query("DELETE FROM slack_cursors WHERE cursor_key = ?").run(cursorKey);
	}

	/** Stored backfill cursor keys starting with `prefix` (compared literally, no LIKE wildcards), sorted. */
	listCursorKeys(prefix: string): string[] {
		const rows = this.db
			.query("SELECT cursor_key FROM slack_cursors WHERE substr(cursor_key, 1, length(?1)) = ?1 ORDER BY cursor_key")
			.all(prefix) as Array<{ cursor_key: string }>;
		return rows.map((row) => row.cursor_key);
	}

	createApproval(input: ApprovalInput): void {
		const detail: ApprovalDetail = {};
		for (const key of ["action", "why", "impact", "rollback"] as const) {
			const value = input.detail?.[key];
			if (value !== undefined && value.trim() !== "") detail[key] = this.redact(value);
		}
		this.db
			.query(
				"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key, origin_thread_ref, detail_json, card_url, origin_url) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				input.approvalId,
				input.channel,
				input.messageTs,
				this.redact(input.summary),
				input.createdAt,
				input.expiresAt,
				input.originKey ?? null,
				input.originThreadRef ?? null,
				Object.keys(detail).length === 0 ? null : JSON.stringify(detail),
				input.cardUrl ?? null,
				input.originUrl ?? null,
			);
	}

	getApproval(approvalId: string): ApprovalRow | undefined {
		const row = this.db.query("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId) as ApprovalSql | null;
		return row === null
			? undefined
			: {
					approvalId: row.approval_id,
					channel: row.channel,
					messageTs: row.message_ts,
					status: row.status,
					originKey: row.origin_key,
					originThreadRef: row.origin_thread_ref,
					replyTs: row.reply_ts,
					replyText: row.reply_text,
					summary: row.summary,
					mirrorRef: row.mirror_ref ?? null,
				};
	}

	/** Records the mirror card of a still-pending approval; false when the row is gone or already settled. */
	setApprovalMirrorRef(approvalId: string, mirrorRef: string): boolean {
		return (
			this.db
				.query("UPDATE approvals SET mirror_ref = ? WHERE approval_id = ? AND status = 'pending'")
				.run(mirrorRef, approvalId).changes === 1
		);
	}

	/**
	 * Settles a pending, not-yet-due approval as `replied` with the owner's thread reply. Same `status = 'pending'`
	 * guard as a click, so a reply racing a click, the sweeper or a timeout reports `false`.
	 */
	replyApproval(approvalId: string, replyTs: string, text: string, now: number): boolean {
		return (
			this.db
				.query(
					"UPDATE approvals SET status = 'replied', decided_at = ?, reply_ts = ?, reply_text = ? WHERE approval_id = ? AND status = 'pending' AND expires_at > ?",
				)
				.run(now, replyTs, this.redact(text), approvalId, now).changes === 1
		);
	}

	judgeCardAnswer(cardId: string, answerId: string, value: string, now: number): CardAnswerVerdict {
		return judgeCardAnswer(this.db, this.getApproval(cardId)?.status, cardId, answerId, value, now);
	}

	recordCardAnswer(cardId: string, answerId: string, value: string, now: number): void {
		insertCardAnswer(this.db, "accepted", cardId, answerId, value, now);
	}

	hasCardAnswer(cardId: string, answerId: string): boolean {
		return (
			this.db.query("SELECT 1 FROM card_answers WHERE card_id = ? AND answer_id = ?").get(cardId, answerId) !== null
		);
	}

	/**
	 * Resolves a pending approval; the `WHERE status = 'pending'` guard makes the second click (or a click racing the
	 * sweeper) a no-op that reports `false`, replacing the in-memory map's atomic pop.
	 */
	decideApproval(approvalId: string, status: "approved" | "denied" | "expired", now: number): boolean {
		// A due-but-unswept row is expired by contract: a late click must not approve it (the sweeper would have
		// refused). Marking it `expired` is always allowed — that is the sweeper's own honest outcome.
		const guard = status === "expired" ? "" : " AND expires_at > ?";
		const params = status === "expired" ? [status, now, approvalId] : [status, now, approvalId, now];
		return (
			this.db
				.query(`UPDATE approvals SET status = ?, decided_at = ? WHERE approval_id = ? AND status = 'pending'${guard}`)
				.run(...params).changes === 1
		);
	}

	/**
	 * Expires every still-pending approval that is due (or all of them when `due` is false — the boot sweep). The
	 * summary comes back so the broker can tell a choice card (its body) from an approval when rewriting the card.
	 */
	expirePendingApprovals(now: number, due = true): ExpiredApproval[] {
		return this.db.transaction((): ExpiredApproval[] => {
			const rows = this.db
				.query(
					`SELECT approval_id AS approvalId, channel, message_ts AS messageTs, summary, origin_thread_ref AS originThreadRef, mirror_ref AS mirrorRef FROM approvals
					 WHERE status = 'pending' AND (${due ? "expires_at <= ?" : "1 = 1"})`,
				)
				.all(...(due ? [now] : [])) as ExpiredApproval[];
			if (rows.length === 0) return [];
			this.db
				.query(
					`UPDATE approvals SET status = 'expired', decided_at = ?
					 WHERE status = 'pending' AND (${due ? "expires_at <= ?" : "1 = 1"})`,
				)
				.run(...(due ? [now, now] : [now]));
			return rows;
		})();
	}

	/** Origin keys of one chat platform (`<platform>/dm/<id>`, `<platform>/ch/<id>[/t/<id>]`) — backfill targets. */
	listOrigins(platform: ChatPlatform): string[] {
		const rows = this.db
			.query("SELECT origin_key FROM origins WHERE origin_key LIKE ? ORDER BY origin_key")
			.all(`${platform}/%`) as Array<{ origin_key: string }>;
		return rows.map((row) => row.origin_key);
	}

	/**
	 * `/new`: bump the epoch, switch session dir, discard still-pending inbound of the old epoch. With `opRef` the
	 * discarded rows are linked to that op, so the command's delivery also finishes their thread status messages.
	 */
	newEpoch(originKey: string, sessionDir: string, opRef?: string, sessionFile?: string): OriginRow {
		bumpEpoch(this.db, this.clock.now(), originKey, sessionDir, { discard: true, opRef }, sessionFile);
		return this.requireOrigin(originKey);
	}

	/** Cold-resume rotation: a new epoch and session dir like `newEpoch`, but the pending inbound rows move to it undiscarded. */
	rotateEpochKeepPending(originKey: string, sessionDir: string): OriginRow {
		bumpEpoch(this.db, this.clock.now(), originKey, sessionDir, { discard: false });
		return this.requireOrigin(originKey);
	}

	/**
	 * Pins the session file the origin's next child resumes (`sessionToResume`) without a new epoch: the session dir,
	 * the pending rows and the epoch stay as they are. A lane handed back from a terminal omp keeps writing the file the
	 * terminal wrote, whatever else appeared in its session dir.
	 */
	pinSessionFile(originKey: string, sessionFile: string): OriginRow {
		this.requireOrigin(originKey);
		this.db
			.query("UPDATE origins SET session_file = ?, updated_at = ? WHERE origin_key = ?")
			.run(sessionFile, this.clock.now(), originKey);
		return this.requireOrigin(originKey);
	}

	/** `null` clears a setting (back to the omp default); `undefined` leaves it unchanged. */
	setOriginSettings(originKey: string, settings: Partial<OriginSettings>): OriginRow {
		const origin = this.requireOrigin(originKey);
		const model = settings.model === undefined ? origin.model : settings.model;
		const thinking = settings.thinking === undefined ? origin.thinking : settings.thinking;
		this.db
			.query("UPDATE origins SET model = ?, thinking = ?, updated_at = ? WHERE origin_key = ?")
			.run(model, thinking, this.clock.now(), originKey);
		return this.requireOrigin(originKey);
	}

	// ---- inbound ----

	/** Whether an owner message was recorded in this thread (a channel thread the bot is already part of). */
	hasInboundThread(threadRef: string): boolean {
		return this.db.query("SELECT 1 FROM inbound WHERE thread_ref = ? LIMIT 1").get(threadRef) !== null;
	}

	/** Read-only facts the idle-thread archive sweep needs about one thread: last activity, live work, owning origins. */
	threadArchiveActivity(threadRef: string): {
		lastInboundAt: number | undefined;
		lastDeliveryAt: number | undefined;
		activeInbound: boolean;
		activeDelivery: boolean;
		originKeys: string[];
	} {
		const maxAt = (table: "inbound" | "deliveries"): number | undefined => {
			const row = this.db.query(`SELECT MAX(created_at) AS at FROM ${table} WHERE thread_ref = ?`).get(threadRef) as {
				at: number | null;
			};
			return row.at ?? undefined;
		};
		const originRows = this.db.query("SELECT DISTINCT origin_key FROM inbound WHERE thread_ref = ?").all(threadRef) as {
			origin_key: string;
		}[];
		return {
			lastInboundAt: maxAt("inbound"),
			lastDeliveryAt: maxAt("deliveries"),
			activeInbound:
				this.db
					.query(
						"SELECT 1 FROM inbound WHERE thread_ref = ? AND state IN ('pending','sending','dispatched','uncertain') LIMIT 1",
					)
					.get(threadRef) !== null,
			activeDelivery:
				this.db
					.query("SELECT 1 FROM deliveries WHERE thread_ref = ? AND state IN ('pending','inflight') LIMIT 1")
					.get(threadRef) !== null,
			originKeys: originRows.map((row) => row.origin_key),
		};
	}

	/** Whether a pending approval points at this thread, either as its card channel or as its mirrored origin thread. */
	hasPendingApprovalForThread(threadRef: string, channelId: string): boolean {
		return (
			this.db
				.query("SELECT 1 FROM approvals WHERE status = 'pending' AND (channel = ? OR origin_thread_ref = ?) LIMIT 1")
				.get(channelId, threadRef) !== null
		);
	}

	/** Whether the thread has an inbound row recorded before the given one (any origin, owner or peer). */
	hasInboundThreadBefore(threadRef: string, platformMessageId: string): boolean {
		return this.db.query(INBOUND_THREAD_BEFORE_SQL).get(threadRef, platformMessageId) !== null;
	}

	/** Whether any peer bot's message was recorded for this origin: its omp child runs with the reduced host tools. */
	originHasPeerInbound(originKey: string): boolean {
		return this.db.query(PEER_INBOUND_SQL).get(originKey) !== null;
	}

	/** Peer rows recorded in a thread at or after `sinceMs` (the hop cap's window). */
	countPeerInboundSince(threadRef: string, sinceMs: number): number {
		return (this.db.query(PEER_INBOUND_SINCE_SQL).get(threadRef, sinceMs) as { n: number }).n;
	}

	/** Idempotent on platform_message_id: a second insert of the same id returns the existing row. */
	recordInbound(input: {
		originKey: string;
		platformMessageId: string;
		textRef: string;
		identityText?: string; // duplicate-check text when `textRef` wraps the message (closed-lane prefix)
		threadRef?: string;
		/** Set only for a peer bot's row (taints the origin: see `originHasPeerInbound`). */
		peerUserId?: string | null;
		/** A `jabbu-pocket inject` row (`InboundRow.injected`). */
		injected?: boolean;
	}): {
		inserted: boolean;
		row: InboundRow;
		/** The id was already recorded with other content (a duplicate either way: the first row stays). */
		conflict: boolean;
	} {
		const origin = this.requireOrigin(input.originKey);
		const text = this.redact(input.textRef);
		const inserted = this.db
			.query(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, created_at, thread_ref, peer_user_id, injected) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(platform_message_id) DO NOTHING RETURNING *",
			)
			.get(
				input.platformMessageId,
				input.originKey,
				origin.epoch,
				text,
				this.clock.now(),
				input.threadRef ?? input.platformMessageId,
				input.peerUserId ?? null,
				input.injected === true ? 1 : 0,
			) as InboundSql | null;
		if (inserted !== null) return { inserted: true, row: toInbound(inserted), conflict: false };
		const row = this.requireInbound(input.platformMessageId);
		const diff = inboundDifference(row, input, this.redact(input.identityText ?? input.textRef));
		if (diff === undefined) return { inserted: false, row, conflict: false };
		this.db
			.query("INSERT INTO inbound_conflicts (platform_message_id, origin_key, created_at) VALUES (?, ?, ?)")
			.run(input.platformMessageId, input.originKey, this.clock.now());
		try {
			this.hooks.onInboundConflict?.({
				platformMessageId: input.platformMessageId,
				originKey: input.originKey,
				...diff,
			});
		} catch {
			// observer only; the duplicate is already recorded
		}
		return { inserted: false, row, conflict: true };
	}

	getInbound(platformMessageId: string): InboundRow | undefined {
		return this.#row("SELECT * FROM inbound WHERE platform_message_id = ?", toInbound, platformMessageId);
	}

	/**
	 * Inbound rows in arrival order. Each filter combination has its own fixed SQL: an `(? IS NULL OR …)` predicate
	 * cannot use an index (the 15-second pending sweep would scan the table). With `limit`: newest owner rows after `after`.
	 */
	listInbound(filter: { originKey?: string; state?: InboundState; after?: number; limit?: number } = {}): InboundRow[] {
		const { originKey, state, after, limit } = filter;
		if (originKey !== undefined && limit !== undefined)
			return this.selectRows(OWNER_SAID_SQL, toInbound, originKey, after ?? Number.MIN_SAFE_INTEGER, limit);
		const raw = (
			originKey !== undefined && state !== undefined
				? this.db.query("SELECT * FROM inbound WHERE origin_key = ? AND state = ?").all(originKey, state)
				: originKey !== undefined
					? this.db.query("SELECT * FROM inbound WHERE origin_key = ?").all(originKey)
					: state !== undefined
						? this.db.query("SELECT * FROM inbound WHERE state = ?").all(state)
						: this.db.query("SELECT * FROM inbound").all()
		) as Array<InboundSql & { inbound_id: number }>;
		if (raw.length > 1) raw.sort((a, b) => a.inbound_id - b.inbound_id);
		return raw.map(toInbound);
	}

	/** Per-state inbound row counts (`GROUP BY`, `sending` counted as dispatched); /status counts without loading rows. */
	countInboundByState(): Partial<Record<InboundState, number>> {
		const counts: Partial<Record<InboundState, number>> = {};
		for (const row of this.db.query(INBOUND_COUNT_SQL).all() as Array<{ state: InboundState; n: number }>)
			counts[row.state] = row.n;
		return counts;
	}

	/** Owner rows only (no peer-bot or injected rows): the upgrade seed's "has this home talked" check. */
	countOwnerInbound(): number {
		return (this.db.query(OWNER_INBOUND_COUNT_SQL).get() as { n: number }).n;
	}

	listInboundOriginsWithEpoch(): Array<{ originKey: string; epoch: number }> {
		return listInboundOriginsWithEpoch(this.db);
	}
	failedTurnNoticesSince(since: number): Array<string | null> {
		return listFailedTurnNoticesSince(this.db, since);
	}
	inboundFailuresSince(since: number): Record<string, number> {
		return countInboundFailuresSince(this.db, since);
	}

	/** pending|sending -> dispatched, with the leafId cursor taken just before the send; the caller's claim owns the row. */
	markDispatched(platformMessageId: string, input: DispatchInput): InboundRow {
		assertInboundTransition(this.requireInbound(platformMessageId).state, "dispatched");
		markRowDispatched(this.db, platformMessageId, input, this.clock.now());
		return this.requireInbound(platformMessageId);
	}

	/** The drain's claim before a prompt or steer (pending -> sending) and a command path's (pending -> dispatched). */
	claimSending(platformMessageId: string, entryCursor: string | null): InboundRow | undefined {
		return claimPendingSending(this.db, platformMessageId, entryCursor);
	}
	claimDispatched(platformMessageId: string, input: DispatchInput): InboundRow | undefined {
		return claimPendingDispatched(this.db, platformMessageId, input, this.clock.now());
	}

	/** Every `sending` row (of one origin, or all) -> uncertain: a send that never got its outcome is never repeated. */
	parkSending(originKey?: string): InboundRow[] {
		const rows = this.listInbound({ originKey, state: "sending" });
		return rows.map((row) => this.markUncertain(row.platformMessageId, "send_interrupted"));
	}

	/** pending|sending -> uncertain: the input may already have reached the omp child, so nothing replays it until the owner decides. */
	markUncertain(platformMessageId: string, reason: UncertainReason): InboundRow {
		assertInboundTransition(this.requireInbound(platformMessageId).state, "uncertain");
		this.db
			.query(
				"UPDATE inbound SET state = 'uncertain', uncertain_reason = ?, uncertain_at = ? WHERE platform_message_id = ?",
			)
			.run(reason, this.clock.now(), platformMessageId);
		return this.requireInbound(platformMessageId);
	}

	/** uncertain -> pending: the owner's explicit retry; the next drain sends it from scratch. */
	retryUncertain(platformMessageId: string): InboundRow {
		return this.backToPending(platformMessageId, "uncertain");
	}

	/** sending -> pending: the omp child certainly never got the input (`not_started`), so it may be sent again. */
	releaseSending(platformMessageId: string): InboundRow {
		return this.backToPending(platformMessageId, "sending");
	}

	/**
	 * sending -> pending at boot: the session file proved the input never reached the child. The guard and the resend
	 * marker are one conditional statement (`state = 'sending' AND uncertain_reason IS NULL`), so two writers cannot
	 * both resend and a row whose one resend is spent is refused.
	 */
	resendSending(platformMessageId: string): InboundRow {
		const result = this.db
			.query(
				"UPDATE inbound SET state = 'pending', uncertain_reason = 'boot_resend', uncertain_at = ? WHERE platform_message_id = ? AND state = 'sending' AND uncertain_reason IS NULL",
			)
			.run(this.clock.now(), platformMessageId);
		if (result.changes === 0) {
			const row = this.requireInbound(platformMessageId);
			throw new StoreError(
				"invalid_transition",
				`inbound ${row.state} -> pending (expected sending without a spent resend)`,
			);
		}
		return this.requireInbound(platformMessageId);
	}

	private backToPending(platformMessageId: string, from: "uncertain" | "sending"): InboundRow {
		const { state } = this.requireInbound(platformMessageId);
		if (state !== from) throw new StoreError("invalid_transition", `inbound ${state} -> pending (expected ${from})`);
		assertInboundTransition(state, "pending");
		this.db.query("UPDATE inbound SET state = 'pending' WHERE platform_message_id = ?").run(platformMessageId);
		return this.requireInbound(platformMessageId);
	}

	/** pending|dispatched|uncertain -> discarded. With `opRef` the row is re-linked to that op (see `newEpoch`). */
	discard(platformMessageId: string, opRef?: string): InboundRow {
		assertInboundTransition(this.requireInbound(platformMessageId).state, "discarded");
		this.db
			.query("UPDATE inbound SET state = 'discarded', op_ref = COALESCE(?, op_ref) WHERE platform_message_id = ?")
			.run(opRef ?? null, platformMessageId);
		return this.requireInbound(platformMessageId);
	}

	/** The op's running turn just emitted an omp event: stamps every still-dispatched row of it (steered rows too). */
	touchDispatched(originKey: string, opRef: string): void {
		this.db
			.query("UPDATE inbound SET last_event_at = ? WHERE origin_key = ? AND op_ref = ? AND state = 'dispatched'")
			.run(this.clock.now(), originKey, opRef);
	}

	/** Distinct threads of every inbound row that belongs to the op (the whole steered batch, not only the lead). */
	threadsOfOp(originKey: string, opRef: string): string[] {
		const rows = this.db
			.query("SELECT DISTINCT thread_ref FROM inbound WHERE origin_key = ? AND op_ref = ? ORDER BY thread_ref")
			.all(originKey, opRef) as Array<{ thread_ref: string }>;
		return rows.map((row) => row.thread_ref);
	}

	/**
	 * Earliest inbound row of a thread other than the given message — normally the thread root, which was
	 * dispatched to the parent channel's origin and is therefore invisible to the thread-reply session.
	 */
	getThreadRootInbound(threadRef: string, excludeMessageId: string): InboundRow | undefined {
		return this.#row(
			"SELECT * FROM inbound WHERE thread_ref = ? AND platform_message_id != ? AND state <> 'discarded' AND peer_user_id IS NULL ORDER BY inbound_id LIMIT 1",
			toInbound,
			threadRef,
			excludeMessageId,
		);
	}

	/**
	 * Durations (ms) of answered turns of the last 30 days, newest first, at most 200: the turn's first answer part
	 * minus its earliest dispatch, one sample per turn however many messages were steered into it. Turns of
	 * `originKey` only, or of every chat origin when it is omitted (monitor and lane turns never count).
	 */
	turnDurationSamples(originKey?: string): number[] {
		const scope =
			originKey === undefined
				? `(${CHAT_ORIGIN_PREFIXES.map((_, i) => `i.origin_key LIKE $p${i}`).join(" OR ")})`
				: "i.origin_key = $origin";
		const rows = this.db
			.query(
				`SELECT d.created_at - MIN(i.dispatched_at) AS ms
				 FROM inbound i JOIN deliveries d ON d.origin_key = i.origin_key AND d.op_ref = i.op_ref AND d.part = 0
				 WHERE i.state = 'answered' AND i.dispatched_at >= $since AND ${scope}
				 GROUP BY i.origin_key, i.op_ref
				 ORDER BY MIN(i.dispatched_at) DESC LIMIT $limit`,
			)
			.all({
				...(originKey === undefined
					? Object.fromEntries(CHAT_ORIGIN_PREFIXES.map((prefix, i) => [`$p${i}`, prefix]))
					: { $origin: originKey }),
				$since: this.clock.now() - TURN_SAMPLE_WINDOW_MS,
				$limit: TURN_SAMPLE_LIMIT,
			}) as Array<{ ms: number }>;
		return rows.map((row) => row.ms);
	}

	/**
	 * Recall candidates of one conversation space (its platform read from the id), newest first: owner messages and confirmed first-part bot
	 * answers (never a peer bot turn's answer, matched via its inbound row's op_ref) of the last 90 days whose origin AND thread both belong to `channel` (a DM origin's steer pointer into
	 * a channel thread is excluded by the origin test), other than the `excludeThreadRef` thread and top-level posts.
	 * Chat commands, command answers, failure notices and steer pointers are dropped after the query. Thread origins are a key range and `+state` keeps `deliveries_state_next` out, so both sides read by origin_key.
	 */
	listRecallCandidates(channel: string, excludeThreadRef: string, limit: number): RecallCandidate[] {
		const platform = platformOfConversationId(channel);
		if (platform === undefined) return [];
		const chEsc = channel.replace(/[\\%_]/g, (c) => `\\${c}`);
		const scope = `(origin_key = $dm OR origin_key = $chKey OR (origin_key >= $threadsFrom AND origin_key < $threadsTo))
			AND thread_ref LIKE $chEsc || ':%' ESCAPE '\\' AND thread_ref <> $ch || ':-' AND thread_ref <> $exclude
			AND created_at >= $since`;
		const rows = this.db
			.query(
				`SELECT 'inbound' AS kind, origin_key AS originKey, thread_ref AS threadRef, created_at AS createdAt, substr(text_ref, 1, 1200) AS text, op_ref AS opRef
				 FROM inbound WHERE ${scope} AND state <> 'discarded' AND peer_user_id IS NULL
				 UNION ALL
				 SELECT 'delivery' AS kind, origin_key AS originKey, thread_ref AS threadRef, created_at AS createdAt, substr(body, 1, 1200) AS text, op_ref AS opRef
				 FROM deliveries WHERE ${scope} AND +state = 'confirmed' AND part = 0 AND NOT EXISTS (SELECT 1 FROM inbound i2 WHERE i2.op_ref = deliveries.op_ref AND i2.thread_ref = deliveries.thread_ref AND i2.peer_user_id IS NOT NULL)
				 ORDER BY created_at DESC LIMIT $limit`,
			)
			.all({
				$dm: `${platform}/dm/${channel}`,
				$chKey: `${platform}/ch/${channel}`,
				$threadsFrom: `${platform}/ch/${channel}/t/`,
				$threadsTo: `${platform}/ch/${channel}/t0`,
				$ch: channel,
				$chEsc: chEsc,
				$exclude: excludeThreadRef,
				$since: this.clock.now() - RECALL_WINDOW_MS,
				$limit: limit,
			}) as Array<{
			kind: RecallCandidate["kind"];
			originKey: string;
			threadRef: string;
			createdAt: number;
			text: string;
			opRef: string | null;
		}>;
		return rows.filter((row) => !isRecallBookkeeping(row));
	}

	/**
	 * Distinct threads of the op's `discarded` rows — a `/queue-jabbu drop` target, re-linked to the command's op
	 * by `discard()`. The delivery carrying the op finishes these threads' ⏳ status as `🚫 취소됨` instead of ✅/⚠️.
	 */
	discardedThreadsOfOp(originKey: string, opRef: string): string[] {
		const rows = this.db
			.query(
				"SELECT DISTINCT thread_ref FROM inbound WHERE origin_key = ? AND op_ref = ? AND state = 'discarded' ORDER BY thread_ref",
			)
			.all(originKey, opRef) as Array<{ thread_ref: string }>;
		return rows.map((row) => row.thread_ref);
	}

	/**
	 * Conversations with an inbound message since `since`, each with the thread of its newest message (newest
	 * first, at most `limit`) — the restart notice targets. Monitor origins never take inbound from people.
	 */
	recentConversations(since: number, limit: number): Array<{ originKey: string; threadRef: string }> {
		const rows = this.db
			.query(
				`SELECT i.origin_key, i.thread_ref FROM inbound i
				 JOIN (SELECT origin_key, MAX(inbound_id) AS last FROM inbound WHERE created_at >= ? AND thread_ref IS NOT NULL
				       AND origin_key NOT LIKE 'monitor/%' GROUP BY origin_key) r ON r.last = i.inbound_id
				 ORDER BY i.inbound_id DESC LIMIT ?`,
			)
			.all(since, limit) as Array<{ origin_key: string; thread_ref: string }>;
		return rows.map((row) => ({ originKey: row.origin_key, threadRef: row.thread_ref }));
	}

	/** Newest recorded thread of an origin (its current conversation); where a file upload lands by default. */
	latestInboundThread(originKey: string): string | undefined {
		const row = this.db
			.query("SELECT thread_ref FROM inbound WHERE origin_key = ? ORDER BY inbound_id DESC LIMIT 1")
			.get(originKey) as { thread_ref: string } | undefined;
		return row?.thread_ref;
	}

	/** Newest inbound row of an origin, without loading its whole history (rotation context reads only the latest). */
	lastInbound(originKey: string): InboundRow | undefined {
		const row = this.db
			.query("SELECT * FROM inbound WHERE origin_key = ? ORDER BY inbound_id DESC LIMIT 1")
			.get(originKey) as InboundSql | null;
		return row ? toInbound(row) : undefined;
	}

	/**
	 * One transaction: every dispatched inbound row of the op becomes `answered` and the delivery rows are created.
	 * Any throw in between rolls both back. Re-recording the same (origin, op_ref, part) is a no-op. `answer` is the
	 * turn's whole answer when `parts` leave out what interim deliveries already sent: the log-channel copy and the
	 * steered-thread pointers are judged on it (default: `parts`). A [TASK] origin's turn makes no delivery.
	 */
	recordAnswer(input: {
		originKey: string;
		opRef: string;
		threadRef: string;
		parts: readonly string[];
		answer?: string;
	}): DeliveryRow[] {
		if (input.parts.length === 0) throw new StoreError("invalid_argument", "recordAnswer needs at least one part");
		if (input.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return this.recordMonitorAnswer(input);
		return this.db.transaction(() => {
			const steered = this.steeredThreads(input);
			this.closeDispatched(input.originKey, input.opRef, "answered");
			this.hooks.afterInboundAnswered?.();
			const task = isTaskOrigin(input.originKey);
			if (!task) this.deliveryConflicts.checkParts(input.originKey, input.opRef, input.parts.length);
			const rows = task ? [] : input.parts.map((b, part) => this.insertDelivery(input, part, b));
			this.notifySteeredThreads(input, steered, input.answer ?? input.parts.join("\n"));
			this.copyCompletion(input, input.answer ?? input.parts.join("\n"));
			return rows;
		})();
	}

	/**
	 * A text a still-running turn sends right away (a finished answer, a note next to `wait`): one delivery under
	 * `<opRef>:interim:<index>`. Inbound rows stay `dispatched`, and no log-channel copy or steered-thread pointer is
	 * made — the turn end does those. Re-recording the same index is a no-op.
	 */
	recordInterim(input: {
		originKey: string;
		opRef: string;
		threadRef: string;
		index: number;
		body: string;
	}): DeliveryRow {
		return this.insertDelivery({ ...input, opRef: `${input.opRef}${INTERIM_INFIX}${input.index}` }, 0, input.body);
	}

	/** Bodies of the op's interim deliveries in the order they were recorded (stored, so redacted). */
	interimBodies(originKey: string, opRef: string): string[] {
		const prefix = `${opRef}${INTERIM_INFIX}`;
		// "Starts with prefix" as a range the (origin_key, op_ref, part) key can seek: the infix ends in ASCII ':', so
		// bumping that last character gives the first string past every one carrying the prefix.
		const end = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
		const rows = this.db
			.query("SELECT body FROM deliveries WHERE origin_key = ? AND op_ref >= ? AND op_ref < ? ORDER BY delivery_id")
			.all(originKey, prefix, end) as Array<{ body: string }>;
		return rows.map((row) => row.body);
	}

	/**
	 * Other threads of a chat turn's still-dispatched rows: messages steered into a turn another thread started. Read
	 * before the rows close, so a replayed answer (rows already answered) finds none and notifies nothing twice.
	 * Discord channel-body origins (`discord/ch/<C>`, e.g. `inlineReplyChannels`) answer in the same channel body, so
	 * differing `thread_ref`s are inline replies in one channel rather than separate threads and get no pointer.
	 */
	private steeredThreads(input: { originKey: string; opRef: string; threadRef: string }): string[] {
		if (chatPlatformOf(input.originKey) === undefined) return [];
		const origin = parseChatOrigin(input.originKey);
		if (origin?.platform === "discord" && origin.kind === "ch" && origin.threadId === undefined) return [];
		const rows = this.db
			.query(
				"SELECT DISTINCT thread_ref FROM inbound WHERE origin_key = ? AND op_ref = ? AND state = 'dispatched' AND thread_ref != ? ORDER BY thread_ref",
			)
			.all(input.originKey, input.opRef, input.threadRef) as Array<{ thread_ref: string }>;
		return rows.map((row) => row.thread_ref);
	}

	/**
	 * One pointer per steered thread: the answer (or failure notice) went to the turn's thread, so the other thread
	 * gets its first line and a `{{thread-link:…}}` the adapter turns into a permalink. Op ref `<opRef>:steer:<n>`.
	 */
	private notifySteeredThreads(
		input: { originKey: string; opRef: string; threadRef: string },
		threads: readonly string[],
		body: string,
	): void {
		if (threads.length === 0) return;
		const link = threadLink(parseThreadRef(input.threadRef));
		const quoted = stripToolCallMarkup(body);
		threads.forEach((threadRef, n) => {
			this.insertDelivery(
				{ originKey: input.originKey, opRef: `${input.opRef}${STEER_NOTICE_SUFFIX}${n}`, threadRef },
				0,
				`${STEER_NOTICE_HEAD}\n> ${cutCodePointSafe((quoted.split("\n").find((line) => line.trim() !== "") ?? "").trim(), 200)}${link}`,
			);
		});
	}

	/**
	 * The single choke point where chat answers become deliveries also writes the log-channel copy of a completion
	 * report: a Discord chat or work-lane answer (never commands) whose first non-empty line starts with
	 * `✅ 완료`. It goes to the #log channel of the answer's own platform (a lane: its thread's), never another
	 * platform's. The copy is one delivery on `<logChannel>:-` under `<opRef>:log-copy`, so a replayed answer inserts
	 * nothing new.
	 */
	private copyCompletion(input: { originKey: string; opRef: string; threadRef: string }, body: string): void {
		if (COMMAND_OP_REF.test(input.opRef)) return;
		const lane = input.originKey.startsWith(LANE_ORIGIN_PREFIX);
		const platform = lane ? platformOfThreadRef(input.threadRef) : chatPlatformOf(input.originKey);
		const logChannel = platform === "discord" ? this.logChannels.discord : undefined;
		if (logChannel === undefined) return;
		const first = body.split("\n").find((line) => line.trim() !== "");
		if (first === undefined || !COMPLETION_MARKER.test(first.trim())) return;
		const requested = parseThreadRef(input.threadRef);
		const channel = requested?.channel ?? "";
		const where = lane
			? `작업 레인 ${input.originKey.slice(LANE_ORIGIN_PREFIX.length)}`
			: parseChatOrigin(input.originKey)?.kind === "dm"
				? "DM"
				: `<#${channel}>`;
		const link = threadLink(requested);
		this.insertDelivery(
			{
				originKey: input.originKey,
				opRef: `${input.opRef}${LOG_COPY_SUFFIX}`,
				threadRef: threadRefOf(logChannel, TOP_LEVEL_TS),
			},
			0,
			`📒 완료 보고 사본 · ${where}${link}\n${body}`,
		);
	}

	/**
	 * One transaction: dispatched inbound of the op -> `failed_notified` plus a single notice delivery (part 0).
	 * A monitor origin has no notice: the event retries with backoff, and only the final failure notifies the owner,
	 * so this returns `undefined` for it until then.
	 */
	recordTurnFailure(input: FailureInput, reason?: string): DeliveryRow | undefined {
		if (input.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return this.recordMonitorFailure(input, reason);
		return this.db.transaction(() => {
			const steered = this.steeredThreads(input);
			this.closeDispatched(input.originKey, input.opRef, "failed_notified", reason);
			const row = isTaskOrigin(input.originKey) ? undefined : this.insertDelivery(input, 0, input.notice);
			this.notifySteeredThreads(input, steered, input.notice);
			return row;
		})();
	}

	/**
	 * One transaction: the resume row of a turn a planned restart cut (`pending`, in the same thread, with the cut
	 * row's `peerUserId` and `injected` so it is held and answers cards exactly like it; idempotent on its
	 * `platformMessageId`) and the cut turn closed like `recordTurnFailure` with `notice`.
	 */
	recordContinuation(input: {
		originKey: string;
		opRef: string;
		threadRef: string;
		notice: string;
		platformMessageId: string;
		textRef: string;
		/** The cut row's. */
		peerUserId: string | null;
		injected: boolean;
	}): { inserted: boolean } {
		return this.db.transaction(() => {
			// recordInbound reads only the resume-row fields of this input (opRef/notice are for the failure below).
			const { inserted } = this.recordInbound(input);
			this.recordTurnFailure(input, "restart_continued");
			return { inserted };
		})();
	}

	// ---- monitors ----

	/**
	 * The owner's live DM origin key on `platform` (`<platform>/dm/<id>`), newest by updated_at — undefined before the
	 * owner ever DM'd there.
	 */
	ownerDmOrigin(platform: ChatPlatform): string | undefined {
		const row = this.db
			.query("SELECT origin_key FROM origins WHERE origin_key LIKE ? ORDER BY updated_at DESC LIMIT 1")
			.get(`${platform}/dm/%`) as { origin_key: string } | null;
		return row?.origin_key;
	}

	/** `!home`: the conversation owner notices go to from now on, ahead of every fallback of `ownerHome()`. */
	setOwnerHome(home: OwnerHome): void {
		this.db
			.query(
				`INSERT INTO owner_home (id, platform, conversation_id, set_at) VALUES (1, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET platform = excluded.platform, conversation_id = excluded.conversation_id,
				 set_at = excluded.set_at`,
			)
			.run(home.platform, home.conversationId, this.clock.now());
	}

	/**
	 * Where daemon-level owner notices and channel-less monitor reports go: ① the home registered with `!home`, ② the
	 * owner's newest 1:1 conversation on any platform, ③ the conversation the owner last wrote in. `undefined` before
	 * any of them exists (a fresh install whose owner has not written yet): callers warn and never post to an empty id.
	 */
	ownerHome(): OwnerHome | undefined {
		const registered = this.db.query("SELECT platform, conversation_id FROM owner_home WHERE id = 1").get() as {
			platform: string;
			conversation_id: string;
		} | null;
		if (registered !== null) {
			const ref = parseChatOrigin(`${registered.platform}/ch/${registered.conversation_id}`);
			if (ref !== undefined) return { platform: ref.platform, conversationId: ref.conversationId };
		}
		const dms = this.db
			.query("SELECT origin_key FROM origins WHERE origin_key LIKE '%/dm/%' ORDER BY updated_at DESC")
			.all() as Array<{ origin_key: string }>;
		for (const { origin_key } of dms) {
			const ref = parseChatOrigin(origin_key);
			if (ref?.kind === "dm") return { platform: ref.platform, conversationId: ref.conversationId };
		}
		// Owner rows only (a peer bot's request carries its user id); monitor and lane origins are not conversations.
		const spoken = this.db
			.query(
				`SELECT origin_key FROM inbound WHERE peer_user_id IS NULL AND (origin_key LIKE 'discord/%' OR origin_key LIKE 'web/%')
				 ORDER BY inbound_id DESC LIMIT 50`,
			)
			.all() as Array<{ origin_key: string }>;
		for (const { origin_key } of spoken) {
			const ref = parseChatOrigin(origin_key);
			if (ref !== undefined) return { platform: ref.platform, conversationId: ref.conversationId };
		}
		return undefined;
	}

	/** Top-level thread ref in `ownerHome()`; `undefined` (and the unroutable hook) when there is none. */
	private ownerTopLevelThreadRef(input: { originKey: string; opRef: string }): string | undefined {
		const home = this.ownerHome();
		if (home !== undefined) return threadRefOf(home.conversationId, TOP_LEVEL_TS);
		this.hooks.onOwnerNoticeUnroutable?.(input);
		return undefined;
	}

	/** Top-level thread ref of an owner alert: the Discord alert channel when set, else `ownerTopLevelThreadRef`. */
	private ownerAlertThreadRef(input: { originKey: string; opRef: string }): string | undefined {
		const alert = this.alertChannels.discord;
		return alert === undefined ? this.ownerTopLevelThreadRef(input) : threadRefOf(alert, TOP_LEVEL_TS);
	}

	/** Monitor event ids of the dispatched inbound rows of an op (message ids are `monitor:<id>:<event>:<attempt>`). */
	private monitorEventsOfOp(originKey: string, opRef: string): number[] {
		const rows = this.db
			.query("SELECT platform_message_id FROM inbound WHERE origin_key = ? AND op_ref = ? AND state = 'dispatched'")
			.all(originKey, opRef) as Array<{ platform_message_id: string }>;
		return rows.flatMap((row) => {
			const match = /^monitor:[^:]+:(\d+):\d+$/.exec(row.platform_message_id);
			return match?.[1] === undefined ? [] : [Number(match[1])];
		});
	}

	private recordMonitorAnswer(input: { originKey: string; opRef: string; parts: readonly string[] }): DeliveryRow[] {
		return this.db.transaction(() => {
			const eventIds = this.monitorEventsOfOp(input.originKey, input.opRef);
			this.closeDispatched(input.originKey, input.opRef, "answered");
			this.hooks.afterInboundAnswered?.();
			const text = input.parts.join("\n");
			const delivered: DeliveryRow[] = [];
			for (const [part, eventId] of eventIds.entries()) {
				if (text.trim() === EMPTY_ANSWER) {
					this.failMonitorEvent(eventId, "[turn failed] empty_answer");
					continue;
				}
				const settled = this.settlement.settleAnswered(eventId, text);
				if (settled === undefined) continue;
				// A monitor that ran to a normal answer is healthy: its check-error streak ends and its open incidents resolve.
				this.settlement.clearCheckError(settled.event.monitorId);
				this.settlement.resolveMonitorIncidents(settled.event.monitorId);
				const monitor = this.settlement.getMonitor(settled.event.monitorId);
				if (!settled.report) {
					// Every settled event of a copy-channel monitor also lands there once, whether or not it was reported.
					const copy = `⏰ ${settled.monitorName}\n${withoutMarkerLines(text) || "알릴 내용 없음"}`;
					this.insertMonitorCopy({ ...input, eventId }, part, monitor, copy);
					continue;
				}
				const report = this.postMonitorReport(input, part, eventId, settled.monitorName, monitor, text);
				if (report !== undefined) delivered.push(report);
			}
			return delivered;
		})();
	}

	/**
	 * Settles one waiting event of a `verbatim` monitor in one transaction, without a turn or an inbound row: its stored
	 * payload is the answer and is posted exactly like a turn's report; an empty payload ends as `no_report` with no
	 * post and no copy. With `output` (a cron command's stdout, see `MonitorLedger.settleVerbatim`) that is the answer.
	 * Returns false when the event was not waiting to run.
	 */
	deliverMonitorVerbatim(eventId: number, opRef: string, output?: string): boolean {
		return this.db.transaction((): boolean => {
			const settled = this.settlement.settleVerbatim(eventId, opRef, output);
			if (settled === undefined) return false;
			this.settlement.resolveMonitorIncidents(settled.event.monitorId);
			if (!settled.report) return true;
			const monitor = this.settlement.getMonitor(settled.event.monitorId);
			const input = { originKey: monitorOrigin(settled.event.monitorId), opRef };
			this.postMonitorReport(input, 0, eventId, settled.monitorName, monitor, settled.event.answer ?? "");
			return true;
		})();
	}

	/**
	 * The report of one settled monitor event, shared by the turn and verbatim paths: `⏰ <name>\n<text>` at the top
	 * level of the monitor's channel (the owner DM when it has none), linked to the event, plus its copy.
	 */
	private postMonitorReport(
		input: { originKey: string; opRef: string },
		part: number,
		eventId: number,
		monitorName: string,
		monitor: MonitorChannels | undefined,
		text: string,
	): DeliveryRow | undefined {
		const channel = monitor?.channel;
		const body = `⏰ ${monitorName}\n${text}`;
		// The scheduler holds channel-less events while there is no owner home, so this is only a home lost meanwhile.
		const threadRef = channel ? threadRefOf(channel, TOP_LEVEL_TS) : this.ownerTopLevelThreadRef(input);
		const row =
			threadRef === undefined
				? undefined
				: this.insertDelivery({ originKey: input.originKey, opRef: input.opRef, threadRef }, part, body);
		if (row === undefined) this.failMonitorEvent(eventId, "[report failed] no owner home");
		else this.settlement.attachDelivery(eventId, row.deliveryId);
		this.insertMonitorCopy({ ...input, eventId }, part, monitor, body);
		return row;
	}

	/** A top-level copy (`monitor-copy:<eventId>`) of a settled monitor event in the monitor's copy channel, if it has one.
	 * Keyed by the event, not the attempt: a retry re-settles under a new opRef, so an attempt-keyed copy would re-post. */
	private insertMonitorCopy(
		input: { originKey: string; opRef: string; eventId: number },
		part: number,
		monitor: MonitorChannels | undefined,
		body: string,
	): void {
		if (!monitor?.copyChannel) return;
		this.insertDelivery(
			{
				originKey: input.originKey,
				opRef: `monitor-copy:${input.eventId}`,
				threadRef: threadRefOf(monitor.copyChannel, TOP_LEVEL_TS),
			},
			part,
			body,
		);
	}

	private recordMonitorFailure(input: FailureInput, reason?: string): DeliveryRow | undefined {
		return this.db.transaction(() => {
			const eventIds = this.monitorEventsOfOp(input.originKey, input.opRef);
			this.closeDispatched(input.originKey, input.opRef, "failed_notified", reason);
			let notice: DeliveryRow | undefined;
			for (const eventId of eventIds) notice = this.failMonitorEvent(eventId, input.notice) ?? notice;
			return notice;
		})();
	}

	/** The pending notice on `threadRef` for the same normalized error (its op ref carries `:<aggregateKey>`), still inside the aggregation window — unless `alreadyFolded` says this monitor is already in it. */
	private pendingAggregateNotice(
		threadRef: string,
		prefix: string,
		aggregateKey: string,
		alreadyFolded: (row: DeliveryRow) => boolean,
	): DeliveryRow | undefined {
		const now = this.clock.now();
		const rows = this.db.query(PENDING_AGGREGATE_SQL).all(threadRef, `${prefix}%:${aggregateKey}%`) as DeliverySql[];
		return rows.map(toDelivery).find((r) => now - r.createdAt <= MONITOR_NOTICE_AGGREGATE_MS && !alreadyFolded(r));
	}

	/** Folds one more monitor into a pending aggregated notice (its name joins the first line, the op ref gains the fold segment so an expiry re-arms it); undefined when the notice left `pending` meanwhile. */
	private foldIntoNotice(row: DeliveryRow, monitorName: string, foldSegment: string): DeliveryRow | undefined {
		const match = / · 영향받은 모니터 (\d+)개$/.exec(row.body);
		const count = (match === null ? 1 : Number(match[1])) + 1;
		const body = row.body.replace(/^⏰ ([^\n]*)/, `⏰ $1, ${monitorName}`).replace(/ · 영향받은 모니터 \d+개$/, "");
		const changed = this.db
			.query("UPDATE deliveries SET body = ?, op_ref = ? WHERE delivery_id = ? AND state = 'pending'")
			.run(this.redact(`${body} · 영향받은 모니터 ${count}개`), `${row.opRef}${foldSegment}`, row.deliveryId).changes;
		return changed === 1 ? this.requireDelivery(row.deliveryId) : undefined;
	}

	/**
	 * Counts one failed attempt; the final failure (retries spent, or the first one with `retry: false`) posts a single
	 * notice to the owner DM.
	 */
	failMonitorEvent(eventId: number, error: string, options: { retry?: boolean } = {}): DeliveryRow | undefined {
		return this.db.transaction(() => {
			const settled = this.settlement.settleFailed(eventId, error, options);
			if (!settled?.terminal) return undefined;
			// Without an owner destination the incident is not consumed: a later failure must still alert.
			const incidentError = settled.event.error ?? error;
			const aggregateKey = incidentSignature(MONITOR_AGGREGATE_KEY, incidentError);
			const opRef = `${MONITOR_NOTICE_OP_PREFIX}${eventId}:${aggregateKey}`;
			const target = { originKey: monitorOrigin(settled.event.monitorId), opRef };
			const threadRef = this.ownerAlertThreadRef(target);
			if (threadRef === undefined) return undefined;
			// Same monitor + same normalized error inside the repeat window stays quiet. The incident is counted under
			// the error as the event stores it, so this notice (`monitor-notice:<event>`) can name it back on expiry.
			const incident = this.settlement.recordMonitorIncident(settled.event.monitorId, incidentError, this.clock.now());
			if (!incident.notify) return undefined;
			const reason = error.replace(/^\[(?:turn|command) failed\]\s*/, "").replace(/\s+—.*$/, "");
			const repeat = incident.count > 1 ? ` · 반복 ${incident.count}회차` : "";
			// Another monitor already alerting on this error folds in: one notice names every affected monitor.
			// The first monitor is the notice's origin; folded ones are named in its op ref.
			const monitorId = settled.event.monitorId;
			const alreadyFolded = (row: DeliveryRow): boolean =>
				row.originKey === monitorOrigin(monitorId) ||
				row.opRef.slice(MONITOR_NOTICE_OP_PREFIX.length).split(":").includes(monitorId);
			const pending = this.pendingAggregateNotice(threadRef, MONITOR_NOTICE_OP_PREFIX, aggregateKey, alreadyFolded);
			if (pending !== undefined) {
				const folded = this.foldIntoNotice(pending, settled.monitorName, `:${eventId}:${settled.event.monitorId}`);
				if (folded !== undefined) return folded;
			}
			return this.insertDelivery(
				{ ...target, threadRef },
				0,
				`⏰ ${settled.monitorName}\n⚠️ 모니터 실행이 ${settled.event.attempts}번 실패해 재시도를 멈췄습니다 (failed_no_retry${repeat}): ${reason}`,
			);
		})();
	}

	/** Reports a check-error alert that has no owner destination; always false so `canAlert` can chain it. */
	private noteUnroutableCheckError(monitorId: string): false {
		this.hooks.onOwnerNoticeUnroutable?.({
			originKey: monitorOrigin(monitorId),
			opRef: `monitor-check-error:${this.clock.now()}`,
		});
		return false;
	}

	/** A script check or watch that keeps failing: one notice at the top of the owner home, like a failed_no_retry one. */
	private postCheckErrorNotice(alert: CheckErrorAlert): void {
		// The op ref carries the incident's signature (its expiry resolves that incident) and the error's aggregate
		// key, so a second monitor failing on the same error folds into this notice while it is still pending.
		const signature = incidentSignature(alert.monitorId, `check_error: ${alert.error}`);
		const aggregateKey = incidentSignature(MONITOR_AGGREGATE_KEY, `check_error: ${alert.error}`);
		const opRef = `${MONITOR_CHECK_ERROR_OP_PREFIX}${this.clock.now()}:${signature}:${aggregateKey}`;
		const target = { originKey: monitorOrigin(alert.monitorId), opRef };
		const threadRef = this.ownerAlertThreadRef(target);
		if (threadRef === undefined) return;
		const pending = this.pendingAggregateNotice(threadRef, MONITOR_CHECK_ERROR_OP_PREFIX, aggregateKey, (row) =>
			row.opRef.slice(MONITOR_CHECK_ERROR_OP_PREFIX.length).split(":").includes(signature),
		);
		const foldSegment = `:${alert.monitorId}:${signature}`;
		if (pending !== undefined && this.foldIntoNotice(pending, alert.monitorName, foldSegment) !== undefined) return;
		const repeat = alert.count > 1 ? ` · 반복 ${alert.count}회차` : "";
		this.insertDelivery(
			{ ...target, threadRef },
			0,
			`⏰ ${alert.monitorName}\n⚠️ 모니터 점검이 ${alert.streak}번 연속 실패했습니다${repeat}: ${alert.error}`,
		);
	}

	/**
	 * A notice delivery that expired never reached the owner, so the alert it carried is not spent: a terminal
	 * monitor failure re-arms its incident for the next failure, a check-error notice re-arms its streak, and a
	 * peer-silence notice moves its calls back to pending for the next sweep. Anything else expires silently, as
	 * before; a delivery expires exactly once, so this runs once per notice. The `ambiguous-notice:` case is left
	 * out on purpose: the held row stays visible through the `deliveries_ambiguous_stuck` gate and the owner can
	 * still list it, while re-notifying would need a new dedup scheme for its opRef.
	 */
	private rearmExpiredNotice(row: DeliveryRow): void {
		if (row.opRef.startsWith(MONITOR_NOTICE_OP_PREFIX)) {
			// The op ref lists every event the notice stands for at even segments (first, then folded, each followed
			// by its monitor id): each one's incident resolves. The monitor's other incidents stand.
			const parts = row.opRef.slice(MONITOR_NOTICE_OP_PREFIX.length).split(":");
			for (const [i, part] of parts.entries()) {
				if (i % 2 === 1) continue;
				const event = this.settlement.getEvent(Number(part));
				if (event !== undefined && event.error !== null)
					this.settlement.resolveMonitorIncidents(event.monitorId, incidentSignature(event.monitorId, event.error));
			}
		} else if (row.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX) && row.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
			const monitorId = row.originKey.slice(MONITOR_ORIGIN_PREFIX.length);
			// The streak lives in the ledger's table on this same connection, so it is re-armed here inside the
			// ledger's transaction: the streak and the incident resolve together, or neither does. The incident is the
			// one the op ref carries (a notice from before it carried one resolves them all, as it used to).
			// An aggregated notice re-arms every monitor it folded in: their (id, signature) pairs follow the
			// aggregate key in the op ref.
			const parts = row.opRef.slice(MONITOR_CHECK_ERROR_OP_PREFIX.length).split(":");
			const rearms: Array<[string, string]> = [[monitorId, parts[1] ?? ""]];
			for (let i = 3; i + 1 < parts.length; i += 2) rearms.push([parts[i] ?? "", parts[i + 1] ?? ""]);
			this.settlement.transaction(() => {
				for (const [id, signature] of rearms) {
					const rearmed = this.db
						.query("UPDATE monitors SET check_error_streak = ? WHERE id = ? AND check_error_streak >= ?")
						.run(CHECK_ERROR_ALERT_STREAK - 1, id, CHECK_ERROR_ALERT_STREAK).changes;
					if (rearmed > 0) this.settlement.resolveMonitorIncidents(id, signature);
				}
			});
		} else if (row.opRef.startsWith(PEER_SILENCE_OP_PREFIX)) {
			// The alert's first call names its group; a re-alert's `:<ms>` suffix is stripped back to it.
			const firstId = Number(row.opRef.slice(PEER_SILENCE_OP_PREFIX.length).split(":")[0]);
			this.db
				.query(
					"UPDATE peer_calls SET state = 'pending', settled_at = NULL WHERE state = 'alerted' AND (thread_ref, peer_user_id) IN (SELECT thread_ref, peer_user_id FROM peer_calls WHERE call_id = ?)",
				)
				.run(firstId);
		}
	}

	// ---- daily cost ledger (`costCap`, src/turn/cost-cap.ts) ----

	/** Adds one finished turn's priced cost to the day's row of its origin (`day` keyed in the bot's zone). */
	addDailyUsage(input: DailyUsageInput): void {
		this.db
			.query(
				`INSERT INTO usage_daily (day, origin_key, cost, calls) VALUES (?, ?, ?, ?)
				 ON CONFLICT(day, origin_key) DO UPDATE SET cost = cost + excluded.cost, calls = calls + excluded.calls`,
			)
			.run(input.day, input.originKey, input.cost, input.calls);
	}

	/**
	 * One transaction: the day's increment plus the charged-cursor move (`null` deletes it). Both roll back
	 * together, so a failed cursor write cannot leave a stale cursor behind a landed increment.
	 */
	chargeDailyUsage(input: DailyUsageInput, cursorKey: string, cursorValue: string | null): void {
		this.db.transaction(() => {
			this.addDailyUsage(input);
			if (cursorValue === null) this.deleteCursor(cursorKey);
			else this.setCursor(cursorKey, cursorValue);
		})();
	}

	/** The day's total cost, or the sum of its rows when `originKey` is given. */
	dailyCost(day: string, originKey?: string): number {
		const row = this.db
			.query("SELECT COALESCE(SUM(cost), 0) AS cost FROM usage_daily WHERE day = ? AND (? IS NULL OR origin_key = ?)")
			.get(day, originKey ?? null, originKey ?? null) as { cost: number } | null;
		return row?.cost ?? 0;
	}

	// ---- `ask` questions the deadline answered (src/safety/choice.ts) ----

	/** Records one `ask` question that closed unanswered and what omp's fallback picked for it. */
	addAutoChoice(input: AutoChoiceInput): void {
		this.db
			.query("INSERT INTO auto_choices (origin_key, thread_ref, question, chosen, created_at) VALUES (?, ?, ?, ?, ?)")
			.run(input.originKey ?? null, input.threadRef ?? null, input.question, input.chosen, input.createdAt);
	}

	// ---- alert incidents (owner-notice repeat suppression) ----

	/**
	 * Counts one occurrence of an alert condition and decides whether the owner should be told (see `store/incidents`);
	 * `standing` is the row's pre-call state, so a restarting daemon can rebuild "already alerted" from the ledger.
	 */
	recordAlertIncident(scope: string, sign: string, now: number, repeatMs = ALERT_INCIDENT_REPEAT_MS): AlertIncident {
		return countIncident(this.db, "alert_incidents", scope, sign, now, repeatMs);
	}

	/** Marks the scope's open incidents resolved, so the same condition re-alerts when it comes back. */
	resolveAlertIncidents(scope: string): void {
		resolveIncidents(this.db, "alert_incidents", scope, this.clock.now());
	}

	// ---- worker prompts (dashboard 마지막 지시) ----

	/**
	 * Records one prompt a worker took as a masked one-line preview, then keeps the agent's newest
	 * `WORKER_PROMPT_ROWS_KEPT` rows and drops every row older than `WORKER_PROMPT_KEEP_MS`.
	 */
	recordWorkerPrompt(input: WorkerPromptInput): void {
		const now = this.clock.now();
		const preview = previewLine(input.text, undefined, WORKER_PROMPT_PREVIEW_CHARS);
		this.db.transaction(() => {
			// `herdr_prompts` is a historical table name (D15): it holds the prompts of every worker runtime.
			this.db
				.query("INSERT INTO herdr_prompts (host, agent, kind, preview, origin_key, at) VALUES (?, ?, ?, ?, ?, ?)")
				.run(input.host ?? "", input.agent, input.kind, preview, input.originKey, now);
			this.db
				.query(
					"DELETE FROM herdr_prompts WHERE agent = ? AND id NOT IN (SELECT id FROM herdr_prompts WHERE agent = ? ORDER BY id DESC LIMIT ?)",
				)
				.run(input.agent, input.agent, WORKER_PROMPT_ROWS_KEPT);
			this.db.query("DELETE FROM herdr_prompts WHERE at < ?").run(now - WORKER_PROMPT_KEEP_MS);
		})();
	}

	// ---- wiki result notes ----

	/** The note's state: its draft JSON, `"sent"`, or `undefined` for a unit never seen. */
	wikiNoteState(sourceId: string): { state: "draft"; draft: string } | { state: "sent" } | undefined {
		const row = this.db.query("SELECT state, draft FROM wiki_notes WHERE source_id = ?").get(sourceId) as {
			state: "draft" | "sent";
			draft: string | null;
		} | null;
		if (row === null) return undefined;
		return row.state === "sent" ? { state: "sent" } : { state: "draft", draft: row.draft ?? "" };
	}

	/** Keeps (or replaces) the unit's draft; a unit already `sent` stays so. */
	saveWikiDraft(sourceId: string, draft: string): void {
		this.db
			.query(
				`INSERT INTO wiki_notes (source_id, state, draft, at) VALUES (?, 'draft', ?, ?)
				 ON CONFLICT(source_id) DO UPDATE SET draft = excluded.draft, at = excluded.at WHERE state = 'draft'`,
			)
			.run(sourceId, draft, this.clock.now());
	}

	/** Draft note source ids under a prefix. */
	listDraftWikiNotes(prefix: string): string[] {
		const q = this.db.query("SELECT source_id FROM wiki_notes WHERE state = 'draft' AND source_id LIKE ?");
		return (q.all(`${prefix}%`) as { source_id: string }[]).map((row) => row.source_id);
	}

	dropWikiDraft(sourceId: string): void {
		this.db.query("DELETE FROM wiki_notes WHERE source_id = ? AND state = 'draft'").run(sourceId);
	}

	markWikiNoteSent(sourceId: string): void {
		this.db
			.query(
				`INSERT INTO wiki_notes (source_id, state, draft, at) VALUES (?, 'sent', NULL, ?)
				 ON CONFLICT(source_id) DO UPDATE SET state = 'sent', draft = NULL, at = excluded.at`,
			)
			.run(sourceId, this.clock.now());
	}

	/** Records a committing turn once per repository (a turn is never recorded twice); `true` = a new row. */
	addWikiTurn(input: WikiTurnInput): boolean {
		return (
			this.db
				.query(
					`INSERT INTO wiki_turn_notes (origin_key, op_ref, repo, thread_ref, group_key, day, inbound, conclusion, commits_json, ended_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(origin_key, op_ref, repo) DO NOTHING`,
				)
				.run(
					input.originKey,
					input.opRef,
					input.repo,
					input.threadRef,
					input.groupKey,
					input.day,
					this.redact(input.inbound),
					this.redact(input.conclusion),
					JSON.stringify(input.commits),
					input.endedAt,
				).changes > 0
		);
	}
	/** Turns not yet part of a written note, oldest first. */
	listUnsentWikiTurns(): WikiTurnRow[] {
		return this.selectRows("SELECT * FROM wiki_turn_notes WHERE sent_at IS NULL ORDER BY ended_at, id", toWikiTurn);
	}
	markWikiTurnsSent(ids: readonly number[]): void {
		const mark = this.db.query("UPDATE wiki_turn_notes SET sent_at = ? WHERE id = ?");
		const now = this.clock.now();
		this.db.transaction(() => ids.forEach((id) => void mark.run(now, id)))();
	}

	/** Drops sent turn rows and `sent` notes older than `before`, and unsent rows that never went out for as long. Drafts are never dropped: the note is the only copy of the work. */
	pruneWikiNotes(before: number): void {
		this.db.query("DELETE FROM wiki_turn_notes WHERE COALESCE(sent_at, ended_at) < ?").run(before);
		this.db.query("DELETE FROM wiki_notes WHERE at < ? AND state = 'sent'").run(before);
	}

	/**
	 * What a turn was asked and how it ended: the first inbound of the op (`text_ref` is already redacted) and the
	 * body of its first delivery part (both `""` when the rows are gone).
	 */
	turnTexts(originKey: string, opRef: string): { inbound: string; conclusion: string } {
		const inbound = this.db
			.query("SELECT text_ref FROM inbound WHERE origin_key = ? AND op_ref = ? ORDER BY inbound_id LIMIT 1")
			.get(originKey, opRef) as { text_ref: string } | null;
		const delivery = this.db
			.query("SELECT body FROM deliveries WHERE origin_key = ? AND op_ref = ? ORDER BY part ASC LIMIT 1")
			.get(originKey, opRef) as { body: string } | null;
		return { inbound: inbound?.text_ref ?? "", conclusion: delivery?.body ?? "" };
	}

	// ---- deliveries ----

	getDelivery(deliveryId: number): DeliveryRow | undefined {
		return this.#row("SELECT * FROM deliveries WHERE delivery_id = ?", toDelivery, deliveryId);
	}

	listDeliveries(filter: { originKey?: string; state?: DeliveryState } = {}): DeliveryRow[] {
		return this.selectRows(
			"SELECT * FROM deliveries WHERE (?1 IS NULL OR origin_key = ?1) AND (?2 IS NULL OR state = ?2) ORDER BY delivery_id",
			toDelivery,
			filter.originKey ?? null,
			filter.state ?? null,
		);
	}

	/**
	 * Confirmed first-part deliveries other origins posted into a thread, oldest first — answers the
	 * thread's own session has never seen (the root's answers come from the parent channel's origin).
	 */
	listThreadForeignDeliveries(threadRef: string, excludeOriginKey: string, limit: number): DeliveryRow[] {
		const rows = this.db
			.query(
				`SELECT * FROM deliveries
				 WHERE thread_ref = ? AND origin_key != ? AND state = 'confirmed' AND part = 0
				 ORDER BY delivery_id DESC LIMIT ?`,
			)
			.all(threadRef, excludeOriginKey, limit) as DeliverySql[];
		return rows.map(toDelivery).reverse();
	}

	/**
	 * The origin's newest answered exchanges of `epoch`, oldest first: each confirmed first answer part with the first
	 * message of the turn it answered (a rotated agy conversation is re-fed these).
	 */
	listOriginExchanges(
		originKey: string,
		epoch: number,
		limit: number,
	): Array<{ question: string; askedAt: number; answer: string; answeredAt: number }> {
		const rows = this.db
			.query(
				`SELECT i.text_ref AS question, i.created_at AS askedAt, d.body AS answer, d.created_at AS answeredAt
				 FROM deliveries d JOIN inbound i ON i.inbound_id = (
					SELECT MIN(inbound_id) FROM inbound WHERE origin_key = d.origin_key AND op_ref = d.op_ref AND epoch = ?
				 )
				 WHERE d.origin_key = ? AND d.state = 'confirmed' AND d.part = 0
				 ORDER BY d.delivery_id DESC LIMIT ?`,
			)
			.all(epoch, originKey, limit) as Array<{
			question: string;
			askedAt: number;
			answer: string;
			answeredAt: number;
		}>;
		return rows.reverse();
	}

	/** Per-state delivery row counts (`GROUP BY`); lets /status count without loading every body. */
	countDeliveriesByState(): Partial<Record<DeliveryState, number>> {
		const counts: Partial<Record<DeliveryState, number>> = {};
		const rows = this.db.query(DELIVERY_COUNT_SQL).all() as Array<{ state: DeliveryState; n: number }>;
		for (const row of rows) counts[row.state] = row.n;
		return counts;
	}

	/** Inflight rows left by a dead process back to pending, for re-delivery: the boot recovery, and the daemon sweep. */
	recoverInflight(): number {
		return this.db
			.query("UPDATE deliveries SET state = 'pending', redelivered = 1, next_at = ? WHERE state = 'inflight'")
			.run(this.clock.now()).changes;
	}

	/** Claimed rows a pump did not get to attempt, back as they were: nothing was tried, so `redelivered` stays off. */
	releaseClaimed(ids: readonly number[]): void {
		const now = this.clock.now();
		this.db.transaction(() => {
			for (const id of ids) this.applyEvent(this.requireDelivery(id), "release", now);
		})();
	}

	/**
	 * Expires pending rows older than 24h. failed_ambiguous rows are never touched. Each expired row waits for its
	 * platform's adapter in `takeExpired` (its thread's status is finished there). Returns how many expired.
	 */
	sweepExpired(): number {
		const now = this.clock.now();
		if (this.selectDeliveries("state = 'pending' AND created_at <= ?", [now - FRESHNESS_MS]).length === 0) return 0;
		const expired = this.db.transaction(() =>
			this.selectDeliveries("state = 'pending' AND created_at <= ?", [now - FRESHNESS_MS])
				.map((row) => this.applyEvent(row, "expire_check", now))
				.filter((row) => row.state === "expired"),
		)();
		// Rows of a platform no adapter takes would wait forever: only the newest are kept; the trimmed ones are reported.
		this.expiredUnfinished.push(...expired);
		const dropped = this.expiredUnfinished.splice(0, Math.max(0, this.expiredUnfinished.length - EXPIRED_HANDOFF_MAX));
		if (dropped.length > 0) {
			try {
				this.hooks.onExpiredDropped?.(dropped);
			} catch {
				// observers only; the trim already happened
			}
		}
		return expired.length;
	}

	/** The rows `sweepExpired` expired whose thread ref posts to `platform` (all without one), each handed over once. */
	takeExpired(platform?: ChatPlatform): DeliveryRow[] {
		const forPlatform = (row: DeliveryRow) => platform === undefined || platformOfThreadRef(row.threadRef) === platform;
		const taken = this.expiredUnfinished.filter(forPlatform);
		markExpiredHanded(this.db, taken, this.clock.now());
		this.expiredUnfinished = this.expiredUnfinished.filter((row) => !taken.includes(row));
		return taken;
	}

	/** Expires pending deliveries of removed platforms at boot: no adapter will ever take them. */
	closeRemovedPlatformDeliveries(prefixes: readonly string[]): DeliveryRow[] {
		return this.db.transaction(() =>
			this.selectDeliveries(
				`state = 'pending' AND (${prefixes.map(() => "origin_key LIKE ?").join(" OR ")})`,
				prefixes.map((prefix) => `${prefix}%`),
			).map((row) => {
				applyDeliveryFacts(this.db, row.deliveryId, { ...row, state: "expired" }, "platform removed");
				this.emitDeliveryState(row.deliveryId, row.state, "expired");
				return this.requireDelivery(row.deliveryId);
			}),
		)();
	}

	/**
	 * Sweeps stale rows, then moves up to `limit` due pending deliveries (next_at <= now) to inflight and returns them.
	 * With `platform` only the rows whose thread ref posts to that platform are taken (monitor and lane answers
	 * included: their thread ref is a chat conversation like any other); the rest stay pending for their adapter.
	 */
	claimDue(limit = 20, platform?: ChatPlatform): DeliveryRow[] {
		const now = this.clock.now();
		this.sweepExpired();
		const where = deliveryClaimWhere(platform);
		if (this.selectDeliveries(where, [now, limit]).length === 0) return [];
		const claim = (row: DeliveryRow): DeliveryRow => this.applyEvent(row, "claim", now);
		return this.db.transaction(() => this.selectDeliveries(where, [now, limit]).map(claim))();
	}

	/** The send went out; in the same transaction the peer bots it mentions become calls (`recordPeerCalls`). */
	confirmDelivery(deliveryId: number): DeliveryRow {
		return this.db.transaction(() => {
			const now = this.clock.now();
			const row = this.requireDelivery(deliveryId);
			const confirmed = this.applyEvent(row, "confirmed", now);
			if (row.state !== "confirmed" && confirmed.state === "confirmed") this.recordPeerCalls(confirmed, now);
			return confirmed;
		})();
	}

	// ---- peer calls ----

	/**
	 * A post of `peerUserId` in the thread at `at` (its own time, so a backfilled one counts as when it was written)
	 * answers every pending call to that peer made there before it. Returns how many calls it answered.
	 */
	notePeerSeen(seen: { threadRef: string; peerUserId: string; at: number }): number {
		return this.db
			.query(
				"UPDATE peer_calls SET state = 'answered', settled_at = ? WHERE thread_ref = ? AND peer_user_id = ? AND state = 'pending' AND called_at <= ?",
			)
			.run(this.clock.now(), seen.threadRef, seen.peerUserId, seen.at).changes;
	}

	/**
	 * The calls left unanswered past the policy's silence, one alert per thread and peer: every pending call of that
	 * pair becomes `alerted` and one delivery (`peer-silence:<first call_id>`, so a replay inserts nothing) mentions the
	 * owner in the thread. A re-alert after that delivery expired uses `peer-silence:<first call_id>:<ms>`, since the
	 * canonical opRef still names the expired row. One transaction. Returns the alerts.
	 */
	alertSilentPeers(): number {
		const policy = this.peerCallPolicy;
		if (policy === undefined) return 0;
		const now = this.clock.now();
		return this.db.transaction(() => {
			this.db.query("DELETE FROM peer_calls WHERE state != 'pending' AND settled_at < ?").run(now - PEER_CALL_KEEP_MS);
			const due = this.db
				.query(
					`SELECT thread_ref, peer_user_id, MIN(call_id) AS first_id, MIN(called_at) AS first_at FROM peer_calls
					 WHERE state = 'pending' GROUP BY thread_ref, peer_user_id HAVING MIN(called_at) <= ? ORDER BY first_id`,
				)
				.all(now - policy.silenceMs) as Array<{
				thread_ref: string;
				peer_user_id: string;
				first_id: number;
				first_at: number;
			}>;
			let alerts = 0;
			for (const group of due) {
				this.db
					.query(
						"UPDATE peer_calls SET state = 'alerted', settled_at = ? WHERE thread_ref = ? AND peer_user_id = ? AND state = 'pending'",
					)
					.run(now, group.thread_ref, group.peer_user_id);
				const thread = parseThreadRef(group.thread_ref);
				const platform = platformOfThreadRef(group.thread_ref);
				if (thread === undefined || platform === undefined) continue;
				const name = policy.peers.find((peer) => peer.userId === group.peer_user_id)?.name ?? group.peer_user_id;
				const minutes = Math.floor((now - group.first_at) / 60_000);
				const originKey = chatOriginKey({
					platform,
					kind: "ch",
					conversationId: thread.channel,
					threadId: thread.threadTs,
				});
				const canonicalOpRef = `${PEER_SILENCE_OP_PREFIX}${group.first_id}`;
				// The first notice expired undelivered: its opRef still names that row, so the re-alert needs a fresh one.
				const expired = this.db
					.query("SELECT 1 FROM deliveries WHERE origin_key = ? AND op_ref = ? AND part = 0 AND state = 'expired'")
					.get(originKey, canonicalOpRef);
				const opRef = expired === null ? canonicalOpRef : `${canonicalOpRef}:${now}`;
				this.insertDelivery(
					{ originKey, opRef, threadRef: group.thread_ref },
					0,
					`<@${policy.ownerUserId}> ⚠️ ${name} 무응답 ${minutes}분 — 재시작·VM 교체 뒤 복원 중일 수 있습니다`,
				);
				alerts += 1;
			}
			return alerts;
		})();
	}

	/**
	 * A confirmed Discord thread post (not a channel root, DM, channel-body answer, #log or board post, log copy or peer failure notice)
	 * that mentions a policy peer (`<@id>`, `<@!id>` or the core's mention token) is one pending call per peer.
	 */
	private recordPeerCalls(row: DeliveryRow, now: number): void {
		const policy = this.peerCallPolicy;
		if (policy === undefined || row.opRef.endsWith(LOG_COPY_SUFFIX) || failureNoticeBody(row.body)) return;
		const thread = parseThreadRef(row.threadRef);
		if (thread === undefined || thread.threadTs === TOP_LEVEL_TS) return;
		if (platformOfThreadRef(row.threadRef) !== "discord" || policy.skipConversations.includes(thread.channel)) return;
		const origin = parseChatOrigin(row.originKey);
		if (origin !== undefined && origin.threadId === undefined) return;
		const insert = this.db.query(
			"INSERT INTO peer_calls (thread_ref, peer_user_id, delivery_id, called_at) VALUES (?, ?, ?, ?) ON CONFLICT(delivery_id, peer_user_id) DO NOTHING",
		);
		for (const peer of policy.peers) {
			const tokens = [`<@${peer.userId}>`, `<@!${peer.userId}>`, mentionToken(peer.userId)];
			if (tokens.some((token) => row.body.includes(token))) insert.run(row.threadRef, peer.userId, row.deliveryId, now);
		}
	}

	/** A send that definitely did not happen: backoff, or expired after 5 failures / 24h. */
	failDelivery(deliveryId: number, error: string): DeliveryRow {
		return this.applyEvent(this.requireDelivery(deliveryId), "definitive_failure", this.clock.now(), error);
	}

	/**
	 * The platform refused the send for now (429, or the method still blocked): back to `pending` at `retry.at` without
	 * counting an attempt; `sentParts`/`replyTs` record how far a multi-message answer got, so the resume posts only
	 * the rest. Still expires past the freshness window.
	 */
	deferDelivery(
		deliveryId: number,
		error: string,
		retry: { at: number; sentParts: number; replyTs?: string | undefined },
	): DeliveryRow {
		return this.db.transaction(() => {
			const row = this.applyEvent(this.requireDelivery(deliveryId), "rate_limited", this.clock.now(), error, retry.at);
			if (row.state !== "pending") return row;
			this.db
				.query("UPDATE deliveries SET sent_parts = ?, reply_ts = COALESCE(?, reply_ts) WHERE delivery_id = ?")
				.run(retry.sentParts, retry.replyTs ?? null, deliveryId);
			return this.requireDelivery(deliveryId);
		})();
	}

	/**
	 * Write-ahead before the one automatic resend after channel history showed the failed part absent: marks the row
	 * as auto-resent and records the resume point (`sentParts`, `replyTs`) in the same transaction. A second call or a
	 * row no longer in flight throws `invalid_transition`.
	 */
	markAutoResend(deliveryId: number, sentParts = 0, replyTs?: string): DeliveryRow {
		return this.db.transaction(() => {
			const row = this.requireDelivery(deliveryId);
			if (row.state !== "inflight") throw new StoreError("invalid_transition", `delivery ${row.state} on auto_resend`);
			this.applyEvent(row, "auto_resend", this.clock.now());
			this.db
				.query("UPDATE deliveries SET sent_parts = ?, reply_ts = COALESCE(?, reply_ts) WHERE delivery_id = ?")
				.run(sentParts, replyTs ?? null, deliveryId);
			return this.requireDelivery(deliveryId);
		})();
	}

	/**
	 * Write-ahead before a resend continues after channel history confirmed more of a multi-message answer: records
	 * the new resume point (`sentParts`, `replyTs`) on the in-flight row without a state change, so a crash before the
	 * rest goes out leaves the confirmed parts on the row. A row no longer in flight, or a point not past the stored
	 * one, throws `invalid_transition`.
	 */
	markDeliveryProgress(deliveryId: number, sentParts: number, replyTs?: string): DeliveryRow {
		return this.db.transaction(() => {
			const row = this.requireDelivery(deliveryId);
			if (row.state !== "inflight") throw new StoreError("invalid_transition", `delivery ${row.state} on progress`);
			if (!Number.isInteger(sentParts) || sentParts <= row.sentParts)
				throw new StoreError("invalid_transition", "delivery progress must move forward");
			this.db
				.query("UPDATE deliveries SET sent_parts = ?, reply_ts = COALESCE(?, reply_ts) WHERE delivery_id = ?")
				.run(sentParts, replyTs ?? null, deliveryId);
			return this.requireDelivery(deliveryId);
		})();
	}

	/**
	 * A send whose outcome is unknown. Sticky; never resent or expired automatically (the owner resolves it with
	 * `jabbu-pocket deliveries ack|resend`). `sentParts` records how much of a multi-message answer was already out, so a
	 * `resend` continues after them instead of posting them twice, and `replyTs` (the first part's id of a top-level
	 * answer) is kept so the resent parts reply under it.
	 */
	markAmbiguous(deliveryId: number, error: string, sentParts = 0, replyTs?: string): DeliveryRow {
		return this.db.transaction(() => {
			const row = this.applyEvent(this.requireDelivery(deliveryId), "ambiguous", this.clock.now(), error);
			if (row.state !== "failed_ambiguous" || sentParts === 0) return row;
			this.db
				.query("UPDATE deliveries SET sent_parts = ?, reply_ts = COALESCE(?, reply_ts) WHERE delivery_id = ?")
				.run(sentParts, replyTs ?? null, deliveryId);
			return this.requireDelivery(deliveryId);
		})();
	}

	/** Hold + owner notice in one transaction (nested calls run as savepoints): a notice failure leaves the row `inflight`. */
	markAmbiguousWithNotice(
		deliveryId: number,
		error: string,
		sentParts = 0,
		replyTs?: string,
		ownerUserId?: string,
	): boolean {
		return this.db.transaction(() => {
			this.markAmbiguous(deliveryId, error, sentParts, replyTs);
			return this.noticeAmbiguous(deliveryId, ownerUserId);
		})();
	}

	// ---- owner resolution of held deliveries (`jabbu-pocket deliveries`) ----

	/** The held rows waiting for the owner, oldest id first. */
	listAmbiguous(): DeliveryRow[] {
		return listAmbiguousDeliveries(this.db);
	}

	/** Whether an earlier delivery for this thread is held (`failed_ambiguous`). */
	hasHeldDelivery(threadRef: string, beforeDeliveryId: number): boolean {
		const held = this.db
			.query("SELECT 1 FROM deliveries WHERE thread_ref = ? AND delivery_id < ? AND state = 'failed_ambiguous' LIMIT 1")
			.get(threadRef, beforeDeliveryId);
		return held !== null;
	}

	/** Whether an earlier delivery for this thread is still waiting (`pending`); a held row does not block. */
	hasEarlierPending(threadRef: string, beforeDeliveryId: number): boolean {
		return hasEarlierPendingDelivery(this.db, threadRef, beforeDeliveryId);
	}

	/**
	 * `ack` closes a held row as arrived; `resend` puts it back in the queue now with the duplicate-warning header and
	 * keeps `sentParts`/`replyTs`, so the resend posts only what never went out. Anything else throws `invalid_transition`.
	 */
	resolveAmbiguous(deliveryId: number, how: "ack" | "resend"): DeliveryRow {
		return this.db.transaction(() => this.applyEvent(this.requireDelivery(deliveryId), how, this.clock.now()))();
	}

	/**
	 * Tells the owner once that a row is held: one `ambiguous-notice:<id>` delivery into the held row's own thread,
	 * naming both commands (plus an owner mention outside a 1:1). A notice that is held itself gets none — the owner
	 * already knows — and a repeated call inserts nothing. Returns whether a notice was inserted.
	 */
	noticeAmbiguous(deliveryId: number, ownerUserId: string | undefined): boolean {
		return this.db.transaction(() => {
			const held = this.requireDelivery(deliveryId);
			if (held.state !== "failed_ambiguous" || held.opRef.startsWith(AMBIGUOUS_NOTICE_OP_PREFIX)) return false;
			const opRef = `${AMBIGUOUS_NOTICE_OP_PREFIX}${deliveryId}`;
			const seen = this.db
				.query("SELECT 1 AS seen FROM deliveries WHERE origin_key = ? AND op_ref = ? AND part = 0")
				.get(held.originKey, opRef);
			if (seen !== null) return false;
			const dm = parseChatOrigin(held.originKey)?.kind === "dm";
			const at = dm || ownerUserId === undefined ? "" : `${mentionToken(ownerUserId)} `;
			this.insertDelivery(
				{ originKey: held.originKey, opRef, threadRef: held.threadRef },
				0,
				`${at}⚠️ 전달 불확실 — 답장이 나갔는지 확인할 수 없습니다. 이미 도착했다면 \`jabbu-pocket deliveries ack ${deliveryId}\`, 다시 보내려면 \`jabbu-pocket deliveries resend ${deliveryId}\``,
			);
			return true;
		})();
	}

	// ---- lanes (work lane registry) ----

	/** New lane in `working`; its origin row is created in the same transaction. Name, thread and origin are unique. */
	insertLane(input: {
		name: string;
		title: string;
		threadRef: string;
		originKey: string;
		cwd: string;
		sessionDir: string;
		meta: LaneMeta;
	}): LaneRow {
		const now = this.clock.now();
		this.db.transaction(() => {
			this.ensureOrigin(input.originKey, input.sessionDir);
			this.db
				.query(
					"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, history, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					input.name,
					this.redact(input.title),
					input.threadRef,
					input.originKey,
					input.cwd,
					input.sessionDir,
					JSON.stringify([{ at: now, event: "created" }]),
					JSON.stringify(input.meta),
					now,
					now,
				);
		})();
		return this.requireLane(input.name);
	}

	getLane(name: string): LaneRow | undefined {
		return this.#row("SELECT * FROM lanes WHERE name = ?", toLane, name);
	}

	getLaneByThread(threadRef: string): LaneRow | undefined {
		return this.#row("SELECT * FROM lanes WHERE thread_ref = ?", toLane, threadRef);
	}

	getLaneByOrigin(originKey: string): LaneRow | undefined {
		return this.#row("SELECT * FROM lanes WHERE origin_key = ?", toLane, originKey);
	}

	listLanes(filter: { status?: LaneStatus; settled?: ReadonlyMap<string, number> } = {}): LaneRow[] {
		return listLaneRows(this.db, filter).map(toLane);
	}

	/** Durations (ms) of recently closed lanes ({@link laneDurationSamples}). */
	laneDurationSamples(): number[] {
		return laneDurationSamples(this.db, this.clock.now());
	}

	/** Lanes that still occupy a slot of the concurrency cap (everything but `closed`). */
	countOpenLanes(): number {
		return (this.db.query("SELECT COUNT(*) AS n FROM lanes WHERE status != 'closed'").get() as { n: number }).n;
	}

	/** Changes the status (validated against the lane state machine) and appends a history entry in one write. */
	transitionLane(
		name: string,
		to: LaneStatus,
		entry: Omit<LaneHistoryEntry, "at">,
		metaPatch: Partial<LaneMeta> = {},
	): LaneRow {
		const current = this.requireLane(name);
		assertLaneTransition(current.status, to);
		return this.writeLane(current, to, entry, metaPatch);
	}

	/** Appends history and/or merges meta without a status change. */
	patchLane(name: string, entry: Omit<LaneHistoryEntry, "at"> | undefined, metaPatch: Partial<LaneMeta>): LaneRow {
		const current = this.requireLane(name);
		return this.writeLane(current, current.status, entry, metaPatch);
	}

	private writeLane(
		current: LaneRow,
		status: LaneStatus,
		entry: Omit<LaneHistoryEntry, "at"> | undefined,
		metaPatch: Partial<LaneMeta>,
	): LaneRow {
		const now = this.clock.now();
		this.settledLanes.delete(current.name);
		const history = [...current.history];
		if (entry !== undefined)
			history.push({ ...entry, ...(entry.detail === undefined ? {} : { detail: this.redact(entry.detail) }), at: now });
		const capped = history.slice(-MAX_LANE_HISTORY);
		const meta = { ...current.meta, ...metaPatch };
		// A closed lane stays closed: its `updated_at` is its close time, so patching it (e.g. discarding its
		// land record) must not move it — `laneDurationSamples` reads `updated_at - created_at` as the duration.
		const updatedAt = current.status === "closed" && status === "closed" ? current.updatedAt : now;
		this.db
			.query("UPDATE lanes SET status = ?, history = ?, meta = ?, updated_at = ? WHERE name = ?")
			.run(status, JSON.stringify(capped), JSON.stringify(meta), updatedAt, current.name);
		return this.requireLane(current.name);
	}

	/** A required row, or the store error for its absence. */
	#requireRow<Row>(row: Row | undefined, code: "unknown_origin" | "not_found", id: string): Row {
		if (row === undefined) throw new StoreError(code, id);
		return row;
	}

	private requireLane(name: string): LaneRow {
		return this.#requireRow(this.getLane(name), "not_found", `lane ${name}`);
	}

	// ---- lane reservations ----

	/** A new reservation in `waiting`; `startArgs` is stored as given (the caller has redacted it). */
	insertLaneReservation(input: {
		originKey: string;
		threadRef: string;
		repo: string;
		after: readonly string[];
		startArgs: Record<string, unknown>;
		expiresAt: number;
	}): LaneReservation {
		const row = this.db
			.query(
				"INSERT INTO lane_reservations (origin_key, thread_ref, repo, after_json, start_args_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
			)
			.get(
				input.originKey,
				input.threadRef,
				input.repo,
				JSON.stringify(input.after),
				JSON.stringify(input.startArgs),
				this.clock.now(),
				input.expiresAt,
			) as LaneReservationSql;
		return toLaneReservation(row);
	}

	getLaneReservation(id: number): LaneReservation | undefined {
		return this.#row("SELECT * FROM lane_reservations WHERE id = ?", toLaneReservation, id);
	}

	/** Reservations in any of `states`, oldest first. */
	listLaneReservations(states: readonly ReservationState[]): LaneReservation[] {
		const rows = this.db
			.query(`SELECT * FROM lane_reservations WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY id`)
			.all(...states) as LaneReservationSql[];
		return rows.map(toLaneReservation);
	}

	/**
	 * Moves a reservation to `to` only while it is in one of `from` (a double click or a tick racing a button changes
	 * it once); `patch` sets the notice signature and the lane it opened. False when it was not in `from`.
	 */
	moveLaneReservation(
		id: number,
		from: readonly ReservationState[],
		to: ReservationState,
		patch: { notice?: string | null; laneName?: string } = {},
	): boolean {
		const marks = from.map(() => "?").join(",");
		const result = this.db
			.query(
				`UPDATE lane_reservations SET state = ?, notice = CASE WHEN ? THEN ? ELSE notice END, lane_name = COALESCE(?, lane_name) WHERE id = ? AND state IN (${marks})`,
			)
			.run(to, "notice" in patch ? 1 : 0, patch.notice ?? null, patch.laneName ?? null, id, ...from);
		return result.changes > 0;
	}

	// ---- internals ----

	private requireOrigin(originKey: string): OriginRow {
		return this.#requireRow(this.getOrigin(originKey), "unknown_origin", originKey);
	}

	private requireInbound(platformMessageId: string): InboundRow {
		return this.#requireRow(this.getInbound(platformMessageId), "not_found", `inbound ${platformMessageId}`);
	}

	private requireDelivery(deliveryId: number): DeliveryRow {
		return this.#requireRow(this.getDelivery(deliveryId), "not_found", `delivery ${deliveryId}`);
	}

	private selectDeliveries(where: string, params: (string | number)[]): DeliveryRow[] {
		return (this.db.query(`SELECT * FROM deliveries WHERE ${where}`).all(...params) as DeliverySql[]).map(toDelivery);
	}

	private closeDispatched(originKey: string, opRef: string, to: "answered" | "failed_notified", reason?: string): void {
		assertInboundTransition("dispatched", to);
		this.db
			.query(
				"UPDATE inbound SET state = ?, fail_reason = ? WHERE origin_key = ? AND op_ref = ? AND state = 'dispatched'",
			)
			.run(to, reason ?? null, originKey, opRef);
	}

	private insertDelivery(
		input: { originKey: string; opRef: string; threadRef: string },
		part: number,
		body: string,
	): DeliveryRow {
		const { row, inserted } = this.deliveryConflicts.insert(input, part, this.redact(body), this.clock.now());
		if (inserted) this.emitDeliveryState(row.deliveryId, "new", row.state);
		return row;
	}

	private applyEvent(
		row: DeliveryRow,
		event: DeliveryEvent,
		now: number,
		error?: string,
		retryAt?: number,
	): DeliveryRow {
		const facts: DeliveryFacts = {
			state: row.state,
			attempts: row.attempts,
			nextAt: row.nextAt,
			redelivered: row.redelivered,
			createdAt: row.createdAt,
			autoResent: row.autoResent,
		};
		const next = transitionDelivery(facts, event, now, retryAt);
		if (next === facts) return row;
		applyDeliveryFacts(this.db, row.deliveryId, next, error === undefined ? null : this.redact(error));
		if (next.state !== row.state) this.emitDeliveryState(row.deliveryId, row.state, next.state);
		// A delivery expires exactly once: an expired notice re-arms the alert it carried instead of consuming it.
		if (next.state === "expired") this.rearmExpiredNotice(row);
		return this.requireDelivery(row.deliveryId);
	}

	/** A failing observer (e.g. a full disk under the logger) must never abort or roll back a ledger transition. */
	private emitDeliveryState(deliveryId: number, from: DeliveryState | "new", to: DeliveryState): void {
		try {
			this.hooks.onDeliveryState?.({ deliveryId, from, to });
		} catch {
			// observers only; the transition itself is already durable
		}
	}
}

export function openStore(options: StoreOptions): Store {
	return new Store(options);
}

export { DeliveryLedger, openDeliveryLedger } from "./delivery-ledger";
