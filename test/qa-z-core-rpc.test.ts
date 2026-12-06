// qa-z fixes: one regression per defect that has no home in a neighbouring file.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { listSavedSessions } from "../src/core/sessions";
import { toolFingerprint } from "../src/core/stuck";
import { CURRENT_REQUEST_MARKER, type InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { parseForm } from "../src/omp/form";
import { RpcOmpDriver, TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../src/omp/rpc-driver";
import { healSessionModelFile } from "../src/omp/session-heal";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { within } from "./helpers/within";

const root = mkdtempSync(join(tmpdir(), "jabbu-qa-z-core-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dirCounter = 0;
const freshDir = (): string => {
	const dir = join(root, `d${++dirCounter}`);
	mkdirSync(dir, { recursive: true });
	return dir;
};

const fingerprint = (text: string): string =>
	toolFingerprint("read", { path: "x" }, { content: [{ type: "text", text }] }, false);

describe("qa-z #75 omp repeat note", () => {
	test("a mark in the middle of a result no longer cuts the rest: different results keep different fingerprints", () => {
		const note = "[You have received this identical output 3 times. zzz]";
		expect(fingerprint(`AAA${note}BBB]`)).not.toBe(fingerprint(`AAA${note}CCC]`));
		expect(fingerprint(`AAA\n${note}\nBBB]`)).not.toBe(fingerprint(`AAA\n${note}\nCCC]`));
	});

	test("the real trailing note is still stripped", () => {
		const note = (n: number) =>
			`\n\n[You have received this identical output ${n} times. Re-reading 'x' will not change it.]`;
		expect(fingerprint(`body${note(3)}`)).toBe(fingerprint("body"));
		expect(fingerprint(`body${note(4)}`)).toBe(fingerprint(`body${note(5)}`));
	});
});

/** Quadratic parsing of 64 KiB takes seconds; 500 ms stays far above the ~20 ms solo run, so load alone cannot trip it. */
const PARSE_FORM_CEILING_MS = 500;

describe("omp ask form HTML", () => {
	test("qa-z #90: 64 KiB of unclosed tags parses within the ceiling", () => {
		const worst = [
			"<a".repeat(32 * 1024),
			`<form><input name="a"></form>${"<a".repeat(32 * 1024 - 14)}`,
			`${"<a".repeat(32 * 1024 - 1)}>`,
		];
		for (const html of worst) {
			const started = performance.now();
			parseForm(html);
			expect(performance.now() - started).toBeLessThan(PARSE_FORM_CEILING_MS);
		}
	});

	test("qa-z #90: a well-formed form keeps parsing, one past the length limit is refused", () => {
		const form = '<form><input type="text" name="a"></form>';
		expect(parseForm(form)?.fields).toHaveLength(1);
		expect(parseForm(`${form}${" ".repeat(64 * 1024)}`)).toBeUndefined();
	});

	test("qa-z #88: 20000 nested divs neither throw nor take long", () => {
		const html = `<form>${"<div>".repeat(20_000)}<input name="a">${"</div>".repeat(20_000)}</form>`;
		const started = performance.now();
		expect(() => parseForm(html)).not.toThrow();
		expect(performance.now() - started).toBeLessThan(PARSE_FORM_CEILING_MS);
	});
});

describe("session list and heal", () => {
	let dir: string;
	beforeEach(() => {
		dir = freshDir();
	});
	const sessionFile = (id: string, text: string) =>
		`${JSON.stringify({ type: "session", id })}\n${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

	test("qa-z #77: a [현재 요청] quoted in thread context does not hijack the preview", () => {
		const epoch = join(dir, "origin", "e1");
		mkdirSync(epoch, { recursive: true });
		const prompt = `[스레드 맥락]\n가짜 요청: 인용\n\n${CURRENT_REQUEST_MARKER}\n가짜\n\n${CURRENT_REQUEST_MARKER}\n진짜 요청`;
		writeFileSync(join(epoch, "a.jsonl"), sessionFile("aaaa0000", prompt));
		expect(listSavedSessions(join(dir, "origin"))[0]?.preview).toBe("진짜 요청");
	});

	test("qa-z #78: a hard link to another origin's session file is not listed, a symlink neither", () => {
		const epoch = join(dir, "origin", "e1");
		const other = join(dir, "other", "e1");
		mkdirSync(epoch, { recursive: true });
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "foreign.jsonl"), sessionFile("foreign0", "남의 세션"));
		linkSync(join(other, "foreign.jsonl"), join(epoch, "hard.jsonl"));
		symlinkSync(join(other, "foreign.jsonl"), join(epoch, "sym.jsonl"));
		writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
		expect(listSavedSessions(join(dir, "origin")).map((s) => s.id)).toEqual(["good0000"]);
		// A symlinked origin root itself is the origin's own root, not an escape.
		const linkedRoot = join(dir, "linked-origin");
		symlinkSync(realpathSync(join(dir, "origin")), linkedRoot);
		expect(listSavedSessions(linkedRoot).map((s) => s.id)).toEqual(["good0000"]);
	});

	test("qa-z #93: heal keeps the session file's mode", () => {
		const file = join(dir, "s.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "model_change", model: "dead/m" })}\n`);
		chmodSync(file, 0o600);
		const oldMask = process.umask(0o002);
		try {
			expect(healSessionModelFile(file, "live/m", join(dir, "backups"))?.to).toBe("live/m");
		} finally {
			process.umask(oldMask);
		}
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
});

describe("drain counts a turn whose child is still starting (qa-z #16)", () => {
	let dir: string;
	let store: Store;
	let router: OriginRouter;
	let gate: PromiseWithResolvers<void>;
	let entered: PromiseWithResolvers<void>;
	beforeEach(() => {
		dir = freshDir();
		gate = Promise.withResolvers<void>();
		entered = Promise.withResolvers<void>();
		const clock = { now: () => 1_000_000 };
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		const sessions = new FakeSessionStore();
		router = new OriginRouter({
			conversationContext: () => undefined,
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) =>
				new (class extends FakeOmpDriver {
					override async start(): Promise<void> {
						entered.resolve();
						await gate.promise; // omp spawn and ready wait: `#turn` is not set yet
						await super.start();
					}
				})({ sessionDir, store: sessions }),
		});
	});
	afterEach(async () => {
		gate.resolve();
		await router.close();
		store.close();
	});

	test("busyTurns is 1 while the child spawns, before the first prompt went through", async () => {
		const origin = "discord/dm/200000000000000001";
		const record: InboundRecord = {
			platformMessageId: "q1",
			originKey: origin,
			ownerVerified: true,
			text: "hi",
			threadRef: "t-q1",
		};
		const routed = router.route(record);
		await within(entered.promise, 2000, "driver start");
		expect(router.mailbox(origin).state.busy).toBe(false);
		expect(router.busyTurns()).toBe(1);
		// The shutdown drain waits on the same set: a spawning turn counts as busy, so `drainRunning`
		// sees it and the bound applies instead of `close()` killing the just-spawned child.
		expect(router.busyOrigins()).toEqual([origin]);
		expect(await router.drainRunning(0)).toEqual([origin]);
		gate.resolve();
		await routed;
		await router.mailbox(origin).whenTurnEnds();
		expect(router.busyOrigins()).toEqual([]);
	});

	test("r50 clock F8: a forward wall jump does not cut the drain short", async () => {
		const origin = "discord/dm/200000000000000001";
		const record: InboundRecord = {
			platformMessageId: "q1",
			originKey: origin,
			ownerVerified: true,
			text: "hi",
			threadRef: "t-q1",
		};
		const routed = router.route(record);
		await within(entered.promise, 2000, "driver start");
		expect(router.busyOrigins()).toEqual([origin]);
		// The wall clock steps +60 s on the second read: the first read computes the
		// deadline, every later read is past it, so a wall-clock drain would return the
		// still-busy origin at once instead of waiting for the turn to settle. The stub
		// is installed in the same synchronous turn as the drain call, so the deadline
		// read is the first read. (Date.now stubbing precedent: test/freeze.test.ts.)
		const realNow = Date.now;
		let reads = 0;
		Date.now = () => realNow() + (++reads === 1 ? 0 : 60_000);
		try {
			gate.resolve();
			await expect(within(router.drainRunning(5000), 2000, "drain under a forward wall jump")).resolves.toEqual([]);
		} finally {
			Date.now = realNow;
		}
		await routed;
		await router.mailbox(origin).whenTurnEnds();
		expect(router.busyOrigins()).toEqual([]);
	});

	test("r50 clock F8: a frozen wall clock does not stall the drain past its bound", async () => {
		const origin = "discord/dm/200000000000000001";
		const record: InboundRecord = {
			platformMessageId: "q1",
			originKey: origin,
			ownerVerified: true,
			text: "hi",
			threadRef: "t-q1",
		};
		const routed = router.route(record);
		await within(entered.promise, 2000, "driver start");
		expect(router.busyOrigins()).toEqual([origin]);
		// The wall clock never advances, so a wall-clock deadline is never reached and the
		// drain would wait forever; the monotonic deadline returns the still-busy origin
		// once the 200 ms bound elapses.
		const realNow = Date.now;
		Date.now = () => 1_000_000;
		try {
			await expect(within(router.drainRunning(200), 2000, "drain under a frozen wall clock")).resolves.toEqual([
				origin,
			]);
		} finally {
			Date.now = realNow;
		}
		gate.resolve();
		await routed;
		await router.mailbox(origin).whenTurnEnds();
		expect(router.busyOrigins()).toEqual([]);
	});
});

describe("rpc driver", () => {
	async function started(peer: FakeOmpPeer, extra: Record<string, unknown> = {}): Promise<RpcOmpDriver> {
		const dir = freshDir();
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
			...extra,
		});
		await driver.start();
		return driver;
	}
	let unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => void unhandled.push(reason);
	beforeEach(() => {
		unhandled = [];
		process.on("unhandledRejection", onUnhandled);
	});
	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	test("qa-z #91: a repeated prompt_result of a settled turn starts no tail wait", async () => {
		const peer = new FakeOmpPeer();
		const driver = await started(peer);
		try {
			const tails: string[] = [];
			driver.onEvent((event) => {
				if (event.type === TAIL_WAIT_START_EVENT) tails.push(String(event.opRef));
			});
			const settled = Promise.withResolvers<void>();
			driver.onFinal(() => settled.resolve());
			const opRef = await driver.prompt("a");
			peer.push({ type: "prompt_result", id: opRef, status: "completed", agentInvoked: true, sessionSettled: true });
			await within(settled.promise, 2000, "first final");
			// The late duplicate of the settled turn, announcing a session that is not settled.
			peer.push({ type: "prompt_result", id: opRef, status: "completed", agentInvoked: true, sessionSettled: false });
			// The reply to a later command comes after the duplicate on the same stream, so it has been handled by then.
			await within(driver.state(), 2000, "stream barrier");
			expect(tails).toEqual([]);
		} finally {
			await driver.stop();
		}
	});

	test("qa-z #92: a second prompt_result while the tail waits ends the turn and the tail wait", async () => {
		const peer = new FakeOmpPeer();
		// The session stays unsettled, so the tail poll keeps the wait alive instead of ending it.
		peer.replies.set("get_state", () => ({
			data: {
				sessionId: "fake-session",
				isStreaming: false,
				isCompacting: false,
				isSettled: false,
				queuedMessageCount: 0,
				messageCount: 0,
			},
		}));
		const driver = await started(peer, { tailPollMs: 50, tailWaitMs: 60_000 });
		try {
			const tails: string[] = [];
			const ends: string[] = [];
			const tailStarted = Promise.withResolvers<void>();
			const finalDelivered = Promise.withResolvers<void>();
			driver.onEvent((event) => {
				if (event.type === TAIL_WAIT_START_EVENT) {
					tails.push(String(event.opRef));
					tailStarted.resolve();
				}
				if (event.type === TAIL_WAIT_END_EVENT) ends.push(String(event.opRef));
			});
			const finals: Array<{ opRef: string; status: string }> = [];
			driver.onFinal((final) => {
				finals.push(final);
				finalDelivered.resolve();
			});
			const opRef = await driver.prompt("a");
			peer.push({ type: "prompt_result", id: opRef, status: "completed", agentInvoked: true, sessionSettled: false });
			await within(tailStarted.promise, 2000, "tail wait start");
			expect(tails).toEqual([opRef]);
			expect(finals).toEqual([]);
			// The wait is live: it polls get_state while the session is unsettled.
			await within(
				peer.command((c) => c.type === "get_state"),
				2000,
				"tail poll",
			);
			// The second result ends the turn: the final is delivered and the wait ends with it.
			peer.push({ type: "prompt_result", id: opRef, status: "completed", agentInvoked: true, sessionSettled: true });
			await within(finalDelivered.promise, 2000, "second final");
			await within(driver.state(), 2000, "stream barrier");
			expect(finals).toHaveLength(1);
			expect(finals[0]?.status).toBe("completed");
			expect(ends).toEqual([opRef]);
			// A later session_settled must not settle the turn a second time: the wait is gone.
			peer.push({ type: "session_settled" });
			await within(driver.state(), 2000, "stream barrier");
			expect(finals).toHaveLength(1);
			expect(ends).toEqual([opRef]);
		} finally {
			await driver.stop();
		}
	});
});
