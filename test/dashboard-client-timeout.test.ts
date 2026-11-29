import { describe, expect, test } from "bun:test";
import { FETCH_TIMEOUT_CLIENT } from "../src/dashboard/client-ui-helpers";
import { SCRIPT } from "../src/dashboard/html";
import { CHAT_SCRIPT } from "../src/web/chat-client";

/** The shipped helper as a callable, driven by `stubFetch`. */
function loadFetchTimeout(
	stubFetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
): (url: string, init: Record<string, unknown>, ms: number) => Promise<Response> {
	const factory = new Function(
		"fetch",
		"setTimeout",
		"clearTimeout",
		`${FETCH_TIMEOUT_CLIENT}; return fetchTimeout;`,
	) as (...args: unknown[]) => unknown;
	return factory(stubFetch, setTimeout, clearTimeout) as (
		url: string,
		init: Record<string, unknown>,
		ms: number,
	) => Promise<Response>;
}

/** A fetch that only settles when its signal aborts (a server that never answers). */
function hangingFetch(_url: string, init: { signal: AbortSignal }): Promise<Response> {
	return new Promise((_resolve, reject) => {
		init.signal.addEventListener("abort", () => reject(new DOMException("The operation timed out", "TimeoutError")), {
			once: true,
		});
	});
}

describe("fetchTimeout", () => {
	test("a server that never answers rejects within the budget", async () => {
		const fetchTimeout = loadFetchTimeout(hangingFetch);
		// Race with a deadline: `await expect(neverSettling).rejects` hangs Bun's runner past its test timeout,
		// so the timeout branch below is what fails a helper that never aborts.
		const outcome = await Promise.race([
			fetchTimeout("http://127.0.0.1/x", {}, 50).then(
				() => "resolved" as const,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			),
			// sleep-ok: the 1 s deadline is the assertion itself — it fires only when the helper never aborts.
			new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1000)),
		]);
		expect(outcome).toContain("timed out");
	}, 5000);

	test("a fast response passes through", async () => {
		const fetchTimeout = loadFetchTimeout(async () => new Response("{}", { status: 200 }));
		const res = await fetchTimeout("http://127.0.0.1/x", { cache: "no-store" }, 8000);
		expect(res.status).toBe(200);
	});

	test("every dashboard and chat fetch site reads through fetchTimeout", () => {
		// Dashboard page script: pane, monitor, diff, task-work load/auth/send, trace load.
		for (const site of [
			`fetchTimeout(path + "?" + query.toString(), { cache: "no-store" }, 8000)`,
			`fetchTimeout("api/monitor/detail?" + new URLSearchParams({ id: id }).toString(), { cache: "no-store" }, 8000)`,
			`fetchTimeout("api/diff?" + query.toString(), { cache: "no-store" }, 8000)`,
			`fetchTimeout(w.url + (before ? "&before=" + encodeURIComponent(before) : ""), { cache: "no-store" }, 8000)`,
			`fetchTimeout("api/web/conversations", { cache: "no-store", credentials: "same-origin" }, 8000)`,
			`fetchTimeout("api/web/task/" + encodeURIComponent(w.id) + "/" + action, {`,
			`fetchTimeout(url, { cache: "no-store" }, 8000)`,
		]) {
			expect(SCRIPT).toContain(site);
		}
		expect(SCRIPT).toContain("}, 30000);");
		// getSnapshot keeps its own 8 s abort and is the only bare fetch left in the page script.
		expect(SCRIPT).toContain("signal: controller.signal");
		expect(SCRIPT).not.toContain(`fetch(path + "?" + query.toString()`);
		expect(SCRIPT).not.toContain(`fetch("api/diff?" + query.toString()`);
		// Chat script: reads and posts both go through it.
		expect(CHAT_SCRIPT).toContain(`fetchTimeout(path, { credentials: "same-origin", cache: "no-store" }, 8000)`);
		expect(CHAT_SCRIPT).toContain("}, 30000);");
		expect(CHAT_SCRIPT).not.toContain(`fetch(path, { credentials: "same-origin", cache: "no-store" })`);
	});
});
