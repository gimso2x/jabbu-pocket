import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { headTailReason } from "../core/mailbox-log-text";
import { redact } from "../redact";
import { COST_CAP_STOP_PREFIX } from "../turn/turn-cap";
import { writeOmpLastAnswer } from "./agy-last-answer";
import {
	hasWorkLeft,
	type OmpCommand,
	type OmpCompactResult,
	OmpDriverError,
	type OmpEntries,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpOpenResult,
	type OmpSessionDriver,
	type OmpState,
	type TodoPhase,
} from "./driver";
import { buildChildEnv } from "./env";
import { IdleVersion } from "./idle-version";
import type { RpcExit } from "./rpc-child";
import { OmpRpcClient, type PromptResultFrame, RpcCommandError, type RpcProtocolError } from "./rpc-client";
import { Channel, errorText, type Frame, isString, listOf } from "./rpc-frames";
import {
	buildRpcArgs,
	cachedAvailableModels,
	leafIdViaCursor,
	persistFreshRpcSession,
	type RpcOmpDriverOptions,
	runFailure,
	setRpcModel,
	stateOf,
} from "./rpc-helpers";
import { applySettlementTextRead } from "./rpc-settle";
import { ExtensionUiTap } from "./rpc-ui-tap";
import { checkOmpRuntime } from "./runtime-check";

export type { RpcOmpDriverOptions } from "./rpc-helpers";
/** Silence after a `prompt_result` with `sessionSettled:false` before the turn ends anyway (a normal end), unless omp has
 * work left: then it is judged again every such silence, up to `TAIL_HOLD_MAX_MS`. A wait without work (and every monitor
 * wait) so ends before `MONITOR_STALL_ABORT_MS` (20 min) and `STALL_NOTIFY_MS` (30 min); a held one may outlast them and
 * still raises no stall, since the mailbox does not judge stalls during the wait. */
export const TAIL_WAIT_MS = 15 * 60 * 1000;

/** Longest a wait or an idle child is kept for work omp still has, counted from the last event or activity. */
export const TAIL_HOLD_MAX_MS = 90 * 60 * 1000;

/** How old the last answered `get_state` may be when the silence cap is judged; older means omp stopped answering. */
export const TAIL_STATE_FRESH_MS = 2 * 60 * 1000;

/** How often the wait asks `get_state` whether the session settled, for an omp that sends no `session_settled`. */
export const TAIL_POLL_MS = 10_000;

/** How long an accepted abort waits for the turn's end before the child counts as wedged. */
const ABORT_END_GRACE_MS = 5_000;

/** Driver events (not omp's) around that wait: its silence is no stall (`checkStall`); the end comes before the final. */
export const TAIL_WAIT_START_EVENT = "tail_wait_start";
export const TAIL_WAIT_END_EVENT = "tail_wait_end";

/**
 * Session-only omp events jabbu reads: `auto_retry_end` (an over-delay retry ends with `finalError` and no
 * `auto_retry_start`), the two `auto_compaction_*`, `todo_updated` (live task-list commits outside the `todo` tool),
 * and `notice` (omp's own spend warning).
 */
const FORWARDED_SESSION_EVENTS: ReadonlySet<string> = new Set(
	"auto_retry_start auto_retry_end retry_fallback_applied auto_compaction_start auto_compaction_end todo_updated notice".split(
		" ",
	),
);

const BLANK_EXIT: RpcExit = {
	code: null,
	signal: null,
	stderr: "",
	uptimeMs: 0,
	readBytes: 0,
	maxFrame: 0,
	sinceLastMs: 0,
};

function toDriverError(error: unknown): unknown {
	if (!(error instanceof RpcCommandError)) return error;
	const code = error.code === "unknown_since" ? "unknown_since" : "rpc_error";
	return new OmpDriverError(code, error.message, { rpcCode: error.code, cause: error });
}

