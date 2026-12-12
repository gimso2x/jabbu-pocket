import { describe, expect, test } from "bun:test";
import type { ProcResult, PrTools } from "../src/lanes/pr";
import { PR_WATCH_IGNORE, prWatchPass } from "../src/lanes/pr-watch";
import { type Graphql, ghGraphqlOf, PR_PROBE_FULL_MS, probePass } from "../src/lanes/pr-watch-probe";
import type { LanePrWatch } from "../src/store/lane-meta";

// PR 감시의 GraphQL 변경 프로브: 바뀐 것이 없으면 상세 REST 읽기(`fetchPr`)를 건너뛰고, 프로브가 실패하거나 마지막
// 상세 읽기에서 30분이 지나면 기존 REST 읽기로 돌아간다. gh는 가짜이고 GitHub에 닿지 않는다.

const REPO = "acme/app";
const REF = { repo: REPO, number: 7 };
const PR_URL = `https://github.com/${REPO}/pull/7`;
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const T0 = "2026-12-12T00:00:00.000Z";
const after = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();
const WHO = { self: "me", ignore: PR_WATCH_IGNORE };

const comment = (id: number, by: string) => ({
	id,
	user: { login: by },
	html_url: `${PR_URL}#c${id}`,
	body: "고쳐 주세요",
	updated_at: T0,
});

type FakeRest = { readonly calls: string[]; readonly api: (endpoint: string) => Promise<unknown> };
type FakeGraphql = { readonly queries: string[]; readonly graphql: Graphql };

/** 상세 읽기(`fetchPr`)가 부르는 끝점만 답하는 가짜 REST와 그 호출 목록. */
function fakeRest(pr: {
	head: string;
	state?: "open" | "closed";
	merged?: boolean;
	comments?: unknown[];
	checks?: { id: number; name: string; conclusion: string }[];
}): FakeRest {
	const calls: string[] = [];
	const api = async (endpoint: string): Promise<unknown> => {
		calls.push(endpoint);
		const [path = ""] = endpoint.split("?");
		const pull = `repos/${REPO}/pulls/7`;
		const issue = `repos/${REPO}/issues/7`;
		if (path === pull) {
			return {
				state: pr.state ?? "open",
				merged: pr.merged ?? false,
				merge_commit_sha: null,
				head: { sha: pr.head },
				html_url: PR_URL,
			};
		}
		if (path === `${issue}/comments`) return pr.comments ?? [];
		if (path === `${pull}/comments` || path === `${pull}/reviews` || path === `${issue}/timeline`) return [];
		if (path === `${pull}/commits`) {
			return [
				{
					sha: pr.head,
					author: { login: "stranger" },
					committer: { login: "stranger" },
					commit: { author: { email: "" } },
				},
			];
		}
		if (path === `repos/${REPO}/commits/${pr.head}/check-runs`) {
			const rows = (pr.checks ?? []).map((check) => ({
				...check,
				html_url: `${PR_URL}#check${check.id}`,
				head_sha: pr.head,
			}));
			return { total_count: rows.length, check_runs: rows };
		}
		if (path === `repos/${REPO}/commits/${pr.head}/statuses`) return [];
		throw new Error(`unexpected endpoint ${endpoint}`);
	};
	return { calls, api };
}

/** `gh api graphql`의 가짜: PR 하나의 head·상태·갱신 시각·CI 롤업만 돌려준다. */
function fakeGraphql(pr: { head: string; state?: string; updatedAt: string; checks?: string | null }): FakeGraphql {
	const queries: string[] = [];
	const graphql = async (query: string): Promise<unknown> => {
		queries.push(query);
		return {
			data: {
				repository: {
					pullRequest: {
						headRefOid: pr.head,
						state: pr.state ?? "OPEN",
						updatedAt: pr.updatedAt,
						commits: { nodes: [{ commit: { statusCheckRollup: { state: pr.checks ?? null } } }] },
					},
				},
			},
		};
	};
	return { queries, graphql };
}

const cursor = (over: Partial<LanePrWatch> = {}): LanePrWatch => ({
	head: HEAD,
	commits: [HEAD],
	seen: [],
	state: "open",
	polledAt: T0,
	fullAt: T0,
	probe: { updatedAt: T0, checks: "SUCCESS" },
	...over,
});

