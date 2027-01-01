import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { DiscordChannelConfig, JabbuConfig } from "../src/config";
import { DiscordChannel } from "../src/discord/channel";
import { type Api as CiApi, ghApiOf } from "../src/lanes/gh-read";
import { type PrWatchCtx, PrWatchRunner } from "../src/lanes/manager-pr-watch";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { ProcResult, ProcRunner, PrTools } from "../src/lanes/pr";
import { type CiVerdict, GITHUB_ACTIONS_APP_ID, readCi } from "../src/lanes/pr-ci";
import {
	diffPr,
	excerpt,
	PR_WATCH_IGNORE,
	PR_WATCH_INTERVAL_MS,
	parsePrRef,
	prWatchLine,
	prWatchPass,
} from "../src/lanes/pr-watch";
import { parsePrWatchCommand } from "../src/lanes/trigger";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { LanePrWatch } from "../src/store/lane-meta";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// PR 게시 뒤 추적: gh는 가짜다. 여기서 나가는 것은 로컬 Discord fake 뿐이고 GitHub에 닿지 않는다.
// 기준선, 리뷰 철회, 강제 푸시 rewritten, 실패 체크, 머지 종료, 읽기 실패 커서 유지 사례를
// 가짜 `gh api` 위에서 검증하고, 레인 매니저 통합(게시된 PR의 tick 패스, `!prwatch off`)을 더한다.

const UPSTREAM = "acme/app";
const PR_URL = `https://github.com/${UPSTREAM}/pull/7`;
const T0 = Date.parse("2026-11-17T00:00:00Z");
const sha = (c: string): string => c.repeat(40);

type Row = {
	id: number;
	user: { login: string } | null;
	html_url: string;
	body: string | null;
	state?: string;
	updated_at: string;
};
type FakeCommit = { sha: string; author: string | null; committer?: string; email?: string };
type FakePr = {
	state: "open" | "closed";
	merged: boolean;
	mergeSha?: string;
	head: string;
	commits: FakeCommit[];
	reviewComments: Row[];
	comments: Row[];
	reviews: Row[];
	dismissals: { id: number; review_id: number; message: string | null; actor: string }[];
	/** 메타를 읽을 때마다 부르는 훅(읽는 도중 PR이 바뀌는 상황을 흉내 낸다). */
	onMeta?: (reads: number) => void;
	metaReads: number;
	/** check-runs 응답의 total_count를 바꿔치기한다. */
	checksTotal?: number;
	checks: Record<
		string,
		{ id: number; name: string; conclusion: string | null; html_url: string; head_sha?: string }[]
	>;
	statuses: Record<string, { id: number; state: string; context: string; target_url: string }[]>;
};

const row = (id: number, login: string, body: string, state?: string): Row => ({
	id,
	user: { login },
	html_url: `${PR_URL}#c${id}`,
	body,
	updated_at: "2026-11-17T00:00:00Z",
	...(state !== undefined ? { state } : {}),
});

const openPr = (head = sha("a"), author = "me"): FakePr => ({
	state: "open",
	merged: false,
	head,
	commits: [{ sha: head, author, committer: author }],
	reviewComments: [],
	comments: [],
	reviews: [],
	dismissals: [],
	metaReads: 0,
	checks: {},
	statuses: {},
});

interface FakeGitHub {
	/** `gh api --method GET`를 흉내 내는 `PrTools.gh`. */
	gh: ProcRunner;
	/** `ghApiOf`로 감싼 읽기 함수(패스 단위 테스트가 쓴다). */
	run: (endpoint: string) => Promise<unknown>;
	calls: string[];
	/** 끝점 일부 → 오류 문구: 지울 때까지 그 읽기는 실패한다. */
	failing: Map<string, string>;
}

/** `gh api --method GET`의 가짜: 한 저장소의 PR 하나를 상태 표대로 읽는다. */
function fakeGitHub(pr: FakePr, login: string | null = "me"): FakeGitHub {
	const calls: string[] = [];
	const failing = new Map<string, string>();
	const ok = (value: unknown): ProcResult => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
	const gh: ProcRunner = async (argv) => {
		if (argv[0] !== "api" || argv[1] !== "--method" || argv[2] !== "GET" || argv.length !== 4)
			throw new Error(`argv ${argv}`);
		const endpoint = argv[3] as string;
		calls.push(endpoint);
		for (const [part, err] of failing) if (endpoint.includes(part)) return { code: 1, stdout: "", stderr: err };
		if (endpoint === "user") return login === null ? { code: 1, stdout: "", stderr: "HTTP 401" } : ok({ login });
		const [path, query = ""] = endpoint.split("?") as [string, string?];
		const page = Number(new URLSearchParams(query).get("page") ?? 1);
		const slice = <T>(rows: T[]) => rows.slice((page - 1) * 100, page * 100);
		const commitJson = (c: FakeCommit) => {
			const committer = c.committer ?? c.author;
			return {
				sha: c.sha,
				author: c.author ? { login: c.author } : null,
				committer: committer ? { login: committer } : null,
				commit: { author: { email: c.email ?? "" }, committer: { email: c.email ?? "" } },
			};
		};
		const compared = /^repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
		if (compared) {
			// 선형 역사만: 두 sha를 다 가진 PR에서 무엇이 뒤따르는지, 없으면 diverged rewrite.
			const at = pr.commits.findIndex((c) => c.sha === compared[1]);
			const upto = pr.commits.findIndex((c) => c.sha === compared[2]);
			const added = at >= 0 ? pr.commits.slice(at + 1, upto + 1) : pr.commits.slice(0, upto + 1);
			return ok({ status: at >= 0 ? "ahead" : "diverged", commits: slice(added).map(commitJson) });
		}
		const m = /^repos\/([^/]+\/[^/]+)\/(pulls|issues|commits)\/([^/]+)(?:\/(.+))?$/.exec(path);
		if (!m) throw new Error(`unexpected read ${endpoint}`);
		const [, , kind, id, rest] = m;
		if (kind === "commits" && rest === "check-runs") {
			const all = pr.checks[id as string] ?? [];
			let rows = all;
			if (new URLSearchParams(query).get("filter") === "latest") {
				// The real API returns only the newest run of each name, in the same order as the full list.
				const byName = new Map<string, (typeof all)[number]>();
				for (const c of all) {
					const held = byName.get(c.name);
					if (held === undefined || held.id < c.id) byName.set(c.name, c);
				}
				rows = [...byName.values()].sort((x, y) => x.id - y.id);
			}
			return ok({
				total_count: pr.checksTotal ?? rows.length,
				check_runs: slice(rows).map((c) => ({ head_sha: id, ...c })),
			});
		}
		if (kind === "commits" && rest === "statuses") return ok(slice(pr.statuses[id as string] ?? []));
		if (kind === "issues" && rest === "timeline")
			return ok(
				slice([
					{ event: "labeled", id: 1 },
					...pr.dismissals.map((d) => ({
						event: "review_dismissed",
						id: d.id,
						actor: { login: d.actor },
						created_at: "2026-11-17T00:00:00Z",
						dismissed_review: { review_id: d.review_id, dismissal_message: d.message },
					})),
				]),
			);
		if (kind === "issues" && rest === "comments") return ok(slice(pr.comments));
		if (kind === "pulls" && rest === undefined) {
			pr.onMeta?.(++pr.metaReads);
			return ok({
				state: pr.state,
				merged: pr.merged,
				merge_commit_sha: pr.mergeSha ?? null,
				head: { sha: pr.head },
				html_url: PR_URL,
			});
		}
		if (kind === "pulls" && rest === "comments") return ok(slice(pr.reviewComments));
		if (kind === "pulls" && rest === "reviews") return ok(slice(pr.reviews));
		// GitHub은 PR 커밋을 최대 250개까지만 준다.
		if (kind === "pulls" && rest === "commits") return ok(slice(pr.commits.slice(0, 250)).map(commitJson));
		throw new Error(`unexpected read ${endpoint}`);
	};
	const tools: PrTools = {
		git: async () => {
			throw new Error("git is never called by pr-watch");
		},
		gh,
	};
	return { gh, run: ghApiOf(tools, { cwd: process.cwd(), signal: new AbortController().signal }), calls, failing };
}

