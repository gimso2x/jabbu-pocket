import type { MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import type { AdapterClock } from "../channel/types";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { Logger } from "../log";
import { type DiscordChannel, isThreadChannel } from "./channel";
import { DiscordCallError, type DiscordChannelInfo, DiscordRateLimitedError, type DiscordTransport } from "./transport";

/** A `PATCH /channels/{id}` body: a thread's new name, its archived state, or both. */
export interface PatchChannelArgs {
	channelId: string;
	name?: string;
	archived?: boolean;
}

/** Discord's limit on a thread name. */
export const THREAD_NAME_MAX = 100;

/** Lane state words a thread name may start with; the hub replaces whichever is there. */
const WORDS = ["[working] ", "[waiting] ", "[done] "] as const;

/**
 * `current` with every lane state word removed and `word` in front: the rest of the name (the owner's or the model's
 * wording) stays. `undefined` when that would leave no name (the caller keeps the title as it is).
 */
export function titledThreadName(current: string, word: "working" | "waiting" | "done"): string | undefined {
	let base = current;
	let hit = WORDS.find((known) => base.startsWith(known));
	while (hit !== undefined) {
		base = base.slice(hit.length);
		hit = WORDS.find((known) => base.startsWith(known));
	}
	base = base.trim();
	if (base === "") return undefined;
	return cutCodePointSafe(`[${word}] ${base}`, THREAD_NAME_MAX);
}

/** The Discord side of `ChannelPort.setThreadStatus`: read the name fresh, replace the word, remember the new name. */
export function threadStatusOf(deps: {
	transport: DiscordTransport;
	remember(info: DiscordChannelInfo): void;
}): (ref: MessageRef, word: "working" | "waiting" | "done") => Promise<void> {
	return async (ref, word) => {
		const threadId = ref.threadId ?? ref.messageId;
		const info = await deps.transport.getChannel(threadId);
		const current = info.name ?? "";
		const title = titledThreadName(current, word);
		if (title === undefined || title === current) return;
		await deps.transport.patchChannel({ channelId: threadId, name: title });
		deps.remember({ ...info, name: title });
	};
}

type ChatWord = "working" | "done";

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
 */
export class ChatThreadStatus {
	readonly #port: Pick<DiscordChannel, "isDirect" | "channelInfo" | "setThreadStatus">;
	readonly #isManaged: ((threadRef: string) => boolean) | undefined;
	readonly #clock: AdapterClock;
	readonly #log: Logger;
	readonly #current = new Map<string, ChatWord>();
	readonly #pending = new Map<string, PendingThreadWord>();
	readonly #inFlight = new Set<string>();

	constructor(deps: {
		port: Pick<DiscordChannel, "isDirect" | "channelInfo" | "setThreadStatus">;
		isManaged?: ((threadRef: string) => boolean) | undefined;
		clock: AdapterClock;
		log: Logger;
	}) {
		this.#port = deps.port;
		this.#isManaged = deps.isManaged;
		this.#clock = deps.clock;
		this.#log = deps.log;
	}

	/** Records the word a newly created thread already carries (e.g. `startThread` with `[working] …`). */
	note(threadRef: string, word: ChatWord): void {
		this.#remember(threadRef, word);
	}

	async set(threadRef: string, channel: string, root: string, word: ChatWord): Promise<void> {
		if (root === TOP_LEVEL_TS || this.#port.isDirect(channel)) return;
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

	async finish(threadRef: string): Promise<void> {
		const parsed = parseThreadRef(threadRef);
		if (parsed === undefined) return;
		await this.set(threadRef, parsed.channel, parsed.threadTs, "done");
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
		const info = await this.#port.channelInfo(root, false);
		if (info === undefined || !isThreadChannel(info.type)) return;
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
