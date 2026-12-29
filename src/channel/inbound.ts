// Inbound steps of a chat adapter: addressing, card replies, the core records, thread-link tokens and the peer-bot
// limits. Platform work (ids, posting, the status message) comes in as callbacks.
import type { PeerBotConfig } from "../config";
import { parseThreadRef, THREAD_LINK_PREFIX, withFiles } from "../core/normalize";
import { parseCommand } from "../core/types";
import type { Logger } from "../log";
import { errorFields, errorText, withoutRedeliveredMark } from "./text";
import type { CoreSink, InboundMessage, IngestOutcome, PeerInboundMessage, StatusStart } from "./types";

/** Posted once in a thread whose peer-input cap was hit; mentions no bot. */
export const PEER_HOP_NOTICE = "피어 대화 상한에 닿았습니다. 이어 가려면 오너가 말해 주세요.";
/** Default per-thread cap on peer input (`peerHopLimit` unset). */
export const DEFAULT_PEER_HOP_LIMIT = { turns: 3, windowMinutes: 30 } as const;

/** Peer bots an adapter accepts (`channels.discord.peerBots`); `wakeCommand` wakes a sleeping one (`src/discord/peer-wake.ts`). */
export type PeerBotList = ReadonlyArray<PeerBotConfig>;

/** The answer to a reply under a settled card whose asking thread was deleted: nothing can be posted there any more. */
const ASKED_THREAD_GONE = "물었던 스레드가 지워져 이 답글을 넘기지 못했습니다. 이어 가려면 채널에 새로 써 주세요.";

/** Logs a redelivery and reports it. */
export function duplicate(log: Logger, id: string): IngestOutcome {
	log.info("inbound_duplicate", { id });
	return "duplicate";
}

/** `handleMessage`: a failed message is logged and reported (the backfill re-reaches it), never thrown. */
export async function guardInbound(
	log: Logger,
	where: Record<string, string>,
	onFailure: (() => void) | undefined,
	run: () => Promise<unknown>,
): Promise<void> {
	try {
		await run();
	} catch (err) {
		log.error("inbound_failed", { ...where, ...errorFields(err) });
		try {
			onFailure?.();
		} catch (cbErr) {
			log.warn("inbound_failure_callback_failed", { error: errorText(cbErr) });
		}
	}
}

/**
 * Addressing in a channel: a mention, a mention-free channel's root (not a thread the bot never took, e.g. a peer's) or
 * a thread the bot knows (under `requireMention` only in a mention-free channel). A message for a peer is not addressed.
 */
export function isChannelMessageAddressed(
	core: CoreSink,
	input: {
		mentioned: boolean;
		forPeer: boolean;
		threadRef: string | undefined;
		requireMention: boolean;
		mentionFree: boolean;
	},
): boolean {
	const { mentioned, threadRef } = input;
	const known =
		threadRef !== undefined && (input.mentionFree || !input.requireMention) && core.knowsThread?.(threadRef);
	const audible = mentioned || (threadRef === undefined ? input.mentionFree : known === true);
	return audible && !input.forPeer;
}

/**
 * An owner reply in a card's thread: a pending card is settled by it, a settled card's reply and a command go to the
 * asking conversation (`begin` starts their status). `collect` fetches the reply's files (absent: it has none), only for
 * a card that is there to take them. A message for a thread that is `gone` is not recorded: its turn would answer
 * nowhere, so `notice` says so under the reply. `undefined`: no card behind the thread.
 */
