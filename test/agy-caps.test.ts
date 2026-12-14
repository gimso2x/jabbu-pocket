import { describe, expect, test } from "bun:test";
import { AGY_ENTRIES_CAP, AgyEntryLog } from "../src/omp/agy-entries";
import { AGY_TOOLS_CAP, applyAgyToolUpdate } from "../src/omp/agy-switch";
import { AgyToolKeepalive } from "../src/omp/agy-tool-keepalive";
import { OmpDriverError, type OmpEntry, type OmpEvent } from "../src/omp/driver";

describe("agy-entries", () => {
	const entry = (id: string, role: "user" | "assistant" = "user"): OmpEntry => ({
		id,
		type: "message",
		message: { role, content: id },
	});

	const fill = (log: AgyEntryLog, count: number, from = 0): void => {
		for (let i = 0; i < count; i++) log.push(entry(`e-${from + i}`));
	};

	const unknownSince = (log: AgyEntryLog, id: string): OmpDriverError | undefined => {
		try {
			log.entriesSince(id);
			return undefined;
		} catch (error) {
			return error instanceof OmpDriverError ? error : undefined;
		}
	};

	describe("AgyEntryLog cap (r50 F3)", () => {
		test("caps at AGY_ENTRIES_CAP, dropping the oldest first", () => {
			const log = new AgyEntryLog();
			fill(log, AGY_ENTRIES_CAP + 5);
			expect(log.length).toBe(AGY_ENTRIES_CAP);
			expect(log.entries[0]?.id).toBe("e-5");
			expect(log.leafId).toBe(`e-${AGY_ENTRIES_CAP + 4}`);
			expect(log.entriesSince().entries).toHaveLength(AGY_ENTRIES_CAP);
			expect(log.entriesSince().entries[0]?.id).toBe("e-5");
		});

		test("a trimmed id throws unknown_since; a retained id returns the tail", () => {
			const log = new AgyEntryLog();
			fill(log, AGY_ENTRIES_CAP + 5);
			expect(unknownSince(log, "e-0")?.code).toBe("unknown_since");
			expect(unknownSince(log, "e-4")?.code).toBe("unknown_since");
			const tail = log.entriesSince("e-5");
			expect(tail.entries).toHaveLength(AGY_ENTRIES_CAP - 1);
			expect(tail.entries[0]?.id).toBe("e-6");
			expect(tail.leafId).toBe(`e-${AGY_ENTRIES_CAP + 4}`);
			const last = log.entriesSince(`e-${AGY_ENTRIES_CAP + 4}`);
			expect(last.entries).toEqual([]);
			expect(last.leafId).toBe(`e-${AGY_ENTRIES_CAP + 4}`);
		});

		test("entriesSince() returns every retained entry in append order", () => {
			const log = new AgyEntryLog();
			fill(log, 3);
			expect(log.entriesSince().entries.map((e) => e.id)).toEqual(["e-0", "e-1", "e-2"]);
			expect(log.entriesSince().leafId).toBe("e-2");
		});

		test("sliceFrom uses absolute indices across a trim", () => {
			const log = new AgyEntryLog();
			fill(log, 3);
			const start = log.endIndex;
			fill(log, AGY_ENTRIES_CAP, 3);
			// The turn starting at `start` keeps its slice: everything from absolute index 3 on.
			expect(log.sliceFrom(start).map((e) => e.id)).toEqual(log.entries.map((e) => e.id));
			expect(log.sliceFrom(start - 1).map((e) => e.id)).toEqual(log.entries.map((e) => e.id));
			expect(log.sliceFrom(log.endIndex - 2).map((e) => e.id)).toEqual([
				`e-${AGY_ENTRIES_CAP + 1}`,
				`e-${AGY_ENTRIES_CAP + 2}`,
			]);
		});

		test("retainLast keeps only the last user entry and its absolute index", () => {
			const log = new AgyEntryLog();
			log.push(entry("u-0", "user"));
			log.push(entry("a-0", "assistant"));
			log.push(entry("u-1", "user"));
			log.push(entry("a-1", "assistant"));
			log.retainLast((e) => e.message?.role === "user");
			expect(log.entries.map((e) => e.id)).toEqual(["u-1"]);
			expect(log.entriesSince("u-1").entries).toEqual([]);
			expect(unknownSince(log, "u-0")?.code).toBe("unknown_since");
			// u-1 sits at absolute index 2, so the next entry continues at 3 (the dropped a-1 index is reused:
			// absolute indices only have to be unique among retained entries).
			expect(log.endIndex).toBe(3);
			log.push(entry("u-2", "user"));
			expect(log.sliceFrom(3).map((e) => e.id)).toEqual(["u-2"]);
		});

		test("retainLast with no match clears and keeps numbering", () => {
			const log = new AgyEntryLog();
			log.push(entry("a-0", "assistant"));
			log.push(entry("a-1", "assistant"));
			log.retainLast((e) => e.message?.role === "user");
			expect(log.length).toBe(0);
			expect(log.endIndex).toBe(2);
			log.push(entry("e-2"));
			expect(log.entriesSince("e-2").entries).toEqual([]);
			expect(log.endIndex).toBe(3);
		});

		test("pop forgets the id; clear resets numbering", () => {
			const log = new AgyEntryLog();
			fill(log, 2);
			expect(log.pop()?.id).toBe("e-1");
			expect(log.length).toBe(1);
			expect(unknownSince(log, "e-1")?.code).toBe("unknown_since");
			log.clear();
			expect(log.length).toBe(0);
			expect(log.endIndex).toBe(0);
			expect(log.leafId).toBeNull();
			log.push(entry("e-0"));
			expect(log.entriesSince("e-0").entries).toEqual([]);
		});
	});
});

describe("agy-switch", () => {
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
});
