import { describe, expect, test } from "bun:test";
import { recordInbound } from "../src/channel/inbound";
import type { CoreSink, InboundMessage } from "../src/channel/types";
import { createLogger } from "../src/log";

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