export async function settleCardReply(
	core: CoreSink,
	log: Logger,
	reply: { threadRef: string; platformMessageId: string; text: string; injected: boolean },
	collect: (() => Promise<string[]>) | undefined,
	begin: (threadRef: string, originKey: string, showStatus: StatusStart) => Promise<void>,
	asked: {
		gone: (threadRef: string, originKey: string) => Promise<boolean>;
		notice: (text: string) => Promise<unknown>;
	},
): Promise<IngestOutcome | undefined> {
	let result = core.onCardReply?.(collect === undefined ? reply : { ...reply, files: "unfetched" });
	let files: string[] = [];
	if (result?.kind === "needs_files" && collect !== undefined) {
		files = await collect();
		result = core.onCardReply?.({ ...reply, files });
	}
	if (result === undefined || result.kind === "needs_files") return undefined;
	if (result.kind === "injected_rejected") return "card_rejected";
	if (result.kind === "duplicate") return duplicate(log, reply.platformMessageId);
	if (result.kind === "settled") return "recorded";
	const { threadRef, platformMessageId } = reply;
	const text = withFiles(reply.text, files);
	const routed = result.threadRef ?? threadRef;
	const command = (parseCommand(text)?.kind ?? "followup") !== "followup";
	if (!command && result.threadRef !== undefined && (await asked.gone(routed, result.originKey))) {
		log.info("card_reply_thread_gone", { id: platformMessageId, origin: result.originKey, thread: routed });
		await asked.notice(ASKED_THREAD_GONE);
		return "dropped";
	}
	const inbound = {
		platformMessageId,
		originKey: result.originKey,
		text,
		threadRef: routed,
		ownerVerified: true,
	} as const;
	return recordInbound(core, log, inbound, (_thread, showStatus, originKey) => begin(routed, originKey, showStatus));
}

/** Records an owner message; a new one gets its status, shown unless it is a command other than a follow-up. */
export async function recordInbound(
	core: CoreSink,
	log: Logger,
	inbound: InboundMessage,
	begin: (thread: { channel: string; threadTs: string }, showStatus: StatusStart, originKey: string) => Promise<void>,
): Promise<IngestOutcome> {
	const outcome = await core.onInbound(inbound);
	if (outcome?.duplicate) return duplicate(log, inbound.platformMessageId);
	const parsed = parseThreadRef(inbound.threadRef);
	// A message a restart drain holds back still gets its 👀, but no status: no turn of this process will end it.
	const held = outcome?.held === true;
	if (parsed !== undefined && (!held || core.isDraining?.() === true)) {
		const originKey = core.inboundOrigin?.(inbound.platformMessageId) ?? inbound.originKey;
		const isTurn = !held && (parseCommand(inbound.text)?.kind ?? "followup") === "followup";
		await begin(parsed, isTurn && outcome?.held === "quota" ? "later" : isTurn, originKey);
	}
	return "recorded";
}

/**
 * Records a peer bot message under the thread's hop cap; `notice` posts the cap notice once per cap episode.
 * `undefined`: recorded, the caller starts its status; `"held"`: recorded but frozen, so no status.
 */
export async function recordPeerInbound(
	core: CoreSink,
	log: Logger,
	inbound: PeerInboundMessage,
	limit: { turns: number; windowMinutes: number },
	drop: (reason: string) => IngestOutcome,
	notice: () => Promise<unknown>,
): Promise<IngestOutcome | "held" | undefined> {
	const outcome = core.onPeerInbound?.(inbound, { turns: limit.turns, windowMs: limit.windowMinutes * 60_000 });
	if (outcome === undefined) return drop("peer_unsupported");
	if (outcome.duplicate) return duplicate(log, inbound.platformMessageId);
	if (outcome.dropped === undefined) return outcome.held === undefined ? undefined : "held";
	drop(outcome.dropped);
	// No bot mention in the notice: it must not invite another peer reply.
	if (outcome.dropped === "peer_hop_cap" && outcome.notice === true) {
		// The core already marked this episode told: a failed post must re-arm it, or the cap stays silent.
		if ((await notice()) === false) core.onPeerNoticeFailed?.(inbound.threadRef);
	}
	return "dropped";
}

