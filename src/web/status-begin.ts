// One place for the ⏳ status a web turn begins: a typed message (`sendFromWeb`) and a daemon-injected
// one (`ingestOwner`) start it the same way. Kept out of `adapter.ts`, which sits near its 400-line cap.
import type { StatusTracker } from "../channel/status";
import { TOP_LEVEL_TS } from "../core/normalize";
import { parseCommand } from "../core/types";

/** What a web turn's status needs: its conversation, thread, message and text. */
interface WebBeginInput {
	conversationId: string;
	threadId?: string | undefined;
	messageId: string;
	text: string;
}

/** Begins the ⏳ status for a web turn. */
export function beginWebStatus(
	status: StatusTracker,
	threadRef: string,
	originKey: string,
	input: WebBeginInput,
): Promise<void> {
	return status.begin(threadRef, originKey, {
		channel: input.conversationId,
		root: input.threadId ?? TOP_LEVEL_TS,
		reaction: { channelId: input.conversationId, messageId: input.messageId },
		showStatus: parseCommand(input.text) === undefined,
		setup: Promise.resolve(),
	});
}
