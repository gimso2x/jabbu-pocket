import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isRecalledAutoReport } from "../src/core/recall-demote";
import { ownerOriginBlock } from "../src/lanes/owner-origin";
import { createLogger } from "../src/log";
import "../src/monitors/store-ledgers";
import { buildOnboardingTool } from "../src/onboarding/tools";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

// Only what the owner typed is quoted as the owner's words: not a report the bot injected, a message the core fed a
// lane (`lane:`), or the resume prompt of a turn a restart cut (`cut-`).
const ORIGIN = "discord/dm/123456789012345678"; // gitleaks:allow (fake snowflake)
const REPORT = "[자동 후속] 레인이 끝났습니다";

const NOT_TYPED = [
	["an injected report", { platformMessageId: "auto-1", injected: true }],
	["a core lane message", { platformMessageId: "lane:x:steer:1" }],
	["a restart resume row", { platformMessageId: "cut-m1" }],
] as const;

let dirs: string[];
let dir: string;
let store: Store;
let now: number;

beforeEach(() => {
	dirs = [];
	dir = trackedTempDir(dirs, "jabbu-owner-typed-");
	now = 1_000;
	store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
	store.ensureOrigin(ORIGIN, join(dir, "s"));
});
afterEach(() => {
	store.close();
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function says(textRef: string, row: { platformMessageId: string; injected?: boolean }): void {
	now += 10;
	store.recordInbound({ originKey: ORIGIN, textRef, threadRef: `${ORIGIN}:T1`, ...row });
	now += 10;
}

describe("the lane's owner-origin block", () => {
	test.each(NOT_TYPED)("skips %s and quotes the owner message before it", (_label, row) => {
		says("배포 전에 로그를 확인해", { platformMessageId: "m1" });
		says(REPORT, row);

		const block = ownerOriginBlock(ORIGIN, store);

		expect(block).toContain("배포 전에 로그를 확인해");
		expect(block).not.toContain(REPORT);
	});

	test("is left out when the owner wrote nothing", () => {
		for (const [, row] of NOT_TYPED) says(REPORT, row);
		expect(ownerOriginBlock(ORIGIN, store)).toBeUndefined();
	});

	test("quotes the channel message a thread was opened for, without the memo, until the owner writes there", () => {
		const thread = "discord/ch/7/t/8";
		store.ensureOrigin(thread, join(dir, "t"));
		const handOff = (id: string) =>
			store.recordInbound({
				originKey: thread,
				platformMessageId: `${id}#handoff`,
				textRef: "배포 스크립트를 고쳐\n\n[메모] 모델이 쓴 메모",
				threadRef: "8",
				injected: true,
			});
		handOff("discord/ch/7:8");
		expect(ownerOriginBlock(thread, store)).toBeUndefined();
		says("배포 스크립트를 고쳐", { platformMessageId: "discord/ch/7:8" });
		expect(ownerOriginBlock(thread, store)).toContain("배포 스크립트를 고쳐");
		expect(ownerOriginBlock(thread, store)).not.toContain("모델이 쓴 메모");
		says(REPORT, { platformMessageId: "discord/ch/7:9", injected: true });
		handOff("discord/ch/7:9");
		expect(ownerOriginBlock(thread, store)).toBeUndefined();
		store.recordInbound({ originKey: thread, platformMessageId: "t1", textRef: "먼저 시험부터", threadRef: "8" });
		expect(ownerOriginBlock(thread, store)).toContain("먼저 시험부터");
	});

	test("keeps an owner message whose id only resembles the core prefixes", () => {
		says("그대로 인용", { platformMessageId: "LANE:x" });
		expect(ownerOriginBlock(ORIGIN, store)).toContain("그대로 인용");
	});
});

describe("onboarding evidence", () => {
	const tool = () =>
		buildOnboardingTool({
			originKey: ORIGIN,
			store,
			notesPath: join(dir, "owner.md"),
			timezone: "Asia/Seoul",
			now: () => now,
			log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		});
	const call = (params: Record<string, unknown>) => tool().execute(params, { signal: new AbortController().signal });
	const consent = () => call({ op: "consent", reply: "yes", message: "네" });

	test.each(NOT_TYPED)("refuses %s as the owner's words and takes the owner's own", async (_label, row) => {
		await call({ op: "start" });
		says("네", row);
		await expect(consent()).rejects.toThrow("오너가 실제로 보낸 글");
		says("네", { platformMessageId: "m2" });
		await consent();
	});
});

test("an injected report is still recalled as an automatic one, and the same words typed by the owner are not", () => {
	const recalled = (platformMessageId: string, injected: boolean) => {
		says(REPORT, { platformMessageId, injected });
		const createdAt = store.getInbound(platformMessageId)?.createdAt ?? 0;
		return isRecalledAutoReport(
			{ text: REPORT, threadRef: `${ORIGIN}:T1`, createdAt } as Parameters<typeof isRecalledAutoReport>[0],
			ORIGIN,
			(originKey, after) => store.listInbound({ originKey, after, limit: Number.MAX_SAFE_INTEGER }),
		);
	};
	expect(recalled("auto-1", true)).toBe(true);
	expect(recalled("m1", false)).toBe(false);
});
