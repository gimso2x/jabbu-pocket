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
import { prepareOwnerOnlySqlite } from "../sqlite-mode";
import { type CardAnswerVerdict, insertCardAnswer, judgeCardAnswer } from "./card-answers";
import { type DeliveryConflict, DeliveryConflictTracker, observe } from "./db-delivery-conflict";
import { deliveryUpdate, listAmbiguousDeliveries } from "./db-delivery-facts";
import { migrateSchema } from "./db-migrate";
import {
	APPROVALS,
	type ApprovalRow,
	DELIVERIES,
	type DeliveryRow,
	INBOUND,
	type InboundRow,
	ORIGINS,
	type OriginRow,
	type OriginSettings,
	type RecallCandidate,
	type WorkerPromptInput,
} from "./db-rows";
import { PEER_CALL_KEEP_MS, SCHEMA } from "./db-schema";
import {
	countInboundFailuresSince,
	countOwnerAttention,
	listFailedTurnNoticesSince,
	listInboundOriginsWithEpoch,
	type OwnerAttention,
} from "./db-status";
import { duePendingTail } from "./delivery-claim";
import { FollowupLedger } from "./followups";
import { inboundDifference } from "./inbound-conflict";
import { countIncident, incidentSignature, resolveIncidents } from "./incidents";
import { LaneBoardStore } from "./lane-board";
import { laneDurationSamples, TURN_SAMPLE_LIMIT, TURN_SAMPLE_WINDOW_MS } from "./lane-duration";
import type { LaneMeta } from "./lane-meta";
import {
	assertLaneTransition,
	LANE_RESERVATIONS,
	LANES,
	type LaneHistoryEntry,
	type LaneReservation,
	type LaneRow,
	type LaneStatus,
	type ReservationState,
} from "./lane-rows";
import {
	CHECK_ERROR_ALERT_STREAK,
	type CheckErrorAlert,
	isUnfinishedMarkdownAnswer,
	type MonitorChannels,
	type MonitorSettlement,
	withoutMarkerLines,
} from "./monitor-settlement";
import { newConversations } from "./new-conversations";
import { checkSchemaVersion, stampSchemaVersion } from "./schema-version";
import { type Cell, expr, insertInto, type RowsOf, upsertInto, type ValuesOf } from "./table";
import {
	assertInboundTransition,
	type DeliveryEvent,
	type DeliveryFacts,
	type DeliveryState,
	FRESHNESS_MS,
	INBOUND_TRANSITIONS,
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

/**
 * Newest owner-typed rows of one origin after a stamp, capped: no peer or injected row, no `lane:` message the core
 * feeds a lane, no `cut-` resume prompt. GLOB, because LIKE ignores case.
 */
const OWNER_SAID =
	"AND platform_message_id NOT GLOB 'lane:*' AND platform_message_id NOT GLOB 'cut-*' AND created_at > ? ORDER BY inbound_id DESC LIMIT ?";

/** The dispatch record a claim writes: the op ref and the omp leafId cursor taken just before the send. */
export type DispatchInput = { opRef: string; entryCursor: string | null };

/** Rows of `SELECT state, COUNT(*) AS n … GROUP BY state` as counts per state. */
const tally = <S extends string>(rows: unknown[]): Partial<Record<S, number>> =>
	Object.fromEntries((rows as Array<{ state: S; n: number }>).map((row) => [row.state, row.n])) as Partial<
		Record<S, number>
	>;

/** A required row, or the store error for its absence. */
function required<Row>(row: Row | undefined, code: "unknown_origin" | "not_found", id: string): Row {
	if (row === undefined) throw new StoreError(code, id);
	return row;
}

/** Where a delivery goes: its unique `(origin, op ref)` key and the thread it posts to. */
type DeliveryTarget = { originKey: string; opRef: string; threadRef: string };
type InboundValues = ValuesOf<typeof INBOUND>;
type OriginValues = ValuesOf<typeof ORIGINS>;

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
type FailureInput = {
	originKey: string;
	opRef: string;
	threadRef: string;
	notice: string;
	toolsMayHaveRun?: boolean;
};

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

/** Monitor ledger hooks the store answers: a check-error alert to post, and whether it has a destination. */
type MonitorAlerts = { onCheckErrorAlert: (alert: CheckErrorAlert) => void; canAlert: (monitorId: string) => boolean };
/** Builds the ledgers above the store on its connection (db, options, alerts); they become `store.monitors`. */
type LedgerMaker = (db: Database, o: StoreOptions, a: MonitorAlerts) => { monitors: MonitorSettlement };
let makeLedgers: LedgerMaker | undefined;
/** `monitors/store-ledgers` registers the maker on import and types the field (`declare module`): the store cannot import a layer above it. */
export function registerStoreLedgers(make: LedgerMaker): void {
	makeLedgers = make;
}

export class Store {
	/**
	 * A transaction that reads before it writes starts with `.immediate()`: a deferred one that meets another process's
	 * write lock at its first write fails at once, whatever `busy_timeout` says. The wait stops the whole daemon, so a
	 * sweep that reads first does so outside and takes no lock when nothing is due (`alertSilentPeers` starts with a delete).
	 */
	private readonly db: Database;
	private readonly origins: RowsOf<typeof ORIGINS>;
	private readonly inbound: RowsOf<typeof INBOUND>;
	private readonly deliveries: RowsOf<typeof DELIVERIES>;
	private readonly approvals: RowsOf<typeof APPROVALS>;
	private readonly lanes: RowsOf<typeof LANES>;
	private readonly laneReservations: RowsOf<typeof LANE_RESERVATIONS>;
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
		prepareOwnerOnlySqlite(options.path);
		this.db = new Database(options.path, { create: true, strict: true });
		this.origins = ORIGINS.on(this.db);
		this.inbound = INBOUND.on(this.db);
		this.deliveries = DELIVERIES.on(this.db);
		this.approvals = APPROVALS.on(this.db);
		this.lanes = LANES.on(this.db);
		this.laneReservations = LANE_RESERVATIONS.on(this.db);
		try {
			this.db.run("PRAGMA busy_timeout = 5000");
			this.db.run("PRAGMA trusted_schema = OFF");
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
		this.expiredUnfinished = this.deliveries
			.list({ state: "expired", expiredHandedAt: null }, "ORDER BY delivery_id DESC LIMIT ?", EXPIRED_HANDOFF_MAX)
			.reverse();
	}

	close(): void {
		this.db.close();
	}

	// ---- origins ----

	ensureOrigin(originKey: string, sessionDir: string): OriginRow {
		const existing = this.getOrigin(originKey);
		if (existing !== undefined) return existing;
		this.origins.insertOr("ON CONFLICT DO NOTHING", { originKey, epoch: 1, sessionDir, updatedAt: this.clock.now() });
		return this.requireOrigin(originKey);
	}

	getOrigin(originKey: string): OriginRow | undefined {
		return this.origins.get({ originKey });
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
		upsertInto(this.db, "slack_cursors", ["cursorKey"], { cursorKey, lastTs, updatedAt: this.clock.now() });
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
		const detail: ApprovalDetail & Pick<ApprovalInput, "kind"> = input.kind === undefined ? {} : { kind: input.kind };
		for (const key of ["action", "why", "impact", "rollback"] as const) {
			const value = input.detail?.[key];
			if (value !== undefined && value.trim() !== "") detail[key] = this.redact(value);
		}
		this.approvals.insert({
			approvalId: input.approvalId,
			channel: input.channel,
			messageTs: input.messageTs,
			summary: this.redact(input.summary),
			createdAt: input.createdAt,
			expiresAt: input.expiresAt,
			originKey: input.originKey,
			originThreadRef: input.originThreadRef,
			detailJson: Object.keys(detail).length === 0 ? null : JSON.stringify(detail),
			cardUrl: input.cardUrl,
			originUrl: input.originUrl,
		});
	}

	getApproval(approvalId: string): ApprovalRow | undefined {
		return this.approvals.get({ approvalId });
	}

	/** Records the mirror card of a still-pending approval; false when the row is gone or already settled. */
	setApprovalMirrorRef(approvalId: string, mirrorRef: string): boolean {
		return this.approvals.update({ approvalId, status: "pending" }, { mirrorRef }) === 1;
	}

	/**
	 * Settles a pending, not-yet-due approval as `replied` with the owner's thread reply. Same `status = 'pending'`
	 * guard as a click, so a reply racing a click, the sweeper or a timeout reports `false`.
	 */
	replyApproval(approvalId: string, replyTs: string, text: string, now: number): boolean {
		const reply = { status: "replied", decidedAt: now, replyTs, replyText: this.redact(text) } as const;
		return this.approvals.update({ approvalId, status: "pending" }, reply, "AND expires_at > ?", now) === 1;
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
		const settled = { status, decidedAt: now };
		const pending = { approvalId, status: "pending" } as const;
		const changed =
			status === "expired"
				? this.approvals.update(pending, settled)
				: this.approvals.update(pending, settled, "AND expires_at > ?", now);
		return changed === 1;
	}

	/**
	 * Expires every still-pending approval that is due (or all of them when `due` is false — the boot sweep). The
	 * summary comes back so the broker can tell a choice card (its body) from an approval when rewriting the card.
	 */
	expirePendingApprovals(now: number, due = true): ExpiredApproval[] {
		return this.db
			.query(
				`UPDATE approvals SET status = 'expired', decided_at = ?1 WHERE status = 'pending' AND (?2 OR expires_at <= ?1)
				 RETURNING channel, message_ts AS messageTs, summary, origin_thread_ref AS originThreadRef,
				 mirror_ref AS mirrorRef, json_extract(detail_json, '$.kind') AS kind`,
			)
			.all(now, due ? 0 : 1) as ExpiredApproval[];
	}

	/** Origin keys of one chat platform (`<platform>/dm/<id>`, `<platform>/ch/<id>[/t/<id>]`) — backfill targets. */
	listOrigins(platform: ChatPlatform): string[] {
		return this.origins.pluck("origin_key", {}, "AND origin_key LIKE ? ORDER BY origin_key", `${platform}/%`);
	}

	/** The chat conversations begun last, newest first ({@link newConversations}). */
	newConversations(limit: number): string[] {
		return newConversations(this.db, limit);
	}

	/**
	 * `/new`: bump the epoch, switch session dir, discard still-pending inbound of the old epoch. With `opRef` the
	 * discarded rows are linked to that op, so the command's delivery also finishes their thread status messages.
	 */
	newEpoch(originKey: string, sessionDir: string, opRef?: string, sessionFile?: string): OriginRow {
		return this.bumpEpoch(originKey, sessionDir, sessionFile ?? null, { state: "discarded", opRef });
	}

	/** Cold-resume rotation: a new epoch and session dir like `newEpoch`, but the pending inbound rows move to it undiscarded. */
	rotateEpochKeepPending(originKey: string, sessionDir: string): OriginRow {
		return this.bumpEpoch(originKey, sessionDir, null, {});
	}

	/**
	 * One transaction: bump the origin's epoch, switch its session dir and pinned session file, and settle the
	 * still-pending inbound rows with `pending`. A discarded row is linked to its `opRef` when given (the command's
	 * delivery then also finishes its thread status message) and stays in its epoch; a carried-over row keeps its state
	 * and takes the new epoch, so delivery follows the new epoch.
	 */
	private bumpEpoch(
		originKey: string,
		sessionDir: string,
		sessionFile: string | null,
		pending: { state?: "discarded"; opRef?: string | undefined },
	): OriginRow {
		return this.db.transaction(() => {
			const origin = this.patchOrigin(originKey, { epoch: expr("epoch + 1"), sessionDir, sessionFile });
			const { epoch } = origin;
			this.inbound.patch({ originKey, state: "pending" }, pending.state === undefined ? { epoch } : pending);
			return origin;
		})();
	}

	private patchOrigin(originKey: string, values: OriginValues): OriginRow {
		const [origin] = this.origins.patch({ originKey }, { ...values, updatedAt: this.clock.now() });
		return required(origin, "unknown_origin", originKey);
	}

	/**
	 * Pins the session file the origin's next child resumes (`sessionToResume`) without a new epoch: the session dir,
	 * the pending rows and the epoch stay as they are. A lane handed back from a terminal omp keeps writing the file the
	 * terminal wrote, whatever else appeared in its session dir.
	 */
	pinSessionFile(originKey: string, sessionFile: string): OriginRow {
		return this.patchOrigin(originKey, { sessionFile });
	}

	/** `null` clears a setting (back to the omp default); `undefined` leaves it unchanged. */
	setOriginSettings(originKey: string, settings: Partial<OriginSettings>): OriginRow {
		return this.patchOrigin(originKey, { model: settings.model, thinking: settings.thinking });
	}

	// ---- inbound ----

	/** Whether an owner message was recorded in this thread (a channel thread the bot is already part of). */
	hasInboundThread(threadRef: string): boolean {
		return this.inbound.has({ threadRef });
	}

	/** Read-only facts the idle-thread archive sweep needs about one thread: last activity, live work, owning origins. */
	threadArchiveActivity(threadRef: string): {
		lastInboundAt: number | undefined;
		lastDeliveryAt: number | undefined;
		activeInbound: boolean;
		activeDelivery: boolean;
		originKeys: string[];
	} {
		const last = "MAX(created_at)";
		return {
			lastInboundAt: this.inbound.pluck<number | null>(last, { threadRef })[0] ?? undefined,
			lastDeliveryAt: this.deliveries.pluck<number | null>(last, { threadRef })[0] ?? undefined,
			activeInbound: this.inbound.has({ threadRef, state: ["pending", "sending", "dispatched", "uncertain"] }),
			activeDelivery: this.deliveries.has({ threadRef, state: ["pending", "inflight"] }),
			originKeys: this.inbound.distinct("origin_key", { threadRef }),
		};
	}

	/** Whether a pending approval points at this thread, either as its card channel or as its mirrored origin thread. */
	hasPendingApprovalForThread(threadRef: string, channelId: string): boolean {
		const here = "AND (channel = ? OR origin_thread_ref = ?)";
		return this.approvals.has({ status: "pending" }, here, channelId, threadRef);
	}

	/** Whether the thread has an inbound row recorded before the given one (any origin, owner or peer). */
	hasInboundThreadBefore(threadRef: string, platformMessageId: string): boolean {
		const before = "AND inbound_id < (SELECT inbound_id FROM inbound WHERE platform_message_id = ?)";
		return this.inbound.has({ threadRef }, before, platformMessageId);
	}

	/** Whether any peer bot's message was recorded for this origin: its omp child runs with the reduced host tools. */
	originHasPeerInbound(originKey: string): boolean {
		return this.inbound.has({ originKey }, "AND peer_user_id IS NOT NULL");
	}

	/** Peer rows recorded in a thread at or after `sinceMs` (the hop cap's window). */
	countPeerInboundSince(threadRef: string, sinceMs: number): number {
		return this.inbound.count({ threadRef }, "AND peer_user_id IS NOT NULL AND created_at >= ?", sinceMs);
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
		const { originKey, platformMessageId } = input;
		const inserted = this.inbound.insertOr("ON CONFLICT(platform_message_id) DO NOTHING", {
			platformMessageId,
			originKey,
			epoch: this.requireOrigin(originKey).epoch,
			textRef: this.redact(input.textRef),
			createdAt: this.clock.now(),
			threadRef: input.threadRef ?? platformMessageId,
			peerUserId: input.peerUserId,
			injected: input.injected === true,
		});
		if (inserted !== undefined) return { inserted: true, row: inserted, conflict: false };
		const row = this.requireInbound(platformMessageId);
		const diff = inboundDifference(row, input, this.redact(input.identityText ?? input.textRef));
		if (diff === undefined) return { inserted: false, row, conflict: false };
		insertInto(this.db, "inbound_conflicts", { platformMessageId, originKey, createdAt: this.clock.now() });
		observe(() => this.hooks.onInboundConflict?.({ platformMessageId, originKey, ...diff }));
		return { inserted: false, row, conflict: true };
	}

	getInbound(platformMessageId: string): InboundRow | undefined {
		return this.inbound.get({ platformMessageId });
	}

	/**
	 * Inbound rows in arrival order. Each filter combination gets its own SQL: an `(? IS NULL OR …)` predicate cannot use
	 * an index (the 15-second pending sweep would scan the table), and `+inbound_id` keeps the sort from choosing the
	 * scan. With `limit`: newest owner rows after `after`.
	 */
	listInbound(filter: { originKey?: string; state?: InboundState; after?: number; limit?: number } = {}): InboundRow[] {
		const { originKey, state, after = Number.MIN_SAFE_INTEGER, limit } = filter;
		if (originKey === undefined || limit === undefined)
			return this.inbound.list({ originKey, state }, "ORDER BY +inbound_id");
		return this.inbound.list({ originKey, peerUserId: null, injected: false }, OWNER_SAID, after, limit);
	}

	/** Per-state inbound row counts (`GROUP BY`, `sending` counted as dispatched); /status counts without loading rows. */
	countInboundByState(): Partial<Record<InboundState, number>> {
		return tally(this.db.query(INBOUND_COUNT_SQL).all());
	}

	/** Owner rows only (no peer-bot or injected rows): the upgrade seed's "has this home talked" check. */
	countOwnerInbound(): number {
		return this.inbound.count({ peerUserId: null, injected: false });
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
	ownerAttention(now: number): OwnerAttention {
		return countOwnerAttention(this.db, now);
	}

	/**
	 * The one write behind every single-row state change: it moves the row to `to` only from the states
	 * `INBOUND_TRANSITIONS` allows, so a row another writer took first is refused like any other illegal move.
	 */
	private moveInbound(platformMessageId: string, to: InboundState, values: InboundValues = {}): InboundRow {
		const from = (Object.keys(INBOUND_TRANSITIONS) as InboundState[]).filter((state) =>
			INBOUND_TRANSITIONS[state].includes(to),
		);
		const [row] = this.inbound.patch({ platformMessageId, state: from }, { ...values, state: to });
		if (row !== undefined) return row;
		const { state } = this.requireInbound(platformMessageId);
		throw new StoreError("invalid_transition", `inbound ${state} -> ${to}`);
	}

	/** pending|sending -> dispatched, with the leafId cursor taken just before the send; the caller's claim owns the row. */
	markDispatched(platformMessageId: string, { opRef, entryCursor }: DispatchInput): InboundRow {
		return this.moveInbound(platformMessageId, "dispatched", { opRef, entryCursor, dispatchedAt: this.clock.now() });
	}

	/**
	 * The drain's claim before a prompt or steer (pending -> sending) and a command path's (pending -> dispatched:
	 * `!status`, `!home`, a dialog answer). `#drain` lists pending rows once and never re-reads them, so the only
	 * staleness test left is the write itself. `undefined` means another writer (a nested drain from `/queue retry`, the
	 * drain `#onFinal` runs, the daemon's queue button, another process) went through the row first, so this caller sends
	 * nothing and leaves it alone.
	 */
	claimSending(platformMessageId: string, entryCursor: string | null): InboundRow | undefined {
		return this.inbound.patch({ platformMessageId, state: "pending" }, { state: "sending", entryCursor })[0];
	}
	claimDispatched(platformMessageId: string, { opRef, entryCursor }: DispatchInput): InboundRow | undefined {
		const claim = { state: "dispatched", dispatchedAt: this.clock.now(), opRef, entryCursor } as const;
		return this.inbound.patch({ platformMessageId, state: "pending" }, claim)[0];
	}

	/** Every `sending` row (of one origin, or all) -> uncertain: a send that never got its outcome is never repeated. */
	parkSending(originKey?: string): InboundRow[] {
		const rows = this.listInbound({ originKey, state: "sending" });
		return rows.map((row) => this.markUncertain(row.platformMessageId, "send_interrupted"));
	}

	/** pending|sending -> uncertain: the input may already have reached the omp child, so nothing replays it until the owner decides. */
	markUncertain(platformMessageId: string, uncertainReason: UncertainReason): InboundRow {
		return this.moveInbound(platformMessageId, "uncertain", { uncertainReason, uncertainAt: this.clock.now() });
	}

	/** uncertain -> pending: the owner's explicit retry; the next drain sends it from scratch. */
	retryUncertain(platformMessageId: string): InboundRow {
		return this.backToPending({ platformMessageId, state: "uncertain" }, "uncertain");
	}

	/** sending -> pending: the omp child certainly never got the input (`not_started`), so it may be sent again. */
	releaseSending(platformMessageId: string): InboundRow {
		return this.backToPending({ platformMessageId, state: "sending" }, "sending");
	}

	/**
	 * sending -> pending at boot: the session file proved the input never reached the child. The guard and the resend
	 * marker are one conditional statement, so two writers cannot both resend and a row whose one resend is spent
	 * (`uncertainReason` set) is refused.
	 */
	resendSending(platformMessageId: string): InboundRow {
		return this.backToPending(
			{ platformMessageId, state: "sending", uncertainReason: null },
			"sending without a spent resend",
			{ uncertainReason: "boot_resend", uncertainAt: this.clock.now() },
		);
	}

	private backToPending(
		from: { platformMessageId: string; state: "uncertain" | "sending"; uncertainReason?: null },
		expected: string,
		marker: InboundValues = {},
	): InboundRow {
		assertInboundTransition(from.state, "pending");
		const [row] = this.inbound.patch(from, { ...marker, state: "pending" });
		if (row !== undefined) return row;
		const { state } = this.requireInbound(from.platformMessageId);
		throw new StoreError("invalid_transition", `inbound ${state} -> pending (expected ${expected})`);
	}

	/** pending|dispatched|uncertain -> discarded. With `opRef` the row is re-linked to that op (see `newEpoch`). */
	discard(platformMessageId: string, opRef?: string): InboundRow {
		return this.moveInbound(platformMessageId, "discarded", { opRef });
	}

	/** The op's running turn just emitted an omp event: stamps every still-dispatched row of it (steered rows too). */
	touchDispatched(originKey: string, opRef: string): void {
		this.inbound.update({ originKey, opRef, state: "dispatched" }, { lastEventAt: this.clock.now() });
	}

	/** Distinct threads of every inbound row that belongs to the op (the whole steered batch, not only the lead). */
	threadsOfOp(originKey: string, opRef: string): string[] {
		return this.inbound.distinct("thread_ref", { originKey, opRef });
	}

	/**
	 * Earliest inbound row of a thread other than the given message — normally the thread root, which was
	 * dispatched to the parent channel's origin and is therefore invisible to the thread-reply session.
	 */
	getThreadRootInbound(threadRef: string, excludeMessageId: string): InboundRow | undefined {
		return this.inbound.get(
			{ threadRef, peerUserId: null },
			"AND platform_message_id != ? AND state <> 'discarded' ORDER BY inbound_id",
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
	 * Chat commands, command answers, failure notices, steer pointers and pre-edit superseded inbound rows are dropped. Thread origins are a key range and `+state` keeps `deliveries_state_next` out, so both sides read by origin_key.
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
				`SELECT 'inbound' AS kind, thread_ref AS threadRef, created_at AS createdAt, substr(text_ref, 1, 1200) AS text, op_ref AS opRef
				 FROM inbound WHERE ${scope} AND state <> 'discarded' AND peer_user_id IS NULL
				 AND NOT EXISTS (
				   SELECT 1 FROM inbound ie
				   WHERE +ie.state <> 'discarded'
				     AND ie.peer_user_id IS NULL
				     AND +ie.origin_key = inbound.origin_key
				     AND ie.platform_message_id >= (CASE WHEN instr(inbound.platform_message_id, '#edit:') > 0 THEN substr(inbound.platform_message_id, 1, instr(inbound.platform_message_id, '#edit:') - 1) ELSE inbound.platform_message_id END) || '#edit:'
				     AND ie.platform_message_id < (CASE WHEN instr(inbound.platform_message_id, '#edit:') > 0 THEN substr(inbound.platform_message_id, 1, instr(inbound.platform_message_id, '#edit:') - 1) ELSE inbound.platform_message_id END) || '#edit;'
				     AND (ie.created_at > inbound.created_at OR (ie.created_at = inbound.created_at AND ie.inbound_id > inbound.inbound_id))
				 )
				 UNION ALL
				 SELECT 'delivery' AS kind, thread_ref AS threadRef, created_at AS createdAt, substr(body, 1, 1200) AS text, op_ref AS opRef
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
			}) as RecallCandidate[];
		return rows.filter((row) => !isRecallBookkeeping(row));
	}

	/**
	 * Distinct threads of the op's `discarded` rows — a `/queue-jabbu drop` target, re-linked to the command's op
	 * by `discard()`. The delivery carrying the op finishes these threads' ⏳ status as `🚫 취소됨` instead of ✅/⚠️.
	 */
	discardedThreadsOfOp(originKey: string, opRef: string): string[] {
		return this.inbound.distinct("thread_ref", { originKey, opRef, state: "discarded" });
	}

	/**
	 * Conversations with an inbound message since `since`, each with the thread of its newest message (newest
	 * first, at most `limit`) — the restart notice targets. Monitor origins never take inbound from people.
	 */
	recentConversations(since: number, limit: number): Array<{ originKey: string; threadRef: string }> {
		return this.db
			.query(
				`SELECT i.origin_key AS originKey, i.thread_ref AS threadRef FROM inbound i
				 JOIN (SELECT origin_key, MAX(inbound_id) AS last FROM inbound WHERE created_at >= ? AND thread_ref IS NOT NULL
				       AND origin_key NOT LIKE 'monitor/%' GROUP BY origin_key) r ON r.last = i.inbound_id
				 ORDER BY i.inbound_id DESC LIMIT ?`,
			)
			.all(since, limit) as Array<{ originKey: string; threadRef: string }>;
	}

	/** Newest recorded thread of an origin (its current conversation); where a file upload lands by default. */
	latestInboundThread(originKey: string): string | undefined {
		return this.inbound.pluck("thread_ref", { originKey }, "ORDER BY inbound_id DESC LIMIT 1")[0];
	}

	/** Newest inbound row of an origin, without loading its whole history (rotation context reads only the latest). */
	lastInbound(originKey: string): InboundRow | undefined {
		return this.inbound.get({ originKey }, "ORDER BY inbound_id DESC");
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
		/** Monitor origins only: an empty answer of such a turn is not run again. */
		toolsMayHaveRun?: boolean;
	}): DeliveryRow[] {
		if (input.parts.length === 0) throw new StoreError("invalid_argument", "recordAnswer needs at least one part");
		if (input.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return this.recordMonitorAnswer(input);
		const write = this.db.transaction(() => {
			const steered = this.steeredThreads(input);
			this.closeDispatched(input.originKey, input.opRef, "answered");
			this.hooks.afterInboundAnswered?.();
			const task = isTaskOrigin(input.originKey);
			if (!task) this.deliveryConflicts.checkParts(input.originKey, input.opRef, input.parts.length);
			const rows = task ? [] : input.parts.map((b, part) => this.insertDelivery(input, part, b));
			this.notifySteeredThreads(input, steered, input.answer ?? input.parts.join("\n"));
			this.copyCompletion(input, input.answer ?? input.parts.join("\n"));
			return rows;
		});
		return write.immediate();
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
		const range = "AND op_ref >= ? AND op_ref < ? ORDER BY delivery_id";
		return this.deliveries.pluck("body", { originKey }, range, prefix, end);
	}

	/**
	 * Other threads of a chat turn's still-dispatched rows: messages steered into a turn another thread started. Read
	 * before the rows close, so a replayed answer (rows already answered) finds none and notifies nothing twice.
	 * Discord channel-body origins (`discord/ch/<C>`, e.g. `inlineReplyChannels`) answer in the same channel body, so
	 * differing `thread_ref`s are inline replies in one channel rather than separate threads and get no pointer.
	 */
	private steeredThreads({ originKey, opRef, threadRef }: DeliveryTarget): string[] {
		if (chatPlatformOf(originKey) === undefined) return [];
		const origin = parseChatOrigin(originKey);
		if (origin?.platform === "discord" && origin.kind === "ch" && origin.threadId === undefined) return [];
		const dispatched = { originKey, opRef, state: "dispatched" } as const;
		return this.inbound.distinct("thread_ref", dispatched, "AND thread_ref != ?", threadRef);
	}

	/**
	 * One pointer per steered thread: the answer (or failure notice) went to the turn's thread, so the other thread
	 * gets its first line and a `{{thread-link:…}}` the adapter turns into a permalink. Op ref `<opRef>:steer:<n>`.
	 */
	private notifySteeredThreads(input: DeliveryTarget, threads: readonly string[], body: string): void {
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
	private copyCompletion(input: DeliveryTarget, body: string): void {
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
		const write = this.db.transaction(() => {
			const steered = this.steeredThreads(input);
			this.closeDispatched(input.originKey, input.opRef, "failed_notified", reason);
			const row = isTaskOrigin(input.originKey) ? undefined : this.insertDelivery(input, 0, input.notice);
			this.notifySteeredThreads(input, steered, input.notice);
			return row;
		});
		return write.immediate();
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
		const write = this.db.transaction(() => {
			// recordInbound reads only the resume-row fields of this input (opRef/notice are for the failure below).
			const { inserted } = this.recordInbound(input);
			this.recordTurnFailure(input, "restart_continued");
			return { inserted };
		});
		return write.immediate();
	}

	// ---- monitors ----

	/**
	 * The owner's live DM origin key on `platform` (`<platform>/dm/<id>`), newest by updated_at — undefined before the
	 * owner ever DM'd there.
	 */
	ownerDmOrigin(platform: ChatPlatform): string | undefined {
		const dms = "AND origin_key LIKE ? ORDER BY updated_at DESC LIMIT 1";
		return this.origins.pluck("origin_key", {}, dms, `${platform}/dm/%`)[0];
	}

	/** `!home`: the conversation owner notices go to from now on, ahead of every fallback of `ownerHome()`. */
	setOwnerHome(home: OwnerHome): void {
		upsertInto(this.db, "owner_home", ["id"], { id: 1, ...home, setAt: this.clock.now() });
	}

	/**
	 * Where daemon-level owner notices and channel-less monitor reports go: ① the home registered with `!home`, ② the
	 * owner's newest 1:1 conversation on any platform, ③ the conversation the owner last wrote in. `undefined` before
	 * any of them exists (a fresh install whose owner has not written yet): callers warn and never post to an empty id.
	 */
	ownerHome(): OwnerHome | undefined {
		const first = (keys: string[], kind?: "dm"): OwnerHome | undefined => {
			const refs = keys.map(parseChatOrigin);
			const ref = refs.find((r) => r !== undefined && (kind === undefined || r.kind === kind));
			return ref && { platform: ref.platform, conversationId: ref.conversationId };
		};
		const registered = this.db
			.query("SELECT platform || '/ch/' || conversation_id AS home FROM owner_home WHERE id = 1")
			.all() as Array<{ home: string }>;
		// Owner rows only (a peer bot's request carries its user id); monitor and lane origins are not conversations.
		const spoken = "AND (origin_key LIKE 'discord/%' OR origin_key LIKE 'web/%') ORDER BY inbound_id DESC LIMIT 50";
		return (
			first(registered.map((row) => row.home)) ??
			first(this.origins.pluck("origin_key", {}, "AND origin_key LIKE '%/dm/%' ORDER BY updated_at DESC"), "dm") ??
			first(this.inbound.pluck("origin_key", { peerUserId: null }, spoken))
		);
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
		return this.inbound.pluck("platform_message_id", { originKey, opRef, state: "dispatched" }).flatMap((id) => {
			const match = /^monitor:[^:]+:(\d+):\d+$/.exec(id);
			return match?.[1] === undefined ? [] : [Number(match[1])];
		});
	}

	private recordMonitorAnswer(input: {
		originKey: string;
		opRef: string;
		parts: readonly string[];
		toolsMayHaveRun?: boolean;
	}): DeliveryRow[] {
		const write = this.db.transaction(() => {
			const eventIds = this.monitorEventsOfOp(input.originKey, input.opRef);
			this.closeDispatched(input.originKey, input.opRef, "answered");
			this.hooks.afterInboundAnswered?.();
			const text = input.parts.join("\n");
			const delivered: DeliveryRow[] = [];
			for (const [part, eventId] of eventIds.entries()) {
				const unusableReason =
					text.trim() === EMPTY_ANSWER
						? "empty_answer"
						: isUnfinishedMarkdownAnswer(text)
							? "unfinished_markdown"
							: undefined;
				if (unusableReason !== undefined) {
					const options = input.toolsMayHaveRun ? { toolsMayHaveRun: true } : {};
					this.failMonitorEvent(eventId, `[turn failed] ${unusableReason}`, options);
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
		});
		return write.immediate();
	}

	/**
	 * Settles one waiting event of a `verbatim` monitor in one transaction, without a turn or an inbound row: its stored
	 * payload is the answer and is posted exactly like a turn's report; an empty payload ends as `no_report` with no
	 * post and no copy. With `output` (a cron command's stdout, see `MonitorLedger.settleVerbatim`) that is the answer.
	 * Returns false when the event was not waiting to run.
	 */
	deliverMonitorVerbatim(eventId: number, opRef: string, output?: string): boolean {
		const write = this.db.transaction((): boolean => {
			const settled = this.settlement.settleVerbatim(eventId, opRef, output);
			if (settled === undefined) return false;
			this.settlement.resolveMonitorIncidents(settled.event.monitorId);
			if (!settled.report) return true;
			const monitor = this.settlement.getMonitor(settled.event.monitorId);
			const input = { originKey: monitorOrigin(settled.event.monitorId), opRef };
			this.postMonitorReport(input, 0, eventId, settled.monitorName, monitor, settled.event.answer ?? "");
			return true;
		});
		return write.immediate();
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
		const write = this.db.transaction(() => {
			const eventIds = this.monitorEventsOfOp(input.originKey, input.opRef);
			this.closeDispatched(input.originKey, input.opRef, "failed_notified", reason);
			let notice: DeliveryRow | undefined;
			const failOpts = input.toolsMayHaveRun ? { toolsMayHaveRun: true } : {};
			for (const eventId of eventIds) notice = this.failMonitorEvent(eventId, input.notice, failOpts) ?? notice;
			return notice;
		});
		return write.immediate();
	}

	/** The pending notice on `threadRef` for the same normalized error (its op ref carries `:<aggregateKey>`), still inside the aggregation window — unless `alreadyFolded` says this monitor is already in it. */
	private pendingAggregateNotice(
		threadRef: string,
		prefix: string,
		aggregateKey: string,
		alreadyFolded: (row: DeliveryRow) => boolean,
	): DeliveryRow | undefined {
		const since = this.clock.now() - MONITOR_NOTICE_AGGREGATE_MS;
		const pending = { threadRef, state: "pending" } as const;
		const sameError = `${prefix}%:${aggregateKey}%`;
		return this.deliveries
			.list(pending, "AND op_ref LIKE ? AND created_at >= ? ORDER BY delivery_id", sameError, since)
			.find((row) => !alreadyFolded(row));
	}

	/** Folds one more monitor into a pending aggregated notice (its name joins the first line, the op ref gains the fold segment so an expiry re-arms it); undefined when the notice left `pending` meanwhile. */
	private foldIntoNotice(row: DeliveryRow, monitorName: string, foldSegment: string): DeliveryRow | undefined {
		const match = / · 영향받은 모니터 (\d+)개$/.exec(row.body);
		const count = (match === null ? 1 : Number(match[1])) + 1;
		const body = row.body.replace(/^⏰ ([^\n]*)/, `⏰ $1, ${monitorName}`).replace(/ · 영향받은 모니터 \d+개$/, "");
		const folded = this.redact(`${body} · 영향받은 모니터 ${count}개`);
		const { deliveryId } = row;
		return this.deliveries.patch(
			{ deliveryId, state: "pending" },
			{ body: folded, opRef: `${row.opRef}${foldSegment}` },
		)[0];
	}

	/**
	 * Counts one failed attempt; the final failure (retries spent, or the first one with `retry: false`) posts a single
	 * notice to the owner DM.
	 */
	failMonitorEvent(
		eventId: number,
		error: string,
		options: { retry?: boolean; toolsMayHaveRun?: boolean } = {},
	): DeliveryRow | undefined {
		const write = this.db.transaction(() => {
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
			// Only a turn failure carries a `— detail` tail; a command's line is its own output.
			const detail = error.replace(/^\[(?:turn|command) failed\]\s*/, "");
			const reason = error.startsWith("[turn failed]") ? detail.replace(/\s+—.*$/, "") : detail;
			const toolNote = options.toolsMayHaveRun === true ? " · 도구가 실행됐을 수 있어 자동 재시도 생략" : "";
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
				`⏰ ${settled.monitorName}\n⚠️ 모니터 실행이 ${settled.event.attempts}번 실패해 재시도를 멈췄습니다 (failed_no_retry${repeat}): ${reason}${toolNote}`,
			);
		});
		return write.immediate();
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
		const { day, originKey, cost, calls } = input;
		const add =
			"ON CONFLICT(day, origin_key) DO UPDATE SET cost = cost + excluded.cost, calls = calls + excluded.calls";
		insertInto(this.db, "usage_daily", { day, originKey, cost, calls }, add);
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
		const { originKey, threadRef, question, chosen, createdAt } = input;
		insertInto(this.db, "auto_choices", { originKey, threadRef, question, chosen, createdAt });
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
		const { agent, kind, originKey } = input;
		const preview = previewLine(input.text, undefined, WORKER_PROMPT_PREVIEW_CHARS);
		this.db.transaction(() => {
			// `herdr_prompts` is a historical table name (D15): it holds the prompts of every worker runtime.
			insertInto(this.db, "herdr_prompts", { host: input.host ?? "", agent, kind, preview, originKey, at: now });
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

	dropWikiDraft(sourceId: string): void {
		this.db.query("DELETE FROM wiki_notes WHERE source_id = ? AND state = 'draft'").run(sourceId);
	}

	markWikiNoteSent(sourceId: string): void {
		upsertInto(this.db, "wiki_notes", ["sourceId"], { sourceId, state: "sent", draft: null, at: this.clock.now() });
	}

	/** Drops `sent` notes older than `before`, and the turn rows an older version left behind. Drafts are never dropped: the note is the only copy of the work. */
	pruneWikiNotes(before: number): void {
		this.db.query("DELETE FROM wiki_turn_notes WHERE COALESCE(sent_at, ended_at) < ?").run(before);
		this.db.query("DELETE FROM wiki_notes WHERE at < ? AND state = 'sent'").run(before);
	}

	// ---- deliveries ----

	getDelivery(deliveryId: number): DeliveryRow | undefined {
		return this.deliveries.get({ deliveryId });
	}

	listDeliveries(filter: { originKey?: string; state?: DeliveryState } = {}): DeliveryRow[] {
		return this.deliveries.list(filter, "ORDER BY delivery_id");
	}

	/**
	 * Confirmed first-part deliveries other origins posted into a thread, oldest first — answers the
	 * thread's own session has never seen (the root's answers come from the parent channel's origin).
	 */
	listThreadForeignDeliveries(threadRef: string, excludeOriginKey: string, limit: number): DeliveryRow[] {
		const foreign = "AND origin_key != ? ORDER BY delivery_id DESC LIMIT ?";
		return this.deliveries.list({ threadRef, state: "confirmed", part: 0 }, foreign, excludeOriginKey, limit).reverse();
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
		return tally(this.db.query("SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state").all());
	}

	/** Inflight rows left by a dead process back to pending, for re-delivery: the boot recovery, and the daemon sweep. */
	recoverInflight(): number {
		if (!this.deliveries.has({ state: "inflight" })) return 0;
		const again = { state: "pending", redelivered: true, nextAt: this.clock.now() } as const;
		return this.deliveries.update({ state: "inflight" }, again);
	}

	/** Claimed rows a pump did not get to attempt, back as they were: nothing was tried, so `redelivered` stays off. */
	releaseClaimed(ids: readonly number[]): void {
		const now = this.clock.now();
		const write = this.db.transaction(() => {
			for (const id of ids) this.applyEvent(this.requireDelivery(id), "release", now);
		});
		write.immediate();
	}

	/**
	 * Expires pending rows older than 24h. failed_ambiguous rows are never touched. Each expired row waits for its
	 * platform's adapter in `takeExpired` (its thread's status is finished there). Returns how many expired.
	 */
	sweepExpired(): number {
		const now = this.clock.now();
		const stale = "AND created_at <= ?";
		if (!this.deliveries.has({ state: "pending" }, stale, now - FRESHNESS_MS)) return 0;
		const expire = this.db.transaction(() =>
			this.deliveries
				.list({ state: "pending" }, stale, now - FRESHNESS_MS)
				.map((row) => this.applyEvent(row, "expire_check", now))
				.filter((row) => row.state === "expired"),
		);
		const expired = expire.immediate();
		// Rows of a platform no adapter takes would wait forever: only the newest are kept; the trimmed ones are reported.
		this.expiredUnfinished.push(...expired);
		const dropped = this.expiredUnfinished.splice(0, Math.max(0, this.expiredUnfinished.length - EXPIRED_HANDOFF_MAX));
		if (dropped.length > 0) observe(() => this.hooks.onExpiredDropped?.(dropped));
		return expired.length;
	}

	/** The rows `sweepExpired` expired whose thread ref posts to `platform` (all without one), each handed over once. */
	takeExpired(platform?: ChatPlatform): DeliveryRow[] {
		const forPlatform = (row: DeliveryRow) => platform === undefined || platformOfThreadRef(row.threadRef) === platform;
		const taken = this.expiredUnfinished.filter(forPlatform);
		// Marked in the ledger, so a reopen never hands them over again.
		if (taken.length > 0)
			this.deliveries.update({ deliveryId: taken.map((row) => row.deliveryId) }, { expiredHandedAt: this.clock.now() });
		this.expiredUnfinished = this.expiredUnfinished.filter((row) => !taken.includes(row));
		return taken;
	}

	/** Expires pending deliveries of removed platforms at boot: no adapter will ever take them. */
	closeRemovedPlatformDeliveries(prefixes: readonly string[]): DeliveryRow[] {
		const removed = `AND (${prefixes.map(() => "origin_key LIKE ?").join(" OR ")})`;
		const likes = prefixes.map((prefix) => `${prefix}%`);
		if (!this.deliveries.has({ state: "pending" }, removed, ...likes)) return [];
		const write = this.db.transaction(() =>
			this.deliveries
				.list({ state: "pending" }, removed, ...likes)
				.map((row) => this.writeDelivery(row, { ...row, state: "expired" }, "platform removed")),
		);
		return write.immediate();
	}

	/**
	 * Sweeps stale rows, then moves up to `limit` due pending deliveries (next_at <= now) to inflight and returns them.
	 * With `platform` only the rows whose thread ref posts to that platform are taken (monitor and lane answers
	 * included: their thread ref is a chat conversation like any other); the rest stay pending for their adapter.
	 */
	claimDue(limit = 20, platform?: ChatPlatform): DeliveryRow[] {
		const now = this.clock.now();
		this.sweepExpired();
		const pending = { state: "pending" } as const;
		const due: [string, ...Cell[]] = [duePendingTail(platform), now, limit];
		if (!this.deliveries.has(pending, ...due)) return [];
		const claim = (row: DeliveryRow): DeliveryRow => this.applyEvent(row, "claim", now);
		const write = this.db.transaction(() => this.deliveries.list(pending, ...due).map(claim));
		return write.immediate();
	}

	/** The send went out; in the same transaction the peer bots it mentions become calls (`recordPeerCalls`). */
	confirmDelivery(deliveryId: number): DeliveryRow {
		const write = this.db.transaction(() => {
			const now = this.clock.now();
			const row = this.requireDelivery(deliveryId);
			const confirmed = this.applyEvent(row, "confirmed", now);
			if (row.state !== "confirmed" && confirmed.state === "confirmed") this.recordPeerCalls(confirmed, now);
			return confirmed;
		});
		return write.immediate();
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
					`SELECT thread_ref AS threadRef, peer_user_id AS peerUserId, MIN(call_id) AS firstId, MIN(called_at) AS firstAt
					 FROM peer_calls WHERE state = 'pending'
					 GROUP BY thread_ref, peer_user_id HAVING MIN(called_at) <= ? ORDER BY firstId`,
				)
				.all(now - policy.silenceMs) as Array<{
				threadRef: string;
				peerUserId: string;
				firstId: number;
				firstAt: number;
			}>;
			let alerts = 0;
			for (const { threadRef, peerUserId, firstId, firstAt } of due) {
				this.db
					.query(
						"UPDATE peer_calls SET state = 'alerted', settled_at = ? WHERE thread_ref = ? AND peer_user_id = ? AND state = 'pending'",
					)
					.run(now, threadRef, peerUserId);
				const thread = parseThreadRef(threadRef);
				const platform = platformOfThreadRef(threadRef);
				if (thread === undefined || platform === undefined) continue;
				const name = policy.peers.find((peer) => peer.userId === peerUserId)?.name ?? peerUserId;
				const minutes = Math.floor((now - firstAt) / 60_000);
				const originKey = chatOriginKey({
					platform,
					kind: "ch",
					conversationId: thread.channel,
					threadId: thread.threadTs,
				});
				const canonicalOpRef = `${PEER_SILENCE_OP_PREFIX}${firstId}`;
				// The first notice expired undelivered: its opRef still names that row, so the re-alert needs a fresh one.
				const expired = this.deliveries.has({ originKey, opRef: canonicalOpRef, part: 0, state: "expired" });
				const opRef = expired ? `${canonicalOpRef}:${now}` : canonicalOpRef;
				this.insertDelivery(
					{ originKey, opRef, threadRef },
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
		const { threadRef, deliveryId, body } = row;
		for (const { userId: peerUserId } of policy.peers) {
			const tokens = [`<@${peerUserId}>`, `<@!${peerUserId}>`, mentionToken(peerUserId)];
			if (!tokens.some((token) => body.includes(token))) continue;
			const once = "ON CONFLICT(delivery_id, peer_user_id) DO NOTHING";
			insertInto(this.db, "peer_calls", { threadRef, peerUserId, deliveryId, calledAt: now }, once);
		}
	}

	/** Records how far a multi-message answer got (`replyTs` undefined keeps the stored one). */
	private setResumePoint(deliveryId: number, sentParts: number, replyTs: string | undefined): DeliveryRow {
		const [row] = this.deliveries.patch({ deliveryId }, { sentParts, replyTs });
		return required(row, "not_found", `delivery ${deliveryId}`);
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
		const write = this.db.transaction(() => {
			const row = this.applyEvent(this.requireDelivery(deliveryId), "rate_limited", this.clock.now(), error, retry.at);
			return row.state === "pending" ? this.setResumePoint(deliveryId, retry.sentParts, retry.replyTs) : row;
		});
		return write.immediate();
	}

	/**
	 * Write-ahead before the one automatic resend after channel history showed the failed part absent: marks the row
	 * as auto-resent and records the resume point (`sentParts`, `replyTs`) in the same transaction. A second call or a
	 * row no longer in flight throws `invalid_transition`.
	 */
	markAutoResend(deliveryId: number, sentParts = 0, replyTs?: string): DeliveryRow {
		const write = this.db.transaction(() => {
			const row = this.requireDelivery(deliveryId);
			if (row.state !== "inflight") throw new StoreError("invalid_transition", `delivery ${row.state} on auto_resend`);
			this.applyEvent(row, "auto_resend", this.clock.now());
			return this.setResumePoint(deliveryId, sentParts, replyTs);
		});
		return write.immediate();
	}

	/**
	 * Write-ahead before a resend continues after channel history confirmed more of a multi-message answer: records
	 * the new resume point (`sentParts`, `replyTs`) on the in-flight row without a state change, so a crash before the
	 * rest goes out leaves the confirmed parts on the row. A row no longer in flight, or a point not past the stored
	 * one, throws `invalid_transition`.
	 */
	markDeliveryProgress(deliveryId: number, sentParts: number, replyTs?: string): DeliveryRow {
		const write = this.db.transaction(() => {
			const row = this.requireDelivery(deliveryId);
			if (row.state !== "inflight") throw new StoreError("invalid_transition", `delivery ${row.state} on progress`);
			if (!Number.isInteger(sentParts) || sentParts <= row.sentParts)
				throw new StoreError("invalid_transition", "delivery progress must move forward");
			return this.setResumePoint(deliveryId, sentParts, replyTs);
		});
		return write.immediate();
	}

	/**
	 * A send whose outcome is unknown. Sticky; never resent or expired automatically (the owner resolves it with
	 * `jabbu-pocket deliveries ack|resend`). `sentParts` records how much of a multi-message answer was already out, so a
	 * `resend` continues after them instead of posting them twice, and `replyTs` (the first part's id of a top-level
	 * answer) is kept so the resent parts reply under it.
	 */
	markAmbiguous(deliveryId: number, error: string, sentParts = 0, replyTs?: string): DeliveryRow {
		const write = this.db.transaction(() => {
			const row = this.applyEvent(this.requireDelivery(deliveryId), "ambiguous", this.clock.now(), error);
			if (row.state !== "failed_ambiguous" || sentParts === 0) return row;
			return this.setResumePoint(deliveryId, sentParts, replyTs);
		});
		return write.immediate();
	}

	/** Hold + owner notice in one transaction (nested calls run as savepoints): a notice failure leaves the row `inflight`. */
	markAmbiguousWithNotice(
		deliveryId: number,
		error: string,
		sentParts = 0,
		replyTs?: string,
		ownerUserId?: string,
	): boolean {
		const write = this.db.transaction(() => {
			this.markAmbiguous(deliveryId, error, sentParts, replyTs);
			return this.noticeAmbiguous(deliveryId, ownerUserId);
		});
		return write.immediate();
	}

	// ---- owner resolution of held deliveries (`jabbu-pocket deliveries`) ----

	/** The held rows waiting for the owner, oldest id first. */
	listAmbiguous(): DeliveryRow[] {
		return listAmbiguousDeliveries(this.db);
	}

	/** Whether an earlier delivery for this thread is held (`failed_ambiguous`). */
	hasHeldDelivery(threadRef: string, beforeDeliveryId: number): boolean {
		return this.deliveries.has({ threadRef, state: "failed_ambiguous" }, "AND delivery_id < ?", beforeDeliveryId);
	}

	/**
	 * Whether an earlier delivery for this thread is still waiting to go out (`pending`, whatever its `next_at`):
	 * a later row for the same thread waits behind it instead of overtaking it (round 42 D-F3). A held
	 * (`failed_ambiguous`) row does not block: the hold is the owner's to resolve, and later rows still go out.
	 */
	hasEarlierPending(threadRef: string, beforeDeliveryId: number): boolean {
		return this.deliveries.has({ threadRef, state: "pending" }, "AND delivery_id < ?", beforeDeliveryId);
	}

	/**
	 * `ack` closes a held row as arrived; `resend` puts it back in the queue now with the duplicate-warning header and
	 * keeps `sentParts`/`replyTs`, so the resend posts only what never went out. Anything else throws `invalid_transition`.
	 */
	resolveAmbiguous(deliveryId: number, how: "ack" | "resend"): DeliveryRow {
		const write = this.db.transaction(() => this.applyEvent(this.requireDelivery(deliveryId), how, this.clock.now()));
		return write.immediate();
	}

	/**
	 * Tells the owner once that a row is held: one `ambiguous-notice:<id>` delivery into the held row's own thread,
	 * naming both commands (plus an owner mention outside a 1:1). A notice that is held itself gets none — the owner
	 * already knows — and a repeated call inserts nothing. Returns whether a notice was inserted.
	 */
	noticeAmbiguous(deliveryId: number, ownerUserId: string | undefined): boolean {
		const write = this.db.transaction(() => {
			const held = this.requireDelivery(deliveryId);
			if (held.state !== "failed_ambiguous" || held.opRef.startsWith(AMBIGUOUS_NOTICE_OP_PREFIX)) return false;
			const opRef = `${AMBIGUOUS_NOTICE_OP_PREFIX}${deliveryId}`;
			if (this.deliveries.has({ originKey: held.originKey, opRef, part: 0 })) return false;
			const dm = parseChatOrigin(held.originKey)?.kind === "dm";
			const at = dm || ownerUserId === undefined ? "" : `${mentionToken(ownerUserId)} `;
			this.insertDelivery(
				{ originKey: held.originKey, opRef, threadRef: held.threadRef },
				0,
				`${at}⚠️ 전달 불확실 — 답장이 나갔는지 확인할 수 없습니다. 이미 도착했다면 \`jabbu-pocket deliveries ack ${deliveryId}\`, 다시 보내려면 \`jabbu-pocket deliveries resend ${deliveryId}\``,
			);
			return true;
		});
		return write.immediate();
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
		const write = this.db.transaction(() => {
			this.ensureOrigin(input.originKey, input.sessionDir);
			this.lanes.insert({
				...input,
				title: this.redact(input.title),
				history: [{ at: now, event: "created" }],
				createdAt: now,
				updatedAt: now,
			});
		});
		write.immediate();
		return this.requireLane(input.name);
	}

	getLane(name: string): LaneRow | undefined {
		return this.lanes.get({ name });
	}

	getLaneByThread(threadRef: string): LaneRow | undefined {
		return this.lanes.get({ threadRef });
	}

	getLaneByOrigin(originKey: string): LaneRow | undefined {
		return this.lanes.get({ originKey });
	}

	/**
	 * The lanes, oldest first. `settled` (name → `updated_at`): a closed lane remembered at the `updated_at` it still has
	 * is left out, so its JSON is not read. `status` and `settled` narrow together.
	 */
	listLanes(filter: { status?: LaneStatus; settled?: ReadonlyMap<string, number> } = {}): LaneRow[] {
		const { status, settled } = filter;
		const order = "ORDER BY created_at, name";
		if (settled === undefined) return this.lanes.list({ status }, order);
		// `name <US> updated_at` strings: a row matching one has not changed since it was found settled.
		const stamps = [...settled].map(([name, at]) => `${name}\u001f${at}`);
		const unsettled = `AND (status != 'closed' OR name || char(31) || updated_at NOT IN (SELECT value FROM json_each(?)))`;
		return this.lanes.list({ status }, `${unsettled} ${order}`, JSON.stringify(stamps));
	}

	/** Durations (ms) of recently closed lanes ({@link laneDurationSamples}). */
	laneDurationSamples(): number[] {
		return laneDurationSamples(this.db, this.clock.now());
	}

	/** Lanes that still occupy a slot of the concurrency cap (everything but `closed`). */
	countOpenLanes(): number {
		return this.lanes.count({}, "AND status != 'closed'");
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
		// A closed lane stays closed: its `updated_at` is its close time, so patching it (e.g. discarding its
		// land record) must not move it — `laneDurationSamples` reads `updated_at - created_at` as the duration.
		const updatedAt = current.status === "closed" && status === "closed" ? current.updatedAt : now;
		const [row] = this.lanes.patch(
			{ name: current.name },
			{ status, history: history.slice(-MAX_LANE_HISTORY), meta: { ...current.meta, ...metaPatch }, updatedAt },
		);
		return required(row, "not_found", `lane ${current.name}`);
	}

	private requireLane(name: string): LaneRow {
		return required(this.getLane(name), "not_found", `lane ${name}`);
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
		return this.laneReservations.insert({ ...input, after: [...input.after], createdAt: this.clock.now() });
	}

	getLaneReservation(id: number): LaneReservation | undefined {
		return this.laneReservations.get({ id });
	}

	/** Reservations in any of `states`, oldest first. */
	listLaneReservations(states: readonly ReservationState[]): LaneReservation[] {
		return this.laneReservations.list({ state: states }, "ORDER BY id");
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
		// A `notice` key clears the stored one even when its value is undefined.
		const notice = "notice" in patch ? (patch.notice ?? null) : undefined;
		return this.laneReservations.update({ id, state: from }, { state: to, notice, laneName: patch.laneName }) > 0;
	}

	// ---- internals ----

	private requireOrigin(originKey: string): OriginRow {
		return required(this.getOrigin(originKey), "unknown_origin", originKey);
	}

	private requireInbound(platformMessageId: string): InboundRow {
		return required(this.getInbound(platformMessageId), "not_found", `inbound ${platformMessageId}`);
	}

	private requireDelivery(deliveryId: number): DeliveryRow {
		return required(this.getDelivery(deliveryId), "not_found", `delivery ${deliveryId}`);
	}

	private closeDispatched(originKey: string, opRef: string, to: "answered" | "failed_notified", reason?: string): void {
		assertInboundTransition("dispatched", to);
		this.inbound.update({ originKey, opRef, state: "dispatched" }, { state: to, failReason: reason ?? null });
	}

	private insertDelivery(input: DeliveryTarget, part: number, body: string): DeliveryRow {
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
		const next = transitionDelivery(row, event, now, retryAt);
		if (next === row) return row;
		const written = this.writeDelivery(row, next, error === undefined ? undefined : this.redact(error));
		// A delivery expires exactly once: an expired notice re-arms the alert it carried instead of consuming it.
		if (next.state === "expired") this.rearmExpiredNotice(row);
		return written;
	}

	private writeDelivery(row: DeliveryRow, next: DeliveryFacts, error: string | undefined): DeliveryRow {
		const [written] = this.deliveries.patch({ deliveryId: row.deliveryId }, deliveryUpdate(next, error));
		if (next.state !== row.state) this.emitDeliveryState(row.deliveryId, row.state, next.state);
		return required(written, "not_found", `delivery ${row.deliveryId}`);
	}

	/** A failing observer (e.g. a full disk under the logger) must never abort or roll back a ledger transition. */
	private emitDeliveryState(deliveryId: number, from: DeliveryState | "new", to: DeliveryState): void {
		observe(() => this.hooks.onDeliveryState?.({ deliveryId, from, to }));
	}
}

export function openStore(options: StoreOptions): Store {
	return new Store(options);
}

export { DeliveryLedger, openDeliveryLedger } from "./delivery-ledger";