const runPass = async (pr: { rest: FakeRest; graphql?: Graphql; prev?: LanePrWatch; now: string }) =>
	prWatchPass({
		api: pr.rest.api,
		ref: REF,
		prev: pr.prev,
		who: WHO,
		now: pr.now,
		...(pr.graphql === undefined ? {} : { probe: pr.graphql }),
	});

describe("prWatchPass + GraphQL 변경 프로브", () => {
	test("변경이 없으면 GraphQL 한 번만 읽고 상세 REST는 부르지 않는다", async () => {
		const rest = fakeRest({ head: HEAD });
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "SUCCESS" });
		const now = after(PR_PROBE_FULL_MS - 1_000);
		const pass = await runPass({ rest, graphql: gql.graphql, prev: cursor(), now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events).toEqual([]);
		expect(rest.calls).toEqual([]);
		expect(gql.queries.length).toBe(1);
		expect(pass.entry.polledAt).toBe(now);
		// 상세 읽기 시각은 그대로라 30분 주기가 미뤄지지 않는다.
		expect(pass.entry.fullAt).toBe(T0);
		expect(pass.entry.probe).toEqual({ updatedAt: T0, checks: "SUCCESS" });
		expect(pass.entry.seen).toEqual([]);
	});

	test("프로브가 변경을 보면 그 PR만 상세를 읽고 새 댓글·head 이동을 낸다", async () => {
		const rest = fakeRest({ head: NEXT, comments: [comment(11, "stranger")] });
		const gql = fakeGraphql({ head: NEXT, updatedAt: after(60_000), checks: "SUCCESS" });
		const now = after(10 * 60_000);
		const pass = await runPass({ rest, graphql: gql.graphql, prev: cursor(), now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events.map((event) => event.kind)).toEqual(["feedback", "head-moved"]);
		expect(rest.calls.some((call) => call.startsWith(`repos/${REPO}/issues/7/comments`))).toBe(true);
		expect(gql.queries.length).toBe(1);
		expect(pass.entry.head).toBe(NEXT);
		expect(pass.entry.fullAt).toBe(now);
		expect(pass.entry.probe).toEqual({ updatedAt: after(60_000), checks: "SUCCESS" });
	});

	test("갱신 시각이 같아도 CI 롤업이 달라지면 상세를 읽어 실패 체크를 낸다", async () => {
		const rest = fakeRest({
			head: HEAD,
			checks: [{ id: 5, name: "test", conclusion: "failure" }],
		});
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "FAILURE" });
		const pass = await runPass({ rest, graphql: gql.graphql, prev: cursor(), now: after(10 * 60_000) });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events.map((event) => event.kind)).toEqual(["ci-fail"]);
		expect(rest.calls.length).toBeGreaterThan(0);
		expect(pass.entry.probe).toEqual({ updatedAt: T0, checks: "FAILURE" });
	});

	test("프로브가 실패하면 기존 REST 읽기로 폴백한다", async () => {
		const rest = fakeRest({ head: HEAD, comments: [comment(12, "stranger")] });
		const graphql = async (): Promise<unknown> => {
			throw new Error("gh api graphql: exit 1: HTTP 502");
		};
		const now = after(10 * 60_000);
		const pass = await runPass({ rest, graphql, prev: cursor(), now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events.map((event) => event.kind)).toEqual(["feedback"]);
		expect(rest.calls.some((call) => call.startsWith(`repos/${REPO}/issues/7/comments`))).toBe(true);
		expect(pass.entry.fullAt).toBe(now);
		// 프로브를 못 믿었으니 마크는 남기지 않는다: 다음 패스가 읽고 마크를 새로 남긴다.
		expect(pass.entry.probe).toBeUndefined();
	});

	test("마지막 상세 읽기에서 30분이 지나면 프로브가 같아도 상세를 다시 읽는다", async () => {
		const rest = fakeRest({ head: HEAD });
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "SUCCESS" });
		const now = after(PR_PROBE_FULL_MS);
		const pass = await runPass({ rest, graphql: gql.graphql, prev: cursor(), now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events).toEqual([]);
		expect(rest.calls.some((call) => call.startsWith(`repos/${REPO}/issues/7/comments`))).toBe(true);
		expect(gql.queries.length).toBe(1);
		expect(pass.entry.fullAt).toBe(now);
		expect(pass.entry.probe).toEqual({ updatedAt: T0, checks: "SUCCESS" });
	});

	test("마크가 없는 옛 커서는 한 번 상세를 읽고 마크를 남긴다", async () => {
		const rest = fakeRest({ head: HEAD });
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "SUCCESS" });
		const prev = cursor({ probe: undefined });
		const now = after(10 * 60_000);
		const pass = await runPass({ rest, graphql: gql.graphql, prev, now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(rest.calls.length).toBeGreaterThan(0);
		expect(pass.entry.probe).toEqual({ updatedAt: T0, checks: "SUCCESS" });
		expect(pass.entry.fullAt).toBe(now);
	});

	test("첫 읽기는 프로브를 한 번 보태 기준선을 남긴다", async () => {
		const rest = fakeRest({ head: HEAD });
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "SUCCESS" });
		const now = after(10 * 60_000);
		const pass = await runPass({ rest, graphql: gql.graphql, now });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events.map((event) => event.kind)).toEqual(["baseline"]);
		expect(pass.entry.polledAt).toBe(now);
		expect(pass.entry.fullAt).toBe(now);
		expect(pass.entry.probe).toEqual({ updatedAt: T0, checks: "SUCCESS" });
	});

	test("프로브 없이 부르면 예전처럼 상세를 읽고 마크는 남기지 않는다", async () => {
		const rest = fakeRest({ head: HEAD, comments: [comment(13, "stranger")] });
		const pass = await runPass({ rest, prev: cursor(), now: after(10 * 60_000) });
		expect(pass.ok).toBe(true);
		if (!pass.ok) return;
		expect(pass.events.map((event) => event.kind)).toEqual(["feedback"]);
		expect(pass.entry.probe).toBeUndefined();
	});
});

