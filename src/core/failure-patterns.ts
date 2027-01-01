/*
 * Pure regex taxonomy and limit-scope helpers for turn failure strings.
 * Split from `failure-kind.ts` to keep that module compact under the LOC ratchet.
 */

export type ProviderLimitScope = "quota" | "rate_limited";

export const HTTP_402 =
	/(?:^|[[(])402(?=\s*(?:$|[\]):,-]|payment|billing|credit|insufficient|quota|error))|(?<![#\d.])\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|error[\s_-]?code|code)["']?(?:\s+|\s*[:=(]\s*)402\b|\b402\s+(?:payment[\s_-]?required|insufficient|credit|billing)\b/i;

const BILLING_WORDING =
	/insufficient[\s_-]?quota|insufficient\s+(?:balance|credits?)|credits?\s+exhausted|credit\s+balance|no\s+credits?\s+remaining|payment[\s_-]?required|billing[\s_-]?hard[\s_-]?limit(?:[\s_-]?reached)?/i;

/** OpenRouter's transient 402 credit hold for in-flight requests: clears by waiting, unlike empty-balance billing 402s. */
export const IN_FLIGHT_CREDIT_HOLD =
	/\bin_flight_budget_exhausted\b|\bopenrouter_in_flight_budget\b|\bexceed\s+your\s+available\s+credits\s+given\s+your\s+current\s+in-flight\s+requests\b/i;

const DAILY_LIMIT =
	/\b(?:requests?|tokens?)[\s_-]+per[\s_-]+day\b|\bfree-models-per-day\b|\bdaily[\s_-]+(?:limit|quota|cap)\b|\b[rt]pd\b/i;

const USAGE_CAPPED =
	/usage[\s_-]?(?:limit|cap)|quota(?:\s+(?:exceeded|exhausted|reached))?|limit\s+exhausted|weekly\s+limit|monthly\s+limit|쿼터\s*초과/i;

const SHORT_WINDOW_RATE_LIMIT =
	/per[\s_-]?(?:second|minute|hour|min|sec)\b|\b[rt]pm\b|\b(?:retry(?:\s+again)?|try\s+again)\s+(?:in|after)\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes)\b/i;

const THROTTLED = /throttl/i;

/** A numeric `retry-after` (seconds) or `retry-after-ms`; not `resets_in_seconds`, which names when a quota window ends. */
const RETRY_AFTER_NUMBER = /\bretry[-_]after([-_]ms)?["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)["']?(?=$|[\s,}\])"';])/gi;

/** The longest wait that still reads as a short window rather than a used-up quota. */
const SHORT_WINDOW_MAX_S = 3600;

/** Wording of a used-up plan window that `USAGE_CAPPED` misses (`weekly_limit_reached`, `monthly-quota`). */
const PLAN_WINDOW_CAP = /(?:daily|weekly|monthly)[\s_-]?(?:limit|quota|cap)|(?:requests?|tokens?)[\s_-]?per[\s_-]?day/i;

/**
 * A turn's failure reason when its omp child died on its own: `<codeReason>: <stderr>`, or without stderr what is
 * known instead of a blank (`omp_exited code=1: no stderr, uptime 42s`; `… by SIGKILL: no stderr` when signalled).
 */
export function exitReason(
	codeReason: string,
	exit: { stderr: string; signal?: string | null; uptimeMs?: number },
): string {
	const stderr = exit.stderr.trim();
	if (stderr !== "") return `${codeReason}: ${stderr}`;
	const by = exit.signal ? ` by ${exit.signal}` : "";
	const uptime = exit.uptimeMs === undefined ? "" : `, uptime ${Math.round(exit.uptimeMs / 1000)}s`;
	return `${codeReason}${by}: no stderr${uptime}`;
}

/**
 * omp ended by itself with an exit code and not a word on stderr. The one RPC-mode path in omp 19.4.7 that ends this
 * way is a failed stdout writer ("RPC output delivery failed", written to omp's own log file only: session dispose,
 * then exit 1); the session file then ends on `session_exit` reason `dispose`. A signalled end (`by SIG…`) is not it.
 */
export const OMP_SILENT_EXIT = /\bomp_exited code=\d+: no stderr\b/;

