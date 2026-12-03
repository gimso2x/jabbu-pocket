import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { eventStream } from "../src/dashboard/event-stream";
import { handleWebStream } from "../src/web/stream";

let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-web-stream-lifetime-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

/** Opens a stream with the real `eventStream` and a `maxMs` lifetime; resolves true once the stream closes. */
async function closesWithin(maxMs: number): Promise<boolean> {
	const abort = new AbortController();
	const response = handleWebStream(
		new Request("http://x/api/web/stream", { signal: abort.signal }),
		new URL("http://x/api/web/stream?after=0&afterEdited=0"),
		{ streamSchedule: () => () => {}, streamMaxMs: maxMs, keepAliveMs: 60_000 },
		{ id: "b", homeDir: home } as never,
		false,
		{},
		eventStream,
	);
	const reader = response.body?.getReader();
	if (reader === undefined) return false;
	try {
		// sleep-ok: bounded wait for the stream-close event (the read resolves when the lifetime fires), not a fixed sleep
		const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000));
		const closed = (async (): Promise<true> => {
			for (;;) {
				const { done } = await reader.read();
				if (done) return true;
			}
		})();
		return await Promise.race([closed, timeout]);
	} finally {
		abort.abort();
		await reader.cancel().catch(() => {});
	}
}

describe("web stream absolute lifetime", () => {
	test("a stream closes once it reaches its lifetime, for any short lifetime", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 20, max: 200 }), async (maxMs) => {
				expect(await closesWithin(maxMs)).toBe(true);
			}),
			{ seed: 20261202, numRuns: 10 },
		);
	});
});
