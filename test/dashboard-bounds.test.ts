import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readCappedText } from "../src/core/capped-body";
import { renderMarkdown } from "../src/dashboard/markdown";
import { fetchPaneUpstream, type UpstreamPaneResult } from "../src/dashboard/proxy-fetch";

describe("capped-body", () => {
	const PANE_MAX = 10 * 1024 * 1024;
	const JWKS_MAX = 1 * 1024 * 1024;
	const MIB = new Uint8Array(1024 * 1024).fill(0x61);

	/** A pull-only body (no pre-read): `pulls` counts reads asked of it, `cancelled` flips when the reader gives up. */
	function trackedBody(chunks: Uint8Array[]): {
		stream: ReadableStream<Uint8Array>;
		pulls: number;
		cancelled: boolean;
	} {
		const state = { stream: undefined as unknown as ReadableStream<Uint8Array>, pulls: 0, cancelled: false };
		let next = 0;
		state.stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					state.pulls += 1;
					const chunk = chunks[next++];
					if (chunk === undefined) controller.close();
					else controller.enqueue(chunk);
				},
				cancel() {
					state.cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		return state;
	}

	let restore: (() => void) | undefined;
	afterEach(() => {
		restore?.();
		restore = undefined;
	});

	/** Every `fetch` answers with `respond()`; restored after the test. */
	function stubFetch(respond: () => Response): void {
		const spy = spyOn(globalThis, "fetch").mockImplementation((async () => respond()) as unknown as typeof fetch);
		restore = () => spy.mockRestore();
	}

	async function paneRead(): Promise<{ result: UpstreamPaneResult; errors: string[] }> {
		const errors: string[] = [];
		const result = await fetchPaneUpstream("http://herdr.test/api/pane", "http://herdr.test", {
			onError: (error) => errors.push(error),
		});
		return { result, errors };
	}

	describe("capped body read: upstream pane", () => {
		test("a declared length past the cap fails before any byte is read", async () => {
			const body = trackedBody([MIB]);
			stubFetch(() => new Response(body.stream, { headers: { "content-length": String(PANE_MAX + 1) } }));
			const { result, errors } = await paneRead();
			expect(result).toEqual({ ok: false });
			expect(errors).toEqual([`Error: upstream body too large: ${PANE_MAX + 1} bytes`]);
			expect(body.pulls).toBe(0);
		});

		test("a body growing past the cap while read is cancelled and fails", async () => {
			const body = trackedBody(Array.from({ length: 11 }, () => MIB));
			stubFetch(() => new Response(body.stream));
			const { result, errors } = await paneRead();
			expect(result).toEqual({ ok: false });
			expect(errors).toEqual([`Error: upstream body over ${PANE_MAX} bytes`]);
			expect(body.cancelled).toBe(true);
		});

		test("a body within the cap comes back whole, multibyte text split across chunks intact", async () => {
			const bytes = new TextEncoder().encode('{"text":"가나다"}');
			const body = trackedBody([bytes.slice(0, 10), bytes.slice(10)]);
			stubFetch(() => new Response(body.stream, { status: 200 }));
			const { result, errors } = await paneRead();
			expect(result).toEqual({ ok: true, status: 200, body: '{"text":"가나다"}' });
			expect(errors).toEqual([]);
		});
	});

	describe("readCappedText: the error text names its source", () => {
		test("declared past the cap → `<label> body too large: <n> bytes`, nothing read", async () => {
			const body = trackedBody([MIB]);
			const res = new Response(body.stream, { headers: { "content-length": String(JWKS_MAX + 1) } });
			await expect(readCappedText(res, JWKS_MAX, "jwks")).rejects.toThrow(`jwks body too large: ${JWKS_MAX + 1} bytes`);
			expect(body.pulls).toBe(0);
		});

		test("grown past the cap while read → `<label> body over <max> bytes`, reader cancelled", async () => {
			const body = trackedBody([MIB, new Uint8Array(1).fill(0x61)]);
			await expect(readCappedText(new Response(body.stream), JWKS_MAX, "jwks")).rejects.toThrow(
				`jwks body over ${JWKS_MAX} bytes`,
			);
			expect(body.cancelled).toBe(true);
		});

		test("exactly at the cap → the body as text", async () => {
			const body = trackedBody([MIB]);
			expect(await readCappedText(new Response(body.stream), JWKS_MAX, "jwks")).toBe("a".repeat(JWKS_MAX));
		});
	});
});

// One message goes through this renderer on the dashboard's page script. Its work per message must stay linear and its
// recursion bounded: a hostile message must neither overflow the stack nor hold the event loop for seconds.
describe("markdown-bounds", () => {
	const ms = (run: () => void): number => {
		const started = performance.now();
		run();
		return performance.now() - started;
	};

	const blockquoteCount = (html: string): number => (html.match(/<blockquote>/g) ?? []).length;

	describe("markdown rendering is bounded for one message", () => {
		test("a long `>` run is drawn flat instead of recursing once per character", () => {
			const source = `${">".repeat(200_000)}x`;
			let html = "";
			// Before the cap this was `RangeError: Maximum call stack size exceeded`.
			expect(() => {
				html = renderMarkdown(source);
			}).not.toThrow();
			expect(blockquoteCount(html)).toBe(16);
			expect(html).toContain("&gt;");
			// Shallow quotes render as before.
			expect(blockquoteCount(renderMarkdown("> a\n> > b\n> c"))).toBe(2);
		});

		test("unmatched emphasis runs do not cost quadratic time", () => {
			for (const marker of ["**a ", "__a ", "~~a "]) {
				const source = marker.repeat(16_000); // 64 KiB of opening markers with no closer
				// These took 9–10 s before the emphasis span was capped.
				expect(ms(() => renderMarkdown(source))).toBeLessThan(5_000);
			}
		});

		test("a long run of `[` does not cost quadratic time", () => {
			// Took ~11 s before the link text was capped (every `[` scanned to the end of the line).
			expect(ms(() => renderMarkdown(`${"[".repeat(40_000)}x`))).toBeLessThan(5_000);
		});

		test("the caps only move the edge of what is paired", () => {
			const link = (n: number): string => `[${"가".repeat(n)}](https://example.test/a)`;
			expect(renderMarkdown(link(500))).toContain('<a href="https://example.test/a"');
			expect(renderMarkdown(link(600))).not.toContain("<a href=");
			expect(renderMarkdown(`[x](https://example.test/${"a".repeat(2_200)})`)).not.toContain("<a href=");
			expect(renderMarkdown(`**${"가".repeat(900)}**`)).toContain("<strong>");
			expect(renderMarkdown(`**${"가".repeat(1_200)}**`)).not.toContain("<strong>");
			expect(renderMarkdown(`\`${"가".repeat(900)}\``)).toContain("<code>");
			expect(renderMarkdown(`\`${"가".repeat(1_200)}\``)).not.toContain("<code>");
			expect(renderMarkdown("`` ` ``")).toBe("<p><code>`</code></p>");
			expect(renderMarkdown("**bold** _em_ ~~del~~ `code`")).toBe(
				"<p><strong>bold</strong> <em>em</em> <del>del</del> <code>code</code></p>",
			);
		});

		test("long backtick runs and fence prefixes stay linear", () => {
			expect(ms(() => renderMarkdown(`a ${"`".repeat(200_000)}x`))).toBeLessThan(5_000);
			expect(ms(() => renderMarkdown(`${"```"}${" ".repeat(20_000)}\``))).toBeLessThan(5_000);
			expect(ms(() => renderMarkdown(`${"~".repeat(20_000)}\``))).toBeLessThan(5_000);
		});
	});
});
