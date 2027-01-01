// The tools this process runs for the omp child (`set_host_tools`, `host_tool_call`, `host_tool_cancel`).
import { errorText, type Frame, isString, type Shape } from "./rpc-frames";
import { isRecord } from "./type-guards";

/** A tool result as omp's `AgentToolResult`; a tool may return a plain string instead. */
interface RpcToolResult {
	content: Array<{ type: "text"; text: string }>;
	details?: unknown;
}
type ToolOutput = string | RpcToolResult;

/** A tool this process executes for the child (`set_host_tools`). */
export interface RpcHostTool {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	execute(
		params: Record<string, unknown>,
		context: {
			toolCallId: string;
			signal: AbortSignal;
			/** Streams a partial result to the child as `host_tool_update`. */
			sendUpdate(partial: ToolOutput): void;
		},
	): Promise<ToolOutput> | ToolOutput;
}

const CALL: Shape = { toolCallId: isString, toolName: isString, arguments: isRecord };

const COMPLETED_MAX = 100;

/** A tool result as omp accepts it: a plain string becomes one text block. */
const resultOf = (result: ToolOutput): RpcToolResult =>
	typeof result === "string" ? { content: [{ type: "text", text: result }] } : result;

export class RpcToolCalls {
	#tools: readonly RpcHostTool[] = [];
	readonly #running = new Map<unknown, AbortController>();
	/** The answers of recently completed calls, by frame id: a re-delivered call replays its result. */
	readonly #completed = new Map<string, Frame>();

	constructor(
		private readonly write: (frame: Frame) => void,
		/** A call too malformed to answer (no usable `id`), as truncated JSON. */
		private readonly onMalformed: (frame: string) => void,
	) {}

	/** A call that has not been cancelled is still running. */
	get active(): boolean {
		return [...this.#running.values()].some(({ signal }) => !signal.aborted);
	}

	/** Takes `tools` over and returns their definitions for `set_host_tools`. */
	register(tools: readonly RpcHostTool[]): Frame[] {
		const seen = new Set<string>();
		const definitions = tools.map(({ name, label, description, parameters }) => {
			if (seen.has(name)) throw new Error(`host tool "${name}" is registered twice`);
			seen.add(name);
			if (!isRecord(parameters)) throw new Error(`host tool "${name}" declares no parameters record`);
			if (parameters.additionalProperties === false && !isRecord(parameters.properties))
				throw new Error(`host tool "${name}" forbids extra parameters but declares no properties record`);
			return { name, label, description, parameters };
		});
		this.#tools = tools;
		return definitions;
	}

	cancel(id: unknown): void {
		this.#running.get(id)?.abort();
	}

	abortAll(reason: Error): void {
		for (const controller of this.#running.values()) controller.abort(reason);
		this.#running.clear();
	}

	async call(frame: Frame): Promise<void> {
		const { id, toolCallId, toolName } = frame;
		const wrong = Object.keys(CALL).find((name) => !CALL[name]?.(frame[name]));
		// Answered when it can still be addressed by `id`; else silent (listeners saw it) and the hook logs it.
		if (typeof id !== "string") return this.onMalformed(JSON.stringify(frame).slice(0, 200));
		if (wrong !== undefined) return this.#refuse(id, `malformed host_tool_call: ${wrong} has the wrong type`);
		// A re-delivered frame replays the stored result; a duplicate still in flight is ignored.
		const answered = this.#completed.get(id);
		if (answered) return this.write(answered);
		if (this.#running.has(id)) return;
		const tool = this.#tools.find(({ name }) => name === toolName);
		if (tool === undefined) return this.#refuse(id, `Host tool "${toolName}" is not registered`);
		// Enforce the schema's `additionalProperties: false` here: a typo'd key is refused by name, not dropped.
		const args = frame.arguments as Frame;
		const { additionalProperties, properties } = tool.parameters;
		const extra = Object.keys(args).find((key) => isRecord(properties) && !Object.hasOwn(properties, key));
		if (additionalProperties === false && extra !== undefined)
			return this.#refuse(id, `unknown parameter "${extra}" for host tool "${toolName}"`);
		const controller = new AbortController();
		const { signal } = controller;
		this.#running.set(id, controller);
		const sendUpdate = (partial: ToolOutput): void => {
			if (!signal.aborted) this.write({ type: "host_tool_update", id, partialResult: resultOf(partial) });
		};
		try {
			const result = resultOf(await tool.execute(args, { toolCallId: toolCallId as string, signal, sendUpdate }));
			if (!signal.aborted) this.#answer(id, { result });
		} catch (error) {
			if (!signal.aborted) this.#refuse(id, errorText(error));
		} finally {
			this.#running.delete(id);
		}
	}

	#refuse(id: string, text: string): void {
		this.#answer(id, { result: { content: [{ type: "text", text }], details: {} }, isError: true });
	}

	/** The answer to call `id`, kept for a re-delivery; the oldest goes once the replay window is full. */
	#answer(id: string, answer: { result: RpcToolResult; isError?: true }): void {
		const reply = { type: "host_tool_result", id, ...answer };
		this.#completed.set(id, reply);
		if (this.#completed.size > COMPLETED_MAX) this.#completed.delete(this.#completed.keys().next().value as string);
		this.write(reply);
	}
}
