import { join } from "node:path";
import { errorText } from "../channel/text";
import { HANDOFF_MEMO_HEAD, parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import { sessionDirFor } from "../core/origin";
import { chatOriginKey, parseChatOrigin } from "../core/origin-key";
import type { HostToolDef } from "../safety/host-tools";
import { type DaemonContext, dispatchPending } from "./daemon-context";
import { candidateLine, type HandoffCandidate, handoffCandidates, turnRows } from "./handoff-candidates";
import { inlineBorrowThreadRef } from "./thread-target";

const HANDOFF_DESCRIPTION =
	"Open a Discord thread on the owner's current inline channel message and hand off the request to a dedicated isolated thread session. Call up front before heavy analysis, specs, code edits, peer review or work lanes so the main channel stays clean. Without `message` it takes the turn's only message; when several were steered into this turn it answers with their numbers instead. If several messages are one request, open the thread on one and put what the others say, with their attachment paths, in `handoff`.";

/** True when `originKey` is the main channel body of a configured `inlineReplyChannels` server channel. */
export function isInlineChannelOrigin(ctx: DaemonContext, originKey: string): boolean {
	const origin = parseChatOrigin(originKey);
	return (
		origin?.platform === "discord" &&
		origin.kind === "ch" &&
		origin.threadId === undefined &&
		ctx.options.config.channels.discord?.inlineReplyChannels?.includes(origin.conversationId) === true
	);
}

/**
 * Registers `jabbu_open_thread` for untouched inline channel origins so the model can promote a heavy request onto a
 * Discord thread on the owner's message and hand it over to a fresh isolated thread session.
 */
export function buildOpenThreadTool(ctx: DaemonContext, originKey: string): HostToolDef[] {
	if (!isInlineChannelOrigin(ctx, originKey)) return [];
	return [
		{
			name: "jabbu_open_thread",
			label: "Open thread",
			description: HANDOFF_DESCRIPTION,
			parameters: {
				type: "object",
				properties: {
					title: {
						type: "string",
						description: "Short Discord thread title describing the task (1-100 chars).",
					},
					message: {
						type: "integer",
						minimum: 1,
						description: "Number of the message to hand off, from the numbered list this tool answers with.",
					},
					handoff: {
						type: "string",
						description: "Optional context/scope note forwarded to the new isolated thread session.",
					},
				},
				required: ["title"],
				additionalProperties: false,
			},
			execute: async (params) => executeOpenThread(ctx, originKey, params),
		},
	];
}

async function executeOpenThread(
	ctx: DaemonContext,
	originKey: string,
	params: Record<string, unknown>,
): Promise<string> {
	const title = typeof params.title === "string" ? params.title.trim() : "";
	if (title === "") throw new Error("jabbu_open_thread needs a non-empty string title");
	if (params.handoff !== undefined && typeof params.handoff !== "string") {
		throw new Error("handoff must be a string");
	}
	const handoff = typeof params.handoff === "string" ? params.handoff.trim() : "";

	const store = ctx.store;
	if (store === undefined) throw new Error("daemon store is not started");

	const starterRef = inlineBorrowThreadRef(ctx, originKey);
	if (starterRef === undefined) throw new Error("스레드로 옮길 인라인 오너 요청 메시지를 찾을 수 없다");
	const candidates = handoffCandidates(originKey, turnRows(store, originKey, starterRef), starterRef);
	const handedOff = (ref: string): boolean => store.getInbound(`${ref}#handoff`) !== undefined;
	if (candidates.length > 1 && params.message === undefined) throw new Error(pickMessage(candidates, handedOff));
	const picked = candidates[params.message === undefined ? 0 : Number(params.message) - 1];
	if (picked === undefined && params.message !== undefined) throw new Error(pickMessage(candidates, handedOff));
	const threadRef = picked?.threadRef ?? starterRef;

	const parsed = parseThreadRef(threadRef);
	if (parsed === undefined || parsed.threadTs === TOP_LEVEL_TS) throw new Error("잘못된 인라인 메시지 참조다");

	const existingLane = store.getLaneByThread(threadRef);
	if (existingLane !== undefined && existingLane.status !== "closed") {
		throw new Error(`이미 이 스레드에서 작업 레인(${existingLane.name})이 실행 중이다`);
	}

	const port = ctx.channels.forThreadRef(threadRef)?.port;
	if (port?.openThread === undefined) throw new Error("Discord 스레드 열기를 지원하지 않는 채널이다");

	const ref = {
		platform: "discord" as const,
		conversationId: parsed.channel,
		messageId: parsed.threadTs,
		threadId: parsed.threadTs,
	};
	await port.openThread(ref, title);

	const threadOrigin = chatOriginKey({
		platform: "discord",
		kind: "ch",
		conversationId: parsed.channel,
		threadId: parsed.threadTs,
	});
	store.ensureOrigin(threadOrigin, sessionDirFor(join(ctx.options.config.homeDir, "sessions"), threadOrigin, 1));

	const original = picked?.text ?? "";
	const textRef =
		original !== "" && handoff !== "" ? `${original}${HANDOFF_MEMO_HEAD}${handoff}` : original || handoff || title;

	const { inserted } = store.recordInbound({
		originKey: threadOrigin,
		platformMessageId: `${threadRef}#handoff`,
		textRef,
		threadRef,
		injected: true,
	});
	if (inserted) dispatchPending(ctx, threadOrigin);

	ctx.log.info("inline_thread_handoff", { from: originKey, to: threadOrigin, thread: threadRef, inserted });
	const link = await port.permalink(ref).catch((error: unknown) => {
		ctx.log.warn("permalink_failed", { origin: originKey, thread: threadRef, error: errorText(error) });
		return undefined;
	});
	const suffix = link === undefined ? "" : `, ${link}`;
	const left = candidates.flatMap((candidate, index) => (handedOff(candidate.threadRef) ? [] : [index + 1]));
	const rest =
		left.length === 0
			? undefined
			: `not handed off yet: message ${left.join(", ")} — call again with that number if it needs a thread, otherwise answer it here`;
	return inserted
		? `thread opened and handed off to isolated session ${threadOrigin} (thread ${threadRef}${suffix}); ${rest ?? "stop work in this channel turn and reply briefly that work continues in this thread"}`
		: `thread already handed off to ${threadOrigin} (thread ${threadRef}${suffix}); ${rest ?? "stop work in this channel turn"}`;
}

/** The refusal that lets the model choose: guessing hands the wrong request to a session that saw none of the others. */
function pickMessage(candidates: readonly HandoffCandidate[], handedOff: (threadRef: string) => boolean): string {
	const lines = candidates.map((candidate, index) => candidateLine(candidate, index, handedOff(candidate.threadRef)));
	return `스레드를 열지 않았다. 넘길 글의 번호를 \`message\`(1~${candidates.length})에 넣어 다시 부른다:\n${lines.join("\n")}`;
}
