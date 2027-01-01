// The lifecycle of a thread's ⏳ status message and 👀 reaction shared by the chat adapters. The state machine —
// begin, cadenced running updates, the final delete/relabell and the reaction swap with its rate-limit retries — lives
// here; the platform side of each step (post/edit/delete/
// reaction calls, error classes, log fields) is `StatusPlatform` callbacks, which answer `true` when the step hit a
// Retry-After and must be retried by a later tick. The ids of posted ⏳ messages are also kept in the store
// (`StatusPersistence`), so the next process can delete the ones a dead process left behind.
import type { TurnProgress } from "../core/mailbox";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { Logger } from "../log";
import type { FinalOutcome } from "./text";
import { errorText, FINAL_MARKS, formatElapsed, formatFooter, runningStatusText } from "./text";
import type { AdapterClock, FateOf, RowFate, StatusStart } from "./types";

/** One message the turn's 👀 sits on (and the final mark lands on): channel + message id. */
export interface StatusTarget {
	channelId: string;
	messageId: string;
}

/** One thread's running status: what the tracker tracks and the platform callbacks read and fill in. */
export interface StatusEntry {
	/** Where the thread's messages (reactions, the status) live: the Discord conversation. */
	channel: string;
	root: string;
	/** Set by `create` when the ⏳ message is out (Discord: the thread channel it landed in). */
	statusChannel: string | undefined;
	statusId: string | undefined;
	startedAt: number;
	lastUpdateAt: number;
	/** Messages carrying our 👀 in this thread: message id → channel. */
	reactions: Map<string, string>;
	/** Settles when the 👀 and the status message creation are done (never rejects). */
	setup: Promise<void>;
	/** False for command threads: they get no `⏳` message. */
	showStatus: boolean;
	/** The inbound row this status was opened for: the entry ends when that row does (`RowFate`). */
	leadRow: string;
	final: FinalOutcome | undefined;
	/** The turn has emitted no omp event for the stall window; the status shows `STALL_STATUS_TEXT`. */
	stalled: boolean;
	/** The turn's progress summary (`setProgress`), shown under the first status line. */
	progress: TurnProgress | undefined;
	/** How the status message ends: `delete` once the answer carries its footer, `update` to the final label. */
	finalAction: "delete" | "update";
	statusDone: boolean;
	/** Set by the platform once Discord accepted the delete or the final label: the stored id can go. */
	messageClosed?: boolean;
	reactionsDone: boolean;
	/** The running text the platform last accepted (or the initial `create` text); identical text is not re-edited. */
	lastText?: string;
	/** The running status edit in flight, serialized so only one platform.edit runs at a time. */
	editInFlight?: Promise<void>;
	/** A running update requested while `editInFlight` was busy; `immediate` (stalled) outranks `progress` (cadence). */
	pendingEdit?: "progress" | "immediate";
	/** The final flush in flight, so concurrent finish()/tick() calls share it instead of racing. */
	finalInFlight?: Promise<void>;
}

/** A message that arrived beside a running status: steered into its turn, waiting for one of its own, or a command. */
interface JoinedMessage {
	channel: string;
	root: string;
	reaction: StatusTarget;
	/** An owner message: its turn also shows the typing indicator. */
	typing?: boolean;
	setup: Promise<void>;
}

export interface StatusPlatform {
	create(entry: StatusEntry, text: string): Promise<void>;
	/**
	 * `true`: rate limited, retried by a later tick. Other errors are logged by the platform and final. `final`:
	 * the label that replaces the finished turn's ⏳ (`status_final_failed`), not a running update.
	 */
	edit(entry: StatusEntry, text: string, final: boolean): Promise<boolean>;
	/** `true`: rate limited, retried by a later tick. A refusal the platform logs turns `finalAction` to `update`. */
	remove(entry: StatusEntry): Promise<boolean>;
	/** Removes the 👀 from `target`; `true` when rate limited and the swap must be retried. */
	removeEyes(target: StatusTarget): Promise<boolean>;
	/** Adds the turn's final mark to `target`; `true` when rate limited. */
	addMark(target: StatusTarget, mark: string): Promise<boolean>;
}

