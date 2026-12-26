import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { createLogger } from "../src/log";
import type { OmpFinal } from "../src/omp/driver";
import { OmpRpcClient } from "../src/omp/rpc-client";
import { RpcOmpDriver, type RpcOmpDriverOptions } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import { type Command, FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

const tempDir = useTempDirs();
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const soon = <T>(promise: Promise<T>, what: string): Promise<T> => within(promise, 3_000, what);

/** Past the pending microtasks: a command's answer is read later than the command is written. */
function loopTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const end = (id: unknown, status: string) => ({ type: "prompt_result", id, agentInvoked: true, status });

async function startClient(peer: FakeOmpPeer, requestTimeoutMs = 60_000): Promise<OmpRpcClient> {
	const client = new OmpRpcClient({
		executable: "/fake/omp",
		args: [],
		cwd: tempDir("jabbu-exec-rpc-"),
		env: {},
		spawn: peer.spawn,
		requestTimeoutMs,
	});
	cleanups.push(() => client.stop());
	await client.start();
	return client;
}

async function startDriver(peer: FakeOmpPeer, extra: Partial<RpcOmpDriverOptions> = {}) {
	const dir = tempDir("jabbu-exec-rpc-");
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: join(dir, "ws"),
		sessionDir: join(dir, "s"),
		spawn: peer.spawn,
		...extra,
	});
	cleanups.push(() => driver.stop());
	await driver.start();
	const finals: OmpFinal[] = [];
	const first = Promise.withResolvers<void>();
	driver.onFinal((final) => {
		finals.push(final);
		first.resolve();
	});
	return { driver, finals, firstFinal: first.promise };
}

describe("an unanswered command", () => {
	test("reports only the last 2,000 characters of the child's stderr", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => "hold");
		const client = await startClient(peer, 100);
		peer.stderrText = `${"noisy line\n".repeat(6_000)}the last line`;
		const error = await soon(
			client.getState().then(
				() => new Error("answered"),
				(e: Error) => e,
			),
			"the request deadline",
		);
		expect(error).toMatchObject({ code: "request_timeout" });
		expect(error.message).toStartWith("no response to get_state within 0.1s: ");
		expect(error.message).toEndWith("the last line");
		expect(error.message.length).toBeLessThan(2_100);
	});
});

describe("a malformed response to a waiting command", () => {
	// An answer that does not say whether omp took the prompt counts as a timeout: the caller must not send it again.
	const unreadable = { code: "request_timeout", message: "omp sent an invalid response" };
	const malformed: Array<[string, Record<string, unknown>, { code: string; message: string }]> = [
		["a refusal without an error", { success: false }, { code: "rpc_error", message: "omp refused prompt" }],
		[
			"a refusal whose error is an object",
			{ success: false, error: { message: "model is busy" } },
			{ code: "rpc_error", message: "model is busy" },
		],
		["a success flag that is not a boolean", { success: "false" }, unreadable],
		["a response without a command", { command: 7, success: true }, unreadable],
	];

	for (const [name, shape, error] of malformed)
		test(`${name} fails the prompt at once`, async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", (command) => {
				queueMicrotask(() => peer.push({ type: "response", id: command.id, command: "prompt", ...shape }));
				return "hold";
			});
			const { driver } = await startDriver(peer);
			await expect(soon(driver.prompt("hi"), "the rejection")).rejects.toMatchObject(error);
			peer.replies.delete("prompt");
			expect(await soon(driver.prompt("again"), "the next prompt")).not.toBe("");
		});

	test("an unreadable answer to another command fails it as a refusal", async () => {
		const peer = new FakeOmpPeer();
		const client = await startClient(peer);
		peer.replies.set("get_state", (command) => {
			queueMicrotask(() => peer.push({ type: "response", id: command.id, command: "get_state", success: "true" }));
			return "hold";
		});
		await expect(soon(client.getState(), "the failure")).rejects.toMatchObject({ code: "rpc_error" });
	});

	test("a response for an id nothing waits for is ignored and the real answer still counts", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("prompt", (command) => {
			queueMicrotask(() => {
				peer.push({ type: "response", id: "req_999", command: "prompt", success: false });
				peer.push({ type: "response", command: "prompt", success: "false" });
				peer.respond(command, { data: {} });
			});
			return "hold";
		});
		const client = await startClient(peer);
		expect(await soon(client.prompt("hi"), "the admission")).not.toBe("");
	});

	test("a refusal with a string error keeps its text and code", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("prompt", () => ({ error: "no such model", code: "model_unknown" }));
		const client = await startClient(peer);
		await expect(soon(client.prompt("hi"), "the refusal")).rejects.toMatchObject({
			message: "no such model",
			code: "model_unknown",
		});
	});
});

