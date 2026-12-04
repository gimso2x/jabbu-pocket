import { byteLength, redact, truncateUtf8 } from "../redact";

/**
 * Bytes a review/QA prompt keeps of the brief, one acceptance item, and the claim: the head must leave room for
 * the diff under the argv limit (one argument stays under 128 KiB). A [TASK]'s brief is its whole spec.md.
 */
export const GATE_BRIEF_BYTES_MAX = 48_000;
export const GATE_ACCEPTANCE_BYTES_MAX = 2_000;
export const GATE_CLAIM_BYTES_MAX = 8_000;

/**
 * A gate subject's long sections clipped to their byte budgets (UTF-8, never splitting a code point), ready for
 * a review or QA prompt. The brief is the whole spec for a [TASK]; the claim is the implementer's report.
 */
export function clipGateSections(input: {
	brief: string | undefined;
	acceptance: readonly { id: string; text: string }[];
	claim: { commit: string; summary: string } | undefined;
}): { brief: string; acceptance: string[]; claim: string } {
	return {
		brief: input.brief === undefined ? "(브리프 없음)" : truncateUtf8(input.brief, GATE_BRIEF_BYTES_MAX),
		acceptance:
			input.acceptance.length === 0
				? ["(없음)"]
				: input.acceptance.map((item) => `- ${item.id}: ${truncateUtf8(item.text, GATE_ACCEPTANCE_BYTES_MAX)}`),
		claim:
			input.claim === undefined
				? "(보고 없음)"
				: truncateUtf8(redact(`${input.claim.commit}: ${input.claim.summary}`), GATE_CLAIM_BYTES_MAX),
	};
}

/** The note when a review's diff is cut because the diff itself is long. */
export const diffCutNote = (diffPath: string): string =>
	`\n\n(diff가 길어 여기서 잘랐다. 나머지는 이 파일을 read로 읽어라: ${diffPath})`;

/**
 * The diff a review prompt shows, and the note when it is cut. A long head (brief) can eat the diff's room: blame
 * the head, not the diff's length — and say the diff is dropped outright when no room is left at all. The head
 * note runs a few bytes past the soft budget the room was computed against; the 128 KiB argv limit still holds.
 */
export function showDiff(
	diff: string,
	diffPath: string,
	room: number,
	maxChars: number,
): { shown: string; note: string } {
	const head = diff.slice(0, maxChars);
	const shown = truncateUtf8(head, room);
	if (shown.length === diff.length) return { shown, note: "" };
	if (byteLength(head) <= room) return { shown, note: diffCutNote(diffPath) };
	return {
		shown,
		note: `\n\n(brief가 길어 diff를 ${shown === "" ? "생략했다" : "잘랐다"}. 나머지는 이 파일을 read로 읽어라: ${diffPath})`,
	};
}
