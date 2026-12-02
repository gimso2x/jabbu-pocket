import { afterEach, expect, test } from "bun:test";
import type { LiveView } from "../src/core/live-turn";
import { startDashboardServer } from "../src/dashboard/server";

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
	const server = startDashboardServer({
		port: 0,
		hostname: "127.0.0.1",
		snapshot: async () => {
			throw new Error("the page is not under test here");
		},
		live: async () => state,
	});
	stops.push(() => server.stop(true));
	const response = await fetch(
		`http://127.0.0.1:${server.port}/api/thread/live/events?origin=${encodeURIComponent(ORIGIN)}`,
	);
	if (response.body === null) throw new Error("no event stream body");
	const reader = response.body.getReader();
	stops.push(() => void reader.cancel());
	const buffer = { text: "" };

	// The idle answer first: the next read follows right behind it, the worst moment to change state.
	await arrival(reader, buffer, (live) => live === null);

	const started = performance.now();
	state = running(1);
	const startedAt = await arrival(reader, buffer, (live) => live?.seq === 1);
	expect(startedAt - started).toBeLessThan(LATENCY_MS);

	const ended = performance.now();
	state = null;
	const endedAt = await arrival(reader, buffer, (live) => live === null);
	expect(endedAt - ended).toBeLessThan(LATENCY_MS);
});
