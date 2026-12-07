import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
	type BoardCard,
	type BoardPanel,
	BoardSource,
	type BoardState,
	type BoardTaskRef,
} from "../src/dashboard/board";
import { eventStream } from "../src/dashboard/event-stream";
import { startDashboardServer } from "../src/dashboard/server";
import { assertAsyncProp } from "./helpers/prop";

/** How long any awaited event may take before the test fails (a bound, not a sleep). */
const WAIT_MS = 5_000;

const CARD: BoardCard = {
	key: "w1:p1",
	local: true,
	machineId: "local",
	machineName: "oci",
	paneId: "w1:p1",
	workspaceId: "w1",
	workspaceLabel: "main",
	tabLabel: "t-1",
	paneLabel: "work",
	name: "t-1",
	agent: "omp",
	status: "working",
	column: "working",
	unknown: false,
	since: 0,
	cwd: null,
};

/** A board whose one machine's name tells the test which change it is. */
const boardNamed = (name: string): BoardState => ({
	machines: [{ id: "local", name, connected: true }],
	cards: [CARD],
});

/** A board source the test drives: no herdr stream; `set` changes the board and tells every listener at once. */
class DrivenSource extends BoardSource {
	private board: BoardState | undefined;
	private readonly hearers = new Set<() => void>();
	private readonly silent: Array<() => void> = [];

	override current(): BoardState | undefined {
		return this.board;
	}

	override card(key: string): BoardCard | undefined {
		return this.board?.cards.find((card) => card.key === key);
	}

	override onChange(listener: () => void): () => void {
		this.hearers.add(listener);
		return () => {
			this.hearers.delete(listener);
			if (this.hearers.size === 0) for (const resolve of this.silent.splice(0)) resolve();
		};
	}

	set(board: BoardState | undefined): void {
		this.board = board;
		for (const listener of [...this.hearers]) listener();
	}

	/** Resolves once nothing listens to the board any more (at once if nothing does); rejects after WAIT_MS. */
	unheard(): Promise<void> {
		if (this.hearers.size === 0) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(() => reject(new Error("timed out waiting for the board listeners to go")), WAIT_MS);
		this.silent.push(() => {
			clearTimeout(timer);
			resolve();
		});
		return promise;
	}
}

/** One open `api/board/events` stream. */
class EventStream {
	private buffer = "";
	private readonly decoder = new TextDecoder();

	private constructor(
		private readonly reader: {
			read(): Promise<{ value?: Uint8Array; done: boolean }>;
			cancel(): Promise<void>;
		},
	) {}

	static async open(base: string): Promise<EventStream> {
		const response = await fetch(`${base}/api/board/events`);
		expect(response.headers.get("content-type")).toStartWith("text/event-stream");
		if (response.body === null) throw new Error("no event stream body");
		return new EventStream(response.body.getReader());
	}

	/** The data line of the next `snapshot` event, as sent; keep-alive comments are skipped. Bounded by WAIT_MS. */
	async next(): Promise<string> {
		const { promise: expired, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error("timed out waiting for a snapshot event")), WAIT_MS);
		try {
			for (;;) {
				let end = this.buffer.indexOf("\n\n");
				while (end >= 0) {
					const frame = this.buffer.slice(0, end);
					this.buffer = this.buffer.slice(end + 2);
					const data = /^data: (.*)$/m.exec(frame)?.[1];
					if (/^event: snapshot$/m.test(frame) && data !== undefined) return data;
					end = this.buffer.indexOf("\n\n");
				}
				const { value, done } = await Promise.race([this.reader.read(), expired]);
				if (done) throw new Error("board event stream ended");
				this.buffer += this.decoder.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	/** Name of the machine in the next snapshot event (which board change it carries). */
	async nextName(): Promise<string | undefined> {
		const view = JSON.parse(await this.next()) as BoardPanel;
		if (!view.ok) throw new Error(`board event without a board: ${view.error}`);
		return view.machines[0]?.name;
	}

	close(): Promise<void> {
		return this.reader.cancel();
	}
}

const stops: Array<() => void> = [];

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

/** herdr-web-ui stand-in for the pane proxy, a driven board source and a dashboard counting its `board.tasks()` calls. */
function setup(
	options: {
		debounceMs?: number;
		keepAliveMs?: number;
		board?: BoardState | undefined;
		tasks?: () => BoardTaskRef[];
	} = {},
): {
	base: string;
	source: DrivenSource;
	tasksCalls: () => number;
} {
	const upstream = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request) => Response.json({ path: new URL(request.url).pathname, turns: [] }),
	});
	stops.push(() => upstream.stop(true));
	const source = new DrivenSource({ origin: `http://127.0.0.1:${upstream.port}` });
	source.set("board" in options ? options.board : boardNamed("v1"));
	let calls = 0;
	const readTasks = options.tasks ?? (() => []);
	const dashboard = startDashboardServer({
		port: 0,
		hostname: "127.0.0.1",
		snapshot: async () => {
			throw new Error("the page is not under test here");
		},
		board: {
			source,
			tasks: () => {
				calls += 1;
				return readTasks();
			},
			...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
			...(options.keepAliveMs === undefined ? {} : { keepAliveMs: options.keepAliveMs }),
		},
	});
	stops.unshift(() => dashboard.stop(true));
	return { base: `http://127.0.0.1:${dashboard.port}`, source, tasksCalls: () => calls };
}

