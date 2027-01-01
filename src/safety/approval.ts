import {
	type ActionButton,
	type ChannelPort,
	DEFAULT_SECRET_MODAL_TTL_MS,
	type MessageRef,
	type OutboundMessage,
	type PostTarget,
	type SecretModalOptions,
	type SecretModalResult,
} from "../channel/port";
import type { ChannelRegistry } from "../channel/registry";
import { cutCodePointSafe } from "../channel/text";
import { isCommandText, shownAnswer, splitOwnerText, withFiles } from "../core/normalize";
import { type ChatPlatform, parseChatOrigin, platformOfConversationId } from "../core/origin-key";
import { parseCommand } from "../core/types";
import type { Logger } from "../log";
import { indexSecretValue, redact } from "../redact";
import type { CardAnswerStore } from "../store/card-answers";
import {
	APPROVAL_TITLE,
	approvalButtons,
	approvalCard,
	buttonLabel,
	CARD_BODY_LIMIT,
	CARD_LIMIT,
	choiceActionId,
	choiceMessage,
	FIELD_LIMIT,
	fullDetail,
	ledgerCard,
	parseApprovalActionId,
	parseChoiceActionId,
	retryButton,
	SUMMARY_LIMIT,
	shownText,
} from "./approval-card";
import {
	cutCounted,
	fullTextParts,
	mayOverflowCard,
	OVERFLOW_NOTICE,
	type Pause,
	postFullText,
	postPatiently,
} from "./approval-full-text";
import {
	type ApprovalDetail,
	type ApprovalOrigin,
	type CardReplyResult,
	type ChoiceCard,
	type ChoiceCardHandle,
	type ChoiceEvent,
	type ChoiceResult,
	type ChoiceSource,
	DETAIL_SECTIONS,
} from "./choice-types";
import { type AnyAsk, byKind, type CardRef, cardRefs, KINDS, OpenAsk, targetOf, threadRefOf } from "./open-ask";
import { OwnerClicks } from "./owner-clicks";

export {
	APPROVAL_ACTION_PREFIX,
	approvalActionId,
	CHOICE_ACTION_PREFIX,
	choiceActionId,
	FIELD_LIMIT,
	parseApprovalActionId,
	parseApprovalRetryActionId,
	parseChoiceActionId,
} from "./approval-card";
export type { ApprovalDetail, ApprovalOrigin, CardReplyResult };

export type ApprovalOutcome = "approved" | "denied" | "timeout";
/** What `ask` resolves to: a click/timeout outcome, or the owner's free-text thread reply on the card. */
export type ApprovalResult = ApprovalOutcome | { replied: string };

/** An unanswered card counts as denied after this long; the deadline is shown under its buttons. */
const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
/** The longest delay `setTimeout` keeps (2^31-1 ms, about 24.8 days); a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
/** How long before its deadline an unanswered card calls the owner once more. */
const REMINDER_LEAD_MS = 10 * 60 * 1000;
/** Characters of the request summary the reminder keeps. */
const REMINDER_SUMMARY_LIMIT = 200;

