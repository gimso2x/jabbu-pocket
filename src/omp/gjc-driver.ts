// Gajae Code (`gjc`) conversation boundary per origin: a durable SDK session bound through the shared broker, driven over
// one resident `gjc sdk serve --stdio` relay. Prompting on the relay makes this connection own the turn, so the host
// streams that turn's frames only to it. Turn frames are decoded into the omp event shapes the mailbox already reads.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { AgyEntryLog } from "./agy-entries";
import {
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
import { GjcBinding, type GjcBindingOptions } from "./gjc-binding";
import { GjcRelayLink, recordOf } from "./gjc-relay";

export interface GjcDriverOptions extends Omit<GjcBindingOptions, "warn"> {
	/** Safety floors and persona text: gjc has no append-system-prompt flag, so a session's first prompt carries it. */
	systemPrompt?: string;
	/** Ends the session host when the driver stops (default true); the next open resumes the session. */
	terminateHostOnStop?: boolean;
	onStop?: () => void;
	/** How long an `abort` waits for the host to end the turn before the turn is settled as aborted (default 5 s). */
	abortGraceMs?: number;
	requestTimeoutMs?: number;
	log?: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

interface Turn {
	opRef: string;
	commandId?: string;
	turnId?: string;
	text: string;
	steers: number;
}

// gjc >= 0.17.5 sends each lifecycle frame twice: top level (decoded here) and a ring-sequenced `event` mirror (dropped).
const MIRRORED = new Set(["agent_start", "agent_end", "agent_failed", "activity", "bash_folded"]);
const PROVIDER = "gjc";

function assistantText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const part = recordOf(block);
			return part !== undefined && (part.type === undefined || part.type === "text") && typeof part.text === "string"
				? part.text
				: "";
		})
		.join("");
}

export class GjcDriver implements OmpSessionDriver {
	readonly #options: GjcDriverOptions;
	readonly #binding: GjcBinding;
	readonly #entries = new AgyEntryLog();
	readonly #finals = new Set<(final: OmpFinal) => void>();
	readonly #events = new Set<(event: OmpEvent) => void>();
	readonly #exits = new Set<(info: OmpExitInfo) => void>();
	#started = false;
	#stopping = false;
	#link: GjcRelayLink | undefined;
	#seq = 0;
	#turn: Turn | undefined;
	#lastAssistant = "";
	#model: string | undefined;