/** The cursor table as the tracker uses it (`Store`). */
export interface StatusCursors {
	getCursor(key: string): string | undefined;
	setCursor(key: string, value: string): void;
	deleteCursor(key: string): void;
	/** Absent: nothing left by a dead process is found. */
	listCursorKeys?(prefix: string): string[];
}

export interface StatusPersistence {
	cursors: StatusCursors;
	/**
	 * Deletes a ⏳ message a dead process left. `done`: its key goes (deleted, already gone, or refused for good);
	 * `retry`: rate limited, asked again by a later tick; `keep`: outcome unknown, the next start asks again.
	 */
	removeLeftover(target: StatusTarget): Promise<"done" | "retry" | "keep">;
	log: Logger;
}

/** Cursor keys are `status_msg:<statusKey>\n<message id>` → channel id: one key per message, so none overwrites another. */
const CURSOR_PREFIX = "status_msg:";

/**
 * A tracked status is one origin's turn in one thread. A thread mostly serves one origin; a borrowed lane thread serves
 * its conversation and its lane at once, and one turn's end must not finish the other's 👀 and status.
 */
const statusKey = (threadRef: string, originKey: string): string => `${threadRef}\n${originKey}`;

export class StatusTracker {
	readonly #platform: StatusPlatform;
	readonly #clock: AdapterClock;
	readonly #intervalMs: number;
	/** By `statusKey(threadRef, originKey)`: the status progress and stalls are shown on. */
	readonly #statuses = new Map<string, StatusEntry>();
	/** By status key, then inbound row id: messages that have a 👀 but no status of their own. */
	readonly #joined = new Map<string, Map<string, JoinedMessage>>();
	/** By status key: the row whose turn started before its own `begin`. */
	readonly #started = new Map<string, string>();
	/**
	 * Entries a newer turn of the same thread and origin displaced: their answer is still to be posted (`final`
	 * undefined) or their rate-limited cleanup is pending.
	 */
	readonly #retiring: Array<{ key: string; entry: StatusEntry }> = [];
	readonly #persistence: StatusPersistence | undefined;
	/** By cursor key: messages a dead process left, read before this process could post any. */
	readonly #leftovers = new Map<string, { target: StatusTarget; busy: boolean }>();

