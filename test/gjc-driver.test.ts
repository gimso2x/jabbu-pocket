import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHostMcpServer } from "../src/daemon/host-mcp-server";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { GjcBroker, type GjcCliRunner, type GjcMcpServer, type GjcRelayProcess } from "../src/omp/gjc-broker";
import { GjcError } from "../src/omp/gjc-contract";
import { GjcDriver, gjcModelIdOf } from "../src/omp/gjc-driver";
import type { HostToolDef } from "../src/safety/host-tools";

const silentLog = createLogger({ clock: { now: () => 0 }, redact: (s) => s, sink: () => {} });

/** A relay the test drives: records what the driver writes, answers hello and (optionally) every request. */
class FakeRelay implements GjcRelayProcess {
	readonly written: Array<Record<string, unknown>> = [];
	killed = false;
	autoReply = true;
	#line: ((line: string) => void) | undefined;
	#exit: ((code: number | null) => void) | undefined;
	#nextWrite: ReturnType<typeof Promise.withResolvers<Record<string, unknown>>> | undefined;

	/** Resolves with the next request frame the driver writes (the hello goes by first). */
	waitWrite(): Promise<Record<string, unknown>> {
		this.#nextWrite = Promise.withResolvers<Record<string, unknown>>();
		return this.#nextWrite.promise;
	}

	write(line: string): void {
		const frame = JSON.parse(line) as Record<string, unknown>;
		this.written.push(frame);
		if (typeof frame.id === "string") {
			this.#nextWrite?.resolve(frame);
			this.#nextWrite = undefined;
		}
		if (frame.type === "hello") this.push({ type: "hello", connectionId: "conn-1" });
		else if (this.autoReply && typeof frame.id === "string")
			this.push({
				type: "control_response",
				id: frame.id,
				ok: true,
				result: { commandId: "cmd-1", turnId: "turn-1", accepted: true },
			});
	}
	onLine(listener: (line: string) => void): void {
		this.#line = listener;
	}
	onExit(listener: (code: number | null) => void): void {
		this.#exit = listener;
	}
	kill(): void {
		this.killed = true;
	}
	push(frame: Record<string, unknown>): void {
		this.#line?.(JSON.stringify(frame));
	}
	die(code: number): void {
		this.#exit?.(code);
	}
	ops(): string[] {
		return this.written.flatMap((frame) => (typeof frame.operation === "string" ? [frame.operation] : []));
	}
	inputs(op: string): Array<Record<string, unknown>> {
		return this.written
			.filter((frame) => frame.operation === op)
			.map((frame) => frame.input as Record<string, unknown>);
	}
}

interface Created {
	idempotencyKey: string;
	modelId?: string;
	mcpServers?: readonly GjcMcpServer[];
}

interface FakeBroker {
	creates: Created[];
	terminated: string[];
	relay: FakeRelay;
	createSession(input: Created): Promise<{ sessionId: string }>;
	spawnRelay(): FakeRelay;
	terminateHost(sessionId: string): Promise<"terminated" | "already_gone" | "refused">;
}

function fakeBroker(createFailures: string[] = []): FakeBroker {
	const failures = [...createFailures];
	const relay = new FakeRelay();
	const broker: FakeBroker = {
		creates: [],
		terminated: [],
		relay,
		async createSession(input) {
			broker.creates.push(input);
			const code = failures.shift();
			if (code !== undefined) throw new GjcError(`create failed: ${code}`, code);
			return { sessionId: `sess-${broker.creates.length}` };
		},
		spawnRelay: () => relay,
		async terminateHost(sessionId) {
			broker.terminated.push(sessionId);
			return "terminated";
		},
	};
	return broker;
}

const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "gjc-driver-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const optionsOf = (broker: FakeBroker, extra: Partial<ConstructorParameters<typeof GjcDriver>[0]> = {}) => {
	const sessionDir = tmp();
	return { broker, originKey: "discord:dm:1", cwd: tmp(), sessionDir, ...extra };
};
const driverOf = (broker: FakeBroker, extra: Partial<ConstructorParameters<typeof GjcDriver>[0]> = {}) =>
	new GjcDriver(optionsOf(broker, extra));