	constructor(options: GjcDriverOptions) {
		this.#options = options;
		this.#binding = new GjcBinding({
			...options,
			...(options.log === undefined ? {} : { warn: (event, fields) => options.log?.warn(event, fields) }),
		});
		this.#model = options.preset;
	}

	async start(): Promise<void> {
		if (this.#started) throw new OmpDriverError("already_started", "driver already started");
		for (const dir of [this.#options.cwd, this.#options.sessionDir]) mkdirSync(resolve(dir), { recursive: true });
		this.#started = true;
		await this.#binding.bind();
	}

	// --- session binding -------------------------------------------------------------------------------------

	async openSession(): Promise<OmpOpenResult> {
		this.#requireStarted();
		this.#closeRelay();
		const { resumed } = await this.#binding.bind();
		return { resumed, sessionId: this.#binding.pointer?.sessionId ?? "" };
	}

	async newSession(): Promise<{ cancelled: boolean }> {
		this.#requireStarted();
		this.#closeRelay();
		this.#entries.clear();
		await this.#binding.fresh();
		return { cancelled: false };
	}

	async switchSession(sessionFile: string): Promise<{ cancelled: boolean; resumed: boolean }> {
		this.#requireStarted();
		this.#closeRelay();
		return { cancelled: false, resumed: await this.#binding.switchTo(sessionFile) };
	}

	// --- relay -----------------------------------------------------------------------------------------------

	/** The relay of the bound session, opened on first use. */
	#linkFor(): GjcRelayLink {
		if (this.#link !== undefined) return this.#link;
		const sessionId = this.#binding.pointer?.sessionId;
		if (sessionId === undefined) throw new OmpDriverError("not_started", "no gjc session is bound");
		const link: GjcRelayLink = new GjcRelayLink(
			this.#options.broker.spawnRelay(sessionId),
			{
				onFrame: (frame) => this.#onTurnFrame(frame),
				onExit: (code) => {
					if (this.#link === link) this.#link = undefined;
					this.#finish("error", "gjc relay exited mid-turn");
					if (!this.#stopping) for (const listener of this.#exits) listener({ code, expected: false, stderr: "" });
				},
			},
			this.#options.requestTimeoutMs,
		);
		this.#link = link;
		return link;
	}

	#request(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
		return this.#linkFor().request("control_request", name, input);
	}

	#closeRelay(): void {
		const link = this.#link;
		this.#link = undefined;
		link?.close();
	}

	// --- turn frames -----------------------------------------------------------------------------------------

	/** The turn owns a frame when no id contradicts it; the first correlated frame names the turn's ids. */
	#ownsFrame(turn: Turn, frame: Record<string, unknown>): boolean {
		const commandId = typeof frame.commandId === "string" ? frame.commandId : undefined;
		const turnId = typeof frame.turnId === "string" ? frame.turnId : undefined;
		if (commandId === undefined && turnId === undefined) return false;
		if (turn.commandId === undefined && turn.turnId === undefined) {
			if (commandId !== undefined) turn.commandId = commandId;
			if (turnId !== undefined) turn.turnId = turnId;
			return true;
		}
		if (commandId !== undefined && turn.commandId !== undefined && commandId !== turn.commandId) return false;
		if (turnId !== undefined && turn.turnId !== undefined && turnId !== turn.turnId) return false;
		return true;
	}

	#onTurnFrame(frame: Record<string, unknown>): void {
		const turn = this.#turn;
		if (turn === undefined || !this.#ownsFrame(turn, frame)) return;
		const type = String(frame.type);
		if (type === "agent_start") {
			this.#emit({ type: "agent_start" });
			return;
		}
		if (type === "agent_end") {
			this.#finish("completed");
			return;
		}
		if (type === "agent_failed") {
			const error = recordOf(frame.error);
			this.#finish("error", String(error?.message ?? frame.message ?? "gjc turn failed"));
			return;
		}
		if (type !== "event" || typeof frame.kind !== "string" || MIRRORED.has(frame.kind)) return;
		const wrapper = recordOf(frame.payload) ?? {};
		const event = recordOf(wrapper.event) ?? wrapper;
		this.#emit({ ...event, type: frame.kind });
		if (frame.kind !== "message_end") return;
		const message = recordOf(event.message);
		if (message?.role !== "assistant") return;
		const text = assistantText(message.content);
		this.#lastAssistant = text;
		this.#entries.push({
			id: `gj-${++this.#seq}`,
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text }], provider: PROVIDER },
		});
	}

	#finish(status: OmpFinal["status"], error?: string): void {
		const turn = this.#turn;
		if (turn === undefined) return;
		this.#turn = undefined;
		const final: OmpFinal = {
			opRef: turn.opRef,
			status,
			text: status === "completed" ? this.#lastAssistant : "",
			...(error === undefined ? {} : { error }),
		};
		for (const listener of this.#finals) listener(final);
	}

	#emit(event: OmpEvent): void {
		for (const listener of this.#events) listener(event);
	}

	// --- OmpSessionDriver ------------------------------------------------------------------------------------

	async prompt(text: string): Promise<string> {
		this.#requireStarted();
		if (this.#turn !== undefined) throw new OmpDriverError("rpc_error", "a turn is already running");
		if (this.#binding.pointer === undefined) await this.#binding.bind();
		const pointer = this.#binding.pointer;
		if (pointer === undefined) throw new OmpDriverError("not_started", "no gjc session is bound");
		const opRef = `jb-${Date.now().toString(36)}-${++this.#seq}`;
		const turn: Turn = { opRef, text, steers: 0 };
		this.#turn = turn;
		this.#lastAssistant = "";
		const preamble = pointer.primed ? undefined : this.#options.systemPrompt;
		const sent = preamble === undefined || preamble === "" ? text : `${preamble}\n\n${text}`;
		this.#entries.push({ id: `gj-${++this.#seq}`, type: "message", message: { role: "user", content: text } });
		try {
			const receipt = await this.#request("turn.prompt", { text: sent, clientRef: opRef });
			const accepted = recordOf(receipt.receipt) ?? receipt;
			if (typeof accepted.commandId === "string") turn.commandId = accepted.commandId;
			if (typeof accepted.turnId === "string") turn.turnId = accepted.turnId;
			this.#binding.markPrimed();
		} catch (error) {
			if (this.#turn === turn) this.#turn = undefined;
			throw error;
		}
		return opRef;
	}

	async steer(text: string): Promise<void> {
		this.#requireStarted();
		const turn = this.#turn;
		if (turn === undefined) throw new OmpDriverError("rpc_error", "no turn is running to steer");
		turn.steers += 1;
		await this.#request("turn.steer", { text, clientRef: `${turn.opRef}-s${turn.steers}` });
	}

	/** `turn.abort`; the host's `agent_end` settles the turn, and a host that stays silent past the grace is settled aborted. */
	async abort(): Promise<void> {
		this.#requireStarted();
		const turn = this.#turn;
		if (turn === undefined) return;
		const settled = Promise.withResolvers<void>();
		const off = this.onFinal(() => settled.resolve());
		const timer = setTimeout(() => settled.resolve(), this.#options.abortGraceMs ?? 5_000);
		try {
			// Not awaited: a silent host must not hold the abort past its grace.
			this.#request("turn.abort", {}).catch((error: unknown) => {
				this.#options.log?.warn("gjc.abort_failed", { origin: this.#options.originKey, error: String(error) });
			});
			await settled.promise;
		} finally {
			clearTimeout(timer);
			off();
		}
		if (this.#turn === turn) this.#finish("aborted");
	}

	async availableModels(): Promise<string[]> {
		return this.#model === undefined ? [] : [`${PROVIDER}/${this.#model}`];
	}

	/** `model.profile.set` with the preset id on the live session (`gjc/<preset>`). */
	async setModel(model: string): Promise<string> {
		this.#requireStarted();
		const slash = model.indexOf("/");
		if (slash <= 0 || slash === model.length - 1 || model.slice(0, slash) !== PROVIDER)
			throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
		const preset = model.slice(slash + 1);
		await this.#request("model.profile.set", { id: preset });
		this.#model = preset;
		return model;
	}

	async thinkingLevels(): Promise<string[]> {
		return [];
	}

	async availableCommands(): Promise<OmpCommand[]> {
		return [];
	}

	async setThinking(level: string): Promise<void> {
		throw new OmpDriverError("rpc_error", `Model not found: thinking ${level} (gjc sessions have no thinking switch)`);
	}

	async setTodos(phases: TodoPhase[]): Promise<void> {
		this.#options.log?.info("set_todos_unsupported", { driver: "gjc", phases: phases.length });
	}

	compact(): Promise<OmpCompactResult> {
		return Promise.reject(new OmpDriverError("rpc_error", "gjc 세션은 compact를 지원하지 않습니다"));
	}

	async state(): Promise<OmpState> {
		const sessionId = this.#binding.pointer?.sessionId ?? "";
		return {
			sessionId,
			...(sessionId === "" ? {} : { sessionFile: sessionId }),
			idle: this.#turn === undefined,
			settled: this.#turn === undefined,
			queuedMessageCount: 0,
			messageCount: this.#entries.length,
			...(this.#model === undefined ? {} : { model: `${PROVIDER}/${this.#model}` }),
		};
	}

	leafId = async (): Promise<string | null> => this.#entries.leafId;

	entriesSince = async (since?: string): Promise<OmpEntries> => this.#entries.entriesSince(since);

	onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finals.add(listener);
		return () => this.#finals.delete(listener);
	}

	onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#events.add(listener);
		return () => this.#events.delete(listener);
	}

	onExit(listener: (info: OmpExitInfo) => void): () => void {
		this.#exits.add(listener);
		return () => this.#exits.delete(listener);
	}

	async stop(): Promise<void> {
		try {
			this.#started = false;
			this.#stopping = true;
			this.#finish("aborted", "driver stopped");
			this.#closeRelay();
			const sessionId = this.#binding.pointer?.sessionId;
			if (sessionId !== undefined && this.#options.terminateHostOnStop !== false) {
				const outcome = await this.#options.broker.terminateHost(sessionId).catch(() => "refused" as const);
				this.#options.log?.info("gjc.host_terminate", { origin: this.#options.originKey, outcome });
			}
		} finally {
			this.#binding.cleanup();
			this.#options.onStop?.();
		}
	}

	#requireStarted(): void {
		if (!this.#started) throw new OmpDriverError("not_started", "driver not started");
	}
}
