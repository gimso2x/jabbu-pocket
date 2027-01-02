import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { type OmpDialogRequest, OmpDriverError, type OmpExitInfo, type OmpFinal } from "../src/omp/driver";
import { IdleVersion } from "../src/omp/idle-version";
import { type RpcChild, type RpcExit, spawnProcessGroup } from "../src/omp/rpc-child";
import {
	MAX_RPC_FRAME_BYTES,
	OmpRpcClient,
	RPC_CHUNK_PAYLOAD_BYTES,
	RpcChunkAssembler,
	RpcCommandError,
	type RpcHostTool,
	RpcProtocolError,
	readLines,
} from "../src/omp/rpc-client";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { stateOf } from "../src/omp/rpc-helpers";
import { redact } from "../src/redact";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { until } from "./helpers/process-wait";
import { within } from "./helpers/within";

describe("omp-rpc-client", () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-rpc-client-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	let dirCounter = 0;

	function clientOf(
		peer: FakeOmpPeer,
		extra: Partial<ConstructorParameters<typeof OmpRpcClient>[0]> = {},
	): OmpRpcClient {
		return new OmpRpcClient({
			executable: "omp",
			args: ["--mode", "rpc"],
			cwd: root,
			env: {},
			spawn: peer.spawn,
			...extra,
		});
	}

	function hostTool(
		name: string,
		execute: RpcHostTool["execute"],
		parameters: RpcHostTool["parameters"] = {},
	): RpcHostTool {
		return { name, description: name, parameters, execute };
	}

	function pushToolCall(peer: FakeOmpPeer, id: string, toolCallId: string, toolName: string, args: unknown = {}): void {
		peer.push({ type: "host_tool_call", id, toolCallId, toolName, arguments: args });
	}

	async function startedClient(
		peer: FakeOmpPeer,
		extra: {
			hostTools?: RpcHostTool[];
			onUnreadable?: (line: string) => void;
			onMalformedToolCall?: (frame: string) => void;
			requestTimeoutMs?: number;
		} = {},
	) {
		const { hostTools = [], requestTimeoutMs, ...observer } = extra;
		const client = clientOf(peer, requestTimeoutMs === undefined ? {} : { requestTimeoutMs });
		client.observe(observer);
		await client.start();
		await client.registerHostTools(hostTools).catch(async (error: unknown) => {
			await client.stop();
			throw error;
		});
		return client;
	}

	async function startedDriver(peer: FakeOmpPeer, extra: Partial<ConstructorParameters<typeof RpcOmpDriver>[0]> = {}) {
		const dir = join(root, `d${++dirCounter}`);
		mkdirSync(dir, { recursive: true });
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

	/** omp's protocol-2 encoding of one logical frame: base64 slices of its UTF-8 JSON, one `rpc_chunk` line each. */
	function chunkLines(frame: Record<string, unknown>, chunkId = "rpc-1"): string {
		const bytes = Buffer.from(JSON.stringify(frame), "utf8");
		const count = Math.ceil(bytes.byteLength / RPC_CHUNK_PAYLOAD_BYTES);
		let text = "";
		for (let index = 0; index < count; index++) {
			const data = bytes
				.subarray(index * RPC_CHUNK_PAYLOAD_BYTES, (index + 1) * RPC_CHUNK_PAYLOAD_BYTES)
				.toString("base64");
			text += `${JSON.stringify({ type: "rpc_chunk", chunkId, index, count, byteLength: bytes.byteLength, data })}\n`;
		}
		return text;
	}

	describe("handshake", () => {
		test("ready → negotiate_protocol v2 → set_host_tools, before start() resolves", async () => {
			const peer = new FakeOmpPeer();
			const tool: RpcHostTool = { name: "t", label: "T", description: "d", parameters: {}, execute: () => "x" };
			const client = await startedClient(peer, { hostTools: [tool] });
			expect(peer.commands.map((command) => command.type)).toEqual(["negotiate_protocol", "set_host_tools"]);
			expect(peer.commands[0]).toMatchObject({ protocolVersion: 2 });
			expect(peer.commands[1]?.tools).toEqual([{ name: "t", label: "T", description: "d", parameters: {} }]);
			expect(peer.spawned[0]?.argv).toEqual(["omp", "--mode", "rpc"]);
			await client.stop();
		});

		test("a ready without protocol 2 is refused as omp_rpc_unsupported and the child is ended", async () => {
			const peer = new FakeOmpPeer();
			peer.ready = { type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] };
			const client = new OmpRpcClient({ executable: "omp", args: [], cwd: root, env: {}, spawn: peer.spawn });
			const error = await client.start().catch((e: unknown) => e);
			expect(error).toBeInstanceOf(OmpDriverError);
			expect(error).toMatchObject({ code: "omp_rpc_unsupported" });
			expect(peer.signals[0]).toBe("SIGTERM");
			expect(peer.commands).toEqual([]);
		});

		test("a child that exits before ready rejects start with its stderr", async () => {
			const peer = new FakeOmpPeer();
			peer.ready = undefined;
			peer.stderrText = "boom: config broken";
			const client = new OmpRpcClient({ executable: "omp", args: [], cwd: root, env: {}, spawn: peer.spawn });
			const started = client.start();
			peer.exit(1);
			await expect(started).rejects.toThrow("boom: config broken");
		});
	});

	describe("ask dialog over rpc-ui", () => {
		test("the driver spawns rpc-ui, opts in to ask, and writes the owner's answer to the ask request", async () => {
			const peer = new FakeOmpPeer();
			const asked: OmpDialogRequest[] = [];
			const driver = await startedDriver(peer, {
				answerDialog: async (request) => {
					asked.push(request);
					return { value: "B" };
				},
			});
			try {
				expect(peer.spawned[0]?.argv.slice(1, 4)).toEqual(["--mode", "rpc-ui", "--no-title"]);
				expect(await peer.command((c) => c.type === "set_ask_dialog")).toMatchObject({ enabled: true });
				const answered = peer.command((c) => c.type === "extension_ui_response");
				peer.push({
					type: "extension_ui_request",
					id: "ui-1",
					method: "ask",
					questions: [{ id: "q1", question: "어느 쪽?", options: [{ label: "A" }, { label: "B" }] }],
				});
				expect(await within(answered, 2000, "ask answer")).toEqual({
					type: "extension_ui_response",
					id: "ui-1",
					value: "B",
				});
				expect(asked[0]).toMatchObject({ method: "ask", id: "ui-1", questions: [{ id: "q1", question: "어느 쪽?" }] });
			} finally {
				await driver.stop();
			}
		});

		test("without an answerer the child is headless rpc, ask is off and a dialog is cancelled at once", async () => {
			const peer = new FakeOmpPeer();
			const driver = await startedDriver(peer);
			try {
				expect(peer.spawned[0]?.argv.slice(1, 3)).toEqual(["--mode", "rpc"]);
				expect(await peer.command((c) => c.type === "set_ask_dialog")).toMatchObject({ enabled: false });
				const answered = peer.command((c) => c.type === "extension_ui_response");
				peer.push({ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "t", message: "m" });
				expect(await within(answered, 2000, "cancel")).toEqual({
					type: "extension_ui_response",
					id: "ui-2",
					cancelled: true,
				});
			} finally {
				await driver.stop();
			}
		});
	});

	describe("host tools", () => {
		test("a string result is sent as AgentToolResult text; sendUpdate streams host_tool_update first", async () => {
			const peer = new FakeOmpPeer();
			const seen: unknown[] = [];
			const tool = hostTool("echo", (params, context) => {
				seen.push(params, context.toolCallId);
				context.sendUpdate("half");
				return `done ${String(params.x)}`;
			});
			const client = await startedClient(peer, { hostTools: [tool] });
			try {
				const result = peer.command((c) => c.type === "host_tool_result");
				peer.push({ type: "host_tool_call", id: "call-1", toolCallId: "tc-1", toolName: "echo", arguments: { x: 7 } });
				expect(await within(result, 2000, "tool result")).toEqual({
					type: "host_tool_result",
					id: "call-1",
					result: { content: [{ type: "text", text: "done 7" }] },
				});
				expect(peer.commands.filter((c) => c.type === "host_tool_update")).toEqual([
					{ type: "host_tool_update", id: "call-1", partialResult: { content: [{ type: "text", text: "half" }] } },
				]);
				expect(seen).toEqual([{ x: 7 }, "tc-1"]);
			} finally {
				await client.stop();
			}
		});

		test("a host_tool_call arriving after the child's exit is not executed", async () => {
			const peer = new FakeOmpPeer();
			let calls = 0;
			const tool = hostTool("echo", () => {
				calls += 1;
				return "done";
			});
			// The leader is dead but a descendant holds stdout open: `exited` resolves while the stream stays open.
			const exited = Promise.withResolvers<number | null>();
			const client = clientOf(peer, {
				spawn: (argv, options) => ({
					...peer.spawn(argv, options),
					exited: exited.promise,
					signal: () => undefined,
				}),
			});
			await client.start();
			await client.registerHostTools([tool]);
			const onExit = new Promise<void>((resolve) => client.onExit(() => resolve()));
			exited.resolve(9);
			await within(onExit, 2000, "onExit");
			peer.push({ type: "host_tool_call", id: "call-late", toolCallId: "tc-late", toolName: "echo", arguments: {} });
			// sleep-ok: the reader needs a turn to pull the late frame; without the guard the tool runs inside this window
			await Bun.sleep(100);
			expect(calls).toBe(0);
			expect(peer.commands.filter((c) => c.type === "host_tool_result")).toEqual([]);
			await client.stop();
		});

		test("host_tool_cancel aborts the running call and nothing is written for it afterwards", async () => {
			const peer = new FakeOmpPeer();
			const aborted = Promise.withResolvers<void>();
			const late = Promise.withResolvers<string>();
			const tool = hostTool("slow", (_params, context) => {
				context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				return late.promise;
			});
			const client = await startedClient(peer, { hostTools: [tool] });
			try {
				peer.push({ type: "host_tool_call", id: "call-2", toolCallId: "tc-2", toolName: "slow", arguments: {} });
				peer.push({ type: "host_tool_cancel", id: "cancel-1", targetId: "call-2" });
				await within(aborted.promise, 2000, "abort");
				late.resolve("too late");
				await late.promise;
				// A later answered call proves the client has written everything for the cancelled one by now.
				const marker = peer.command((c) => c.type === "host_tool_result" && c.id === "call-3");
				peer.push({ type: "host_tool_call", id: "call-3", toolCallId: "tc-3", toolName: "nope", arguments: {} });
				expect(await within(marker, 2000, "unregistered tool result")).toMatchObject({
					isError: true,
					result: { content: [{ type: "text", text: 'Host tool "nope" is not registered' }] },
				});
				expect(peer.commands.filter((c) => c.id === "call-2")).toEqual([]);
			} finally {
				await client.stop();
			}
		});

		test("a throwing tool answers isError with its message", async () => {
			const peer = new FakeOmpPeer();
			const tool = hostTool("bad", () => {
				throw new Error("refused");
			});
			const client = await startedClient(peer, { hostTools: [tool] });
			try {
				const result = peer.command((c) => c.type === "host_tool_result");
				peer.push({ type: "host_tool_call", id: "call-4", toolCallId: "tc-4", toolName: "bad", arguments: {} });
				expect(await within(result, 2000, "error result")).toEqual({
					type: "host_tool_result",
					id: "call-4",
					result: { content: [{ type: "text", text: "refused" }], details: {} },
					isError: true,
				});
			} finally {
				await client.stop();
			}
		});

		test("a malformed host_tool_call is answered isError when its id is usable; without an id nothing is sent", async () => {
			const peer = new FakeOmpPeer();
			const tool = hostTool("echo", (params) => `done ${String(params.x)}`);
			const malformed: string[] = [];
			const client = await startedClient(peer, {
				hostTools: [tool],
				onMalformedToolCall: (frame) => malformed.push(frame),
			});
			try {
				const badArgs = peer.command((c) => c.type === "host_tool_result" && c.id === "call-bad-args");
				pushToolCall(peer, "call-bad-args", "tc-1", "echo", "x");
				expect(await within(badArgs, 2000, "malformed arguments result")).toEqual({
					type: "host_tool_result",
					id: "call-bad-args",
					result: {
						content: [{ type: "text", text: "malformed host_tool_call: arguments has the wrong type" }],
						details: {},
					},
					isError: true,
				});
				const badId = peer.command((c) => c.type === "host_tool_result" && c.id === "call-bad-id");
				peer.push({ type: "host_tool_call", id: "call-bad-id", toolName: "echo", arguments: {} });
				expect(await within(badId, 2000, "malformed toolCallId result")).toMatchObject({
					isError: true,
					result: { content: [{ type: "text", text: "malformed host_tool_call: toolCallId has the wrong type" }] },
				});
				// No usable id: nothing is sent for it, and the client still answers a later good call.
				peer.push({ type: "host_tool_call", toolCallId: "tc-2", toolName: "echo", arguments: {} });
				const good = peer.command((c) => c.type === "host_tool_result" && c.id === "call-good");
				pushToolCall(peer, "call-good", "tc-3", "echo", { x: 1 });
				expect(await within(good, 2000, "good call result")).toMatchObject({
					result: { content: [{ type: "text", text: "done 1" }] },
				});
				expect(peer.commands.filter((c) => c.type === "host_tool_result" && c.id === undefined)).toEqual([]);
				// Round 35 F6: the wire stays silent, but the host records the frame: the hook fires once,
				// with the unusable-id frame as truncated JSON, and not for the malformed calls answered above.
				expect(malformed).toHaveLength(1);
				const frame = JSON.parse(malformed[0] ?? "{}") as Record<string, unknown>;
				expect(frame).toMatchObject({ type: "host_tool_call", toolCallId: "tc-2", toolName: "echo" });
				expect(frame.id).toBeUndefined();
			} finally {
				await client.stop();
			}
		});

		test("an unknown top-level argument is refused when the tool declares additionalProperties false", async () => {
			const peer = new FakeOmpPeer();
			const calls: unknown[] = [];
			const execute = (params: Record<string, unknown>) => {
				calls.push(params);
				return `done ${String(params.x)}`;
			};
			const strict = hostTool("strict", execute, {
				type: "object",
				properties: { x: { type: "string" } },
				additionalProperties: false,
			});
			const lax = hostTool("lax", execute, { type: "object", properties: { x: { type: "string" } } });
			const client = await startedClient(peer, { hostTools: [strict, lax] });
			try {
				const refused = peer.command((c) => c.type === "host_tool_result" && c.id === "call-strict");
				pushToolCall(peer, "call-strict", "tc-1", "strict", { x: "a", y: "b" });
				expect(await within(refused, 2000, "unknown parameter result")).toEqual({
					type: "host_tool_result",
					id: "call-strict",
					result: { content: [{ type: "text", text: 'unknown parameter "y" for host tool "strict"' }], details: {} },
					isError: true,
				});
				const ok = peer.command((c) => c.type === "host_tool_result" && c.id === "call-strict-ok");
				pushToolCall(peer, "call-strict-ok", "tc-2", "strict", { x: "a" });
				expect(await within(ok, 2000, "declared-only call result")).toMatchObject({
					result: { content: [{ type: "text", text: "done a" }] },
				});
				const laxOk = peer.command((c) => c.type === "host_tool_result" && c.id === "call-lax");
				pushToolCall(peer, "call-lax", "tc-3", "lax", { x: "a", y: "b" });
				expect(await within(laxOk, 2000, "lax call result")).toMatchObject({
					result: { content: [{ type: "text", text: "done a" }] },
				});
				expect(calls).toEqual([{ x: "a" }, { x: "a", y: "b" }]);
			} finally {
				await client.stop();
			}
		});

		test("round 35 F8: a tool that forbids extra parameters but declares no properties record is refused at registration", async () => {
			const peer = new FakeOmpPeer();
			const broken: RpcHostTool = {
				name: "broken",
				description: "broken",
				parameters: { type: "object", additionalProperties: false },
				execute: () => "done",
			};
			await expect(startedClient(peer, { hostTools: [broken] })).rejects.toThrow(
				'host tool "broken" forbids extra parameters but declares no properties record',
			);
			expect(peer.commands.some((c) => c.type === "set_host_tools")).toBe(false);
			// A tool without additionalProperties: false is unaffected: parameters {} still registers.
			const peer2 = new FakeOmpPeer();
			const echo: RpcHostTool = {
				name: "echo",
				description: "echo",
				parameters: {},
				execute: (params) => `done ${String(params.x)}`,
			};
			const client = await startedClient(peer2, { hostTools: [echo] });
			try {
				expect(peer2.commands.some((c) => c.type === "set_host_tools")).toBe(true);
			} finally {
				await client.stop();
			}
		});

		test("round 44 F1: a duplicate tool name and a non-record parameters are refused at registration, naming the tool", async () => {
			const peer = new FakeOmpPeer();
			const one: RpcHostTool = { name: "dup", description: "one", parameters: {}, execute: () => "one" };
			const two: RpcHostTool = { name: "dup", description: "two", parameters: {}, execute: () => "two" };
			await expect(startedClient(peer, { hostTools: [one, two] })).rejects.toThrow(
				'host tool "dup" is registered twice',
			);
			expect(peer.commands.some((c) => c.type === "set_host_tools")).toBe(false);
			const peer2 = new FakeOmpPeer();
			const noParams = {
				name: "noparams",
				description: "noparams",
				parameters: undefined,
				execute: () => "done",
			} as unknown as RpcHostTool;
			await expect(startedClient(peer2, { hostTools: [noParams] })).rejects.toThrow(
				'host tool "noparams" declares no parameters record',
			);
			const peer3 = new FakeOmpPeer();
			const stringParams = {
				name: "strparams",
				description: "strparams",
				parameters: "object",
				execute: () => "done",
			} as unknown as RpcHostTool;
			await expect(startedClient(peer3, { hostTools: [stringParams] })).rejects.toThrow(
				'host tool "strparams" declares no parameters record',
			);
		});

		test("a re-delivered host_tool_call replays its result instead of re-executing", async () => {
			const peer = new FakeOmpPeer();
			let calls = 0;
			const tool = hostTool("count", () => {
				calls += 1;
				return `call ${calls}`;
			});
			const client = await startedClient(peer, { hostTools: [tool] });
			try {
				const first = peer.command((c) => c.type === "host_tool_result" && c.id === "call-1");
				peer.push({ type: "host_tool_call", id: "call-1", toolCallId: "tc-1", toolName: "count", arguments: {} });
				expect(await within(first, 2000, "first result")).toMatchObject({
					result: { content: [{ type: "text", text: "call 1" }] },
				});
				peer.push({ type: "host_tool_call", id: "call-1", toolCallId: "tc-1", toolName: "count", arguments: {} });
				// A later answered call proves the replay was written by now.
				const marker = peer.command((c) => c.type === "host_tool_result" && c.id === "call-2");
				peer.push({ type: "host_tool_call", id: "call-2", toolCallId: "tc-2", toolName: "count", arguments: {} });
				expect(await within(marker, 2000, "marker result")).toMatchObject({
					result: { content: [{ type: "text", text: "call 2" }] },
				});
				expect(calls).toBe(2);
				const replays = peer.commands.filter((c) => c.type === "host_tool_result" && c.id === "call-1");
				expect(replays).toHaveLength(2);
				expect(replays[0]).toEqual(replays[1]);
			} finally {
				await client.stop();
			}
		});
	});

	describe("session commands", () => {
		test("/compact sends compact with the instructions and returns omp's summary", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("compact", () => ({ data: { summary: "요약", tokensBefore: 1234 } }));
			const driver = await startedDriver(peer);
			try {
				expect(await driver.compact("짧게")).toEqual({ summary: "요약", tokensBefore: 1234 });
				expect(peer.commands.find((c) => c.type === "compact")).toMatchObject({ customInstructions: "짧게" });
			} finally {
				await driver.stop();
			}
		});

		test("/new sends new_session; /resume opens the session dir and switches to an absolute session file", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("open_session", () => ({ data: { cancelled: false, resumed: true, sessionId: "s-9" } }));
			const driver = await startedDriver(peer);
			try {
				expect(await driver.newSession()).toEqual({ cancelled: false });
				expect(await driver.openSession()).toEqual({ resumed: true, sessionId: "s-9" });
				expect(await driver.switchSession("rel/session.jsonl")).toEqual({ cancelled: false });
				const types = peer.commands.map((c) => c.type);
				expect(types).toContain("new_session");
				const open = peer.commands.find((c) => c.type === "open_session");
				expect(String(open?.sessionDir)).toStartWith("/");
				expect(peer.commands.find((c) => c.type === "switch_session")?.sessionPath).toBe(
					join(process.cwd(), "rel/session.jsonl"),
				);
			} finally {
				await driver.stop();
			}
		});

		test("an error's code survives: unknown_since reaches the driver as code and rpcCode", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_entries", () => ({ error: "Unknown entries cursor: x", code: "unknown_since" }));
			peer.replies.set("set_model", () => ({ error: "no such model" }));
			const client = await startedClient(peer);
			const raw = await client.getEntries("x").catch((e: unknown) => e);
			expect(raw).toBeInstanceOf(RpcCommandError);
			expect(raw).toMatchObject({ code: "unknown_since", command: "get_entries" });
			await client.stop();

			const second = new FakeOmpPeer();
			for (const [type, rule] of peer.replies) second.replies.set(type, rule);
			const driver = await startedDriver(second);
			try {
				const error = await driver.entriesSince("x").catch((e: unknown) => e);
				expect(error).toBeInstanceOf(OmpDriverError);
				expect(error).toMatchObject({ code: "unknown_since", rpcCode: "unknown_since" });
				expect(await driver.setModel("a/b").catch((e: unknown) => e)).toMatchObject({ code: "rpc_error" });
			} finally {
				await driver.stop();
			}
		});

		test("steer, abort and set_thinking_level reject on success:false instead of swallowing the refusal", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("steer", () => ({ error: "turn already ended", code: "turn_ended" }));
			peer.replies.set("abort", () => ({ error: "nothing to abort" }));
			peer.replies.set("set_thinking_level", () => ({ error: "level not offered" }));
			const client = await startedClient(peer);
			try {
				const steer = await client.steer("x").catch((e: unknown) => e);
				expect(steer).toBeInstanceOf(RpcCommandError);
				expect(steer).toMatchObject({ code: "turn_ended", command: "steer", message: "turn already ended" });
				const abort = await client.abort().catch((e: unknown) => e);
				expect(abort).toBeInstanceOf(RpcCommandError);
				expect(abort).toMatchObject({ command: "abort", message: "nothing to abort" });
				const thinking = await client.setThinkingLevel("high").catch((e: unknown) => e);
				expect(thinking).toBeInstanceOf(RpcCommandError);
				expect(thinking).toMatchObject({ command: "set_thinking_level", message: "level not offered" });
			} finally {
				await client.stop();
			}

			const second = new FakeOmpPeer();
			for (const [type, rule] of peer.replies) second.replies.set(type, rule);
			const driver = await startedDriver(second);
			try {
				const error = await driver.steer("x").catch((e: unknown) => e);
				expect(error).toBeInstanceOf(OmpDriverError);
				expect(error).toMatchObject({ code: "rpc_error", rpcCode: "turn_ended" });
				await expect(driver.abort()).rejects.toBeInstanceOf(OmpDriverError);
				await expect(driver.setThinking("high")).rejects.toBeInstanceOf(OmpDriverError);
			} finally {
				await driver.stop();
			}
		});

		test("a prompt response without an id is dropped, not admitted as an empty opRef (r47 D-F6 refuted)", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			const client = await startedClient(peer, { requestTimeoutMs: 300 });
			try {
				const result = client.prompt("hi");
				const command = await peer.command((c) => c.type === "prompt");
				expect(command.id).toMatch(/^req_/);
				// No id: the dispatch drops the frame, so the request times out instead of resolving with "".
				peer.push({ type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
				const settled = await within(
					result.then(
						(value) => ({ ok: true as const, value }),
						(caught: unknown) => ({ ok: false as const, error: caught }),
					),
					5000,
					"prompt settles",
				);
				expect(settled.ok).toBe(false);
				if (!settled.ok) expect((settled.error as { code?: string })?.code).toBe("request_timeout");
			} finally {
				await client.stop();
			}
		});

		test("a request without a response times out; the child's exit rejects what still waits", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_state", () => "hold");
			const client = clientOf(peer, { args: [], requestTimeoutMs: 50 });
			await client.start();
			await expect(client.getState()).rejects.toThrow("no response to get_state");
			const pending = client.getState();
			peer.exit(9);
			await expect(pending).rejects.toThrow("omp exited (code 9)");
		});

		test("compact has no request timeout: an answer past requestTimeoutMs still resolves, other commands still time out", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("compact", () => "hold");
			peer.replies.set("get_state", () => "hold");
			const client = clientOf(peer, { args: [], requestTimeoutMs: 20 });
			await client.start();
			// The default deadline still applies to an ordinary command.
			await expect(client.getState()).rejects.toThrow("no response to get_state within 0.02s");
			const answer = client.compact("짧게");
			const command = await peer.command((c) => c.type === "compact");
			// sleep-ok: the request timeout is what this test measures — the answer arrives after it would have fired
			await Bun.sleep(120);
			peer.respond(command, { data: { summary: "요약", tokensBefore: 5 } });
			expect(await within(answer, 2_000, "the compact answer")).toEqual({ summary: "요약", tokensBefore: 5 });
			await client.stop();
		});

		test("a request after the child's exit is refused at once, not after requestTimeoutMs", async () => {
			const peer = new FakeOmpPeer();
			const client = clientOf(peer, { args: [], requestTimeoutMs: 60_000 });
			await client.start();
			const exited = new Promise<void>((resolve) => client.onExit(() => resolve()));
			peer.exit(9);
			await exited;
			const failure = await within(
				client.getState().catch((error: unknown) => error),
				2_000,
				"the refusal",
			);
			expect(failure).toBeInstanceOf(OmpDriverError);
			expect(failure).toMatchObject({ code: "not_started", message: expect.stringContaining("omp exited (code 9)") });
		});

		test("onExit carries the signal, the uptime and the last stdout line read", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			const exit = Promise.withResolvers<RpcExit>();
			client.onExit((info) => exit.resolve(info));
			const read = Promise.withResolvers<void>();
			client.onFrame(() => read.resolve());
			peer.push({ type: "agent_end", stopReason: "error", errorMessage: "x" });
			await within(read.promise, 2_000, "the frame being read");
			peer.exitSignal = "SIGKILL";
			peer.exit(null);
			const info = await within(exit.promise, 2_000, "onExit");
			expect(info.code).toBeNull();
			expect(info.signal).toBe("SIGKILL");
			expect(info.uptimeMs).toBeGreaterThanOrEqual(0);
			expect(JSON.parse(info.stdoutLast ?? "{}")).toMatchObject({ type: "agent_end", stopReason: "error" });
		});

		test("onExit carries the stdout read: total, longest line and time since the last", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			const exit = Promise.withResolvers<RpcExit>();
			client.onExit((info) => exit.resolve(info));
			const frames: string[] = [];
			client.onFrame(() => frames.push("x"));
			const lines = [{ type: "a" }, { type: "bb", pad: "p".repeat(5000) }];
			for (const line of lines) peer.push(line);
			await until(() => frames.length === 2, "both frames read");
			peer.exit(1);
			const info = await within(exit.promise, 2_000, "onExit");
			const sizes = lines.map((line) => JSON.stringify(line).length);
			expect(info.maxFrame).toBe(Math.max(...sizes));
			expect(info.readBytes).toBeGreaterThanOrEqual(sizes.reduce((a, b) => a + b, 0));
			expect(info.sinceLastMs).toBeGreaterThanOrEqual(0);
		});

		test("a pending request of a child that died silent is rejected with the lifetime, not a blank", async () => {
			const peer = new FakeOmpPeer();
			peer.stderrText = "";
			peer.replies.set("get_state", () => "hold");
			const client = await startedClient(peer);
			const pending = client.getState();
			await peer.command((c) => c.type === "get_state");
			peer.exit(1);
			const failure = (await within(
				pending.catch((error: unknown) => error),
				2_000,
				"the rejection",
			)) as Error;
			expect(failure.message).toMatch(/omp exited \(code 1\): no stderr, uptime \d+s/);
			expect(failure.message).not.toMatch(/: $/);
		});

		test("the driver's exit info carries the signal and uptime", async () => {
			const peer = new FakeOmpPeer();
			const driver = await startedDriver(peer);
			const exit = Promise.withResolvers<OmpExitInfo>();
			driver.onExit((info) => exit.resolve(info));
			peer.exitSignal = "SIGKILL";
			peer.exit(null);
			const info = await within(exit.promise, 2_000, "driver onExit");
			expect(info.signal).toBe("SIGKILL");
			expect(info.uptimeMs).toBeGreaterThanOrEqual(0);
			expect(info.expected).toBe(false);
		});
	});

	describe("rpc_chunk", () => {
		test("a 1.5 MB response arrives as chunks and is reassembled", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_last_assistant_text", () => "hold");
			const client = await startedClient(peer);
			try {
				const text = `${"가".repeat(500_000)}END`; // 1.5 MB of UTF-8, so slices split characters
				const answer = client.getLastAssistantText();
				const command = await peer.command((c) => c.type === "get_last_assistant_text");
				const lines = chunkLines({
					type: "response",
					id: command.id,
					command: "get_last_assistant_text",
					success: true,
					data: { text },
				});
				expect(lines.split("\n").filter(Boolean).length).toBeGreaterThan(4);
				peer.push(lines);
				expect(await within(answer, 5000, "reassembled response")).toBe(text);
			} finally {
				await client.stop();
			}
		});

		test("a chunked event reaches the listeners whole", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			try {
				const got = Promise.withResolvers<unknown>();
				client.onEvent((event) => got.resolve(event));
				const big = { type: "message_end", message: { role: "assistant", text: "x".repeat(1_200_000) } };
				peer.push(chunkLines(big, "rpc-7"));
				expect(await within(got.promise, 5000, "event")).toEqual(big);
			} finally {
				await client.stop();
			}
		});

		test("a declared length over 64 MB is a protocol error: the driver ends the turn and the child is stopped", async () => {
			const peer = new FakeOmpPeer();
			const warns: string[] = [];
			const driver = await startedDriver(peer, {
				log: createLogger({ sink: (line) => warns.push(line), clock: { now: () => 0 }, redact }),
			});
			const finals: OmpFinal[] = [];
			const ended = Promise.withResolvers<void>();
			driver.onFinal((final) => {
				finals.push(final);
				ended.resolve();
			});
			const opRef = await driver.prompt("hi");
			peer.push({ type: "rpc_chunk", chunkId: "c", index: 0, count: 300, byteLength: 65 * 1024 * 1024, data: "AAAA" });
			await within(ended.promise, 2000, "error final");
			expect(finals).toEqual([{ opRef, status: "error", text: "", error: expect.stringContaining("exceeds") }]);
			expect(peer.signals[0]).toBe("SIGTERM");
			expect(warns.some((line) => line.includes("omp_stream_protocol_error"))).toBe(true);
		});

		test("the assembler refuses out-of-order, interrupted and pre-negotiation sequences", () => {
			const assembler = new RpcChunkAssembler();
			const frame = { type: "x", pad: "y".repeat(RPC_CHUNK_PAYLOAD_BYTES * 2) };
			const [first, second] = chunkLines(frame)
				.split("\n")
				.map((line) => (line ? JSON.parse(line) : undefined));
			expect(() => new RpcChunkAssembler().push(second)).toThrow(RpcProtocolError);
			expect(assembler.push(first)).toBeUndefined();
			expect(() => assembler.push({ type: "message_end" })).toThrow("interrupted");
			expect(new RpcChunkAssembler().push({ type: "plain" })).toEqual({ type: "plain" });
		});

		test("rpc_chunk before negotiation stops the child", async () => {
			const peer = new FakeOmpPeer();
			peer.ready = undefined;
			const client = new OmpRpcClient({ executable: "omp", args: [], cwd: root, env: {}, spawn: peer.spawn });
			const started = client.start();
			peer.push({ type: "rpc_chunk", chunkId: "c", index: 0, count: 2, byteLength: 10, data: "AAAA" });
			await expect(started).rejects.toThrow("before protocol 2");
			expect(peer.signals[0]).toBe("SIGTERM");
		});
	});

	describe("stdout lines", () => {
		test("readLines joins chunk-split lines and UTF-8 sequences, and drops a last line without newline", async () => {
			const bytes = new TextEncoder().encode('{"id":"물음표"}\n{"a":1}\n{"tail":');
			const split = 9; // inside the 3-byte "물"
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.slice(0, split));
					controller.enqueue(bytes.slice(split, split + 3));
					controller.enqueue(bytes.slice(split + 3));
					controller.close();
				},
			});
			const lines: string[] = [];
			for await (const line of readLines(stream)) lines.push(line);
			expect(lines).toEqual(['{"id":"물음표"}', '{"a":1}']);
		});

		test("readLines rejects a complete line over the frame cap delivered in one chunk", async () => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(`${"x".repeat(MAX_RPC_FRAME_BYTES + 1)}\n`));
					controller.close();
				},
			});
			const lines: string[] = [];
			await expect(async () => {
				for await (const line of readLines(stream)) lines.push(line);
			}).toThrow(RpcProtocolError);
			expect(lines).toEqual([]);
		});

		test("readLines refuses a line still without its newline past the frame cap, without claiming there is none", async () => {
			// 17 × 64 KiB of one line; the newline would come in a later chunk that never arrives.
			const chunk = new TextEncoder().encode("x".repeat(65_536));
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					for (let i = 0; i < 17; i++) controller.enqueue(chunk);
				},
			});
			const lines: string[] = [];
			let error: unknown;
			try {
				for await (const line of readLines(stream)) lines.push(line);
			} catch (caught) {
				error = caught;
			}
			expect(lines).toEqual([]);
			expect(error).toBeInstanceOf(RpcProtocolError);
			expect((error as Error).message).toBe(`line over ${MAX_RPC_FRAME_BYTES} bytes with no newline so far`);
		});

		test("non-object lines are reported and skipped; later frames still arrive", async () => {
			const peer = new FakeOmpPeer();
			const unreadable: string[] = [];
			const client = await startedClient(peer, { onUnreadable: (line) => unreadable.push(line) });
			try {
				const results: unknown[] = [];
				const got = Promise.withResolvers<void>();
				client.onPromptResult((frame) => {
					results.push(frame);
					got.resolve();
				});
				peer.push("plain log line\nnull\n[1,2]\n\n   \n");
				peer.push({
					type: "prompt_result",
					id: "req_9",
					agentInvoked: true,
					status: "completed",
					sessionSettled: true,
				});
				await within(got.promise, 2000, "prompt_result");
				expect(unreadable).toEqual(["plain log line", "null", "[1,2]"]);
				expect(results).toEqual([
					{ type: "prompt_result", id: "req_9", agentInvoked: true, status: "completed", sessionSettled: true },
				]);
			} finally {
				await client.stop();
			}
		});

		test("session_settled is a session event (not an agent event); prompt_result keeps sessionSettled:false", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			try {
				const session: string[] = [];
				const agent: string[] = [];
				const settled = Promise.withResolvers<void>();
				client.onEvent((event) => agent.push(event.type));
				client.onSessionEvent((event) => {
					session.push(event.type);
					if (event.type === "session_settled") settled.resolve();
				});
				const results: unknown[] = [];
				client.onPromptResult((frame) => results.push(frame));
				peer.push({
					type: "prompt_result",
					id: "req_3",
					agentInvoked: true,
					status: "completed",
					sessionSettled: false,
				});
				peer.push({ type: "agent_start" });
				peer.push({ type: "session_settled" });
				await within(settled.promise, 2000, "session_settled");
				expect(results).toEqual([
					{ type: "prompt_result", id: "req_3", agentInvoked: true, status: "completed", sessionSettled: false },
				]);
				expect(session).toEqual(["agent_start", "session_settled"]);
				expect(agent).toEqual(["agent_start"]);
			} finally {
				await client.stop();
			}
		});
	});

	/** A real RPC child (bun script) that starts a grandchild writing into `fifo`; the fifo's EOF means it is dead. */
	function realPeer(dir: string, fifo: string, exitOnGetState: boolean): string {
		const script = join(dir, "peer.ts");
		writeFileSync(
			script,
			`#!${process.execPath}
Bun.spawn(["sh", "-c", 'exec sleep 1000 > "$0"', ${JSON.stringify(fifo)}], { stdio: ["ignore", "ignore", "ignore"] });
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
out(${JSON.stringify({
				type: "ready",
				protocolVersion: 1,
				supportedProtocolVersions: [1, 2],
				maxFrameBytes: 1024 * 1024,
				maxReassembledFrameBytes: 64 * 1024 * 1024,
			})});
let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\\n");
	while (newline !== -1) {
		const command = JSON.parse(buffer.slice(0, newline));
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\\n");
		if (command.type === "get_state" && ${exitOnGetState}) process.exit(3);
		const data = command.type === "negotiate_protocol" ? { protocolVersion: 2 } : {};
		out({ type: "response", id: command.id, command: command.type, success: true, data });
	}
}
`,
			{ mode: 0o755 },
		);
		return script;
	}

	/** Resolves when every writer of `fifo` has closed it. The reader is opened before any writer exists. */
	function fifoClosed(fifo: string): Promise<void> {
		const closed = Promise.withResolvers<void>();
		const stream = createReadStream(fifo);
		stream.on("data", () => undefined);
		stream.on("end", () => closed.resolve());
		stream.on("error", closed.reject);
		return closed.promise;
	}

	describe("process group", () => {
		for (const how of ["stop()", "the child's own exit"] as const) {
			test(`after ${how} no process of the group is left`, async () => {
				const dir = join(root, `group-${how === "stop()" ? "stop" : "exit"}`);
				mkdirSync(dir, { recursive: true });
				const fifo = join(dir, "fifo");
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				const grandchildGone = fifoClosed(fifo);
				const client = new OmpRpcClient({
					executable: realPeer(dir, fifo, how !== "stop()"),
					args: [],
					cwd: dir,
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				});
				const exited = Promise.withResolvers<OmpExitInfo["code"]>();
				client.onExit((exit) => exited.resolve(exit.code));
				await within(client.start(), 10_000, "start");
				const pid = client.pid ?? 0;
				expect(pid).toBeGreaterThan(0);
				if (how === "stop()") await within(client.stop(), 5000, "stop");
				else await expect(client.getState()).rejects.toThrow("omp exited (code 3)");
				await within(exited.promise, 5000, "exit");
				await within(grandchildGone, 5000, "grandchild end");
				expect(existsSync(`/proc/${pid}/cmdline`) && Bun.file(`/proc/${pid}/stat`).size > 0).toBe(false);
			}, 20_000);
		}
	});

	describe("stop() kill waves", () => {
		/** The peer's child with a pid no process group can ever have (above the kernel's pid_max). */
		const goneGroupSpawn =
			(peer: FakeOmpPeer) => (argv: string[], options: { cwd: string; env: Record<string, string> }) => ({
				...peer.spawn(argv, options),
				pid: 4_194_305,
			});

		test("stop() skips the post-exit SIGKILL when the process group is already gone", async () => {
			const peer = new FakeOmpPeer();
			const client = clientOf(peer, { spawn: goneGroupSpawn(peer) });
			await client.start();
			await client.stop();
			expect(peer.signals).toEqual(["SIGTERM"]);
		});

		test("stop() never signals the group of a protected pid (this process's own)", async () => {
			const kill = spyOn(process, "kill").mockImplementation(() => true);
			try {
				const peer = new FakeOmpPeer();
				const spawn: typeof peer.spawn = (argv, options) => ({ ...peer.spawn(argv, options), pid: process.pid });
				const client = clientOf(peer, { spawn });
				await client.start();
				await client.stop();
				expect(peer.signals).toEqual(["SIGTERM"]);
				expect(kill.mock.calls).toEqual([]);
			} finally {
				kill.mockRestore();
			}
		});

		test("stop() called again by a tool it aborts leaves no SIGKILL timer behind", async () => {
			const terminationGraceMs = 123_456;
			const armed = new Set<unknown>();
			const { setTimeout: set, clearTimeout: clear } = globalThis;
			const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
				const timer = set(run, ms);
				if (ms === terminationGraceMs) armed.add(timer);
				return timer;
			}) as typeof setTimeout);
			const clears = spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
				armed.delete(timer);
				clear(timer as Timer);
			});
			try {
				const peer = new FakeOmpPeer();
				const client = clientOf(peer, { terminationGraceMs, spawn: goneGroupSpawn(peer) });
				await client.start();
				const running = Promise.withResolvers<void>();
				const execute = (_args: unknown, { signal }: { signal: AbortSignal }): Promise<string> => {
					signal.addEventListener("abort", () => void client.stop());
					running.resolve();
					return new Promise(() => {});
				};
				await client.registerHostTools([{ name: "q", description: "q", parameters: { type: "object" }, execute }]);
				peer.push({ type: "host_tool_call", id: "h1", toolCallId: "t1", toolName: "q", arguments: {} });
				await running.promise;
				await client.stop();
				expect(peer.signals).toEqual(["SIGTERM", "SIGTERM"]);
				expect(armed.size).toBe(0);
			} finally {
				timers.mockRestore();
				clears.mockRestore();
				for (const timer of armed) clear(timer as Timer);
			}
		});

		test("stop() clears the SIGKILL timer #onExit armed when the child died on its own", async () => {
			const peer = new FakeOmpPeer();
			const client = clientOf(peer, { terminationGraceMs: 20, spawn: goneGroupSpawn(peer) });
			await client.start();
			peer.exit(3);
			await Promise.resolve(); // let #onExit run and arm its SIGKILL timer
			await client.stop();
			// sleep-ok: proving a cleared timer never fires requires waiting past its 20ms deadline
			await Bun.sleep(100);
			expect(peer.signals).toEqual(["SIGTERM", "SIGTERM"]);
		});
	});

	describe("stderr tail cuts keep whole surrogate pairs", () => {
		const lone = (text: string): boolean => {
			for (let i = 0; i < text.length; i++) {
				const c = text.charCodeAt(i);
				if (
					c >= 0xdc00 &&
					c <= 0xdfff &&
					!(i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff)
				)
					return true;
				if (
					c >= 0xd800 &&
					c <= 0xdbff &&
					!(i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)
				)
					return true;
			}
			return false;
		};

		test("the rolling 64 KiB tail drops an orphaned low half at the window edge", async () => {
			const dir = join(root, `tail-${dirCounter++}`);
			mkdirSync(dir);
			const script = join(dir, "emit.js");
			writeFileSync(
				script,
				'process.stderr.write("A".repeat(999) + "\\uD83D\\uDE00" + " ".repeat(65535), () => process.exit(1));\n',
			);
			const child = spawnProcessGroup([process.execPath, script], { cwd: dir, env: { PATH: "/usr/bin:/bin" } });
			await child.exited;
			const tail = child.stderr();
			expect(tail.length).toBeLessThanOrEqual(64 * 1024);
			expect(lone(tail)).toBe(false);
			// a leading space: the cut also drops the token run at its edge, which a run of letters would be entirely
			expect(tail.startsWith(" ")).toBe(true);
		});

		test("the rolling tail stays pair-aligned as the window evicts across chunk appends", async () => {
			const dir = join(root, `tail-evict-${dirCounter++}`);
			mkdirSync(dir);
			const script = join(dir, "emit.js");
			// Four writes: after the third the window starts on the HIGH half (pair intact); the fourth write
			// evicts that half, leaving the LOW half orphaned at the edge until the guard drops it.
			writeFileSync(
				script,
				'const w = (s, cb) => process.stderr.write(s, cb);\nw("A".repeat(999), () => w("\\uD83D\\uDE00", () => w(" ".repeat(65534), () => w(" ", () => process.exit(1)))));\n',
			);
			const child = spawnProcessGroup([process.execPath, script], { cwd: dir, env: { PATH: "/usr/bin:/bin" } });
			await child.exited;
			const tail = child.stderr();
			expect(tail.length).toBeLessThanOrEqual(64 * 1024);
			expect(lone(tail)).toBe(false);
			// a leading space: the cut also drops the token run at its edge, which a run of letters would be entirely
			expect(tail.startsWith(" ")).toBe(true);
		});

		test("the exit message's 2000-char cut drops an orphaned low half but keeps an aligned pair", async () => {
			const run = async (stderr: string): Promise<string> => {
				const child = {
					pid: 999999,
					stdout: new ReadableStream<Uint8Array>({ start() {} }),
					write() {},
					stderr: () => stderr,
					exited: Promise.resolve(1),
					signal() {},
				};
				const client = new OmpRpcClient({
					executable: "omp",
					args: [],
					cwd: root,
					env: {},
					spawn: () => child as RpcChild,
				});
				await expect(client.start()).rejects.toThrow();
				const message = await client.steer("ping").then(
					() => "",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				);
				await client.stop();
				return message;
			};
			const split = await run(`${"A".repeat(1998)}😀${"B".repeat(1999)}`);
			expect(lone(split)).toBe(false);
			expect(split).not.toContain("😀");
			const aligned = await run(`${"A".repeat(1997)}😀${"B".repeat(1998)}`);
			expect(lone(aligned)).toBe(false);
			expect(aligned).toContain("😀");
		});
	});

	describe("ensureSessionOnDisk", () => {
		test("materializes an unpersisted fresh session via new_session, restores reset model/thinking/fast, and runs once", async () => {
			const peer = new FakeOmpPeer();
			const dir = join(root, `fresh-disk-${dirCounter++}`);
			mkdirSync(dir, { recursive: true });
			const persistedFile = join(dir, "persisted.jsonl");
			let state = {
				sessionId: "s-fresh",
				sessionFile: join(dir, "unpersisted.jsonl"),
				isStreaming: false,
				isCompacting: false,
				isSettled: true,
				queuedMessageCount: 0,
				messageCount: 0,
				model: { provider: "fake", id: "beta" },
				thinkingLevel: "high",
				configuredThinkingLevel: "auto",
				fastModeEnabled: true,
			};
			peer.replies.set("open_session", () => ({ data: { cancelled: false, resumed: false, sessionId: "s-fresh" } }));
			peer.replies.set("get_state", () => ({ data: state }));
			peer.replies.set("new_session", () => {
				writeFileSync(persistedFile, '{"type":"session"}\n');
				// Simulate an omp reset of model, thinking, and fast mode across new_session.
				state = {
					...state,
					sessionId: "s-persisted",
					sessionFile: persistedFile,
					model: { provider: "fake", id: "alpha" },
					thinkingLevel: "medium",
					configuredThinkingLevel: "medium",
					fastModeEnabled: false,
				};
				return { data: { cancelled: false } };
			});
			peer.replies.set("set_model", (cmd) => {
				state = { ...state, model: { provider: String(cmd.provider), id: String(cmd.modelId) } };
				return { data: { provider: cmd.provider, id: cmd.modelId } };
			});
			peer.replies.set("set_thinking_level", (cmd) => {
				state = { ...state, thinkingLevel: String(cmd.level), configuredThinkingLevel: String(cmd.level) };
				return { data: {} };
			});
			peer.replies.set("set_fast_mode", (cmd) => {
				state = { ...state, fastModeEnabled: Boolean(cmd.enabled) };
				return { data: { enabled: Boolean(cmd.enabled), active: Boolean(cmd.enabled) } };
			});

			const driver = await startedDriver(peer);
			try {
				expect(await driver.openSession()).toEqual({ resumed: false, sessionId: "s-fresh" });
				expect(await driver.ensureSessionOnDisk()).toBe(persistedFile);
				expect(await driver.ensureSessionOnDisk()).toBeUndefined();
				expect(peer.commands.filter((c) => c.type === "new_session")).toHaveLength(1);
				expect(peer.commands.filter((c) => c.type === "set_model")).toMatchObject([
					{ provider: "fake", modelId: "beta" },
				]);
				expect(peer.commands.filter((c) => c.type === "set_thinking_level")).toMatchObject([{ level: "auto" }]);
				expect(peer.commands.filter((c) => c.type === "set_fast_mode")).toMatchObject([{ enabled: true }]);
			} finally {
				await driver.stop();
			}
		});

		test("a cancelled or failed switch_session keeps the fresh flag so ensureSessionOnDisk still persists", async () => {
			for (const switchReply of [
				() => ({ data: { cancelled: true } }),
				() => ({ error: "switch_session refused" }),
			] as const) {
				const peer = new FakeOmpPeer();
				const dir = join(root, `switch-keeps-fresh-${dirCounter++}`);
				mkdirSync(dir, { recursive: true });
				const unpersisted = join(dir, "unpersisted.jsonl");
				const persistedFile = join(dir, "persisted.jsonl");
				let state = {
					sessionId: "s-fresh",
					sessionFile: unpersisted,
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					queuedMessageCount: 0,
					messageCount: 0,
				};
				peer.replies.set("open_session", () => ({ data: { cancelled: false, resumed: false, sessionId: "s-fresh" } }));
				peer.replies.set("get_state", () => ({ data: state }));
				peer.replies.set("switch_session", switchReply);
				peer.replies.set("new_session", () => {
					writeFileSync(persistedFile, '{"type":"session"}\n');
					state = { ...state, sessionId: "s-persisted", sessionFile: persistedFile };
					return { data: { cancelled: false } };
				});
				const driver = await startedDriver(peer);
				try {
					expect(await driver.openSession()).toEqual({ resumed: false, sessionId: "s-fresh" });
					const switchResult = await driver.switchSession(join(dir, "expected.jsonl")).catch((error: unknown) => error);
					if (switchResult instanceof Error) expect(switchResult.message).toContain("switch_session refused");
					else expect(switchResult).toEqual({ cancelled: true });
					expect(await driver.ensureSessionOnDisk()).toBe(persistedFile);
					expect(peer.commands.filter((c) => c.type === "new_session")).toHaveLength(1);
				} finally {
					await driver.stop();
				}
			}
		});

		test("skips new_session when resumed or when the session file already exists on disk", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("open_session", () => ({ data: { cancelled: false, resumed: true, sessionId: "s-resumed" } }));
			const driver = await startedDriver(peer);
			try {
				await driver.openSession();
				expect(await driver.ensureSessionOnDisk()).toBeUndefined();
				expect(peer.commands.filter((c) => c.type === "new_session")).toHaveLength(0);
			} finally {
				await driver.stop();
			}

			const peer2 = new FakeOmpPeer();
			const dir = join(root, `already-disk-${dirCounter++}`);
			mkdirSync(dir, { recursive: true });
			const existing = join(dir, "existing.jsonl");
			writeFileSync(existing, '{"type":"session"}\n');
			peer2.replies.set("open_session", () => ({
				data: { cancelled: false, resumed: false, sessionId: "s-existing" },
			}));
			peer2.replies.set("get_state", () => ({
				data: {
					sessionId: "s-existing",
					sessionFile: existing,
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					queuedMessageCount: 0,
					messageCount: 0,
				},
			}));
			const driver2 = await startedDriver(peer2);
			try {
				await driver2.openSession();
				expect(await driver2.ensureSessionOnDisk()).toBe(existing);
				expect(peer2.commands.filter((c) => c.type === "new_session")).toHaveLength(0);
			} finally {
				await driver2.stop();
			}
		});
	});

	describe("todo_updated, loop_updated, and goal/loop state", () => {
		test("OmpRpcClient delivers todo_updated and loop_updated to onSessionEvent", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			const events: unknown[] = [];
			client.onSessionEvent((event) => events.push(event));
			try {
				peer.push({ type: "todo_updated", phases: [{ name: "p1", tasks: [{ content: "a", status: "pending" }] }] });
				peer.push({ type: "loop_updated", loop: { state: "running" } });
				await until(() => events.length === 2, "todo_updated and loop_updated");
				expect(events).toEqual([
					{ type: "todo_updated", phases: [{ name: "p1", tasks: [{ content: "a", status: "pending" }] }] },
					{ type: "loop_updated", loop: { state: "running" } },
				]);
			} finally {
				await client.stop();
			}
		});

		test("RpcOmpDriver forwards todo_updated and bumps idleVersion on loop_updated", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_state", () => ({
				data: {
					sessionId: "s-live",
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					queuedMessageCount: 0,
					messageCount: 0,
				},
			}));
			const driver = await startedDriver(peer);
			const events: unknown[] = [];
			driver.onEvent((event) => events.push(event));
			try {
				const v0 = (await driver.state()).idleVersion ?? -1;
				peer.push({ type: "todo_updated", phases: [] });
				await until(() => events.length === 1, "forwarded todo_updated");
				expect((await driver.state()).idleVersion).toBe(v0);
				peer.push({ type: "loop_updated", loop: { state: "running" } });
				peer.push({ type: "todo_updated", phases: [] });
				await until(() => events.length === 2, "todo_updated after loop_updated");
				expect((await driver.state()).idleVersion).toBe(v0 + 1);
			} finally {
				await driver.stop();
			}
		});

		test("IdleVersion increments on loop_updated but not on todo_updated", () => {
			const idle = new IdleVersion();
			idle.note({ type: "todo_updated", phases: [] });
			expect(idle.value).toBe(0);
			idle.note({ type: "loop_updated", loop: { state: "running" } });
			expect(idle.value).toBe(1);
		});

		test("stateOf normalizes goal and loop fields and omits disabled/null/malformed values", () => {
			const base = {
				sessionId: "s-1",
				isStreaming: false,
				isCompacting: false,
				isSettled: true,
				queuedMessageCount: 0,
				messageCount: 0,
			};
			expect(
				stateOf({
					...base,
					goal: { enabled: true, mode: "exiting", goal: { status: "active", objective: "  finish tests  " } },
					loop: {
						state: "running",
						limit: { kind: "iterations", initial: 5, remaining: 2 },
						condition: { command: "bun test", until: true },
					},
				}),
			).toMatchObject({
				goal: { status: "active", mode: "exiting", objective: "finish tests" },
				loop: {
					state: "running",
					limit: { kind: "iterations", initial: 5, remaining: 2 },
					condition: { command: "bun test", until: true },
				},
			});
			expect(
				stateOf({
					...base,
					loop: { state: "paused", limit: { kind: "duration", durationMs: 60_000, deadlineMs: 123_456 } },
				}),
			).toMatchObject({
				loop: { state: "paused", limit: { kind: "duration", durationMs: 60_000, deadlineMs: 123_456 } },
			});
			expect(stateOf({ ...base, loop: { state: "waiting" } })).toMatchObject({ loop: { state: "waiting" } });
			const cleared = stateOf({
				...base,
				goal: { enabled: false, mode: "active", goal: { status: "active", objective: "old" } },
				loop: null,
			});
			expect(cleared.goal).toBeUndefined();
			expect(cleared.loop).toBeUndefined();
			const nulled = stateOf({ ...base, goal: null, loop: { state: "invalid" } });
			expect(nulled.goal).toBeUndefined();
			expect(nulled.loop).toBeUndefined();
		});
	});

	describe("omp 19.9.2 get_entries paging, advisor_reviewing_changed, and paused_changed", () => {
		test("OmpRpcClient.getEntries forwards optional before/limit and omits them when absent", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			try {
				await client.getEntries("e1");
				await client.getEntries("e1", { before: "e5", limit: 10 });
				const calls = peer.commands.filter((c) => c.type === "get_entries");
				expect(calls).toHaveLength(2);
				expect("before" in (calls[0] ?? {})).toBe(false);
				expect("limit" in (calls[0] ?? {})).toBe(false);
				expect(calls[0]).toMatchObject({ type: "get_entries", since: "e1" });
				expect(calls[1]).toMatchObject({ type: "get_entries", since: "e1", before: "e5", limit: 10 });
			} finally {
				await client.stop();
			}
		});

		test("RpcOmpDriver.leafId bounds get_entries with limit:1 across cold, warm, and unknown_since reads", async () => {
			const peer = new FakeOmpPeer();
			let step = 0;
			peer.replies.set("get_entries", (command) => {
				step += 1;
				if (step === 1) return { data: { entries: [{ id: "e1", type: "message" }], leafId: "e1" } };
				if (step === 2) return { data: { entries: [{ id: "e2", type: "message" }], leafId: "e2" } };
				if (step === 3) {
					expect(command.since).toBe("e2");
					return { error: "Unknown entries cursor: e2", code: "unknown_since" };
				}
				return { data: { entries: [{ id: "x1", type: "message" }], leafId: "x1" } };
			});
			const driver = await startedDriver(peer);
			try {
				expect(await driver.leafId()).toBe("e1");
				expect(await driver.leafId()).toBe("e2");
				expect(await driver.leafId()).toBe("x1");
				await driver.entriesSince("e1");
				const calls = peer.commands.filter((c) => c.type === "get_entries");
				expect(calls).toHaveLength(5);
				expect("since" in (calls[0] ?? {})).toBe(false);
				expect(calls[0]).toMatchObject({ limit: 1 });
				expect(calls[1]).toMatchObject({ since: "e1", limit: 1 });
				expect(calls[2]).toMatchObject({ since: "e2", limit: 1 });
				expect("since" in (calls[3] ?? {})).toBe(false);
				expect(calls[3]).toMatchObject({ limit: 1 });
				expect(calls[4]).toMatchObject({ since: "e1" });
				expect("limit" in (calls[4] ?? {})).toBe(false);
				expect("before" in (calls[4] ?? {})).toBe(false);
			} finally {
				await driver.stop();
			}
		});

		test("OmpRpcClient delivers advisor_reviewing_changed and paused_changed to onSessionEvent", async () => {
			const peer = new FakeOmpPeer();
			const client = await startedClient(peer);
			const events: unknown[] = [];
			client.onSessionEvent((event) => events.push(event));
			try {
				peer.push({ type: "advisor_reviewing_changed", name: "security", reviewing: true });
				peer.push({ type: "paused_changed", paused: true });
				await until(() => events.length === 2, "advisor_reviewing_changed and paused_changed");
				expect(events).toEqual([
					{ type: "advisor_reviewing_changed", name: "security", reviewing: true },
					{ type: "paused_changed", paused: true },
				]);
			} finally {
				await client.stop();
			}
		});

		test("RpcOmpDriver and IdleVersion bump idleVersion on advisor_reviewing_changed and paused_changed", async () => {
			const idle = new IdleVersion();
			idle.note({ type: "advisor_reviewing_changed", name: "critic", reviewing: true });
			expect(idle.value).toBe(1);
			idle.note({ type: "paused_changed", paused: true });
			expect(idle.value).toBe(2);

			const peer = new FakeOmpPeer();
			peer.replies.set("get_state", () => ({
				data: {
					sessionId: "s-1992",
					isStreaming: false,
					isCompacting: false,
					isSettled: true,
					queuedMessageCount: 0,
					messageCount: 0,
				},
			}));
			const driver = await startedDriver(peer);
			const events: unknown[] = [];
			driver.onEvent((event) => events.push(event));
			try {
				const v0 = (await driver.state()).idleVersion ?? -1;
				peer.push({ type: "advisor_reviewing_changed", name: "critic", reviewing: true });
				peer.push({ type: "todo_updated", phases: [] });
				await until(() => events.length === 1, "todo_updated after advisor_reviewing_changed");
				expect((await driver.state()).idleVersion).toBe(v0 + 1);

				peer.push({ type: "paused_changed", paused: true });
				peer.push({ type: "todo_updated", phases: [] });
				await until(() => events.length === 2, "todo_updated after paused_changed");
				expect((await driver.state()).idleVersion).toBe(v0 + 2);
			} finally {
				await driver.stop();
			}
		});
	});
});
