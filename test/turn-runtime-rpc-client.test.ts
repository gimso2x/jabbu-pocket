import { describe, expect, test } from "bun:test";
import { OmpDriverError } from "../src/omp/driver";
import type { RpcChild, RpcExit, RpcSpawnOptions } from "../src/omp/rpc-child";
import { OmpRpcClient, type OmpRpcClientOptions, type RpcProtocolError } from "../src/omp/rpc-client";
import { leafIdViaCursor } from "../src/omp/rpc-helpers";
import { FakeOmpPeer } from "./helpers/fake-omp-rpc";

const STATE = {
	sessionId: "s",
	isStreaming: false,
	isCompacting: false,
	isSettled: true,
	queuedMessageCount: 0,
	messageCount: 0,
};

/** A peer whose stdout can end while the child keeps running. */
function eofPeer(): { peer: FakeOmpPeer; spawn: NonNullable<OmpRpcClientOptions["spawn"]>; closeStdout: () => void } {
	const peer = new FakeOmpPeer();
	let close = () => {};
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		const reader = child.stdout.getReader();
		const stdout = new ReadableStream<Uint8Array>({
			start(controller) {
				let open = true;
				close = () => {
					if (!open) return;
					open = false;
					controller.close();
				};
				void (async () => {
					for (let next = await reader.read(); !next.done; next = await reader.read())
						if (open) controller.enqueue(next.value);
					close();
				})();
			},
		});
		return { ...child, stdout };
	};
	return { peer, spawn, closeStdout: () => close() };
}

async function started(options: Partial<OmpRpcClientOptions> = {}, peer = new FakeOmpPeer()) {
	const client = new OmpRpcClient({
		executable: "omp",
		args: [],
		cwd: "/",
		env: {},
		spawn: peer.spawn,
		...options,
	});
	const protocolErrors: RpcProtocolError[] = [];
	const exits: RpcExit[] = [];
	client.onProtocolError((error) => protocolErrors.push(error));
	client.onExit((exit) => exits.push(exit));
	await client.start();
	return { client, peer, protocolErrors, exits };
}

/** How `call` fails when the peer answers `type` with `data`. */
async function failure(type: string, data: unknown, call: (client: OmpRpcClient) => Promise<unknown>) {
	const peer = new FakeOmpPeer();
	peer.replies.set(type, () => ({ data }));
	const { client } = await started({}, peer);
	try {
		return await call(client).then(
			(value) => ({ resolved: value }),
			(error: unknown) => error,
		);
	} finally {
		await client.stop();
	}
}

function expectInvalid(error: unknown, type: string): void {
	expect(error).toBeInstanceOf(OmpDriverError);
	expect(error).toMatchObject({ code: "rpc_error", message: `invalid ${type} response` });
}

describe("malformed command responses", () => {
	const cases: Array<[string, unknown, (client: OmpRpcClient) => Promise<unknown>]> = [
		["get_state", null, (c) => c.getState()],
		["get_state", {}, (c) => c.getState()],
		["get_state", { ...STATE, isStreaming: "no" }, (c) => c.getState()],
		["get_entries", null, (c) => c.getEntries()],
		["get_entries", { entries: [] }, (c) => c.getEntries()],
		["get_entries", { entries: [], leafId: 7 }, (c) => c.getEntries()],
		["get_entries", { leafId: null }, (c) => c.getEntries()],
		["get_entries", { entries: [null], leafId: null }, (c) => c.getEntries()],
		["get_entries", { entries: [] }, (c) => leafIdViaCursor((since) => c.getEntries(since), {})],
		["new_session", null, (c) => c.newSession()],
		["switch_session", {}, (c) => c.switchSession("/s.jsonl")],
		["open_session", { cancelled: false }, (c) => c.openSession("/s")],
		["get_available_models", { models: [null] }, (c) => c.getAvailableModels()],
		["get_available_thinking_levels", null, (c) => c.getAvailableThinkingLevels()],
		["get_available_commands", {}, (c) => c.getAvailableCommands()],
		["set_model", null, (c) => c.setModel("fake", "alpha")],
		["set_todos", null, (c) => c.setTodos([])],
		["set_todos", {}, (c) => c.setTodos([])],
		["compact", { summary: "x" }, (c) => c.compact()],
		["get_last_assistant_text", null, (c) => c.getLastAssistantText()],
	];
	test.each(cases)("%s answering %j fails at once", async (type, data, call) => {
		expectInvalid(await failure(type, data, call), type);
	});

	test("negotiate_protocol answering null fails start", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("negotiate_protocol", () => ({ data: null }));
		const error = await started({}, peer).then(
			() => undefined,
			(e: unknown) => e,
		);
		expectInvalid(error, "negotiate_protocol");
	});

	test("valid answers pass, a null leafId (session start) included", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => ({ data: STATE }));
		const { client } = await started({}, peer);
		expect(await client.getState()).toEqual(STATE);
		expect(await client.getEntries()).toEqual({ entries: [], leafId: null });
		await client.stop();
	});
});

describe("stdout end of file", () => {
	test("a child that closes stdout and lives on is a protocol error: pending requests reject, child stopped", async () => {
		const { peer, spawn, closeStdout } = eofPeer();
		peer.replies.set("get_state", () => "hold");
		// The request timer (30 s) is far beyond this test's own timeout.
		const { client, protocolErrors } = await started({ spawn, eofGraceMs: 0 }, peer);
		const pending = client.getState().then(
			() => undefined,
			(e: unknown) => e,
		);
		await peer.command((c) => c.type === "get_state");
		closeStdout();
		expect(await pending).toMatchObject({ name: "OmpDriverError", code: "rpc_error" });
		expect(protocolErrors.map((e) => e.message)).toEqual(["stdout closed while omp is still running"]);
		expect(peer.signals).toContain("SIGTERM");
		await client.stop();
		expect(protocolErrors).toHaveLength(1);
	});

	test("a child that closes stdout before it is ready fails start like one that exits then", async () => {
		const peer = new FakeOmpPeer();
		const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => ({
			...peer.spawn(argv, options),
			stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
		});
		const error = await started({ spawn, eofGraceMs: 0 }, peer).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toMatchObject({
			name: "OmpDriverError",
			code: "not_started",
			message: "stdout closed while omp is still running (before ready)",
		});
	});

	test("a normal exit keeps its code and stderr and raises no protocol error", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => "hold");
		const { client, protocolErrors, exits } = await started({}, peer);
		const pending = client.getState().then(
			() => undefined,
			(e: unknown) => e,
		);
		await peer.command((c) => c.type === "get_state");
		peer.stderrText = "boom";
		peer.exit(3);
		expect(await pending).toMatchObject({ message: "omp exited (code 3): boom" });
		expect(exits.map((e) => e.code)).toEqual([3]);
		expect(protocolErrors).toEqual([]);
		await client.stop();
	});

	test("stop() raises no protocol error", async () => {
		const { client, protocolErrors } = await started();
		await client.stop();
		expect(protocolErrors).toEqual([]);
	});
});
