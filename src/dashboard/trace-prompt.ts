import { PURPOSE_HEADER, ROTATION_CONTEXT_HEADER, THREAD_CONTEXT_HEADER } from "../core/mailbox-thread-context";
import { QUOTED_HEADER } from "../core/normalize";
import { RECALL_HEADER } from "../core/recall";
import { CURRENT_REQUEST_MARKER } from "../core/types";
import { BOARD_NOTICE_HEAD } from "../lanes/board-notice";
import { byteLength } from "../redact";
import { INJECT_TARGET_HEAD } from "../safety/inject-target";
import { INJECTION_WARNING_HEAD } from "../safety/injection";
import { PEER_NOTICE_HEAD } from "../safety/prompt";
import { fencedRanges, isLiftedCall } from "./prompt-fences";
import type { TraceInput } from "./trace";

// Heads of what `composeTurnPrompt` puts in front of the request, as far as the header's own words go.
const headOf = (header: string): string => header.slice(0, header.search(/ —|\]/));
const BLOCK_HEADS: Array<[string, string]> = [
	[headOf(INJECT_TARGET_HEAD), "inject 대상"],
	[headOf(PEER_NOTICE_HEAD), "안내"],
	[headOf(ROTATION_CONTEXT_HEADER), "세션 전환 맥락"],
	[headOf(THREAD_CONTEXT_HEADER), "스레드 맥락"],
	[headOf(PURPOSE_HEADER), "용도"],
	[headOf(RECALL_HEADER), "기억 조회"],
	[headOf(BOARD_NOTICE_HEAD), "게시판"],
	[headOf(QUOTED_HEADER), "인용"],
];

/** The label of a block that starts with an optional injection warning line and then a known head; else undefined. */
function blockHead(text: string, at: number): { label: string; warned: boolean } | undefined {
	let rest = text.slice(at);
	const warned = rest.startsWith(INJECTION_WARNING_HEAD);
	if (warned) {
		const lineEnd = rest.indexOf("\n");
		rest = lineEnd < 0 ? "" : rest.slice(lineEnd + 1);
	}
	const known = BLOCK_HEADS.find(([head]) => rest.startsWith(head));
	return known === undefined ? undefined : { label: known[1], warned };
}

/** Split `composeTurnPrompt` prefix blocks + final request block (cut at the last request marker outside fences). */
export function splitTurnPrompt(prompt: string): TraceInput[] {
	const marker = `\n\n${CURRENT_REQUEST_MARKER}\n`;
	const cutAt = prompt.lastIndexOf(marker);
	const request = (body: string): TraceInput => ({ label: "현재 요청", bytes: byteLength(body), warned: false });
	if (cutAt < 0) return [request(prompt)];
	const blocks = prompt.slice(0, cutAt);
	const fenced = fencedRanges(blocks);
	const starts = [0];
	for (let at = blocks.indexOf("\n\n"); at >= 0; at = blocks.indexOf("\n\n", at + 1)) {
		if (fenced.some(([from, to]) => at >= from && at < to)) continue;
		if (blockHead(blocks, at + 2) !== undefined) starts.push(at + 2);
	}
	const inputs = starts.map((start, i): TraceInput => {
		const piece = blocks.slice(start, i + 1 < starts.length ? (starts[i + 1] as number) - 2 : blocks.length);
		const head = blockHead(blocks, start);
		return {
			label: head?.label ?? (i === 0 && isLiftedCall(piece) ? "워크플로 호출" : "기타"),
			bytes: byteLength(piece),
			warned: head?.warned ?? false,
		};
	});
	return [...inputs, request(prompt.slice(cutAt + marker.length))];
}
