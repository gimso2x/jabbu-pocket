import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpFinal } from "../src/omp/driver";
import { OmpRpcClient } from "../src/omp/rpc-client";
import { RpcOmpDriver, type RpcOmpDriverOptions } from "../src/omp/rpc-driver";
import { applySettlementTextRead, readSettlementText } from "../src/omp/rpc-settle";
import { redact } from "../src/redact";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";

const tempDirs: string[] = [];
const drivers: RpcOmpDriver[] = [];

afterEach(async () => {
	for (const driver of drivers.splice(0)) await driver.stop().catch(() => undefined);
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startPeerDriver(peer: FakeOmpPeer, extra: Partial<RpcOmpDriverOptions> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-settle-hard-"));
	tempDirs.push(dir);
	const logs: string[] = [];
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: join(dir, "ws"),
		sessionDir: join(dir, "s"),
		spawn: peer.spawn,
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		settlementRetryDelaysMs: [],
		settlementWait: async () => {},
		...extra,
	});
	drivers.push(driver);
	await driver.start();
	const finals: OmpFinal[] = [];
	const firstFinal = Promise.withResolvers<void>();
	driver.onFinal((final) => {
		finals.push(final);
		firstFinal.resolve();
	});
	const untilFinals = (_count: number): Promise<void> => firstFinal.promise;
	return { driver, peer, finals, untilFinals, logs };
}

const DONE_BASE = { type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true } as const;
const completed = (id: string) => ({ ...DONE_BASE, id });
const noExit = { isExited: () => false, isStopped: () => false };

const startClient = (peer: FakeOmpPeer): OmpRpcClient =>
	new OmpRpcClient({ executable: "omp", args: [], cwd: tmpdir(), env: {}, spawn: peer.spawn });

async function withClient(data: unknown, check: (client: OmpRpcClient) => Promise<void>): Promise<void> {
	const peer = new FakeOmpPeer();
	peer.replies.set("get_last_assistant_text", () => ({ data }));
	const client = startClient(peer);
	await client.start();
	try {
		await check(client);
	} finally {
		await client.stop();
	}
}

test("the client rejects a malformed response with rpc_error", async () => {
	for (const data of [{ text: 123 }, { text: { bad: true } }, {}, "x"]) {
		await withClient(data, async (client) => {
			const error = await client.getLastAssistantText().catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OmpDriverError);
			expect(error).toMatchObject({ code: "rpc_error", message: "invalid get_last_assistant_text response" });
		});
	}
});

test("the client passes null and string text through", async () => {
	await withClient({ text: null }, async (client) => {
		expect(await client.getLastAssistantText()).toBeNull();
	});
});

for (const data of [{ text: 123 }, { text: { bad: true } }]) {
	test(`a driver turn with ${JSON.stringify(data)} ends in exactly one error final`, async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_last_assistant_text", () => ({ data }));
		const { driver, finals, untilFinals } = await startPeerDriver(peer);
		const opRef = await driver.prompt("go");
		peer.push(completed(opRef));
		await untilFinals(1);
		expect(finals).toEqual([
			{
				opRef,
				status: "error",
				text: "",
				error: expect.stringContaining("invalid get_last_assistant_text response"),
			},
		]);
		expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toHaveLength(1);
	});
}

test("a fatal settlement read stops the broken child and emits expected exit so callers detach", async () => {
	const peer = new FakeOmpPeer();
	peer.replies.set("get_last_assistant_text", () => ({ data: { text: 123 } }));
	const { driver, finals, untilFinals } = await startPeerDriver(peer);
	const exits: Array<{ expected: boolean }> = [];
	driver.onExit((info) => exits.push({ expected: info.expected }));
	const opRef = await driver.prompt("go");
	peer.push(completed(opRef));
	await untilFinals(1);
	expect(finals[0]?.status).toBe("error");
	await driver.stop();
	expect(exits).toEqual([{ expected: true }]);
	const err = await driver.prompt("next").catch((e: unknown) => e);
	expect(err).toBeInstanceOf(OmpDriverError);
	expect(err).toMatchObject({ code: "not_started" });
});

test("a protocol error during a held read ends the turn with one 'omp stream broken' final", async () => {
	const peer = new FakeOmpPeer();
	peer.replies.set("get_last_assistant_text", () => "hold");
	const { driver, finals, untilFinals } = await startPeerDriver(peer);
	const order: string[] = [];
	driver.onFinal(() => order.push("final"));
	driver.onExit(() => order.push("exit"));
	const opRef = await driver.prompt("go");
	peer.push(completed(opRef));
	await peer.command((c) => c.type === "get_last_assistant_text");
	expect(finals).toEqual([]);
	peer.push({ type: "rpc_chunk", chunkId: "c", index: 0, count: 300, byteLength: 65 * 1024 * 1024, data: "AAAA" });
	await untilFinals(1);
	await driver.stop();
	expect(finals).toEqual([{ opRef, status: "error", text: "", error: expect.stringContaining("omp stream broken") }]);
	expect(order).toEqual(["final", "exit"]);
	expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toHaveLength(1);
});

