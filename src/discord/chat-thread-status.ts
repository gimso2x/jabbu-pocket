// A plain conversation thread's `[working]` / `[done]` title word, with coalesced retry under Discord's rename limit.
// `[waiting]` marks a thread whose turn ended but whose armed follow-up is still due.
// Kept out of `thread-status.ts`: that module names threads for `channel.ts`, which would then import this file back.
import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import type { AdapterClock } from "../channel/types";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { Logger } from "../log";
import type { DiscordChannel } from "./channel";

type ChatWord = "working" | "waiting" | "done";
type StatusPort = Pick<DiscordChannel, "isDirect" | "conversationContext" | "setThreadStatus" | "channelInfo">;

interface PendingThreadWord {
	channel: string;
	root: string;
	word: ChatWord;
	retryAt: number;
}

const TRACKED_THREADS_MAX = 1000;

/**
 * Normal conversation threads' `[working]` / `[done]` title sync, with coalesced 429 retry for Discord's
 * 2-renames-per-10-minutes channel limit. Threads owned by an open lane or [TASK] are skipped.
 *
 * Only a thread the channel already knows is renamed: an inline channel root carries a thread ref of its own message
 * id, and reading it back would cost a lookup the inbound path promises not to make.
 */
export class ChatThreadStatus {
	readonly #port: StatusPort;
	readonly #isManaged: ((threadRef: string) => boolean) | undefined;
	readonly #openFollowups: ((threadRef: string) => number) | undefined;
	readonly #clock: AdapterClock;
	readonly #log: Logger;
	readonly #current = new Map<string, ChatWord>();
	readonly #pending = new Map<string, PendingThreadWord>();
	readonly #inFlight = new Set<string>();

	constructor(
		port: StatusPort,
		deps: {
			isManagedThread?: ((threadRef: string) => boolean) | undefined;
			openFollowups?: ((threadRef: string) => number) | undefined;
			clock: AdapterClock;
			log: Logger;
		},
	) {
		this.#port = port;
		this.#isManaged = deps.isManagedThread;
		this.#openFollowups = deps.openFollowups;
		this.#clock = deps.clock;
		this.#log = deps.log;
	}

	/** Records the word a newly created thread already carries (e.g. `startThread` with `[working] …`). */
	note(threadRef: string, word: ChatWord): void {
		this.#remember(threadRef, word);
	}

	async set(threadRef: string, channel: string, root: string, word: ChatWord): Promise<void> {
		if (root === TOP_LEVEL_TS || this.#port.isDirect(channel)) return;
		if (this.#port.conversationContext(channel, root)?.threadName === undefined) return;
		if (this.#isManaged?.(threadRef) === true) {
			this.#current.delete(threadRef);
			this.#pending.delete(threadRef);
			return;
		}
		if (this.#inFlight.has(threadRef)) {
			const existing = this.#pending.get(threadRef);
			this.#pending.set(threadRef, { channel, root, word, retryAt: existing?.retryAt ?? 0 });
			return;
		}
		const pending = this.#pending.get(threadRef);
		if (pending !== undefined) {
			if (this.#current.get(threadRef) === word) {
				this.#pending.delete(threadRef);
				return;
			}
			if (this.#clock.now() < pending.retryAt) {
				pending.word = word;
				return;
			}
			this.#pending.delete(threadRef);
		} else if (this.#current.get(threadRef) === word) {
			return;
		}
		await this.#apply(threadRef, channel, root, word);
	}

	/** A turn ended: `[waiting]` while a follow-up of the thread is open, `[done]` once none is. */
	async finish(threadRef: string): Promise<void> {
		const parsed = parseThreadRef(threadRef);
		if (parsed === undefined) return;
		await this.set(threadRef, parsed.channel, parsed.threadTs, this.#restWord(threadRef));
	}

	/**
	 * A follow-up closed or expired while no turn of the thread runs (a restart may have emptied the channel cache):
	 * the thread is read first, and only a displayed `[waiting]` is moved on to what the open rows now say. A thread
	 * showing `[working]` is left to its turn's finish. Never throws.
	 */
	async settle(threadRef: string): Promise<void> {
		const parsed = parseThreadRef(threadRef);
		if (parsed === undefined || parsed.threadTs === TOP_LEVEL_TS) return;
		try {
			const info = await this.#port.channelInfo(parsed.threadTs);
			if (info?.name === undefined || !info.name.startsWith("[waiting] ")) return;
			await this.set(threadRef, parsed.channel, parsed.threadTs, this.#restWord(threadRef));
		} catch (error) {
			this.#log.warn("chat_thread_settle_failed", { thread: threadRef, error: String(error) });
		}
	}

	#restWord(threadRef: string): ChatWord {
		return (this.#openFollowups?.(threadRef) ?? 0) > 0 ? "waiting" : "done";
	}

	async tick(): Promise<void> {
		const now = this.#clock.now();
		for (const [threadRef, entry] of [...this.#pending.entries()]) {
			if (now < entry.retryAt || this.#inFlight.has(threadRef)) continue;
			if (this.#isManaged?.(threadRef) === true) {
				this.#pending.delete(threadRef);
				this.#current.delete(threadRef);
				continue;
			}
			this.#pending.delete(threadRef);
			await this.#apply(threadRef, entry.channel, entry.root, entry.word);
		}
	}

	async #apply(threadRef: string, channel: string, root: string, initial: ChatWord): Promise<void> {
		this.#inFlight.add(threadRef);
		let word: ChatWord = initial;
		try {
			while (true) {
				if (this.#isManaged?.(threadRef) === true) {
					this.#current.delete(threadRef);
					this.#pending.delete(threadRef);
					return;
				}
				try {
					await this.#port.setThreadStatus(
						{ platform: "discord", conversationId: channel, messageId: root, threadId: root },
						word,
					);
					this.#remember(threadRef, word);
				} catch (error) {
					if (error instanceof DiscordRateLimitedError) {
						const queued = this.#pending.get(threadRef);
						const nextWord = queued?.word ?? word;
						if (this.#current.get(threadRef) === nextWord) {
							this.#pending.delete(threadRef);
						} else {
							this.#pending.set(threadRef, {
								channel,
								root,
								word: nextWord,
								retryAt: this.#clock.now() + error.retryAfterMs,
							});
							this.#log.info("chat_thread_status_rate_limited", {
								thread: threadRef,
								word: nextWord,
								retryAfterMs: error.retryAfterMs,
							});
						}
						return;
					}
					this.#pending.delete(threadRef);
					if (error instanceof DiscordCallError && error.code !== undefined) {
						this.#log.info("chat_thread_status_refused", { thread: threadRef, word, code: error.code });
					} else {
						this.#log.warn("chat_thread_status_failed", { thread: threadRef, word, error: String(error) });
					}
					return;
				}
				const queued = this.#pending.get(threadRef);
				if (queued === undefined) return;
				if (queued.word === word) {
					this.#pending.delete(threadRef);
					return;
				}
				if (this.#clock.now() < queued.retryAt) return;
				this.#pending.delete(threadRef);
				word = queued.word;
			}
		} finally {
			this.#inFlight.delete(threadRef);
		}
	}

	#remember(threadRef: string, word: ChatWord): void {
		if (!this.#current.has(threadRef) && this.#current.size >= TRACKED_THREADS_MAX) {
			const oldest = this.#current.keys().next().value;
			if (oldest !== undefined) this.#current.delete(oldest);
		}
		this.#current.set(threadRef, word);
	}
}