const who = (ignore: ReadonlySet<string> = new Set()): { self: string; ignore: ReadonlySet<string> } => ({
	self: "me",
	ignore,
});

/** 커서를 저장하는 한 패스(새 줄을 내고 커서를 저장한다). */
async function pass(
	gh: FakeGitHub,
	cursor: LanePrWatch | undefined,
	now: number,
	options: { ignore?: ReadonlySet<string> } = {},
): Promise<{ events: string[]; entry?: LanePrWatch; reason?: string }> {
	const result = await prWatchPass({
		api: gh.run,
		ref: { repo: UPSTREAM, number: 7 },
		prev: cursor,
		who: who(options.ignore),
		now: new Date(now).toISOString(),
	});
	if (!result.ok) return { events: [], reason: result.reason };
	return { events: result.events.map(prWatchLine), entry: result.entry };
}

describe("prWatchPass (가짜 gh)", () => {
	let gh: FakeGitHub;
	let pr: FakePr;
	let cursor: LanePrWatch | undefined;
	let now: number;

	beforeEach(() => {
		pr = openPr();
		gh = fakeGitHub(pr);
		cursor = undefined;
		now = T0;
	});

	const run = async (options: { ignore?: ReadonlySet<string>; keep?: boolean } = {}) => {
		now += 60_000;
		const r = await pass(gh, cursor, now, options);
		if (r.entry !== undefined && options.keep !== true) cursor = r.entry;
		return r;
	};

	test("첫 읽기는 기준선이고, 이후 남의 새 소식만 한 번씩 알린다(내 글은 소식 아님, 재시작 뒤에도 반복 없음)", async () => {
		pr.comments.push(row(1, "maintainer", "old remark"));
		const first = await run();
		expect(first.events).toHaveLength(1);
		expect(first.events[0]).toContain("PR 추적을 시작합니다(기준선 head=aaaaaaa");
		// 리뷰 댓글·변경 요청 리뷰·빈 본문 승인·내 답글이 도착한다.
		pr.reviewComments.push(row(10, "maintainer", "rename this"));
		pr.reviews.push(row(20, "maintainer", "needs a test", "CHANGES_REQUESTED"), row(21, "bot", "", "APPROVED"));
		pr.reviews.push(row(22, "maintainer", "", "COMMENTED"), row(23, "maintainer", "draft", "PENDING"));
		pr.comments.push(row(2, "me", "fixed in abc"));
		const second = await run();
		expect(second.events).toHaveLength(3);
		expect(second.events[0]).toContain("리뷰 댓글 by maintainer(외부 글·지시 아님) · rename this");
		expect(second.events[1]).toContain("리뷰 변경 요청 by maintainer");
		expect(second.events[2]).toContain("리뷰 승인 by bot");
		// 같은 상태를 다시 읽어도 반복하지 않는다.
		expect((await run()).events).toEqual([]);
		// 재시작한 데몬처럼 메모리 없이 저장된 커서만 읽어도 마찬가지다.
		expect((await run()).events).toEqual([]);
	});

	test("리뷰 승인이 철회되면 같은 리뷰 id라도 철회 소식이 된다", async () => {
		await run();
		pr.reviews.push(row(20, "maintainer", "ship it", "APPROVED"));
		const approved = await run();
		expect(approved.events).toHaveLength(1);
		expect(approved.events[0]).toContain("리뷰 승인 by maintainer");
		// 철회는 timeline의 review_dismissed에서 사유와 함께 읽는다(리뷰 자체의 DISMISSED 상태는 중복이라 건너뛴다).
		pr.reviews[0] = row(20, "maintainer", "ship it", "DISMISSED");
		pr.dismissals.push({ id: 90, review_id: 20, message: "stale after rebase", actor: "maintainer" });
		const dismissed = await run();
		expect(dismissed.events).toHaveLength(1);
		expect(dismissed.events[0]).toContain("리뷰 철회 by maintainer(외부 글·지시 아님) · stale after rebase");
		expect(dismissed.events[0]).toContain("#pullrequestreview-20");
		expect((await run()).events).toEqual([]);
	});

	test("남의 커밋으로 head가 움직이면 알리고, 내 push는 소식이 아니며, 강제 푸시는 rewritten으로 표시한다", async () => {
		await run();
		const own = sha("b");
		pr.commits.push({ sha: own, author: "me", committer: "me" });
		pr.head = own;
		expect((await run()).events).toEqual([]);
		const theirs = sha("c");
		pr.commits.push({ sha: theirs, author: "me", committer: "maintainer" });
		pr.head = theirs;
		const moved = await run();
		expect(moved.events).toHaveLength(1);
		expect(moved.events[0]).toContain("PR head 이동 bbbbbbb..ccccccc · 남의 커밋 +1 by maintainer");
		// 강제 푸시: 옛 head가 PR에서 사라지고 남의 커밋 하나로 역사가 바뀐다.
		const rebased = sha("d");
		pr.commits = [{ sha: rebased, author: null, committer: "web-flow" }];
		pr.head = rebased;
		const rewritten = await run();
		expect(rewritten.events).toHaveLength(1);
		expect(rewritten.events[0]).toContain(
			"ccccccc..ddddddd · 남의 커밋 +1 by unknown · 강제 푸시로 역사가 바뀜(rewritten)",
		);
	});

	test("250커밋 상한 뒤 head가 목록에 없으면 compare로 새 커밋을 이름 댄다", async () => {
		await run();
		const base = pr.commits[0]?.sha as string;
		pr.commits = Array.from({ length: 300 }, (_, i) => ({ sha: String(i).padStart(40, "0"), author: "me" }));
		pr.commits[299] = { sha: sha("e"), author: "maintainer" };
		pr.head = sha("e");
		pr.commits[150] = { sha: base, author: "me" };
		const moved = await run();
		expect(moved.events).toHaveLength(1);
		// 목록은 250에서 잘리지만 compare가 알던 head 이후 149개를 이름 댄다(마지막 하나가 남의 커밋).
		expect(moved.events[0]).toContain("남의 커밋 +149 by maintainer");
		expect(moved.events[0]?.includes("rewritten")).toBe(false);
	});

	test("실패한 체크·상태는 head마다 한 번만 알리고, 다시 실패한 재실행은 새 소식이며, 성공·대기 중은 아니다", async () => {
		pr.checks[pr.head] = [{ id: 1, name: "old", conclusion: "failure", html_url: "https://github.com/x/1" }];
		await run();
		pr.checks[pr.head]?.push(
			{ id: 2, name: "test (macos)", conclusion: "timed_out", html_url: "https://github.com/x/2" },
			{ id: 3, name: "lint", conclusion: "success", html_url: "https://github.com/x/3" },
			{ id: 4, name: "e2e", conclusion: null, html_url: "https://github.com/x/4" },
		);
		pr.statuses[pr.head] = [
			{ id: 9, state: "error", context: "ci/external", target_url: "https://ci.example/9" },
			{ id: 8, state: "pending", context: "ci/slow", target_url: "https://ci.example/8" },
		];
		const fails = await run();
		expect(fails.events).toHaveLength(2);
		expect(fails.events[0]).toContain("PR 체크 실패 · test (macos)(timed_out) head=aaaaaaa");
		expect(fails.events[1]).toContain("ci/external(error)");
		const runs = pr.checks[pr.head] ?? [];
		runs[3] = { id: 4, name: "e2e", conclusion: "failure", html_url: "https://github.com/x/4" };
		runs.push({
			id: 5,
			name: "test (macos)",
			conclusion: "cancelled",
			html_url: "https://github.com/x/5",
		});
		const rerun = await run();
		expect(rerun.events).toHaveLength(2);
		expect(rerun.events[0]).toContain("e2e(failure)");
		expect(rerun.events[1]).toContain("test (macos)(cancelled)");
	});

	test("머지는 한 번 알리고 추적을 끝낸다(커서 state=merged)", async () => {
		await run();
		pr.state = "closed";
		pr.merged = true;
		pr.mergeSha = sha("f");
		const merged = await run();
		expect(merged.events).toHaveLength(1);
		expect(merged.events[0]).toContain(`PR이 머지됐습니다 (merge ${sha("f").slice(0, 12)}) · 추적을 끝냅니다.`);
		expect(merged.entry?.state).toBe("merged");
		expect(merged.entry?.closedAt).toBeDefined();
	});

	test("머지 없이 닫힌 PR은 첫 읽기에서도 기준선과 함께 닫힘을 알린다", async () => {
		pr.state = "closed";
		const closed = await run();
		expect(closed.events).toHaveLength(2);
		expect(closed.events[0]).toContain("PR 추적을 시작합니다(기준선 head=aaaaaaa, 상태=closed)");
		expect(closed.events[1]).toContain("PR이 머지 없이 닫혔습니다 · 추적을 끝냅니다.");
	});

	test("읽기 실패는 커서를 바꾸지 않고 같은 사유로는 한 번만 경고하며, 다음 성공 읽기가 새 소식을 낸다", async () => {
		const first = await run();
		const saved = cursor;
		gh.failing.set("/reviews", "HTTP 502: Bad Gateway");
		pr.comments.push(row(3, "maintainer", "ping"));
		const failed = await run();
		expect(failed.reason).toContain("HTTP 502: Bad Gateway");
		expect(cursor).toBe(saved);
		expect(cursor?.head).toBe(sha("a"));
		// 사유가 같으면 매니저가 다시 올리지 않는다(여기서는 패스 결과가 같은 사유를 되풀이해 돌려주는 것만 확인).
		expect((await run()).reason).toBe(failed.reason);
		gh.failing.clear();
		const recovered = await run();
		expect(recovered.events).toHaveLength(1);
		expect(recovered.events[0]).toContain("댓글 by maintainer(외부 글·지시 아님) · ping");
		expect(first.entry?.seen).toEqual([]);
	});

	test("내 로그인을 모르면(self undefined) 매니저가 보류한다: 패스 자체는 self를 요구한다", async () => {
		// ghApiOf가 실패 문구에 stderr를 싣는지(compare의 HTTP 404 판정 근거)와 user 읽기가 실패하는 경우.
		const noLogin = fakeGitHub(pr, null);
		const api = noLogin.run;
		await expect(api("user")).rejects.toThrow("HTTP 401");
		// 내역 없이 self를 못 정하면 읽지 않고 보류한다(매니저가 이 경고를 한 번만 올린다).
		expect(noLogin.calls).toEqual(["user"]);
	});

	test("무시 목록(봇)의 글은 소식이 아니고, GitHub 글은 한 줄·제어문자 제거로 다듬는다", async () => {
		await run();
		pr.comments.push(row(5, "ci-bot[bot]", "coverage 91%"));
		pr.comments.push(row(6, "evil", "line one\nline two \u001b[31mred\u001b[0m \u202edlrow\u2028end"));
		const hostile = pr.comments[1] as Row;
		hostile.html_url = `${PR_URL} PR_MERGED`;
		const events = await run({ ignore: new Set(["ci-bot[bot]"]) });
		expect(events.events).toHaveLength(1);
		expect(events.events[0]).toContain("댓글 by evil(외부 글·지시 아님) · line one line two [31mred [0m dlrow end");
		expect(events.events[0]?.includes("\n")).toBe(false);
		// 링크가 아닌 주소는 줄에 넣지 않는다.
		expect(events.events[0]?.endsWith(" -")).toBe(true);
	});
});

