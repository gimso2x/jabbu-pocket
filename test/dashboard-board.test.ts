import { afterEach, describe, expect, test } from "bun:test";
import { renderConversation } from "../src/dashboard/detail";
import { eventStream } from "../src/dashboard/event-stream";
import { SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { renderMarkdown } from "../src/dashboard/markdown";
import { closeReadDbs } from "../src/dashboard/read-db";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard detail rendering", () => {
	const CONVERSATION = {
		history_id: "h1",
		source: "session",
		cursor: "c-older",
		turns: [{ role: "user", ts: "2026-11-04T00:00:00Z", parts: [{ kind: "text", text: "hello" }] }],
	};

	const SNAPSHOT: DashboardSnapshot = {
		generatedAt: "2026-11-04T09:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: { ok: false, error: "no daemon" },
		turns: { ok: true, items: [], threads: [] },
		tasks: {
			ok: true,
			items: [
				{
					taskId: "T-20261104-07",
					title: "보드 통합",
					risk: "L2",
					status: "working",
					host: "local",
					agent: "t-20261104-07",
					runtime: "headless",
					branch: "task/T-20261104-07",
					open: true,
					updatedAt: "2026-11-04T09:00:00+09:00",
					acChecked: 3,
					acTotal: 13,
				},
			],
		},
		lanes: { ok: true, items: [] },
		approvals: {
			ok: true,
			items: [],
			recent: [],
			stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
		},
		monitors: { ok: true, items: [] },
		alerts: { ok: true, items: [] },
		gates: { ok: true, items: [] },
		backup: { ok: true, offsite: null },
		jobs: { ok: true, items: [] },
	};

	const HOSTILE =
		"<script>alert(1)</script>\n\n![x](https://evil/x.png)\n\n[ok](https://example.test/a) [bad](javascript:alert(1))";

	test("AC-8: message markdown never yields a running script or a remote image", () => {
		const html = renderMarkdown(HOSTILE);
		expect(html).not.toMatch(/<script/i);
		expect(html).not.toMatch(/<img/i);
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).toContain('<a href="https://example.test/a" target="_blank" rel="noopener noreferrer">ok</a>');
		expect(html).not.toContain('href="javascript');
		const conversation = renderConversation(
			{
				turns: [
					{
						role: "assistant",
						ts: 0,
						parts: [
							{ kind: "text", text: HOSTILE },
							{ kind: "tool", name: "<b>x</b>", summary: "<img src=x>", output: "<script>1</script>" },
							{ kind: "image", ref: "https://evil/x.png" },
						],
					},
				],
				cursor: '"><script>',
			},
			"<i>omp</i>",
			renderMarkdown,
			0,
		);
		expect(conversation).not.toMatch(/<script|<img|<i>omp/i);
		expect(renderMarkdown("```\n<script>x</script>\n```\n| a | <b> |\n|---|---|\n| 1 | 2 |")).not.toMatch(
			/<script|<b>/,
		);
	});

	test("the page's inline script ships the same renderers the server uses", () => {
		const client = new Function(
			"document",
			"setInterval",
			`${SCRIPT}\nreturn { renderDashboardMain, renderConversation, renderMarkdown };`,
		)({ getElementById: () => ({}) }, () => 0) as {
			renderDashboardMain: typeof renderDashboardMain;
			renderConversation: typeof renderConversation;
			renderMarkdown: typeof renderMarkdown;
		};
		expect(client.renderDashboardMain(SNAPSHOT, 0)).toBe(renderDashboardMain(SNAPSHOT, 0));
		expect(client.renderMarkdown(HOSTILE)).toBe(renderMarkdown(HOSTILE));
		expect(client.renderConversation(CONVERSATION, "omp", client.renderMarkdown, 0)).toBe(
			renderConversation(CONVERSATION, "omp", renderMarkdown, 0),
		);
	});
});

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