describe("an abort whose turn end never comes", () => {
	test("fails after the grace so the caller can stop the child", async () => {
		const peer = new FakeOmpPeer();
		const { driver } = await startDriver(peer, { abortGraceMs: 20 });
		await driver.prompt("go");
		await expect(soon(driver.abortAndClearQueue(), "the grace")).rejects.toMatchObject({ code: "request_timeout" });
		await expect(soon(driver.abort(), "the grace")).rejects.toMatchObject({ code: "request_timeout" });
	});

	for (const [name, lose] of [
		["the child exits", (peer: FakeOmpPeer) => peer.exit(1)],
		["the driver is stopped", (_peer: FakeOmpPeer, driver: RpcOmpDriver) => void driver.stop()],
	] as const)
		test(`fails at once when ${name} meanwhile`, async () => {
			const peer = new FakeOmpPeer();
			const { driver } = await startDriver(peer, { abortGraceMs: 600_000 });
			await driver.prompt("go");
			const aborted = driver.abort().then(
				() => "resolved",
				() => "rejected",
			);
			await soon(
				peer.command((c) => c.type === "abort"),
				"the abort",
			);
			await loopTurn();
			lose(peer, driver);
			expect(await soon(aborted, "the abort to end")).toBe("rejected");
		});

	test("an end that comes within the grace keeps the child, and the abort returns before the final", async () => {
		const peer = new FakeOmpPeer();
		const { driver, finals, firstFinal } = await startDriver(peer, { abortGraceMs: 600_000 });
		const opRef = await driver.prompt("go");
		const order: string[] = [];
		driver.onFinal(() => order.push("final"));
		const aborted = driver.abortAndClearQueue().then(() => order.push("aborted"));
		await soon(
			peer.command((c) => c.type === "abort_and_restore_queue"),
			"the abort",
		);
		await loopTurn();
		peer.push(end(opRef, "aborted"));
		await soon(aborted, "the abort");
		await soon(firstFinal, "the final");
		expect(order).toEqual(["aborted", "final"]);
		expect(finals).toEqual([{ opRef, status: "aborted", text: "" }]);
		expect(peer.signals).toEqual([]);
		expect(await driver.prompt("next")).not.toBe(opRef);
	});

	test("waits for a turn whose final text is still being read", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_last_assistant_text", () => "hold");
		const { driver, firstFinal } = await startDriver(peer, { abortGraceMs: 600_000 });
		const opRef = await driver.prompt("go");
		peer.push(end(opRef, "completed"));
		const read = await soon(
			peer.command((c) => c.type === "get_last_assistant_text"),
			"the text read",
		);
		const next = driver.abort().then(() => driver.prompt("next"));
		await soon(
			peer.command((c) => c.type === "abort"),
			"the abort",
		);
		await loopTurn();
		peer.respond(read, { data: { text: "answer" } });
		expect(await soon(next, "the next prompt")).not.toBe(opRef);
		await soon(firstFinal, "the final");
	});
});