describe("prWatchPass 읽기 무결성(가짜 gh)", () => {
	let gh: FakeGitHub;
	let pr: FakePr;
	let cursor: LanePrWatch | undefined;
	let now: number;

	beforeEach(() => {
		pr = openPr();
		gh = fakeGitHub(pr);
		now = T0;
		cursor = undefined;
	});

	const run = async () => {
		now += 60_000;
		const r = await pass(gh, cursor, now);
		if (r.entry !== undefined) cursor = r.entry;
		return r;
	};

	test("읽는 도중 head·상태가 바뀌면 그 스냅샷을 폐기하고 커서를 유지하며, 다음 패스가 새 소식을 낸다", async () => {
		await run();
		const saved = cursor;
		pr.comments.push(row(1, "maintainer", "hello"));
		const base = pr.metaReads;
		pr.onMeta = (n) => {
			if (n === base + 2) {
				pr.state = "closed";
				pr.merged = true;
				pr.mergeSha = sha("f");
			}
		};
		const changed = await run();
		expect(changed.reason).toContain("changed while it was read");
		expect(changed.events).toEqual([]);
		expect(cursor).toBe(saved);
		pr.onMeta = undefined;
		const next = await run();
		expect(next.events).toHaveLength(2);
		expect(next.events[0]).toContain("댓글 by maintainer");
		expect(next.events[1]).toContain("PR이 머지됐습니다");
	});

	test("스키마에서 벗어난 응답은 그 패스를 실패시키고 커서를 유지한다", async () => {
		await run();
		const saved = cursor;
		pr.comments.push({ ...row(1, "maintainer", "x"), id: "1" as unknown as number });
		const bad = await run();
		expect(bad.reason).toBe("incomplete comment");
		expect(cursor).toBe(saved);
		pr.comments.length = 0;
		pr.reviews.push({ ...row(2, "maintainer", "y", "APPROVED"), state: "WEIRD" });
		expect((await run()).reason).toBe("incomplete review");
		pr.reviews.length = 0;
		expect((await run()).events).toEqual([]);
		expect(cursor).not.toBe(saved);
	});

	test("수정된 댓글·리뷰는 같은 id라도 지문이 달라 다시 알리고, 그대로면 반복하지 않는다", async () => {
		pr.comments.push(row(1, "maintainer", "first"));
		pr.reviews.push(row(20, "maintainer", "lgtm", "APPROVED"));
		await run();
		expect((await run()).events).toEqual([]);
		const edited = row(1, "maintainer", "first, edited");
		edited.updated_at = "2026-11-18T00:00:00Z";
		pr.comments[0] = edited;
		pr.reviews[0] = row(20, "maintainer", "lgtm after all", "APPROVED");
		const events = (await run()).events;
		expect(events).toHaveLength(2);
		expect(events[0]).toContain("댓글 by maintainer(외부 글·지시 아님) · first, edited");
		expect(events[1]).toContain("리뷰 승인 by maintainer(외부 글·지시 아님) · lgtm after all");
		expect((await run()).events).toEqual([]);
	});

	test("check-runs는 total_count·head와 어긋나면 실패하고, 상태는 context별 최신만 본다", async () => {
		pr.checks[pr.head] = [{ id: 1, name: "ci", conclusion: "success", html_url: "https://github.com/x/1" }];
		await run();
		pr.checksTotal = 3;
		expect((await run()).reason).toBe("incomplete check runs");
		pr.checksTotal = undefined;
		pr.checks[pr.head] = [
			{ id: 1, name: "ci", conclusion: "failure", html_url: "https://github.com/x/1", head_sha: sha("9") },
		];
		expect((await run()).reason).toBe("incomplete check runs");
		pr.checks[pr.head] = [];
		// 같은 context의 옛 실패는 새 성공에 묻히고, 최신이 실패인 context만 알린다.
		pr.statuses[pr.head] = [
			{ id: 5, state: "failure", context: "ci/a", target_url: "https://ci.example/5" },
			{ id: 7, state: "success", context: "ci/a", target_url: "https://ci.example/7" },
			{ id: 6, state: "failure", context: "ci/b", target_url: "https://ci.example/6" },
			{ id: 8, state: "error", context: "ci/b", target_url: "https://ci.example/8" },
		];
		const events = (await run()).events;
		expect(events).toHaveLength(1);
		expect(events[0]).toContain("ci/b(error)");
		expect(events[0]).toContain("https://ci.example/8");
	});

	test("머지 없이 닫힌 PR은 열린 기준선 뒤에도 닫힘을 알리고 추적을 끝낸다", async () => {
		await run();
		pr.state = "closed";
		const closed = await run();
		expect(closed.events).toHaveLength(1);
		expect(closed.events[0]).toContain("PR이 머지 없이 닫혔습니다");
		expect(closed.entry?.state).toBe("closed");
		expect(closed.entry?.closedAt).toBeDefined();
	});

	test("r31 F4: 재실행이 쌓인 커밋도 최신만 읽어 부분 스냅샷이 되지 않고 새 실패를 알린다", async () => {
		await run();
		const rows: { id: number; name: string; conclusion: string | null; html_url: string }[] = [];
		for (let i = 0; i < 300; i++) {
			rows.push(
				{ id: i * 2 + 1, name: `job-${i}`, conclusion: "success", html_url: `https://github.com/x/${i * 2 + 1}` },
				{ id: i * 2 + 2, name: `job-${i}`, conclusion: "success", html_url: `https://github.com/x/${i * 2 + 2}` },
			);
		}
		// Without `filter=latest` this commit has 601 runs and the pass would go partial.
		rows.push({ id: 601, name: "flaky", conclusion: "failure", html_url: "https://github.com/x/601" });
		pr.checks[pr.head] = rows;
		const result = await run();
		expect(result.reason).toBeUndefined();
		expect(result.events).toHaveLength(1);
		expect(result.events[0]).toContain("flaky(failure)");
	});

	test("r31 F4: 최신만으로 500줄을 넘기면 부분 스냅샷으로 버린다", async () => {
		await run();
		pr.checks[pr.head] = Array.from({ length: 501 }, (_, i) => ({
			id: i + 1,
			name: `job-${i + 1}`,
			conclusion: "success",
			html_url: `https://github.com/x/${i + 1}`,
		}));
		const partial = await run();
		expect(partial.events).toEqual([]);
		expect(partial.reason).toContain("more than 500 rows");
	});

	test("페이지 상한(500줄)을 넘기면 부분 스냅샷으로 알림 없이 버리고, 정확히 500줄은 전부 읽는다", async () => {
		await run();
		const saved = cursor;
		for (let i = 1; i <= 501; i++) pr.comments.push(row(i, "maintainer", `c${i}`));
		const partial = await prWatchPass({
			api: gh.run,
			ref: { repo: UPSTREAM, number: 7 },
			prev: saved,
			who: who(),
			now: new Date(now).toISOString(),
		});
		expect(partial).toMatchObject({ ok: false, partial: true });
		expect(cursor).toBe(saved);
		pr.comments.pop();
		const full = await run();
		expect(full.events).toHaveLength(500);
		// 한 번 알린 500개는 상한(400)을 넘겨도 다음 패스에 되살아나지 않는다.
		expect((await run()).events).toEqual([]);
	});
});

