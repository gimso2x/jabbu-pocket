import type { MessageRef } from "../channel/port";

/** A choice card (`ApprovalBroker.choose`): an omp dialog put to the owner in the asking conversation. */
export interface ChoiceCard {
	/** Card body; redacted and cut by the broker. */
	text: string;
	/** Button labels; button `n` carries `jabbu:choice:<n>:<channel>:<ts>`. Empty: the owner answers by reply only. */
	buttons: readonly string[];
	/** Indexes of the recommended buttons (one per `ask` question at most): drawn `primary`, the rest unstyled. */
	recommended?: readonly number[] | undefined;
	/** What an unanswered card turns into, for the deadline line (`…까지 답이 없으면 <fallback>로 처리됩니다`). */
	fallback: string;
	/** Deadline of this card; default: the broker's `timeoutMs`. */
	timeoutMs?: number | undefined;
	/**
	 * Which reply texts the card takes as an answer. A text it refuses is not consumed (the conversation message goes
	 * its normal way, a card-thread reply is ignored) and the card shows `rejectHint` once. Default: every text.
	 */
	acceptsText?: ((text: string) => boolean) | undefined;
	rejectHint?: string | undefined;
}

/** One owner input on a choice card: a button click or a text answer (card-thread or conversation reply). */
export type ChoiceEvent = { kind: "choice"; index: number } | { kind: "text"; text: string };
/** What waiting on a choice card yields: owner input, or the end of the wait (deadline, withdrawn by the caller). */
export type ChoiceResult = ChoiceEvent | { kind: "timeout" } | { kind: "cancelled" };

/** An open choice card. Inputs queue up until read; `timeout`/`cancelled` end it and are returned from then on. */
export interface ChoiceCardHandle {
	next(): Promise<ChoiceResult>;
	/** Rewrites the open card (a partly answered `ask`); no-op once closed. */
	update(text: string, buttons: readonly string[]): Promise<void>;
	/** Posts a short visible follow-up in the asking conversation (e.g. a form validation hint); no-op once closed. */
	notice(text: string): Promise<void>;
	/** Final card text: the body plus `finalLine`, buttons removed. `answer` (what was chosen) settles the ledger row as replied. */
	close(finalLine: string, answer?: string): Promise<void>;
}

/** Where a queued choice input came from: a card-thread reply's ts, and who waits to learn whether it was read. */
export interface ChoiceSource {
	replyTs?: string;
	/** Called once: true when the card read the input, false when the card closed with it still unread. */
	onRead?: (read: boolean) => void;
}

export interface ApprovalLiveButton {
	action: string;
	label: string;
	style?: "primary" | "danger";
}

export interface ApprovalLiveState {
	kind: "approval" | "choice";
	buttons: readonly ApprovalLiveButton[];
	canReply: boolean;
}

export interface ChoicePending {
	originKey: string;
	buttons: number;
	buttonLabels: readonly string[];
	recommended?: readonly number[] | undefined;
	/** The posted card, so a restart cut can withdraw it like an approval card. */
	card: MessageRef;
	/** Queues one owner input; false once the card is closed or ended. */
	push: (event: ChoiceEvent, source?: ChoiceSource) => boolean;
	isOpen: () => boolean;
	/** Ends the wait as `timeout`/`cancelled` (a cut choice woken by `settleCutWaits`); no-op once ended or closed. */
	end: (result: { kind: "timeout" } | { kind: "cancelled" }) => void;
	/** Card-thread reply ts already taken (a backfill replay is a duplicate). */
	replies: Set<string>;
}

/** What omp does with an unanswered `ask` (`timedOutAskDialogResult`): each question's recommended option, else its first. */
export const ASK_FALLBACK = "추천(없으면 1번) 선택지";
export const ASK_TIMEOUT_LINE = `⌛ 시간 초과: ${ASK_FALLBACK}로 자동 선택`;

