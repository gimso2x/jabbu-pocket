/**
 * Session records omp writes around a `/skill:` request and the notices it adds to a request by itself. Both carry
 * `attribution: "user"`; only the `skill-prompt` record is a request, and only its `details.prompt` is what was sent.
 */

/** The skill's full text omp puts in `content`; no screen may show it. */
export const SKILL_BODY = "스킬 전문: 배포 절차를 처음부터 끝까지 따른다";
const AT = "2026-12-22T10:00:00.000Z";

/** A `/skill:` request; without `prompt` the record keeps no sent text. */
export const skillEntry = (id: string, prompt: string | undefined, timestamp = AT) => ({
	type: "custom_message",
	id,
	timestamp,
	customType: "skill-prompt",
	attribution: "user",
	content: SKILL_BODY,
	details: { name: "deploy", ...(prompt === undefined ? {} : { prompt }) },
});

/** A notice omp attached to a request (`omp-super:directive` follows it, `orchestrate-notice` precedes it). */
export const noticeEntry = (id: string, customType: string, timestamp = AT) => ({
	type: "custom_message",
	id,
	timestamp,
	customType,
	attribution: "user",
	content: `안내 글 ${customType}`,
});

/** `entries` with the notices omp adds around each request: one right before it, one right after it. */
export function withNotices<T extends { id: string; timestamp?: unknown }>(
	entries: readonly T[],
	isRequest: (entry: T) => boolean,
) {
	return entries.flatMap((entry) => {
		if (!isRequest(entry)) return [entry];
		const at = typeof entry.timestamp === "string" ? entry.timestamp : AT;
		return [
			noticeEntry(`${entry.id}-before`, "orchestrate-notice", at),
			entry,
			noticeEntry(`${entry.id}-after`, "omp-super:directive", at),
		];
	});
}

/** `entries` as session file text. */
export const jsonl = (entries: readonly unknown[]): string =>
	entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
