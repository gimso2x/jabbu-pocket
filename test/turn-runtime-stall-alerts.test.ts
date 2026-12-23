import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../src/daemon/daemon-store";
import { formatStallNotice } from "../src/daemon/notices";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeClock } from "./helpers/fake-clock";

const CHAT = "discord/dm/1";
const MONITOR = "monitor/m1";

let dir: string;
let dbPath: string;
let clock: FakeClock;
let store: DaemonStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "stall-alerts-"));
	dbPath = join(dir, "jabbu.db");
	clock = new FakeClock();
	store = new DaemonStore(
		dbPath,
		clock,
		() => {},
		() => {},
		createLogger({ sink: () => undefined, clock, redact }),
		{},
		"Asia/Seoul",
	);
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A dispatched turn of `opRef` with its stall incident open. */
function stalled(originKey: string, opRef: string, ...ids: string[]): void {
	store.ensureOrigin(originKey, `/s/${opRef}`);
	for (const id of ids.length > 0 ? ids : [`row-${opRef}`]) {
		store.recordInbound({ originKey, platformMessageId: id, textRef: "x" });
		store.markDispatched(id, { opRef, entryCursor: null });
	}
	store.recordAlertIncident(`stall:${opRef}`, "stall", clock.now());
}

function status(scope: string): string | undefined {
	const raw = new Database(dbPath, { readonly: true });
	const row = raw.query("SELECT status FROM alert_incidents WHERE scope = ?").get(scope) as { status: string } | null;
	raw.close();
	return row?.status;
}

function answer(originKey: string, opRef: string): void {
	store.recordAnswer({ originKey, opRef, threadRef: "1:-", parts: ["ok"] });
}

function fail(originKey: string, opRef: string, reason = "aborted"): void {
	store.recordTurnFailure({ originKey, opRef, threadRef: "1:-", notice: "[turn failed]" }, reason);
}

describe("stall incident ends with its turn", () => {
	test.each([
		["failed or aborted turn", CHAT, () => fail(CHAT, "op-1")],
		["interrupted turn closed at startup", CHAT, () => fail(CHAT, "op-1", "interrupted")],
		["monitor turn success", MONITOR, () => answer(MONITOR, "op-1")],
		["monitor turn failure", MONITOR, () => fail(MONITOR, "op-1", "stall_abort")],
		["discard by !stop or /new", CHAT, () => void store.discard("row-op-1", "stop:cmd")],
		[
			"cut turn continued after a restart",
			CHAT,
			() =>
				void store.recordContinuation({
					originKey: CHAT,
					opRef: "op-1",
					threadRef: "1:-",
					notice: "continued",
					platformMessageId: "continue:row-op-1",
					textRef: "go on",
					peerUserId: null,
					injected: false,
				}),
		],
	])("%s", (_name, originKey, end) => {
		stalled(originKey, "op-1");
		stalled(originKey, "op-2");
		end();
		expect(status("stall:op-1")).toBe("resolved");
		expect(status("stall:op-2")).toBe("alerted");
	});

	test("a turn with rows still dispatched keeps its incident until the last one is discarded", () => {
		stalled(CHAT, "op-1", "a", "b");
		store.discard("a", "stop:cmd");
		expect(status("stall:op-1")).toBe("alerted");
		store.discard("b", "stop:cmd");
		expect(status("stall:op-1")).toBe("resolved");
	});

	test("discarding a row that was never dispatched resolves nothing", () => {
		stalled(CHAT, "op-1");
		store.recordInbound({ originKey: CHAT, platformMessageId: "waiting", textRef: "y" });
		store.discard("waiting", "op-1");
		expect(status("stall:op-1")).toBe("alerted");
	});

	test.each([
		["success", () => answer(MONITOR, "op-1")],
		["failure", () => fail(MONITOR, "op-1")],
	])("a monitor turn %s leaves the failure run and provider limit open", (_name, end) => {
		stalled(MONITOR, "op-1");
		store.recordAlertIncident(`turns:${MONITOR}`, "x", clock.now());
		store.recordAlertIncident("provider:limit", "x", clock.now());
		end();
		expect(status(`turns:${MONITOR}`)).toBe("alerted");
		expect(status("provider:limit")).toBe("alerted");
	});

	test("a failed turn leaves the failure run open", () => {
		stalled(CHAT, "op-1");
		store.recordAlertIncident(`turns:${CHAT}`, "x", clock.now());
		fail(CHAT, "op-1");
		expect(status(`turns:${CHAT}`)).toBe("alerted");
	});

	test("chat commands resolve nothing of a turn's", () => {
		stalled(CHAT, "stop:cmd");
		store.recordAlertIncident(`turns:${CHAT}`, "x", clock.now());
		answer(CHAT, "stop:cmd");
		expect(status("stall:stop:cmd")).toBe("alerted");
		expect(status(`turns:${CHAT}`)).toBe("alerted");
	});
});

describe("stall abort notice count", () => {
	const abort = (count: number): string =>
		formatStallNotice({
			originKey: MONITOR,
			threadRef: "1:-",
			opRef: "op-1",
			kind: "abort",
			phase: "first_event",
			count,
			totalSilentMs: 60_000,
		});

	test("an abort before any stall was counted says at least one", () => {
		expect(abort(0)).toContain("(중단 1회)");
	});

	test("a counted abort keeps its number", () => {
		expect(abort(3)).toContain("(중단 3회)");
	});
});