/** Fatal omp RPC stream or settlement read failure: the child is wedged or speaking malformed frames and must be recycled. */
export const OMP_RPC_BROKEN = /^(?:get_last_assistant_text failed:|omp stream broken:)/;

/**
 * omp's provider stream parser rejected malformed JSON in the model's response (e.g. `invalid DeepSeek snapshot:
 * malformed input at position 22049: invalid JSON`): the provider sent a truncated or broken frame, so resending works.
 */
export const MALFORMED_PROVIDER_STREAM =
	/(?:invalid\s+\S+\s+snapshot:\s*)?malformed input at position \d+: invalid JSON/i;

export const PROMPT_FINGERPRINT_REJECTED = /\bagy prompt rejected\b|prompt fingerprint refused/i;

/** Provider usage/rate limits (429, rate-limit, too many requests, usage limit, quota, billing exhaustion). */
export const PROVIDER_LIMIT =
	/\b429\b|rate[\s_-]?limit|too\s+many\s+requests|usage[\s_-]?(?:limit|cap)|limit\s+exhausted|quota|쿼터\s*초과|resource[\s_-]?exhausted|throttl|insufficient[\s_-]?quota|insufficient\s+(?:balance|credits?)|credits?\s+exhausted|credit\s+balance|no\s+credits?\s+remaining|payment[\s_-]?required|billing[\s_-]?hard[\s_-]?limit(?:[\s_-]?reached)?|(?:requests?|tokens?)[\s_-]+per[\s_-]+day|free-models-per-day|daily[\s_-]+(?:limit|quota|cap)|\b(?:weekly|monthly)[\s_-]+(?:limit|quota|cap)\b/i;

/** OpenAI-style 429 `"Request too large for <model> ... on tokens per min (TPM)"`: single-request size exceeds model limit. */
export const REQUEST_TOO_LARGE_FOR = /\brequest\s+too\s+large\s+for\b/i;

export const CONTEXT_OVERFLOW =
	/context[\s_-]?(?:length|window|limit|size)|maximum\s+(?:context|prompt\s+length)|(?:prompt|input)\s+is\s+too\s+long|too\s+many\s+tokens|input\s+token\s+count[^.\n]{0,40}exceeds|reduce\s+the\s+length\s+of\s+the\s+(?:messages|prompt|input)|configured\s+input\s+limit/i;

export const MODEL_REJECTED =
	/could\s+not\s+restore\s+model|model[\s_-]?not[\s_-]?found|no[\s_-]?such[\s_-]?model|unknown[\s_-]?model|invalid[\s_-]?model|unsupported[\s_-]?model|\bmodel\b[^.\n]{0,40}\b(?:is\s+not\s+supported|does\s+not\s+exist|not\s+available)\b|unsupported[\s_-]?(?:parameter|value)/i;

export const TOOL_HISTORY_REJECTED =
	/no\s+tool\s+output\s+found\s+for\s+(?:function|tool)\s+call|tool_call_ids?[^.\n]{0,60}(?:response|respond)|tool_use(?:_id)?[^.\n]{0,60}tool_result|tool_result[^.\n]{0,60}tool_use(?:_id)?/i;

/** Provider content filter, safety guardrail, or refusal stop reason (replaying the same context repeats the refusal). */
export const PROVIDER_REFUSAL =
	/\bstopReason\s+(?:refusal|content_filter)\b|\b(?:finish_reason|incomplete)\s*:\s*content_filter\b|\bblocked\s+by\s+content\s+filters?\b|\bflagged\s+by\s+safety\s+filters?\b|\b(?:safety|content)\s+guardrails?\b|^refusal(?:\s*\([^)]*\))?\s*:/im;

/** Anthropic Claude 5.6+ strict schema mismatch (billed HTTP 200; replaying blindly burns tokens). */
export const SCHEMA_ENFORCEMENT_FAILED =
	/\bschema_enforcement_failed\b|\bdid\s+not\s+match\s+a\s+strict\s+tool\s+schema\b/i;

