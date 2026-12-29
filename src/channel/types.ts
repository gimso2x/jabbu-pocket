// Platform-neutral contract between an adapter and the core (inbound, verdicts, delivery ledger).
import type { CommandKind } from "../core/types";
import type { PeerInboundOutcome } from "./peer-outcome";
import type { ActionButton } from "./port";

/** What the core receives for an accepted owner message. Structurally what the store's recordInbound needs, plus the thread. */
export interface InboundMessage {
	platformMessageId: string;
	originKey: string;
	text: string;
	threadRef: string;
	ownerVerified: true;
	/** Put in by `jabbu-pocket inject` (`OwnerIngest.injected`): the ledger keeps it, and such a row never answers an ask card. */
	injected?: boolean | undefined;
}

/**
 * What the core receives for an accepted peer bot message. Its own type, without `ownerVerified`: it can never be
 * passed where an owner message is expected.
 */
export interface PeerInboundMessage {
	platformMessageId: string;
	originKey: string;
	/** Header and fenced body (see `normalizePeerInbound`). */
	text: string;
	threadRef: string;
	peer: { userId: string; name: string };
}

/**
 * `held`: recorded but no turn runs now, so the adapter shows no ⏳ status or "🔄 title". `true`: nothing is shown (a
 * paused lane keeps the row); `"quota"`: a provider limit holds it, so it gets its 👀 now and its ⏳ when its turn starts.
 */
type InboundResult = { duplicate?: boolean; held?: boolean | "quota" } | undefined;

/** The ⏳ of a new message: at once, `"later"` with its turn (only the 👀 now), or never (a command, a drain). */
export type StatusStart = boolean | "later";
/** The adapter's whole view of the core. Owner input arrives through `onInbound`, peer bot input through `onPeerInbound`. */
export interface CoreSink {
	/**
	 * A peer bot's request. The core decides what the adapter cannot see: a duplicate, a work lane's thread
	 * (`peer_in_lane_thread`) and the thread's hop cap (`peer_hop_cap`; `notice` is true exactly once per cap episode,
	 * the adapter then posts the cap notice). A failed cap-notice post re-arms through `onPeerNoticeFailed`.
	 */
	onPeerInbound?(message: PeerInboundMessage, hop: { turns: number; windowMs: number }): PeerInboundOutcome;
	onPeerArrived?(threadRef: string): void; // a mentioned peer post just arrived, before its parts finish gathering
	/** The cap notice post failed: the core re-arms the notice, so the next capped peer message retries it. */
	onPeerNoticeFailed?(threadRef: string): void;
	/**
	 * A peer bot posted in `threadRef` at `at` (the post's own time), whether or not the bot takes the post (no mention,
	 * muted thread, hop cap): it answers this bot's earlier calls to that peer there (peer silence alert).
	 */
	onPeerSeen?(seen: { threadRef: string; peerUserId: string; at: number }): void;
	/** `duplicate: true` (redelivery of a message already recorded) suppresses the 👀 and the status message. */
	onInbound(message: InboundMessage): Promise<InboundResult> | InboundResult;
	/** Ephemeral reply text; `undefined` sends an empty ack because the answer is posted as its own message. */
	onCommand(command: {
		command: CommandKind;
		/** Text after the slash command (`""` when none). */
		arg: string;
		originKey: string;
		channel: string;
		userId: string;
	}): Promise<string | undefined> | string | undefined;
	onAction(action: {
		actionId: string;
		value?: string | undefined;
		userId: string;
		channel?: string | undefined;
		messageTs?: string | undefined;
		interactionId?: string | undefined;
		replyEphemeral?: ((text: string) => Promise<void>) | undefined;
	}): Promise<void> | void;
	/** Owner thread reply to an approval card: settled, duplicate, routed to asking origin, or injected_rejected. */
	onCardReply?(reply: {
		threadRef: string;
		platformMessageId: string;
		text: string;
		/** Notes of the files sent with it; `"unfetched"`: there are some, fetched only if the answer is `needs_files`. */
		files?: readonly string[] | "unfetched" | undefined;
		injected?: boolean | undefined;
	}):
		| { kind: "settled" }
		| { kind: "duplicate" }
		| { kind: "route"; originKey: string; threadRef?: string | undefined }
		| { kind: "needs_files" }
		| { kind: "injected_rejected" }
		| undefined;
	/** Whether the bot already takes part in this thread, so an unaddressed owner reply in a channel thread counts. */
	knowsThread?(threadRef: string): boolean;
	/** Whether this platform message id (`<conversation>:<message id>`) was recorded as inbound: an edit needs its original. */
	hasInbound?(platformMessageId: string): boolean;
	/** The text the inbound row of this platform message id was recorded with (`undefined`: no such row). */
	inboundText?(platformMessageId: string): string | undefined;
	/** The origin the inbound row was recorded under (a lane thread's: the lane's): its status is that origin's turn. */
	inboundOrigin?(platformMessageId: string): string | undefined;
	/** True while a restart drain holds dispatch: a message taken now waits for the next process (no typing shown). */
	isDraining?(): boolean;
}

