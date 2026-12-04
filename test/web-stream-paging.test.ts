import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { handleWebStream } from "../src/web/stream";

let home = "";
let store: Store;
let tick = 1_800_000_000_000;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-web-stream-"));
	store = openStore({ path: join(home, "jabbu.db"), timezone: "Asia/Seoul", clock: { now: () => tick++ }, redact });
});

afterEach(() => {
	store.close();
	rmSync(home, { recursive: true, force: true });
});

/** Runs `polls` stream polls from the given cursors and returns the message ids delivered, in order. */
function deliveries(after: number, afterEdited: number, polls: number): number[] {
	const ids: number[] = [];
	const queue: Array<() => void> = [];
	handleWebStream(
		new Request("http://x/api/web/stream"),
		new URL(`http://x/api/web/stream?after=${after}&afterEdited=${afterEdited}`),
		{
			streamSchedule: (fn) => {
				queue.push(fn);
				return () => {};
			},
		},
		{ id: "b", homeDir: home } as never,
		false,
		{},
		(_req, _keepAliveMs, subscribe) => {
			subscribe((chunk) => {
				const m = /^event: messages\ndata: (.*)\n\n$/s.exec(chunk);
				if (m !== null) for (const row of JSON.parse(m[1] as string).messages) ids.push(row.id);
			});
			return new Response("");
		},
	);
	for (let i = 0; i < polls; i++) queue.shift()?.();
	return ids;
}

function seed(total: number, edited: number, order: "asc" | "desc"): void {
	for (let i = 0; i < total; i++) store.web.insert({ conversation: "c1", role: "assistant", text: `m${i}` });
	const targets = Array.from({ length: edited }, (_, i) => i + 1);
	if (order === "desc") targets.reverse();
	for (const id of targets) store.web.edit(id, { text: `edited ${id}` });
}

/** Runs `polls` stream polls from the given cursors and returns the message ids delivered per poll, in order. */
function deliveriesPerTick(after: number, afterEdited: number, polls: number): number[][] {
	const perTick: number[][] = [];
	const queue: Array<() => void> = [];
	handleWebStream(
		new Request("http://x/api/web/stream"),
		new URL(`http://x/api/web/stream?after=${after}&afterEdited=${afterEdited}`),
		{
			streamSchedule: (fn) => {
				queue.push(fn);
				return () => {};
			},
		},
		{ id: "b", homeDir: home } as never,
		false,
		{},
		(_req, _keepAliveMs, subscribe) => {
			subscribe((chunk) => {
				const m = /^event: messages\ndata: (.*)\n\n$/s.exec(chunk);
				if (m !== null) for (const row of JSON.parse(m[1] as string).messages) perTick.at(-1)?.push(row.id);
			});
			return new Response("");
		},
	);
	for (let i = 0; i < polls; i++) {
		perTick.push([]);
		queue.shift()?.();
	}
	return perTick;
}

/** Like deliveriesPerTick but captures each row's text, and runs `between` after poll `n` (1-based) so a test can edit mid-catch-up. */
function textPerTick(
	after: number,
	afterEdited: number,
	polls: number,
	between?: (poll: number) => void,
): Array<Array<{ id: number; text: string }>> {
	const perTick: Array<Array<{ id: number; text: string }>> = [];
	const queue: Array<() => void> = [];
	handleWebStream(
		new Request("http://x/api/web/stream"),
		new URL(`http://x/api/web/stream?after=${after}&afterEdited=${afterEdited}`),
		{
			streamSchedule: (fn) => {
				queue.push(fn);
				return () => {};
			},
		},
		{ id: "b", homeDir: home } as never,
		false,
		{},
		(_req, _keepAliveMs, subscribe) => {
			subscribe((chunk) => {
				const m = /^event: messages\ndata: (.*)\n\n$/s.exec(chunk);
				if (m !== null)
					for (const row of JSON.parse(m[1] as string).messages) perTick.at(-1)?.push({ id: row.id, text: row.text });
			});
			return new Response("");
		},
	);
	for (let i = 0; i < polls; i++) {
		perTick.push([]);
		queue.shift()?.();
		between?.(i + 1);
	}
	return perTick;
}

describe("web stream pages through more than 200 changes", () => {
	test("edits made newest-first to 250 old rows still deliver the 100 newer rows, each exactly once", () => {
		seed(250, 250, "desc");
		for (let i = 0; i < 100; i++) store.web.insert({ conversation: "c1", role: "assistant", text: `n${i}` });
		const ids = deliveries(0, 0, 5);
		expect(new Set(ids).size).toBe(350);
		expect(ids.length).toBe(350);
	});

	test("edits in id order keep working and nothing repeats", () => {
		seed(250, 250, "asc");
		for (let i = 0; i < 100; i++) store.web.insert({ conversation: "c1", role: "assistant", text: `n${i}` });
		const ids = deliveries(0, 0, 5);
		expect(new Set(ids).size).toBe(350);
		expect(ids.length).toBe(350);
	});

	test("a later edit after a full catch-up is delivered once", () => {
		seed(10, 0, "asc");
		expect(deliveries(0, 0, 3)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	});

	test("a 1200-row catch-up delivers at most 5 pages per poll tick and finishes on later ticks", () => {
		seed(1200, 0, "asc");
		const perTick = deliveriesPerTick(0, 0, 3);
		expect(perTick[0]).toHaveLength(1000);
		expect(perTick[1]).toHaveLength(200);
		expect(perTick[2]).toHaveLength(0);
		const all = perTick.flat();
		expect(new Set(all).size).toBe(1200);
		expect(all).toEqual(Array.from({ length: 1200 }, (_, i) => i + 1));
	});

	test("1200 edited old rows all deliver across ticks, none dropped past the page cap", () => {
		seed(1200, 1200, "asc");
		const perTick = deliveriesPerTick(1200, 0, 3);
		expect(perTick[0]).toHaveLength(1000);
		expect(perTick[1]).toHaveLength(200);
		expect(perTick[2]).toHaveLength(0);
		const all = perTick.flat();
		expect(new Set(all).size).toBe(1200);
		expect(all).toEqual(Array.from({ length: 1200 }, (_, i) => i + 1));
	});

	test("an edit to an old row made during a capped catch-up is delivered on the next tick", () => {
		seed(1200, 0, "asc");
		const perTick = textPerTick(0, 0, 4, (poll) => {
			if (poll === 1) store.web.edit(5, { text: "edited 5" });
		});
		expect(perTick[0]?.map((row) => row.id)).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
		expect(perTick[0]?.every((row) => row.text === `m${row.id - 1}`)).toBe(true);
		expect(perTick[1]?.map((row) => row.id)).toEqual([5, ...Array.from({ length: 200 }, (_, i) => i + 1001)]);
		expect(perTick[1]).toContainEqual({ id: 5, text: "edited 5" });
		expect(perTick[1]?.slice(1).every((row) => row.text === `m${row.id - 1}`)).toBe(true);
		expect(perTick[2]).toEqual([]);
		expect(perTick[3]).toEqual([]);
		const all = perTick.flat();
		expect(all).toHaveLength(1201);
		expect(new Set(all.map((row) => row.id)).size).toBe(1200);
	});
});
