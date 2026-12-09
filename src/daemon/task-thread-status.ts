import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import type { ChannelRegistry } from "../channel/registry";
import type { AdapterClock } from "../channel/types";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { Logger } from "../log";
import type { TaskLedger } from "../tasks/ledger";

type ThreadWord = "working" | "waiting" | "done";

/**
 * How long after a task closes its thread's final word is still replayed by a fresh sync instance: the close-then-
 * restart window is one 15 s sweep interval plus the whole 429-cooling window, so a day covers it with room for a
 * daemon that stays down a while after the close. Same window as the closed-task records retry
 * (`RECORDS_CLOSE_RETRY_MS`); the sweep never visits a closed task, so without this its thread would keep `[working]`.
 */
const CLOSED_THREAD_REPLAY_MS = 24 * 60 * 60_000;

/**
 * The [TASK] threads' state word, as the work lanes' threads carry theirs: `[working]` while a task of the thread is
 * working, `[waiting]` while its open tasks are blocked or in review, `[done]` once the last open one closes.
 * Returns the step the task sweep runs after its judgements. The platform is asked only when a thread's word changes;
 * the words set are kept in memory, so after a restart an open task's thread is read once (an unchanged name is not
 * patched). A task that closed just before the restart is not lost with them: the first run seeds the threads of
 * tasks closed in the last day from the ledger and replays their final word, so a `[working]` thread left behind by
 * a close-then-restart (or a 429-cooled rename the restart interrupted) still reaches `[done]`. Never throws.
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
	/** Threads of tasks closed since the last boot whose final word has not landed yet (see the first run below). */
	const replay = new Set<string>();
	let seeded = false;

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
		replay.delete(threadRef);
		if (word === "done") set.delete(threadRef);
		else set.set(threadRef, word);
	}

	return async () => {
		const now = deps.clock.now();
		if (!seeded) {
			// The first run after boot re-derives the final word of tasks that closed just before the restart from
			// the ledger, instead of remembering it: the previous instance's `set`/`pending` died with it. A thread
			// whose rename already landed is asked once and the platform skips the unchanged name. A failed seed
			// stays unseeded, so the next sweep tries again rather than losing the window.
			try {
				for (const row of deps.tasks.listClosedSince(now - CLOSED_THREAD_REPLAY_MS)) replay.add(row.threadRef);
				seeded = true;
			} catch (error) {
				deps.log.warn("task_thread_status_replay_seed_failed", { error: String(error) });
			}
		}
		const words = new Map<string, ThreadWord>();
		for (const row of [...deps.tasks.listActive(), ...deps.tasks.listInReview()]) {
			if (words.get(row.threadRef) === "working") continue;
			words.set(row.threadRef, row.status === "working" ? "working" : "waiting");
		}
		for (const threadRef of [...set.keys(), ...replay])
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