describe("probePass", () => {
	test("모자란 GraphQL 응답은 상세 읽기로 넘긴다", async () => {
		const graphql = async (): Promise<unknown> => ({ data: { repository: null } });
		const result = await probePass({ graphql, ref: REF, prev: cursor(), now: after(60_000) });
		expect(result).toEqual({ same: false });
	});

	test("바뀐 것이 없으면 상세 읽기 시각을 그대로 두고 polledAt만 옮긴다", async () => {
		const gql = fakeGraphql({ head: HEAD, updatedAt: T0, checks: "SUCCESS" });
		const now = after(60_000);
		const result = await probePass({ graphql: gql.graphql, ref: REF, prev: cursor(), now });
		expect(result.same).toBe(true);
		if (!result.same) return;
		expect(result.entry).toEqual({ ...cursor(), polledAt: now });
	});
});

describe("ghGraphqlOf", () => {
	const runner = (result: ProcResult, argv: string[][]): PrTools => ({
		git: async () => {
			throw new Error("git is not called by a probe");
		},
		gh: async (args) => {
			argv.push(args);
			return result;
		},
	});
	const invocation = { cwd: process.cwd(), signal: new AbortController().signal };

	test("질의와 변수를 gh api graphql 인자로 싣고 PR 번호는 정수로 넘긴다", async () => {
		const argv: string[][] = [];
		const graphql = ghGraphqlOf(runner({ code: 0, stdout: '{"data":{}}', stderr: "" }, argv), invocation);
		await graphql("query($owner: String!) { x }", { owner: "acme", name: "app", number: 7 });
		expect(argv[0]?.slice(0, 4)).toEqual(["api", "graphql", "-f", "query=query($owner: String!) { x }"]);
		expect(argv[0]).toContain("owner=acme");
		expect(argv[0]).toContain("name=app");
		const at = argv[0]?.indexOf("-F") ?? -1;
		expect(at).toBeGreaterThan(0);
		expect(argv[0]?.slice(at, at + 2)).toEqual(["-F", "number=7"]);
	});

	test("gh가 실패하면 stderr의 앞부분을 실은 오류를 던진다", async () => {
		const graphql = ghGraphqlOf(runner({ code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" }, []), invocation);
		await expect(graphql("query { x }", {})).rejects.toThrow("exit 1: HTTP 401: Bad credentials");
	});

	test("JSON이 아니면 오류를 던진다", async () => {
		const graphql = ghGraphqlOf(runner({ code: 0, stdout: "not json", stderr: "" }, []), invocation);
		await expect(graphql("query { x }", {})).rejects.toThrow("invalid JSON");
	});
});