export const SERVER_UNAVAILABLE =
	/(?:^|[[(])(?:500|529)(?=\s*(?:$|[\]):,-]|internal|server|overloaded|error|service))|(?<![#\d.])\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|error[\s_-]?code|code)["']?(?:\s+|\s*[:=(]\s*)(?:500|529)\b|\b(?:500|529)\s+(?:internal[\s_-]?server|server[\s_-]?error|overloaded(?:_error)?)\b|internal[\s_-]?server[\s_-]?error|server_error|overloaded(?:_error)?|deadline[\s_-]?exceeded/i;

/**
 * omp's OAuth refresher hit a lapsed-lease takeover while a stalled peer may still save its refreshed token
 * (e.g. `OAuth refresh for anthropic waits for a stalled refresher that may still save its token`): retryable,
 * not a permanent auth failure even if wrapped alongside `invalid_grant` / `401`.
 */
export const OAUTH_REFRESH_STALLED =
	/\boauth\s+refresh\b[^.\n]{0,120}\bstalled\s+refresher\b|\bstalled\s+refresher\b[^.\n]{0,120}\bsave\s+its\s+token\b/i;

const AUTH_PHRASE = /^(?:unauthorized|forbidden)\.?$/i;
export const AUTH_CONTEXTUAL_PHRASE =
	/(?:^|(?:request|api|http|auth|provider|status|error|failed|response|401|403)(?:\s+(?:failed|returned|with|status|code))?\s*(?:[:=-]\s*)?)(?:unauthorized|forbidden)\b/i;
export const AUTH_CODE_NUMBER =
	/(?:^|[[(])(?:401|403)(?=\s*(?:$|[\]):,-]|unauthorized|forbidden|invalid|unauthenticated|authentication|permission|access|error|bad))|(?<![#\d.])\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|error[\s_-]?code|code)["']?(?:\s+|\s*[:=(]\s*)(?:401|403)\b|\b(?:401|403)\s+(?:unauthorized|forbidden|unauthenticated|invalid[\s_-]?api[\s_-]?key|access[\s_-]?denied|permission[\s_-]?denied|bad[\s_-]?credentials)\b/i;
const AUTH_WORDING =
	/invalid[\s_-]?api[\s_-]?key|incorrect\s+api\s+key|api\s+key\s+not\s+valid|expired\s+api\s+key|authentication(?:[\s_-]?error|\s+failed|\s+required)|permission[\s_-]?(?:denied|error)|access[\s_-]?denied|invalid[\s_-]?grant|refresh\s+token\s+expired|unauthenticated/i;

const HTTP_403 =
	/(?:^|[[(])403(?=\s*(?:$|[\]):,-]|forbidden|error|bad|\())|(?<![#\d.])\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|error[\s_-]?code|code)["']?(?:\s+|\s*[:=(]\s*)403\b|\b403\s+forbidden\b/i;
const WAF_BLOCKED =
	/cloudflare|cf-ray|just\s+a\s+moment|attention\s+required|access\s+blocked|bot\s+detect|captcha|challenge[\s_-]?page|waf\b/i;

const HTTP_413 =
	/(?:^|[[(])413(?=\s*(?:$|[\]):,-]|request[\s_-]?(?:entity|body|too)|payload|content|entity|too[\s_-]?large|error|status))|(?<![#\d.])\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|error[\s_-]?code|code)["']?(?:\s+|\s*[:=(]\s*)413\b|\b413\s+(?:request[\s_-]?entity[\s_-]?too[\s_-]?large|payload[\s_-]?too[\s_-]?large|content[\s_-]?too[\s_-]?large|request[\s_-]?too[\s_-]?large|entity[\s_-]?too[\s_-]?large)\b/i;
const RESPONSE_SIZE_SUBJECT = /\bresponse(?:[\s_-]+|:\s*)(?:decoded[\s_-]+)?(?:body|payload|content[\s_-]?length)\b/gi;
const PAYLOAD_TOO_LARGE_WORDING =
	/\b(?:request[\s_-]?entity[\s_-]?too[\s_-]?large|payload[\s_-]?too[\s_-]?large|content[\s_-]?too[\s_-]?large|request[\s_-]?too[\s_-]?large)\b|\b(?:request[\s_-]?body|payload)\s+(?:is\s+)?too\s+large\b|\b(?:request[\s_-]?body|payload|image|media|attachment)\s+(?:size\s+|body\s+)?exceeds\b|\bexceeds\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:payload|request[\s_-]?body|image|media|attachment)\s+(?:size|limit)\b/i;
const MEDIA_LIMIT_EXCEEDED =
	/\btoo[\s_-]?many[\s_-]?(?:images|pdfs|documents|videos|audios|media|attachments)\b|\bmax(?:imum)?(?:\s+allowed)?(?:\s+(?:number\s+of|count\s+of))?\s+(?:images?|pdfs?|documents?|videos?|audios?|attachments?)(?:\s+for\s+\S+)?(?:\s+(?:is|of))?(?:\s*[:=]|\s+)(?:\d+|one)\b|\bmax(?:imum)?(?:\s+allowed)?(?:\s+of)?\s+(?:\d+|one)\s+(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\b|\bat\s+most\s+(?:\d+|one)\s+(?:new\s+)?(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\b|\bmay\s+include\s+(?:\d+|one)\s+(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\b|\b(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\s+(?:limit|count)\s+exceeded\b|\bexceeds\s+(?:the\s+)?max(?:imum)?\s+(?:number\s+of\s+)?(?:images?|pdfs?|documents?|videos?|audios?|attachments?)\b|\b(?:image|pdf|document|video|audio|attachment)\s+(?:size\s+)?exceeds\s+\d+(?:\.\d+)?\s*(?:kb|kib|mb|mib|gb|bytes?|b)\b/i;

const ISO_TIMESTAMP = "\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?";
const OPTIONAL_IANA_ZONE = "(?:\\s*\\([A-Za-z][A-Za-z0-9_+\\-/]{0,63}\\))?";
const MONTH_NAME =
	"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const CLOCK_12_OR_24 = "(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*(?:am|pm))?|\\d{1,2}\\s*(?:am|pm))\\b";
const RESET_LIMIT_CONTEXT = /\b(?:429|403|rate[\s_-]?limit|limit|quota|usage|window|throttl[a-z]*)\b/i;
const ABSOLUTE_RESET_PATTERN = new RegExp(
	`resets?\\s+(at\\s+)?(${ISO_TIMESTAMP}${OPTIONAL_IANA_ZONE}|${MONTH_NAME}\\.?\\s+\\d{1,2}(?:,\\s*|\\s+)(?:at\\s+)?${CLOCK_12_OR_24}${OPTIONAL_IANA_ZONE}|${CLOCK_12_OR_24}${OPTIONAL_IANA_ZONE})`,
	"gi",
);
const ZONE_SUFFIX_RE = /^(.*?)\s*\(([A-Za-z][A-Za-z0-9_+\-/]{0,63})\)$/;
const ISO_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const MONTH_DAY_CLOCK_RE = new RegExp(
	`^(${MONTH_NAME})\\.?\\s+(\\d{1,2})(?:,\\s*|\\s+)(?:at\\s+)?(\\d{1,2})(?::(\\d{2})(?::(\\d{2}))?)?\\s*(am|pm)?$`,
	"i",
);
const CLOCK_ONLY_RE = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i;
const MONTH_MAX_DAYS: Record<string, number> = {
	jan: 31,
	feb: 29,
	mar: 31,
	apr: 30,
	may: 31,
	jun: 30,
	jul: 31,
	aug: 31,
	sep: 30,
	oct: 31,
	nov: 30,
	dec: 31,
};
const MONTH_INDEX: Record<string, number> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};
const RETRY_AFTER_ISO_PATTERN = new RegExp(`\\bretry[-_\\s]after\\s*[:=]\\s*(${ISO_TIMESTAMP})`, "i");
const RESET_AT_KV_ISO_PATTERN = new RegExp(`\\b(?:resets?_at)["']?\\s*[:=]\\s*["']?(${ISO_TIMESTAMP})["']?`, "i");
const RESET_AT_EPOCH_PATTERN = /\b(?:resets?_at)["']?\s*[:=]\s*["']?(\d{10,16}(?:\.\d{1,6})?)["']?(?=$|[\s,}\])"';])/gi;
const NUMERIC_MS_PATTERN =
	/\bretry[-_]after[-_]ms["']?\s*[:=]\s*["']?(\d{1,10}(?:\.\d{1,6})?)["']?(?=$|[\s,}\])"';])/gi;
const NUMERIC_SECONDS_PATTERN =
	/\b(?:resets?_in_seconds|retry[-_]after)["']?\s*[:=]\s*["']?(\d{1,7}(?:\.\d{1,6})?)["']?(?=$|[\s,}\])"';])/gi;
const DURATION_EXPR =
	"(\\d{1,6}(?:\\.\\d{1,6})?\\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])(?:(?:\\s*(?:,\\s*)?and\\s+|\\s*)\\d{1,6}(?:\\.\\d{1,6})?\\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])){0,3})";
const RESET_IN_PATTERN = new RegExp(`resets?\\s+(?:in|after)\\s+${DURATION_EXPR}`, "i");
const RETRY_IN_PATTERN = new RegExp(`\\b(?:retry(?:\\s+again)?|try\\s+again)\\s+(?:in|after)\\s+${DURATION_EXPR}`, "i");

/** Whether `reason` indicates exhausted billing/credits or HTTP 402. */
export function isBillingExhausted(reason: string): boolean {
	if (IN_FLIGHT_CREDIT_HOLD.test(reason)) return false;
	return HTTP_402.test(reason) || BILLING_WORDING.test(reason);
}

/** Whether `reason` indicates a provider authentication or authorization failure (hardened against line/port numbers). */
export function isAuthError(reason: string): boolean {
	const trimmed = reason.trim();
	return (
		AUTH_WORDING.test(reason) ||
		AUTH_CODE_NUMBER.test(trimmed) ||
		AUTH_PHRASE.test(trimmed) ||
		AUTH_CONTEXTUAL_PHRASE.test(trimmed)
	);
}

/** Whether `reason` is an HTTP 403 soft throttle naming a reset window (excluding explicit auth wording and WAF blocks). */
export function isSoftThrottle403(reason: string): boolean {
	const trimmed = reason.trim();
	if (!HTTP_403.test(trimmed)) return false;
	if (AUTH_WORDING.test(reason) || WAF_BLOCKED.test(reason)) return false;
	return extractResetDurationOrTime(reason) !== undefined;
}

/** Whether `reason` indicates an HTTP 413 payload-too-large or provider media count/size rejection (hardened against line/port numbers and response-scoped sizes). */
export function isPayloadTooLarge(reason: string): boolean {
	const trimmed = reason.trim();
	if (HTTP_413.test(trimmed)) return true;
	const sizeReason = reason.replace(RESPONSE_SIZE_SUBJECT, " ");
	return PAYLOAD_TOO_LARGE_WORDING.test(sizeReason) || MEDIA_LIMIT_EXCEEDED.test(sizeReason);
}

/** Splits `provider_limit` into durable `quota` vs short-window `rate_limited`; defaults conservatively to `quota`. */
export function classifyLimitScope(reason: string): ProviderLimitScope {
	if (IN_FLIGHT_CREDIT_HOLD.test(reason)) return "rate_limited";
	if (isBillingExhausted(reason) || DAILY_LIMIT.test(reason)) return "quota";
	if (SHORT_WINDOW_RATE_LIMIT.test(reason)) return "rate_limited";
	if (THROTTLED.test(reason) && !USAGE_CAPPED.test(reason)) return "rate_limited";
	// Several headers: the longest one is the wait that has to pass.
	let waitS = 0;
	for (const [, ms, value] of reason.matchAll(RETRY_AFTER_NUMBER)) {
		waitS = Math.max(waitS, Number(value) / (ms === undefined ? 1 : 1000));
	}
	if (waitS > 0 && waitS <= SHORT_WINDOW_MAX_S && !USAGE_CAPPED.test(reason) && !PLAN_WINDOW_CAP.test(reason))
		return "rate_limited";
	return "quota";
}

function extractEpochResetIso(reason: string): string | undefined {
	for (const match of reason.matchAll(RESET_AT_EPOCH_PATTERN)) {
		const raw = Number(match[1]);
		if (!Number.isFinite(raw)) continue;
		const ms =
			raw >= 1e9 && raw < 1e11 ? Math.round(raw * 1000) : raw >= 1e12 && raw < 1e14 ? Math.round(raw) : undefined;
		if (ms === undefined) continue;
		return new Date(ms).toISOString();
	}
	return undefined;
}

function extractNumericResetMs(reason: string): string | undefined {
	for (const match of reason.matchAll(NUMERIC_MS_PATTERN)) {
		const ms = Number(match[1]);
		if (!Number.isFinite(ms) || ms <= 0) continue;
		const rounded = Math.round(ms);
		if (rounded <= 0) continue;
		return rounded < 1000 ? `${rounded}ms 뒤` : `${rounded / 1000}s 뒤`;
	}
	return undefined;
}

function extractNumericResetSeconds(reason: string): string | undefined {
	for (const match of reason.matchAll(NUMERIC_SECONDS_PATTERN)) {
		const secs = Number(match[1]);
		if (Number.isFinite(secs) && secs > 0) return `${match[1]}s 뒤`;
	}
	return undefined;
}

function isValidIanaZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

function isValidClock(
	hourStr: string,
	minuteStr: string | undefined,
	secondStr: string | undefined,
	meridiem: string | undefined,
): boolean {
	const hour = Number(hourStr);
	const minute = minuteStr === undefined ? 0 : Number(minuteStr);
	const second = secondStr === undefined ? 0 : Number(secondStr);
	if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) return false;
	if (minute < 0 || minute > 59 || second < 0 || second > 59) return false;
	if (meridiem !== undefined) return hour >= 1 && hour <= 12;
	return minuteStr !== undefined && hour >= 0 && hour <= 23;
}

function isValidIsoDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1 || day > 31) return false;
	const probe = new Date(Date.UTC(year, month - 1, day));
	return probe.getUTCFullYear() === year && probe.getUTCMonth() + 1 === month && probe.getUTCDate() === day;
}

function isValidAbsoluteResetCandidate(candidate: string): boolean {
	let body = candidate.trim();
	const zoneMatch = ZONE_SUFFIX_RE.exec(body);
	if (zoneMatch?.[1] !== undefined && zoneMatch[2] !== undefined) {
		if (!isValidIanaZone(zoneMatch[2])) return false;
		body = zoneMatch[1].trim();
	}
	const isoMatch = ISO_PARTS_RE.exec(body);
	if (isoMatch !== null) {
		return (
			isValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3])) &&
			isValidClock(isoMatch[4] ?? "", isoMatch[5], isoMatch[6], undefined)
		);
	}
	const monthMatch = MONTH_DAY_CLOCK_RE.exec(body);
	if (monthMatch !== null) {
		const mon = (monthMatch[1] ?? "").slice(0, 3).toLowerCase();
		const maxDay = MONTH_MAX_DAYS[mon];
		const day = Number(monthMatch[2]);
		if (maxDay === undefined || MONTH_INDEX[mon] === undefined || day < 1 || day > maxDay) return false;
		return isValidClock(monthMatch[3] ?? "", monthMatch[4], monthMatch[5], monthMatch[6]);
	}
	const clockMatch = CLOCK_ONLY_RE.exec(body);
	if (clockMatch !== null) {
		return isValidClock(clockMatch[1] ?? "", clockMatch[2], clockMatch[3], clockMatch[4]);
	}
	return false;
}

function extractAbsoluteResetAt(reason: string): string | undefined {
	ABSOLUTE_RESET_PATTERN.lastIndex = 0;
	for (const match of reason.matchAll(ABSOLUTE_RESET_PATTERN)) {
		const hasAt = match[1] !== undefined;
		const candidate = match[2];
		if (candidate === undefined) continue;
		if (!hasAt) {
			const start = match.index ?? 0;
			const context = reason.slice(Math.max(0, start - 90), start);
			if (!RESET_LIMIT_CONTEXT.test(context)) continue;
		}
		if (!isValidAbsoluteResetCandidate(candidate)) continue;
		return candidate;
	}
	return undefined;
}

/** Extracts a raw reset timestamp or `"<duration> 뒤"` from `resets [at]`, `resets in/after`, `retry/try again in/after`, or JSON/KV numeric fields. */
export function extractResetDurationOrTime(reason: string): string | undefined {
	const atValue =
		extractAbsoluteResetAt(reason) ??
		RETRY_AFTER_ISO_PATTERN.exec(reason)?.[1] ??
		RESET_AT_KV_ISO_PATTERN.exec(reason)?.[1];
	if (atValue !== undefined) return atValue;
	const epochIso = extractEpochResetIso(reason);
	if (epochIso !== undefined) return epochIso;
	const inMatch = RESET_IN_PATTERN.exec(reason) ?? RETRY_IN_PATTERN.exec(reason);
	if (inMatch?.[1] !== undefined) return `${inMatch[1].trim().slice(0, 40)} 뒤`;
	return extractNumericResetMs(reason) ?? extractNumericResetSeconds(reason);
}
