// What the owner's cards show: their texts, the action ids of their buttons, and how a posted card is redrawn.
import type { ActionButton, OutboundMessage } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { redact } from "../redact";
import { type ApprovalDetail, DETAIL_SECTIONS, NONE_EXTERNAL } from "./choice-types";

export const APPROVAL_ACTION_PREFIX = "jabbu:approval";
export const CHOICE_ACTION_PREFIX = "jabbu:choice";
/** Per-section limit for the optional structured fields; the whole card stays under `CARD_LIMIT` for one card section. */
export const FIELD_LIMIT = 400;
export const CARD_LIMIT = 2900;
export const SUMMARY_LIMIT = 2500;
/** A plain Discord message is cut at 2000 chars; a longer choice card is rendered as an embed so nothing is lost. */
export const CARD_BODY_LIMIT = 2000;
/** At most 75 characters per button label. */
const BUTTON_LABEL_LIMIT = 75;
export const APPROVAL_TITLE = "🔐 승인 요청";

/** Every text a card shows: redacted, then cut. */
export const shownText = (text: string, limit: number): string => cutCodePointSafe(redact(text), limit);
export const buttonLabel = (label: string): string => shownText(label, BUTTON_LABEL_LIMIT);

const GH_REPO_FLAG = "(?:(?:-R|--repo)(?:\\s+|=)[^\\s;&|`\\n]+\\s+)*";
/** `gh` commands that write to GitHub where others can see it (issue/PR/comment/release/gist/repo, mutating `gh api`: an explicit method, or a field/`--input`/`graphql`, which make `gh api` POST by itself). The `\b` closes only the keyword branches: a `gh api` match can end on a flag followed by a quote or path. */
const GITHUB_PUBLISH = new RegExp(
	`\\bgh\\s+${GH_REPO_FLAG}(?:(?:(?:issue|pr)\\s+${GH_REPO_FLAG}(?:create|comment|edit|close|reopen|review|merge)|release\\s+${GH_REPO_FLAG}(?:create|delete|edit|upload)|gist\\s+create|repo\\s+${GH_REPO_FLAG}(?:create|edit|rename))\\b|api\\b[^\\n]*?(?:(?:-X|--method)[\\s=]*(?:POST|PATCH|PUT|DELETE)\\b|(?:^|\\s)(?:-f|-F|--field|--raw-field|--input)(?:[\\s=]|$)|(?:^|\\s)graphql(?:\\s|$)))`,
	"i",
);

/**
 * The filled sections, redacted whole: the broker cuts them after. An empty (or none-ish) `external` is dropped, or
 * filled when the action/summary publishes to GitHub, so public posts never look like local approvals.
 */
export function fullDetail(summary: string, detail: ApprovalDetail = {}): ApprovalDetail {
	const isNone = detail.external === undefined || NONE_EXTERNAL.test(detail.external) || detail.external.trim() === "";
	const hit = isNone ? GITHUB_PUBLISH.exec(`${detail.action ?? ""}\n${summary}`)?.[0] : undefined;
	const found = hit && `GitHub에 게시합니다. 공개 저장소면 누구나 봅니다(감지: ${hit})`;
	const filled = { ...detail, external: isNone ? found : detail.external };
	const full: ApprovalDetail = {};
	for (const { key } of DETAIL_SECTIONS) {
		const value = filled[key];
		if (value !== undefined && value.trim() !== "") full[key] = redact(value);
	}
	return full;
}

/**
 * The approval card: title (with the owner mention when escalated), summary, optional `요청 위치` and the filled
 * sections. `text` is the notification/fallback text; the card itself shows the sections as fields, not as lines.
 */
export function approvalCard(
	summary: string,
	detail: ApprovalDetail,
	escalation?: { mention: string; where: string },
): OutboundMessage & { body: string } {
	const title = detail.external === undefined ? APPROVAL_TITLE : "🌐 외부 공개 승인 요청";
	const fields = DETAIL_SECTIONS.flatMap(({ key, label }) => {
		const value = detail[key];
		return value === undefined ? [] : [{ label, value }];
	});
	const [mention, where] =
		escalation === undefined ? ["", ""] : [escalation.mention, `\n요청 위치: ${escalation.where}`];
	const lines = fields.map(({ label, value }) => `\n• ${label}: ${value}`).join("");
	return {
		text: cutCodePointSafe(`${title}${mention && ` ${mention}`}\n${summary}${where}${lines}`, CARD_LIMIT),
		title,
		body: `${mention && `${mention}\n`}${summary}${where}`,
		...(fields.length === 0 ? {} : { fields }),
	};
}

