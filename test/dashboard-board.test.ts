import { afterEach, describe, expect, test } from "bun:test";
import { eventStream } from "../src/dashboard/event-stream";
import { closeReadDbs } from "../src/dashboard/read-db";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard-event-stream", () => {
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
});
