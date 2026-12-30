import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { STALL_MS } from "../src/core/types";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpExitInfo, OmpFinal } from "../src/omp/driver";
import {
	RpcOmpDriver,
	type RpcOmpDriverOptions,
	TAIL_WAIT_END_EVENT,
	TAIL_WAIT_START_EVENT,
} from "../src/omp/rpc-driver";
import { promptResultOf } from "../src/omp/rpc-frames";
import { redact } from "../src/redact";
import { FakeClock } from "./helpers/fake-clock";
import { type Command, FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { until } from "./helpers/process-wait";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** The log lines of one event (`ts=… level=… event=<name> key=value …`). */
const linesOf = (logs: string[], event: string): string[] => logs.filter((line) => line.includes(` event=${event} `));

const BROKEN_CHUNK = {
	type: "rpc_chunk",
	chunkId: "c",
	index: 0,
	count: 300,
	byteLength: 65 * 1024 * 1024,
	data: "AAAA",
};

describe("rpc driver turn runtime", () => {
	const tempDir = useTempDirs();
	const cleanups: Array<() => unknown> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	function makeDriver(peer: FakeOmpPeer, dir: string, extra: Partial<RpcOmpDriverOptions> = {}) {
		const logs: string[] = [];
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
			settlementRetryDelaysMs: [],
			tailWaitMs: 600_000,
			tailPollMs: 600_000,
			...extra,
		});
		cleanups.push(() => driver.stop());
		return { driver, logs };
	}

	async function startDriver(peer: FakeOmpPeer) {
		const { driver, logs } = makeDriver(peer, tempDir("jabbu-rpc-runtime-"));
		await driver.start();
		const finals: OmpFinal[] = [];
		const exits: OmpExitInfo[] = [];
		driver.onFinal((final) => finals.push(final));
		driver.onExit((info) => exits.push(info));
		return { driver, logs, finals, exits };
	}

	const unsettled = (id: unknown) => ({
		type: "prompt_result",
		id,
		agentInvoked: true,
		status: "completed",
		sessionSettled: false,
	});

	describe("prompt_result error reason", () => {
		const base = { type: "prompt_result", id: "req_1", agentInvoked: true, status: "error" };

		test("a string error becomes a message", () => {
			expect(promptResultOf({ ...base, error: "model exploded" }).error).toEqual({ message: "model exploded" });
		});

		test("an empty, blank or missing message takes the status", () => {
			for (const error of ["", "  ", { message: "" }, { message: " \n" }, {}, { code: 7 }]) {
				expect(promptResultOf({ ...base, error }).error).toEqual({ message: "error" });
			}
		});

		test("a message object stays, and a result without an error gets none", () => {
			expect(promptResultOf({ ...base, error: { message: "boom" } }).error).toEqual({ message: "boom" });
			expect(promptResultOf({ ...base, status: "completed" })).not.toHaveProperty("error");
		});

		test("a non-empty string error.code is preserved while blank or non-string codes are dropped", () => {
			expect(
				promptResultOf({ ...base, error: { message: "Cost cap reached: $3 / $2", code: "cost_cap" } }).error,
			).toEqual({ message: "Cost cap reached: $3 / $2", code: "cost_cap" });
			expect(promptResultOf({ ...base, error: { message: "trimmed", code: "  cost_cap  " } }).error).toEqual({
				message: "trimmed",
				code: "cost_cap",
			});
			for (const code of ["", "   ", 7, null, true]) {
				expect(promptResultOf({ ...base, error: { message: "plain", code } }).error).toEqual({ message: "plain" });
			}
		});

		test("the turn's final carries the string reason", async () => {
			const peer = new FakeOmpPeer();
			const { driver, finals } = await startDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push({ ...base, id: opRef, error: "model exploded" });
			await until(() => finals.length === 1, "the final");
			expect(finals[0]?.error).toBe("model exploded");
		});

		test("a cost_cap error code adds the cost_cap prefix once", async () => {
			const peer = new FakeOmpPeer();
			const { driver, finals } = await startDriver(peer);
			const opRef1 = await driver.prompt("first");
			const msg = "Cost cap reached: this session spent $3.00 of its $2.00 cap.";
			peer.push({ ...base, id: opRef1, error: { message: msg, code: "cost_cap", retryable: false } });
			await until(() => finals.length === 1, "first final");
			expect(finals[0]?.error).toBe(`cost_cap: ${msg}`);

			const opRef2 = await driver.prompt("second");
			peer.push({
				...base,
				id: opRef2,
				error: { message: `cost_cap: ${msg}`, code: "cost_cap", retryable: false },
			});
			await until(() => finals.length === 2, "second final");
			expect(finals[1]?.error).toBe(`cost_cap: ${msg}`);
		});
	});

	describe("teardown exit report", () => {
		/** A child that ignores signals until the test ends it. */
		function stubbornPeer(): FakeOmpPeer {
			const peer = new FakeOmpPeer();
			const spawn = peer.spawn;
			Object.assign(peer, {
				spawn: (...args: Parameters<typeof spawn>) => ({
					...spawn(...args),
					signal: (signal: string) => void peer.signals.push(signal),
				}),
			});
			return peer;
		}

		test("a protocol-error teardown reports one exit at once and logs the real one when it comes", async () => {
			const peer = stubbornPeer();
			const { driver, logs, finals, exits } = await startDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push(BROKEN_CHUNK);
			await until(() => exits.length === 1, "the exit report");
			expect(finals.map((final) => final.opRef)).toEqual([opRef]);
			expect(exits[0]).toMatchObject({ code: null, signal: null, expected: true });
			peer.exitSignal = "SIGKILL";
			peer.stderrText = "fatal: token xoxb-TEST-0";
			peer.exit(137);
			await driver.stop();
			const real = linesOf(logs, "omp_exit");
			expect(real).toHaveLength(1);
			expect(real[0]).toMatch(/ code=137 /);
			expect(real[0]).toMatch(/ signal=SIGKILL /);
			expect(real[0]).toMatch(/ expected=true /);
			expect(real[0]).toMatch(/ readBytes=[1-9]/);
			expect(real[0]).toMatch(/ maxFrame=[1-9]/);
			expect(real[0]).toMatch(/ uptimeMs=\d/);
			expect(real[0]).toContain("fatal: token");
			expect(real[0]).not.toContain("xoxb-TEST-0");
			expect(exits).toHaveLength(1);
			expect(finals).toHaveLength(1);
		});

		test("a child that exits during a protocol error mid settlement read reports its real exit", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_last_assistant_text", () => "hold");
			const { driver, logs, finals, exits } = await startDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push({ ...unsettled(opRef), sessionSettled: true });
			await peer.command((c) => c.type === "get_last_assistant_text");
			peer.exitSignal = "SIGTERM";
			peer.push(BROKEN_CHUNK);
			await until(() => exits.length === 1, "the exit report");
			await driver.stop();
			expect(exits).toHaveLength(1);
			expect(exits[0]).toMatchObject({ code: 143, signal: "SIGTERM", expected: true });
			expect(linesOf(logs, "omp_exit")).toEqual([]);
			expect(finals).toHaveLength(1);
		});
	});

	// What happens after `prompt()` resolved and before the wait an early result opened is announced.
	describe("right after a prompt whose result came first", () => {
		async function earlyTurn() {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			const rig = await startDriver(peer);
			const tails: string[] = [];
			rig.driver.onEvent((event) => {
				if (event.type === TAIL_WAIT_START_EVENT || event.type === TAIL_WAIT_END_EVENT) tails.push(event.type);
			});
			const admitted = rig.driver.prompt("go");
			const command = await peer.command((c) => c.type === "prompt");
			peer.push(unsettled(command.id));
			peer.respond(command, { data: {} });
			const opRef = await admitted;
			peer.replies.delete("prompt");
			return { ...rig, peer, tails, opRef };
		}
		const announced = () => new Promise<void>((done) => setImmediate(done));

		for (const abort of ["abort", "abortAndClearQueue"] as const)
			test(`${abort}() ends the wait: nothing is announced and the next prompt is taken`, async () => {
				const { driver, tails } = await earlyTurn();
				const aborted = driver[abort]();
				await announced();
				await aborted;
				expect(tails).toEqual([]);
				expect(await driver.prompt("next")).not.toBe("");
			});

		test("a child that exits leaves no wait behind", async () => {
			const { peer, tails, exits } = await earlyTurn();
			peer.exit(1);
			await until(() => exits.length === 1, "the exit report");
			await announced();
			expect(tails.at(-1)).not.toBe(TAIL_WAIT_START_EVENT);
		});

		test("a failed run ends the turn with its own error", async () => {
			const { peer, finals, opRef } = await earlyTurn();
			const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "429 quota" };
			peer.push({ type: "agent_end", messages: [failed] });
			await until(() => finals.length === 1, "the final");
			expect(finals[0]).toMatchObject({ opRef, status: "error", error: "429 quota" });
		});
	});

	describe("tail wait before the prompt response", () => {
		async function mailboxWithPeer() {
			const dir = tempDir("jabbu-rpc-runtime-");
			const clock = new FakeClock();
			const store = openBotStore(join(dir, "jabbu.db"), clock);
			const logs: string[] = [];
			const events: OmpEvent[] = [];
			const order: string[] = [];
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			let driver: RpcOmpDriver | undefined;
			const origin = "discord/dm/200000000000000021";
			const mailbox = new OriginMailbox({
				timezone: "Asia/Seoul",
				originKey: origin,
				store,
				clock,
				log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
				statusProvider: () => "status: ok",
				sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
				driverFactory: () => {
					driver = makeDriver(peer, dir).driver;
					driver.onEvent((event) => {
						events.push(event);
						if (event.type === TAIL_WAIT_START_EVENT || event.type === TAIL_WAIT_END_EVENT) order.push(event.type);
					});
					driver.onFinal(() => order.push("final"));
					return driver;
				},
			});
			cleanups.push(() => store.close());
			const enqueued = mailbox.enqueue({
				platformMessageId: "m1",
				originKey: origin,
				ownerVerified: true,
				text: "go",
				threadRef: "m1",
			});
			const command: Command = await peer.command((c) => c.type === "prompt");
			const logged = (name: string) => linesOf(logs, name).length > 0;
			const respond = () => peer.respond(command, { data: {} });
			const settle = async () => {
				peer.push({ type: "session_settled" });
				await until(() => logged("turn_completed"), "the turn end");
			};
			return { mailbox, clock, peer, command, respond, settle, enqueued, logged, order };
		}

		for (const early of [true, false]) {
			test(`${early ? "a result ahead of" : "a result after"} the response: the mailbox sees the tail wait and raises no stall`, async () => {
				const rig = await mailboxWithPeer();
				if (early) rig.peer.push(unsettled(rig.command.id));
				rig.respond();
				await rig.enqueued;
				if (!early) rig.peer.push(unsettled(rig.command.id));
				await until(() => rig.order.includes(TAIL_WAIT_START_EVENT), "the tail wait");
				rig.clock.advance(STALL_MS * 2);
				rig.mailbox.checkStall();
				expect(rig.logged("stall_alert")).toBe(false);
				await rig.settle();
				expect(rig.order).toEqual([TAIL_WAIT_START_EVENT, TAIL_WAIT_END_EVENT, "final"]);
			});
		}

		test("a settled result right behind the unsettled one, both ahead of the response, ends the turn", async () => {
			const rig = await mailboxWithPeer();
			rig.peer.push(unsettled(rig.command.id));
			rig.peer.push({ ...unsettled(rig.command.id), sessionSettled: true });
			rig.respond();
			await rig.enqueued;
			await until(() => rig.logged("turn_completed"), "the turn end");
			expect(rig.order).toEqual(["final"]);
		});
	});
});
