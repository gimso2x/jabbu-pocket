import type { PromptResultFrame, RpcHostTool, RpcToolResult } from "./rpc-client";
import { isRecord } from "./type-guards";

/** omp's `response` frame, checked by {@link asResponse}. */
export interface Response {
	id?: string;
	command: string;
	success: boolean;
	error?: string;
	code?: string;
	data?: unknown;
}

/** A tool result as omp accepts it: a plain string becomes one text block. */
export function normalizeToolResult(result: string | RpcToolResult): RpcToolResult {
	return typeof result === "string" ? { content: [{ type: "text", text: result }] } : result;
}

/** The first key of `args` outside the tool's declared properties, when the tool forbids extras. */
export function unknownToolParam(tool: RpcHostTool, args: Record<string, unknown>): string | undefined {
	if (tool.parameters.additionalProperties !== false) return undefined;
	const properties = tool.parameters.properties;
	if (!isRecord(properties)) return undefined;
	return Object.keys(args).find((key) => !Object.hasOwn(properties, key));
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function asResponse(frame: Record<string, unknown>): Response | undefined {
	if (frame.type !== "response" || typeof frame.command !== "string" || typeof frame.success !== "boolean") {
		return undefined;
	}
	if (frame.id !== undefined && typeof frame.id !== "string") return undefined;
	return {
		...frame,
		...(frame.id === undefined ? {} : { id: frame.id }),
		command: frame.command,
		success: frame.success,
		// A refusal stays a refusal whatever shape its reason has.
		...(typeof frame.error === "string"
			? { error: frame.error }
			: frame.success
				? {}
				: { error: errorReason(frame.error, `omp refused ${frame.command}`) }),
		...(typeof frame.code === "string" ? { code: frame.code } : {}),
		...("data" in frame ? { data: frame.data } : {}),
	};
}

/** The reason of an error sent as a string or `{message}`; `fallback` when it names none. */
function errorReason(error: unknown, fallback: string): string {
	const message = isRecord(error) ? error.message : error;
	return typeof message === "string" && message.trim() !== "" ? message : fallback;
}

/** A prompt_result frame as the turn's end; a status omp did not send (or sent as anything else) ends it as an error. */
export function promptResultOf(frame: Record<string, unknown>): PromptResultFrame {
	const id = typeof frame.id === "string" ? { id: frame.id } : {};
	if (frame.status === "completed" || frame.status === "aborted" || frame.status === "error") {
		const code =
			isRecord(frame.error) && typeof frame.error.code === "string" && frame.error.code.trim() !== ""
				? frame.error.code.trim()
				: undefined;
		const err =
			frame.error === undefined || frame.error === null
				? {}
				: {
						error: {
							message: errorReason(frame.error, frame.status),
							...(code === undefined ? {} : { code }),
						},
					};
		const settled = typeof frame.sessionSettled === "boolean" ? { sessionSettled: frame.sessionSettled } : {};
		return { ...frame, ...id, status: frame.status, ...err, ...settled };
	}
	return { ...id, status: "error", error: { message: "omp sent a prompt_result without a valid status" } };
}
