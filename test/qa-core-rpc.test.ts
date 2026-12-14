import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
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
import { epochDirIsFresh, listSavedSessions } from "../src/core/sessions";
import { toolFingerprint } from "../src/core/stuck";
import { CURRENT_REQUEST_MARKER, type InboundRecord } from "../src/core/types";
import { readTurnTrace, type TurnTrace } from "../src/dashboard/trace";
import { dispatchEnv } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { type OmpDialogRequest, OmpDriverError, type OmpEvent, type OmpFinal } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { parseForm } from "../src/omp/form";
import { MAX_RPC_FRAME_BYTES, OmpRpcClient, RpcProtocolError, readLines } from "../src/omp/rpc-client";
import { RpcOmpDriver, TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../src/omp/rpc-driver";
import { ExtensionUiTap } from "../src/omp/rpc-ui-tap";
import { healSessionModelFile } from "../src/omp/session-heal";
import { redact } from "../src/redact";
import type { ApprovalBroker } from "../src/safety/approval";
import { answerDialog } from "../src/safety/choice";
import { openStore, type Store } from "../src/store/db";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { isRoot } from "./helpers/privileges";
import { echoBody } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

// QA qa-x fixes: RPC client/driver edge cases, select cards.
describe("qa-x-core-rpc", () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-qa-x-core-rpc-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	let dirCounter = 0;

	describe("rpc client", () => {
		test("#1 a request the child never answers fails with request_timeout, the code the mailbox replaces the child on", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_state", () => "hold");
			const client = new OmpRpcClient({
				executable: "omp",
				args: [],
				cwd: root,
				env: {},
				spawn: peer.spawn,
				requestTimeoutMs: 20,
			});
			await client.start();
			try {
				const error = await client.getState().catch((e: unknown) => e);
				expect(error).toBeInstanceOf(OmpDriverError);
				expect(error).toMatchObject({ code: "request_timeout" });
				expect((error as Error).message).toContain("no response to get_state");
			} finally {
				await client.stop();
			}
		});

		test("#2 a prompt_result without a valid status ends the turn as an error final, never an undefined status", async () => {
			const peer = new FakeOmpPeer();
			const dir = join(root, `d${++dirCounter}`);
			mkdirSync(dir, { recursive: true });
			const driver = new RpcOmpDriver({
				ompExecutable: fakeOmpExecutable(dir),
				cwd: join(dir, "ws"),
				sessionDir: join(dir, "s"),
				spawn: peer.spawn,
			});
			await driver.start();
			try {
				const finals: OmpFinal[] = [];
				const ended = Promise.withResolvers<void>();
				driver.onFinal((final) => {
					finals.push(final);
					ended.resolve();
				});
				const opRef = await driver.prompt("hi");
				peer.push({ type: "prompt_result", id: opRef, agentInvoked: true });
				await within(ended.promise, 2000, "error final");
				expect(finals).toEqual([{ opRef, status: "error", text: "", error: expect.stringContaining("status") }]);
			} finally {
				await driver.stop();
			}
		});

		test("#3 a line past the 1 MiB frame limit without a newline is a protocol error, not unbounded buffering", async () => {
			const piece = new Uint8Array(256 * 1024).fill(97);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					for (let sent = 0; sent <= MAX_RPC_FRAME_BYTES; sent += piece.byteLength) controller.enqueue(piece);
					controller.close();
				},
			});
			await expect(
				(async () => {
					for await (const _line of readLines(stream)) {
						// the oversized line must never be yielded
					}
				})(),
			).rejects.toBeInstanceOf(RpcProtocolError);
		});

		test("#3 a frame exactly at the limit still passes", async () => {
			const body = `${"b".repeat(MAX_RPC_FRAME_BYTES - 1)}\n`;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(body.slice(0, 1000)));
					controller.enqueue(new TextEncoder().encode(body.slice(1000)));
					controller.close();
				},
			});
			const lines: string[] = [];
			for await (const line of readLines(stream)) lines.push(line);
			expect(lines).toHaveLength(1);
			expect(lines[0]?.length).toBe(MAX_RPC_FRAME_BYTES - 1);
		});
	});

	/** Runs one select frame through omp's dialog tap and the real `answerDialog` card text, with a recording broker. */
	async function cardTextOf(frame: Record<string, unknown>): Promise<{ request: OmpDialogRequest; text: string }> {
		let seen: OmpDialogRequest | undefined;
		let text = "";
		const broker = {
			dropInput: () => {},
			choose: async (_origin: unknown, spec: { text: string }) => {
				text = spec.text;
				return { next: async () => ({ kind: "cancelled" as const }), close: async () => {} };
			},
		} as unknown as ApprovalBroker;
		const replied = Promise.withResolvers<void>();
		const tap = new ExtensionUiTap(
			() => {},
			() => replied.resolve(),
			async (request, signal) => {
				seen = request;
				return answerDialog(broker, { originKey: "discord/dm/1", channel: "1", threadTs: "1" }, request, signal);
			},
		);
		tap.frame({ type: "extension_ui_request", method: "select", id: "u1", title: "고르세요", ...frame });
		await within(replied.promise, 2000, "dialog reply");
		if (seen === undefined) throw new Error("the dialog never reached the answerer");
		return { request: seen, text };
	}

	describe("select cards", () => {
		test("#4 optionDetails descriptions are listed on the card as `번호. 라벨 — 설명`", async () => {
			const { text } = await cardTextOf({
				options: ["배포", "취소"],
				optionDetails: [{ description: "운영에 올린다" }, {}],
			});
			expect(text).toContain("1. 배포 — 운영에 올린다");
			expect(text).toContain("2. 취소");
			expect(text).not.toContain("2. 취소 —");
		});

		test("#4 a select without descriptions keeps its plain card (no number list under buttons)", async () => {
			const { text } = await cardTextOf({ options: ["a", "b"] });
			expect(text).not.toContain("1. a");
		});

		test("#5 checkedIndices and markableCount mark the checked rows and the action rows", async () => {
			const { request, text } = await cardTextOf({
				options: ["빌드", "테스트", "Done"],
				selectionMarker: "checkbox",
				checkedIndices: [1],
				markableCount: 2,
			});
			expect(request).toMatchObject({ checkedIndices: [1], markableCount: 2 });
			expect(text).toContain("1. ☐ 빌드");
			expect(text).toContain("2. ☑ 테스트");
			expect(text).toContain("3. ▶ Done");
		});
	});
});