const epochs = (broker: FakeBroker) => broker.creates.map((c) => c.idempotencyKey.slice(-3));
const nextFinal = (driver: GjcDriver): Promise<OmpFinal> =>
	new Promise((resolve) => {
		const off = driver.onFinal((final) => {
			off();
			resolve(final);
		});
	});
const ids = { commandId: "cmd-1", turnId: "turn-1" };

describe("GjcDriver session binding", () => {
	test("a first start creates the epoch-0 session under a key hashed from the origin", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		expect(broker.creates[0]?.idempotencyKey).toMatch(/^jabbu-[0-9a-f]{16}-e0$/);
		expect((await driver.state()).sessionId).toBe("sess-1");
	});

	test("a condemned idempotency key rebinds to the next epoch exactly once", async () => {
		const broker = fakeBroker(["idempotency_conflict"]);
		await driverOf(broker).start();
		expect(epochs(broker)).toEqual(["-e0", "-e1"]);
	});

	test("a second rebindable failure is returned, not retried again", async () => {
		const broker = fakeBroker(["spawn_failed", "spawn_failed", "spawn_failed"]);
		await expect(driverOf(broker).start()).rejects.toMatchObject({ code: "spawn_failed" });
		expect(broker.creates).toHaveLength(2);
	});

	test("a non-rebindable failure is not retried", async () => {
		const broker = fakeBroker(["operation_failed"]);
		await expect(driverOf(broker).start()).rejects.toMatchObject({ code: "operation_failed" });
		expect(broker.creates).toHaveLength(1);
	});

	test("the next start ends the previous session's host, creates the next one and seeds its first prompt", async () => {
		const broker = fakeBroker();
		const options = optionsOf(broker, { rotationContext: () => "회전 요약: 앞서 정리된 문맥" });
		const first = new GjcDriver(options);
		await first.start();
		await first.stop();
		expect(broker.terminated).toEqual(["sess-1"]);
		const second = new GjcDriver(options);
		await second.start();
		expect(epochs(broker)).toEqual(["-e0", "-e1"]);
		await second.prompt("hello");
		broker.relay.push({ type: "agent_end", ...ids });
		await second.prompt("again");
		const sent = broker.relay.inputs("turn.prompt").map((input) => input.text as string);
		expect(sent[0]).toContain("회전 요약: 앞서 정리된 문맥");
		expect(sent[0]?.endsWith("hello")).toBe(true);
		expect(sent[1]).toBe("again");
	});

	test("an origin's first session carries no rotation context even when one is available", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { rotationContext: () => "회전 요약" });
		await driver.start();
		await driver.prompt("hello");
		expect(broker.relay.inputs("turn.prompt")[0]?.text).toBe("hello");
	});

	test("/new binds a fresh session without history or rotation context", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { rotationContext: () => "회전 요약" });
		await driver.start();
		await driver.newSession();
		expect(epochs(broker)).toEqual(["-e0", "-e1"]);
		expect(broker.terminated).toEqual(["sess-1"]);
		await driver.prompt("fresh");
		expect(broker.relay.inputs("turn.prompt")[0]?.text).toBe("fresh");
	});

	test("open and switch never report a resumed session", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		expect(await driver.openSession()).toEqual({ resumed: false, sessionId: "sess-1" });
		expect(await driver.switchSession("sess-9")).toEqual({ cancelled: false, resumed: false });
		expect(broker.creates).toHaveLength(1);
	});
});

