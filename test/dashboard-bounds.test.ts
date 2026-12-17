import { describe, expect, test } from "bun:test";
import { readCappedText } from "../src/core/capped-body";
import { renderMarkdown } from "../src/dashboard/markdown";

describe("capped-body", () => {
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
