import { describe, expect, test } from "bun:test";
import {
	ChangeBatch,
	WATCH_MAX_WAIT_MS,
	WATCH_OVERFLOW_MAX,
	WATCH_PAYLOAD_LINES,
	WATCH_TRACKED_MAX,
} from "../src/monitors/watch-batch";

function makeBatch(debounceMs = 1000) {
	const clock = { t: 0 };
	const batch = new ChangeBatch({ debounceMs, monoNow: () => clock.t });
	return { clock, batch };
}

describe("ChangeBatch timing", () => {
	test("ready only after debounceMs of quiet", () => {
		const { clock, batch } = makeBatch(1000);
		expect(batch.ready()).toBe(false);
		batch.add("a.txt");
		clock.t = 999;
		expect(batch.ready()).toBe(false);
		clock.t = 1000;
		expect(batch.ready()).toBe(true);
	});

	test("a new change restarts the debounce", () => {
		const { clock, batch } = makeBatch(1000);
		batch.add("a");
		clock.t = 800;
		batch.add("b");
		clock.t = 1500;
		expect(batch.ready()).toBe(false);
		clock.t = 1800;
		expect(batch.ready()).toBe(true);
	});

	test("continuous changes become ready after the max wait from the first change", () => {
		const { clock, batch } = makeBatch(1000);
		batch.add("p0");
		for (let t = 500; t < WATCH_MAX_WAIT_MS; t += 500) {
			clock.t = t;
			batch.add(`p${t}`);
			expect(batch.ready()).toBe(false);
		}
		clock.t = WATCH_MAX_WAIT_MS;
		batch.add("last");
		expect(batch.ready()).toBe(true);
	});

	test("take clears and the next batch measures from its own first change", () => {
		const { clock, batch } = makeBatch(1000);
		batch.add("a");
		clock.t = 5000;
		expect(batch.take()).toBe("a");
		expect(batch.size).toBe(0);
		expect(batch.ready()).toBe(false);
		batch.add("b");
		clock.t = 5999;
		expect(batch.ready()).toBe(false);
		clock.t = 6000;
		expect(batch.ready()).toBe(true);
	});

	test("ignored paths do not start or restart timers", () => {
		const { clock, batch } = makeBatch(1000);
		batch.add("a");
		clock.t = 900;
		batch.add(".git/x");
		batch.add("");
		clock.t = 1000;
		expect(batch.ready()).toBe(true);
		batch.clear();
		batch.add(".git/HEAD");
		expect(batch.size).toBe(0);
		expect(batch.ready()).toBe(false);
	});
});

describe("ChangeBatch paths", () => {
	test("ignores .git and node_modules segments, counts repeats once, normalizes", () => {
		const { batch } = makeBatch();
		batch.add(".git/x");
		batch.add("a/node_modules/b");
		batch.add("node_modules");
		expect(batch.size).toBe(0);
		batch.add("src/a.ts");
		batch.add("./src/a.ts");
		batch.add("src//a.ts");
		expect(batch.size).toBe(1);
		expect(batch.take()).toBe("src/a.ts");
	});

	test("bounded memory: N in '… and N more' is distinct paths minus shown", () => {
		const { batch } = makeBatch();
		const within = WATCH_TRACKED_MAX + WATCH_OVERFLOW_MAX;
		for (let i = 0; i < within; i++) batch.add(`d/f${i}`);
		for (let i = 0; i < 100; i++) batch.add(`d/f${i}`);
		expect(batch.size).toBe(within);
		const lines = batch.take().split("\n");
		expect(lines.length).toBe(WATCH_PAYLOAD_LINES + 1);
		expect(lines[0]).toBe("d/f0");
		expect(lines[lines.length - 1]).toBe(`… and ${within - WATCH_PAYLOAD_LINES} more`);
	});

	test("keeps counting past the overflow cap without throwing", () => {
		const { batch } = makeBatch();
		const within = WATCH_TRACKED_MAX + WATCH_OVERFLOW_MAX;
		for (let i = 0; i < within + 20_000; i++) batch.add(`d/f${i}`);
		expect(batch.size).toBe(within + 20_000);
		const lines = batch.take().split("\n");
		expect(lines.length).toBe(WATCH_PAYLOAD_LINES + 1);
		expect(lines[lines.length - 1]).toBe(`… and ${within + 20_000 - WATCH_PAYLOAD_LINES} more`);
	});

	test("one hot path re-added past the overflow cap counts once, not per sighting", () => {
		const { batch } = makeBatch();
		const within = WATCH_TRACKED_MAX + WATCH_OVERFLOW_MAX;
		for (let i = 0; i < within; i++) batch.add(`d/f${i}`);
		for (let i = 0; i < 5000; i++) batch.add("d/hot.log");
		expect(batch.size).toBe(within + 1);
		const lines = batch.take().split("\n");
		expect(lines.length).toBe(WATCH_PAYLOAD_LINES + 1);
		expect(lines[lines.length - 1]).toBe(`… and ${within + 1 - WATCH_PAYLOAD_LINES} more`);
	});

	test("control characters stay on one payload line per path", () => {
		const { batch } = makeBatch();
		for (const p of ["a\nb", "c\rd", "e\tf", "g\x1bh", "i\\j"]) batch.add(p);
		expect(batch.take().split("\n")).toEqual(["a\\nb", "c\\rd", "e\\tf", "g\\x1bh", "i\\\\j"]);
		// C1 controls (U+0080-U+009F) include the NEL line break; each still escapes to one visible `\xNN`.
		batch.add("a\u0085b\u009fc");
		expect(batch.take()).toBe("a\\x85b\\x9fc");
	});
});