describe("!stop in a conversation whose turn does not end", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	const NOTE = "빌드를 돌려 두었고 끝날 때까지 기다리고 있어요. 끝나면 결과를 알려 드릴게요.";

	function rig(abortGraceMs: number) {
		const dir = tempDir("jabbu-exec-rpc-");
		const clock = { now: () => 1_000_000 };
		const store = openBotStore(join(dir, "jabbu.db"), clock);
		const peers: FakeOmpPeer[] = [];
		const lines: string[] = [];
		const waiters: Array<{ text: string; resolve: () => void }> = [];
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					for (const waiter of waiters.splice(0)) {
						if (line.includes(waiter.text)) waiter.resolve();
						else waiters.push(waiter);
					}
				},
				clock,
				redact,
			}),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) =>
				new RpcOmpDriver({
					ompExecutable: fakeOmpExecutable(dir),
					cwd: join(dir, "ws"),
					sessionDir,
					abortGraceMs,
					spawn: (argv, options) => {
						const peer = new FakeOmpPeer();
						peers.push(peer);
						return peer.spawn(argv, options);
					},
				}),
		});
		cleanups.push(async () => {
			await router.close();
			store.close();
		});
		const logged = (text: string): Promise<void> => {
			if (lines.some((line) => line.includes(text))) return Promise.resolve();
			const seen = Promise.withResolvers<void>();
			waiters.push({ text, resolve: seen.resolve });
			return soon(seen.promise, text);
		};
		let sent = 0;
		const route = (text: string) => {
			const id = `m${++sent}`;
			return soon(
				router.route({ platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id }),
				`routing ${text}`,
			);
		};
		const bodies = () => store.listDeliveries({ originKey: ORIGIN }).map((delivery) => delivery.body);
		/** A started turn that already sent the owner a note about what it waits for. */
		const turn = async (): Promise<{ peer: FakeOmpPeer; prompt: Command }> => {
			await route("빌드 돌려 줘");
			const peer = peers[0] as FakeOmpPeer;
			const prompt = await soon(
				peer.command((c) => c.type === "prompt"),
				"the prompt",
			);
			await logged("event=turn_start");
			peer.push({
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{ type: "text", text: NOTE },
						{ type: "toolCall", id: "w", name: "wait", arguments: {} },
					],
				},
			});
			await logged("event=interim_recorded");
			return { peer, prompt };
		};
		return { router, peers, logged, route, bodies, turn };
	}

	test("replaces the child, keeps what was sent, and the next message is answered", async () => {
		const { peers, logged, route, bodies, turn } = rig(20);
		const { peer, prompt } = await turn();
		// The old child lingers after SIGTERM, long enough for its late turn end to reach the driver.
		peer.signals.length = 0;
		const spawn = peer.signals.push.bind(peer.signals);
		peer.signals.push = (...signals) => {
			const count = spawn(...signals);
			peer.push(end(prompt.id, "completed"));
			return count;
		};
		await route("!stop");
		await logged("event=owner_stop_settled");
		expect(peer.signals).toContain("SIGTERM");

		await route("다시 해 줘");
		expect(peers).toHaveLength(2);
		const fresh = peers[1] as FakeOmpPeer;
		const second = await soon(
			fresh.command((c) => c.type === "prompt"),
			"the next prompt",
		);
		fresh.replies.set("get_last_assistant_text", () => ({ data: { text: "새 답" } }));
		fresh.push(end(second.id, "completed"));
		await logged("event=turn_completed");
		expect(bodies()).toContain(NOTE);
		expect(bodies()).toContain("새 답");
		expect(bodies().join("\n")).not.toContain("a turn is already running");
	});

	test("replaces the child too when the turn ends within the grace: its background work must not go on", async () => {
		const { peers, logged, route, turn } = rig(600_000);
		const { peer, prompt } = await turn();
		const stopped = route("!stop");
		await soon(
			peer.command((c) => c.type === "abort_and_restore_queue"),
			"the abort",
		);
		await loopTurn();
		peer.push(end(prompt.id, "aborted"));
		await stopped;
		await logged("event=owner_stop_settled");
		await route("다시 해 줘");
		expect(peer.signals).toContain("SIGTERM");
		expect(peers).toHaveLength(2);
		await soon(
			(peers[1] as FakeOmpPeer).command((c) => c.type === "prompt"),
			"the next prompt",
		);
	});

	test("a pause reports the pause, not a failure, when the turn's end follows the abort", async () => {
		const { router, bodies, turn } = rig(600_000);
		const { peer, prompt } = await turn();
		const paused = router.mailbox(ORIGIN).pauseTurn();
		await soon(
			peer.command((c) => c.type === "abort"),
			"the abort",
		);
		await loopTurn();
		peer.push(end(prompt.id, "aborted"));
		await soon(paused, "the pause");
		await soon(router.mailbox(ORIGIN).sweepIdle(), "whatever the abort left queued");
		expect(peer.signals).toContain("SIGTERM");
		expect(bodies()).toContain("⏸ 이 턴은 일시정지로 멈췄습니다. 재개는 오너만 합니다.");
		expect(bodies()).toHaveLength(2);
	});
});
