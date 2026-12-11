// Gajae Code (`gjc`) conversation boundary per origin: one SDK session per driver lifetime, driven over a resident
// `gjc sdk serve --stdio` relay. Prompting on the relay makes this connection own the turn, so the host streams that
// turn's frames only to it. Turn frames are decoded into the omp event shapes the mailbox already reads.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { AgyEntryLog } from "./agy-entries";
import { prependRotationContext } from "./agy-quota";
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

export const GJC_PROVIDER = "gjc";

/** The `provider/id` of a top-level `model` written `gjc/<provider>/<id>`; undefined for any other prefix. */
export function gjcModelIdOf(model: string | undefined): string | undefined {
	if (model === undefined || !model.startsWith(`${GJC_PROVIDER}/`)) return undefined;
	return model.slice(GJC_PROVIDER.length + 1) || undefined;
}

export interface GjcDriverOptions extends Omit<GjcBindingOptions, "warn"> {
	/** Safety floors and persona text: gjc has no append-system-prompt flag, so a session's first prompt carries it. */
	systemPrompt?: string;
	/** The conversation's rotation block, put at the head of a replacement session's first prompt. */
	rotationContext?: () => string | null;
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
	steers: number;
}

// gjc >= 0.17.5 sends each lifecycle frame twice: top level (decoded here) and a ring-sequenced `event` mirror (dropped).
const MIRRORED = new Set(["agent_start", "agent_end", "agent_failed", "activity", "bash_folded"]);
const ERROR_CHARS = 400;