// qa-z fixes: one regression per defect that has no home in a neighbouring file.
describe("qa-z-core-rpc", () => {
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
});

// T-20261120-23: qa-x core session fixes. One reproduction per defect.
describe("qa-x-core-session", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-qa-x-core-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const sessionLine = (id: string) => JSON.stringify({ type: "session", id });
	const userLine = (text: string) =>
		JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
	const sessionFile = (id: string, text: string) => `${sessionLine(id)}\n${userLine(text)}\n`;

	describe("listSavedSessions (/resume-jabbu)", () => {
		function origin(): { originDir: string; epoch: string } {
			const originDir = join(dir, "origin");
			const epoch = join(originDir, "e1");
			mkdirSync(epoch, { recursive: true });
			return { originDir, epoch };
		}

		test("#1 a FIFO named *.jsonl is skipped instead of blocking the process", async () => {
			const { originDir, epoch } = origin();
			writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
			const made = Bun.spawnSync(["mkfifo", join(epoch, "fifo.jsonl")]);
			expect(made.exitCode).toBe(0);
			// The unfixed code blocks in a synchronous open(): run it in a child the test can kill.
			const script = `import { listSavedSessions } from ${JSON.stringify(join(import.meta.dir, "../src/core/sessions"))};
console.log(JSON.stringify(listSavedSessions(${JSON.stringify(originDir)}).map((s) => s.id)));`;
			const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
			const out = await new Response(child.stdout).text();
			await child.exited;
			expect(JSON.parse(out)).toEqual(["good0000"]);
		}, 30_000);

		test("#2 a directory and a dangling symlink named *.jsonl are skipped, the command does not throw", () => {
			const { originDir, epoch } = origin();
			writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
			mkdirSync(join(epoch, "dir.jsonl"));
			symlinkSync(join(dir, "missing"), join(epoch, "dangling.jsonl"));
			expect(listSavedSessions(originDir).map((s) => s.id)).toEqual(["good0000"]);
		});

		test("#3 an unreadable session file is skipped instead of blocking the listing", () => {
			if (isRoot) return; // root reads a 0o000 file
			const { originDir, epoch } = origin();
			writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
			const locked = join(epoch, "locked.jsonl");
			writeFileSync(locked, sessionFile("locked00", "잠김"));
			try {
				chmodSync(locked, 0o000);
				expect(listSavedSessions(originDir).map((s) => s.id)).toEqual(["good0000"]);
			} finally {
				chmodSync(locked, 0o600);
			}
		});

		test("#6 an unreadable epoch directory is skipped, the other epochs still list", () => {
			if (isRoot) return; // root reads a 0o000 directory
			const { originDir, epoch } = origin();
			writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
			const lockedDir = join(originDir, "e2");
			mkdirSync(lockedDir);
			writeFileSync(join(lockedDir, "locked.jsonl"), sessionFile("locked00", "잠김"));
			try {
				chmodSync(lockedDir, 0o000);
				expect(listSavedSessions(originDir).map((s) => s.id)).toEqual(["good0000"]);
			} finally {
				chmodSync(lockedDir, 0o700);
			}
		});

		test("#7 a symlink loop named *.jsonl is skipped instead of throwing mid-scan", () => {
			const { originDir, epoch } = origin();
			writeFileSync(join(epoch, "good.jsonl"), sessionFile("good0000", "안녕"));
			symlinkSync(join(epoch, "loop2.jsonl"), join(epoch, "loop1.jsonl"));
			symlinkSync(join(epoch, "loop1.jsonl"), join(epoch, "loop2.jsonl"));
			expect(listSavedSessions(originDir).map((s) => s.id)).toEqual(["good0000"]);
		});

		test("#4 the preview of a session whose first prompt carries context blocks is the owner's request", () => {
			const { originDir, epoch } = origin();
			const prompt = `[스레드 맥락 — 머리말]\n- 앞부분\n\n${CURRENT_REQUEST_MARKER}\n배포 상태 알려줘`;
			writeFileSync(join(epoch, "blocks.jsonl"), sessionFile("blocks00", prompt));
			expect(listSavedSessions(originDir)[0]?.preview).toBe("배포 상태 알려줘");
		});
	});

	describe("#5 epochDirIsFresh", () => {
		test("an agy conversation pointer counts as an existing session", () => {
			const sessionDir = join(dir, "e1");
			mkdirSync(sessionDir);
			expect(epochDirIsFresh(sessionDir)).toBe(true);
			writeFileSync(join(sessionDir, "agy-conversation.json"), "{}");
			expect(epochDirIsFresh(sessionDir)).toBe(false);
		});
	});

	describe("#8 toolFingerprint on deeply nested args", () => {
		test("20000 levels of nesting neither throw nor drop the equality of equal calls", () => {
			const nest = (depth: number): unknown => {
				let value: unknown = "leaf";
				for (let level = 0; level < depth; level++) value = [value];
				return value;
			};
			const result = { content: [{ type: "text", text: "ok" }] };
			const a = toolFingerprint("bash", nest(20_000), result, false);
			expect(a).toBe(toolFingerprint("bash", nest(20_000), result, false));
			expect(a).not.toBe(toolFingerprint("bash", nest(3), result, false));
		});
	});

	const ORIGIN = "discord/dm/200000000000000001";
	const clock = { now: () => 1_000_000 };
	let counter = 0;
	function msg(text: string): InboundRecord {
		const id = `q${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
	}

	/** A fake driver that surfaces the child's first final, whenever it comes (the events option plays after a macrotask hop). */
	class SessionFakeDriver extends FakeOmpDriver {
		readonly firstFinal = Promise.withResolvers<void>();
		constructor(options: FakeOmpDriverOptions) {
			super(options);
			this.onFinal(() => this.firstFinal.resolve());
		}
	}

	describe("mailbox turns", () => {
		let store: Store;
		let router: OriginRouter;
		let drivers: FakeOmpDriver[];
		let driverOptions: FakeOmpDriverOptions;
		let place: { channelName?: string; topic?: string } | undefined;

		beforeEach(() => {
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			drivers = [];
			driverOptions = {};
			place = undefined;
			const sessions = new FakeSessionStore();
			router = new OriginRouter({
				conversationContext: () => place,
				timezone: "Asia/Seoul",
				store,
				clock,
				sessionsRoot: join(dir, "sessions"),
				log: createLogger({ sink: () => undefined, clock, redact }),
				statusProvider: () => "status",
				driverFactory: (_origin, sessionDir) => {
					const driver = new SessionFakeDriver({ ...driverOptions, sessionDir, store: sessions });
					drivers.push(driver);
					return driver;
				},
			});
		});
		afterEach(async () => {
			for (const driver of drivers) driver.release();
			await router.close();
			store.close();
		});

		const bodies = (threadRef: string): string =>
			store
				.listDeliveries({ originKey: ORIGIN })
				.filter((d) => d.threadRef === threadRef)
				.map((d) => d.body)
				.join("\n");

		test("#7 a channel topic holding a private key cut by the length limit leaks no key body into the prompt", async () => {
			const body = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo".repeat(12);
			const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
			const end = ["-----END", "PRIVATE KEY-----"].join(" ");
			place = { channelName: "ops", topic: `${begin}\n${body}\n${end}` };
			await router.route(msg("안녕"));
			const prompt = (drivers[0] as FakeOmpDriver).calls.find((call) => call.startsWith("prompt:")) ?? "";
			expect(prompt).toContain("채널 설명:");
			expect(prompt).not.toContain("QUJDREVGR0hJSktM");
		});

		test("#8 a tool call with 20000-level args does not fail the turn", async () => {
			let args: unknown = "leaf";
			for (let level = 0; level < 20_000; level++) args = [args];
			const events: OmpEvent[] = [
				{ type: "tool_execution_start", toolCallId: "deep", toolName: "bash", args },
				{
					type: "tool_execution_end",
					toolCallId: "deep",
					toolName: "bash",
					result: { content: [{ type: "text", text: "ok" }] },
					isError: false,
				},
			];
			driverOptions = { events };
			const row = msg("깊은 인자");
			await router.route(row);
			await (drivers[0] as SessionFakeDriver).firstFinal.promise;
			await router.mailbox(ORIGIN).sweepIdle();
			expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
			expect(bodies(row.threadRef)).toBe(echoBody(ORIGIN, "깊은 인자"));
		});
	});

	describe("#10 dispatchEnv environment", () => {
		test("dispatchEnv strips Slack/bot credentials", () => {
			expect(dispatchEnv({ SLACK_BOT_TOKEN: "x" }).SLACK_BOT_TOKEN).toBeUndefined();
		});
	});

	describe("#11 turn trace worker tierReason", () => {
		test("an email and a phone number in a task's tier reason come out masked", () => {
			const T0 = Date.parse("2026-11-05T10:00:00Z");
			const dbPath = join(dir, "jabbu.db");
			openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => T0 }, redact: (text) => text }).close();
			const sessionDir = join(dir, "sessions", "o", "e1");
			mkdirSync(sessionDir, { recursive: true });
			const file = join(sessionDir, "s.jsonl");
			appendFileSync(file, `${JSON.stringify({ type: "session", timestamp: new Date(T0 - 60_000).toISOString() })}\n`);
			const db = new Database(dbPath, { strict: true });
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
				ORIGIN,
				sessionDir,
				T0,
			]);
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, op_ref, entry_cursor)
			 VALUES ('m1', ?, 1, 'x', 'answered', ?, ?, 'op-m1', 'cursor-m1')`,
				[ORIGIN, T0 - 1000, T0],
			);
			db.run(
				`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, host, repo, worktree, branch, agent, status,
			   acceptance_json, created_at, updated_at, worker_model, tier, tier_reason)
			 VALUES ('T-PII', 't', 'L2', ?, 'D1:1', NULL, '/r', ?, 'b', 'agent-pii', 'working', '[]', ?, ?, 'zai/glm-5.3', 'middle', ?)`,
				[ORIGIN, join(dir, "wt"), T0 + 1000, T0 + 1000, "문의 hong@example.com 010-1234-5678 때문에"],
			);
			db.close();
			const trace: TurnTrace = readTurnTrace(dir, 1, T0 + 60_000, {
				userHome: join(dir, "user"),
				sessionsRoot: join(dir, "omp-sessions"),
			});
			if (!trace.ok) throw new Error(trace.error);
			const reason = trace.root.children?.find((span) => span.id === "T-PII")?.worker?.tierReason ?? "";
			expect(reason).not.toContain("hong@example.com");
			expect(reason).not.toContain("010-1234-5678");
		});
	});
});
