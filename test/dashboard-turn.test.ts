import { afterEach, describe, expect, test } from "bun:test";
import { LiveTurn, type LiveView } from "../src/core/live-turn";
import { type DashboardServerOptions, startDashboardServer } from "../src/dashboard/server";
import type { OmpEvent } from "../src/omp/driver";
import { within } from "./helpers/within";

describe("dashboard-turn-live", () => {
	const WAIT_MS = 5_000;
	const ORIGIN = "discord/ch/300000000000000001/t/900000000000000009";

	const view = (seq: number, text = `글 ${seq}`): LiveView => ({
		seq,
		updatedAt: 1_000 + seq,
		inboundId: "m1",
		text,
		thinking: "",
		toolCalls: [],
		running: [],
		done: [],
	});

	/** Bounded wait for a promise; a test never hangs on a missed signal. */
	const bounded = <T>(promise: Promise<T>, what: string): Promise<T> => within(promise, WAIT_MS, what);

	/** `liveSchedule` the test runs by hand: jobs pile up until `runNext`. */
	class ManualScheduler {
		readonly jobs: Array<() => void> = [];
		#waiters: Array<() => void> = [];

		readonly schedule = (fn: () => void): (() => void) => {
			this.jobs.push(fn);
			for (const wake of this.#waiters.splice(0)) wake();
			return () => {
				const at = this.jobs.indexOf(fn);
				if (at >= 0) this.jobs.splice(at, 1);
			};
		};

		/** Resolves once a job is waiting (at once if one already is). */
		scheduled(): Promise<void> {
			if (this.jobs.length > 0) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			return bounded(promise, "a scheduled live read");
		}

		runNext(): void {
			const job = this.jobs.shift();
			if (job === undefined) throw new Error("no live read is scheduled");
			job();
		}
	}

	/** Subscriber counts the server reports per change, with a bounded wait for a given count. */
	class Subscribers {
		count = 0;
		#waiters: Array<{ n: number; resolve: () => void }> = [];

		readonly hear = (_origin: string, count: number): void => {
			this.count = count;
			this.#waiters = this.#waiters.filter((waiter) => {
				if (waiter.n !== count) return true;
				waiter.resolve();
				return false;
			});
		};

		reach(n: number): Promise<void> {
			if (this.count === n) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push({ n, resolve });
			return bounded(promise, `${n} live subscribers`);
		}
	}

	/** One open `api/thread/live/events` stream. */
	class LiveStream {
		#buffer = "";
		readonly #decoder = new TextDecoder();

		private constructor(
			private readonly reader: { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<void> },
		) {}

		static async open(base: string, origin = ORIGIN): Promise<LiveStream> {
			const response = await fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(origin)}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toStartWith("text/event-stream");
			if (response.body === null) throw new Error("no event stream body");
			return new LiveStream(response.body.getReader());
		}

		/** The next `live` event's data, parsed; keep-alive comments are skipped. */
		async next(): Promise<{ live: LiveView | null; error?: string }> {
			const read = async () => {
				for (;;) {
					const end = this.#buffer.indexOf("\n\n");
					if (end >= 0) {
						const frame = this.#buffer.slice(0, end);
						this.#buffer = this.#buffer.slice(end + 2);
						const data = /^data: (.*)$/m.exec(frame)?.[1];
						if (/^event: live$/m.test(frame) && data !== undefined) return JSON.parse(data);
						continue;
					}
					const { value, done } = await this.reader.read();
					if (done) throw new Error("live event stream ended");
					this.#buffer += this.#decoder.decode(value, { stream: true });
				}
			};
			return bounded(read(), "a live event");
		}

		close(): Promise<void> {
			return this.reader.cancel();
		}
	}

	const stops: Array<() => void> = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	function serve(extra: Partial<DashboardServerOptions>): string {
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => {
				throw new Error("the page is not under test here");
			},
			...extra,
		});
		stops.push(() => server.stop(true));
		return `http://127.0.0.1:${server.port}`;
	}

	/** A dashboard whose `live` answers come from `answers` in order (a function answer runs per call). */
	function setup(answers: Array<LiveView | null | (() => Promise<LiveView | null>)>) {
		const scheduler = new ManualScheduler();
		const subscribers = new Subscribers();
		const calls: string[] = [];
		const base = serve({
			live: async (origin) => {
				calls.push(origin);
				const next = answers.shift();
				if (next === undefined) throw new Error("no answer left");
				return typeof next === "function" ? next() : next;
			},
			liveSchedule: scheduler.schedule,
			onLiveSubscribers: subscribers.hear,
		});
		return { base, scheduler, subscribers, calls };
	}

	/** Lets every pending promise continuation of the server run (one macrotask hop; no timing involved). */
	const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

	describe("live event stream", () => {
		test("AC-6: two subscribers share one read per tick and hear only seq changes", async () => {
			const { base, scheduler, subscribers, calls } = setup([view(1), view(1), view(2), null]);
			const clients = [await LiveStream.open(base), await LiveStream.open(base)];
			await subscribers.reach(2);
			expect(scheduler.jobs).toHaveLength(1);

			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(1);
			expect(calls).toEqual([ORIGIN]);

			await scheduler.scheduled();
			scheduler.runNext(); // seq 1 again: nobody hears it
			await scheduler.scheduled();
			expect(calls).toHaveLength(2);
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(2);
			await scheduler.scheduled();
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live).toBeNull();
			expect(calls).toHaveLength(4);
			await Promise.all(clients.map((client) => client.close()));
		});

		test("AC-6: no read is scheduled while one runs; one is once it ends", async () => {
			const held = Promise.withResolvers<LiveView | null>();
			const { base, scheduler, subscribers } = setup([() => held.promise]);
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			await settle();
			expect(scheduler.jobs).toHaveLength(0);
			held.resolve(view(7));
			expect((await client.next()).live?.seq).toBe(7);
			expect(scheduler.jobs).toHaveLength(1);
			await client.close();
		});

		test("AC-6: once every subscriber is gone nothing is scheduled, even after the running read ends", async () => {
			const held = Promise.withResolvers<LiveView | null>();
			const { base, scheduler, subscribers } = setup([view(1), () => held.promise]);
			const clients = [await LiveStream.open(base), await LiveStream.open(base)];
			await subscribers.reach(2);
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(1);
			await scheduler.scheduled();
			scheduler.runNext(); // this read stays open past the last subscriber
			await Promise.all(clients.map((client) => client.close()));
			await subscribers.reach(0);
			expect(scheduler.jobs).toHaveLength(0);
			held.resolve(view(2));
			await settle();
			expect(scheduler.jobs).toHaveLength(0);

			// A pending (not running) read is cancelled when the last subscriber goes.
			const again = await LiveStream.open(base);
			await subscribers.reach(1);
			expect(scheduler.jobs).toHaveLength(1);
			await again.close();
			await subscribers.reach(0);
			expect(scheduler.jobs).toHaveLength(0);
		});

		test("AC-7: a failing read is told once as daemon_unreachable, and the next answer comes through", async () => {
			const fail = async (): Promise<LiveView | null> => {
				throw new Error("ENOENT jabbu.sock");
			};
			const { base, scheduler, subscribers } = setup([fail, fail, view(3)]);
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			expect(await client.next()).toEqual({ live: null, error: "daemon_unreachable" });
			await scheduler.scheduled();
			scheduler.runNext();
			await scheduler.scheduled();
			scheduler.runNext();
			expect((await client.next()).live?.seq).toBe(3);
			await client.close();
		});
	});

	describe("live routes", () => {
		test("AC-7: one-shot read, daemon failure 503, bad origin 400, no live option 404", async () => {
			let fail = false;
			const base = serve({
				live: async (origin) => {
					if (fail) throw new Error("ipc timeout after 800ms");
					return origin === ORIGIN ? view(4) : null;
				},
			});
			const once = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(once.status).toBe(200);
			expect(await once.json()).toMatchObject({ live: { seq: 4 } });
			const otherOrigin = "discord/ch/300000000000000002/t/900000000000000010";
			expect(await (await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(otherOrigin)}`)).json()).toEqual({
				live: null,
			});
			const malformedOnce = await fetch(`${base}/api/thread/live?origin=other`);
			expect(malformedOnce.status).toBe(400);
			expect(await malformedOnce.json()).toEqual({ error: "invalid_origin" });
			fail = true;
			const down = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(down.status).toBe(503);
			expect(await down.json()).toEqual({ error: "daemon_unreachable" });

			for (const path of ["api/thread/live", "api/thread/live/events"]) {
				for (const query of ["", "?origin=", "?origin=%20%20"]) {
					const bad = await fetch(`${base}/${path}${query}`);
					expect(bad.status).toBe(400);
					expect(await bad.json()).toEqual({ error: "invalid_origin" });
				}
			}

			const bare = serve({});
			for (const path of ["api/thread/live", "api/thread/live/events"]) {
				const disabled = await fetch(`${bare}/${path}?origin=${encodeURIComponent(ORIGIN)}`);
				expect(disabled.status).toBe(404);
				expect(await disabled.json()).toEqual({ error: "live_disabled" });
			}
		});

		test("AC-7: a failing live read is heard by onError (stream and one-shot) while the client still sees daemon_unreachable", async () => {
			const heard: unknown[] = [];
			const scheduler = new ManualScheduler();
			const subscribers = new Subscribers();
			const base = serve({
				live: async () => {
					throw new Error("ENOENT jabbu.sock");
				},
				liveSchedule: scheduler.schedule,
				onLiveSubscribers: subscribers.hear,
				onError: (error) => {
					heard.push(error);
				},
			});
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			expect(await client.next()).toEqual({ live: null, error: "daemon_unreachable" });
			expect(heard).toHaveLength(1);
			expect(String((heard[0] as Error).message)).toContain("ENOENT jabbu.sock");
			await client.close();

			const down = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(down.status).toBe(503);
			expect(await down.json()).toEqual({ error: "daemon_unreachable" });
			expect(heard).toHaveLength(2);
			expect(String((heard[1] as Error).message)).toContain("ENOENT jabbu.sock");
		});

		test("AC-7: the events path rejects malformed origins and caps distinct origins at 32", async () => {
			const scheduler = new ManualScheduler();
			const counts = new Map<string, number>();
			const base = serve({
				live: async () => null,
				liveSchedule: scheduler.schedule,
				onLiveSubscribers: (origin, count) => {
					counts.set(origin, count);
				},
			});
			const events = (origin: string) => fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(origin)}`);
			for (const bad of [
				"!!!",
				"discord/ch/abc",
				"discord/ch/123/t/",
				"monitor/",
				"monitor/a/b",
				"jabbu/task/",
				"review/skills/extra",
				"discord/dm/w_xyz",
			]) {
				const res = await events(bad);
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ error: "invalid_origin" });
			}
			const opened: Response[] = [];
			for (const good of [
				"monitor/m1",
				"jabbu/task/agent-1",
				"jabbu/work/lane-1",
				"review/skills",
				"web/dm/w_abcdefgh",
			]) {
				const res = await events(good);
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toStartWith("text/event-stream");
				opened.push(res);
			}
			// 27 more distinct chat origins to reach 32 channels (5 already open).
			for (let i = 0; i < 27; i += 1) {
				const res = await events(`discord/ch/${900000000000001 + i}`);
				expect(res.status).toBe(200);
				opened.push(res);
			}
			expect(scheduler.jobs).toHaveLength(32);
			const over = await events("discord/ch/900000000000099");
			expect(over.status).toBe(429);
			expect(await over.json()).toEqual({ error: "too_many_live_origins" });
			// Closing every stream frees the channels: a new origin is accepted again. The disconnect reaches the
			// server as an event (each origin's subscriber count falling to 0), so wait for that event with a bound
			// instead of hopping a fixed number of times: under load the socket close is slow to arrive.
			await Promise.all(opened.map((res) => res.body?.cancel()));
			await bounded(
				(async () => {
					for (;;) {
						if (counts.size === 32 && [...counts.values()].every((n) => n === 0)) return;
						await settle();
					}
				})(),
				"all live channels to close",
			);
			expect(scheduler.jobs).toHaveLength(0);
			const again = await events("discord/ch/900000000000099");
			expect(again.status).toBe(200);
			await again.body?.cancel();
		});
	});

	describe("finished tool steps", () => {
		const clock = {
			t: 5_000,
			now(): number {
				return this.t;
			},
		};
		const start = (id: string, name: string, intent: string): OmpEvent => ({
			type: "tool_execution_start",
			toolCallId: id,
			toolName: name,
			args: {},
			intent,
		});
		const end = (id: string, isError?: boolean): OmpEvent => ({
			type: "tool_execution_end",
			toolCallId: id,
			...(isError === undefined ? {} : { isError }),
		});

		test("AC-1: start then end puts name, summary, elapsed ms and failure in view().done", () => {
			const live = new LiveTurn(clock, "m1");
			live.feed(start("a", "read", "파일 읽기"));
			clock.t += 1_500;
			live.feed(end("a"));
			live.feed(start("b", "bash", "빌드"));
			clock.t += 200;
			live.feed(end("b", true));
			live.feed(start("c", "grep", "찾기"));
			expect(live.view()?.done).toEqual([
				{ name: "read", summary: "파일 읽기", ms: 1_500, failed: false },
				{ name: "bash", summary: "빌드", ms: 200, failed: true },
			]);
			expect(live.view()?.running.map((tool) => tool.name)).toEqual(["grep"]);
		});

		test("AC-1: from the 7th finished step on, the oldest drops", () => {
			const live = new LiveTurn(clock, "m1");
			for (let i = 1; i <= 8; i++) {
				live.feed(start(`t${i}`, `tool${i}`, `단계 ${i}`));
				live.feed(end(`t${i}`));
			}
			live.feed(start("last", "x", "진행"));
			expect(live.view()?.done.map((step) => step.name)).toEqual([
				"tool3",
				"tool4",
				"tool5",
				"tool6",
				"tool7",
				"tool8",
			]);
		});

		test("AC-2: an end with no matching start, or an empty id, leaves done alone", () => {
			const live = new LiveTurn(clock, "m1");
			live.feed(start("a", "read", "읽기"));
			live.feed(end("never-started"));
			live.feed(end(""));
			const seq = live.view()?.seq;
			expect(live.view()?.done).toEqual([]);
			live.feed(end("never-started"));
			expect(live.view()?.seq).toBe(seq as number);
		});
	});
});