export function describeApprovalLive(
	pending: { isSettled: () => boolean } | undefined,
	choice: ChoicePending | undefined,
): ApprovalLiveState | undefined {
	if (pending !== undefined && !pending.isSettled()) {
		return {
			kind: "approval",
			buttons: [
				{ action: "approve", label: "승인", style: "primary" },
				{ action: "deny", label: "거부", style: "danger" },
			],
			canReply: true,
		};
	}
	if (choice?.isOpen()) {
		return {
			kind: "choice",
			buttons: choice.buttonLabels.map((label, index) => ({
				action: String(index),
				label,
				...(choice.recommended?.includes(index) ? { style: "primary" as const } : {}),
			})),
			canReply: true,
		};
	}
	return undefined;
}

export function parseWebApprovalAction(
	approvalId: string,
	action: string,
): { channel: string; actionId: string } | undefined {
	const sep = approvalId.indexOf(":");
	if (sep <= 0 || sep === approvalId.length - 1) return undefined;
	const channel = approvalId.slice(0, sep);
	const ts = approvalId.slice(sep + 1);
	if (ts.includes(":")) return undefined;
	if (action === "approve" || action === "deny")
		return { channel, actionId: `jabbu:approval:${action}:${channel}:${ts}` };
	if (/^\d+$/.test(action)) return { channel, actionId: `jabbu:choice:${action}:${channel}:${ts}` };
	return undefined;
}

/** The conversation an approval request comes from; lets the card point back and a reply find its way home. */
export interface ApprovalOrigin {
	originKey: string;
	/** The running turn's opRef when the dialog was asked: a text held for an `input` is only used within its turn. */
	opRef?: string | undefined;
	/** Channel of the conversation. */
	channel: string;
	/** The conversation's current thread (absent: the channel's main view). */
	threadTs?: string | undefined;
}

/** How an owner reply in a card's thread was handled (`handleCardReply`). */
export type CardReplyResult =
	| { kind: "settled" }
	| { kind: "duplicate" }
	/** The card is already settled: deliver the reply as a normal owner message of the asking conversation. */
	| { kind: "route"; originKey: string }
	/** An injected message (`jabbu-pocket inject`) in a card's thread: the card is not answered and nothing is routed. */
	| { kind: "injected_rejected" };

/** Optional structured sections of an approval card; every one is omitted when empty (summary-only callers unchanged). */
export interface ApprovalDetail {
	/** Where the action publishes outside the owner's own systems and who can see it; puts the card under the 🌐 title. */
	external?: string;
	/** What exactly is about to run (command, file paths). */
	action?: string;
	/** Why the action is needed now. */
	why?: string;
	/** What changes or breaks when it runs. */
	impact?: string;
	/** Why this cannot be undone (omit when it can). */
	rollback?: string;
}

export function webAnswerId(now: number): string {
	return `web:${now}:${Math.random().toString(36).slice(2, 8)}`;
}

export const DETAIL_SECTIONS: Array<{ key: keyof ApprovalDetail; label: string }> = [
	{ key: "external", label: "🌐 외부 공개" },
	{ key: "action", label: "할 일" },
	{ key: "why", label: "이유" },
	{ key: "impact", label: "영향" },
	{ key: "rollback", label: "되돌릴 수 없는 이유" },
];

export const REVERSIBLE_ONLY =
	/(?:되돌리기\s*가능|되돌릴\s*수\s*있|복구\s*가능|복구할\s*수\s*있|원복\s*가능|복원\s*가능|롤백\s*가능|취소\s*가능|(?:복원|롤백|취소|원복)할\s*수\s*있|\b(?:reversible|undoable|revertible|restorable|(?:can|could)\s+be\s+(?:reverted|undone|rolled\s+back|reversed|restored|cancelled|canceled))\b)/i;
export const IRREVERSIBLE_CUE =
	/(?:불가|없음|없습니다|없다|못\s*함|못함|어려움|어렵|안\s*됨|안됨|영구|손실|일부|부분|남(?:음|습니다)|낮(?:음|습니다)|되돌릴\s*수\s*없|복구할\s*수\s*없|\b(?:irreversible|cannot|can't|permanent|impossible|not\s+reversible|lost)\b)/i;
export const NONE_EXTERNAL = /^\s*(?:없음|없습니다|해당\s*없음|none|n\/a)\s*$/i;
/** The filled sections, redacted and cut to `FIELD_LIMIT`; drops reversible-only `rollback` hints and none-ish `external` values so cards never contradict the label. (`취소 가능` counts only as a rollback-context phrase: a pre-run cancel.) */