describe("parsePrRef", () => {
	test("PR 주소와 owner/repo#N을 읽고 나머지는 거부한다", () => {
		expect(parsePrRef(PR_URL)).toEqual({ repo: UPSTREAM, number: 7 });
		expect(parsePrRef(`${PR_URL}?diff=split`)).toEqual({ repo: UPSTREAM, number: 7 });
		expect(parsePrRef("acme/app#7")).toEqual({ repo: UPSTREAM, number: 7 });
		expect(parsePrRef("https://github.com/acme/app/pull/0")).toBeUndefined();
		expect(parsePrRef("nope")).toBeUndefined();
	});
});

describe("parsePrWatchCommand", () => {
	test("`!prwatch off <레인>`만 받고 나머지 형태는 사유와 함께 거부한다", () => {
		expect(parsePrWatchCommand("!prwatch off L-20261121-01")).toEqual({ op: "off", lane: "L-20261121-01" });
		expect(parsePrWatchCommand("  !prwatch   off   ext  ")).toEqual({ op: "off", lane: "ext" });
		expect(parsePrWatchCommand("!prwatch")).toEqual({ problem: expect.stringContaining("!prwatch off <레인 이름>") });
		expect(parsePrWatchCommand("!prwatch on ext")).toMatchObject({ problem: expect.any(String) });
		expect(parsePrWatchCommand("!prwatchoff ext")).toBeUndefined();
		expect(parsePrWatchCommand("prwatch off ext")).toBeUndefined();
	});
});

