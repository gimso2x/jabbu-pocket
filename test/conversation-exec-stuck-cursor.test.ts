// A child that is alive but cannot answer the cursor read (`get_entries`): the message must end in a finite number of
// tries, and `!stop` / `!new` / `!status` behind it must still run. Rows are recorded first and drained by
// `resumePending`, as the daemon does.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginRouter, type OriginRouterDeps, openBotStore, sessionDirFor } from "../src/core/origin";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

const ORIGIN = "slack/dm/D1";

/** `cursorFault`: every `leafId()` fails with that code, like a wedged child; `abort()` never answers either. */
class CursorDriver extends FakeOmpDriver {
	cursorFault: "request_timeout" | "rpc_error" | undefined;
	promptTimeout = false;
	cursorReads = 0;
	stops = 0;
	onCursorRead: (() => void) | undefined;
	constructor(readonly options: FakeOmpDriverOptions) {
		super(options);
	}
	/** The session file real omp has on disk before the first prompt. */
	async ensureSessionOnDisk(): Promise<string> {
		const dir = this.options.sessionDir ?? "";
		const file = join(dir, "session.jsonl");
		mkdirSync(dir, { recursive: true });
		if (!existsSync(file)) writeFileSync(file, '{"type":"session","id":"s1"}\n');
		return file;
	}
	override async leafId(): Promise<string | null> {
		this.cursorReads++;
		this.onCursorRead?.();
		if (this.cursorFault !== undefined) throw new OmpDriverError(this.cursorFault, "no response to get_entries");
		return super.leafId();
	}
	override async prompt(text: string): Promise<string> {
		const opRef = await super.prompt(text);
		if (this.promptTimeout) throw new OmpDriverError("request_timeout", "no response to prompt");
		return opRef;
	}
	override async abort(): Promise<void> {
		if (this.cursorFault !== undefined) throw new OmpDriverError("request_timeout", "no response to abort");
		return super.abort();
	}
	override async stop(): Promise<void> {
		this.stops++;
		return super.stop();
	}
}

const tempDir = useTempDirs();

/** `setUp(driver, index)` prepares the index-th child before the mailbox sees it. */
function rig(
	setUp: (driver: CursorDriver, index: number) => void,
	options: FakeOmpDriverOptions = {},
	deps: Partial<OriginRouterDeps> = {},
) {
	const dir = tempDir("jabbu-cursor-");
	const clock = new FakeClock();
	const store = openBotStore(join(dir, "j.db"), clock);
	const sessions = new FakeSessionStore();
	const drivers: CursorDriver[] = [];
	const router = new OriginRouter({
		timezone: "UTC",
		store,
		clock,
		sessionsRoot: join(dir, "sessions"),
		log: createLogger({ sink: () => undefined, clock, redact }),
		statusProvider: () => "status-answer",
		driverFactory: (_origin, sessionDir) => {
			const driver = new CursorDriver({ sessionDir, store: sessions, ...options });
			setUp(driver, drivers.length);
			drivers.push(driver);
			return driver;
		},
		...deps,
	});
	const box = router.mailbox(ORIGIN);
	let n = 0;
	const record = (text: string): string => {
		const id = `D1:${++n}`;
		clock.advance(1_000);
		store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
		store.recordInbound({ originKey: ORIGIN, platformMessageId: id, textRef: text, threadRef: "D1:-" });
		return id;
	};
	const drain = () => within(box.resumePending(), 5_000, "the drain");
	const send = async (...texts: string[]): Promise<string[]> => {
		const ids = texts.map(record);
		await drain();
		return ids;
	};
	/** Ends the running turn and waits until the drain that follows it is over. */
	const finish = async (driver: CursorDriver) => {
		const ended = box.whenTurnEnds();
		driver.release();
		await within(ended, 5_000, "the turn to end");
		await drain();
	};
	return {
		store,
		box,
		drivers,
		send,
		drain,
		finish,
		state: (id: string) => store.getInbound(id)?.state,
		bodies: () => store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body),
		calls: (kind: "prompt" | "steer") =>
			drivers.flatMap((d, i) => d.calls.filter((c) => c.startsWith(`${kind}:`)).map((c) => ({ child: i, call: c }))),
	};
}

/** What each command leaves behind once it ran. */
const COMMANDS = [
	["!stop", "멈"],
	["!new", "새 대화를 시작했습니다"],
	["!status", "status-answer"],
] as const;