export interface ApprovalTimers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const realTimers: ApprovalTimers = {
	set: (fn, ms) => setTimeout(fn, ms),
	clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface ApprovalInput {
	approvalId: string;
	channel: string;
	messageTs: string;
	summary: string;
	createdAt: number;
	expiresAt: number;
	/** The conversation that asked and the thread the request came from (absent for lane/legacy callers). */
	originKey?: string | undefined;
	originThreadRef?: string | undefined;
	/** The card's sections as shown (redacted, cut); the dashboard reads them back. Only filled fields are stored. */
	detail?: ApprovalDetail | undefined;
	/** Which card this is, kept next to the sections (`detail_json`): the sweep rewrites the two differently. */
	kind?: "approval" | "choice" | undefined;
	/** Card and asking-thread permalinks; absent when the platform has none or the lookup failed. */
	cardUrl?: string | undefined;
	originUrl?: string | undefined;
}

export interface AutoChoiceInput {
	originKey?: string | undefined;
	threadRef?: string | undefined;
	question: string;
	chosen: string;
	createdAt: number;
}

/** A pending approval the sweep just expired, for its card rewrite (the mirror too, and `다시 요청` with a thread). */
export interface ExpiredApproval {
	channel: string;
	messageTs: string;
	summary: string;
	originThreadRef: string | null;
	mirrorRef: string | null;
	/** The recorded {@link ApprovalInput.kind}; absent on a row written before it was recorded. */
	kind?: string | null;
}

export interface ApprovalStore extends CardAnswerStore {
	createApproval(input: ApprovalInput): void;
	getApproval(approvalId: string):
		| {
				status: string;
				originKey: string | null;
				originThreadRef: string | null;
				replyTs: string | null;
				summary: string;
				mirrorRef: string | null;
		  }
		| undefined;
	/** Records one `ask` question that closed unanswered and what omp's fallback picked for it. */
	addAutoChoice(input: AutoChoiceInput): void;
	/** Records the mirror card (`<channel>:<ts>`) of a pending approval; false when it is no longer pending. */
	setApprovalMirrorRef(approvalId: string, mirrorRef: string): boolean;
	/** Settles a pending approval as `replied`; false when it was no longer pending (or already due). */
	replyApproval(approvalId: string, replyTs: string, text: string, now: number): boolean;
	decideApproval(approvalId: string, status: "approved" | "denied" | "expired", now: number): boolean;
	/** Expires due (or, with `due = false`, ALL) pending approvals and returns them for card updates. */
	expirePendingApprovals(now: number, due?: boolean): ExpiredApproval[];
}

/** The escalation channel of each platform that has one (Discord: `channels.discord.escalationChannelId`). */
export interface EscalationChannels {
	discord?: string | undefined;
}

export interface ApprovalBrokerOptions {
	/** Each card goes out on the port of its conversation's platform. */
	channels: ChannelRegistry;
	ownerUserId: string;
	/** The owner on each platform, for clicks on that platform's cards; a platform not listed uses `ownerUserId`. */
	platformOwners?: Partial<Record<ChatPlatform, string>> | undefined;
	/**
	 * The channel of each platform that receives the cards of that platform's requests that carry an origin (`ask` with
	 * `origin`); a platform without one: the origin's own channel.
	 */
	escalationChannel?: EscalationChannels | undefined;
	log: Logger;
	/** Durable ledger for approvals: survives restarts, double-click safe, expired rows are swept into cards. */
	store: ApprovalStore;
	clock?: { now(): number };
	/** The bot's zone (`config.timezone`): card deadlines and result times are `HH:MM` in it. */
	timezone: string;
	timeoutMs?: number;
	/** Injected so tests drive the timeout without waiting. */
	timers?: ApprovalTimers;
	/** An owner's answer (button, reply, form; no timeout, cancel or abort) closed a card of this thread. */
	onOwnerAnswered?: ((origin: { originKey: string; threadRef: string }) => void) | undefined;
}

/** Matches an entry against an optional turn opRef: omitted opRef matches whole-origin (legacy), while a turn opRef excludes cards owned by another turn. */
function matchesTurnOp(entryOpRef: string | undefined, opRef: string | undefined): boolean {
	return opRef === undefined || entryOpRef === undefined || entryOpRef === opRef;
}

/** Choice-card ledger rows expire this long after the card deadline so approval sweepers never race them. */
const CHOICE_LEDGER_GRACE_MS = 60_000;
/** First characters of every choice card body (choice.ts): how a ledger row without a kind tells a choice card. */
const CHOICE_HEADS = ["❓", "🔒"];
/** A free text held for the `input` dialog behind an "Other" row is used within this long, else dropped. */
const HELD_INPUT_TTL_MS = 60_000;
/** Sweeps a card stays queued for after its expiry rewrite failed, before it is dropped. */
const MAX_EXPIRY_RETRIES = 10;

/** The owner's text as a card input; `files` only when some came with it. */
function textEvent(text: string, files: readonly string[] = []): ChoiceEvent {
	return files.length === 0 ? { kind: "text", text } : { kind: "text", text, files };
}

/** A planned restart cut (`apply` past its drain limit) withdrew the pending card; the resumed turn may ask again. */
export const RESTART_CUT_CARD_TEXT = "⏹ 재시작으로 취소됨 — 이어가기 턴이 필요하면 다시 요청합니다";

type ApprovalEnd = ApprovalOutcome | "aborted" | "unattached";
const TIMEOUT_TEXT = "⌛ 시간 초과: 거절로 처리됨";
/** What each end of an approval means: the card's line, its ledger row, and what the tool call returns. */
const APPROVAL_ENDS: Record<
	ApprovalEnd,
	{ text: string; status: "approved" | "denied" | "expired"; result: ApprovalOutcome }
> = {
	approved: { text: "✅ 승인됨", status: "approved", result: "approved" },
	denied: { text: "⛔ 거절됨", status: "denied", result: "denied" },
	timeout: { text: TIMEOUT_TEXT, status: "expired", result: "timeout" },
	/** The waiting tool call was aborted (daemon restart, stopped turn): nobody pressed anything, so it is not a denial. */
	aborted: {
		text: "⌛ 기다리던 작업이 중단돼 만료됨(데몬 재시작 등) — 필요하면 다시 요청해 주세요",
		status: "expired",
		result: "denied",
	},
	/** A card whose buttons never attached was never decidable, so it is never an owner denial. */
	unattached: { text: TIMEOUT_TEXT, status: "expired", result: "denied" },
};

/** A ledger answer value with its particle, as the owner reads it in "이미 <값> 처리됨". */
function answerLabel(value: string): string {
	const known = { approved: "승인으로", denied: "거부로", replied: "답장으로" }[value];
	const index = /^choice:(\d+)$/.exec(value)?.[1];
	return known ?? (index === undefined ? `${value}(으)로` : `${Number(index) + 1}번 선택으로`);
}

interface SecretRequestOptions {
	signal?: AbortSignal | undefined;
	cardText?: string;
	buttonLabel?: string;
	indexValue?: boolean;
	/** False: not counted by `openDialogs` (standalone `!secret`). */
	trackDialog?: boolean;
	/** Called after the button card post succeeds, before waiting for the modal result (lets a caller confirm posting). */
	onPosted?: (card: MessageRef) => void;
}

interface CardReply {
	approvalId: string;
	ts: string;
	text: string;
	/** Notes of the files sent with the reply; `"unfetched"`: there are some, and nothing was downloaded yet. */
	files?: readonly string[] | "unfetched" | undefined;
	injected?: boolean | undefined;
}

type Fields = Record<string, unknown>;

/**
 * Puts cards to the owner and resolves on their answer: approvals (a timeout counts as denied), omp dialogs and secret
 * modals. Every card waits as one {@link OpenAsk} in `#open`, so a restart cut, the end of a turn, a click and a reply
 * treat them alike; an approval's ledger row, where there is one, decides whether it may still be answered.
 */
export class ApprovalBroker {
	readonly #options: ApprovalBrokerOptions;
	readonly #timers: ApprovalTimers;
	readonly #pause: Pause = (ms) => new Promise((resolve) => void this.#timers.set(resolve, ms));
	readonly #clock: { now(): number };
	/** `HH:MM` in the bot's zone for the deadline line under the buttons and the result line. */
	readonly #time: Intl.DateTimeFormat;
	/** By card id; a secret under a key of its own, since no reply or card click answers it. */
	readonly #open = new Map<string, AnyAsk>();
	readonly #heldInput = new Map<string, { text: string; opRef: string | undefined; at: number }>();
	/** Withdrawn by `cancelForRestart`, for `settleCutWaits` to end. `#cutEpoch` is the cut generation: `settleCutWaits` bumps it, so an in-flight `cancelForRestart` stops cutting instead of adding to the cleared set. */
	readonly #cut = new Set<AnyAsk>();
	#cutEpoch = 0;
	/** Cards whose expiry rewrite failed: retried on later sweeps, so a transient outage cannot leave a live-buttoned card behind. */
	readonly #failedExpiry = new Set<{ ref: CardRef; message: OutboundMessage; attempts: number }>();
	/** The `ask` labels the owner confirmed, the evidence the onboarding tool takes. */
	readonly ownerClicks = new OwnerClicks(() => this.#clock.now());
	#escalation: EscalationChannels = {};

	constructor(options: ApprovalBrokerOptions) {
		this.#options = options;
		this.setEscalationChannel(options.escalationChannel);
		this.#timers = options.timers ?? realTimers;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#time = new Intl.DateTimeFormat("en-GB", {
			timeZone: options.timezone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
	}

	#ofKind(kind: AnyAsk["info"]["kind"]): AnyAsk[] {
		return [...this.#open.values()].filter((ask) => ask.info.kind === kind);
	}

	get pendingCount(): number {
		return this.#ofKind("approval").length;
	}

	/** Approval requests still waiting for the owner: their key, asking conversation and shown summary. */
	pendingRequests(): Array<{ approvalId: string; originKey: string | undefined; summary: string }> {
		return this.#ofKind("approval").map(({ id, info: { origin, summary } }) => ({
			approvalId: id,
			originKey: origin?.originKey,
			summary,
		}));
	}

	/** Config reload: cards requested from now on go to the new escalation channels */
	setEscalationChannel(channel: EscalationChannels | undefined): void {
		this.#escalation = { ...channel };
	}

	/** Runs a ledger or callback step that must not cost the card: a throw is logged as `event` and reads `undefined`. */
	#try<T>(event: string, fields: Fields, run: () => T): T | undefined {
		try {
			return run();
		} catch (error) {
			this.#options.log.warn(event, { ...fields, error: String(error) });
			return undefined;
		}
	}

	/** {@link #try} for a platform call. */
	async #send<T>(event: string, fields: Fields, run: () => Promise<T>): Promise<T | undefined> {
		try {
			return await run();
		} catch (error) {
			this.#options.log.warn(event, { ...fields, error: String(error) });
			return undefined;
		}
	}

	/** The port of a conversation's platform; throws for a conversation no registered platform owns. */
	#port(conversationId: string): ChannelPort {
		return this.#options.channels.portFor(conversationId);
	}

	/** The owner who may click a card in `conversationId`: that platform's owner. */
	#ownerOf(conversationId: string): string {
		const platform = platformOfConversationId(conversationId);
		return (platform === undefined ? undefined : this.#options.platformOwners?.[platform]) ?? this.#options.ownerUserId;
	}

	/** Best-effort link to one message; a failed lookup is logged and reads as no link. */
	async #permalink(channel: string, messageId: string): Promise<string | undefined> {
		const port = this.#port(channel);
		return port.permalink({ platform: port.platform, conversationId: channel, messageId }).catch((error) => {
			this.#options.log.warn("approval_permalink_failed", { channel, error: String(error) });
			return undefined;
		});
	}

	/** A card's wait, held open at most as long as a timer can: past that it would fire at once, and the deadline line could not format the date (RangeError). */
	#timeoutMs(own?: number): number {
		return Math.min(own ?? this.#options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS, MAX_TIMER_DELAY_MS);
	}

	/** Files the durable row of a card just posted. */
	#record(
		ask: AnyAsk,
		kind: "approval" | "choice",
		row: Pick<ApprovalInput, "createdAt" | "expiresAt" | "detail" | "cardUrl" | "originUrl">,
	): void {
		const { channel, ts } = ask.at;
		const { origin, summary } = ask.info;
		const originThreadRef = threadRefOf(origin);
		this.#try(`${kind}_record_failed`, ask.at, () => {
			this.#options.store.createApproval({
				approvalId: ask.id,
				channel,
				messageTs: ts,
				summary,
				kind,
				...row,
				...(origin === undefined ? {} : { originKey: origin.originKey }),
				...(originThreadRef === undefined ? {} : { originThreadRef }),
			});
			ask.recorded = true;
		});
	}

	/** Expires the row of a card withdrawn at `now`; a choice card tries even when its row was not recorded. */
	#expireRow({ id, recorded, info }: AnyAsk, now: number, event: string): void {
		if (recorded || info.kind === "choice")
			this.#try(event, { id }, () => this.#options.store.decideApproval(id, "expired", now));
	}

	/** Registers `ask` until the returned release runs: its deadline and `signal` end it. */
	#wait<R>(ask: OpenAsk<R>, timeoutMs: number, signal: AbortSignal | undefined): () => void {
		this.#open.set(ask.key, ask);
		const timer = this.#timers.set(() => ask.end("timeout"), timeoutMs);
		const onAbort = () => ask.end("cancelled");
		signal?.addEventListener("abort", onAbort, { once: true });
		return () => {
			this.#timers.clear(timer);
			signal?.removeEventListener("abort", onAbort);
			this.#open.delete(ask.key);
		};
	}

	/** An answered card closed in the origin's thread: the daemon shows "working" again while the turn goes on. */
	#ownerAnswered(origin: ApprovalOrigin | undefined): void {
		const threadRef = threadRefOf(origin);
		if (origin !== undefined && threadRef !== undefined)
			this.#options.onOwnerAnswered?.({ originKey: origin.originKey, threadRef });
	}

	/**
	 * Posts the card and waits for the owner. With an `origin` and an `escalationChannel` the card goes to the
	 * escalation channel (owner mention + `요청 위치`) and a mirror card (or one pointer line) lands in the asking
	 * thread; the origin is also stored on the ledger row, so a reply in the card's thread can find its way back to the
	 * asking session. A card that cannot show everything goes out only after the full text did; when that fails this
	 * throws and no card exists.
	 */
	async ask(
		requestChannel: string,
		summary: string,
		options: {
			signal?: AbortSignal | undefined;
			detail?: ApprovalDetail | undefined;
			origin?: ApprovalOrigin | undefined;
		} = {},
	): Promise<ApprovalResult> {
		const { signal, origin } = options;
		const { log, store } = this.#options;
		// Each platform has its own escalation channel: a request never moves to another platform's.
		const platform = platformOfConversationId(requestChannel);
		const escalation = platform === "discord" ? this.#escalation[platform] : undefined;
		const escalated =
			origin !== undefined &&
			escalation !== undefined &&
			escalation !== requestChannel &&
			platformOfConversationId(escalation) === platform;
		const channel = escalated ? escalation : requestChannel;
		const port = this.#port(channel);
		// Computed once: the card and the ledger summary (and sections) must show the exact same text.
		const fullSummary = redact(summary);
		const fullSections = fullDetail(summary, options.detail);
		const shown = cutCounted(fullSummary, SUMMARY_LIMIT);
		const detail: ApprovalDetail = {};
		for (const { key } of DETAIL_SECTIONS) {
			const value = fullSections[key];
			if (value !== undefined) detail[key] = cutCounted(value, FIELD_LIMIT);
		}
		const truncated = shown !== fullSummary || DETAIL_SECTIONS.some(({ key }) => detail[key] !== fullSections[key]);
		const originUrl =
			origin?.threadTs === undefined ? undefined : await this.#permalink(origin.channel, origin.threadTs);
		// The mirror in the asking thread: same title and fields, no owner mention (one notification is enough).
		let mirrorFace = approvalCard(shown, detail);
		let face = mirrorFace;
		if (escalated) {
			// A Discord DM id is a snowflake, so only the origin's kind tells it.
			const label = parseChatOrigin(origin.originKey)?.kind === "dm" ? "DM" : `<#${origin.channel}>`;
			const where = originUrl === undefined ? label : `${label} · <${originUrl}|스레드 보기>`;
			face = approvalCard(shown, detail, { mention: port.mentionUser(this.#ownerOf(channel)), where });
		}
		const overflow = mayOverflowCard(face.body, face.fields ?? []);
		if (overflow) {
			face = { ...face, body: `${OVERFLOW_NOTICE}\n${face.body}` };
			mirrorFace = { ...mirrorFace, body: `${OVERFLOW_NOTICE}\n${shown}` };
		}
		const target = { conversationId: channel };
		const fullParts = truncated || overflow ? fullTextParts(fullSummary, fullSections) : [];
		try {
			await postFullText(port, target, fullParts, this.#pause);
		} catch (error) {
			log.warn("approval_full_text_failed", { channel, error: String(error) });
			throw new Error(`승인 요청 전문을 올리지 못해 승인 카드를 내지 않았습니다: ${String(error)}`, { cause: error });
		}
		const card = await this.#postBehind(fullParts, port, target, face);
		const ask = new OpenAsk<ApprovalEnd | { replied: string }>(
			card,
			{ kind: "approval", origin, summary: shown },
			{ timeout: "timeout", cancelled: "aborted" },
		);
		const { id, at } = ask;
		// Before the buttons go up (no click can arrive yet); a failed lookup only leaves the dashboard without a link.
		const cardUrl = await this.#permalink(channel, at.ts);
		const createdAt = this.#clock.now();
		const timeoutMs = this.#timeoutMs();
		const expiresAt = createdAt + timeoutMs;
		this.#record(ask, "approval", { createdAt, expiresAt, detail, cardUrl, originUrl });
		ask.take = (event, { replyTs }) => {
			if (!ask.open || ask.cut || event.kind !== "text" || replyTs === undefined) return false;
			const replied = withFiles(event.text, event.files);
			return store.replyApproval(id, replyTs, replied, this.#clock.now()) && ask.settle({ replied });
		};
		ask.click = (index, user) => {
			const outcome = index === 0 ? "approved" : "denied";
			if (!ask.open) return this.#ignoreClick("approval", user, "already_decided");
			// The ledger cannot be relied on for a cut: the row may be missing or still pending.
			if (ask.cut) return this.#ignoreClick("approval", user, "restart_cut");
			// The ledger row is the authority: a sweeper-expired or otherwise decided row must not grant anything.
			const decided =
				!ask.recorded ||
				this.#try("approval_click_ledger_failed", { user }, () => store.decideApproval(id, outcome, this.#clock.now()));
			if (decided === false) return this.#ignoreClick("approval", user, "ledger_not_pending");
			// Fail closed: an approval the ledger could not confirm grants nothing; a denial needs no confirmation.
			if (decided === undefined && outcome === "approved") return false;
			log.info("approval_click", { user, action: index === 0 ? "approve" : "deny" });
			return ask.settle(outcome);
		};
		const release = this.#wait(ask, timeoutMs, signal);
		const buttons = approvalButtons(channel, at.ts);
		const until = this.#time.format(expiresAt);
		let outcome: ApprovalEnd | { replied: string } = "unattached";
		let reminder: unknown;
		try {
			// The action ids carry the message's own ts, which exists only after the post.
			await port.edit(card, {
				...face,
				buttons,
				buttonsNote: `⏳ ${until}까지 버튼이나 이 스레드 답장이 없으면 거부로 처리됩니다(${Math.round(timeoutMs / 60_000)}분)`,
			});
			// Armed after the expiry timer; a limit of twice the lead or less gets no reminder.
			if (timeoutMs > 2 * REMINDER_LEAD_MS)
				reminder = this.#timers.set(
					() => {
						// A card cut for a restart has no buttons left but its wait is still open.
						if (ask.open && !ask.cut) void this.#remind(ask, cardUrl, until);
					},
					Math.max(expiresAt - REMINDER_LEAD_MS - this.#clock.now(), 0),
				);
			log.info("approval_requested", at);
			if (escalated) {
				const canonical = cardUrl === undefined ? `<#${channel}>` : `<${cardUrl}|#escalation에서 보기>`;
				const buttonsNote = `버튼으로 답해 주세요(이 스레드의 글 답장은 승인으로 세지 않음) · 정본 카드: ${canonical} · ⏳ ${until}까지 답이 없으면 거부로 처리됩니다`;
				// Neither may cost the card, whose buttons are up: an answer given meanwhile stands.
				const mirror =
					origin.threadTs === undefined
						? undefined
						: await this.#postMirror(origin, fullParts, { ...mirrorFace, buttons, buttonsNote });
				if (mirror === undefined) await this.#postPointer(origin, ask, cardUrl);
				else this.#keepMirror(ask, mirror);
			}
			if (signal?.aborted) ask.end("cancelled");
			outcome = await ask.result;
			log.info("approval_resolved", { ...at, outcome: APPROVAL_ENDS[outcome as ApprovalEnd]?.result ?? "replied" });
		} catch (error) {
			log.warn("approval_failed", { ...at, error: String(error) });
			// Whatever reached it meanwhile, a card whose buttons never attached grants nothing.
			ask.settle("unattached");
			if (ask.outcome === "aborted") outcome = "aborted";
		} finally {
			this.#timers.clear(reminder);
			release();
		}
		const end = typeof outcome === "string" ? APPROVAL_ENDS[outcome] : undefined;
		const result = end?.result ?? (outcome as { replied: string });
		// A racing click or sweeper already flipped the row, and this no-ops then; a reply already settled its own.
		if (end !== undefined)
			this.#try("approval_decide_failed", at, () => store.decideApproval(id, end.status, this.#clock.now()));
		const replied = typeof outcome === "string" ? "" : redact(shownAnswer(outcome.replied));
		// Read once: a cut that reaches this card during the edits below does not undo the owner's answer.
		const { cut } = ask;
		const outcomeText = cut
			? RESTART_CUT_CARD_TEXT
			: (end?.text ?? `💬 답장으로 처리됨: ${cutCodePointSafe(replied.replace(/\s+/g, " ").trim(), 200)}`);
		// The buttons give way to the result line; title and fields stay so the card still says what was decided.
		const resultLine = `${outcomeText} · ${this.#time.format(this.#clock.now())}`;
		// A timed-out request from a thread offers one `다시 요청` (the daemon asks that thread again); no other outcome does.
		const retry = !cut && outcome === "timeout" && ask.recorded && origin?.threadTs !== undefined;
		const settledCard = (shape: OutboundMessage) => ({
			...shape,
			text: `${shape.text}\n${resultLine}`,
			buttons: retry ? [retryButton(channel, at.ts)] : [],
			buttonsNote: resultLine,
		});
		try {
			await port.edit(card, settledCard(face));
		} catch (error) {
			log.warn("approval_final_update_failed", { ...at, error: String(error) });
		}
		const mirror = ask.cards[1];
		if (mirror !== undefined) {
			try {
				await port.edit(mirror, settledCard(mirrorFace));
			} catch (error) {
				log.warn("approval_mirror_update_failed", { channel: mirror.conversationId, error: String(error) });
			}
		}
		if (!cut && outcome !== "aborted" && outcome !== "timeout") this.#ownerAnswered(origin);
		return result;
	}

	/** Posts a card behind its full-text parts, which may have spent the channel's rate limit; without parts, once. */
	#postBehind(parts: readonly string[], port: ChannelPort, target: PostTarget, card: OutboundMessage) {
		return parts.length === 0 ? port.post(target, card) : postPatiently(port, target, card, this.#pause);
	}

	/** Calls the owner once where the card is, with the deadline and the summary on one line; a failed post is only logged. */
	async #remind({ at, info }: AnyAsk, cardUrl: string | undefined, until: string): Promise<void> {
		const line = info.summary.replace(/\s+/g, " ").trim();
		const short = line.length > REMINDER_SUMMARY_LIMIT ? `${cutCodePointSafe(line, REMINDER_SUMMARY_LIMIT)}…` : line;
		const link = cardUrl === undefined ? "" : ` (<${cardUrl}|카드 보기>)`;
		await this.#send("approval_reminder_failed", at, () => {
			const port = this.#port(at.channel);
			const text = `${port.mentionUser(this.#ownerOf(at.channel))} ⏰ 승인 요청이 아직 열려 있습니다 — ${until}까지 답이 없으면 거부로 처리됩니다\n${short}${link}`;
			return port.post({ conversationId: at.channel }, { text });
		});
	}

	/**
	 * The mirror card in the asking thread after its full-text parts, its buttons carrying the canonical card's key;
	 * `undefined` when any post failed (the caller falls back to the pointer line).
	 */
	async #postMirror(origin: ApprovalOrigin, fullParts: readonly string[], card: OutboundMessage) {
		const { channel } = origin;
		try {
			const port = this.#port(channel);
			const target = targetOf(origin);
			if (fullParts.length === 0) return await port.post(target, card);
			await postFullText(port, target, fullParts, this.#pause);
			return await postPatiently(port, target, card, this.#pause);
		} catch (error) {
			this.#options.log.warn("approval_mirror_failed", { channel, error: String(error) });
			return undefined;
		}
	}

	/** The mirror goes on the ledger row too, so a restart expiry can rewrite it; a failure only loses that rewrite. */
	#keepMirror({ id, at, cards, recorded }: AnyAsk, mirror: MessageRef): void {
		cards.push(mirror);
		if (recorded)
			this.#try("approval_mirror_record_failed", { id }, () =>
				this.#options.store.setApprovalMirrorRef(id, `${mirror.conversationId}:${mirror.messageId}`),
			);
		this.#options.log.info("approval_mirrored", { ...at, mirror: mirror.messageId });
	}

	/** One pointer line in the asking thread (or the channel's main view) naming the escalation card; best effort. */
	#postPointer(origin: ApprovalOrigin, { at, info }: AnyAsk, cardUrl: string | undefined) {
		const link = cardUrl === undefined ? "" : ` (<${cardUrl}|카드 보기>)`;
		const firstLine = cutCodePointSafe(info.summary.split("\n")[0] ?? "", 200);
		const text = `🔐 승인 요청을 <#${at.channel}>에 올렸습니다 — ${firstLine}${link}`;
		return this.#send("approval_pointer_failed", { channel: origin.channel }, () =>
			this.#port(origin.channel).post(targetOf(origin), { text }),
		);
	}

	/**
	 * Posts a choice card in the asking conversation (`origin`'s thread) and returns it open: button clicks, replies
	 * in the card's thread and the conversation's own replies (`answerDialog`) queue up as `ChoiceEvent`s. The card
	 * ends at its deadline (`timeout`) or when `signal` aborts (`cancelled`). The ledger keeps one approval row per
	 * card, so a daemon restart expires a card left open, exactly like an approval card.
	 */
	async choose(
		origin: ApprovalOrigin,
		card: ChoiceCard,
		{ signal }: { signal?: AbortSignal | undefined } = {},
	): Promise<ChoiceCardHandle> {
		const { log, store } = this.#options;
		const port = this.#port(origin.channel);
		const timeoutMs = this.#timeoutMs(card.timeoutMs);
		const target = targetOf(origin);
		const posting = this.#clock.now();
		const note = `⏳ ${this.#time.format(posting + timeoutMs)}까지 답이 없으면 ${card.fallback}로 처리됩니다`;
		let body = shownText(card.text, CARD_LIMIT);
		let open = card.buttons.length;
		const useCard = body.length + note.length + 1 > CARD_BODY_LIMIT;
		const render = (buttons: readonly ActionButton[]) => choiceMessage({ text: body, note, buttons, card: useCard });
		const posted = await port.post(target, useCard || open === 0 ? render([]) : { text: body });
		const createdAt = this.#clock.now();
		const ask = new OpenAsk<ChoiceResult>(
			posted,
			{ kind: "choice", origin, summary: cutCodePointSafe(body, SUMMARY_LIMIT) },
			{ timeout: { kind: "timeout" }, cancelled: { kind: "cancelled" } },
			() => wake.resolve(),
		);
		const { id, at } = ask;
		const face = (labels: readonly string[]) =>
			render(
				labels.map((label, index) => ({
					actionId: choiceActionId(index, at.channel, at.ts),
					label: buttonLabel(label),
					value: String(index),
					...(card.recommended?.includes(index) ? { style: "primary" as const } : {}),
				})),
			);
		this.#record(ask, "choice", { createdAt, expiresAt: createdAt + timeoutMs + CHOICE_LEDGER_GRACE_MS });
		const queue: Array<{ event: ChoiceEvent; source: ChoiceSource; dropped: number }> = [];
		let wake = Promise.withResolvers<void>();
		let hinted = false;
		let closed = false;
		/** The latest card-thread reply the card read: the ledger's `reply_ts`, so its backfill replay is a duplicate. */
		let replyTs: string | undefined;
		/** Logs a platform call that failed; one that throws outright goes to the caller (`cardWrite`). */
		const warn = (sent: Promise<unknown>, event: string) => this.#send(event, at, () => sent);
		/** Tells the owner, once an answer is read (or a card reply refused), that its files went nowhere. */
		const tellDropped = (count: number): void => {
			if (count === 0) return;
			const text = `📎 카드 답장에 붙은 첨부 ${count}개는 받지 않았습니다. 필요하면 대화에 따로 올려 주세요`;
			void warn(port.post(target, { text }), "choice_files_notice_failed");
		};
		ask.take = (event, source) => {
			if (!ask.open) return false;
			let dropped = 0;
			if (event.kind === "text") {
				const { text, files = [] } = event;
				dropped = card.takesFiles?.(text) === true ? 0 : files.length;
				if ((dropped > 0 && text.trim() === "") || card.acceptsText?.(text, files.length > 0) === false) {
					if (card.rejectHint !== undefined && !hinted) {
						hinted = true;
						body = `${body}\n${card.rejectHint}`;
						void warn(port.edit(posted, face(card.buttons)), "choice_hint_failed");
					}
					log.info("choice_text_refused", at);
					// A refused card reply is ignored, files and all; a conversation message goes its normal way with them.
					if (source.replyTs !== undefined) tellDropped(files.length);
					source.onRead?.(false);
					return false;
				}
				if (dropped > 0) event = { kind: "text", text };
			}
			queue.push({ event, source, dropped });
			wake.resolve();
			return true;
		};
		ask.click = (index, user) =>
			(index < open && ask.take({ kind: "choice", index }, {})) || this.#ignoreClick("choice", user, "not_open");
		// A card with omp's deadline must end before omp's own timer, which picks the defaults and drops the answers given
		// so far: the time the post took comes out.
		const spent = origin.noAutoPick === true || card.timeoutMs !== undefined ? this.#clock.now() - posting : 0;
		const release = this.#wait(ask, Math.max(timeoutMs - spent, 0), signal);
		try {
			if (open > 0) await port.edit(posted, face(card.buttons));
		} catch (error) {
			log.warn("choice_buttons_failed", { ...at, error: String(error) });
		}
		log.info("choice_requested", { ...at, origin: origin.originKey, buttons: card.buttons.length });
		if (signal?.aborted) ask.end("cancelled");
		return {
			next: async () => {
				for (;;) {
					const head = queue.shift();
					if (head !== undefined) {
						replyTs = head.source.replyTs ?? replyTs;
						head.source.onRead?.(true);
						tellDropped(head.dropped);
						return head.event;
					}
					// Read last and kept: every later read returns it too.
					if (ask.outcome !== undefined) return ask.outcome;
					wake = Promise.withResolvers();
					await wake.promise;
				}
			},
			update: async (text, labels) => {
				if (closed) return;
				body = shownText(text, CARD_LIMIT);
				open = labels.length;
				const shown = labels.length === 0 ? { ...face(labels), buttons: [] } : face(labels);
				await warn(port.edit(posted, shown), "choice_update_failed");
			},
			notice: async (text) => {
				if (!closed) await warn(port.post(target, { text: shownText(text, 400) }), "choice_notice_failed");
			},
			close: async (finalLine, answer) => {
				if (closed) return;
				closed = true;
				const answered = ask.open;
				ask.open = false;
				release();
				// Inputs the card never read (a reply right behind the click that closed a select) go back to their sender.
				const unread = queue.filter((entry) => entry.source.onRead !== undefined);
				queue.splice(0, queue.length, ...queue.filter((entry) => entry.source.onRead === undefined));
				if (unread.length > 0) log.info("choice_reply_unread", { ...at, count: unread.length });
				for (const entry of unread) entry.source.onRead?.(false);
				this.#try("choice_decide_failed", at, () =>
					answer === undefined
						? store.decideApproval(id, "expired", this.#clock.now())
						: store.replyApproval(id, replyTs ?? `choice:${at.ts}`, answer, this.#clock.now()),
				);
				const outcome = answered ? (answer === undefined ? "closed" : "answered") : ask.outcome?.kind;
				log.info("choice_resolved", { ...at, outcome });
				const text = `${body}\n${shownText(finalLine, 400)}`;
				// A card edit keeps the result in the embed body; plain mode keeps it in the content and clears the buttons.
				const settled = useCard ? { text: "", body: text } : { text, buttons: [] };
				await warn(port.edit(posted, settled), "choice_final_update_failed");
				if (answered && answer !== undefined) this.#ownerAnswered(origin);
			},
		};
	}

	/**
	 * Posts a button card whose press opens a secret-entry modal and waits for the typed value, so the secret never
	 * touches chat. Resolves `undefined` when the origin's port has no modal wired (fail-closed: the caller cancels).
	 * The received value is added to the redaction index unless `indexValue` is false, and a success counts as the
	 * owner answering in the thread (`#ownerAnswered`). The card never shows the value, only its length.
	 */
	async requestSecret(
		origin: ApprovalOrigin,
		options: SecretModalOptions,
		opts: SecretRequestOptions = {},
	): Promise<SecretModalResult | undefined> {
		const port = this.#port(origin.channel);
		const modal = this.#try("secret_modal_request_failed", { channel: origin.channel }, () =>
			port.requestSecretModal?.(options),
		);
		if (modal === undefined) return undefined;
		const text = shownText(
			opts.cardText ??
				`🔒 ${options.title}\n아래 버튼을 눌러 모달에서 비밀값을 입력하세요. 비밀값을 채팅에 쓰지 마세요.`,
			CARD_LIMIT,
		);
		const label = buttonLabel(opts.buttonLabel ?? "🔒 비밀 입력");
		let posted: MessageRef;
		try {
			const buttons: ActionButton[] = [{ actionId: modal.customId, label, style: "primary" }];
			posted = await port.post(targetOf(origin), { text, buttons });
		} catch (error) {
			modal.cancel();
			throw error;
		}
		const ask = new OpenAsk<SecretModalResult>(
			posted,
			{ kind: "secret", origin, summary: text, tracked: opts.trackDialog !== false },
			{ timeout: { ok: false, reason: "expired" }, cancelled: { ok: false, reason: "cancelled" } },
			() => modal.cancel(),
		);
		const { at } = ask;
		const ttlMs = Math.min(options.ttlMs ?? DEFAULT_SECRET_MODAL_TTL_MS, MAX_TIMER_DELAY_MS);
		const release = this.#wait(ask, ttlMs, opts.signal);
		if (opts.signal?.aborted === true) ask.end("cancelled");
		modal.promise.then(
			(typed) => ask.settle(typed),
			(error) => {
				this.#options.log.warn("secret_modal_failed", { ...at, error: String(error) });
				ask.settle({ ok: false, reason: "cancelled" });
			},
		);
		this.#try("secret_modal_on_posted_failed", { channel: at.channel }, () => opts.onPosted?.(posted));
		const result = await ask.result;
		release();
		if (ask.cut) return { ok: false, reason: "cancelled" };
		let line = !result.ok && result.reason === "expired" ? "⏱️ 시간 초과" : "🚫 취소됨";
		if (result.ok) {
			if (opts.indexValue !== false) indexSecretValue(result.value);
			this.#ownerAnswered(origin);
			line = `✅ 비밀값 수신 완료 (${result.value.length}자)`;
		}
		try {
			await port.edit(posted, { text: line, buttons: [] });
		} catch (error) {
			this.#options.log.warn("secret_modal_card_edit_failed", { ...at, error: String(error) });
		}
		return result;
	}

	/** Choice and tracked secret cards of `originKey` still waiting for the owner (scoped to `opRef` when given). */
	openDialogs(originKey: string, opRef?: string): number {
		return this.#dialogsOf(originKey, opRef).filter((ask) => ask.info.tracked !== false).length;
	}

	#dialogsOf(originKey: string, opRef: string | undefined): AnyAsk[] {
		return [...this.#open.values()].filter(
			({ open, info: { kind, origin } }) =>
				open && kind !== "approval" && origin?.originKey === originKey && matchesTurnOp(origin.opRef, opRef),
		);
	}

	/**
	 * The owner's plain message in the asking conversation answers its one open choice card (scoped to `opRef` when
	 * given). Resolves true once the card has read it; false when there is no single open card or the card closed
	 * before reading it (a select answered by a click a moment earlier) — the caller then delivers the message the
	 * normal way.
	 */
	answerDialog(originKey: string, text: string, opRef?: string): Promise<boolean> {
		const [only, ...more] = this.#dialogsOf(originKey, opRef).filter((ask) => ask.info.kind === "choice");
		const { typed, files } = splitOwnerText(text);
		// Only what the owner typed or attached can answer: a bare forward goes its normal way.
		if (typed.trim() === "" && files.length === 0 && text.trim() !== "") return Promise.resolve(false);
		const read = Promise.withResolvers<boolean>();
		const taken = more.length === 0 && only?.take(textEvent(typed, files), { onRead: read.resolve });
		return taken ? read.promise : Promise.resolve(false);
	}

	/**
	 * A planned restart cut: every pending request's ledger row is expired (the next boot leaves its card alone), a later
	 * click or reply is no longer taken as its answer (even when the row could not be expired) and its cards say
	 * {@link RESTART_CUT_CARD_TEXT} without buttons; a card that cannot be edited gets the line as a reply in its thread
	 * instead. The waiting tool calls stay open (a secret's modal is cancelled) — the restart ends them. Returns how many
	 * requests were withdrawn.
	 */
	async cancelForRestart(): Promise<number> {
		const epoch = this.#cutEpoch;
		const now = this.#clock.now();
		const note = `${RESTART_CUT_CARD_TEXT} · ${this.#time.format(now)}`;
		let count = 0;
		for (const kind of KINDS) {
			const asks = this.#ofKind(kind).filter((ask) => ask.open);
			// Open choice cards count together, also when `settleCutWaits` stops the cut before it reached them all.
			if (kind === "choice") count += asks.length;
			for (const ask of asks) {
				if (epoch !== this.#cutEpoch) break;
				const { id } = ask;
				const cards = [...ask.cards];
				ask.cut = true;
				this.#cut.add(ask);
				this.#expireRow(ask, now, "approval_cut_ledger_failed");
				// Before the edit: an answer that arrives while it is in flight must not reach the dying turn.
				if (kind === "choice") this.#open.delete(id);
				// The modal's own end settles a cut secret.
				if (kind === "secret") ask.onEnd();
				const message =
					kind === "approval" ? ledgerCard(ask.info.summary, note) : { text: RESTART_CUT_CARD_TEXT, buttons: [] };
				for (const card of cards) if (epoch === this.#cutEpoch) await this.#cutCard(card, message);
				this.#options.log.info("approval_cut", { id });
				if (kind !== "choice") count += 1;
			}
		}
		return count;
	}

	/** Shows a cut on one card, or under it when it cannot be edited, so the owner still sees the withdrawal. */
	async #cutCard(ref: MessageRef, message: OutboundMessage): Promise<void> {
		const { conversationId: channel, messageId: ts } = ref;
		const { log } = this.#options;
		try {
			await this.#port(channel).edit(ref, message);
		} catch (error) {
			log.warn("approval_cut_card_failed", { channel, ts, error: String(error) });
			try {
				const under = { conversationId: channel, threadId: ts };
				await this.#port(channel).post(under, { text: RESTART_CUT_CARD_TEXT });
			} catch (postError) {
				log.warn("approval_cut_notice_failed", { channel, error: String(postError) });
			}
		}
	}

	/** A drain cancelled after a cut settles every cut wait still open as a timeout: its turn proceeds as denied at once (no 30-minute wait on a buttonless card) and the card shows the timeout line instead of the restart-cancelled text. A cut secret already ended as cancelled. */
	settleCutWaits(): void {
		this.#cutEpoch += 1;
		for (const ask of byKind(this.#cut)) {
			ask.cut = ask.info.kind === "secret";
			ask.end("timeout");
		}
		this.#cut.clear();
	}

	/**
	 * Synchronously withdraws every pending approval, choice card, secret dialog and held input owned strictly by
	 * `(originKey, opRef)`. Cards without an `opRef` (standalone `!secret`) or belonging to another turn stay open.
	 */
	withdrawForTurn(originKey: string, opRef: string, reason = "turn_ended"): number {
		const now = this.#clock.now();
		let count = 0;
		for (const ask of byKind(this.#open.values())) {
			const { origin } = ask.info;
			if (origin?.originKey !== originKey || origin.opRef !== opRef || !ask.open) continue;
			this.#open.delete(ask.key);
			this.#expireRow(ask, now, "approval_withdraw_ledger_failed");
			ask.end("cancelled");
			count += 1;
		}
		this.dropInput(originKey, reason, opRef);
		if (count > 0) this.#options.log.info("turn_approvals_withdrawn", { origin: originKey, opRef, count, reason });
		return count;
	}

	/**
	 * Keeps the owner's free text for the next `input` dialog of `originKey` (omp opens it right after the "Other"
	 * row of a select is picked). One slot per origin; a newer text replaces an unused one.
	 */
	holdInput(originKey: string, opRef: string | undefined, text: string): void {
		this.#heldInput.set(originKey, { text, opRef, at: this.#clock.now() });
	}

	/** The held text, once: `undefined` when nothing is held or it is older than `HELD_INPUT_TTL_MS` (then dropped). */
	takeInput(originKey: string, opRef: string | undefined): string | undefined {
		const held = this.#heldInput.get(originKey);
		if (held === undefined) return undefined;
		const expired = this.#clock.now() - held.at > HELD_INPUT_TTL_MS;
		if (held.opRef !== opRef || expired) {
			this.dropInput(originKey, held.opRef !== opRef ? "other_turn" : "expired");
			return undefined;
		}
		this.#heldInput.delete(originKey);
		return held.text;
	}

	/** Drops a held text that will not be used (the next dialog is no `input`, or the turn ended); scoped to `opRef` when given. */
	dropInput(originKey: string, reason: string, opRef?: string): void {
		const held = this.#heldInput.get(originKey);
		if (held === undefined || (opRef !== undefined && held.opRef !== opRef)) return;
		this.#heldInput.delete(originKey);
		this.#options.log.info("dialog_pending_text_dropped", { origin: originKey, reason });
	}

	/** Waits for a card write behind an answer the owner gave: a failure is logged and never costs that answer. */
	cardWrite(origin: ApprovalOrigin, write: Promise<void>): Promise<void> {
		return this.#send("choice_card_write_failed", { origin: origin.originKey }, () => write);
	}

	/** Files the `ask` questions the deadline answered for the dashboard; a ledger failure is logged, the dialog goes on. */
	recordAutoChoices(origin: ApprovalOrigin, picks: ReadonlyArray<{ question: string; chosen: string }>): void {
		const { originKey } = origin;
		const createdAt = this.#clock.now();
		for (const pick of picks) {
			this.#try("auto_choice_record_failed", { origin: originKey }, () =>
				this.#options.store.addAutoChoice({
					originKey,
					threadRef: threadRefOf(origin),
					question: shownText(pick.question, FIELD_LIMIT),
					chosen: shownText(pick.chosen, FIELD_LIMIT),
					createdAt,
				}),
			);
		}
	}

	/**
	 * The owner's reply in the thread of an approval card (`approvalId` = `<card channel>:<card ts>`). A still-pending
	 * card with a live waiter is settled as `replied` (the waiting tool call returns the text); a settled one — or a
	 * pending one whose asking turn is gone (no live waiter: the turn died with a restart and the boot sweep has not
	 * expired the row yet), one withdrawn at a restart cut, or one past its deadline but not yet swept — hands the reply
	 * back as a `route` to the asking conversation, so the ledger never records an answer nobody waited on and a genuine late reply is never
	 * dropped as a `duplicate` (the card itself stays unsettled: past deadline). `undefined`: not a card this ledger knows (or nowhere to route a late reply).
	 * An `injected` message (`jabbu-pocket inject`, which anyone with the socket can send) never answers a card: in the thread
	 * of a real choice card or of any approval row (pending or settled) it is `injected_rejected`, the card untouched.
	 * A chat command (`!stop`) never answers a card either: it goes to the asking conversation, and the card closes only
	 * if that command closes it.
	 */
	handleCardReply({ approvalId: id, ts, text, files, injected }: CardReply): CardReplyResult | undefined {
		const { store, log } = this.#options;
		const ask = this.#open.get(id);
		if (injected === true && (ask !== undefined || store.getApproval(id) !== undefined)) {
			log.warn("inject_card_reply_refused", { id, ts });
			return { kind: "injected_rejected" };
		}
		const row = store.getApproval(id);
		// A backfill replay of a reply the card took: consumed already.
		if (row?.replyTs === ts || store.hasCardAnswer(id, ts)) return { kind: "duplicate" };
		if (isCommandText(text)) {
			// A card whose ledger write failed is still known while it is open.
			const originKey = row?.originKey ?? ask?.info.origin?.originKey;
			if (originKey === undefined) return undefined;
			// Of the commands only a follow-up carries files.
			if (files === "unfetched" && parseCommand(text)?.kind === "followup") return { kind: "needs_files" };
			return { kind: "route", originKey, threadRef: row?.originThreadRef ?? undefined };
		}
		if (ask?.replies.has(ts)) return { kind: "duplicate" };
		if (files === "unfetched") return ask === undefined && row?.originKey == null ? undefined : { kind: "needs_files" };
		// An open choice card takes every reply in its thread as one more answer (an `ask` card may need several). No live
		// waiter means no turn is left to answer: settling here would record `replied` for a request that never runs, and
		// the sweep only touches `pending` rows, so the card would keep live-looking buttons forever. Route instead; the
		// sweep expires the row and rewrites the card.
		const answerable = ask?.info.kind === "choice" || row?.status === "pending";
		if (answerable && ask?.take(textEvent(text, files), { replyTs: ts })) {
			ask.replies.add(ts);
			this.#recordAnswer(id, ts, "replied");
			log.info(`${ask.info.kind}_reply`, { id, ts });
			return { kind: "settled" };
		}
		// An open card that refused the text stays open: the reply is ignored, never settled as the card's answer.
		if (ask?.info.kind === "choice" && ask.open) return { kind: "duplicate" };
		return row?.originKey == null ? undefined : { kind: "route", originKey: row.originKey };
	}

	#ignoreClick(kind: "approval" | "choice", user: string, reason: string): false {
		this.#options.log.info(`${kind}_click_ignored`, { user, reason });
		return false;
	}

	/** True when the click was handled: it settled a request, was taken by a choice card, or repeated/contradicted an answer. */
	handleAction(action: { actionId: string; userId: string; answerId?: string | undefined }): boolean {
		const { log } = this.#options;
		const { actionId, userId: user, answerId } = action;
		const choice = parseChoiceActionId(actionId);
		const approval = parseApprovalActionId(actionId);
		const card = choice ?? approval;
		// `다시 요청` belongs to the daemon (it feeds the asking thread), not to a pending request.
		if (card === undefined || approval?.decision === "retry") return false;
		const kind = choice === undefined ? "approval" : "choice";
		if (user !== this.#ownerOf(card.channel)) {
			log.warn(`${kind}_click_ignored`, { user, reason: "not_owner" });
			return false;
		}
		const id = `${card.channel}:${card.ts}`;
		const index = choice?.index ?? (approval?.decision === "approve" ? 0 : 1);
		const value = choice === undefined ? (index === 0 ? "approved" : "denied") : `choice:${index}`;
		if (this.#answerSeen(id, answerId, value)) return true;
		const ask = this.#open.get(id);
		if (ask?.info.kind !== kind)
			return this.#ignoreClick(kind, user, choice === undefined ? "no_pending_request" : "not_open");
		if (!ask.click(index, user)) return false;
		this.#recordAnswer(id, answerId, value);
		if (choice !== undefined) log.info("choice_click", { user, index });
		return true;
	}

	/**
	 * Judges an owner answer against the card's ledger: true when nothing more is to be done with it — a repeat of an
	 * answer already taken is dropped silently, and a different value on a card the owner settled is refused with an
	 * `answer_conflict` event and a line in the card's thread. Without an `answerId` (a platform that gives none) the
	 * answer is judged by the card alone, as before.
	 */
	#answerSeen(card: string, answer: string | undefined, value: string): boolean {
		if (answer === undefined) return false;
		const { log, store } = this.#options;
		const verdict = this.#try("card_answer_judge_failed", { card }, () =>
			store.judgeCardAnswer(card, answer, value, this.#clock.now()),
		);
		if (verdict === undefined || verdict.kind === "new") return false;
		if (verdict.kind === "duplicate") {
			log.info("answer_duplicate", { card, answer });
			return true;
		}
		log.warn("answer_conflict", { card, answer, value, settled: verdict.settled });
		const [conversationId = "", threadId = ""] = card.split(":");
		const text = `이미 ${answerLabel(verdict.settled)} 처리됨`;
		const told = this.#port(conversationId).post({ conversationId, threadId }, { text });
		void this.#send("answer_conflict_notice_failed", { card }, () => told);
		return true;
	}

	/** Files an answer the card took; a ledger failure is logged and the answer stands. */
	#recordAnswer(card: string, answer: string | undefined, value: string): void {
		if (answer === undefined) return;
		this.#try("card_answer_record_failed", { card }, () =>
			this.#options.store.recordCardAnswer(card, answer, value, this.#clock.now()),
		);
	}

	/**
	 * Boot + sweep: expires due pending rows (or ALL pending rows after a restart — a waiting click cannot outlive
	 * the process) and rewrites their cards to say so, instead of leaving buttons that resolve to nothing.
	 */
	async expireStale(due = true): Promise<number> {
		const rewrite = (ref: CardRef, message: OutboundMessage) =>
			this.#rewrite(ref, message, "approval_expire_card_failed");
		// Awaited even with nothing to retry: an answer already being filed goes before the sweep.
		await this.#retryExpiry(rewrite);
		const expired = this.#options.store.expirePendingApprovals(this.#clock.now(), due);
		for (const row of expired) {
			// An older row has no kind: a choice card's summary is its own body, which always opens with its ❓/🔒 head.
			const choice =
				row.kind == null ? CHOICE_HEADS.some((head) => row.summary.startsWith(head)) : row.kind === "choice";
			const timeoutNote = choice ? "⌛ 시간 초과로 만료됨" : TIMEOUT_TEXT;
			const note = due ? timeoutNote : "⌛ 데몬 재시작으로 만료됨 — 다시 요청해 주세요";
			// An approval from a thread offers `다시 요청` on the card and on its mirror; a choice card never does.
			const buttons = !choice && row.originThreadRef !== null ? [retryButton(row.channel, row.messageTs)] : [];
			const message = ledgerCard(row.summary, note, buttons, choice ? "❓ 질문" : undefined);
			for (const ref of cardRefs(`${row.channel}:${row.messageTs}`, row, choice)) {
				if (!(await rewrite(ref, message))) this.#failedExpiry.add({ ref, message, attempts: 0 });
			}
		}
		return expired.length;
	}

	async #retryExpiry(rewrite: (ref: CardRef, message: OutboundMessage) => Promise<boolean>): Promise<void> {
		for (const failed of [...this.#failedExpiry]) {
			const { conversationId: channel, messageId: ts } = failed.ref;
			const done = await rewrite(failed.ref, failed.message);
			if (!done) failed.attempts += 1;
			if (!done && failed.attempts < MAX_EXPIRY_RETRIES) continue;
			this.#failedExpiry.delete(failed);
			if (!done) this.#options.log.warn("approval_expire_retry_dropped", { channel, ts, attempts: failed.attempts });
		}
	}

	/**
	 * Rewrites a settled approval's cards (canonical, mirror, and the clicked message when it is neither) to `note`
	 * with no buttons (unless `keepRetry` re-offers `다시 요청` after a failed re-ask). Without a ledger row only
	 * the canonical and clicked cards are known.
	 */
	async redrawCards(approvalId: string, note: string, clicked?: string, keepRetry = false): Promise<void> {
		const row = this.#options.store.getApproval(approvalId);
		const [channel = "", ts = ""] = approvalId.split(":");
		const message = {
			text: `${APPROVAL_TITLE}\n${row === undefined ? note : `${row.summary}\n${note}`}`,
			...(row === undefined ? {} : { title: APPROVAL_TITLE, body: row.summary, buttonsNote: note }),
			buttons: keepRetry && row !== undefined ? [retryButton(channel, ts)] : [],
		};
		for (const ref of cardRefs(approvalId, row, false, clicked))
			await this.#rewrite(ref, message, "approval_redraw_failed");
	}

	/** Edits one card a ledger row names; false (logged) when the platform refuses it or the channel has no port — a bad ref is a per-card failure, never an aborted sweep. */
	async #rewrite(ref: CardRef, message: OutboundMessage, event: string): Promise<boolean> {
		const { conversationId: channel, messageId: ts } = ref;
		try {
			const port = this.#port(channel);
			await port.edit({ platform: port.platform, ...ref }, message);
			return true;
		} catch (error) {
			this.#options.log.warn(event, { channel, ts, error: String(error) });
			return false;
		}
	}
}