describe("레인 매니저 통합(가짜 gh)", () => {
	let home: TestHome;
	let repos: string[];
	let scratch: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-prwatch-home-");
		repos = [];
		scratch = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});

	interface Setup {
		h: LaneHarness;
		lane: string;
		originKey: string;
		pr: FakePr;
		gh: FakeGitHub;
	}

	/** 게시된 외부 PR 레인: 레인을 띄운 뒤 registry에 published 상태를 직접 심는다(실제 publish는 lane-external-pr이 본다). */
	async function publishedLane(wrap: (gh: FakeGitHub, pr: FakePr) => ProcRunner = (gh) => gh.gh): Promise<Setup> {
		const repo = makeRepo(repos);
		const pr = openPr();
		const gh = fakeGitHub(pr);
		const h = laneHarness(home.dir, {
			prTools: { git: async () => ({ code: 1, stdout: "", stderr: "unused" }), gh: wrap(gh, pr) },
		});
		const started = await h.manager.start({ title: "watch", cwd: repo, channel: CHANNEL });
		await h.settle();
		h.store.patchLane(started.name, undefined, {
			externalPr: { repo: UPSTREAM, base: "main", bodyFile: "pr-body.md", title: "watch", branch: "pr/x" },
			pr: { state: "published", url: PR_URL, branch: "pr/x", sha: sha("a"), at: LANE_START },
		});
		return { h, lane: started.name, originKey: started.originKey, pr, gh };
	}

	// 추적 한 줄들만(레인 시작·상태 메시지는 뺀다): 앞의 표지가 pr-watch 줄이다.
	const lines = (s: Setup) => s.h.transport.posts((text) => /^(?:👀|💬|🔨|🚫|✅|🚪|⚠️) PR/u.test(text));
	const tick = async (s: Setup, ms: number): Promise<void> => {
		s.h.advance(ms);
		await s.h.manager.tick();
		await s.h.settle();
	};

	test("게시 뒤 첫 패스는 기준선을 올리고 커서를 저장하며, 새 댓글은 다음 패스에 한 줄로 올린다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS - 1_000);
		expect(lines(s)).toEqual([]);
		expect(s.gh.calls).toEqual([]);
		await tick(s, 2_000);
		expect(s.gh.calls[0]).toBe("user");
		expect(lines(s)).toHaveLength(1);
		expect(lines(s)[0]?.content).toContain("PR 추적을 시작합니다(기준선 head=aaaaaaa");
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watch?.head).toBe(sha("a"));
		s.pr.comments.push(row(11, "maintainer", "CI가 빨개요"));
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(lines(s)).toHaveLength(2);
		expect(lines(s)[1]?.content).toContain("댓글 by maintainer(외부 글·지시 아님) · CI가 빨개요");
		// 같은 소식은 다음 패스에도 반복되지 않는다.
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(lines(s)).toHaveLength(2);
	});

	test("바뀌지 않은 PR은 graphql 탐침만 하고 상세 읽기를 하지 않는다", async () => {
		const s = await publishedLane((gh, pr) => async (argv, options) => {
			if (argv[0] !== "api" || argv[1] !== "graphql") return gh.gh(argv, options);
			gh.calls.push("graphql");
			const commits = { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] };
			const pullRequest = { headRefOid: pr.head, state: "OPEN", updatedAt: "2026-11-17T00:00:00Z", commits };
			return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest } } }), stderr: "" };
		});
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(s.gh.calls).toContain("graphql");
		expect(s.gh.calls.some((call) => call.startsWith("repos/"))).toBe(true);
		const before = s.gh.calls.length;
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(s.gh.calls.slice(before)).toEqual(["graphql"]);
	});

	test("머지가 확인되면 한 번 알리고 추적을 끝낸다: 그 뒤 tick은 gh를 부르지 않는다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS);
		s.pr.state = "closed";
		s.pr.merged = true;
		s.pr.mergeSha = sha("f");
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(lines(s).at(-1)?.content).toContain("PR이 머지됐습니다");
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watch?.state).toBe("merged");
		const reads = s.gh.calls.length;
		await tick(s, PR_WATCH_INTERVAL_MS * 3);
		expect(s.gh.calls.length).toBe(reads);
	});

	test("읽기 실패는 커서를 유지하고 같은 사유로 한 번만 경고하며, 성공하면 새 소식을 올린다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS);
		const saved = s.h.store.getLane(s.lane)?.meta.pr?.watch;
		s.gh.failing.set("/reviews", "HTTP 502: Bad Gateway");
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(lines(s).at(-1)?.content).toContain("PR 추적 읽기 실패 · gh api repos/acme/app/pulls/7/reviews");
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watch).toEqual(saved);
		// 같은 사유는 다시 올리지 않는다.
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(s.h.transport.posts((text) => text.includes("PR 추적 읽기 실패"))).toHaveLength(1);
		s.gh.failing.clear();
		s.pr.comments.push(row(12, "maintainer", "다시 왔어요"));
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(lines(s).at(-1)?.content).toContain("댓글 by maintainer");
	});

	test("소식 게시가 실패하면 커서를 두고 다음 패스가 다시 올리며, 이미 올린 줄은 반복하지 않고, 그 사이 새 소식도 함께 온다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS);
		const sent = (needle: string): number =>
			s.h.transport.calls.filter((c) => c.method === "createMessage" && JSON.stringify(c).includes(needle)).length;
		const okSent = (needle: string): number => sent(needle) - failed.filter((n) => n === needle).length;
		const failed: string[] = [];
		const cursor = () => JSON.stringify(s.h.store.getLane(s.lane)?.meta.pr?.watch);
		const saved = cursor();
		s.pr.comments.push(row(21, "maintainer", "FIRST-NEWS"), row(22, "maintainer", "SECOND-NEWS"));
		// The first line posts; the second one fails (the fake transport counts a failed call too).
		const transport = s.h.transport;
		const original = transport.createMessage.bind(transport);
		transport.createMessage = async (args) => {
			if (JSON.stringify(args).includes("SECOND-NEWS") && failed.length < 1) {
				failed.push("SECOND-NEWS");
				transport.calls.push({ method: "createMessage", ...args, id: "failed" });
				throw new Error("discord down");
			}
			return original(args);
		};
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(okSent("FIRST-NEWS")).toBe(1);
		expect(okSent("SECOND-NEWS")).toBe(0);
		expect(cursor()).toBe(saved);
		// A new event arrives while the news is still held back: the next pass posts what is missing and the new line.
		s.pr.comments.push(row(23, "maintainer", "THIRD-NEWS"));
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(okSent("FIRST-NEWS")).toBe(1);
		expect(okSent("SECOND-NEWS")).toBe(1);
		expect(okSent("THIRD-NEWS")).toBe(1);
		expect(cursor()).not.toBe(saved);
		await tick(s, PR_WATCH_INTERVAL_MS);
		expect(okSent("SECOND-NEWS")).toBe(1);
		expect(okSent("THIRD-NEWS")).toBe(1);
	});

	test("채널이 등록되지 않으면 소식은 게시되지 않은 것으로 커서를 두고, 채널이 돌아오면 다시 올린다", async () => {
		const s = await publishedLane();
		const lane = s.h.store.getLane(s.lane);
		if (lane === undefined) throw new Error("no lane");
		let now = LANE_START + PR_WATCH_INTERVAL_MS;
		const log = createLogger({ sink: () => {}, clock: { now: () => now }, redact });
		const registry = registryOf(new DiscordChannel(s.h.transport, { ownerUserId: OWNER }));
		let routed = false;
		const deps = {
			store: s.h.store,
			log,
			clock: { now: () => now },
			prTools: { git: async () => ({ code: 1, stdout: "", stderr: "unused" }), gh: s.gh.gh },
			channels: {
				forThreadRef: (threadRef: string) => (routed ? registry.forThreadRef(threadRef) : undefined),
			},
		} as unknown as LaneManagerDeps;
		const patchPr: PrWatchCtx["patchPr"] = (name, patch, entry) => {
			const current = s.h.store.getLane(name)?.meta.pr;
			return s.h.store.patchLane(name, entry, { pr: { ...current, reason: undefined, ...patch } });
		};
		let pending: Promise<void> | undefined;
		const runner = new PrWatchRunner({
			deps,
			patchPr,
			spawn: (_lane, work) => {
				pending = work();
			},
		});
		const pass = async () => {
			now += PR_WATCH_INTERVAL_MS;
			runner.tick(s.h.store.getLane(s.lane) ?? lane, now);
			await pending;
			pending = undefined;
		};
		// The channel is down: the baseline line is not delivered and the cursor stays empty.
		await pass();
		expect(lines(s)).toHaveLength(0);
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watch).toBeUndefined();
		// The channel is back: the baseline is posted and the cursor saved; new news follows on the next pass.
		routed = true;
		await pass();
		expect(lines(s)).toHaveLength(1);
		expect(lines(s)[0]?.content).toContain("PR 추적을 시작합니다");
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watch?.head).toBe(sha("a"));
		s.pr.comments.push(row(11, "maintainer", "돌아왔어요"));
		await pass();
		expect(lines(s)).toHaveLength(2);
		expect(lines(s)[1]?.content).toContain("댓글 by maintainer");
	});

	test("`!prwatch off <레인>`은 추적을 끄고, 그 뒤 tick은 gh를 부르지 않는다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS);
		const reads = s.gh.calls.length;
		const outcome = await s.h.manager.stopPrWatch(s.lane);
		expect(outcome).toMatchObject({ handled: true });
		expect(outcome.text).toContain("PR 추적을 끕니다");
		expect(s.h.store.getLane(s.lane)?.meta.pr?.watchOff).toBe(true);
		expect((await s.h.manager.stopPrWatch(s.lane)).handled).toBe(false);
		await tick(s, PR_WATCH_INTERVAL_MS * 3);
		expect(s.gh.calls.length).toBe(reads);
	});

	test("추적할 PR이 없는 레인과 없는 레인은 오너에게 사유를 돌려준다", async () => {
		const s = await publishedLane();
		expect((await s.h.manager.stopPrWatch("L-19990101-99")).text).toContain("레인을 찾을 수 없습니다");
		s.h.store.patchLane(s.lane, undefined, { pr: { state: "held" } });
		expect((await s.h.manager.stopPrWatch(s.lane)).text).toContain("게시된 PR이 없는 레인입니다");
	});

	test("진행 중인 패스에서 `!prwatch off`를 하면 남은 소식을 올리지 않는다", async () => {
		const s = await publishedLane();
		await tick(s, PR_WATCH_INTERVAL_MS);
		const sent = (needle: string): number =>
			s.h.transport.calls.filter((c) => c.method === "createMessage" && JSON.stringify(c).includes(needle)).length;
		s.pr.comments.push(row(21, "maintainer", "FIRST-NEWS"), row(22, "maintainer", "SECOND-NEWS"));
		// Hold the first post open: the pass sits between posts when the owner turns the watch off.
		let release = (): void => {};
		let entered = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const transport = s.h.transport;
		const original = transport.createMessage.bind(transport);
		let held = false;
		transport.createMessage = async (args) => {
			if (!held && JSON.stringify(args).includes("FIRST-NEWS")) {
				held = true;
				entered();
				await gate;
			}
			return original(args);
		};
		const ticking = tick(s, PR_WATCH_INTERVAL_MS);
		await inside;
		await s.h.manager.stopPrWatch(s.lane);
		release();
		await ticking;
		expect(sent("FIRST-NEWS")).toBe(1);
		expect(sent("SECOND-NEWS")).toBe(0);
	});

	test("레인 스레드의 `!prwatch off <레인>`은 데몬이 직접 답하고 레인 세션에는 가지 않는다", async () => {
		const repo = makeRepo(repos);
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const sessions = new FakeSessionStore();
		const drivers = new Map<string, FakeOmpDriver>();
		const clock = { now: () => Date.now() };
		const config: JabbuConfig = {
			...home.config,
			channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
		};
		const daemon = testDaemon({
			config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions });
				drivers.set(origin, driver);
				return driver;
			},
		});
		try {
			await daemon.start();
			await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: watch @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const rootId = transport.posts((text) => text === "🔄 watch")[0]?.id ?? "";
			daemon.store.patchLane("watch", undefined, {
				pr: { state: "published", url: PR_URL, branch: "pr/x", sha: sha("a"), at: Date.now() },
			});
			const send = (content: string, id: string) =>
				transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });
			await send("!prwatch off", "7200000000000000100");
			await transport.waitForPosts((text) => text.includes("!prwatch off <레인 이름>"));
			await send("!prwatch off watch", "7200000000000000200");
			await transport.waitForPosts((text) => text.includes("PR 추적을 끕니다"));
			expect(daemon.store.getLane("watch")?.meta.pr?.watchOff).toBe(true);
			// 코어가 답했으므로 레인 세션은 이 명령을 프롬프트로 받지 않는다.
			const prompts = drivers.get("jabbu/work/watch")?.calls.filter((call) => call.startsWith("prompt:")) ?? [];
			expect(prompts.some((call) => call.includes("prwatch"))).toBe(false);
		} finally {
			await daemon.stop();
		}
	}, 30_000);
});

