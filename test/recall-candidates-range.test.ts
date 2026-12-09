import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

// The thread origins of a channel are read as a key range (`discord/ch/<id>/t/` up to `discord/ch/<id>/t0`), so a
// channel whose id starts with another channel's id must not leak into it.

const SHORT = "300000000000000001";
const LONG = "3000000000000000012";

let dir: string;
let store: Store;
let seq = 0;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-recall-range-"));
	store = openStore({
		timezone: "Asia/Seoul",
		path: join(dir, "jabbu.db"),
		clock: new FakeClock(Date.UTC(2026, 10, 1)),
		redact,
	});
	seq = 0;
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function ask(originKey: string, threadRef: string, text: string): void {
	store.ensureOrigin(originKey, join(dir, "sessions", String(++seq)));
	store.recordInbound({ originKey, platformMessageId: `m${seq}`, textRef: text, threadRef });
}

function answer(originKey: string, threadRef: string, body: string, confirmed: boolean): void {
	store.ensureOrigin(originKey, join(dir, "sessions", String(++seq)));
	const rows = store.recordAnswer({ originKey, opRef: `op-${seq}`, threadRef, parts: [body] });
	if (!confirmed) return;
	store.claimDue();
	for (const row of rows) store.confirmDelivery(row.deliveryId);
}

describe("listRecallCandidates origin range", () => {
	test("a channel reads its own thread and DM origins, not a channel whose id it prefixes", () => {
		ask(`discord/ch/${SHORT}/t/700000000000000001`, `${SHORT}:700000000000000001`, "short thread question");
		ask(`discord/dm/${SHORT}`, `${SHORT}:700000000000000003`, "short dm question");
		ask(`discord/ch/${LONG}/t/700000000000000002`, `${LONG}:700000000000000002`, "long thread question");
		answer(`discord/ch/${SHORT}/t/700000000000000001`, `${SHORT}:700000000000000001`, "short thread answer", true);
		answer(`discord/ch/${LONG}/t/700000000000000002`, `${LONG}:700000000000000002`, "long thread answer", true);
		const texts = (channel: string) =>
			store
				.listRecallCandidates(channel, "none", 50)
				.map((c) => c.text)
				.sort();
		expect(texts(SHORT)).toEqual(["short dm question", "short thread answer", "short thread question"]);
		expect(texts(LONG)).toEqual(["long thread answer", "long thread question"]);
	});

	test("only a confirmed bot answer is a candidate", () => {
		const origin = `discord/ch/${SHORT}/t/700000000000000001`;
		answer(origin, `${SHORT}:700000000000000001`, "confirmed answer", true);
		answer(origin, `${SHORT}:700000000000000001`, "still pending answer", false);
		expect(store.listRecallCandidates(SHORT, "none", 50).map((c) => c.text)).toEqual(["confirmed answer"]);
	});
});