describe("GjcDriver turns", () => {
	test("a mirrored lifecycle frame is delivered once and the final carries the last assistant text", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		const events: OmpEvent[] = [];
		driver.onEvent((event) => events.push(event));
		const opRef = await driver.prompt("hello");
		const done = nextFinal(driver);
		broker.relay.push({ type: "agent_start", ...ids });
		broker.relay.push({ type: "event", kind: "agent_start", payload: {}, generation: 1, seq: 1, ...ids });
		broker.relay.push({
			type: "event",
			kind: "message_end",
			payload: { event: { message: { role: "assistant", content: [{ type: "text", text: "hi" }] } } },
			...ids,
		});
		broker.relay.push({ type: "agent_end", ...ids });
		broker.relay.push({ type: "event", kind: "agent_end", payload: {}, ...ids });
		expect(await done).toMatchObject({ opRef, status: "completed", text: "hi" });
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
		expect(events.filter((event) => event.type === "message_end")).toHaveLength(1);
		expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
	});

	test("the host's echo of the prompt and its context rows are not delivered as events", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		const events: OmpEvent[] = [];
		driver.onEvent((event) => events.push(event));
		await driver.prompt("hello");
		broker.relay.push({
			type: "event",
			kind: "message_end",
			payload: { event: { message: { role: "user", content: [] } } },
			...ids,
		});
		broker.relay.push({
			type: "event",
			kind: "message_end",
			payload: { event: { message: { role: "custom", content: [] } } },
			...ids,
		});
		expect(events).toEqual([]);
		expect((await driver.entriesSince()).entries.map((entry) => entry.message?.role)).toEqual(["user"]);
	});

	test("a frame of another turn is dropped", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		await driver.prompt("hello");
		const events: OmpEvent[] = [];
		driver.onEvent((event) => events.push(event));
		broker.relay.push({ type: "agent_start", commandId: "other", turnId: "other" });
		expect(events).toHaveLength(0);
	});

	test("a failed turn reports the provider's own error rather than the host's generic one", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		await driver.prompt("hello");
		const done = nextFinal(driver);
		broker.relay.push({
			type: "event",
			kind: "message_end",
			payload: {
				event: { message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400 unknown model" } },
			},
			...ids,
		});
		broker.relay.push({ type: "agent_failed", error: { code: "agent_error", message: "Agent run failed" }, ...ids });
		expect(await done).toMatchObject({ status: "error", text: "", error: "400 unknown model" });
	});

	test("steer goes to the relay at once as turn.steer", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		await driver.prompt("go");
		await driver.steer("also this");
		expect(broker.relay.ops()).toEqual(["turn.prompt", "turn.steer"]);
		expect(broker.relay.inputs("turn.steer")[0]).toMatchObject({ text: "also this" });
	});

	test("abort sends an empty turn.abort and settles aborted once the grace passes without an answer", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { abortGraceMs: 10 });
		await driver.start();
		await driver.prompt("go");
		broker.relay.autoReply = false;
		const done = nextFinal(driver);
		await driver.abort();
		expect(await done).toMatchObject({ status: "aborted" });
		expect(broker.relay.inputs("turn.abort")).toEqual([{}]);
		expect((await driver.state()).idle).toBe(true);
	});

	test("the relay dying mid-turn ends the turn as an error and reports an unexpected exit", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		await driver.prompt("go");
		const exits: Array<{ expected: boolean }> = [];
		driver.onExit((info) => exits.push(info));
		const done = nextFinal(driver);
		broker.relay.die(1);
		expect(await done).toMatchObject({ status: "error" });
		expect(exits).toEqual([expect.objectContaining({ expected: false })]);
	});

	test("a session's first prompt carries the system preamble before its text, later ones do not", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { systemPrompt: "FLOORS" });
		await driver.start();
		await driver.prompt("one");
		broker.relay.push({ type: "agent_end", ...ids });
		await driver.prompt("two");
		expect(broker.relay.inputs("turn.prompt").map((input) => input.text)).toEqual(["FLOORS\n\none", "two"]);
	});
});