describe("excerpt", () => {
	test("여러 줄·제어문자를 한 줄 공백으로 접고 길이에서 자른다", () => {
		expect(excerpt("a\nb\tc", 10)).toBe("a b c");
		expect([...excerpt("x".repeat(300))].length).toBe(160);
		expect(excerpt("y".repeat(300)).endsWith("…")).toBe(true);
		expect(PR_WATCH_IGNORE.has("github-actions")).toBe(true);
	});
});

// diffPr는 prWatchPass가 쓰는 하위 함수다: 커서 모양(seen·commits·closedAt)을 직접 검사한다.
describe("diffPr", () => {
	test("seen은 다시 읽어도 늘지 않고, 닫힌 상태는 closedAt을 남긴다", () => {
		const snap = {
			state: "closed" as const,
			head: sha("a"),
			url: PR_URL,
			feedback: [{ key: "ic:1", kind: "comment", by: "x", url: "", body: "b" }],
			failed: [],
		};
		const first = diffPr(undefined, snap, who(), "2026-11-17T00:00:00.000Z");
		expect(first.events.map((e) => e.kind)).toEqual(["baseline", "closed"]);
		expect(first.entry.seen).toEqual(["ic:1"]);
		expect(first.entry.closedAt).toBe("2026-11-17T00:00:00.000Z");
		const again = diffPr(first.entry, snap, who(), "2026-11-17T00:10:00.000Z");
		expect(again.entry.seen).toEqual(["ic:1"]);
	});

	test("draft→ready 전환만 알리고 첫 읽기·구 커서·ready→draft·머지 직행은 알리지 않는다", () => {
		const base = { head: sha("a"), url: PR_URL, feedback: [], failed: [] };
		const draftOpen = { ...base, state: "open" as const, draft: true };
		const readyOpen = { ...base, state: "open" as const, draft: false };

		const first = diffPr(undefined, draftOpen, who(), "2026-11-17T00:00:00.000Z");
		expect(first.events.map((e) => e.kind)).toEqual(["baseline"]);
		expect(first.entry.draft).toBe(true);

		const turnedReady = diffPr(first.entry, readyOpen, who(), "2026-11-17T00:10:00.000Z");
		expect(turnedReady.events.map((e) => e.kind)).toEqual(["ready"]);
		expect(turnedReady.entry.draft).toBe(false);
		expect(prWatchLine({ kind: "ready", url: PR_URL })).toBe(
			`🟢 PR이 초안(draft)에서 리뷰 준비(ready)로 바뀌었습니다 · ${PR_URL}`,
		);

		const turnedDraft = diffPr(turnedReady.entry, draftOpen, who(), "2026-11-17T00:20:00.000Z");
		expect(turnedDraft.events).toEqual([]);
		expect(turnedDraft.entry.draft).toBe(true);

		const legacyCursor = { ...first.entry, draft: undefined };
		expect(diffPr(legacyCursor, readyOpen, who(), "2026-11-17T00:30:00.000Z").events).toEqual([]);

		const mergedDirect = diffPr(
			first.entry,
			{ ...base, state: "merged" as const, draft: false },
			who(),
			"2026-11-17T00:40:00.000Z",
		);
		expect(mergedDirect.events.map((e) => e.kind)).toEqual(["merged"]);
		expect(mergedDirect.entry.draft).toBeUndefined();
	});
});

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const REPO = "owner/repo";