describe("board event fan-out", () => {
	test("AC-1: one board change reads the TASKs once and reaches all three event streams", async () => {
		const { base, source, tasksCalls } = setup({ debounceMs: 20 });
		const clients = await Promise.all([1, 2, 3].map(() => EventStream.open(base)));
		for (const client of clients) expect(await client.nextName()).toBe("v1");
		const before = tasksCalls();

		source.set(boardNamed("v2"));
		for (const client of clients) expect(await client.nextName()).toBe("v2");
		expect(tasksCalls()).toBe(before + 1);
		await Promise.all(clients.map((client) => client.close()));
	});

	test("AC-2: pane reads and the events HEAD never read the TASKs; 404s stay as they were", async () => {
		const { base, tasksCalls } = setup();
		for (const kind of ["conversation", "plan"]) {
			const known = await fetch(`${base}/api/pane/${kind}?card=${encodeURIComponent("w1:p1")}`);
			expect(known.status).toBe(200);
			expect(await known.json()).toMatchObject({ path: `/api/pane/${kind}` });
			expect((await fetch(`${base}/api/pane/${kind}?card=w1:p1`, { method: "HEAD" })).status).toBe(200);
			const unknown = await fetch(`${base}/api/pane/${kind}?card=nope:p1`);
			expect(unknown.status).toBe(404);
			expect(await unknown.json()).toEqual({ error: "unknown_pane" });
		}
		const head = await fetch(`${base}/api/board/events`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-type")).toStartWith("text/event-stream");
		expect(await head.text()).toBe("");
		expect(tasksCalls()).toBe(0);

		const bare = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => {
				throw new Error("unused");
			},
		});
		stops.push(() => bare.stop(true));
		const bareBase = `http://127.0.0.1:${bare.port}`;
		for (const path of ["api/pane/conversation?card=w1:p1", "api/pane/plan?card=w1:p1", "api/board/events"]) {
			const disabled = await fetch(`${bareBase}/${path}`);
			expect(disabled.status).toBe(404);
			expect(await disabled.json()).toEqual({ error: "board_disabled" });
			expect((await fetch(`${bareBase}/${path}`, { method: "HEAD" })).status).toBe(404);
		}
	});

	test("AC-3: changes inside the debounce window reach each stream as one event with the last board", async () => {
		const { base, source, tasksCalls } = setup({ debounceMs: 50 });
		const clients = await Promise.all([1, 2].map(() => EventStream.open(base)));
		for (const client of clients) expect(await client.nextName()).toBe("v1");
		const before = tasksCalls();

		source.set(boardNamed("a"));
		source.set(boardNamed("b"));
		source.set(boardNamed("c"));
		for (const client of clients) expect(await client.nextName()).toBe("c");
		expect(tasksCalls()).toBe(before + 1);

		// Nothing was left over from the burst: the next event is the next change.
		source.set(boardNamed("d"));
		for (const client of clients) expect(await client.nextName()).toBe("d");
		expect(tasksCalls()).toBe(before + 2);
		await Promise.all(clients.map((client) => client.close()));
	});

	test("AC-4: the first event comes at once, and herdr_unreachable while the board stream is down", async () => {
		// A debounce far beyond WAIT_MS: the first event can only arrive if it is not debounced.
		const slow = setup({ debounceMs: 60_000 });
		const first = await EventStream.open(slow.base);
		expect(await first.nextName()).toBe("v1");
		await first.close();

		const down = setup({ board: undefined, debounceMs: 0 });
		const unreachable = JSON.stringify({ ok: false, error: "herdr_unreachable", origin: down.source.origin });
		const client = await EventStream.open(down.base);
		expect(await client.next()).toBe(unreachable);
		down.source.set(boardNamed("up"));
		expect(await client.nextName()).toBe("up");
		down.source.set(undefined);
		expect(await client.next()).toBe(unreachable);
		await client.close();
	});

	test("AC-6: the 33rd concurrent board event stream is refused with 429, and closing all frees the board", async () => {
		const { base, source } = setup();
		const clients = await Promise.all(Array.from({ length: 32 }, () => EventStream.open(base)));
		for (const client of clients) expect(await client.nextName()).toBe("v1");
		const refused = await fetch(`${base}/api/board/events`);
		expect(refused.status).toBe(429);
		expect(await refused.json()).toEqual({ error: "too_many_board_streams" });
		// Closing every stream unsubscribes the fan-out (AC-5's signal); a new stream is accepted again.
		const gone = source.unheard();
		await Promise.all(clients.map((client) => client.close()));
		await gone;
		const again = await EventStream.open(base);
		expect(await again.nextName()).toBe("v1");
		await again.close();
	});

	test("AC-5: once every stream is gone a board change reads nothing; a new stream hears changes again", async () => {
		const { base, source, tasksCalls } = setup({ debounceMs: 0, keepAliveMs: 10 });
		const clients = await Promise.all([1, 2].map(() => EventStream.open(base)));
		for (const client of clients) expect(await client.nextName()).toBe("v1");
		const gone = source.unheard();
		await Promise.all(clients.map((client) => client.close()));
		await gone;

		const before = tasksCalls();
		source.set(boardNamed("v2"));
		expect(tasksCalls()).toBe(before);

		const again = await EventStream.open(base);
		expect(await again.nextName()).toBe("v2");
		source.set(boardNamed("v3"));
		expect(await again.nextName()).toBe("v3");
		await again.close();
	});

	test("AC-7: a board stream whose client stops reading ends after a bounded number of snapshots", async () => {
		// One snapshot is ~50 KiB, so 100 changes are far more than any socket or client buffer can absorb while
		// the test is not reading: the server must stall, shed, and close instead of buffering everything.
		const big = (name: string): BoardState => ({
			machines: [{ id: "local", name, connected: true }],
			cards: Array.from({ length: 200 }, (_, i) => ({
				...CARD,
				key: `w1:p${i}`,
				paneId: `w1:p${i}`,
				name: `t-${i}`,
			})),
		});
		const { base, source } = setup({ debounceMs: 0, keepAliveMs: 60_000, board: big("v1") });
		const response = await fetch(`${base}/api/board/events`);
		expect(response.headers.get("content-type")).toStartWith("text/event-stream");
		if (response.body === null) throw new Error("no event stream body");
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		let snapshots = 0;
		/** Reads frames until `want` holds or the stream ends. */
		const readUntil = async (want: (count: number) => boolean): Promise<void> => {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return;
				buffer += decoder.decode(value, { stream: true });
				let end = buffer.indexOf("\n\n");
				while (end >= 0) {
					const frame = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					if (/^event: snapshot$/m.test(frame)) snapshots += 1;
					end = buffer.indexOf("\n\n");
				}
				if (want(snapshots)) return;
			}
		};
		// The initial snapshot, read normally.
		await readUntil((n) => n >= 1);
		expect(snapshots).toBe(1);
		// The client stops reading while 100 board changes pile up.
		for (let i = 0; i < 100; i++) source.set(big(`v${i + 2}`));
		// Resuming the read must reach the end of the stream: the server closed it instead of delivering all 100.
		const { promise: expired, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error("timed out waiting for the stalled stream to end")), WAIT_MS);
		try {
			await Promise.race([readUntil(() => false), expired]);
		} finally {
			clearTimeout(timer);
			await reader.cancel().catch(() => undefined);
		}
		expect(snapshots).toBeLessThan(50);
	});

	test("AC-8: eventStream sheds a stalled reader and closes after too many shed data chunks", async () => {
		const abort = new AbortController();
		try {
			const response = eventStream(
				new Request("http://x/api/board/events", { signal: abort.signal }),
				60_000,
				(send) => {
					for (let i = 0; i < 50; i++) send(`event: snapshot\ndata: {"n":${i}}\n\n`);
					return () => {};
				},
			);
			if (response.body === null) throw new Error("no event stream body");
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let text = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				text += decoder.decode(value, { stream: true });
			}
			// Only the high-water mark's worth was ever buffered; the rest was shed, then the stream closed.
			expect(text).toContain('"n":7');
			expect(text).not.toContain('"n":8');
		} finally {
			abort.abort();
		}
	});

	test("AC-9: keep-alive comments shed for a stalled reader without closing the stream", () => {
		const abort = new AbortController();
		try {
			let sendLater!: (chunk: string) => void;
			let removed = false;
			eventStream(new Request("http://x/api/board/events", { signal: abort.signal }), 60_000, (send) => {
				sendLater = send;
				for (let i = 0; i < 8; i++) send(`event: snapshot\ndata: {"n":${i}}\n\n`);
				for (let i = 0; i < 20; i++) send(": keep-alive\n\n");
				return () => {
					removed = true;
				};
			});
			// Twenty shed keep-alives did not close the stream: the removal only runs when `finish()` runs.
			expect(removed).toBe(false);
			for (let i = 8; i < 15; i++) sendLater(`event: snapshot\ndata: {"n":${i}}\n\n`);
			expect(removed).toBe(false);
			sendLater(`event: snapshot\ndata: {"n":15}\n\n`);
			expect(removed).toBe(true);
		} finally {
			abort.abort();
		}
	});

	test("a throwing first board read answers the stream with an error snapshot and leaks no fan-out slot (r52 F1)", async () => {
		const { base, source } = setup({
			tasks: () => {
				throw new Error("ledger unreadable");
			},
		});
		const failed = JSON.stringify({ ok: false, error: "board_failed", origin: source.origin });
		const client = await EventStream.open(base);
		expect(await client.next()).toBe(failed);
		// The same throwing read answers `api/board` as a JSON 503, not a bare 500.
		const board = await fetch(`${base}/api/board`);
		expect(board.status).toBe(503);
		expect(await board.json()).toEqual({ error: "board_failed" });
		// Closing the failed stream removes its sender: a leaked sender would keep the board heard
		// and the 33rd stream below would be refused.
		const gone = source.unheard();
		await client.close();
		await gone;
		const again = await EventStream.open(base);
		expect(await again.next()).toBe(failed);
		await again.close();
	});

	test("failed subscribes never consume a board-stream slot, for any throw/succeed sequence (r52 F1)", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 6 }), async (throws) => {
				const outcomes = [...throws];
				let next = 0;
				const { base, source } = setup({
					tasks: () => {
						if (outcomes[next++] ?? false) throw new Error("ledger unreadable");
						return [];
					},
				});
				const failed = JSON.stringify({ ok: false, error: "board_failed", origin: source.origin });
				const streams: EventStream[] = [];
				try {
					for (const shouldThrow of throws) {
						const client = await EventStream.open(base);
						streams.push(client);
						const data = await client.next();
						if (shouldThrow) expect(data).toBe(failed);
						else expect((JSON.parse(data) as BoardPanel).ok).toBe(true);
					}
					const gone = source.unheard();
					await Promise.all(streams.map((client) => client.close()));
					await gone;
				} finally {
					await Promise.all(streams.map((client) => client.close().catch(() => undefined)));
				}
			}),
			10,
		);
	});

	test("a throwing board read sends the board_failed panel instead of killing the server (r56 S-F2)", async () => {
		let calls = 0;
		const { base, source } = setup({
			debounceMs: 0,
			tasks: () => {
				calls += 1;
				if (calls === 2) throw new Error("ledger unreadable");
				return [];
			},
		});
		const client = await EventStream.open(base);
		expect(await client.nextName()).toBe("v1");
		// With no debounce the flush runs inside `set`, so the throwing read surfaces here if uncaught.
		source.set(boardNamed("v2")); // its flush reads the board once and throws: the error panel goes out, no crash
		expect(await client.next()).toBe(JSON.stringify({ ok: false, error: "board_failed", origin: source.origin }));
		source.set(boardNamed("v3")); // the next change reads fine and reaches the stream
		expect(await client.nextName()).toBe("v3");
		expect(calls).toBe(3);
		await client.close();
	});
});