/**
 * A choice card. Plain form: the body as `content` with the deadline under the buttons, or in the text of a reply-only
 * card. Over Discord's plain content limit it goes as an embed body instead (buttons still ride the message).
 */
export function choiceMessage(args: {
	text: string;
	note: string;
	buttons: readonly ActionButton[];
	card: boolean;
}): OutboundMessage {
	const { text, note, buttons, card } = args;
	if (card) return { text: "", body: text, buttonsNote: note, ...(buttons.length === 0 ? {} : { buttons }) };
	return buttons.length === 0 ? { text: `${text}\n${note}` } : { text, buttons, buttonsNote: note };
}

/** A card redrawn from its ledger row alone (restart cut, expiry sweep, `다시 요청`): the summary and what became of it. */
export function ledgerCard(
	summary: string,
	note: string,
	buttons: readonly ActionButton[] = [],
	title = APPROVAL_TITLE,
): OutboundMessage {
	return { text: `${title}\n${summary}\n${note}`, title, body: summary, buttons, buttonsNote: note };
}

/**
 * `jabbu:approval:<approve|deny|retry>:<channel>:<ts>`; channel ids and message ts contain no colon. The key is always
 * the canonical card's, also on its mirror in the asking thread, so either card settles the same pending request.
 */
export function approvalActionId(decision: "approve" | "deny" | "retry", channel: string, ts: string): string {
	return `${APPROVAL_ACTION_PREFIX}:${decision}:${channel}:${ts}`;
}

/** `jabbu:choice:<n>:<channel>:<ts>`: button `n` of the choice card `<channel>:<ts>` (no colon in either, as above). */
export function choiceActionId(index: number, channel: string, ts: string): string {
	return `${CHOICE_ACTION_PREFIX}:${index}:${channel}:${ts}`;
}

function parseActionId(prefix: string, actionId: string) {
	const [app, kind, what = "", channel = "", ts = "", ...extra] = actionId.split(":");
	return `${app}:${kind}` === prefix && channel !== "" && ts !== "" && extra.length === 0
		? { what, channel, ts }
		: undefined;
}

export function parseChoiceActionId(actionId: string): { index: number; channel: string; ts: string } | undefined {
	const id = parseActionId(CHOICE_ACTION_PREFIX, actionId);
	return id && /^\d+$/.test(id.what) ? { index: Number(id.what), channel: id.channel, ts: id.ts } : undefined;
}

export function parseApprovalActionId(
	actionId: string,
): { decision: "approve" | "deny" | "retry"; channel: string; ts: string } | undefined {
	const id = parseActionId(APPROVAL_ACTION_PREFIX, actionId);
	const decision = (["approve", "deny", "retry"] as const).find((known) => known === id?.what);
	return id && decision && { decision, channel: id.channel, ts: id.ts };
}

/** The canonical card of a `다시 요청` click; `undefined` for any other action id. */
export function parseApprovalRetryActionId(actionId: string): { channel: string; ts: string } | undefined {
	const parsed = parseApprovalActionId(actionId);
	return parsed?.decision === "retry" ? { channel: parsed.channel, ts: parsed.ts } : undefined;
}

/** Approve/deny buttons of one card; their action ids carry the card's own message id. */
export function approvalButtons(channel: string, ts: string): ActionButton[] {
	return [
		{ actionId: approvalActionId("approve", channel, ts), label: "승인", value: "approve", style: "primary" },
		{ actionId: approvalActionId("deny", channel, ts), label: "거부", value: "deny", style: "danger" },
	];
}

/** The one button of a timed-out card that came from a thread: the daemon asks that thread again (`다시 요청`). */
export function retryButton(channel: string, ts: string): ActionButton {
	return { actionId: approvalActionId("retry", channel, ts), label: "다시 요청", value: "retry" };
}
