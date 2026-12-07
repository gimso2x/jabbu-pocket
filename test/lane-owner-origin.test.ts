import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OWNER_ORIGIN_MAX_CHARS, ownerOriginBlock } from "../src/lanes/owner-origin";
import { buildLanePrompt } from "../src/lanes/trigger";
import type { InboundRow } from "../src/store/db-rows";
import { CHANNEL, makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const ORIGIN = `discord/dm/${OWNER_DM}`;
const QUOTED_HEAD = "[인용·전달된 자료]";

const rowOf = (messageId: string, text: string): InboundRow => ({
	platformMessageId: messageId,
	originKey: ORIGIN,
	epoch: 1,
	textRef: text,
	state: "pending",
	createdAt: 1,
	dispatchedAt: null,
	opRef: null,
	entryCursor: null,
	threadRef: `${ORIGIN}:T1`,
	peerUserId: null,
	uncertainReason: null,
	uncertainAt: null,
	injected: false,
});

/** A lookup returning `rows` for every origin, remembering the filters it was asked for. */
function lookupOf(rows: InboundRow[]): {
	asked: Array<{ originKey: string; limit: number }>;
	listInbound(filter: { originKey: string; limit: number }): InboundRow[];
} {
	const asked: Array<{ originKey: string; limit: number }> = [];
	return {
		asked,
		listInbound(filter) {
			asked.push(filter);
			return rows;
		},
	};
}

describe("ownerOriginBlock", () => {
	test("the newest owner message reaches the block inside a quoted fence, read newest-first with a cap", () => {
		const store = lookupOf([rowOf("m2", "두 번째 오너 지시"), rowOf("m1", "첫 질문")]);
		const block = ownerOriginBlock(ORIGIN, store);
		expect(block).toBeDefined();
		expect(block).toContain(QUOTED_HEAD);
		expect(block).toContain("<<<quoted-");
		expect(block).toContain("두 번째 오너 지시");
		expect(block).not.toContain("첫 질문");
		expect(store.asked).toEqual([{ originKey: ORIGIN, limit: 1 }]);
	});

	test("no origin, no rows, or a blank message leaves the block out", () => {
		expect(ownerOriginBlock(undefined, lookupOf([rowOf("m1", "있음")]))).toBeUndefined();
		expect(ownerOriginBlock(ORIGIN, lookupOf([]))).toBeUndefined();
		expect(ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", "   \n  ")]))).toBeUndefined();
	});

	test("a secret in the message is masked before it reaches the prompt", () => {
		const block = ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", "토큰은 xoxb-TEST-0 입니다")]));
		expect(block).toContain("[REDACTED]");
		expect(block).not.toContain("xoxb-TEST-0");
	});

	test("a message over the cap is cut at code points with a marker line", () => {
		const long = `${"a".repeat(OWNER_ORIGIN_MAX_CHARS - 1)}😀뒷부분`;
		const block = ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", long)]));
		expect(block).toContain(`[오너 원문 ${long.length}자 중 앞 ${OWNER_ORIGIN_MAX_CHARS}자만 포함]`);
		const body = (block ?? "").split("\n").find((line) => line.startsWith("aaa")) ?? "";
		expect(body).not.toContain("뒷부분");
		// The cut dropped the lone high surrogate (code-point safe) instead of closing the fence mid-pair.
		expect(body.length).toBe(OWNER_ORIGIN_MAX_CHARS - 1);
		expect(body).not.toContain("\uFFFD");
	});
});

describe("buildLanePrompt owner origin section", () => {
	const promptOf = (ownerOrigin?: string): string =>
		buildLanePrompt({
			name: "demo",
			title: "Demo",
			cwd: "/tmp/p",
			brief: "브리프 본문",
			branch: "lane/L-1",
			baseBranch: "main",
			acceptance: [{ id: "AC-1", text: "된다" }],
			ownerOrigin,
		});

	test("the block is its own section between the brief and the acceptance criteria", () => {
		const prompt = promptOf(`${QUOTED_HEAD} 인용 본문`);
		const briefAt = prompt.indexOf("브리프 본문");
		const originAt = prompt.indexOf("[오너 원문]");
		const acceptanceAt = prompt.indexOf("수락기준:");
		expect(briefAt).toBeGreaterThan(-1);
		expect(originAt).toBeGreaterThan(briefAt);
		expect(acceptanceAt).toBeGreaterThan(originAt);
		expect(prompt.match(/\[오너 원문\]/g)).toHaveLength(1);
	});

	test("no owner origin leaves no section", () => {
		expect(promptOf(undefined)).not.toContain("[오너 원문]");
	});
});

describe("lane start carries the owner origin", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-owner-origin-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("a lane started from a conversation gets its latest owner message as [오너 원문]; without one, no section", async () => {
		const h = laneHarness(home.dir);
		h.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "e1"));
		h.store.recordInbound({ originKey: ORIGIN, platformMessageId: "m1", textRef: "이전 지시" });
		h.store.recordInbound({ originKey: ORIGIN, platformMessageId: "m2", textRef: "최신 오너 지시 원문" });
		const repo = makeRepo(repos);
		const withOrigin = await h.manager.start({
			title: "with origin",
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: ORIGIN,
		});
		const bareOrigin = "discord/ch/900000000000000000/t/T1";
		h.store.ensureOrigin(bareOrigin, join(home.dir, "sessions", "e2"));
		const withoutMessage = await h.manager.start({
			title: "without message",
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: bareOrigin,
		});
		await h.settle();
		const originPrompt = h.prompts(withOrigin.originKey)[0] ?? "";
		expect(originPrompt).toContain("[오너 원문]");
		expect(originPrompt).toContain("최신 오너 지시 원문");
		expect(originPrompt).not.toContain("이전 지시");
		const barePrompt = h.prompts(withoutMessage.originKey)[0] ?? "";
		expect(barePrompt).not.toContain("[오너 원문]");
		h.close();
	});
});
