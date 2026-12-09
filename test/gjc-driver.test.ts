import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHostMcpServer } from "../src/daemon/host-mcp-server";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { GjcBinding, type GjcBrokerPort } from "../src/omp/gjc-binding";
import { GjcBroker, type GjcCliRunner, type GjcRelayProcess } from "../src/omp/gjc-broker";
import { GjcError } from "../src/omp/gjc-contract";
import { GjcDriver } from "../src/omp/gjc-driver";
import type { HostToolDef } from "../src/safety/host-tools";

const silentLog = createLogger({ clock: { now: () => 0 }, redact: (s) => s, sink: () => {} });

/** A relay the test drives: records what the driver writes, answers hello and (optionally) every request. */
class FakeRelay implements GjcRelayProcess {
	readonly written: Array<Record<string, unknown>> = [];
	killed = false;
	autoReply = true;
	#line: ((line: string) => void) | undefined;
	#exit: ((code: number | null) => void) | undefined;

	write(line: string): void {
		const frame = JSON.parse(line) as Record<string, unknown>;
		this.written.push(frame);
		if (frame.type === "hello") this.push({ type: "hello", connectionId: "conn-1" });
		else if (this.autoReply && typeof frame.id === "string")
			this.push({
				type: "control_response",
				id: frame.id,
				ok: true,
				result: { receipt: { commandId: "cmd-1", turnId: "turn-1" } },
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
		return this.written.map((frame) => String(frame.operation ?? "")).filter((op) => op !== "");
	}
}

interface FakeBroker extends GjcBrokerPort {
	creates: Array<{ idempotencyKey: string; mcpConfigPath?: string }>;
	terminated: string[];
	relay: FakeRelay;
}

function fakeBroker(createFailures: string[] = []): FakeBroker {
	const failures = [...createFailures];
	const relay = new FakeRelay();
	const broker: FakeBroker = {
		creates: [],
		terminated: [],
		relay,
		async createSession(input) {
			broker.creates.push({ idempotencyKey: input.idempotencyKey, mcpConfigPath: input.mcpConfigPath });
			const code = failures.shift();
			if (code !== undefined) throw new GjcError(`create failed: ${code}`, code);
			return { sessionId: `sess-${broker.creates.length}` };
		},
		async resumeSession() {},
		async inspectSession() {
			return { live: true };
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

function driverOf(broker: FakeBroker, extra: Partial<ConstructorParameters<typeof GjcDriver>[0]> = {}) {
	const sessionDir = tmp();
	return new GjcDriver({ broker, originKey: "discord:dm:1", cwd: tmp(), sessionDir, ...extra });
}

const nextFinal = (driver: GjcDriver): Promise<OmpFinal> =>
	new Promise((resolve) => {
		const off = driver.onFinal((final) => {
			off();
			resolve(final);
		});
	});

describe("GjcDriver session binding", () => {
	test("a condemned idempotency key rebinds to the next epoch exactly once", async () => {
		const broker = fakeBroker(["idempotency_conflict"]);
		const driver = driverOf(broker);
		await driver.start();
		expect(broker.creates.map((c) => c.idempotencyKey.slice(-3))).toEqual(["-e0", "-e1"]);
		expect((await driver.state()).sessionId).toBe("sess-2");
	});

	test("a second rebindable failure is returned, not retried again", async () => {
		const broker = fakeBroker(["spawn_failed", "spawn_failed", "spawn_failed"]);
		const driver = driverOf(broker);
		await expect(driver.start()).rejects.toMatchObject({ code: "spawn_failed" });
		expect(broker.creates).toHaveLength(2);
	});

	test("a non-rebindable failure is not retried", async () => {
		const broker = fakeBroker(["operation_failed"]);
		await expect(driverOf(broker).start()).rejects.toMatchObject({ code: "operation_failed" });
		expect(broker.creates).toHaveLength(1);
	});

	test("a session the broker no longer serves is recreated under the next epoch", async () => {
		const broker = fakeBroker();
		const sessionDir = tmp();
		const options = { broker, originKey: "discord:dm:1", cwd: tmp(), sessionDir };
		await new GjcDriver(options).start();
		broker.inspectSession = async () => undefined;
		const again = new GjcDriver(options);
		await again.start();
		expect(broker.creates.map((c) => c.idempotencyKey.slice(-3))).toEqual(["-e0", "-e1"]);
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
		const ids = { commandId: "cmd-1", turnId: "turn-1" };
		broker.relay.push({ type: "agent_start", ...ids });
		broker.relay.push({ type: "event", kind: "agent_start", payload: {}, generation: 1, seq: 1, ...ids });
		broker.relay.push({
			type: "event",
			kind: "message_end",
			payload: {
				event_type: "message_end",
				event: { message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
			},
			...ids,
		});
		broker.relay.push({ type: "agent_end", ...ids });
		broker.relay.push({ type: "event", kind: "agent_end", payload: {}, ...ids });
		const final = await done;
		expect(final).toMatchObject({ opRef, status: "completed", text: "hi" });
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
		expect(events.filter((event) => event.type === "message_end")).toHaveLength(1);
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

	test("steer goes to the relay at once as turn.steer", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker);
		await driver.start();
		await driver.prompt("go");
		await driver.steer("also this");
		expect(broker.relay.ops()).toEqual(["turn.prompt", "turn.steer"]);
		expect(broker.relay.written.at(-1)?.input).toMatchObject({ text: "also this" });
	});

	test("abort settles the turn as aborted once the grace passes without an answer", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { abortGraceMs: 10 });
		await driver.start();
		await driver.prompt("go");
		broker.relay.autoReply = false;
		const done = nextFinal(driver);
		await driver.abort();
		expect(await done).toMatchObject({ status: "aborted" });
		expect(broker.relay.ops()).toContain("turn.abort");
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

	test("the first prompt of a session carries the system preamble, later ones do not", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { systemPrompt: "FLOORS" });
		await driver.start();
		await driver.prompt("one");
		broker.relay.push({ type: "agent_end", commandId: "cmd-1", turnId: "turn-1" });
		await driver.prompt("two");
		const sent = broker.relay.written
			.filter((frame) => frame.operation === "turn.prompt")
			.map((f) => (f.input as { text: string }).text);
		expect(sent[0]).toBe("FLOORS\n\none");
		expect(sent[1]).toBe("two");
	});
});

describe("GjcDriver stop and host tools", () => {
	test("stop ends only this session's host, revokes the token and deletes the MCP config", async () => {
		const broker = fakeBroker();
		let revoked = 0;
		const sessionDir = tmp();
		const driver = new GjcDriver({
			broker,
			originKey: "discord:dm:1",
			cwd: tmp(),
			sessionDir,
			mcpDescriptor: {
				type: "http",
				name: "jabbu-host-tools",
				url: "http://127.0.0.1:1/mcp",
				headers: [{ name: "Authorization", value: "Bearer t" }],
			},
			onStop: () => revoked++,
		});
		await driver.start();
		const config = join(sessionDir, "host-mcp.json");
		expect(broker.creates[0]?.mcpConfigPath).toBe(config);
		expect(JSON.parse(readFileSync(config, "utf8")).mcpServers["jabbu-host-tools"].headers.Authorization).toBe(
			"Bearer t",
		);
		await driver.stop();
		expect(broker.terminated).toEqual(["sess-1"]);
		expect(revoked).toBe(1);
		expect(existsSync(config)).toBe(false);
	});

	test("terminateHostOnStop:false leaves the host running", async () => {
		const broker = fakeBroker();
		const driver = driverOf(broker, { terminateHostOnStop: false });
		await driver.start();
		await driver.stop();
		expect(broker.terminated).toEqual([]);
	});

	test("the MCP config written for gjc authenticates against the daemon server until stop revokes it", async () => {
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
			const sessionDir = tmp();
			const driver = new GjcDriver({
				broker,
				originKey: "discord:dm:1",
				cwd: tmp(),
				sessionDir,
				mcpDescriptor: reg.descriptor,
				onStop: () => reg.revoke(),
			});
			await driver.start();
			const written = JSON.parse(readFileSync(join(sessionDir, "host-mcp.json"), "utf8")).mcpServers[
				"jabbu-host-tools"
			] as {
				url: string;
				headers: Record<string, string>;
			};
			const call = (method: string, params?: unknown) =>
				fetch(written.url, {
					method: "POST",
					headers: { "content-type": "application/json", ...written.headers },
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				});
			const list = await call("tools/list");
			expect(list.status).toBe(200);
			expect(JSON.stringify(await list.json())).toContain("jabbu_ping");
			const run = await call("tools/call", { name: "jabbu_ping", arguments: {} });
			expect(JSON.stringify(await run.json())).toContain("pong");
			await driver.stop();
			expect((await call("tools/list")).status).toBe(401);
		} finally {
			await server.stop();
		}
	});
});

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

describe("GjcBinding", () => {
	test("markPrimed persists across a new binding of the same dir", async () => {
		const broker = fakeBroker();
		const options = { broker, originKey: "o", cwd: tmp(), sessionDir: tmp() };
		const first = new GjcBinding(options);
		await first.bind();
		first.markPrimed();
		const second = new GjcBinding(options);
		expect(await second.bind()).toEqual({ resumed: true });
		expect(second.pointer).toMatchObject({ sessionId: "sess-1", primed: true });
	});
});
