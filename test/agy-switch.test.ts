import { describe, expect, test } from "bun:test";
import { AGY_TOOLS_CAP, applyAgyToolUpdate } from "../src/omp/agy-switch";
import { AgyToolKeepalive } from "../src/omp/agy-tool-keepalive";
import type { OmpEntry, OmpEvent } from "../src/omp/driver";

function driveTools() {
	const tools = new Map<string, "open" | "done">();
	const entries: OmpEntry[] = [];
	const events: OmpEvent[] = [];
	let seq = 0;
	const keepalive = new AgyToolKeepalive(() => {}, { intervalMs: 0, maxMs: 0 });
	const call = (callId: string, status: string, output?: string): void => {
		applyAgyToolUpdate({
			update: {
				toolCallId: callId,
				name: "run_command",
				rawInput: {},
				status,
				...(output === undefined ? {} : { rawOutput: { output } }),
			},
			entries,
			nextSeq: () => ++seq,
			tools,
			toolKeepalive: keepalive,
			model: undefined,
			provider: "agy",
			emit: (event) => events.push(event),
		});
	};
	// One "completed" frame both starts and completes the call (the helper's start branch runs first).
	const complete = (callId: string): void => call(callId, "completed", "ok");
	return { tools, entries, events, call, complete };
}

describe("agy #tools cap (r50 F2)", () => {
	test("caps at AGY_TOOLS_CAP, evicting the oldest done entries", () => {
		const { tools, complete } = driveTools();
		for (let i = 0; i < AGY_TOOLS_CAP + 5; i++) complete(`call-${i}`);
		expect(tools.size).toBe(AGY_TOOLS_CAP);
		expect(tools.has("call-0")).toBe(false);
		expect(tools.has("call-4")).toBe(false);
		expect(tools.get("call-5")).toBe("done");
		expect(tools.get(`call-${AGY_TOOLS_CAP + 4}`)).toBe("done");
	});

	test("a duplicate completion for an evicted call replays start+end (recent-call dedup only)", () => {
		const { tools, entries, complete } = driveTools();
		for (let i = 0; i < AGY_TOOLS_CAP + 5; i++) complete(`call-${i}`);
		const entriesBefore = entries.length;
		complete("call-0");
		// The evicted entry lost its dedup: the frame looks like a new call, so the start and the result are
		// re-emitted once. Only recent calls keep their dedup (see the retained-call test below).
		expect(entries.length).toBe(entriesBefore + 2);
		expect(tools.get("call-0")).toBe("done");
		expect(tools.size).toBe(AGY_TOOLS_CAP);
	});

	test("a duplicate start for an evicted call re-emits tool_execution_start", () => {
		const { tools, events, call, complete } = driveTools();
		for (let i = 0; i < AGY_TOOLS_CAP + 5; i++) complete(`call-${i}`);
		const startsBefore = events.filter((e) => e.type === "tool_execution_start").length;
		call("call-0", "in_progress");
		expect(events.filter((e) => e.type === "tool_execution_start")).toHaveLength(startsBefore + 1);
		expect(events.at(-1)).toMatchObject({ type: "tool_execution_start", toolCallId: "call-0" });
		expect(tools.get("call-0")).toBe("open");
	});

	test("a duplicate start for a retained done call is ignored", () => {
		const { tools, entries, events, call, complete } = driveTools();
		for (let i = 0; i < AGY_TOOLS_CAP + 5; i++) complete(`call-${i}`);
		const entriesBefore = entries.length;
		const eventsBefore = events.length;
		call(`call-${AGY_TOOLS_CAP + 4}`, "in_progress");
		expect(entries.length).toBe(entriesBefore);
		expect(events.length).toBe(eventsBefore);
		expect(tools.get(`call-${AGY_TOOLS_CAP + 4}`)).toBe("done");
	});

	test("open calls are never evicted", () => {
		const { tools, call } = driveTools();
		for (let i = 0; i < AGY_TOOLS_CAP + 5; i++) call(`call-${i}`, "in_progress");
		expect(tools.size).toBe(AGY_TOOLS_CAP + 5);
		expect(tools.get("call-0")).toBe("open");
		expect(tools.get(`call-${AGY_TOOLS_CAP + 4}`)).toBe("open");
	});
});
