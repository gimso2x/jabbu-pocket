import {
	type ActionButton,
	type ChannelPort,
	DEFAULT_SECRET_MODAL_TTL_MS,
	type MessageRef,
	type OutboundMessage,
	type SecretModalHandle,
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
import { type AnswerLedgerContext, answerSeen, recordAnswer } from "./answer-ledger";
import { cutCard } from "./approval-cut";
import { cardRefs, ExpiryRetryQueue, editCardRef } from "./approval-expire";
import {
	cutCounted,
	fullTextParts,
	mayOverflowCard,
	OVERFLOW_NOTICE,
	type Pause,
	postFullText,
	postPatiently,
} from "./approval-full-text";
import { deadlineNote, mirrorNote, REMINDER_LEAD_MS, reminderNote } from "./approval-notes";
import { CARD_BODY_LIMIT, choiceMessage } from "./choice-card";
import {
	type ApprovalDetail,
	type ApprovalOrigin,
	type CardReplyResult,
	type ChoiceCard,
	type ChoiceCardHandle,
	type ChoiceEvent,
	type ChoicePending,
	type ChoiceResult,
	type ChoiceSource,
	DETAIL_SECTIONS,
	NONE_EXTERNAL,
} from "./choice-types";

export type { ApprovalDetail, ApprovalOrigin, CardReplyResult };

import { OwnerClicks } from "./owner-clicks";

export type ApprovalDecision = "approve" | "deny";
export type ApprovalOutcome = "approved" | "denied" | "timeout";
/** What `ask` resolves to: a click/timeout outcome, or the owner's free-text thread reply on the card. */
export type ApprovalResult = ApprovalOutcome | { replied: string };

export const APPROVAL_ACTION_PREFIX = "jabbu:approval";
export const CHOICE_ACTION_PREFIX = "jabbu:choice";
/** An unanswered card counts as denied after this long; the deadline is shown under its buttons. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
const SUMMARY_LIMIT = 2500;
/** Per-section limit for the optional structured fields; the whole card stays under `CARD_LIMIT` for one card section. */
export const FIELD_LIMIT = 400;
const CARD_LIMIT = 2900;

/** The filled sections, redacted whole; drops none-ish `external` values. */
function redactedDetail(detail: ApprovalDetail | undefined): ApprovalDetail {
	const redacted: ApprovalDetail = {};
	for (const { key } of DETAIL_SECTIONS) {
		const value = detail?.[key];
		if (value === undefined || value.trim() === "" || (key === "external" && NONE_EXTERNAL.test(value))) continue;
		redacted[key] = redact(value);
	}
	return redacted;
}

const GH_REPO_FLAG = "(?:(?:-R|--repo)(?:\\s+|=)[^\\s;&|`\\n]+\\s+)*";
/** `gh` commands that write to GitHub where others can see it (issue/PR/comment/release/gist/repo, mutating `gh api`: an explicit method, or a field/`--input`/`graphql`, which make `gh api` POST by itself). The `\b` closes only the keyword branches: a `gh api` match can end on a flag followed by a quote or path. */
const GITHUB_PUBLISH = new RegExp(
	`\\bgh\\s+${GH_REPO_FLAG}(?:(?:(?:issue|pr)\\s+${GH_REPO_FLAG}(?:create|comment|edit|close|reopen|review|merge)|release\\s+${GH_REPO_FLAG}(?:create|delete|edit|upload)|gist\\s+create|repo\\s+${GH_REPO_FLAG}(?:create|edit|rename))\\b|api\\b[^\\n]*?(?:(?:-X|--method)[\\s=]*(?:POST|PATCH|PUT|DELETE)\\b|(?:^|\\s)(?:-f|-F|--field|--raw-field|--input)(?:[\\s=]|$)|(?:^|\\s)graphql(?:\\s|$)))`,
	"i",
);

/** Fill `external` when empty (or none-ish) but the action/summary publishes to GitHub so public posts never look like local approvals. */
function withExposure(summary: string, detail: ApprovalDetail | undefined): ApprovalDetail | undefined {
	if (detail?.external !== undefined && detail.external.trim() !== "" && !NONE_EXTERNAL.test(detail.external))
		return detail;
	const hit = GITHUB_PUBLISH.exec(`${detail?.action ?? ""}\n${summary}`);
	if (hit === null) return detail;
	return { ...detail, external: `GitHub에 게시합니다. 공개 저장소면 누구나 봅니다(감지: ${hit[0]})` };
}

/** Card text: header (with owner mention when escalated), summary, optional `요청 위치`, and one `• 라벨: 값` line per filled section. */
function renderCard(
	shownSummary: string,
	detail: ApprovalDetail,
	escalation: { ownerMention: string; where: string } | undefined,
): string {
	const title = detail.external === undefined ? "🔐 승인 요청" : "🌐 외부 공개 승인 요청";
	const header = escalation === undefined ? title : `${title} ${escalation.ownerMention}`;
	const lines = [`${header}\n${shownSummary}`];
	if (escalation !== undefined) lines.push(`요청 위치: ${escalation.where}`);
	for (const { key, label } of DETAIL_SECTIONS) {
		const value = detail[key];
		if (value !== undefined) lines.push(`• ${label}: ${value}`);
	}
	return cutCodePointSafe(lines.join("\n"), CARD_LIMIT);
}

/**
 * `jabbu:approval:<approve|deny|retry>:<channel>:<ts>`; channel ids and message ts contain no colon. The key is always
 * the canonical card's, also on its mirror in the asking thread, so either card settles the same pending request.
 */
export function approvalActionId(decision: ApprovalDecision | "retry", channel: string, ts: string): string {
	return `${APPROVAL_ACTION_PREFIX}:${decision}:${channel}:${ts}`;
}

/** Approve/deny buttons of one card; their action ids carry the card's own message id. */
function approvalButtons(channel: string, ts: string): ActionButton[] {
	return [
		{ actionId: approvalActionId("approve", channel, ts), label: "승인", value: "approve", style: "primary" },
		{ actionId: approvalActionId("deny", channel, ts), label: "거부", value: "deny", style: "danger" },
	];
}

/** The one button of a timed-out card that came from a thread: the daemon asks that thread again (`다시 요청`). */
function retryButton(channel: string, ts: string): ActionButton {
	return { actionId: approvalActionId("retry", channel, ts), label: "다시 요청", value: "retry" };
}

/** `jabbu:choice:<n>:<channel>:<ts>`: button `n` of the choice card `<channel>:<ts>` (no colon in either, as above). */
export function choiceActionId(index: number, channel: string, ts: string): string {
	return `${CHOICE_ACTION_PREFIX}:${index}:${channel}:${ts}`;
}

export function parseChoiceActionId(actionId: string): { index: number; channel: string; ts: string } | undefined {
	const parts = actionId.split(":");
	if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== CHOICE_ACTION_PREFIX) return undefined;
	const [, , index, channel, ts] = parts;
	if (index === undefined || !/^\d+$/.test(index) || !channel || !ts) return undefined;
	return { index: Number(index), channel, ts };
}

export function parseApprovalActionId(
	actionId: string,
): { decision: ApprovalDecision | "retry"; channel: string; ts: string } | undefined {
	const parts = actionId.split(":");
	if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== APPROVAL_ACTION_PREFIX) return undefined;
	const [, , decision, channel, ts] = parts;
	if ((decision !== "approve" && decision !== "deny" && decision !== "retry") || !channel || !ts) return undefined;
	return { decision, channel, ts };
}

