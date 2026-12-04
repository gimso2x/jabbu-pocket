import { toolOutputOf } from "./agy-acp-wire";
import type { AgyToolKeepalive } from "./agy-tool-keepalive";
import type { OmpEntry, OmpEvent } from "./driver";

/** Tool calls kept per live child: the map only dedups start/completion frames of open calls. */
export const AGY_TOOLS_CAP = 1000;

/** Records tool start/end entries and events for one `tool_call`/`tool_call_update` frame. */
export function applyAgyToolUpdate(params: {
	update: Record<string, unknown>;
	entries: OmpEntry[];
	nextSeq: () => number;
	tools: Map<string, "open" | "done">;
	toolKeepalive: AgyToolKeepalive;
	model: string | undefined;
	provider: string;
	emit: (event: OmpEvent) => void;
}): void {
	const { update, entries, nextSeq, tools, toolKeepalive, model, provider, emit } = params;
	const callId = typeof update.toolCallId === "string" ? update.toolCallId : `agy-tool-${nextSeq()}`;
	const name = typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "tool";
	const args = update.rawInput ?? update.args ?? {};
	if (!tools.has(callId)) {
		tools.set(callId, "open");
		entries.push({
			id: `ag-${nextSeq()}`,
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name, arguments: args }],
				stopReason: "toolUse",
				provider,
				...(model === undefined ? {} : { model }),
			},
		});
		toolKeepalive.start(callId, name);
		emit({ type: "tool_execution_start", toolCallId: callId, toolName: name, args });
	}
	const status = update.status;
	if (tools.get(callId) !== "open" || (status !== "completed" && status !== "failed")) return;
	tools.set(callId, "done");
	// A finished call is never read again (the guard above treats a missing entry like "done"), so evict the
	// oldest finished entries past the cap. Do not delete on done: a duplicate `tool_call` start frame after
	// completion would re-create the entry and re-emit `tool_execution_start`; the cap keeps recent-call
	// dedup intact while bounding the map.
	if (tools.size > AGY_TOOLS_CAP) {
		for (const [id, state] of tools) {
			if (tools.size <= AGY_TOOLS_CAP) break;
			if (state === "done") tools.delete(id);
		}
	}
	const output = toolOutputOf(update);
	entries.push({
		id: `ag-${nextSeq()}`,
		type: "message",
		toolCallId: callId,
		toolName: name,
		message: { role: "toolResult", content: [{ type: "text", text: output ?? "" }] },
	});
	toolKeepalive.end(callId);
	emit({
		type: "tool_execution_end",
		toolCallId: callId,
		toolName: name,
		result: output,
		...(status === "failed" ? { isError: true } : {}),
	});
}
