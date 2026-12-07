import type { ChannelRegistry } from "../channel/registry";
import type { AdapterClock } from "../channel/types";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import { DiscordCallError, DiscordRateLimitedError } from "../discord/transport";
import type { Logger } from "../log";
import type { TaskLedger } from "../tasks/ledger";

type ThreadWord = "working" | "waiting" | "done";

/**
 * The [TASK] threads' state word, as the work lanes' threads carry theirs: `[working]` while a task of the thread is
 * working, `[waiting]` while its open tasks are blocked or in review, `[done]` once the last open one closes.
 * Returns the step the task sweep runs after its judgements. The platform is asked only when a thread's word changes;
 * the words set are kept in memory, so after a restart an open task's thread is read once (an unchanged name is not
 * patched) and a task closed while the daemon was down leaves its thread's word as it was. Never throws.
 */
export function taskThreadStatusSync(deps: {
	tasks: TaskLedger;
	channels: ChannelRegistry;
	log: Logger;
	clock: AdapterClock;
	/** Open armed follow-ups of a thread: the last [TASK] closing leaves `[waiting]` while any is, not `[done]`. */
	followups: { openCount(threadRef: string): number };
}): () => Promise<void> {
	const set = new Map<string, ThreadWord>();
	/** The word a 429 refused, with when Discord's Retry-After lets it be asked again (see `chat-thread-status.ts` `#apply`). */
	const pending = new Map<string, { word: ThreadWord; retryAt: number }>();

	async function rename(threadRef: string, word: ThreadWord): Promise<void> {
		const ref = parseThreadRef(threadRef);
		const route = ref === undefined ? undefined : deps.channels.forConversation(ref.channel);
		if (ref === undefined || ref.threadTs === TOP_LEVEL_TS || route?.port.setThreadStatus === undefined) return;
		try {
			await route.port.setThreadStatus(
				{ platform: route.port.platform, conversationId: ref.channel, messageId: ref.threadTs, threadId: ref.threadTs },
				word,
			);
		} catch (error) {
			// A rate-limited rename waits out Discord's Retry-After: the word stays pending, asked again after it.
			if (error instanceof DiscordRateLimitedError) {
				pending.set(threadRef, { word, retryAt: deps.clock.now() + error.retryAfterMs });
				deps.log.info("task_thread_status_rate_limited", {
					thread: threadRef,
					word,
					retryAfterMs: error.retryAfterMs,
				});
				return;
			}
			// Discord's refusal with an error code (archived, unknown or unreadable thread) would answer the same every
			// minute: the word counts as set. A failure without one (timeout, 5xx) is tried again on the next sweep.
			if (!(error instanceof DiscordCallError && error.code !== undefined)) {
				deps.log.warn("task_thread_status_failed", { thread: threadRef, word, error: String(error) });
				return;
			}
			deps.log.info("task_thread_status_refused", { thread: threadRef, word, code: error.code });
		}
		pending.delete(threadRef);
		if (word === "done") set.delete(threadRef);
		else set.set(threadRef, word);
	}

	return async () => {
		const now = deps.clock.now();
		const words = new Map<string, ThreadWord>();
		for (const row of [...deps.tasks.listActive(), ...deps.tasks.listInReview()]) {
			if (words.get(row.threadRef) === "working") continue;
			words.set(row.threadRef, row.status === "working" ? "working" : "waiting");
		}
		for (const threadRef of set.keys())
			if (!words.has(threadRef)) words.set(threadRef, deps.followups.openCount(threadRef) > 0 ? "waiting" : "done");
		for (const [threadRef, word] of words) {
			// A 429 skips the thread until its Retry-After ends, whatever the desired word does meanwhile:
			// dropping the entry when the word flips back to the set one would let the next flip retry early.
			const queued = pending.get(threadRef);
			if (queued !== undefined) {
				if (now < queued.retryAt) {
					queued.word = word; // cooling: keep the newest word, ask it once the Retry-After ends
					continue;
				}
				pending.delete(threadRef);
			}
			if (set.get(threadRef) === word) continue;
			await rename(threadRef, word);
		}
	};
}