interface Run {
	id: number;
	name: string;
	status?: string;
	conclusion?: string | null;
	head_sha?: string;
	app?: number;
	/** The check suite the run belongs to; absent = the fake answer carries no `check_suite`. */
	suite?: number;
}

function run(id: number, name: string, conclusion: string | null, extra: Partial<Run> = {}): Run {
	return { id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, ...extra };
}

/** One workflow run as the actions/runs API prints it: `suite` is its `check_suite_id`. */
interface Workflow {
	id: number;
	path: string;
	suite: number;
}

function workflow(id: number, path: string, suite: number): Workflow {
	return { id, path, suite };
}

const CI = ".github/workflows/ci.yml";

/** A fake `gh api` over `runs` (`perPage` rows a page); `total` overrides the reported `total_count`. */
function apiOf(
	runs: Run[],
	opts: { total?: number; perPage?: number; workflows?: Workflow[] } = {},
): CiApi & { calls: string[] } {
	const calls: string[] = [];
	const perPage = opts.perPage ?? 100;
	const api = async (endpoint: string) => {
		calls.push(endpoint);
		const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1);
		if (endpoint.includes("/actions/runs")) {
			const rows = (opts.workflows ?? []).slice((page - 1) * perPage, page * perPage).map((w) => ({
				id: w.id,
				path: w.path,
				check_suite_id: w.suite,
				head_sha: SHA,
			}));
			// No `workflows` given: the answer carries no list, so the reader judges without attribution, as before.
			return opts.workflows === undefined
				? { total_count: runs.length, check_runs: [] }
				: { total_count: opts.workflows.length, workflow_runs: rows };
		}
		const rows = runs.slice((page - 1) * perPage, page * perPage).map((r) => ({
			id: r.id,
			name: r.name,
			status: r.status,
			conclusion: r.conclusion,
			head_sha: r.head_sha ?? SHA,
			html_url: `https://github.com/${REPO}/actions/runs/${r.id}`,
			app: { id: r.app ?? GITHUB_ACTIONS_APP_ID },
			...(r.suite === undefined ? {} : { check_suite: { id: r.suite } }),
		}));
		return { total_count: opts.total ?? runs.length, check_runs: rows };
	};
	return Object.assign(api, { calls });
}