/** Longest permalink an adapter returns: `https://discord.com/channels/` and three ids of up to 20 digits. */
const PERMALINK_MAX = 91;
const LINK_LABEL = "스레드 보기";
/**
 * A link's label and URL are each held by copies of one Unicode noncharacter, which no text carries: a split or a cut
 * through them still leaves pieces known as this link's. There are 16 for labels (from U+FDD0) and 16 for URLs (from
 * U+FDE0), so a body's links past the 16th are dropped.
 */
const HOLDER_COUNT = 16;
const LABEL_HOLDER = 0xfdd0;
const URL_HOLDER = LABEL_HOLDER + HOLDER_COUNT;
const HOLDER_RUN = /([\uFDD0-\uFDEF])\1*/g;
/** A link left without its permalink: whole, cut at a part's or a field's end, a table cell's label, or the rest of a split one. */
const EMPTY_LINK = /(?: ·)? ?\[?[\uFDD0-\uFDDF]+(?:\]\(?(?:[\uFDE0-\uFDEF]+[)…]?)?)?|[\uFDE0-\uFDEF]+\)?/g;
/** What a part or a card field made of nothing but a failed link says: a chat refuses an empty one. */
const LINK_MISSING_TEXT = "(스레드 링크를 찾지 못했습니다)";

/**
 * Each `{{thread-link:<conversation>:<id>}}` the ledger left (log copy, steered-thread pointer) as a link of one fixed
 * length in `body`. The caller renders and chunks `body`, then runs `fill` over every part in order: it puts in
 * ` · [스레드 보기](<permalink>)`, or nothing when the permalink failed. So the part boundaries never depend on whether
 * a lookup worked this time, and a resume (`sentParts` counts the first send's parts) cuts where the first send did.
 */
export async function resolveThreadLinks(
	body: string,
	pattern: RegExp,
	log: Logger,
	permalink: (conversationId: string, id: string) => Promise<string | undefined>,
): Promise<{ body: string; fill: (part: string) => string }> {
	if (!body.includes(THREAD_LINK_PREFIX)) return { body, fill: (part) => part };
	const urls: Array<string | undefined> = [];
	let out = "";
	let last = 0;
	for (const match of body.matchAll(pattern)) {
		out += body.slice(last, match.index);
		last = match.index + match[0].length;
		const [, conversationId = "", id = ""] = match;
		if (urls.length === HOLDER_COUNT) {
			log.warn("thread_link_dropped", { channel: conversationId, limit: HOLDER_COUNT });
			continue;
		}
		const held = (from: number, length: number) => String.fromCharCode(from + urls.length).repeat(length);
		out += ` · [${held(LABEL_HOLDER, LINK_LABEL.length)}](${held(URL_HOLDER, PERMALINK_MAX)})`;
		let url: string | undefined;
		try {
			url = await permalink(conversationId, id);
		} catch (err) {
			log.warn("permalink_failed", { channel: conversationId, error: errorText(err) });
		}
		urls.push(url);
	}
	/** How much of a label or URL split across parts is out already, by its holder. */
	const placed = new Map<string, number>();
	const fill = (part: string): string => {
		const filled = part
			.replace(HOLDER_RUN, (run, holder: string) => {
				const at = holder.charCodeAt(0);
				const url = urls[(at - LABEL_HOLDER) % HOLDER_COUNT];
				if (url === undefined) return run;
				const [text, length] = at < URL_HOLDER ? [LINK_LABEL, LINK_LABEL.length] : [url, PERMALINK_MAX];
				const from = run.length === length ? 0 : (placed.get(holder) ?? 0);
				placed.set(holder, (from + run.length) % length);
				return text.slice(from, from + run.length);
			})
			.replace(EMPTY_LINK, "");
		if (withoutRedeliveredMark(filled).trim() !== "" || withoutRedeliveredMark(part).trim() === "") return filled;
		return `${filled.trimEnd()}${filled.trim() === "" ? "" : "\n"}${LINK_MISSING_TEXT}`;
	};
	return { body: out + body.slice(last), fill };
}