describe("GjcDriver model", () => {
	test("gjc/<provider>/<id> is the model id; any other prefix is not a gjc model", () => {
		expect(gjcModelIdOf("gjc/gimso2xproxy/deepseek")).toBe("gimso2xproxy/deepseek");
		expect(gjcModelIdOf("openrouter/x")).toBeUndefined();
		expect(gjcModelIdOf("gjc/")).toBeUndefined();
		expect(gjcModelIdOf(undefined)).toBeUndefined();
	});

	test("setModel runs model.set with provider/id and reports it as gjc/provider/id", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		expect(await driver.setModel("gjc/a/b")).toBe("gjc/a/b");
		expect(broker.relay.inputs("model.set")).toEqual([{ id: "a/b" }]);
		expect(await driver.availableModels()).toEqual(["gjc/a/b"]);
	});

	test("a model gjc rejects is reported as not found", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		broker.relay.autoReply = false;
		const written = broker.relay.waitWrite();
		const pending = driver.setModel("gjc/a/b");
		broker.relay.push({
			type: "control_response",
			id: (await written).id,
			ok: false,
			error: { code: "invalid_input", message: "Model a/b was not found." },
		});
		await expect(pending).rejects.toThrow("Model not found: gjc/a/b");
		await expect(driver.setModel("omp/a/b")).rejects.toThrow("Model not found: omp/a/b");
	});
});

describe("GjcDriver stop and host tools", () => {
	test("stop ends this session's host and revokes the token; a second stop changes nothing", async () => {
		const broker = fakeBroker();
		let revoked = 0;
		const driver = driverOf(broker, { onStop: () => revoked++ });
		await driver.start();
		await driver.stop();
		await driver.stop();
		expect(broker.terminated).toEqual(["sess-1", "sess-1"]);
		expect(revoked).toBe(2);
	});

	test("the MCP endpoint reaches session.create as gjc's mcpServers; the real server serves it until stop revokes it", async () => {
		const server = startHostMcpServer(silentLog);
		try {
			const tool: HostToolDef = {
				name: "jabbu_ping",
				label: "ping",
				description: "ping",
				parameters: { type: "object", properties: {}, additionalProperties: false },
				execute: async () => "pong",
			};
			const reg = server.register("discord:dm:1", [tool]);
			const broker = fakeBroker();
			const driver = driverOf(broker, { mcpServers: [mcpOf(reg.descriptor)], onStop: () => reg.revoke() });
			await driver.start();
			const sent = broker.creates[0]?.mcpServers?.[0];
			const call = (method: string) =>
				fetch(sent?.url ?? "", {
					method: "POST",
					headers: { "content-type": "application/json", ...(sent?.headers ?? {}) },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method,
						params: method === "tools/call" ? { name: "jabbu_ping", arguments: {} } : {},
					}),
				});
			expect(sent).toMatchObject({ type: "http", name: reg.descriptor.name, url: reg.descriptor.url });
			expect(JSON.stringify(await (await call("tools/list")).json())).toContain("jabbu_ping");
			expect(JSON.stringify(await (await call("tools/call")).json())).toContain("pong");
			await driver.stop();
			expect((await call("tools/list")).status).toBe(401);
		} finally {
			await server.stop();
		}
	});
});
function mcpOf(descriptor: {
	type: "http";
	name: string;
	url: string;
	headers: ReadonlyArray<{ name: string; value: string }>;
}): GjcMcpServer {
	return {
		type: "http",
		name: descriptor.name,
		url: descriptor.url,
		headers: Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value])),
	};
}

