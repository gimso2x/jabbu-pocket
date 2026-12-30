// What belongs to one child and what to one turn: refusals during start, overlapping aborts, a child being stopped, a
// final read that outlives its child, and a child taken over from the standby (`claimStandby`).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpExitInfo, OmpFinal } from "../src/omp/driver";
import type { RpcChild, RpcExit, RpcSpawnOptions } from "../src/omp/rpc-child";
import { OmpRpcClient } from "../src/omp/rpc-client";
import { RpcOmpDriver, type RpcOmpDriverOptions } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { until } from "./helpers/process-wait";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const EXTENSION_ERROR = { type: "extension_error", extensionPath: "/x/guard.ts", event: "tool_call", error: "boom" };
const promptResult = (id: unknown, status: string) => ({
	type: "prompt_result",
	id,
	agentInvoked: true,
	status,
	sessionSettled: true,
});

describe("rpc driver: child and turn lifetimes", () => {
	const tempDir = useTempDirs();
	const cleanups: Array<() => unknown> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** A driver whose children are `peers` in turn, with everything it reports. */
	function driverOf(peers: FakeOmpPeer[], extra: Partial<RpcOmpDriverOptions> = {}) {
		const dir = tempDir("jabbu-rpc-lifecycle-");
		const logs: string[] = [];
		const finals: OmpFinal[] = [];
		const exits: OmpExitInfo[] = [];
		const events: OmpEvent[] = [];
		const extensionErrors: unknown[] = [];
		const next = peers[Symbol.iterator]();
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: (argv, options) => (next.next().value as FakeOmpPeer).spawn(argv, options),
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
			settlementRetryDelaysMs: [],
			tailWaitMs: 600_000,
			tailPollMs: 600_000,
			onExtensionError: (frame) => extensionErrors.push(frame),
			...extra,
		});
		driver.onFinal((final) => finals.push(final));
		driver.onExit((exit) => exits.push(exit));
		driver.onEvent((event) => events.push(event));
		cleanups.push(() => driver.stop());
		return { driver, logs, finals, exits, events, extensionErrors };
	}

	/** `peer` as a child that ignores signals until the test ends it. */
	function stubborn(peer: FakeOmpPeer): FakeOmpPeer {
		const { spawn } = peer;
		const deaf = (argv: string[], options: RpcSpawnOptions): RpcChild => ({
			...spawn(argv, options),
			signal: (signal) => void peer.signals.push(signal),
		});
		return Object.assign(peer, { spawn: deaf });
	}

	test("omp refusing the host tools rejects start() as the driver's error, with omp's code", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("set_host_tools", () => ({ error: "too many tools", code: "tool_limit" }));
		const execute = async () => "done";
		const tool = { name: "echo", label: "echo", description: "echo", parameters: { type: "object" }, execute };
		const { driver, exits } = driverOf([peer], { hostTools: [tool] });
		await expect(driver.start()).rejects.toMatchObject({
			name: "OmpDriverError",
			code: "rpc_error",
			rpcCode: "tool_limit",
			message: "too many tools",
		});
		expect(driver.pid).toBeUndefined();
		expect(exits).toHaveLength(1);
	});

	test("two overlapping aborts each get their own grace: the later one still sees the turn end", async () => {
		const abortGraceMs = 123_456;
		const graces: Array<() => void> = [];
		const real = globalThis.setTimeout;
		const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
			run: (...args: unknown[]) => void,
			ms?: number,
			...args: unknown[]
		) => {
			if (ms === abortGraceMs) graces.push(() => run(...args));
			return real(run, ms, ...args);
		}) as typeof setTimeout);
		cleanups.push(() => timers.mockRestore());
		const peer = new FakeOmpPeer();
		const { driver, finals } = driverOf([peer], { abortGraceMs });
		await driver.start();
		const opRef = await driver.prompt("go");
		const first = driver.abort().then(
			() => "ended",
			(error: Error) => error.message,
		);
		await until(() => graces.length === 1, "the first abort's wait");
		const second = driver.abortAndClearQueue().then(() => "ended");
		await until(() => graces.length === 2, "the second abort's wait");
		graces[0]?.();
		expect(await first).toBe("omp accepted the abort but the turn did not end");
		peer.push(promptResult(opRef, "aborted"));
		expect(await second).toBe("ended");
		await until(() => finals.length === 1, "the final");
		expect(finals).toEqual([{ opRef, status: "aborted", text: "" }]);
	});

	test("an unreadable line of a child being stopped is still logged, with the turn it cut", async () => {
		const peer = stubborn(new FakeOmpPeer());
		const { driver, logs } = driverOf([peer]);
		await driver.start();
		await driver.prompt("go");
		const stopped = driver.stop();
		await until(() => peer.signals.includes("SIGTERM"), "the SIGTERM");
		peer.push("not json\n");
		const unreadable = () => logs.filter((line) => line.includes(" event=omp_stream_unreadable "));
		await until(() => unreadable().length === 1, "the log line");
		expect(unreadable()[0]).toContain(" prompts=1");
		peer.exit(143);
		await stopped;
	});

	test("an exit listener that stops the driver: the listener after it hears of an expected exit", async () => {
		const peer = new FakeOmpPeer();
		const { driver, exits } = driverOf([peer]);
		await driver.start();
		driver.onExit(() => void driver.stop());
		const later: OmpExitInfo[] = [];
		driver.onExit((exit) => later.push(exit));
		peer.exit(1);
		await until(() => later.length === 1, "the later listener's exit");
		expect(exits.map(({ code, expected }) => ({ code, expected }))).toEqual([{ code: 1, expected: false }]);
		expect(later.map(({ code, expected }) => ({ code, expected }))).toEqual([{ code: 1, expected: true }]);
	});

	test("a wait that stop() ends: a listener of its end finds the driver stopped, and omp gets nothing more", async () => {
		const peer = new FakeOmpPeer();
		const { driver, events } = driverOf([peer]);
		await driver.start();
		const opRef = await driver.prompt("go");
		const refused: unknown[] = [];
		driver.onEvent((event) => {
			if (event.type === "tail_wait_end") driver.steer("more").catch((error) => refused.push(error.code));
		});
		peer.push({ ...promptResult(opRef, "completed"), sessionSettled: false });
		await until(() => events.some((event) => event.type === "tail_wait_start"), "the wait");
		await driver.stop();
		expect(refused).toEqual(["not_started"]);
		expect(peer.commands.filter((command) => command.type === "steer")).toEqual([]);
	});

	test("stopped while the final text is read: the next child takes no prompt until that final is out", async () => {
		const peers = [new FakeOmpPeer(), new FakeOmpPeer()] as const;
		peers[0].replies.set("get_last_assistant_text", () => ({ error: "model busy" }));
		const retry = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const { driver, finals } = driverOf([...peers], {
			settlementRetryDelaysMs: [1],
			settlementWait: () => {
				waiting.resolve();
				return retry.promise;
			},
		});
		await driver.start();
		const opRef = await driver.prompt("go");
		peers[0].push(promptResult(opRef, "completed"));
		await waiting.promise;
		await driver.stop();
		await driver.start();
		await expect(driver.prompt("next")).rejects.toThrow("a turn is already running");
		retry.resolve();
		await until(() => finals.length === 1, "the final");
		expect(finals).toEqual([{ opRef, status: "completed", text: "" }]);
		expect(await driver.prompt("next")).not.toBe("");
	});

	test("extension_error goes to its own listener once and is no session event", async () => {
		const peer = new FakeOmpPeer();
		const { driver, events, extensionErrors } = driverOf([peer]);
		await driver.start();
		peer.push(EXTENSION_ERROR);
		peer.push({ type: "agent_start" });
		await until(() => events.length > 0, "the event behind it");
		expect(events.map((event) => event.type)).toEqual(["agent_start"]);
		expect(extensionErrors).toEqual([EXTENSION_ERROR]);
	});

	test("extension_error crossing a state read does not make that state stale: the held turn ends", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => "hold");
		const { driver, finals, extensionErrors } = driverOf([peer], { tailPollMs: 1 });
		await driver.start();
		const opRef = await driver.prompt("go");
		peer.push({ ...promptResult(opRef, "completed"), sessionSettled: false });
		const read = await peer.command((command) => command.type === "get_state");
		peer.push(EXTENSION_ERROR);
		await until(() => extensionErrors.length === 1, "the notice");
		const idle = { isStreaming: false, isCompacting: false, isSettled: true, queuedMessageCount: 0, messageCount: 1 };
		peer.respond(read, { data: { sessionId: "s", thinkingLevel: "low", ...idle } });
		await until(() => finals.length === 1, "the final");
		expect(finals).toEqual([{ opRef, status: "completed", text: "fake assistant text" }]);
		expect(peer.commands.filter((command) => command.type === "get_state")).toHaveLength(1);
	});

	describe("a child taken over from the standby", () => {
		/** A child the standby started, with what the standby still hears of it. */
		async function standby(peer: FakeOmpPeer) {
			const client = new OmpRpcClient({ executable: "/bin/omp", args: [], cwd: "/tmp", env: {}, spawn: peer.spawn });
			const heard: unknown[] = [];
			const exits: RpcExit[] = [];
			client.observe({ onExtensionError: (frame) => heard.push(frame) });
			client.onExit((exit) => exits.push(exit));
			await client.start();
			return { client, heard, exits };
		}

		test("an extension_error before the takeover reaches the standby only, one after it the driver only", async () => {
			const peer = new FakeOmpPeer();
			const { client, heard } = await standby(peer);
			const before = { ...EXTENSION_ERROR, error: "before" };
			peer.push(before);
			await until(() => heard.length === 1, "the standby's notice");
			const rig = driverOf([], { claimStandby: () => client });
			await rig.driver.start();
			peer.push(EXTENSION_ERROR);
			await until(() => rig.extensionErrors.length === 1, "the driver's notice");
			expect(rig.driver.adopted).toBe(true);
			expect(heard).toEqual([before]);
			expect(rig.extensionErrors).toEqual([EXTENSION_ERROR]);
		});

		test("a child dead before the takeover fails the start and reports no exit of the driver's", async () => {
			const peer = new FakeOmpPeer();
			const { client, exits } = await standby(peer);
			peer.exit(9);
			await until(() => exits.length === 1, "the standby's exit");
			const rig = driverOf([], { claimStandby: () => client });
			await expect(rig.driver.start()).rejects.toMatchObject({ code: "not_started" });
			expect(rig.driver.pid).toBeUndefined();
			expect(exits).toHaveLength(1);
			expect(rig.exits).toEqual([]);
		});

		test("a child that dies right after the takeover reports its exit once", async () => {
			const peer = new FakeOmpPeer();
			const { client, exits } = await standby(peer);
			const rig = driverOf([], {
				claimStandby: () => {
					peer.exit(9);
					return client;
				},
			});
			await rig.driver.start();
			await until(() => rig.exits.length > 0, "the driver's exit");
			await rig.driver.stop();
			expect(rig.exits).toHaveLength(1);
			expect(rig.exits[0]).toMatchObject({ code: 9, expected: false });
			expect(exits).toHaveLength(1);
		});
	});
});