describe("dashboard-live-latency", () => {
	const ORIGIN = "discord/ch/300000000000000001/t/900000000000000009";
	/** The bound of the claim: a turn start or end reaches a subscriber within this long. */
	const LATENCY_MS = 1_000;
	/** A bound on the wait for any one event, so a missed one fails the test instead of hanging it. */
	const WAIT_MS = 5_000;

	const running = (seq: number): LiveView => ({
		seq,
		updatedAt: 1_000 + seq,
		inboundId: "m1",
		text: "",
		thinking: "",
		toolCalls: [],
		running: [],
		done: [],
	});

	/** The live state the daemon would report; the test flips it to start and end a turn. */
	let state: LiveView | null = null;
	const stops: Array<() => void> = [];
	afterEach(() => {
		state = null;
		for (const stop of stops.splice(0)) stop();
	});

	interface EventReader {
		read(): Promise<{ value?: Uint8Array; done: boolean }>;
		cancel(): Promise<void>;
	}

	/** Reads `live` events off the stream until one satisfies `want`; resolves with the time it arrived. */
	async function arrival(
		reader: EventReader,
		buffer: { text: string },
		want: (live: LiveView | null) => boolean,
	): Promise<number> {
		const decoder = new TextDecoder();
		const timer = setTimeout(() => void reader.cancel(), WAIT_MS);
		try {
			for (;;) {
				const frame = /event: live\ndata: (.*)\n\n/.exec(buffer.text);
				if (frame !== null) {
					buffer.text = buffer.text.slice((frame.index ?? 0) + frame[0].length);
					if (want((JSON.parse(frame[1] as string) as { live: LiveView | null }).live)) return performance.now();
					continue;
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("the live stream ended before the expected event");
				buffer.text += decoder.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	test("AC-A3: a turn starting and a turn ending reach a live subscriber within one second", async () => {
		// The live reads run when the test fires them; each keeps the gap the server asked for (its real interval), so
		// the worst case of a change made right after a read is that gap plus the measured read and delivery.
		const reads: Array<{ ms: number; run: () => void }> = [];
		let planned = Promise.withResolvers<void>();
		const nextRead = async (): Promise<{ ms: number; run: () => void }> => {
			while (reads.length === 0) {
				planned = Promise.withResolvers<void>();
				await within(planned.promise, WAIT_MS, "the next live read planned");
			}
			return reads.shift() as { ms: number; run: () => void };
		};
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => {
				throw new Error("the page is not under test here");
			},
			live: async () => state,
			liveSchedule: (fn, ms) => {
				let cancelled = false;
				reads.push({
					ms,
					run: () => {
						if (!cancelled) fn();
					},
				});
				planned.resolve();
				return () => {
					cancelled = true;
				};
			},
		});
		stops.push(() => server.stop(true));
		const opening = fetch(
			`http://127.0.0.1:${server.port}/api/thread/live/events?origin=${encodeURIComponent(ORIGIN)}`,
		);
		// The first subscriber's read runs at once.
		const first = await nextRead();
		expect(first.ms).toBe(0);
		first.run();
		const response = await opening;
		if (response.body === null) throw new Error("no event stream body");
		const reader = response.body.getReader();
		stops.push(() => void reader.cancel());
		const buffer = { text: "" };

		// The idle answer first: the next read follows right behind it, the worst moment to change state.
		await arrival(reader, buffer, (live) => live === null);

		const toStart = await nextRead();
		state = running(1);
		const started = performance.now();
		toStart.run();
		const startedAt = await arrival(reader, buffer, (live) => live?.seq === 1);
		expect(toStart.ms + (startedAt - started)).toBeLessThan(LATENCY_MS);

		const toEnd = await nextRead();
		state = null;
		const ended = performance.now();
		toEnd.run();
		const endedAt = await arrival(reader, buffer, (live) => live === null);
		expect(toEnd.ms + (endedAt - ended)).toBeLessThan(LATENCY_MS);
	});
});