describe("GjcBroker", () => {
	test("child env drops JABBU_*, GAJAEWAY_HOME and SLACK_*, and injects the agent dir", async () => {
		process.env.JABBU_TEST_SECRET = "x";
		process.env.GAJAEWAY_HOME = "/tmp/gw";
		process.env.SLACK_TOKEN = "s";
		const seen: Array<Record<string, string>> = [];
		const cli: GjcCliRunner = async (_argv, options) => {
			seen.push(options.env);
			return { code: 0, stdout: "gjc/0.17.5\n", stderr: "" };
		};
		try {
			const broker = new GjcBroker({ cwd: tmpdir(), agentDir: "/tmp/agent", cli });
			expect(await broker.checkVersion()).toEqual({ version: "0.17.5", supported: true });
		} finally {
			delete process.env.JABBU_TEST_SECRET;
			delete process.env.GAJAEWAY_HOME;
			delete process.env.SLACK_TOKEN;
		}
		const env = seen[0] ?? {};
		expect(Object.keys(env).filter((key) => /^(JABBU_|SLACK_|GAJAEWAY_HOME)/.test(key))).toEqual([]);
		expect(env.GJC_CODING_AGENT_DIR).toBe("/tmp/agent");
	});

	test("session.create sends its body on stdin, MCP servers and model included", async () => {
		const calls: Array<{ argv: readonly string[]; stdin?: string }> = [];
		const cli: GjcCliRunner = async (argv, options) => {
			calls.push({ argv, stdin: options.stdin });
			return { code: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "s1" } }), stderr: "" };
		};
		const mcpServers: GjcMcpServer[] = [
			{ type: "http", name: "jabbu-host-tools", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } },
		];
		const broker = new GjcBroker({ cwd: tmpdir(), cli });
		expect(await broker.createSession({ idempotencyKey: "k", cwd: "/w", modelId: "p/m", mcpServers })).toEqual({
			sessionId: "s1",
		});
		const call = calls[0] ?? { argv: [], stdin: "" };
		expect(call.argv.slice(-1)).toEqual(["--json-input-stdin"]);
		expect(call.argv.join(" ")).not.toContain("Bearer");
		expect(JSON.parse(call.stdin ?? "{}")).toMatchObject({ cwd: "/w", modelId: "p/m", mcpServers });
		await broker.createSession({ idempotencyKey: "k2", cwd: "/w" });
		expect(JSON.parse(calls[1]?.stdin ?? "{}")).toEqual({ cwd: "/w", readinessTimeoutMs: 55000 });
	});

	test("models() reads the selected column of `gjc models`, and gives up on an unknown table", async () => {
		const table =
			"Canonical models\ncanonical  selected  variants  context  max-out\nfoo  bar/foo:free  1  1M  64K\na/b  c/d  2  1M  64K\n";
		const brokerOf = (stdout: string) =>
			new GjcBroker({ cwd: tmpdir(), cli: async () => ({ code: 0, stdout, stderr: "" }) });
		expect(await brokerOf(table).models()).toEqual(["bar/foo:free", "c/d"]);
		expect(await brokerOf("something else entirely").models()).toBeUndefined();
	});

	test("terminateHost signals only a session-host-internal process", async () => {
		const killed: number[] = [];
		const inspect = JSON.stringify({ ok: true, result: { session: { live: true, pid: 4242 } } });
		const make = (command: string) =>
			new GjcBroker({
				cwd: tmpdir(),
				cli: async () => ({ code: 0, stdout: inspect, stderr: "" }),
				readCommand: async () => command,
				kill: (pid) => void killed.push(pid),
			});
		expect(await make("gjc sdk session-host-internal --session s1").terminateHost("s1")).toBe("terminated");
		expect(await make("gjc sdk broker-internal").terminateHost("s1")).toBe("refused");
		expect(await make("gjc sdk daemon-internal session-host-internal").terminateHost("s1")).toBe("refused");
		expect(killed).toEqual([4242]);
	});

	test("an inspect error with a session-gone code means already_gone", async () => {
		const broker = new GjcBroker({
			cwd: tmpdir(),
			cli: async () => ({
				code: 1,
				stdout: JSON.stringify({ ok: false, error: { code: "endpoint_stale", message: "x" } }),
				stderr: "",
			}),
		});
		expect(await broker.inspectSession("s1")).toBeUndefined();
		expect(await broker.terminateHost("s1")).toBe("already_gone");
	});
});

test("a provider error cut that lands inside an emoji drops the whole emoji, not half of it", async () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
	const broker = fakeBroker();
	const driver = driverOf(broker);
	await driver.start();
	await driver.prompt("hello");
	const done = nextFinal(driver);
	broker.relay.push({
		type: "event",
		kind: "message_end",
		payload: {
			event: {
				message: { role: "assistant", content: [], stopReason: "error", errorMessage: `${"x".repeat(399)}😀tail` },
			},
		},
		...ids,
	});
	broker.relay.push({ type: "agent_failed", error: { code: "agent_error", message: "Agent run failed" }, ...ids });
	const final = await done;
	expect(final.status).toBe("error");
	expect((final as { error?: string }).error ?? "").not.toMatch(LONE);
});
