import { describe, expect, test } from "bun:test";
import { type Api, ghApiOf, ghGraphqlOf, PartialRead, readRows, shaped } from "../src/lanes/gh-read";
import type { PrTools } from "../src/lanes/pr";
import { PR_WATCH_IGNORE, probePass, prWatchPass } from "../src/lanes/pr-watch";

// GitHub 읽기 하나(`gh-read.ts`)의 부정 시험: 실패한 호출, 모양이 틀린 답, 다 읽지 못한 목록은 던진다. gh는 가짜다.

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const URL_OF_PR = "https://github.com/acme/app/pull/7";

describe("shaped", () => {
	const row = { id: 1, n: 1.5, s: "x", b: false, o: {}, l: [], so: null, oo: null };
	const shape = {
		id: "id",
		n: "number",
		s: "string",
		b: "boolean",
		o: "object",
		l: "list",
		so: "string?",
		oo: "object?",
	} as const;

	test("a row whose fields all have their type is returned as it is", () => {
		expect(shaped(row, shape, "bad")).toBe(row);
	});

	for (const [name, change] of [
		["a fraction as an id", { id: 1.5 }],
		["an id past the safe integers", { id: 2 ** 53 }],
		["a number as text", { n: "1" }],
		["null for a string", { s: null }],
		["a missing nullable string", { so: undefined }],
		["a list for an object", { o: [] }],
		["a list for a nullable object", { oo: [] }],
		["an object for a list", { l: {} }],
	] as const) {
		test(`rejects ${name}`, () => {
			expect(() => shaped({ ...row, ...change }, shape, "bad row")).toThrow("bad row");
		});
	}

	test("rejects a value that is no row", () => {
		for (const value of [null, undefined, [], "x", 1]) expect(() => shaped(value, {}, "bad row")).toThrow("bad row");
	});
});

describe("a gh call", () => {
	const toolsOf = (code: number, stdout: string, stderr = ""): PrTools =>
		({ gh: async () => ({ code, stdout, stderr }) }) as unknown as PrTools;
	const run = { cwd: "/", signal: new AbortController().signal };

	test("rejects a failed call with gh's own words, which the landing reads the rate limit from", async () => {
		const tools = toolsOf(1, "", "gh: API rate limit exceeded (HTTP 403)\n");
		await expect(ghApiOf(tools, run)("user")).rejects.toThrow(
			"gh api user: exit 1: gh: API rate limit exceeded (HTTP 403)",
		);
		await expect(ghGraphqlOf(tools, run)("query", {})).rejects.toThrow(
			"gh api graphql: exit 1: gh: API rate limit exceeded (HTTP 403)",
		);
	});

	test("hands gh the caller's directory and stop signal", async () => {
		const seen: unknown[] = [];
		const tools: PrTools = {
			git: () => Promise.reject(new Error("no git here")),
			gh: async (_argv, options) => {
				seen.push(options);
				return { code: 0, stdout: "{}", stderr: "" };
			},
		};
		await ghApiOf(tools, run)("user");
		await ghGraphqlOf(tools, run)("query", {});
		expect(seen).toHaveLength(2);
		for (const options of seen) expect(options).toMatchObject({ cwd: run.cwd, signal: run.signal });
	});

	test("rejects an answer that is no JSON", async () => {
		await expect(ghApiOf(toolsOf(0, "<html>"), run)("user")).rejects.toThrow("gh api user: invalid JSON");
		await expect(ghGraphqlOf(toolsOf(0, ""), run)("query", {})).rejects.toThrow("gh api graphql: invalid JSON");
	});
});

describe("a listing", () => {
	/** `count` rows, served by the page. */
	const listing = (count: number): Api & { calls: number } => {
		const api = async (endpoint: string) => {
			api.calls++;
			const page = Number(new URL(endpoint, "https://x").searchParams.get("page"));
			return Array.from({ length: count }, (_, i) => i).slice((page - 1) * 100, page * 100);
		};
		api.calls = 0;
		return api;
	};

	test("a read that must be whole rejects rows past its last page, and takes exactly the limit", async () => {
		await expect(readRows(listing(201), "x", { max: 2, whole: true })).rejects.toBeInstanceOf(PartialRead);
		expect(await readRows(listing(200), "x", { max: 2, whole: true })).toHaveLength(200);
	});

	test("a capped read leaves the rest out and does not ask for it", async () => {
		const api = listing(250);
		expect(await readRows(api, "x", { max: 2, whole: false })).toHaveLength(200);
		expect(api.calls).toBe(2);
	});

	test("rejects a page that is no list", async () => {
		await expect(readRows(async () => ({}), "x", { max: 2, whole: true })).rejects.toThrow("incomplete page");
	});
});