/** The canonical card of a `다시 요청` click; `undefined` for any other action id. */
export function parseApprovalRetryActionId(actionId: string): { channel: string; ts: string } | undefined {
	const parsed = parseApprovalActionId(actionId);
	return parsed?.decision === "retry" ? { channel: parsed.channel, ts: parsed.ts } : undefined;
}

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

interface Pending {
	/** Settles once; returns false when the request was already decided (click, timeout or abort). */
	settle: (outcome: ApprovalResult) => boolean;
	isSettled: () => boolean;
	/** False when the ledger row could not be created, so there is no durable row to arbitrate against. */
	recorded: boolean;
	/** The asking conversation, when the request came from one. */
	originKey: string | undefined;
	/** The running turn's opRef when the request was opened (absent for standalone callers). */
	opRef?: string | undefined;
	/** Marks the wait aborted and settles it as denied when its turn ends or is withdrawn. */
	withdraw: () => void;
	/** The request text as the card shows it. */
	summary: string;
	/** The card and its mirror in the asking thread (once posted). */
	cards: () => MessageRef[];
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
/** At most 75 characters per button label. */
const BUTTON_LABEL_LIMIT = 75;

/** The owner's text as a card input; `files` only when some came with it. */
function textEvent(text: string, files: readonly string[] = []): ChoiceEvent {
	return files.length === 0 ? { kind: "text", text } : { kind: "text", text, files };
}

/** One short line of the owner's reply for the settled card. */
function replyLine(text: string): string {
	return cutCodePointSafe(redact(text).replace(/\s+/g, " ").trim(), 200);
}

const FINAL_TEXT: Record<ApprovalOutcome, string> = {
	approved: "✅ 승인됨",
	denied: "⛔ 거절됨",
	timeout: "⌛ 시간 초과: 거절로 처리됨",
};

/** A planned restart cut (`apply` past its drain limit) withdrew the pending card; the resumed turn may ask again. */
export const RESTART_CUT_CARD_TEXT = "⏹ 재시작으로 취소됨 — 이어가기 턴이 필요하면 다시 요청합니다";

/** The waiting tool call was aborted (daemon restart, stopped turn): nobody pressed anything, so it is not a denial. */
const ABORTED_TEXT = "⌛ 기다리던 작업이 중단돼 만료됨(데몬 재시작 등) — 필요하면 다시 요청해 주세요";

/** The longest delay `setTimeout` keeps (2^31-1 ms, about 24.8 days); a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface SecretRequestOptions {
	signal?: AbortSignal | undefined;
	cardText?: string;
	buttonLabel?: string;
	indexValue?: boolean;
	trackDialog?: boolean;
	/** Called after the button card post succeeds, before waiting for the modal result (lets a caller confirm posting). */
	onPosted?: (card: MessageRef) => void;
}

/** A secret modal request waiting for its result: the button card, the modal handle and how a restart cut ends it. */
interface PendingSecretDialog {
	originKey: string;
	/** The running turn's opRef when the secret modal was opened (absent for standalone `!secret`). */
	opRef?: string | undefined;
	card: MessageRef;
	handle: SecretModalHandle;
	trackDialog: boolean;
	cut: boolean;
	isSettled: () => boolean;
	settle: (result: SecretModalResult) => void;
}

