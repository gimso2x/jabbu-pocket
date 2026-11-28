import type { RpcHostTool, RpcToolResult } from "./rpc-client";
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
	if (frame.success === false && typeof frame.error !== "string") return undefined;
	return frame as unknown as Response; // fields checked above
}
