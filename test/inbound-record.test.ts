import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordInbound } from "../src/channel/inbound";
import type { CoreSink, InboundMessage } from "../src/channel/types";
import { openBotStore } from "../src/core/origin";
import { createLogger } from "../src/log";
import type { Store } from "../src/store/db";

const message: InboundMessage = {
	platformMessageId: "1:100",
	originKey: "discord/ch/1/t/100",
	text: "이거 확인해줘",
	threadRef: "1:100",
	ownerVerified: true,
};

async function begins(result: { duplicate?: boolean; held?: boolean } | undefined): Promise<number> {
	const core = { onInbound: () => result } as unknown as CoreSink;
	let count = 0;
	const log = createLogger({ sink: () => undefined, redact: (text) => text, clock: { now: () => 0 } });
	await recordInbound(core, log, message, async () => {
		count++;
	});
	return count;
}

describe("recordInbound starts the ⏳ status only for a turn that runs", () => {
	test("a held row (paused lane) gets no status: nothing would ever finish it", async () => {
		expect(await begins({ held: true })).toBe(0);
	});

	test("a normal row still gets its status", async () => {
		expect(await begins({})).toBe(1);
		expect(await begins(undefined)).toBe(1);
	});
});

describe("inbound-identity-conflict", () => {
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-identity-"));
		store = openBotStore(join(dir, "jabbu.db"), { now: () => 1_000_000 }, "Asia/Seoul");
		store.ensureOrigin("o1", join(dir, "s1"));
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("a re-receive that differs only by an envelope is no conflict and the first row keeps its text", () => {
		store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hello" });
		const again = store.recordInbound({
			originKey: "o1",
			platformMessageId: "m1",
			textRef: "NOTICE\n\nhello",
			identityText: "hello",
		});
		expect(again).toMatchObject({ inserted: false, conflict: false });
		expect(store.getInbound("m1")?.textRef).toBe("hello");
	});

	test("a first row stored with the envelope keeps it on a raw-identity re-receive", () => {
		const first = store.recordInbound({
			originKey: "o1",
			platformMessageId: "m2",
			textRef: "NOTICE\n\nhello",
			identityText: "hello",
		});
		expect(first.row.textRef).toBe("NOTICE\n\nhello");
		expect(store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: "hello" }).conflict).toBe(true);
	});

	test("different content is still a conflict", () => {
		store.recordInbound({ originKey: "o1", platformMessageId: "m3", textRef: "hello" });
		const again = store.recordInbound({
			originKey: "o1",
			platformMessageId: "m3",
			textRef: "NOTICE\n\nbye",
			identityText: "bye",
		});
		expect(again.conflict).toBe(true);
	});
});