describe("cursor read fails with no turn running", () => {
	test("retries once on a new child, which prompts the message exactly once", async () => {
		const h = rig((d, i) => {
			if (i === 0) d.cursorFault = "request_timeout";
		});
		const [id = ""] = await h.send("hello");
		await within(h.box.whenTurnEnds(), 5_000, "the turn to end");
		await h.drain();
		expect(h.drivers.map((d) => d.stops)).toEqual([1, 0]);
		expect(h.calls("prompt").map((c) => c.child)).toEqual([1]);
		expect(h.state(id)).toBe("answered");
		await h.box.close();
	});

	test.each(["request_timeout", "rpc_error"] as const)(
		"%s on both children closes the message as failed with one notice, and the next one gets a fresh child",
		async (code) => {
			const h = rig((d) => {
				d.cursorFault = code;
			});
			const [first = ""] = await h.send("first");
			await h.drain();
			expect(h.state(first)).toBe("failed_notified");
			expect(h.drivers.map((d) => d.stops)).toEqual([1, 1]);
			expect(h.bodies().filter((body) => body.startsWith("[turn failed]"))).toHaveLength(1);
			const [second = ""] = await h.send("second");
			expect(h.drivers).toHaveLength(4);
			expect(h.state(second)).toBe("failed_notified");
			expect(h.calls("prompt")).toEqual([]);
			await h.box.close();
		},
	);

	test.each(COMMANDS)("%s behind the failing message still runs", async (command, answer) => {
		const h = rig((d) => {
			d.cursorFault = "request_timeout";
		});
		const [first = "", cmd = ""] = await h.send("first", command);
		expect(h.state(first)).not.toBe("pending");
		expect(h.state(cmd)).not.toBe("pending");
		expect(h.bodies().some((body) => body.includes(answer))).toBe(true);
		await h.box.close();
	});

	test("a new session stays new on the child that replaces the first one", async () => {
		const checked: number[] = [];
		const h = rig(
			(d, i) => {
				if (i < 2) d.cursorFault = "request_timeout";
			},
			{},
			{
				launchRefusal: async () => {
					checked.push(h.drivers.length);
					return undefined;
				},
			},
		);
		await h.send("first");
		await h.drain();
		// Neither child was prompted, so the next message still opens the session.
		await h.send("second");
		await h.drain();
		await h.send("third");
		expect(h.calls("prompt")).toHaveLength(2);
		expect(checked).toEqual([1, 2, 3]);
		await h.box.close();
	});

	test("a read that fails while the daemon shuts down leaves the message for the next process", async () => {
		const h = rig((d) => {
			d.cursorFault = "request_timeout";
			d.onCursorRead = () => h.box.stopDispatching();
		});
		const [id = ""] = await h.send("hello");
		expect(h.state(id)).toBe("pending");
		expect(h.drivers).toHaveLength(1);
		expect(h.bodies()).toEqual([]);
		await h.box.close();
	});

	test("a prompt that may have reached the child is not sent again", async () => {
		const h = rig(
			(d, i) => {
				d.promptTimeout = i === 0;
			},
			{ holdTurns: true },
		);
		const [id = ""] = await h.send("once");
		await h.drain();
		expect(h.state(id)).toBe("uncertain");
		expect(h.calls("prompt")).toHaveLength(1);
		await h.box.close();
	});
});

describe("cursor read fails while a turn runs", () => {
	/** A held first turn whose child then stops answering the cursor read. */
	async function wedged(code: "request_timeout" | "rpc_error" = "request_timeout") {
		const h = rig(() => undefined, { holdTurns: true });
		const [first = ""] = await h.send("first");
		const child = h.drivers[0];
		if (child === undefined) throw new Error("no child");
		child.cursorFault = code;
		return { ...h, first, child };
	}

	test("a timed-out steer keeps the child and the turn, and is not read again while the turn runs", async () => {
		const h = await wedged();
		const [second = ""] = await h.send("second");
		const reads = h.child.cursorReads;
		const [third = ""] = await h.send("third");
		await h.drain();
		expect(h.child.cursorReads).toBe(reads);
		expect(h.child.stops).toBe(0);
		expect(h.box.state.busy).toBe(true);
		expect([h.state(second), h.state(third)]).toEqual(["pending", "pending"]);
		expect(h.calls("steer")).toEqual([]);
		await h.box.close();
	});

	test("after the turn ends the waiting messages go to a new child, in order and once each", async () => {
		const h = await wedged();
		const [second = "", third = ""] = await h.send("second", "third");
		await h.finish(h.child);
		const next = h.drivers[1];
		if (next === undefined) throw new Error("no second child");
		expect(h.child.stops).toBe(1);
		expect(h.calls("prompt").map((c) => [c.child, c.call.includes("second")])).toEqual([
			[0, false],
			[1, true],
		]);
		expect(h.calls("steer").map((c) => [c.child, c.call.includes("third")])).toEqual([[1, true]]);
		await h.finish(next);
		expect([h.state(second), h.state(third)]).toEqual(["answered", "answered"]);
		await h.box.close();
	});

	test("!stop behind the waiting message stops the turn and cancels that message", async () => {
		const h = await wedged();
		const [second = "", stop = ""] = await h.send("second", "!stop");
		expect(h.box.state.busy).toBe(false);
		expect(h.state(second)).toBe("discarded");
		expect(h.state(stop)).toBe("answered");
		expect(h.calls("prompt")).toHaveLength(1);
		await h.box.close();
	});

	test("!new behind the waiting message starts a new epoch", async () => {
		const h = await wedged();
		const [second = "", neu = ""] = await h.send("second", "!new");
		expect(h.box.state.busy).toBe(false);
		expect(h.store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect(h.state(second)).toBe("discarded");
		expect(h.state(neu)).not.toBe("pending");
		expect(h.bodies().some((body) => body.includes("새 대화를 시작했습니다"))).toBe(true);
		await h.box.close();
	});

	test.each(["request_timeout", "rpc_error"] as const)(
		"!status behind a message whose steer got %s answers at once; the message keeps waiting",
		async (code) => {
			const h = await wedged(code);
			const [second = "", status = ""] = await h.send("second", "!status");
			expect(h.box.state.busy).toBe(true);
			expect(h.child.stops).toBe(0);
			expect(h.state(second)).toBe("pending");
			expect(h.state(status)).toBe("answered");
			expect(h.bodies()).toContain("status-answer");
			await h.box.close();
		},
	);

	test("!stop then !new in one drain run once each", async () => {
		const h = await wedged();
		const [second = "", stop = "", neu = ""] = await h.send("second", "!stop", "!new");
		expect(h.store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect([h.state(second), h.state(stop), h.state(neu)]).toEqual(["discarded", "answered", "discarded"]);
		expect(h.bodies().filter((body) => body.includes("새 대화를 시작했습니다"))).toHaveLength(1);
		await h.box.close();
	});
});