/** The speech of an assistant content array: `text` blocks only (a `thinking` block also carries `.text`). */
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
	/** This session replaced an earlier one: its first prompt carries the rotation context. */
	#seedRotation = false;
	/** The provider's own words for the failed call, when the host reported them. */
	#providerError: string | undefined;

	constructor(options: GjcDriverOptions) {
		this.#options = options;
		const warn =
			options.log === undefined
				? undefined
				: (event: string, fields: Record<string, unknown>) => options.log?.warn(event, fields);
		this.#binding = new GjcBinding({ ...options, ...(warn === undefined ? {} : { warn }) });
		this.#model = options.modelId;
	}

	async start(): Promise<void> {
		if (this.#started) throw new OmpDriverError("already_started", "driver already started");
		for (const dir of [this.#options.cwd, this.#options.sessionDir]) mkdirSync(resolve(dir), { recursive: true });
		this.#started = true;
		await this.#bind(true);
	}

	// --- session binding -------------------------------------------------------------------------------------

	/** Binds a session for this driver: the previous one's host is ended, the new one takes its place. */
	async #bind(seedRotation: boolean): Promise<void> {
		this.#closeRelay();
		const { replaced } = await this.#binding.bind();
		this.#seedRotation = seedRotation && replaced;
		this.#entries.clear();
	}

	/** gjc sessions cannot be resumed: reports the session this driver already holds, never as resumed. */
	async openSession(): Promise<OmpOpenResult> {
		this.#requireStarted();
		return { resumed: false, sessionId: this.#binding.pointer?.sessionId ?? "" };
	}

	/** `/new`: a fresh session with no history and no rotation context. */
	async newSession(): Promise<{ cancelled: boolean }> {
		this.#requireStarted();
		await this.#bind(false);
		return { cancelled: false };
	}

	/** `/resume-jabbu`: a stopped gjc session cannot be revived, so the switch is reported as not resumed. */
	async switchSession(sessionFile: string): Promise<{ cancelled: boolean; resumed: boolean }> {
		this.#requireStarted();
		this.#options.log?.info("gjc.switch_unsupported", { origin: this.#options.originKey, sessionFile });
		return { cancelled: false, resumed: false };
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
			this.#emit({ type: "agent_end" });
			this.#finish("completed");
			return;
		}
		if (type === "agent_failed") {
			this.#emit({ type: "agent_failed" });
			const error = recordOf(frame.error);
			const detail = this.#providerError ?? (typeof error?.message === "string" ? error.message : undefined);
			this.#finish("error", detail ?? "gjc turn failed");
			return;
		}
		if (type !== "event" || typeof frame.kind !== "string" || MIRRORED.has(frame.kind)) return;
		const wrapper = recordOf(frame.payload) ?? {};
		const event = recordOf(wrapper.event) ?? wrapper;
		const message = frame.kind === "message_end" ? recordOf(event.message) : undefined;
		// User and custom `message_end` frames are the host's echoes and context, not assistant speech.
		if (message !== undefined && message.role !== "assistant") return;
		this.#emit({ ...event, type: frame.kind });
		if (message === undefined) return;
		const text = assistantText(message.content);
		if (message.stopReason === "error" && typeof message.errorMessage === "string")
			this.#providerError = cutCodePointSafe(message.errorMessage, ERROR_CHARS);
		this.#lastAssistant = text;
		if (text !== "")
			this.#entries.push({
				id: `gj-${++this.#seq}`,
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text }], provider: GJC_PROVIDER },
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

	/** Admits a prompt. A replacement session's first prompt carries the rotation context; every session's first one
	 * carries the system preamble. Returns the `opRef` that `onFinal` will carry. */
	async prompt(text: string): Promise<string> {
		this.#requireStarted();
		if (this.#turn !== undefined) throw new OmpDriverError("rpc_error", "a turn is already running");
		const pointer = this.#binding.pointer;
		if (pointer === undefined) throw new OmpDriverError("not_started", "no gjc session is bound");
		const opRef = `jb-${Date.now().toString(36)}-${++this.#seq}`;
		const turn: Turn = { opRef, steers: 0 };
		const seeded = this.#seedRotation ? prependRotationContext(text, this.#options.rotationContext?.() ?? null) : text;
		const preamble = pointer.primed ? undefined : this.#options.systemPrompt;
		const sent = preamble === undefined || preamble === "" ? seeded : `${preamble}\n\n${seeded}`;
		this.#turn = turn;
		this.#lastAssistant = "";
		this.#providerError = undefined;
		this.#entries.push({ id: `gj-${++this.#seq}`, type: "message", message: { role: "user", content: text } });
		try {
			const receipt = await this.#request("turn.prompt", { text: sent, clientRef: opRef });
			if (typeof receipt.commandId === "string") turn.commandId = receipt.commandId;
			if (typeof receipt.turnId === "string") turn.turnId = receipt.turnId;
			this.#seedRotation = false;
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

	/** The session's model only: gjc's list is the CLI's, so `/model` offers what is running. */
	async availableModels(): Promise<string[]> {
		return this.#model === undefined ? [] : [`${GJC_PROVIDER}/${this.#model}`];
	}

	/** `model.set` with `provider/id` on the live session. */
	async setModel(model: string): Promise<string> {
		this.#requireStarted();
		const modelId = gjcModelIdOf(model);
		if (modelId === undefined) throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
		try {
			await this.#request("model.set", { id: modelId });
		} catch (error) {
			if (!(error instanceof OmpDriverError) || error.rpcCode !== "invalid_input") throw error;
			throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
		}
		this.#model = modelId;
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
			...(this.#model === undefined ? {} : { model: `${GJC_PROVIDER}/${this.#model}` }),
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

	/** Ends the relay and this session's host (it holds no reusable state: the session cannot be revived). */
	async stop(): Promise<void> {
		try {
			this.#started = false;
			this.#stopping = true;
			this.#finish("aborted", "driver stopped");
			this.#closeRelay();
			const outcome = await this.#binding.retire();
			this.#options.log?.info("gjc.host_terminate", { origin: this.#options.originKey, outcome });
		} finally {
			this.#options.onStop?.();
		}
	}

	#requireStarted(): void {
		if (!this.#started) throw new OmpDriverError("not_started", "driver not started");
	}
}