/** One more promise step than the bare request: which of an answer and the event right behind it is seen first hangs on it. */
const readState = async (client: OmpRpcClient): Promise<OmpState> => stateOf(await client.getState());

/** One child. The driver keeps the last one until the next starts: what a final still being read asks of it stays true. */
interface Life {
	readonly client: OmpRpcClient;
	readonly tap: ExtensionUiTap;
	/** Commands go to an `open` one; of a `closed` one (being stopped) only the exit is still heard. */
	phase: "starting" | "open" | "closed";
	/** It was stopped to the end: it has no pid anymore, and nothing of it is heard. */
	gone: boolean;
	/** Its exit was reported: a final read that fails then is a dead session, not a slow one. */
	exited: boolean;
	/** Set when the stream broke the RPC protocol; a settlement read then fails at once instead of waiting. */
	broken?: string;
	/** The real exit of a broken child seen while a final was still being read: the report to send instead of a blank one. */
	heldExit?: RpcExit;
}

/** What ends a turn: omp's `prompt_result`, or the end of its tail wait. */
type TurnEnd = Pick<PromptResultFrame, "status" | "error">;

/** The wait for a session that was not settled when the turn's `prompt_result(completed)` came. */
interface Tail {
	readonly life: Life;
	/** The start event went out, so the end event must follow. */
	announced: boolean;
	silence?: NodeJS.Timeout;
	poll?: NodeJS.Timeout;
	/** The last event, or the last time an open question or host tool was seen: the hold cap counts from here. */
	quietSince: number;
	/** Events seen so far: a `get_state` answer that crossed one is out of date. */
	events: number;
	/** The last answered `get_state` and when. */
	read?: { at: number; workLeft: boolean };
}

/** The admitted prompt; there is at most one, and none is admitted while it is there. */
interface Turn {
	readonly opRef: string;
	/**
	 * `running` until its end comes, `reading` while its final text is read (a steer in that window would start a run no
	 * turn owns). `over`: its final went out or never will; only a tail wait still keeps it.
	 */
	stage: "running" | "reading" | "over";
	tail?: Tail | undefined;
}

export class RpcOmpDriver implements OmpSessionDriver {
	readonly #options: RpcOmpDriverOptions;
	#life: Life | undefined;
	#turn: Turn | undefined;
	/**
	 * What to do with the turn of a prompt not admitted yet, held so onFinal never precedes `prompt()`. There only while
	 * a prompt is in flight: a late frame after a rejection is dropped.
	 */
	#early: Map<string, (turn: Turn) => void> | undefined;
	/** Accepted aborts waiting for the turn's end: told true once it came, false when the child went first. */
	readonly #aborting = new Set<(ended: boolean) => void>();
	/** A start() in flight: stop() awaits it, and a second start() refuses while it runs. */
	#starting: Promise<void> | undefined;
	#stopping = false;
	/** The stop() in flight: a re-entering stop() awaits it instead of returning. */
	#stopPromise: Promise<void> | undefined;
	#adopted = false;
	/** True after a fresh `openSession()` (`resumed: false`) until materialized on disk or replaced. */
	#freshUnpersisted = false;
	/** Last leafId this driver saw from a `leafId()` read; seed for the delta read in `leafIdViaCursor`. */
	readonly #leafCursor: { since?: string } = {};
	#compacting: Promise<OmpCompactResult> | undefined;
	readonly #idle = new IdleVersion();
	readonly #finals = new Channel<OmpFinal>();
	readonly #events = new Channel<OmpEvent>();
	readonly #exits = new Channel<OmpExitInfo>();
	readonly onFinal = this.#finals.on;
	readonly onEvent = this.#events.on;
	readonly onExit = this.#exits.on;

	constructor(options: RpcOmpDriverOptions) {
		this.#options = options;
	}

	/** Pid of the live child (for leftover-process checks); undefined when not running. */
	get pid(): number | undefined {
		return this.#life?.gone ? undefined : this.#life?.client.pid;
	}