	constructor(options: {
		platform: StatusPlatform;
		clock: AdapterClock;
		intervalMs: number;
		persist?: StatusPersistence | undefined;
	}) {
		this.#platform = options.platform;
		this.#clock = options.clock;
		this.#intervalMs = options.intervalMs;
		this.#persistence = options.persist;
		this.#withCursors((cursors) => {
			for (const cursorKey of cursors.listCursorKeys?.(CURSOR_PREFIX) ?? []) {
				const channelId = cursors.getCursor(cursorKey);
				if (channelId === undefined) continue;
				const messageId = cursorKey.slice(cursorKey.lastIndexOf("\n") + 1);
				this.#leftovers.set(cursorKey, { target: { channelId, messageId }, busy: false });
			}
		});
	}

	/**
	 * Registers the thread synchronously (before any await) so a delivery that finishes it while the 👀 / status
	 * message are still in flight finds the entry and waits for `setup`. A previous turn still finishing its cleanup
	 * keeps retrying on its own (tick): its entry retires instead of being lost under the new one. Beside a running
	 * status, or for a message whose status comes `"later"`, only the 👀 is kept: `turnStarted` opens the message's own
	 * status once its turn starts, and `finish` ends it.
	 */
	begin(
		threadRef: string,
		originKey: string,
		input: JoinedMessage & {
			showStatus: StatusStart;
			/** The message's inbound row id; absent: the reacted message's own `<channel>:<message id>`. */
			rowId?: string;
		},
	): Promise<void> {
		const key = statusKey(threadRef, originKey);
		const rowId = input.rowId ?? `${input.reaction.channelId}:${input.reaction.messageId}`;
		const existing = this.#statuses.get(key);
		const beside = existing !== undefined && existing.final === undefined && this.#started.get(key) !== rowId;
		if (beside || input.showStatus === "later") {
			const joined = this.#joined.get(key) ?? new Map<string, JoinedMessage>();
			joined.set(rowId, input);
			this.#joined.set(key, joined);
			return input.setup;
		}
		this.#started.delete(key);
		return this.#open(key, rowId, input, input.showStatus);
	}

	/**
	 * The turn of `rowId` started: a message that waited beside an earlier turn's status gets a status of its own now.
	 * The message, when one was opened. A row nothing was begun for (injected, resumed after a restart) opens none.
	 */
	turnStarted(threadRef: string, originKey: string, rowId: string): JoinedMessage | undefined {
		const key = statusKey(threadRef, originKey);
		const current = this.#statuses.get(key);
		const running = current !== undefined && current.final === undefined;
		if (running && current.leadRow === rowId) return undefined;
		const parked = this.#retiring.findIndex(
			(r) => r.key === key && r.entry.final === undefined && r.entry.leadRow === rowId,
		);
		if (parked >= 0) {
			const [own] = this.#retiring.splice(parked, 1);
			if (own !== undefined) this.#statuses.set(key, own.entry);
			if (current !== undefined) this.#retiring.push({ key, entry: current });
			return undefined;
		}
		const waiting = this.#joined.get(key)?.get(rowId);
		if (waiting === undefined) {
			if (running) this.#started.set(key, rowId);
			return undefined;
		}
		this.#unjoin(key, rowId);
		void this.#open(key, rowId, waiting, true);
		return waiting;
	}

	#unjoin(key: string, rowId: string): void {
		const joined = this.#joined.get(key);
		joined?.delete(rowId);
		if (joined?.size === 0) this.#joined.delete(key);
	}

	/** The thread's statuses no delivery ended yet: displaced ones first, then the current one. */
	#running(key: string): StatusEntry[] {
		const current = this.#statuses.get(key);
		return [
			...this.#retiring.filter((r) => r.key === key).map((r) => r.entry),
			...(current === undefined ? [] : [current]),
		].filter((entry) => entry.final === undefined);
	}

	#open(key: string, leadRow: string, input: JoinedMessage, showStatus: boolean): Promise<void> {
		const existing = this.#statuses.get(key);
		if (existing !== undefined) this.#retiring.push({ key, entry: existing });
		const now = this.#clock.now();
		const entry: StatusEntry = {
			channel: input.channel,
			root: input.root,
			statusChannel: undefined,
			statusId: undefined,
			startedAt: now,
			lastUpdateAt: now,
			reactions: new Map([[input.reaction.messageId, input.reaction.channelId]]),
			setup: Promise.resolve(),
			showStatus,
			leadRow,
			final: undefined,
			stalled: false,
			progress: undefined,
			finalAction: "update",
			statusDone: false,
			reactionsDone: false,
		};
		this.#statuses.set(key, entry);
		const initialText = `⏳ 작업 중 · ${formatElapsed(0)}`;
		const created = showStatus
			? this.#platform.create(entry, initialText).then(() => {
					entry.lastText = initialText;
					const { statusChannel, statusId } = entry;
					if (statusChannel === undefined || statusId === undefined) return;
					// A death between the post and this write leaves the message behind: nothing records its id.
					this.#withCursors((cursors) => cursors.setCursor(`${CURSOR_PREFIX}${key}\n${statusId}`, statusChannel));
				})
			: Promise.resolve();
		entry.setup = Promise.all([input.setup, created]).then(() => undefined);
		return entry.setup;
	}

	/** Called by the daemon on a timer. Updates each running status at most once per interval; finishes pending finals. */
	async tick(): Promise<void> {
		// Not awaited: a delete Discord never answers must not stall the running statuses or the daemon's sweep.
		for (const [cursorKey, leftover] of this.#leftovers) void this.#removeLeftover(cursorKey, leftover);
		for (const [key, entry] of [...this.#statuses]) {
			if (entry.final !== undefined) await this.#flushFinal(key, entry);
			else if (this.#clock.now() - entry.lastUpdateAt >= this.#intervalMs) await this.#updateRunning(entry);
		}
		for (const { key, entry } of [...this.#retiring]) {
			if (entry.final !== undefined) await this.#flushFinal(key, entry);
			else if (this.#clock.now() - entry.lastUpdateAt >= this.#intervalMs) await this.#updateRunning(entry);
		}
	}

	/** The daemon reports a silent (or resumed) turn: the running status text switches at once, outside the cadence. */
	async setStalled(threadRef: string, originKey: string, stalled: boolean): Promise<void> {
		const entry = this.#statuses.get(statusKey(threadRef, originKey));
		if (entry === undefined || entry.final !== undefined) return;
		entry.stalled = stalled;
		await entry.setup;
		if (entry.final !== undefined) return;
		if (entry.editInFlight !== undefined) {
			entry.pendingEdit = "immediate";
			return;
		}
		await this.#updateRunning(entry);
	}

	/**
	 * The daemon reports the turn's progress (tool calls, to-do list, steers, retries). It is stored at once (the next
	 * cadence update shows it); an extra update is coaxed out only when the cadence already allows one.
	 */
	async setProgress(threadRef: string, originKey: string, progress: TurnProgress): Promise<void> {
		const entry = this.#statuses.get(statusKey(threadRef, originKey));
		if (entry === undefined || entry.final !== undefined) return;
		entry.progress = progress;
		await entry.setup;
		if (entry.final !== undefined) return;
		if (entry.editInFlight !== undefined) {
			entry.pendingEdit ??= "progress";
			return;
		}
		if (this.#clock.now() - entry.lastUpdateAt < this.#intervalMs) return;
		await this.#updateRunning(entry);
	}

	/**
	 * Marks the turn finished: the status message is deleted (`delete`: the answer carries the footer) or becomes
	 * ✅/⚠️ (`update`), 👀 is removed, the result mark added. Retried by tick() under a rate limit. `fateOf` names what
	 * this delivery ends: a status whose lead row is still open and a message still waiting are left as they are.
	 */
	async finish(
		threadRef: string,
		originKey: string,
		outcome: FinalOutcome,
		action: "delete" | "update" = "update",
		fateOf?: FateOf,
	): Promise<void> {
		const key = statusKey(threadRef, originKey);
		const outcomeOf = (fate: RowFate | undefined): FinalOutcome =>
			fate === "cancelled" ? "cancelled" : fate === "closed" && outcome === "cancelled" ? "done" : outcome;
		const running = this.#running(key);
		const joined = [...(this.#joined.get(key) ?? [])];
		if (running.length > 0 || joined.length > 0) {
			const ended: StatusEntry[] = [];
			for (const entry of running) {
				const fate = fateOf?.(entry.leadRow);
				if (fate === "open") continue;
				entry.final = outcomeOf(fate);
				entry.finalAction = action;
				ended.push(entry);
			}
			for (const [rowId, message] of joined) {
				const fate = fateOf?.(rowId);
				if (fate === "open") continue;
				this.#unjoin(key, rowId);
				const final = outcomeOf(fate);
				const { channelId, messageId } = message.reaction;
				const turn = ended.findLast((entry) => entry.final === final);
				if (turn !== undefined) {
					turn.reactions.set(messageId, channelId);
					turn.setup = Promise.all([turn.setup, message.setup]).then(() => undefined);
					continue;
				}
				const alone = this.#endedEntry(message, rowId, final);
				this.#retiring.push({ key, entry: alone });
				ended.push(alone);
			}
			if (this.#running(key).length === 0) this.#started.delete(key);
			await Promise.all(ended.map((entry) => this.#flushFinal(key, entry)));
			return;
		}
		let entry = this.#statuses.get(key);
		if (entry === undefined) {
			const parsed = parseThreadRef(threadRef);
			if (parsed === undefined || fateOf?.(threadRef) === "open") return;
			// After a restart nothing is tracked; the thread root is where the first 👀 lives. A top-level turn (a slash
			// command typed in the channel) has no root message: `-` is no message id, so it gets no reaction.
			const { channel, threadTs: root } = parsed;
			const reaction = { channelId: channel, messageId: root };
			entry = this.#endedEntry({ channel, root, reaction, setup: Promise.resolve() }, threadRef, outcome);
			if (root === TOP_LEVEL_TS) entry.reactions.clear();
			this.#statuses.set(key, entry);
		}
		entry.final = outcomeOf(fateOf?.(entry.leadRow));
		entry.finalAction = action;
		await this.#flushFinal(key, entry);
	}

	/** An entry with no status message of its own: only its 👀 is left to swap for the mark. */
	#endedEntry(message: JoinedMessage, leadRow: string, final: FinalOutcome): StatusEntry {
		const now = this.#clock.now();
		return {
			channel: message.channel,
			root: message.root,
			statusChannel: undefined,
			statusId: undefined,
			startedAt: now,
			lastUpdateAt: now,
			reactions: new Map([[message.reaction.messageId, message.reaction.channelId]]),
			setup: message.setup,
			showStatus: false,
			leadRow,
			final,
			stalled: false,
			progress: undefined,
			finalAction: "update",
			statusDone: false,
			reactionsDone: false,
		};
	}

	/** `✅ 00:42 · 도구 6회` for a thread whose running status this answer replaces; none without a running status
	 * (monitor, post-restart), for a command thread, which never showed a `⏳` message, or beside another turn's. */
	footer(threadRef: string, originKey: string, outcome: "done" | "failed", fateOf?: FateOf): string | undefined {
		const ending = this.#running(statusKey(threadRef, originKey)).filter(
			(running) => running.showStatus && fateOf?.(running.leadRow) !== "open",
		);
		const entry = ending.find((candidate) => candidate.progress !== undefined) ?? ending[0];
		if (entry === undefined) return undefined;
		return formatFooter(outcome, this.#clock.now() - entry.startedAt, entry.progress?.tools ?? 0);
	}

	/** Whether a running (or finishing) status of `originKey` is tracked in the thread (`finishDeliveryStatus`'s `tracks`). */
	tracks(threadRef: string, originKey: string): boolean {
		const key = statusKey(threadRef, originKey);
		return this.#statuses.has(key) || this.#joined.has(key) || this.#retiring.some((r) => r.key === key);
	}

	/** Whether a turn of the thread goes on after a delivery with `fateOf`: its typing and title word stay too. */
	staysOpen(threadRef: string, originKey: string, fateOf: FateOf | undefined): boolean {
		if (fateOf === undefined) return false;
		const open = (rowId: string): boolean => fateOf(rowId) === "open";
		return this.#running(statusKey(threadRef, originKey)).some((entry) => open(entry.leadRow)) || open(threadRef);
	}

	#withCursors(run: (cursors: StatusCursors) => void): void {
		if (this.#persistence === undefined) return;
		try {
			run(this.#persistence.cursors);
		} catch (error) {
			this.#persistence.log.warn("status_cursor_failed", { error: errorText(error) });
		}
	}

	async #removeLeftover(cursorKey: string, leftover: { target: StatusTarget; busy: boolean }): Promise<void> {
		const persistence = this.#persistence;
		if (persistence === undefined || leftover.busy) return;
		leftover.busy = true;
		try {
			const result = await persistence.removeLeftover(leftover.target);
			if (result === "retry") return;
			this.#leftovers.delete(cursorKey);
			if (result === "done") this.#withCursors((cursors) => cursors.deleteCursor(cursorKey));
		} catch (error) {
			this.#leftovers.delete(cursorKey);
			persistence.log.warn("status_leftover_failed", { error: errorText(error) });
		} finally {
			leftover.busy = false;
		}
	}

	async #updateRunning(entry: StatusEntry): Promise<void> {
		if (entry.statusId === undefined || entry.final !== undefined || entry.editInFlight !== undefined) return;
		const run = (async () => {
			for (;;) {
				if (entry.final !== undefined || entry.statusId === undefined) {
					entry.pendingEdit = undefined;
					break;
				}
				const text = runningStatusText(entry.stalled, this.#clock.now() - entry.startedAt, entry.progress);
				if (text === entry.lastText) {
					entry.lastUpdateAt = this.#clock.now();
				} else {
					entry.lastUpdateAt = this.#clock.now(); // before the await: progress events during the edit send none
					let rateLimited = false;
					try {
						rateLimited = await this.#platform.edit(entry, text, false);
					} catch {
						entry.pendingEdit = undefined;
						break;
					}
					if (rateLimited) {
						entry.lastUpdateAt = entry.startedAt; // rate limited: resend next tick
						entry.pendingEdit = undefined;
						break;
					}
					entry.lastText = text;
				}
				const pending = entry.pendingEdit;
				entry.pendingEdit = undefined;
				if (entry.final !== undefined) break;
				if (pending === "immediate") continue;
				if (pending === "progress" && this.#clock.now() - entry.lastUpdateAt >= this.#intervalMs) continue;
				break;
			}
		})();
		entry.editInFlight = run.finally(() => {
			entry.editInFlight = undefined;
		});
		await entry.editInFlight;
	}

	async #flushFinal(key: string, entry: StatusEntry): Promise<void> {
		if (entry.finalInFlight !== undefined) return entry.finalInFlight;
		const run = (async () => {
			const outcome = entry.final;
			if (outcome === undefined) return;
			await entry.setup;
			while (entry.editInFlight !== undefined) await entry.editInFlight;
			if (!entry.statusDone) {
				if (entry.statusId === undefined) entry.statusDone = true;
				else if (entry.finalAction === "delete") {
					// Rate limited: tick() deletes again. Refused: the platform turns it into an update of the final label.
					if (!(await this.#platform.remove(entry)) && entry.finalAction === "delete") entry.statusDone = true;
				}
				if (!entry.statusDone && entry.finalAction === "update") {
					const text = `${FINAL_MARKS[outcome].label} · ${formatElapsed(this.#clock.now() - entry.startedAt)}`;
					if (!(await this.#platform.edit(entry, text, true))) entry.statusDone = true;
				}
				// A step Discord did not accept (refused, or the process is going down) keeps the key for the next start.
				if (entry.statusDone && entry.messageClosed === true)
					this.#withCursors((cursors) => cursors.deleteCursor(`${CURSOR_PREFIX}${key}\n${entry.statusId}`));
			}
			if (!entry.reactionsDone) {
				const mark = FINAL_MARKS[outcome].mark;
				let pending = false;
				for (const [messageId, channelId] of entry.reactions) {
					const target = { channelId, messageId };
					pending = (await this.#platform.removeEyes(target)) || pending;
					pending = (await this.#platform.addMark(target, mark)) || pending;
				}
				entry.reactionsDone = !pending;
			}
			if (entry.statusDone && entry.reactionsDone) {
				// A newer turn may already own the key; only our own entry leaves.
				if (this.#statuses.get(key) === entry) this.#statuses.delete(key);
				const retiring = this.#retiring.findIndex((r) => r.entry === entry);
				if (retiring >= 0) this.#retiring.splice(retiring, 1);
			}
		})();
		entry.finalInFlight = run.finally(() => {
			entry.finalInFlight = undefined;
		});
		await entry.finalInFlight;
	}
}