/**
 * What the ledger says of one tracked message when a delivery finishes its thread's status. `open`: its own turn still
 * waits, runs, or has an answer to post, so this delivery ends nothing for it; `closed`: it ends with this delivery;
 * `cancelled`: this delivery's command dropped it.
 */
export type RowFate = "open" | "closed" | "cancelled";
/** `DeliverySource.rowFate` of one delivery. */
export type FateOf = (rowId: string) => RowFate;

export interface DeliveryItem {
	deliveryId: number;
	originKey: string;
	threadRef: string;
	body: string;
	redelivered: boolean;
	/** Other threads whose rows were closed by the same op (steered messages): their status is finished too. */
	finishThreadRefs?: readonly string[] | undefined;
	/** Threads of rows the same op discarded (`queue drop`): their ⏳ ends as `🚫 취소됨` instead of ✅/⚠️. */
	cancelThreadRefs?: readonly string[] | undefined;
	/**
	 * False for output nobody asked for in that thread (a work lane's own report): a thread without a running status
	 * entry is then left alone instead of getting the post-restart ✅ reaction. Default true.
	 */
	finishUntracked?: boolean | undefined;
	/**
	 * A text sent while its turn still runs (interim delivery): the thread's status message and progress keep going,
	 * and the answer gets no elapsed-time footer. Default false.
	 */
	keepStatus?: boolean | undefined;
	/** Messages of this answer a rate-limited earlier send already posted: the send resumes after them. */
	sentParts?: number | undefined;
	/** Top-level answer resumed after part 1: the ts parts 2+ reply under. */
	replyTs?: string | null | undefined;
	/** The one automatic resend after a channel-history check found the failed part absent. */
	autoResent?: boolean | undefined;
	/** Buttons under the answer's last message (a `refreshButton` monitor's verbatim answer); an adapter without buttons ignores them. */
	buttons?: readonly ActionButton[] | undefined;
	/** Active preset tag (e.g. `프리셋: claude`) appended to the answer's footer line when a preset is in force. */
	presetFooter?: string | undefined;
}

/** Where a rate-limited send stopped and when the platform takes posts again. */
export type DeliveryRetry = { at: number; sentParts: number; replyTs?: string | undefined };

/** Implemented by the daemon on top of the store; the adapter never imports the mailbox or the store. */
export interface DeliverySource {
	claimDue(): Promise<DeliveryItem[]> | DeliveryItem[];
	/** Rows `claimDue` returned that the pump will not attempt (its batch budget ran out), back to pending as they
	 * were. Absent: they stay in flight until recovery, which marks them `redelivered`. */
	releaseClaimed?(deliveryIds: readonly number[]): Promise<void> | void;
	confirm(deliveryId: number): Promise<void> | void;
	/**
	 * `definitive`: nothing was posted (backoff and retry). `ambiguous`: a message may exist (sticky unless channel
	 * history proves it; never resent blindly). True when a definitive failure spent the retries (the row expired): the
	 * answer will not be sent. `sentParts` is how many messages of the answer were already out when it failed: a held row
	 * keeps it, so an owner `resend` skips them, and `replyTs` (a top-level answer's first part) so the resent rest
	 * replies under it.
	 */
	fail(
		deliveryId: number,
		error: string,
		outcome: "definitive" | "ambiguous",
		sentParts: number,
		replyTs?: string,
	): Promise<boolean | undefined> | boolean | undefined;
	/** Write-ahead marker before the one automatic resend after history showed the failed part absent. */
	recordAutoResend?(deliveryId: number, sentParts: number, replyTs?: string): Promise<unknown> | unknown;
	/** Write-ahead before a resend continues after history confirmed part of the answer: the row keeps `sentParts`/`replyTs`. */
	recordProgress?(deliveryId: number, sentParts: number, replyTs?: string): Promise<unknown> | unknown;
	/** This platform's rows the ledger expired since the last call (past the window while pending), handed over once.
	 * Absent: expiry finishes nothing. */
	takeExpired?(): Promise<DeliveryItem[]> | DeliveryItem[];
	hasHeld?(threadRef: string, beforeDeliveryId: number): boolean | Promise<boolean>;
	/** The fate of inbound row `rowId` under this delivery, read when asked. Absent: every message of the thread ends with it. */
	rowFate?(deliveryId: number, rowId: string): RowFate;
	hasEarlierPending?(threadRef: string, beforeDeliveryId: number): boolean | Promise<boolean>;
	repostIsIdempotent?: boolean; // a recovered repost cannot duplicate here (web keys its messages), so no hold is needed
	/** Rate limited (429 or still blocked): nothing more was posted; retry at `retry.at` without counting a failure.
	 * True when the defer expired the row past the freshness window: the answer will not be sent. */
	defer(deliveryId: number, error: string, retry: DeliveryRetry): Promise<boolean | undefined> | boolean | undefined;
}

export interface AdapterClock {
	now(): number;
}

/** What a single inbound event ended up as (`ingestRecovered`/`ingestOwner` report this). */
export type IngestOutcome =
	| "recorded"
	| "duplicate"
	| "dropped"
	/** An injected owner message in an approval/choice card's thread: refused, the card untouched. */
	| "card_rejected";