/** Posts approve/deny buttons in the owner's DM and resolves on owner click (timeout counts as denied). */
export class ApprovalBroker {
	readonly #options: ApprovalBrokerOptions;
	readonly #timers: ApprovalTimers;
	readonly #pause: Pause = (ms) => new Promise((resolve) => void this.#timers.set(resolve, ms));
	readonly #clock: { now(): number };
	readonly #answers: AnswerLedgerContext;
	/** `HH:MM` in the bot's zone for the deadline line under the buttons and the result line. */
	readonly #deadline: Intl.DateTimeFormat;
	readonly #pending = new Map<string, Pending>();
	readonly #choices = new Map<string, ChoicePending>();
	readonly #heldInput = new Map<string, { text: string; opRef: string | undefined; at: number }>();
	/** Withdrawn by `cancelForRestart` (final card keeps the restart text, not the abort/timeout one): cut approval ids, and cut choice dialogs for `settleCutWaits` to end. `#cutEpoch` is the cut generation: `settleCutWaits` bumps it, so an in-flight `cancelForRestart` stops cutting instead of adding to the cleared sets. */
	readonly #cut = new Set<string>();
	#cutEpoch = 0;
	readonly #cutChoices = new Set<ChoicePending>();
	readonly #secretDialogs = new Map<string, PendingSecretDialog>();
	readonly #cutSecretDialogs = new Set<PendingSecretDialog>();
	/** Cards whose expiry rewrite failed: retried on later sweeps, dropped after ten tries. */
	readonly #failedExpiry = new ExpiryRetryQueue();
	/** The `ask` labels the owner confirmed, the evidence the onboarding tool takes. */
	readonly ownerClicks = new OwnerClicks(() => this.#clock.now());
	#escalation: EscalationChannels = {};

	constructor(options: ApprovalBrokerOptions) {
		this.#options = options;
		this.setEscalationChannel(options.escalationChannel);
		this.#timers = options.timers ?? realTimers;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#answers = { ...options, port: (channel) => this.#port(channel), now: () => this.#clock.now() };
		this.#deadline = new Intl.DateTimeFormat("en-GB", {
			timeZone: options.timezone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	/** Approval requests still waiting for the owner: their key, asking conversation and shown summary. */
	pendingRequests(): Array<{ approvalId: string; originKey: string | undefined; summary: string }> {
		return [...this.#pending].map(([approvalId, p]) => ({ approvalId, originKey: p.originKey, summary: p.summary }));
	}

	/**
	 * A planned restart cut: every pending request's ledger row is expired (the next boot leaves its card alone), a later
	 * click or reply is no longer taken as its answer (even when the row could not be expired) and its cards say
	 * {@link RESTART_CUT_CARD_TEXT} without buttons; a card that cannot be edited gets the line as a reply in its thread
	 * instead. Open choice dialogs are withdrawn the same way: their rows expire, their cards say the restart line, and a
	 * later answer is no longer taken. The waiting tool calls stay open — the restart ends them. Returns how many
	 * requests were withdrawn.
	 */
	async cancelForRestart(): Promise<number> {
		const { store, log } = this.#options;
		const now = this.#clock.now();
		const epoch = this.#cutEpoch;
		const portFor = (channel: string) => this.#port(channel);
		const expireRow = (id: string): void => {
			try {
				store.decideApproval(id, "expired", now);
			} catch (error) {
				log.warn("approval_cut_ledger_failed", { id, error: String(error) });
			}
		};
		const requests = [...this.#pending].filter(([, p]) => !p.isSettled());
		let cut = 0;
		for (; cut < requests.length && epoch === this.#cutEpoch; cut += 1) {
			const [approvalId, p] = requests[cut] as [string, Pending];
			this.#cut.add(approvalId);
			if (p.recorded) expireRow(approvalId);
			const message = {
				text: `🔐 승인 요청\n${p.summary}\n${RESTART_CUT_CARD_TEXT} · ${this.#deadline.format(now)}`,
				title: "🔐 승인 요청",
				body: p.summary,
				buttons: [],
				buttonsNote: `${RESTART_CUT_CARD_TEXT} · ${this.#deadline.format(now)}`,
			};
			for (const ref of p.cards())
				if (epoch === this.#cutEpoch) await cutCard(portFor, log, ref, message, RESTART_CUT_CARD_TEXT);
			log.info("approval_cut", { id: approvalId });
		}
		const choices = [...this.#choices].filter(([, c]) => c.isOpen());
		for (const [key, choice] of choices) {
			if (epoch !== this.#cutEpoch) break;
			expireRow(key);
			this.#cutChoices.add(choice);
			// Before the edit: an answer that arrives while it is in flight must not reach the dying turn.
			this.#choices.delete(key);
			await cutCard(portFor, log, choice.card, { text: RESTART_CUT_CARD_TEXT, buttons: [] }, RESTART_CUT_CARD_TEXT);
			log.info("approval_cut", { id: key });
		}
		const secrets = [...this.#secretDialogs.entries()].filter(([, d]) => !d.isSettled());
		let secretCut = 0;
		for (const [key, dialog] of secrets) {
			if (epoch !== this.#cutEpoch) break;
			dialog.cut = true;
			this.#cutSecretDialogs.add(dialog);
			dialog.handle.cancel();
			await cutCard(portFor, log, dialog.card, { text: RESTART_CUT_CARD_TEXT, buttons: [] }, RESTART_CUT_CARD_TEXT);
			this.#secretDialogs.delete(key);
			log.info("approval_cut", { id: key });
			secretCut += 1;
		}
		return cut + choices.length + secretCut;
	}

	/** A drain cancelled after a cut settles every cut wait still open as a timeout: its turn proceeds as denied at once (no 30-minute wait on a buttonless card) and the card shows the timeout line instead of the restart-cancelled text. Cut choice dialogs end the same way, so their waiting dialog returns promptly instead of parking until its own deadline. */
	settleCutWaits(): void {
		this.#cutEpoch += 1;
		for (const approvalId of this.#cut) this.#pending.get(approvalId)?.settle("timeout");
		this.#cut.clear();
		for (const choice of this.#cutChoices) choice.end({ kind: "timeout" });
		this.#cutChoices.clear();
		for (const dialog of this.#cutSecretDialogs) {
			dialog.settle({ ok: false, reason: "cancelled" });
			dialog.handle.cancel();
		}
		this.#cutSecretDialogs.clear();
	}

	/** Config reload: cards requested from now on go to the new escalation channels */
	setEscalationChannel(channel: EscalationChannels | undefined): void {
		this.#escalation = { ...channel };
	}

	/** `채널·스레드 링크` text of the requesting conversation; without a thread link it is the channel alone. */
	#whereOf(origin: ApprovalOrigin, threadUrl: string | undefined): string {
		// A Discord DM id is a snowflake, so only the origin's kind tells it.
		const label = parseChatOrigin(origin.originKey)?.kind === "dm" ? "DM" : `<#${origin.channel}>`;
		return threadUrl === undefined ? label : `${label} · <${threadUrl}|스레드 보기>`;
	}

	/** Best-effort link to one message; a failed lookup is logged and reads as no link. */
	async #permalink(channel: string, ts: string): Promise<string | undefined> {
		return this.#port(channel)
			.permalink(this.#ref(channel, ts))
			.catch((error) => {
				this.#options.log.warn("approval_permalink_failed", { channel, error: String(error) });
				return undefined;
			});
	}

	/**
	 * Posts the card and waits for the owner. With an `origin` and an `escalationChannel` the card goes to the
	 * escalation channel (owner mention + `요청 위치`) and one pointer line lands in the asking thread; the origin is
	 * also stored on the ledger row, so a reply in the card's thread can find its way back to the asking session. A card
	 * that cannot show everything goes out only after the full text did; when that fails this throws and no card exists.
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
		const { signal, detail, origin } = options;
		const { log, store } = this.#options;
		// Each platform has its own escalation channel: a request never moves to another platform's.
		const requestPlatform = platformOfConversationId(requestChannel);
		const escalation = requestPlatform === "discord" ? this.#escalation[requestPlatform] : undefined;
		const escalated =
			origin !== undefined &&
			escalation !== undefined &&
			escalation !== requestChannel &&
			platformOfConversationId(escalation) === requestPlatform;
		const channel = escalated ? escalation : requestChannel;
		const port = this.#port(channel);
		// Computed once: the card header and the ledger summary (and sections) must show the exact same text.
		const fullSummary = redact(summary);
		const fullSections = redactedDetail(withExposure(summary, detail));
		const shown = cutCounted(fullSummary, SUMMARY_LIMIT);
		const sections: ApprovalDetail = {};
		let truncated = shown !== fullSummary;
		for (const { key } of DETAIL_SECTIONS) {
			const value = fullSections[key];
			if (value === undefined) continue;
			sections[key] = cutCounted(value, FIELD_LIMIT);
			truncated ||= sections[key] !== value;
		}
		const originUrl =
			origin?.threadTs === undefined ? undefined : await this.#permalink(origin.channel, origin.threadTs);
		const escalationLine = escalated
			? { ownerMention: port.mentionUser(this.#ownerOf(channel)), where: this.#whereOf(origin, originUrl) }
			: undefined;
		// `header` stays the notification/fallback text; the card itself shows the sections as fields, not as lines.
		const header = renderCard(shown, sections, escalationLine);
		const fields = DETAIL_SECTIONS.flatMap(({ key, label }) =>
			sections[key] === undefined ? [] : [{ label, value: sections[key] }],
		);
		const body =
			escalationLine === undefined
				? shown
				: `${escalationLine.ownerMention}\n${shown}\n요청 위치: ${escalationLine.where}`;
		const overflow = mayOverflowCard(body, fields);
		const cardShape = {
			title: sections.external === undefined ? "🔐 승인 요청" : "🌐 외부 공개 승인 요청",
			body: overflow ? `${OVERFLOW_NOTICE}\n${body}` : body,
			...(fields.length === 0 ? {} : { fields }),
		};
		// The mirror in the asking thread: same title and fields, no owner mention (one notification is enough).
		const mirrorShape = { ...cardShape, body: overflow ? `${OVERFLOW_NOTICE}\n${shown}` : shown };
		let mirror: MessageRef | undefined;
		const fullParts = truncated || overflow ? fullTextParts(fullSummary, fullSections) : [];
		try {
			await postFullText(port, { conversationId: channel }, fullParts, this.#pause);
		} catch (error) {
			log.warn("approval_full_text_failed", { channel, error: String(error) });
			throw new Error(`승인 요청 전문을 올리지 못해 승인 카드를 내지 않았습니다: ${String(error)}`, { cause: error });
		}
		const cardMessage = { text: header, ...cardShape };
		// The parts may have spent the channel's rate limit; a card without parts is posted once, as ever.
		const card =
			fullParts.length === 0
				? await port.post({ conversationId: channel }, cardMessage)
				: await postPatiently(port, { conversationId: channel }, cardMessage, this.#pause);
		const key = `${channel}:${card.messageId}`;
		// Before the buttons go up (no click can arrive yet); a failed lookup only leaves the dashboard without a link.
		const cardUrl = await this.#permalink(channel, card.messageId);
		const now = this.#clock.now();
		const timeoutMs = Math.min(this.#options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS, MAX_TIMER_DELAY_MS);
		let recorded = true;
		try {
			store.createApproval({
				approvalId: key,
				channel,
				messageTs: card.messageId,
				summary: shown,
				createdAt: now,
				expiresAt: now + timeoutMs,
				detail: sections,
				kind: "approval",
				cardUrl,
				originUrl,
				...(origin === undefined
					? {}
					: {
							originKey: origin.originKey,
							...(origin.threadTs === undefined ? {} : { originThreadRef: `${origin.channel}:${origin.threadTs}` }),
						}),
			});
		} catch (error) {
			recorded = false;
			log.warn("approval_record_failed", { channel, ts: card.messageId, error: String(error) });
		}
		const decision = Promise.withResolvers<ApprovalResult>();
		let settled = false;
		const settle = (outcome: ApprovalResult): boolean => {
			if (settled) return false;
			settled = true;
			decision.resolve(outcome);
			return true;
		};
		const timer = this.#timers.set(() => settle("timeout"), timeoutMs);
		// The tool call itself still returns `denied`; only the ledger and the card tell an abort from the owner's no.
		let aborted = false;
		const onAbort = () => {
			if (settle("denied")) aborted = true;
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#pending.set(key, {
			settle,
			isSettled: () => settled,
			recorded,
			originKey: origin?.originKey,
			opRef: origin?.opRef,
			withdraw: onAbort,
			summary: shown,
			cards: () => (mirror === undefined ? [card] : [card, mirror]),
		});
		let result: ApprovalResult = "denied";
		// A card whose buttons never attached was never decidable: the ledger records it expired and the card
		// shows the timeout line, never an owner denial (the tool call itself still returns `denied`).
		let buttonsAttached = false;
		let reminder: unknown;
		try {
			// The action ids carry the message's own ts, which exists only after the post.
			await port.edit(card, {
				text: header,
				...cardShape,
				buttons: approvalButtons(channel, card.messageId),
				buttonsNote: deadlineNote(now + timeoutMs, timeoutMs, this.#deadline),
			});
			buttonsAttached = true;
			// Armed after the expiry timer; a limit of twice the lead or less gets no reminder.
			if (timeoutMs > 2 * REMINDER_LEAD_MS)
				reminder = this.#timers.set(
					() => {
						// A card cut for a restart has no buttons left but its wait is still open.
						if (!settled && !this.#cut.has(key)) void this.#remind(card, shown, cardUrl, now + timeoutMs);
					},
					Math.max(now + timeoutMs - REMINDER_LEAD_MS - this.#clock.now(), 0),
				);
			log.info("approval_requested", { channel, ts: card.messageId });
			if (escalated) {
				mirror =
					origin.threadTs === undefined
						? undefined
						: await this.#postMirror(origin.channel, origin.threadTs, fullParts, {
								text: renderCard(shown, sections, undefined),
								...mirrorShape,
								buttons: approvalButtons(channel, card.messageId),
								buttonsNote: mirrorNote(channel, cardUrl, now + timeoutMs, this.#deadline),
							});
				if (mirror === undefined) await this.#postPointer(origin, channel, cardUrl, shown);
				else {
					if (recorded) this.#recordMirror(key, mirror);
					log.info("approval_mirrored", { channel, ts: card.messageId, mirror: mirror.messageId });
				}
			}
			if (signal?.aborted) onAbort();
			result = await decision.promise;
			log.info("approval_resolved", {
				channel,
				ts: card.messageId,
				outcome: typeof result === "string" ? result : "replied",
			});
		} catch (error) {
			log.warn("approval_failed", { channel, ts: card.messageId, error: String(error) });
		} finally {
			this.#timers.clear(timer);
			this.#timers.clear(reminder);
			signal?.removeEventListener("abort", onAbort);
			this.#pending.delete(key);
		}
		// The ledger row is the authority: a racing click or sweeper already flipped it, and this no-ops then.
		// A reply already settled its own ledger row (`handleCardReply`); only click/timeout/abort outcomes land here.
		if (typeof result === "string") {
			const ownerDenied = result === "denied" && !aborted && buttonsAttached;
			const status = result === "approved" ? "approved" : ownerDenied ? "denied" : "expired";
			try {
				store.decideApproval(key, status, this.#clock.now());
			} catch (error) {
				log.warn("approval_decide_failed", { channel, ts: card.messageId, error: String(error) });
			}
		}
		const cut = this.#cut.delete(key);
		const outcomeText = cut
			? RESTART_CUT_CARD_TEXT
			: aborted
				? ABORTED_TEXT
				: typeof result === "string"
					? FINAL_TEXT[buttonsAttached ? result : "timeout"]
					: `💬 답장으로 처리됨: ${replyLine(shownAnswer(result.replied))}`;
		// The buttons give way to the result line; title and fields stay so the card still says what was decided.
		const resultLine = `${outcomeText} · ${this.#deadline.format(this.#clock.now())}`;
		// A timed-out request from a thread offers one `다시 요청` (the daemon asks that thread again); no other outcome does.
		const buttons =
			!cut && result === "timeout" && recorded && origin?.threadTs !== undefined
				? [retryButton(channel, card.messageId)]
				: [];
		try {
			await port.edit(card, { text: `${header}\n${resultLine}`, ...cardShape, buttons, buttonsNote: resultLine });
		} catch (error) {
			log.warn("approval_final_update_failed", { channel, ts: card.messageId, error: String(error) });
		}
		if (mirror !== undefined) {
			try {
				await port.edit(mirror, {
					text: `${renderCard(shown, sections, undefined)}\n${resultLine}`,
					...mirrorShape,
					buttons,
					buttonsNote: resultLine,
				});
			} catch (error) {
				log.warn("approval_mirror_update_failed", { channel: mirror.conversationId, error: String(error) });
			}
		}
		if (!cut && !aborted && result !== "timeout") this.#ownerAnswered(origin);
		return result;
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
		options: { signal?: AbortSignal | undefined } = {},
	): Promise<ChoiceCardHandle> {
		const { signal } = options;
		const { log, store } = this.#options;
		const port = this.#port(origin.channel);
		// omp's dialog timeout is any number; past the timer limit setTimeout would fire at once and the deadline
		// line could not format the date (RangeError), so the card is held open at most that long.
		const timeoutMs = Math.min(
			card.timeoutMs ?? this.#options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
			MAX_TIMER_DELAY_MS,
		);
		let body = cutCodePointSafe(redact(card.text), CARD_LIMIT);
		const note = `⏳ ${this.#deadline.format(this.#clock.now() + timeoutMs)}까지 답이 없으면 ${card.fallback}로 처리됩니다`;
		const target = {
			conversationId: origin.channel,
			...(origin.threadTs === undefined ? {} : { threadId: origin.threadTs }),
		};
		// A body over Discord's plain content limit goes as an embed body; reply-only cards carry the deadline in the text.
		const useCard = body.length + note.length + 1 > CARD_BODY_LIMIT;
		const posting = this.#clock.now();
		const posted = await port.post(
			target,
			useCard
				? choiceMessage({ text: body, note, buttons: [], card: true })
				: { text: card.buttons.length === 0 ? `${body}\n${note}` : body },
		);
		const channel = posted.conversationId;
		const ts = posted.messageId;
		const key = `${channel}:${ts}`;
		const now = this.#clock.now();
		const render = (text: string, labels: readonly string[]) => {
			const buttons = labels.map((label, index) => ({
				actionId: choiceActionId(index, channel, ts),
				label: cutCodePointSafe(redact(label), BUTTON_LABEL_LIMIT),
				value: String(index),
				...(card.recommended?.includes(index) ? { style: "primary" as const } : {}),
			}));
			return choiceMessage({ text, note, buttons, card: useCard });
		};
		try {
			store.createApproval({
				approvalId: key,
				channel,
				messageTs: ts,
				summary: cutCodePointSafe(body, SUMMARY_LIMIT),
				createdAt: now,
				expiresAt: now + timeoutMs + CHOICE_LEDGER_GRACE_MS,
				kind: "choice",
				originKey: origin.originKey,
				...(origin.threadTs === undefined ? {} : { originThreadRef: `${origin.channel}:${origin.threadTs}` }),
			});
		} catch (error) {
			log.warn("choice_record_failed", { channel, ts, error: String(error) });
		}
		const warn = (p: Promise<unknown>, ev: string) =>
			p.catch((error) => log.warn(ev, { channel, ts, error: String(error) }));
		const queue: Array<{ result: ChoiceResult; source?: ChoiceSource | undefined; dropped: number }> = [];
		let wake: (() => void) | undefined;
		let ended: ChoiceResult | undefined;
		let closed = false;
		let hinted = false;
		/** The latest card-thread reply the card read: the ledger's `reply_ts`, so its backfill replay is a duplicate. */
		let replyTs: string | undefined;
		const enqueue = (result: ChoiceResult, source?: ChoiceSource, dropped = 0): void => {
			queue.push({ result, source, dropped });
			wake?.();
		};
		/** Tells the owner, once an answer is read (or a card reply refused), that its files went nowhere. */
		const tellDropped = (count: number): void => {
			if (count === 0) return;
			const text = `📎 카드 답장에 붙은 첨부 ${count}개는 받지 않았습니다. 필요하면 대화에 따로 올려 주세요`;
			void warn(port.post(target, { text }), "choice_files_notice_failed");
		};
		const end = (result: { kind: "timeout" } | { kind: "cancelled" }): void => {
			if (ended !== undefined || closed) return;
			ended = result;
			enqueue(result);
		};
		// A card with omp's deadline must end before omp's own timer, which picks the defaults and drops the answers given
		// so far: the time the post took comes out.
		const held = origin.noAutoPick === true || card.timeoutMs !== undefined ? this.#clock.now() - posting : 0;
		const timer = this.#timers.set(() => end({ kind: "timeout" }), Math.max(timeoutMs - held, 0));
		const onAbort = () => end({ kind: "cancelled" });
		signal?.addEventListener("abort", onAbort, { once: true });
		const clipLabels = (labels: readonly string[]) =>
			labels.map((l) => cutCodePointSafe(redact(l), BUTTON_LABEL_LIMIT));
		const pending: ChoicePending = {
			originKey: origin.originKey,
			opRef: origin.opRef,
			buttons: card.buttons.length,
			buttonLabels: clipLabels(card.buttons),
			recommended: card.recommended,
			card: posted,
			end,
			push: (event, source) => {
				if (closed || ended !== undefined) return false;
				if (event.kind === "choice") {
					enqueue(event, source);
					return true;
				}
				const { text, files = [] } = event;
				const dropped = card.takesFiles?.(text) === true ? 0 : files.length;
				if ((dropped > 0 && text.trim() === "") || card.acceptsText?.(text, files.length > 0) === false) {
					if (card.rejectHint !== undefined && !hinted) {
						hinted = true;
						body = `${body}\n${card.rejectHint}`;
						port.edit(posted, render(body, card.buttons)).catch((error) => {
							log.warn("choice_hint_failed", { channel, ts, error: String(error) });
						});
					}
					log.info("choice_text_refused", { channel, ts });
					// A refused card reply is ignored, files and all; a conversation message goes its normal way with them.
					if (source?.replyTs !== undefined) tellDropped(files.length);
					source?.onRead?.(false);
					return false;
				}
				enqueue(dropped > 0 ? { kind: "text", text } : event, source, dropped);
				return true;
			},
			isOpen: () => !closed && ended === undefined,
			replies: new Set(),
		};
		this.#choices.set(key, pending);
		const release = (): void => {
			closed = true;
			this.#timers.clear(timer);
			signal?.removeEventListener("abort", onAbort);
			this.#choices.delete(key);
			// Inputs the card never read (a reply right behind the click that closed a select) go back to their sender.
			const unread = queue.filter((entry) => entry.source?.onRead !== undefined);
			queue.splice(0, queue.length, ...queue.filter((entry) => entry.source?.onRead === undefined));
			if (unread.length > 0) log.info("choice_reply_unread", { channel, ts, count: unread.length });
			for (const entry of unread) entry.source?.onRead?.(false);
		};
		try {
			if (card.buttons.length > 0) await port.edit(posted, render(body, card.buttons));
		} catch (error) {
			log.warn("choice_buttons_failed", { channel, ts, error: String(error) });
		}
		log.info("choice_requested", { channel, ts, origin: origin.originKey, buttons: card.buttons.length });
		if (signal?.aborted) onAbort();
		return {
			next: async () => {
				for (;;) {
					const head = queue.shift();
					if (head !== undefined) {
						const { result, source, dropped } = head;
						// A terminal result stays readable: every later read returns it too.
						if (result.kind === "timeout" || result.kind === "cancelled") queue.unshift(head);
						if (source?.replyTs !== undefined) replyTs = source.replyTs;
						source?.onRead?.(true);
						tellDropped(dropped);
						return result;
					}
					const arrived = Promise.withResolvers<void>();
					wake = arrived.resolve;
					await arrived.promise;
					wake = undefined;
				}
			},
			update: async (text, labels) => {
				if (closed) return;
				body = cutCodePointSafe(redact(text), CARD_LIMIT);
				pending.buttons = labels.length;
				pending.buttonLabels = clipLabels(labels);
				const msg = labels.length === 0 ? { ...render(body, labels), buttons: [] } : render(body, labels);
				await warn(port.edit(posted, msg), "choice_update_failed");
			},
			notice: async (text) => {
				if (!closed)
					await warn(port.post(target, { text: cutCodePointSafe(redact(text), 400) }), "choice_notice_failed");
			},
			close: async (finalLine, answer) => {
				if (closed) return;
				release();
				try {
					if (answer === undefined) store.decideApproval(key, "expired", this.#clock.now());
					else store.replyApproval(key, replyTs ?? `choice:${ts}`, answer, this.#clock.now());
				} catch (error) {
					log.warn("choice_decide_failed", { channel, ts, error: String(error) });
				}
				log.info("choice_resolved", {
					channel,
					ts,
					outcome: ended?.kind ?? (answer === undefined ? "closed" : "answered"),
				});
				const finalText = `${body}\n${cutCodePointSafe(redact(finalLine), 400)}`;
				// A card edit keeps the result in the embed body; plain mode keeps it in the content and clears the buttons.
				const finalMsg = useCard ? { text: "", body: finalText } : { text: finalText, buttons: [] };
				await warn(port.edit(posted, finalMsg), "choice_final_update_failed");
				if (ended === undefined && answer !== undefined) this.#ownerAnswered(origin);
			},
		};
	}

	/** An answered card closed in the origin's thread: the daemon shows "working" again while the turn goes on. */
	#ownerAnswered(origin: ApprovalOrigin | undefined): void {
		if (origin?.threadTs === undefined) return;
		this.#options.onOwnerAnswered?.({ originKey: origin.originKey, threadRef: `${origin.channel}:${origin.threadTs}` });
	}

	/** Choice and tracked secret cards of `originKey` still waiting for the owner (scoped to `opRef` when given). */
	openDialogs(originKey: string, opRef?: string): number {
		const choices = [...this.#choices.values()].filter(
			(choice) => choice.originKey === originKey && choice.isOpen() && matchesTurnOp(choice.opRef, opRef),
		).length;
		const secrets = [...this.#secretDialogs.values()].filter(
			(dialog) =>
				dialog.originKey === originKey &&
				dialog.trackDialog &&
				!dialog.isSettled() &&
				matchesTurnOp(dialog.opRef, opRef),
		).length;
		return choices + secrets;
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
		const { log } = this.#options;
		const port = this.#port(origin.channel);
		const requestModal = port.requestSecretModal?.bind(port);
		if (requestModal === undefined) return undefined;
		let handle: SecretModalHandle | undefined;
		try {
			handle = requestModal(options);
		} catch (error) {
			log.warn("secret_modal_request_failed", { channel: origin.channel, error: String(error) });
			return undefined;
		}
		if (handle === undefined) return undefined;
		const target = {
			conversationId: origin.channel,
			...(origin.threadTs === undefined ? {} : { threadId: origin.threadTs }),
		};
		const cardText = cutCodePointSafe(
			redact(
				opts.cardText ??
					`🔒 ${options.title}\n아래 버튼을 눌러 모달에서 비밀값을 입력하세요. 비밀값을 채팅에 쓰지 마세요.`,
			),
			CARD_LIMIT,
		);
		const buttonLabel = cutCodePointSafe(redact(opts.buttonLabel ?? "🔒 비밀 입력"), BUTTON_LABEL_LIMIT);
		let posted: MessageRef;
		try {
			posted = await port.post(target, {
				text: cardText,
				buttons: [{ actionId: handle.customId, label: buttonLabel, style: "primary" }],
			});
		} catch (error) {
			handle.cancel();
			throw error;
		}
		const outcome = Promise.withResolvers<SecretModalResult>();
		let settled = false;
		const settle = (result: SecretModalResult): void => {
			if (settled) return;
			settled = true;
			outcome.resolve(result);
		};
		const key = `${posted.conversationId}:${posted.messageId}`;
		const dialog: PendingSecretDialog = {
			originKey: origin.originKey,
			opRef: origin.opRef,
			card: posted,
			handle,
			trackDialog: opts.trackDialog !== false,
			cut: false,
			isSettled: () => settled,
			settle,
		};
		this.#secretDialogs.set(key, dialog);
		const modal = handle;
		const timer = this.#timers.set(
			() => {
				modal.cancel();
				settle({ ok: false, reason: "expired" });
			},
			Math.min(options.ttlMs ?? DEFAULT_SECRET_MODAL_TTL_MS, MAX_TIMER_DELAY_MS),
		);
		const onAbort = () => {
			modal.cancel();
			settle({ ok: false, reason: "cancelled" });
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		if (opts.signal?.aborted === true) onAbort();
		modal.promise.then(settle, (error) => {
			log.warn("secret_modal_failed", { channel: posted.conversationId, ts: posted.messageId, error: String(error) });
			settle({ ok: false, reason: "cancelled" });
		});
		try {
			opts.onPosted?.(posted);
		} catch (error) {
			log.warn("secret_modal_on_posted_failed", { channel: posted.conversationId, error: String(error) });
		}
		let result: SecretModalResult;
		try {
			result = await outcome.promise;
		} finally {
			this.#timers.clear(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			this.#secretDialogs.delete(key);
		}
		const cut = dialog.cut || this.#cutSecretDialogs.delete(dialog);
		if (cut) return { ok: false, reason: "cancelled" };
		if (result.ok) {
			if (opts.indexValue !== false) indexSecretValue(result.value);
			this.#ownerAnswered(origin);
		}
		const statusLine = result.ok
			? `✅ 비밀값 수신 완료 (${result.value.length}자)`
			: result.reason === "expired"
				? "⏱️ 시간 초과"
				: "🚫 취소됨";
		try {
			await port.edit(posted, { text: statusLine, buttons: [] });
		} catch (error) {
			log.warn("secret_modal_card_edit_failed", {
				channel: posted.conversationId,
				ts: posted.messageId,
				error: String(error),
			});
		}
		return result;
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
		this.#heldInput.delete(originKey);
		if (held.opRef !== opRef || this.#clock.now() - held.at > HELD_INPUT_TTL_MS) {
			const reason = held.opRef !== opRef ? "other_turn" : "expired";
			this.#options.log.info("dialog_pending_text_dropped", { origin: originKey, reason });
			return undefined;
		}
		return held.text;
	}

	/** Waits for a card write behind an answer the owner gave: a failure is logged and never costs that answer. */
	async cardWrite(origin: ApprovalOrigin, write: Promise<void>): Promise<void> {
		try {
			await write;
		} catch (error) {
			this.#options.log.warn("choice_card_write_failed", { origin: origin.originKey, error: String(error) });
		}
	}

	/** Files the `ask` questions the deadline answered for the dashboard; a ledger failure is logged, the dialog goes on. */
	recordAutoChoices(origin: ApprovalOrigin, picks: ReadonlyArray<{ question: string; chosen: string }>): void {
		const createdAt = this.#clock.now();
		const threadRef = origin.threadTs === undefined ? undefined : `${origin.channel}:${origin.threadTs}`;
		for (const pick of picks) {
			try {
				this.#options.store.addAutoChoice({
					originKey: origin.originKey,
					threadRef,
					question: cutCodePointSafe(redact(pick.question), FIELD_LIMIT),
					chosen: cutCodePointSafe(redact(pick.chosen), FIELD_LIMIT),
					createdAt,
				});
			} catch (error) {
				this.#options.log.warn("auto_choice_record_failed", { origin: origin.originKey, error: String(error) });
			}
		}
	}

	/** Drops a held text that will not be used (the next dialog is no `input`, or the turn ended); scoped to `opRef` when given. */
	dropInput(originKey: string, reason: string, opRef?: string): void {
		const held = this.#heldInput.get(originKey);
		if (held === undefined) return;
		if (opRef !== undefined && held.opRef !== opRef) return;
		this.#heldInput.delete(originKey);
		this.#options.log.info("dialog_pending_text_dropped", { origin: originKey, reason });
	}

	/**
	 * Synchronously withdraws every pending approval, choice card, secret dialog and held input owned strictly by
	 * `(originKey, opRef)`. Cards without an `opRef` (standalone `!secret`) or belonging to another turn stay open.
	 */
	withdrawForTurn(originKey: string, opRef: string, reason = "turn_ended"): number {
		const { store, log } = this.#options;
		const now = this.#clock.now();
		let count = 0;
		for (const [key, pending] of [...this.#pending]) {
			if (pending.originKey !== originKey || pending.opRef !== opRef || pending.isSettled()) continue;
			this.#pending.delete(key);
			if (pending.recorded) {
				try {
					store.decideApproval(key, "expired", now);
				} catch (error) {
					log.warn("approval_withdraw_ledger_failed", { id: key, error: String(error) });
				}
			}
			pending.withdraw();
			count += 1;
		}
		for (const [key, choice] of [...this.#choices]) {
			if (choice.originKey !== originKey || choice.opRef !== opRef || !choice.isOpen()) continue;
			this.#choices.delete(key);
			try {
				store.decideApproval(key, "expired", now);
			} catch (error) {
				log.warn("approval_withdraw_ledger_failed", { id: key, error: String(error) });
			}
			choice.end({ kind: "cancelled" });
			count += 1;
		}
		for (const [key, dialog] of [...this.#secretDialogs]) {
			if (dialog.originKey !== originKey || dialog.opRef !== opRef || dialog.isSettled()) continue;
			this.#secretDialogs.delete(key);
			dialog.handle.cancel();
			dialog.settle({ ok: false, reason: "cancelled" });
			count += 1;
		}
		this.dropInput(originKey, reason, opRef);
		if (count > 0) log.info("turn_approvals_withdrawn", { origin: originKey, opRef, count, reason });
		return count;
	}

	/**
	 * The owner's plain message in the asking conversation answers its one open choice card (scoped to `opRef` when
	 * given). Resolves true once the card has read it; false when there is no single open card or the card closed
	 * before reading it (a select answered by a click a moment earlier) — the caller then delivers the message the
	 * normal way.
	 */
	answerDialog(originKey: string, text: string, opRef?: string): Promise<boolean> {
		const open = [...this.#choices.values()].filter(
			(choice) => choice.originKey === originKey && choice.isOpen() && matchesTurnOp(choice.opRef, opRef),
		);
		const only = open.length === 1 ? open[0] : undefined;
		const { typed, files } = splitOwnerText(text);
		// Only what the owner typed or attached can answer: a bare forward goes its normal way.
		if (typed.trim() === "" && files.length === 0 && text.trim() !== "") return Promise.resolve(false);
		const read = Promise.withResolvers<boolean>();
		return only?.push(textEvent(typed, files), { onRead: read.resolve }) === true
			? read.promise
			: Promise.resolve(false);
	}

	/**
	 * The mirror card in the asking thread after its full-text parts, its buttons carrying the canonical card's key;
	 * `undefined` when any post failed (the caller falls back to the pointer line).
	 */
	async #postMirror(
		channel: string,
		threadTs: string,
		fullParts: readonly string[],
		card: OutboundMessage,
	): Promise<MessageRef | undefined> {
		try {
			const port = this.#port(channel);
			const target = { conversationId: channel, threadId: threadTs };
			if (fullParts.length === 0) return await port.post(target, card);
			await postFullText(port, target, fullParts, this.#pause);
			return await postPatiently(port, target, card, this.#pause);
		} catch (error) {
			this.#options.log.warn("approval_mirror_failed", { channel, error: String(error) });
			return undefined;
		}
	}

	/** Calls the owner once where the card is; a failed post is only logged (nothing waits on the timer). */
	async #remind(card: MessageRef, shown: string, cardUrl: string | undefined, expiresAt: number): Promise<void> {
		const channel = card.conversationId;
		try {
			const port = this.#port(channel);
			const mention = port.mentionUser(this.#ownerOf(channel));
			await port.post(
				{ conversationId: channel },
				{ text: reminderNote(mention, shown, cardUrl, expiresAt, this.#deadline) },
			);
		} catch (error) {
			this.#options.log.warn("approval_reminder_failed", { channel, ts: card.messageId, error: String(error) });
		}
	}

	/** The mirror goes on the ledger row, so a restart expiry can rewrite it too; a failure only loses that rewrite. */
	#recordMirror(approvalId: string, mirror: MessageRef): void {
		try {
			this.#options.store.setApprovalMirrorRef(approvalId, `${mirror.conversationId}:${mirror.messageId}`);
		} catch (error) {
			this.#options.log.warn("approval_mirror_record_failed", { id: approvalId, error: String(error) });
		}
	}

	/** One pointer line in the asking thread (or the channel's main view) naming the escalation card; best effort. */
	async #postPointer(
		origin: ApprovalOrigin,
		cardChannel: string,
		cardUrl: string | undefined,
		shown: string,
	): Promise<void> {
		const { log } = this.#options;
		try {
			const port = this.#port(origin.channel);
			const link = cardUrl === undefined ? "" : ` (<${cardUrl}|카드 보기>)`;
			const firstLine = cutCodePointSafe(shown.split("\n")[0] ?? "", 200);
			await port.post(
				{
					conversationId: origin.channel,
					...(origin.threadTs === undefined ? {} : { threadId: origin.threadTs }),
				},
				{ text: `🔐 승인 요청을 <#${cardChannel}>에 올렸습니다 — ${firstLine}${link}` },
			);
		} catch (error) {
			log.warn("approval_pointer_failed", { channel: origin.channel, error: String(error) });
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
	handleCardReply(reply: {
		approvalId: string;
		ts: string;
		text: string;
		/** Notes of the files sent with the reply; `"unfetched"`: there are some, and nothing was downloaded yet. */
		files?: readonly string[] | "unfetched" | undefined;
		injected?: boolean | undefined;
	}): CardReplyResult | undefined {
		const { store, log } = this.#options;
		if (
			reply.injected === true &&
			(this.#choices.has(reply.approvalId) ||
				this.#pending.has(reply.approvalId) ||
				store.getApproval(reply.approvalId) !== undefined)
		) {
			log.warn("inject_card_reply_refused", { id: reply.approvalId, ts: reply.ts });
			return { kind: "injected_rejected" };
		}
		const row = store.getApproval(reply.approvalId);
		// A backfill replay of a reply the card took: consumed already.
		if (row?.replyTs === reply.ts || this.#answers.store.hasCardAnswer(reply.approvalId, reply.ts))
			return { kind: "duplicate" };
		if (isCommandText(reply.text)) return this.#routeCommand(reply, row);
		// An open choice card takes every reply in its thread as one more answer (an `ask` card may need several).
		const choice = this.#choices.get(reply.approvalId);
		if (choice?.replies.has(reply.ts)) return { kind: "duplicate" };
		if (reply.files === "unfetched")
			return choice === undefined && row?.originKey == null && !this.#pending.has(reply.approvalId)
				? undefined
				: { kind: "needs_files" };
		if (choice?.push(textEvent(reply.text, reply.files), { replyTs: reply.ts })) {
			choice.replies.add(reply.ts);
			recordAnswer(this.#answers, reply.approvalId, reply.ts, "replied");
			log.info("choice_reply", { id: reply.approvalId, ts: reply.ts });
			return { kind: "settled" };
		}
		// An open card that refused the text stays open: the reply is ignored, never settled as the card's answer.
		if (choice?.isOpen()) return { kind: "duplicate" };
		if (row === undefined) return undefined;
		const pending = this.#pending.get(reply.approvalId);
		// No live waiter means no turn is left to answer: the asking turn died with a restart and the boot sweep has
		// not expired the row yet. Settling here would record `replied` for a request that never runs, and the sweep
		// only touches `pending` rows, so the card would keep live-looking buttons forever. Route instead; the sweep
		// expires the row and rewrites the card. A card withdrawn at a restart cut is the same: its turn is about to die.
		const waiting = pending !== undefined && !pending.isSettled() && !this.#cut.has(reply.approvalId);
		if (row.status === "pending" && waiting) {
			const answer = withFiles(reply.text, reply.files);
			if (!store.replyApproval(reply.approvalId, reply.ts, answer, this.#clock.now()))
				return row.originKey === null ? undefined : { kind: "route", originKey: row.originKey };
			recordAnswer(this.#answers, reply.approvalId, reply.ts, "replied");
			log.info("approval_reply", { id: reply.approvalId, ts: reply.ts });
			pending.settle({ replied: answer });
			return { kind: "settled" };
		}
		return row.originKey === null ? undefined : { kind: "route", originKey: row.originKey };
	}

	/** Where a command written on the card `approvalId` runs: the conversation and thread that asked. */
	#routeCommand(
		{
			approvalId,
			text,
			files,
		}: { approvalId: string; text: string; files?: readonly string[] | "unfetched" | undefined },
		row: ReturnType<ApprovalStore["getApproval"]>,
	): CardReplyResult | undefined {
		// A card whose ledger write failed is still known while it is open.
		const originKey =
			row?.originKey ?? this.#choices.get(approvalId)?.originKey ?? this.#pending.get(approvalId)?.originKey;
		if (originKey === undefined) return undefined;
		// Of the commands only a follow-up carries files.
		if (files === "unfetched" && parseCommand(text)?.kind === "followup") return { kind: "needs_files" };
		return { kind: "route", originKey, threadRef: row?.originThreadRef ?? undefined };
	}

	/**
	 * Boot + sweep: expires due pending rows (or ALL pending rows after a restart — a waiting click cannot outlive
	 * the process) and rewrites their cards to say so, instead of leaving buttons that resolve to nothing.
	 */
	async expireStale(due = true): Promise<number> {
		const { store, log } = this.#options;
		const portFor = (channel: string) => this.#port(channel);
		// A failed rewrite is retried on later sweeps (a transient outage must not leave a live-buttoned card).
		await this.#failedExpiry.retry((ref, message) => editCardRef(portFor, log, ref, message), log);
		const expired = store.expirePendingApprovals(this.#clock.now(), due);
		for (const row of expired) {
			// An older row has no kind: a choice card's summary is its own body, which always opens with its ❓/🔒 head.
			const choice =
				row.kind == null ? CHOICE_HEADS.some((head) => row.summary.startsWith(head)) : row.kind === "choice";
			const reason = due
				? choice
					? "⌛ 시간 초과로 만료됨"
					: FINAL_TEXT.timeout
				: "⌛ 데몬 재시작으로 만료됨 — 다시 요청해 주세요";
			// An approval from a thread offers `다시 요청` on the card and on its mirror; a choice card never does.
			const message = {
				text: `${choice ? "❓ 질문" : "🔐 승인 요청"}\n${row.summary}\n${reason}`,
				title: choice ? "❓ 질문" : "🔐 승인 요청",
				body: row.summary,
				buttons: !choice && row.originThreadRef !== null ? [retryButton(row.channel, row.messageTs)] : [],
				buttonsNote: reason,
			};
			for (const ref of cardRefs(`${row.channel}:${row.messageTs}`, row.mirrorRef, row.originThreadRef, choice)) {
				if (!(await editCardRef(portFor, log, ref, message))) this.#failedExpiry.add(ref, message);
			}
		}
		return expired.length;
	}

	/**
	 * Rewrites a settled approval's cards (canonical, mirror, and the clicked message when it is neither) to `note`
	 * with no buttons (unless `keepRetry` re-offers `다시 요청` after a failed re-ask). Without a ledger row only
	 * the canonical and clicked cards are known.
	 */
	async redrawCards(approvalId: string, note: string, clicked?: string, keepRetry = false): Promise<void> {
		const { store, log } = this.#options;
		const portFor = (channel: string) => this.#port(channel);
		const row = store.getApproval(approvalId);
		const [retryChannel = "", retryTs = ""] = approvalId.split(":");
		const message = {
			text: `🔐 승인 요청\n${row === undefined ? note : `${row.summary}\n${note}`}`,
			...(row === undefined ? {} : { title: "🔐 승인 요청", body: row.summary, buttonsNote: note }),
			buttons: keepRetry && row !== undefined ? [retryButton(retryChannel, retryTs)] : [],
		};
		const refs = new Set(cardRefs(approvalId, row?.mirrorRef ?? null, row?.originThreadRef ?? null, false, clicked));
		for (const ref of refs) await editCardRef(portFor, log, ref, message, "approval_redraw_failed");
	}

	/** A message of the approval conversation (card or asking thread) on its platform's port. */
	#ref(conversationId: string, messageId: string): MessageRef {
		return { platform: this.#port(conversationId).platform, conversationId, messageId };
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

	/** True when the click was handled: it settled a request, was taken by a choice card, or repeated/contradicted an answer. */
	handleAction(action: { actionId: string; userId: string; answerId?: string | undefined }): boolean {
		const { log } = this.#options;
		const choice = parseChoiceActionId(action.actionId);
		if (choice !== undefined) {
			if (action.userId !== this.#ownerOf(choice.channel)) {
				log.warn("choice_click_ignored", { user: action.userId, reason: "not_owner" });
				return false;
			}
			const cardId = `${choice.channel}:${choice.ts}`;
			const value = `choice:${choice.index}`;
			if (answerSeen(this.#answers, choice, action.answerId, value)) return true;
			const pending = this.#choices.get(cardId);
			if (
				pending === undefined ||
				choice.index >= pending.buttons ||
				!pending.push({ kind: "choice", index: choice.index })
			) {
				log.info("choice_click_ignored", { user: action.userId, reason: "not_open" });
				return false;
			}
			recordAnswer(this.#answers, cardId, action.answerId, value);
			log.info("choice_click", { user: action.userId, index: choice.index });
			return true;
		}
		const parsed = parseApprovalActionId(action.actionId);
		// `다시 요청` belongs to the daemon (it feeds the asking thread), not to a pending request.
		if (!parsed || parsed.decision === "retry") return false;
		if (action.userId !== this.#ownerOf(parsed.channel)) {
			log.warn("approval_click_ignored", { user: action.userId, reason: "not_owner" });
			return false;
		}
		const cardId = `${parsed.channel}:${parsed.ts}`;
		const value = parsed.decision === "approve" ? "approved" : "denied";
		if (answerSeen(this.#answers, parsed, action.answerId, value)) return true;
		const pending = this.#pending.get(cardId);
		if (pending === undefined || pending.isSettled()) {
			const reason = pending === undefined ? "no_pending_request" : "already_decided";
			log.info("approval_click_ignored", { user: action.userId, reason });
			return false;
		}
		// Withdrawn at a restart cut. The ledger cannot be relied on for this: the row may be missing or still pending.
		if (this.#cut.has(cardId)) {
			log.info("approval_click_ignored", { user: action.userId, reason: "restart_cut" });
			return false;
		}
		const outcome: ApprovalOutcome = parsed.decision === "approve" ? "approved" : "denied";
		// The ledger row is the authority: a sweeper-expired or otherwise decided row must not grant anything.
		if (pending.recorded) {
			try {
				if (!this.#options.store.decideApproval(`${parsed.channel}:${parsed.ts}`, outcome, this.#clock.now())) {
					log.info("approval_click_ignored", { user: action.userId, reason: "ledger_not_pending" });
					return false;
				}
			} catch (error) {
				// Fail closed: an approval the ledger could not confirm grants nothing; a denial needs no confirmation.
				log.warn("approval_click_ledger_failed", { user: action.userId, error: String(error) });
				if (outcome === "approved") return false;
			}
		}
		log.info("approval_click", { user: action.userId, action: parsed.decision });
		const settled = pending.settle(outcome);
		if (settled) recordAnswer(this.#answers, cardId, action.answerId, value);
		return settled;
	}
}