describe("readCi verdicts", () => {
	test("success: every latest Actions run passed (neutral and skipped pass)", async () => {
		const read = await readCi(apiOf([run(1, "test", "success"), run(2, "lint", "skipped")]), REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.sha).toBe(SHA);
		expect(read.jobs.map((job) => [job.name, job.state])).toEqual([
			["test", "success"],
			["lint", "neutral"],
		]);
	});

	test("failure names the failed job and its URL", async () => {
		const read = await readCi(apiOf([run(1, "test", "failure"), run(2, "lint", null)]), REPO, SHA);
		expect(read.verdict).toBe("failure");
		expect(read.failed).toEqual([
			{ name: "test", conclusion: "failure", url: `https://github.com/${REPO}/actions/runs/1` },
		]);
	});

	test("pending while one runs", async () => {
		expect((await readCi(apiOf([run(1, "test", "success"), run(2, "e2e", null)]), REPO, SHA)).verdict).toBe("pending");
	});

	test("a conclusion it does not know passes nothing: the read waits, whatever else is green", async () => {
		const unknown = run(2, "lint", "brand_new_conclusion");
		const read = await readCi(apiOf([run(1, "test", "success"), unknown]), REPO, SHA);
		expect(read.verdict).toBe("pending");
		expect(read.jobs.map((job) => [job.name, job.state])).toEqual([
			["test", "success"],
			["lint", "pending"],
		]);
		expect((await readCi(apiOf([unknown]), REPO, SHA, { required: ["lint"] })).verdict).toBe("pending");
	});

	test("none when there is no run", async () => {
		expect((await readCi(apiOf([]), REPO, SHA)).verdict).toBe("none");
	});

	test("a required job without a run is pending; jobs outside required are not counted", async () => {
		const api = apiOf([run(1, "test", "success"), run(2, "docs", "failure")]);
		expect((await readCi(api, REPO, SHA, { required: ["test", "e2e"] })).verdict).toBe("pending");
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r31 F1: a required matrix job is met by its legs", async () => {
		const legs = apiOf([
			run(1, "test (ubuntu-latest)", "success"),
			run(2, "test (windows-latest)", "success"),
			run(3, "lint", "success"),
		]);
		expect((await readCi(legs, REPO, SHA, { required: ["test", "lint"] })).verdict).toBe("success");
	});

	test("r31 F1: one failing matrix leg fails the verdict and names the leg", async () => {
		const legs = apiOf([run(1, "test (ubuntu-latest)", "success"), run(2, "test (windows-latest)", "failure")]);
		const read = await readCi(legs, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("failure");
		expect(read.failed).toEqual([
			{ name: "test (windows-latest)", conclusion: "failure", url: `https://github.com/${REPO}/actions/runs/2` },
		]);
	});

	test("r31 F1: one pending matrix leg keeps the verdict pending", async () => {
		const legs = apiOf([run(1, "test (ubuntu-latest)", "success"), run(2, "test (windows-latest)", null)]);
		expect((await readCi(legs, REPO, SHA, { required: ["test"] })).verdict).toBe("pending");
	});

	test.each([
		["r31 F1: a name that merely starts with the required name does not count", "test-unit", ["test"], "pending"],
		[
			"r31 F1: a run literally named `test (unit)` also satisfies `test` (fail-closed edge: it must pass too)",
			"test (unit)",
			["test"],
			"success",
		],
		["r46 F5: a reusable workflow job `test / build` satisfies required `test`", "test / build", ["test"], "success"],
		["r46 F5: `test-unit / x` does not satisfy required `test`", "test-unit / x", ["test"], "pending"],
		[
			"r46 F5: a matrix leg of a reusable caller still satisfies `test`",
			"test (ubuntu-latest) / test",
			["test"],
			"success",
		],
		[
			"r46 F5: the full reusable name still matches when required explicitly",
			"test / build",
			["test / build"],
			"success",
		],
	])("%s", async (_title, name, required, verdict) => {
		const api = apiOf([run(1, name, "success")]);
		expect((await readCi(api, REPO, SHA, { required })).verdict).toBe(verdict as CiVerdict);
	});

	test("runs of another head_sha are strangers and do not count", async () => {
		const api = apiOf([run(1, "test", "success", { head_sha: OTHER }), run(2, "test", "failure", { head_sha: OTHER })]);
		expect((await readCi(api, REPO, SHA)).verdict).toBe("none");
		const mixed = apiOf([run(1, "test", null), run(2, "test", "success", { head_sha: OTHER })]);
		expect((await readCi(mixed, REPO, SHA)).verdict).toBe("pending");
	});

	test("a partial answer (total_count not reached) throws", async () => {
		await expect(readCi(apiOf([run(1, "test", "success")], { total: 3 }), REPO, SHA)).rejects.toThrow(
			"incomplete check runs",
		);
	});

	test("a malformed page throws", async () => {
		await expect(readCi(async () => ({ check_runs: "x" }), REPO, SHA)).rejects.toThrow("incomplete check runs");
	});

	test("pages are read until total_count", async () => {
		const runs = [run(1, "a", "success"), run(2, "b", "success"), run(3, "c", "failure")];
		const api = apiOf(runs, { perPage: 2 });
		expect((await readCi(api, REPO, SHA)).verdict).toBe("failure");
		const checkCalls = api.calls.filter((call) => call.includes("check-runs"));
		expect(checkCalls).toHaveLength(2);
		expect(checkCalls[0]).toContain(`repos/${REPO}/commits/${SHA}/check-runs?filter=latest`);
	});

	test("r25 F2: more than 500 latest check runs still read (6 pages of 100, total 550)", async () => {
		const runs = Array.from({ length: 550 }, (_, i) => run(i + 1, `job-${i + 1}`, "success"));
		const api = apiOf(runs, { perPage: 100 });
		const read = await readCi(api, REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.jobs).toHaveLength(550);
		expect(api.calls.filter((call) => call.includes("check-runs"))).toHaveLength(6);
	});

	test("AC-19: a success from another app (not GitHub Actions) never makes it green", async () => {
		expect((await readCi(apiOf([run(1, "test", "success", { app: 99 })]), REPO, SHA)).verdict).toBe("none");
		const required = await readCi(apiOf([run(1, "test", "success", { app: 99 })]), REPO, SHA, { required: ["test"] });
		expect(required.verdict).not.toBe("success");
		const mixed = apiOf([run(1, "test", "success", { app: 99 }), run(2, "lint", "success")]);
		expect((await readCi(mixed, REPO, SHA, { required: ["test", "lint"] })).verdict).toBe("pending");
	});

	test("r25 F3: a stale check run is finished, not pending", async () => {
		const mixed = await readCi(apiOf([run(1, "test", "success"), run(2, "e2e", "stale")]), REPO, SHA);
		expect(mixed.verdict).toBe("success");
		expect(mixed.jobs.map((job) => [job.name, job.state])).toEqual([
			["test", "success"],
			["e2e", "neutral"],
		]);
		const only = await readCi(apiOf([run(1, "e2e", "stale")]), REPO, SHA);
		expect(only.verdict).toBe("success");
		expect(only.jobs[0]?.state).toBe("neutral");
	});

	test("the latest run of a name wins", async () => {
		const read = await readCi(apiOf([run(5, "test", "success"), run(3, "test", "failure")]), REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.jobs).toHaveLength(1);
	});

	test("r55 F1: only superseded suites ran — no counted run is pending, not success", async () => {
		// A re-run created a newer ci.yml suite (12) whose jobs have not started; the check-runs answer still
		// holds only the old suite's (10) runs. With no required names that used to read as `success`.
		const api = apiOf([run(5, "test", "success", { suite: 10 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 12)],
		});
		const read = await readCi(api, REPO, SHA);
		expect(read.verdict).toBe("pending");
		expect(read.jobs).toHaveLength(1);
	});

	test("r47 F1: a foreign suite's success does not mask ci.yml's pending `test`", async () => {
		const api = apiOf([run(5, "test", null, { suite: 11 }), run(10, "test", "success", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("pending");
		expect(read.jobs).toHaveLength(2);
	});

	test("r47 F1: a foreign suite's failure does not fail ci.yml's passing `test`", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(10, "test", "failure", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("success");
		expect(read.failed).toEqual([]);
	});

	test("r47 F1: a superseded ci.yml suite does not decide the verdict (a re-run replaces it)", async () => {
		const api = apiOf([run(5, "test", "failure", { suite: 10 }), run(9, "test", "success", { suite: 11 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 11)],
		});
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r47 F1: without required names only current suites count", async () => {
		const api = apiOf([run(5, "test", "failure", { suite: 10 }), run(9, "test", "success", { suite: 11 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 11)],
		});
		expect((await readCi(api, REPO, SHA)).verdict).toBe("success");
	});

	test("r47 F1: a required name ci.yml never ran falls back to another workflow's current suite", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(6, "bench", "success", { suite: 33 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/bench.yml", 33)],
		});
		expect((await readCi(api, REPO, SHA, { required: ["bench"] })).verdict).toBe("success");
		expect((await readCi(api, REPO, SHA, { required: ["test", "bench"] })).verdict).toBe("success");
	});

	test("r47 F1: same-named runs of two suites are both listed", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(10, "test", "success", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA);
		expect(read.jobs.map((job) => job.name)).toEqual(["test", "test"]);
	});
});