describe("a pr-watch pass rejects a malformed answer whole", () => {
	const pull = { head: { sha: HEAD }, state: "open", merged: false, html_url: URL_OF_PR };
	const commit = { sha: HEAD, commit: {}, author: { login: "ann" }, committer: { login: "ann" } };
	const comment = { id: 1, body: "hi", html_url: URL_OF_PR, user: { login: "ann" } };
	const good: Record<string, unknown> = {
		"pulls/7": pull,
		"issues/7/comments": [comment],
		"pulls/7/comments": [comment],
		"pulls/7/reviews": [{ ...comment, state: "APPROVED" }],
		"issues/7/timeline": [{ event: "review_dismissed", id: 1, dismissed_review: { review_id: 1 } }],
		"pulls/7/commits": [commit],
		[`commits/${HEAD}/check-runs`]: {
			total_count: 1,
			check_runs: [{ id: 1, name: "test", html_url: URL_OF_PR, conclusion: "failure", head_sha: HEAD }],
		},
		[`commits/${HEAD}/statuses`]: [{ id: 1, state: "success", context: "ci", target_url: null }],
		[`compare/${OLD}...${HEAD}`]: { commits: [commit], status: "ahead" },
	};
	const prev = { head: OLD, commits: [OLD], seen: [], state: "open", polledAt: "2026-01-01T00:00:00.000Z" } as const;
	const passOver = (change: Record<string, unknown>) =>
		prWatchPass({
			api: async (endpoint) => ({ ...good, ...change })[(endpoint.split("?")[0] ?? "").replace("repos/acme/app/", "")],
			ref: { repo: "acme/app", number: 7 },
			prev: { ...prev, commits: [...prev.commits], seen: [] },
			who: { self: "me", ignore: PR_WATCH_IGNORE },
			now: "2026-01-01T00:10:00.000Z",
		});

	test("the good answers make a pass with news", async () => {
		const pass = await passOver({});
		expect(pass.ok && pass.events.map((event) => event.kind)).toEqual([
			"feedback",
			"feedback",
			"feedback",
			"feedback",
			"head-moved",
			"ci-fail",
		]);
	});

	for (const [key, answer, reason] of [
		["pulls/7", { ...pull, head: { sha: [HEAD] } }, "incomplete pull request"],
		["pulls/7", { ...pull, state: "constructor" }, "incomplete pull request"],
		["issues/7/comments", [{ ...comment, id: 1.5 }], "incomplete comment"],
		["issues/7/comments", [{ ...comment, body: 1 }], "incomplete comment"],
		["pulls/7/comments", [{ ...comment, user: "ann" }], "incomplete review comment"],
		["pulls/7/reviews", [{ ...comment, state: "constructor" }], "incomplete review"],
		["issues/7/timeline", [{ event: "review_dismissed", id: 1 }], "incomplete timeline event"],
		["pulls/7/commits", [{ ...commit, sha: "short" }], "incomplete commit"],
		[`commits/${HEAD}/check-runs`, { total_count: 2, check_runs: [] }, "incomplete check runs"],
		[`commits/${HEAD}/statuses`, [{ id: 1, state: "success", context: "ci" }], "incomplete statuses"],
	] as const) {
		test(`rejects ${key}: ${reason}, ${JSON.stringify(answer).slice(0, 60)}`, async () => {
			expect(await passOver({ [key]: answer })).toEqual({ ok: false, reason });
		});
	}

	test("rejects a compare without its status when the head is past the commit list", async () => {
		const change = { "pulls/7/commits": [], [`compare/${OLD}...${HEAD}`]: { commits: [commit] } };
		expect(await passOver(change)).toEqual({ ok: false, reason: "incomplete compare" });
	});

	test("a probe answer without the PR, or with a field missing, is refused: the full read decides", async () => {
		for (const pullRequest of [
			undefined,
			null,
			{ headRefOid: HEAD, state: "OPEN" },
			{ headRefOid: HEAD, updatedAt: "u" },
		]) {
			const graphql = async () => ({ data: { repository: { pullRequest } } });
			const input = { graphql, ref: { repo: "acme/app", number: 7 }, prev: undefined, now: "2026-01-01T00:00:00.000Z" };
			expect(await probePass(input)).toEqual({ same: false });
		}
	});
});
