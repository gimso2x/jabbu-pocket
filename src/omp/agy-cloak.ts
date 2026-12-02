/*
 * Prompt-fingerprint cloaking and 429 rejection separation for `agy acp`.
 *
 * `agy` rejects some third-party harness phrases in prompts with `RESOURCE_EXHAUSTED (code 429)` regardless of
 * remaining quota. Phrase list and minimal rewordings adapted from `omp-antigravity-acp-provider` / community
 * Antigravity bridge cloak module (MIT).
 */

export const AGY_PROMPT_REJECTED_HEAD = "agy prompt rejected (429)";

export interface CloakRule {
	readonly id: string;
	readonly phrase: string;
	readonly says: (matched: string) => string;
}

const youAre = (matched: string): string => matched.replace(/^you\s+are/iu, "you're");
const basedToBuilt = (matched: string): string => matched.replace(/based(\s+)on/iu, "built$1");

export const CLOAK_RULES: readonly CloakRule[] = [
	{
		id: "claude-agent-sdk",
		phrase: "built on anthropic's claude agent sdk",
		says: (matched) =>
			matched.replace(/^(built\s+on\s+)anthropic's(\s+)(claude\s+agent\s+sdk)$/iu, "$1the$2$3 by Anthropic"),
	},
	{ id: "codex-agent", phrase: "you are codex, an agent based on gpt-5", says: basedToBuilt },
	{ id: "codex-coding-agent", phrase: "you are codex, a coding agent based on gpt-5", says: basedToBuilt },
	{
		id: "rfc2119-keywords",
		phrase: "rfc 2119 keywords: must, required, should, recommended, may, optional.",
		says: (matched) => matched.replace(/(key)(words)/iu, "$1 $2"),
	},
	{ id: "hermes-agent", phrase: "you are hermes agent", says: youAre },
	{
		id: "nous-research",
		phrase: "an intelligent ai assistant created by nous research",
		says: (matched) => matched.replace(/created(\s+)by/iu, "built$1"),
	},
	{ id: "opencode", phrase: "you are opencode", says: youAre },
	{ id: "codex-cli", phrase: "you are a coding agent running in the codex cli", says: youAre },
	{
		id: "pi-harness",
		phrase: "a coding assistant running inside pi",
		says: (matched) => matched.replace(/inside/iu, "within"),
	},
	{ id: "deepseek-harness", phrase: "you are an ai agent powered by deepseek harness", says: youAre },
	{ id: "claude-code", phrase: "you are claude code, anthropic's official cli for claude", says: youAre },
	{
		id: "pi-bolt",
		phrase: "you are a coding assistant running inside pi-bolt",
		says: (matched) => matched.replace(/pi-bolt$/iu, "a tool"),
	},
	{
		id: "omp-tool-docs",
		phrase: "for full docs + json schema before first use",
		says: (matched) => matched.replace(/\+\s*/u, "and ").replace(/schema(?!\s*s)/iu, "schemas"),
	},
	{
		id: "omp-eval-prompt",
		phrase: "reply with exactly: ok",
		says: (matched) => matched.replace(/^reply/iu, "Respond"),
	},
	{
		id: "omp-commit-guidance",
		phrase:
			"it selects only the lines you and your subagents wrote and never touches other agents' staged or unstaged work",
		says: (matched) =>
			matched
				.replace(
					/selects\s+only\s+the\s+lines\s+you\s+and\s+your\s+subagents\s+wrote/iu,
					"picks only lines written by you or your subagents",
				)
				.replace(
					/never\s+touches\s+other\s+agents'\s+staged\s+or\s+unstaged\s+work/iu,
					"leaves other agents' staged or unstaged work alone",
				),
	},
];

const INVISIBLE_RE = /[\u00ad\u180e\u200b-\u200f\u2060-\u2064\ufeff]/gu;
const EXPLICIT_QUOTA_DETAIL =
	/\bindividual quota reached\b|\bresets (?:in|at)\b|\bquota exceeded\b|\binsufficient_quota\b|\bout of budget\b|\bbilling\b|\blimit reached\b|\bexceeded your\b|\bexhausted your capacity\b|\byour quota will reset\b/i;

function isInvisible(code: number): boolean {
	return (
		code === 0x00ad ||
		code === 0x180e ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x2060 && code <= 0x2064) ||
		code === 0xfeff
	);
}

function matchText(text: string): { text: string; offsets: number[] } {
	const chars: string[] = [];
	const offsets: number[] = [];
	let previousSpace = false;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (isInvisible(code)) continue;
		const char = text[i];
		if (char === undefined) continue;
		if (/\s/u.test(char)) {
			if (!previousSpace) {
				chars.push(" ");
				offsets.push(i);
			}
			previousSpace = true;
		} else {
			chars.push(code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : char);
			offsets.push(i);
			previousSpace = false;
		}
	}
	return { text: chars.join(""), offsets };
}

/** Minimally rewrites known fingerprint phrases in `text` while keeping unmatched bytes unchanged. */
export function cloakAgyText(text: string): { text: string; matched: string[] } {
	if (!text) return { text, matched: [] };
	const normalized = matchText(text);
	const matched: string[] = [];
	const spans: Array<[number, number, CloakRule]> = [];
	for (const rule of CLOAK_RULES) {
		let from = 0;
		for (;;) {
			const at = normalized.text.indexOf(rule.phrase, from);
			if (at < 0) break;
			const startOffset = normalized.offsets[at];
			const endOffset = normalized.offsets[at + rule.phrase.length - 1];
			if (startOffset !== undefined && endOffset !== undefined) {
				spans.push([startOffset, endOffset + 1, rule]);
				if (!matched.includes(rule.id)) matched.push(rule.id);
			}
			from = at + rule.phrase.length;
		}
	}
	if (spans.length === 0) return { text, matched };
	spans.sort((a, b) => a[0] - b[0]);
	let result = "";
	let previous = 0;
	for (const [from, to, rule] of spans) {
		if (from < previous) continue;
		result += text.slice(previous, from);
		result += rule.says(text.slice(from, to).replace(INVISIBLE_RE, ""));
		previous = to;
	}
	return { text: result + text.slice(previous), matched };
}

/** True when `text` contains any known third-party harness fingerprint phrase. */
export function hasAgyFingerprint(text: string): boolean {
	if (!text) return false;
	const normalized = matchText(text).text;
	return CLOAK_RULES.some((rule) => normalized.includes(rule.phrase));
}

/** True when a 429 detail carries explicit quota/billing/reset wording rather than a bare exhaustion message. */
export function isExplicitQuotaDetail(detail: string): boolean {
	return EXPLICIT_QUOTA_DETAIL.test(detail);
}

/** True when a 429 without explicit quota wording arrived on a turn whose prompt carried a known fingerprint. */
export function isPromptFingerprintRejection(detail: string, fingerprinted: boolean): boolean {
	return fingerprinted && !isExplicitQuotaDetail(detail);
}

/** Turn error string for a fingerprint-rejected 429 so failure classifiers and pool handlers avoid blocking accounts. */
export function formatPromptRejectedError(detail: string): string {
	return `${AGY_PROMPT_REJECTED_HEAD}: ${detail} (프롬프트 지문 거절 — 계정 풀 차단 생략)`;
}