	/** The child commands go to. */
	get #client(): OmpRpcClient | undefined {
		return this.#life?.phase === "open" ? this.#life.client : undefined;
	}

	/** The last start took over a child that was already up (`claimStandby`) instead of starting one. */
	get adopted(): boolean {
		return this.#adopted;
	}

	async start(): Promise<void> {
		if (this.#client || this.#starting) throw new OmpDriverError("already_started", "driver already started");
		this.#stopping = false;
		this.#starting = this.#startInner();
		await this.#starting.finally(() => (this.#starting = undefined));
	}

	async #startInner(): Promise<void> {
		const options = this.#options;
		const env = buildChildEnv(options.env, options.baseEnv);
		const problem = await checkOmpRuntime(options.ompExecutable, env);
		if (problem) throw new OmpDriverError(problem.code, problem.message);
		for (const dir of [options.cwd, options.sessionDir]) mkdirSync(resolve(dir), { recursive: true });
		// omp builds the `ask` tool only for a UI session; a child whose dialogs reach the owner runs `rpc-ui`.
		const dialogs = options.answerDialog !== undefined;

		// No `#stopping = false` here: start() cleared it, and a stop() issued during the runtime check above must survive.
		// No await from here to `onExit`: a claimed child that dies in between would go unnoticed.
		const claimed = options.claimStandby?.();
		this.#adopted = claimed !== undefined;
		const { ompExecutable: executable, cwd, spawn } = options;
		const client = claimed ?? new OmpRpcClient({ executable, args: buildRpcArgs(options, dialogs), cwd, env, spawn });
		const life = this.#adopt(client);
		try {
			if (claimed === undefined) await client.start();
			else if (claimed.exitError !== undefined) throw claimed.exitError;
			await client.registerHostTools(options.hostTools ?? []);
		} catch (error) {
			await client.stop();
			life.phase = "closed";
			life.gone = true;
			throw toDriverError(error);
		}
		if (this.#stopping) {
			// stop() was called during start: tear the child down instead of publishing it.
			life.phase = "closed";
			life.gone = true;
			await client.stop();
			return;
		}
		life.phase = "open";
		// `ask` is a dialog only when someone answers it; else explicit false, so a default change cannot enable one.
		this.#write(client, {
			type: "set_ask_dialog",
			id: `jabbu-ask-dialog-${dialogs ? "on" : "off"}`,
			enabled: dialogs,
		});
	}

	/** Makes `client` this driver's child and listens to it. */
	#adopt(client: OmpRpcClient): Life {
		const { log, answerDialog, onExtensionError } = this.#options;
		const tap = new ExtensionUiTap(
			(event) => this.#emit(event),
			(frame) => this.#write(client, frame),
			answerDialog,
			(id, output) => this.#onLocalCommand(id, output),
		);
		const life: Life = { client, tap, phase: "starting", gone: false, exited: false };
		this.#life = life;
		const current = () => (this.#life?.client === client && !this.#life.gone ? this.#life : undefined);
		client.observe({
			onExtensionError,
			// A stdout line that is not one JSON object is skipped by the client; it is only logged.
			onUnreadable: (line) => {
				const prompts = this.#turn?.stage === "running" ? 1 : 0;
				if (current()) log?.warn("omp_stream_unreadable", { line: line.slice(0, 120), prompts });
			},
			onMalformedToolCall: (frame) => {
				if (current()) log?.warn("omp_tool_call_malformed", { frame });
			},
		});
		client.onExit((exit) => {
			tap.close();
			const mine = current();
			if (mine === undefined || mine.exited) return;
			this.#releaseAborts(false);
			this.#endTail();
			if (mine.broken !== undefined && this.#turn?.stage === "reading") mine.heldExit = exit;
			else this.#emitExit(mine, exit);
		});
		/** What a child being stopped still says is not heard, its exit aside. */
		const whileUp =
			<T>(hear: (value: T) => void) =>
			(value: T): void => {
				if (life.phase !== "closed") hear(value);
			};
		client.onFrame(whileUp((frame) => tap.frame(frame)));
		client.onEvent(whileUp((event) => this.#emit(event)));
		// Session events also include the agent events `onEvent` delivers, so only the session-only types pass.
		client.onSessionEvent(
			whileUp((event) => {
				if (
					event.type === "goal_updated" ||
					event.type === "loop_updated" ||
					event.type === "advisor_reviewing_changed" ||
					event.type === "paused_changed"
				)
					this.#idle.note(event);
				if (FORWARDED_SESSION_EVENTS.has(event.type)) this.#emit(event);
				this.#onTailEvent(event);
			}),
		);
		client.onPromptResult(whileUp((frame) => this.#onPromptResult(frame)));
		client.onProtocolError(whileUp((error) => this.#onProtocolError(life, error)));
		return life;
	}

	#emit(event: OmpEvent): void {
		this.#idle.note(event);
		this.#events.emit(event);
	}

	/** One frame to the child outside request tracking (dialog answers, `set_ask_dialog`). */
	#write(client: OmpRpcClient, frame: Frame): void {
		try {
			client.write(frame);
		} catch {
			// the child is gone; its exit is reported through onExit
		}
	}

	#emitExit(life: Life, exit: RpcExit): void {
		life.exited = true;
		// A listener may stop the driver: the ones after it hear of an expected exit.
		for (const listener of this.#exits.listeners) listener({ ...exit, expected: this.#stopping });
	}

	#emitFinal(final: OmpFinal): void {
		writeOmpLastAnswer(this.#options, final); // durable before emit: every final path goes through here
		this.#finals.emit(final);
	}

	/**
	 * The stream broke the RPC protocol (a bad `rpc_chunk` sequence) and the client is stopping the child: the running
	 * prompt can no longer get a result, so it ends now with an error final and the next message starts a fresh one.
	 */
	#onProtocolError(life: Life, { message }: RpcProtocolError): void {
		const error = `omp stream broken: ${message}`;
		life.broken = error;
		this.#endTail();
		const turn = this.#turn;
		const running = turn?.stage === "running";
		this.#options.log?.warn("omp_stream_protocol_error", { error: message, prompts: running ? 1 : 0 });
		this.#early?.clear();
		this.#releaseAborts(false);
		if (turn?.stage === "reading") {
			this.#stopQuietly();
			return;
		}
		if (running) {
			this.#retire(turn);
			this.#emitFinal({ opRef: turn.opRef, status: "error", text: "", error });
		}
		this.#stopBrokenChild();
	}

	#stopQuietly(): void {
		void this.stop().catch((e: unknown) => this.#options.log?.warn("omp_stop_failed", { error: String(e) }));
	}

	/**
	 * Tears down a wedged or protocol-broken child and notifies exit listeners so Mailbox detaches before draining.
	 * A child still alive is reported at once with blank figures; its real exit is logged when it comes.
	 */
	#stopBrokenChild(): void {
		const life = this.#life;
		this.#stopQuietly();
		if (life === undefined || life.exited) return;
		// The listeners have detached by the time the child ends, so the driver writes that report itself.
		if (life.heldExit === undefined)
			life.client.onExit(({ stderr, ...figures }) =>
				this.#options.log?.warn("omp_exit", {
					...figures,
					expected: true,
					...(stderr === "" ? {} : { stderr: headTailReason(redact(stderr)) }),
				}),
			);
		this.#emitExit(life, life.heldExit ?? BLANK_EXIT);
	}

	/** `act` on the running turn `opRef` now, or on admission when `prompt()` has not resolved yet. */
	#onTurn(opRef: string, act: (turn: Turn) => void): void {
		const turn = this.#turn;
		if (turn?.opRef === opRef && turn.stage === "running") act(turn);
		else this.#early?.set(opRef, act);
	}

	#onPromptResult(frame: PromptResultFrame): void {
		const { id: opRef, status, sessionSettled } = frame;
		if (opRef === undefined) return;
		// An abort waiting for the end takes a completed turn as that end, settled or not.
		const unsettled = status === "completed" && sessionSettled === false && this.#aborting.size === 0;
		if (!unsettled || this.#turn?.tail !== undefined) {
			this.#endTurn(opRef, frame);
			return;
		}
		if (this.#early !== undefined) this.#options.log?.warn("prompt_result_unadmitted", { opRef });
		this.#onTurn(opRef, (turn) => this.#startTail(turn));
	}

	/**
	 * A prompt omp ran as a local slash command: no `prompt_result` will come, so it ends here, completed with the
	 * command's output. The last assistant text is not read — it is the previous turn's answer.
	 */
	#onLocalCommand(opRef: string, text: string): void {
		this.#onTurn(opRef, (turn) => {
			this.#retire(turn);
			this.#deliver({ opRef, status: "completed", text });
		});
	}

	/** The final of `opRef` now, or on admission; its tail wait is over. */
	#endTurn(opRef: string, end: TurnEnd): void {
		if (this.#turn?.opRef === opRef) this.#endTail();
		this.#onTurn(opRef, (turn) => void this.#finish(turn, end));
	}

	/** No end of `turn` counts anymore; a tail wait still running keeps it, and so the next prompt out, until it ends. */
	#retire(turn: Turn): void {
		turn.stage = "over";
		if (this.#turn === turn && turn.tail === undefined) this.#turn = undefined;
	}

	async #finish(turn: Turn, { status, error }: TurnEnd): Promise<void> {
		const { opRef } = turn;
		const client = this.#client;
		const { log, settlementRetryDelaysMs: retryDelaysMs, settlementWait: wait } = this.#options;
		const errorMessage =
			error === undefined
				? undefined
				: error.code === "cost_cap" && !error.message.startsWith(COST_CAP_STOP_PREFIX)
					? `${COST_CAP_STOP_PREFIX}${error.message}`
					: error.message;
		const final: OmpFinal = { opRef, status, text: "", ...(errorMessage !== undefined && { error: errorMessage }) };
		turn.stage = "reading";
		let fatal = false;
		if (status === "completed" && client !== undefined) {
			try {
				fatal = await applySettlementTextRead(final, {
					opRef,
					readText: client.getLastAssistantText,
					// Of the child there is now: a restart during a retry wait has already replaced the one that was read.
					protocolError: () => this.#life?.broken,
					isExited: () => this.#life?.exited === true,
					isStopped: () => this.#stopping || this.#client !== client,
					retryDelaysMs,
					wait,
					log,
				});
			} catch (failure) {
				Object.assign(final, { status: "error", text: "", error: errorText(failure) });
			}
		}
		this.#retire(turn);
		this.#deliver(final, fatal);
	}

	#deliver(final: OmpFinal, fatal = false): void {
		const deliver = () => {
			this.#emitFinal(final);
			if (fatal) this.#stopBrokenChild();
		};
		// The aborting caller settles the turn itself once `abort` resolves: it goes first, as when the end came later.
		if (this.#releaseAborts(true)) setImmediate(deliver);
		else deliver();
	}

	/**
	 * Keeps the turn open after `prompt_result(completed, sessionSettled:false)` until the session settles. While the
	 * caller of `prompt()` does not hold the turn yet, the wait runs but its start event goes out a macrotask later (an
	 * event about a turn it does not know is dropped). A wait over by then sends neither.
	 */
	#startTail(turn: Turn): void {
		const life = this.#life;
		if (life?.phase !== "open") return;
		const { opRef } = turn;
		const tail: Tail = { life, announced: false, quietSince: this.#now(), events: 0 };
		turn.tail = tail;
		this.#options.log?.info("tail_wait_start", { opRef });
		const announce = (): void => {
			if (turn.tail !== tail) return;
			tail.announced = true;
			this.#emit({ type: TAIL_WAIT_START_EVENT, opRef });
		};
		if (this.#early !== undefined) setImmediate(announce);
		else announce();
		this.#armSilence(turn, tail);
		this.#armPoll(turn, tail);
	}

	#now(): number {
		return (this.#options.now ?? Date.now)();
	}

	/** What the child waits for this process to answer, as the log event that says so; undefined for nothing. */
	#holdOpen({ tap, client }: Life): string | undefined {
		if (tap.open) return "tail_wait_dialog_open";
		return client.hasActiveToolCall ? "tail_wait_host_tool_open" : undefined;
	}

	/** Judges the wait after `tailWaitMs` of silence, or when the hold cap is reached if that comes first. */
	#armSilence(turn: Turn, tail: Tail): void {
		const { tailWaitMs = TAIL_WAIT_MS, tailHold = true, log } = this.#options;
		const { opRef } = turn;
		clearTimeout(tail.silence);
		const holdLeftMs = tail.quietSince + TAIL_HOLD_MAX_MS - this.#now();
		tail.silence = setTimeout(
			() => {
				if (turn.tail !== tail) return;
				const open = this.#holdOpen(tail.life);
				if (open !== undefined) {
					log?.info(open, { opRef });
					tail.quietSince = this.#now();
					this.#armSilence(turn, tail);
					return;
				}
				const silentMs = this.#now() - tail.quietSince;
				// By the last state the poll read; one too old means omp stopped answering, so nothing is known to be left.
				const { workLeft = false, at = 0 } = tail.read ?? {};
				const held = tailHold && workLeft && this.#now() - at <= TAIL_STATE_FRESH_MS;
				if (held && silentMs < TAIL_HOLD_MAX_MS) {
					log?.info("tail_wait_pending", { opRef, silentMs });
					this.#armSilence(turn, tail);
					return;
				}
				log?.warn("tail_wait_timeout", { opRef, silentMs });
				this.#endTurn(opRef, { status: "completed" });
			},
			Math.min(tailWaitMs, Math.max(holdLeftMs, 0)),
		);
	}

	#armPoll(turn: Turn, tail: Tail): void {
		const { tailPollMs = TAIL_POLL_MS, log } = this.#options;
		const { opRef } = turn;
		const { life } = tail;
		const isOver = () => turn.tail !== tail || this.#stopping || this.#client !== life.client;
		tail.poll = setTimeout(async () => {
			if (isOver()) return;
			if (this.#holdOpen(life) !== undefined) tail.quietSince = this.#now();
			const { events } = tail;
			try {
				const state = await readState(life.client);
				if (isOver()) return;
				if (tail.events === events) {
					if (state.settled && state.queuedMessageCount === 0) {
						log?.info("tail_wait_settled", { opRef, by: "get_state" });
						this.#endTurn(opRef, { status: "completed" });
						return;
					}
					tail.read = { at: this.#now(), workLeft: hasWorkLeft(state) };
				}
			} catch (error) {
				log?.warn("tail_poll_failed", { opRef, error: String(error) });
			}
			if (turn.tail === tail) this.#armPoll(turn, tail);
		}, tailPollMs);
	}

	/** Any event breaks the silence; a settled session or a failed late run ends the wait. */
	#onTailEvent(event: OmpEvent): void {
		const turn = this.#turn;
		if (turn?.tail === undefined) return;
		const { opRef, tail } = turn;
		const failure = event.type === "agent_end" ? runFailure(event.messages) : undefined;
		if (event.type === "session_settled") {
			this.#options.log?.info("tail_wait_settled", { opRef, by: "session_settled" });
			this.#endTurn(opRef, { status: "completed" });
		} else if (failure !== undefined) {
			this.#options.log?.warn("tail_run_failed", { opRef, status: failure.status });
			this.#endTurn(opRef, failure);
		} else {
			tail.events += 1;
			tail.quietSince = this.#now();
			this.#armSilence(turn, tail);
		}
	}

	/** Ends the tail wait and returns the turn it was for. */
	#endTail(): Turn | undefined {
		const turn = this.#turn;
		const tail = turn?.tail;
		if (turn === undefined || tail === undefined) return undefined;
		turn.tail = undefined;
		if (turn.stage === "over") this.#turn = undefined;
		clearTimeout(tail.silence);
		clearTimeout(tail.poll);
		if (tail.announced) this.#emit({ type: TAIL_WAIT_END_EVENT, opRef: turn.opRef });
		return turn;
	}

	/** Tells the accepted aborts whether the turn ended; returns whether one was waiting. */
	#releaseAborts(ended: boolean): boolean {
		const waiting = [...this.#aborting];
		for (const settle of waiting) settle(ended);
		return waiting.length > 0;
	}

	async #call<T>(run: (client: OmpRpcClient) => Promise<T>): Promise<T> {
		const client = this.#client;
		if (client === undefined) throw new OmpDriverError("not_started", "driver not started");
		try {
			return await run(client);
		} catch (error) {
			throw toDriverError(error);
		}
	}

	async prompt(text: string): Promise<string> {
		// One turn at a time (ACP driver, fake). Admission alone is not the turn: an admitted turn still runs until its
		// final (or tail wait) ends.
		if (this.#early || this.#turn) throw new OmpDriverError("rpc_error", "a turn is already running");
		const early = new Map<string, (turn: Turn) => void>();
		this.#early = early;
		this.#life?.tap.beginPrompt();
		try {
			const opRef = await this.#call((client) => client.prompt(text));
			const turn: Turn = { opRef, stage: "running" };
			this.#turn = turn;
			early.get(opRef)?.(turn);
			return opRef;
		} finally {
			this.#life?.tap.endPrompt();
			this.#early = undefined;
		}
	}

	steer = async (text: string): Promise<void> => {
		if (this.#turn?.stage === "reading") throw new OmpDriverError("rpc_error", "steer rejected: final pending");
		await this.#call((client) => client.steer(text));
	};

	abort = (): Promise<void> => this.#abortWith((client) => client.abort());

	/** The withdrawn queue is dropped: those messages are ledger rows of the stopped turn, settled with it. */
	abortAndClearQueue = (): Promise<void> => this.#abortWith((client) => client.abortAndRestoreQueue());

	async #abortWith(command: (client: OmpRpcClient) => Promise<unknown>): Promise<void> {
		this.#dropTail();
		await this.#call(command);
		await this.#awaitAbortedEnd();
	}

	/** An abort ends a tail wait at once and without a final: no `prompt_result` would come for it. */
	#dropTail(): void {
		const turn = this.#endTail();
		if (turn !== undefined) this.#retire(turn);
	}

	/**
	 * An accepted abort must still end the turn (`prompt_result`): until then no further prompt is taken. Throws when
	 * that does not come, so the caller stops the child.
	 */
	async #awaitAbortedEnd(): Promise<void> {
		// A result that raced the abort may have started a tail wait: the abort ends that too.
		this.#dropTail();
		if (this.#turn === undefined) return;
		if (this.#life?.exited || this.#stopping || !(await this.#turnEnded()))
			throw new OmpDriverError("request_timeout", "omp accepted the abort but the turn did not end");
	}

	/** `true` once the turn ended; `false` when the grace passed or the child went first. */
	#turnEnded(): Promise<boolean> {
		const { promise, resolve: tell } = Promise.withResolvers<boolean>();
		const settle = (ended: boolean): void => {
			clearTimeout(timer);
			this.#aborting.delete(settle);
			tell(ended);
		};
		const timer = setTimeout(settle, this.#options.abortGraceMs ?? ABORT_END_GRACE_MS, false);
		this.#aborting.add(settle);
		return promise;
	}

	async #resetSession(run: (client: OmpRpcClient) => Promise<{ cancelled: boolean }>): Promise<{ cancelled: boolean }> {
		const result = await this.#call(run);
		if (!result.cancelled) this.#freshUnpersisted = false;
		return result;
	}

	newSession = () => this.#resetSession((client) => client.newSession());
	switchSession = (file: string) => this.#resetSession((client) => client.switchSession(resolve(file)));

	async openSession(): Promise<OmpOpenResult> {
		const opened = await this.#call((client) => client.openSession(resolve(this.#options.sessionDir)));
		this.#freshUnpersisted = !opened.resumed;
		return { resumed: opened.resumed, sessionId: opened.sessionId };
	}

	async ensureSessionOnDisk(): Promise<string | undefined> {
		if (!this.#freshUnpersisted) return undefined;
		this.#freshUnpersisted = false;
		const file = await this.#call(persistFreshRpcSession);
		if (file !== undefined) this.#leafCursor.since = undefined;
		return file;
	}

	/** Stamped with the activity count of before the read: a goal/dialog arriving during it shows in the next sample. */
	state = async (): Promise<OmpState> => {
		const idleVersion = this.#idle.value;
		return { ...stateOf(await this.#call((client) => client.getState())), idleVersion };
	};

	availableModels = (): Promise<string[]> =>
		cachedAvailableModels(this.#options, () => this.#call((client) => client.getAvailableModels()));

	setModel = (model: string): Promise<string> => this.#call((client) => setRpcModel(client, model, this.#options));

	/** omp 19.1+ lists the selectors (with `auto`) in `get_state`; older omp only through its separate query. */
	thinkingLevels = async (): Promise<string[]> => {
		const { thinkingLevels } = await this.#call((client) => client.getState());
		if (listOf(isString)(thinkingLevels)) return thinkingLevels as string[];
		return this.#call((client) => client.getAvailableThinkingLevels());
	};

	availableCommands = (): Promise<OmpCommand[]> => this.#call((client) => client.getAvailableCommands());

	setThinking = (level: string): Promise<void> => this.#call((client) => client.setThinkingLevel(level));

	setTodos = async (phases: TodoPhase[]): Promise<void> => {
		await this.#call((client) => client.setTodos(phases));
	};

	/** Concurrent calls share the one in flight. */
	compact = (instructions?: string): Promise<OmpCompactResult> => {
		if (this.#compacting) return this.#compacting;
		const run = this.#call((client) => client.compact(instructions)).finally(() => {
			if (this.#compacting === run) this.#compacting = undefined;
		});
		this.#compacting = run;
		return run;
	};

	// mailbox.ts reads the cursor per message/per steer; keep it a delta read on older omp and bounded to 1 entry on
	// omp 19.9.2+ (`limit: 1`), so a cold start or `unknown_since` fallback never pulls a >64 MiB session.
	leafId = (): Promise<string | null> =>
		leafIdViaCursor((since) => this.#call((client) => client.getEntries(since, { limit: 1 })), this.#leafCursor);

	entriesSince = (since?: string): Promise<OmpEntries> => this.#call((client) => client.getEntries(since));

	/** Ends the child. Single-flighted: a re-entering stop() awaits the in-flight one instead of returning while it runs. */
	stop(): Promise<void> {
		this.#stopPromise ??= this.#stopInner().finally(() => (this.#stopPromise = undefined));
		return this.#stopPromise;
	}

	async #stopInner(): Promise<void> {
		this.#stopping = true;
		this.#freshUnpersisted = false;
		this.#compacting = undefined;
		this.#releaseAborts(false);
		await this.#starting?.catch(() => undefined);
		const life = this.#life;
		if (life?.phase !== "open") return;
		life.phase = "closed";
		try {
			this.#endTail();
			await life.client.stop();
		} finally {
			if (this.#turn?.stage === "running") this.#retire(this.#turn);
			this.#early?.clear();
			if (this.#life?.client === life.client) this.#life.gone = true;
		}
	}
}