test("a never-answering read ends with an error final within the injected request timeout", async () => {
	const timeouts: Array<number | undefined> = [];
	const final: OmpFinal = { opRef: "op", status: "completed", text: "" };
	const started = performance.now();
	await applySettlementTextRead(final, {
		opRef: "op",
		readText: (timeoutMs) => {
			timeouts.push(timeoutMs);
			return new Promise<string | null>(() => {});
		},
		...noExit,
		retryDelaysMs: [],
		requestTimeoutMs: 20,
		totalTimeoutMs: 100,
		now: () => 0,
	});
	expect(performance.now() - started).toBeLessThan(500);
	expect(timeouts).toEqual([20]);
	expect(final.status).toBe("error");
	expect(final.error).toContain("get_last_assistant_text failed");
	expect(final.error).toContain("no response to get_last_assistant_text");
});

test("retries stop once the total budget is spent, for fatal and non-fatal failures alike", async () => {
	let clock = 0;
	const advance = async () => {
		clock += 1_000;
	};
	let hangs = 0;
	const hung = await readSettlementText({
		readText: () => {
			hangs += 1;
			return new Promise<string | null>(() => {});
		},
		...noExit,
		retryDelaysMs: [5, 5],
		requestTimeoutMs: 20,
		totalTimeoutMs: 100,
		now: () => clock,
		wait: advance,
	});
	expect(hung).toMatchObject({ ok: false, exited: false, fatal: true, attempts: 1 });
	expect(hangs).toBe(1);

	clock = 0;
	const plain = await readSettlementText({
		readText: async () => {
			throw new Error("boom");
		},
		...noExit,
		retryDelaysMs: [5, 5],
		totalTimeoutMs: 100,
		now: () => clock,
		wait: advance,
	});
	expect(plain).toEqual({
		ok: false,
		exited: false,
		error: "settlement read timed out after 100ms: boom",
		attempts: 1,
		fatal: true,
	});
});

test("a protocol error beats the stopped state and is fatal", async () => {
	const res = await readSettlementText({
		readText: async () => {
			throw new Error("rpc client stopped");
		},
		...noExit,
		isStopped: () => true,
		protocolError: () => "omp stream broken: bad chunk",
	});
	expect(res).toEqual({
		ok: false,
		exited: false,
		error: "omp stream broken: bad chunk",
		attempts: 1,
		fatal: true,
		protocol: true,
	});
});

test("a command error with a live child keeps the turn completed with empty text", async () => {
	const peer = new FakeOmpPeer();
	peer.replies.set("get_last_assistant_text", () => ({ error: "timed out" }));
	const { driver, finals, untilFinals, logs } = await startPeerDriver(peer);
	const opRef = await driver.prompt("go");
	peer.push(completed(opRef));
	await untilFinals(1);
	expect(finals).toEqual([{ opRef, status: "completed", text: "" }]);
	expect(logs.some((line) => line.includes("event=get_last_assistant_text_failed"))).toBe(true);
});

test("a child exiting before ready rejects start() with not_started and the exit cause", async () => {
	const peer = new FakeOmpPeer();
	peer.ready = undefined;
	const client = startClient(peer);
	const started = client.start().catch((e: unknown) => e);
	queueMicrotask(() => peer.exit(3));
	const error = await started;
	expect(error).toBeInstanceOf(OmpDriverError);
	expect(error).toMatchObject({ code: "not_started", message: expect.stringContaining("omp exited (code 3)") });
});

test("stop() rejects an in-flight prompt with rpc_error 'rpc client stopped'", async () => {
	const peer = new FakeOmpPeer();
	peer.replies.set("prompt", () => "hold");
	const { driver } = await startPeerDriver(peer);
	const pending = driver.prompt("go").catch((e: unknown) => e);
	await peer.command((c) => c.type === "prompt");
	await driver.stop();
	const error = await pending;
	expect(error).toBeInstanceOf(OmpDriverError);
	expect(error).toMatchObject({ code: "rpc_error", message: expect.stringContaining("rpc client stopped") });
});

test("a child exit rejects an in-flight prompt with rpc_error and sends no second prompt", async () => {
	const peer = new FakeOmpPeer();
	peer.replies.set("prompt", () => "hold");
	const { driver } = await startPeerDriver(peer);
	const pending = driver.prompt("go").catch((e: unknown) => e);
	await peer.command((c) => c.type === "prompt");
	peer.exit(5);
	const error = await pending;
	expect(error).toBeInstanceOf(OmpDriverError);
	expect(error).toMatchObject({ code: "rpc_error", message: expect.stringContaining("omp exited (code 5)") });
	expect((error as Error).cause).toBeInstanceOf(Error);
	expect(peer.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
});
