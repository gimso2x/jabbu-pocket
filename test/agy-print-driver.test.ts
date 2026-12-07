import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStuckDetector } from "../src/core/stuck";
import { AGY_LOG_KEEP } from "../src/omp/agy-log-prune";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { AgyPrintDriver, type AgyPrintDriverOptions } from "../src/omp/agy-print-driver";
import { OmpDriverError, type OmpEvent, type OmpExitInfo, type OmpFinal } from "../src/omp/driver";
import { agySettings } from "../src/tasks/worker-tier";

const tempDirs: string[] = [];
const FAKE_SCRIPT = join(import.meta.dir, "fixtures", "fake-agy-print-child.ts");
const FLOORS = "FLOORS-TEST";
const SETTINGS = agySettings(["/w/tree", "/w/docs"], ["/w/secrets"]);

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface LogEntry {
	kind: "argv" | "env" | "in" | "exit" | "grand";
	pid?: number;
	argv?: string[];
	env?: Record<string, string | undefined>;
	line?: string;
}

function harness() {
	const root = mkdtempSync(join(tmpdir(), "jabbu-agy-print-"));
	tempDirs.push(root);
	const executable = join(root, "bin", "agy");
	mkdirSync(join(root, "bin"));
	writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`);
	chmodSync(executable, 0o755);
	const logFile = join(root, "fake.log");
	writeFileSync(logFile, "");
	const sessionDir = join(root, "sessions", "e1");
	const logDir = join(root, "agy-log");
	const make = (overrides: Partial<AgyPrintDriverOptions> = {}) =>
		new AgyPrintDriver({
			agyExecutable: executable,
			cwd: root,
			sessionDir,
			model: "gemini-test",
			settings: SETTINGS,
			addDirs: ["/w/docs"],
			workerFloors: FLOORS,
			logName: "t-1",
			logDir,
			env: { FAKE_AGY_LOG: logFile, OMP_WIKI_NOTE_DISABLE: "1" },
			baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", SLACK_BOT_TOKEN: "xoxb-TEST-0" },
			startupTimeoutMs: 10_000,
			...overrides,
		});
	const entries = (): LogEntry[] =>
		readFileSync(logFile, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as LogEntry);
	const spawns = () => entries().filter((entry) => entry.kind === "argv");
	/** The `content` of every stdin line, in order. */
	const inputs = () =>
		entries()
			.filter((entry) => entry.kind === "in")
			.map((entry) => (JSON.parse(entry.line ?? "{}") as { message: { content: string } }).message.content);
	const lastPid = (): number => {
		const pid = spawns().at(-1)?.pid;
		if (pid === undefined) throw new Error("no agy child");
		return pid;
	};
	return { root, sessionDir, logDir, make, entries, spawns, inputs, lastPid };
}

function nextFinal(driver: AgyPrintDriver): Promise<OmpFinal> {
	const { promise, resolve } = Promise.withResolvers<OmpFinal>();
	const off = driver.onFinal((final) => {
		off();
		resolve(final);
	});
	return promise;
}

/** A bounded hop-by-hop wait (one macrotask per hop, no fixed delay) until `ready` holds. */
async function until(ready: () => boolean, what: string, hops = 2000): Promise<void> {
	for (let hop = 0; hop < hops; hop += 1) {
		if (ready()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	}
	throw new Error(`never happened: ${what}`);
}

/** Prompts `text` and resolves with that turn's final (subscribed before the prompt goes out). */
async function started(driver: AgyPrintDriver, text: string): Promise<OmpFinal> {
	const final = nextFinal(driver);
	await driver.prompt(text);
	return final;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolves once `pid` is gone. The abort returns when the leader exits, right after it sent SIGTERM to the whole
 * tree; the kernel finishes killing each member on its own schedule, so the detached sleeper can still read as alive
 * for a moment. Polls on a short timer, not a setImmediate spin. Fails at `ms`.
 */
async function goneWithin(pid: number, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (alive(pid)) {
		if (Date.now() > deadline) throw new Error(`process ${pid} still alive after ${ms} ms`);
		await Bun.sleep(5); // sleep-ok: the detached sleeper dying takes a moment; a bounded 5ms poll, not a wait
	}
}

const flagOf = (argv: string[] | undefined, name: string): string | undefined => {
	const at = argv?.indexOf(name) ?? -1;
	return at === -1 ? undefined : argv?.[at + 1];
};

test("two turns on one child: floors on the first only, --settings, env, log file, last answer each turn", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const opened = await driver.openSession();
	expect(opened.resumed).toBe(false);
	expect(opened.sessionId).toStartWith("fake-");
	const first = await started(driver, "first task");
	expect(first).toMatchObject({ status: "completed", text: "REPLY1:first task" });
	expect(first.usage).toMatchObject({ calls: 1, input: 100, cacheRead: 40, output: 7, contextTokens: 140 });
	expect(readFileSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE), "utf8")).toBe("REPLY1:first task");
	const second = await started(driver, "second");
	expect(second).toMatchObject({ status: "completed", text: "REPLY2:second" });
	expect(readFileSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE), "utf8")).toBe("REPLY2:second");

	expect(h.spawns()).toHaveLength(1);
	expect(h.inputs()).toEqual([`${FLOORS}\n\nfirst task`, "second"]);
	const argv = h.spawns()[0]?.argv;
	expect(flagOf(argv, "--settings")).toBe(SETTINGS);
	expect(flagOf(argv, "--model")).toBe("gemini-test");
	expect(flagOf(argv, "--add-dir")).toBe("/w/docs");
	expect(argv).toContain("--disable-slash-commands");
	expect(argv).toContain("--dangerously-skip-permissions");
	expect(argv).not.toContain("--conversation");
	expect(flagOf(argv, "--log-file")).toStartWith(join(h.logDir, "cli-task-t-1-"));
	expect(h.entries().find((entry) => entry.kind === "env")?.env).toEqual({
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		SSH_TTY: "jabbu-agy-file-auth",
		OMP_WIKI_NOTE_DISABLE: "1",
	});
	await driver.stop();
});

test("a step with empty usage counts no model call and leaves no usage on the final", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const final = await started(driver, "@empty-usage");
	expect(final).toEqual({ opRef: final.opRef, status: "completed", text: "ok" });
	await driver.stop();
});

test("a step with only output tokens counts the call but leaves contextTokens unset", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const final = await started(driver, "@output-only-usage");
	expect(final).toEqual({
		opRef: final.opRef,
		status: "completed",
		text: "done",
		usage: { calls: 1, input: 0, cacheRead: 0, output: 5, rotated: false },
	});
	await driver.stop();
});

test("the last-answer file is written 0600, not world-readable", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	await started(driver, "first task");
	expect(statSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE)).mode & 0o777).toBe(0o600);
	await driver.stop();
});

test("spawning prunes cli-task-*.log files past the newest 20 and leaves other files alone", async () => {
	const h = harness();
	mkdirSync(h.logDir, { recursive: true });
	const now = Date.now();
	const seed = (i: number): string => {
		const name = `cli-task-t-1-${now - (25 - i) * 1000}-1-1.log`;
		const path = join(h.logDir, name);
		writeFileSync(path, "old");
		const at = new Date(now - (25 - i) * 1000);
		utimesSync(path, at, at);
		return name;
	};
	const names = Array.from({ length: 25 }, (_, i) => seed(i));
	writeFileSync(join(h.logDir, "keep-me.log"), "keep");
	writeFileSync(join(h.logDir, "cli-task-notes.txt"), "keep");
	const driver = h.make();
	await driver.start();
	expect(await started(driver, "first task")).toMatchObject({ status: "completed" });
	const logs = readdirSync(h.logDir).filter((name) => name.startsWith("cli-task-") && name.endsWith(".log"));
	expect(logs).toHaveLength(AGY_LOG_KEEP);
	for (const name of names.slice(0, 5)) expect(logs).not.toContain(name);
	for (const name of names.slice(5)) expect(logs).toContain(name);
	expect(existsSync(join(h.logDir, "keep-me.log"))).toBe(true);
	expect(existsSync(join(h.logDir, "cli-task-notes.txt"))).toBe(true);
	await driver.stop();
});

test("a log dir whose files cannot be deleted still spawns: the prune never fails the spawn", async () => {
	const h = harness();
	mkdirSync(h.logDir, { recursive: true });
	for (let i = 0; i < AGY_LOG_KEEP + 1; i += 1) writeFileSync(join(h.logDir, `cli-task-t-1-${i}.log`), "stuck");
	chmodSync(h.logDir, 0o555);
	const driver = h.make();
	try {
		await driver.start();
		// As root the deletes succeed; on a non-root runner they fail with EACCES. Either way the
		// spawn must succeed: the prune is best-effort, never fatal.
		expect(await started(driver, "first task")).toMatchObject({ status: "completed" });
	} finally {
		chmodSync(h.logDir, 0o755);
	}
	await driver.stop();
});

test("a steer mid-turn waits for the turn's result and goes as the next line of the same opRef", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const events: OmpEvent[] = [];
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => {
		events.push(event);
		if (event.type === "message_update") working.resolve();
	});
	const final = nextFinal(driver);
	const opRef = await driver.prompt("@hold");
	await working.promise;
	await driver.steer("steered");
	expect(h.inputs()).toHaveLength(1);
	expect((await driver.state()).queuedMessageCount).toBe(1);
	process.kill(h.lastPid(), "SIGUSR1");
	expect(await final).toMatchObject({ opRef, status: "completed", text: "REPLY2:steered" });
	expect(h.inputs()).toEqual([`${FLOORS}\n\n@hold`, "steered"]);
	await driver.stop();
});

test("steered follow-up emits first-answer message_end, message_start, then second-answer message_end in order", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const lifecycle: OmpEvent[] = [];
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => {
		if (event.type === "message_end" || event.type === "message_start") lifecycle.push(event);
		if (event.type === "message_update") working.resolve();
	});
	const final = nextFinal(driver);
	await driver.prompt("@hold");
	await working.promise;
	await driver.steer("steered");
	process.kill(h.lastPid(), "SIGUSR1");
	expect(await final).toMatchObject({ status: "completed", text: "REPLY2:steered" });
	expect(lifecycle).toEqual([
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "HELD" }],
				stopReason: "stop",
				provider: "agy",
				model: "gemini-test",
			},
		},
		{ type: "message_start" },
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "REPLY2:steered" }],
				stopReason: "stop",
				provider: "agy",
				model: "gemini-test",
			},
		},
	]);
	await driver.stop();
});

test("stream and tool events reach onEvent; an unknown step kind is logged, not dropped", async () => {
	const h = harness();
	const lines: string[] = [];
	const driver = new AgyPrintDriver({
		...{ agyExecutable: join(h.root, "bin", "agy"), cwd: h.root, sessionDir: h.sessionDir, model: "m" },
		...{ settings: SETTINGS, workerFloors: FLOORS, logName: "t-1", logDir: h.logDir, startupTimeoutMs: 10_000 },
		env: { FAKE_AGY_LOG: join(h.root, "fake.log") },
		baseEnv: { HOME: h.root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		log: { debug: () => {}, info: (event) => lines.push(event), warn: () => {}, error: () => {} },
	});
	await driver.start();
	const types: string[] = [];
	driver.onEvent((event) => types.push(event.type));
	expect(await started(driver, "@tool")).toMatchObject({ status: "completed", text: "REPLY1:@tool" });
	expect(types).toEqual([
		"tool_execution_start",
		"tool_execution_end",
		"message_update",
		"message_update",
		"message_end",
	]);
	const denied = await started(driver, "@denied");
	expect(denied.status).toBe("completed");
	const { entries } = await driver.entriesSince();
	const results = entries.filter((entry) => entry.message?.role === "toolResult");
	expect(JSON.stringify(results.at(-1))).toContain("Matches user-configured deny rule");
	expect(lines).toContain("agy.print.unknown_event");
	await driver.stop();
});

test("output-less edit_file steps reach the stuck detector without a result, so six edits of one file are not a loop", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const detector = createStuckDetector();
	const hits: unknown[] = [];
	const ends: OmpEvent[] = [];
	driver.onEvent((event) => {
		if (event.type === "tool_execution_end") ends.push(event);
		const hit = detector.observe(event);
		if (hit !== null) hits.push(hit);
	});
	expect(await started(driver, "@edits")).toMatchObject({ status: "completed" });
	expect(ends).toHaveLength(6);
	expect(ends.every((event) => event.result === undefined)).toBe(true);
	expect(hits).toEqual([]);
	await driver.stop();
});

test("an error turn ends `error` and the child goes on to the next turn", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	expect(await started(driver, "@error")).toMatchObject({ status: "error", error: "model exploded" });
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY2:after" });
	expect(h.spawns()).toHaveLength(1);
	await driver.stop();
});

test("a stdin failure ends the turn after prompt() resolves, never inside it", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	await driver.openSession();
	expect(await started(driver, "first @close-stdin")).toMatchObject({ status: "completed" });
	// The mailbox creates its turn only after prompt() resolves, so a final delivered inside prompt() is ignored
	// (final_ignored) and the turn hangs: record whether the final arrives before prompt() returns.
	let promptReturned = false;
	let deliveredBeforeReturn = false;
	const finalPromise = new Promise<OmpFinal>((resolve) => {
		const off = driver.onFinal((final) => {
			off();
			if (!promptReturned) deliveredBeforeReturn = true;
			resolve(final);
		});
	});
	const opRef = await driver.prompt("second");
	promptReturned = true;
	const final = await finalPromise;
	expect(final.opRef).toBe(opRef);
	expect(final).toMatchObject({ status: "error" });
	expect(final.error).toContain("agy stdin closed");
	expect(deliveredBeforeReturn).toBe(false);
	// The failed send leaves no phantom entry: agy never saw "second".
	const { entries } = await driver.entriesSince();
	expect(entries).toHaveLength(2);
	expect(JSON.stringify(entries)).not.toContain("second");
	expect((await driver.state()).messageCount).toBe(2);
	await driver.stop();
});

test("a stdin failure on the steered leg ends the turn as an error and leaves no phantom steer entry", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	const final = nextFinal(driver);
	// "@close-stdin" closes the child's stdin on receipt, so by the time the held turn's result
	// triggers the re-send of the queued steer, the close is long observed and the write throws.
	await driver.prompt("@hold @close-stdin");
	await working.promise;
	await driver.steer("steered");
	process.kill(h.lastPid(), "SIGUSR1");
	const done = await final;
	expect(done).toMatchObject({ status: "error" });
	expect(done.error).toContain("agy stdin closed");
	const { entries } = await driver.entriesSince();
	expect(entries).toHaveLength(2);
	expect(JSON.stringify(entries)).not.toContain("steered");
	expect((await driver.state()).messageCount).toBe(2);
	await driver.stop();
});

test("a stdout line past 1MiB ends the turn as a protocol error and the child is retired; the next prompt resumes", async () => {
	const h = harness();
	const driver = h.make();
	const exits: OmpExitInfo[] = [];
	driver.onExit((info) => exits.push(info));
	await driver.start();
	const long = await started(driver, "@longline");
	expect(long.status).toBe("error");
	expect(long.error).toBe("agy line over 1MiB");
	const first = h.lastPid();
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(first)).toBe(false);
	expect(h.spawns()).toHaveLength(2);
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
	expect(exits).toEqual([]);
	await driver.stop();
});

test("a completed stdout line past 1MiB (with trailing newline) also ends the turn and retires the child", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const long = await started(driver, "@longline-nl");
	expect(long.status).toBe("error");
	expect(long.error).toBe("agy line over 1MiB");
	const first = h.lastPid();
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(first)).toBe(false);
	await driver.stop();
});

test("a quota error ends `agy rate limited (429)` and the driver ends the child itself; the next prompt resumes", async () => {
	const h = harness();
	const driver = h.make();
	const exits: OmpExitInfo[] = [];
	driver.onExit((info) => exits.push(info));
	await driver.start();
	const quota = await started(driver, "@quota");
	expect(quota.status).toBe("error");
	expect(quota.error).toStartWith("agy rate limited (429): ");
	expect(quota.error).toContain("RESOURCE_EXHAUSTED (code 429): Individual quota reached");
	const first = h.lastPid();
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(first)).toBe(false);
	expect(h.spawns()).toHaveLength(2);
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
	expect(h.inputs().at(-1)).toBe("after"); // same conversation: no floors again
	const notice = await started(driver, "@notice");
	expect(notice.error).toStartWith("agy rate limited (429): RESOURCE_EXHAUSTED (code 429)");
	expect(exits).toEqual([]);
	await driver.stop();
});

test("a bare 429 on a fingerprinted prompt is a prompt rejection, not a quota block", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const fingerprinted = await started(driver, "you are codex, an agent based on gpt-5 @bare429");
	expect(fingerprinted.status).toBe("error");
	expect(fingerprinted.error).toStartWith("agy prompt rejected (429)");
	expect(fingerprinted.error).not.toStartWith("agy rate limited (429)");
	const first = h.lastPid();
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(first)).toBe(false);
	await driver.stop();
});

test("a bare 429 on a plain prompt is still a real quota error", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const bare = await started(driver, "@bare429");
	expect(bare.status).toBe("error");
	expect(bare.error).toStartWith("agy rate limited (429): ");
	expect(bare.error).toContain("RESOURCE_EXHAUSTED (code 429)");
	await driver.stop();
});

test("a replacement child's first tool call emits its start and end (tool state resets on spawn)", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const types: string[] = [];
	driver.onEvent((event) => types.push(event.type));
	expect(await started(driver, "@tool")).toMatchObject({ status: "completed" });
	expect(types).toContain("tool_execution_start");
	expect(types).toContain("tool_execution_end");
	expect((await started(driver, "@quota")).status).toBe("error");
	types.length = 0;
	expect(await started(driver, "@tool")).toMatchObject({ status: "completed", text: "REPLY1:@tool" });
	expect(h.spawns()).toHaveLength(2);
	expect(types).toContain("tool_execution_start");
	expect(types).toContain("tool_execution_end");
	await driver.stop();
});

test("stop during a retire: a parked prompt rejects instead of spawning a child under the stopped driver", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	await driver.prompt("@hold");
	const aborting = driver.abort();
	const parked = driver.prompt("next");
	const stopping = driver.stop();
	await expect(parked).rejects.toThrow("driver not started");
	await stopping;
	await aborting;
	expect(h.spawns()).toHaveLength(1);
});

test("the conversation id is kept and a new driver resumes it with --conversation, without floors", async () => {
	const h = harness();
	const one = h.make();
	await one.start();
	await started(one, "hello");
	const id = (await one.state()).sessionId;
	expect((await one.state()).sessionFile).toBe(id);
	await one.stop();
	const pointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8"));
	expect(pointer).toEqual({ conversationId: id });
	const two = h.make();
	await two.start();
	expect(await two.openSession()).toEqual({ resumed: true, sessionId: id });
	expect((await two.state()).sessionFile).toBe(id);
	await started(two, "again");
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBe(id);
	expect(h.inputs()).toEqual([`${FLOORS}\n\nhello`, "again"]);
	const logs = h.spawns().map((spawn) => flagOf(spawn.argv, "--log-file"));
	expect(new Set(logs).size).toBe(2);
	await two.stop();
});

test("an unknown conversation: the pointer goes and one new child starts a new conversation with floors", async () => {
	const h = harness();
	mkdirSync(h.sessionDir, { recursive: true });
	writeFileSync(join(h.sessionDir, "agy-conversation.json"), `${JSON.stringify({ conversationId: "lost-123" })}\n`);
	const driver = h.make();
	await driver.start();
	const opened = await driver.openSession();
	expect(opened.resumed).toBe(false);
	expect(h.spawns().map((spawn) => flagOf(spawn.argv, "--conversation"))).toEqual(["lost-123", undefined]);
	expect(await started(driver, "go")).toMatchObject({ status: "completed" });
	expect(h.inputs()).toEqual([`${FLOORS}\n\ngo`]);
	const pointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8"));
	expect(pointer.conversationId).toBe(opened.sessionId);
	await driver.stop();
});

test("abort ends the turn `aborted` once without a crash; the next prompt restarts on the same conversation", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	const exits: OmpExitInfo[] = [];
	driver.onFinal((final) => finals.push(final));
	driver.onExit((info) => exits.push(info));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	const held = h.lastPid();
	await driver.abort();
	expect(finals.map((final) => final.status)).toEqual(["aborted"]);
	expect(finals[0]?.error).toBe("cancelled"); // nothing queued: no 미전달 suffix
	expect(finals[0]?.droppedSteers).toBeUndefined();
	expect(alive(held)).toBe(false);
	expect((await driver.state()).idle).toBe(true);
	expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	expect(finals.map((final) => final.status)).toEqual(["aborted", "completed"]);
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
	expect(h.inputs().at(-1)).toBe("next");
	expect(exits).toEqual([]);
	await driver.stop();
});

test("newSession mid-turn ends the turn `aborted` with cancelled=true and the next prompt runs", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	const held = h.lastPid();
	expect(await driver.newSession()).toEqual({ cancelled: true });
	expect(finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled"]]);
	expect(alive(held)).toBe(false);
	expect((await driver.state()).idle).toBe(true);
	expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	await driver.stop();
});

test("abort returns while a detached descendant still holds stdout: exit settles on the code, not EOF", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold-stdout");
	await working.promise;
	// The delta can reach the driver while the grandchild spawn is still in flight: wait for the fake's
	// log to prove the detached sleeper exists before aborting, or the test passes vacuously.
	await until(() => h.entries().some((entry) => entry.kind === "grand"), "the detached sleeper");
	const held = h.lastPid();
	await driver.abort();
	expect(finals.map((final) => final.status)).toEqual(["aborted"]);
	expect(finals[0]?.error).toBe("cancelled");
	expect(alive(held)).toBe(false);
	// The retire signals the whole tree, so the detached sleeper goes with the leader instead of outliving it.
	const grand = h.entries().find((entry) => entry.kind === "grand")?.pid;
	if (grand === undefined) throw new Error("no detached sleeper logged before the abort");
	await goneWithin(grand, 4_000);
	expect((await driver.state()).idle).toBe(true);
	expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	await driver.stop();
	// Guard: end the sleeper if the tree kill missed it, so its pipe does not outlive the test file.
	if (alive(grand)) {
		try {
			process.kill(grand, "SIGKILL");
		} catch {
			// already gone
		}
	}
});

test("switchSession mid-turn ends the turn `aborted` with cancelled=true and resumes the given conversation", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	const held = h.lastPid();
	expect(await driver.switchSession("/x/resumed-conversation.jsonl")).toEqual({ cancelled: true });
	expect(finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled"]]);
	expect(alive(held)).toBe(false);
	expect((await driver.state()).idle).toBe(true);
	expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBe("resumed-conversation");
	expect(finals).toHaveLength(2);
	await driver.stop();
});

test("an idle newSession is cancelled=false, kills the idle child, and the next prompt starts a fresh conversation", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	await driver.openSession();
	expect(await driver.newSession()).toEqual({ cancelled: false });
	expect(await driver.newSession()).toEqual({ cancelled: false });
	expect(finals).toEqual([]);
	expect(await started(driver, "fresh")).toMatchObject({ status: "completed", text: "REPLY1:fresh" });
	expect(h.spawns()).toHaveLength(2);
	expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBeUndefined();
	expect(h.inputs()).toEqual([`${FLOORS}\n\nfresh`]);
	await driver.stop();
});

test("a prompt started while a mid-turn newSession settles is not cancelled by it", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	const rebound = driver.newSession();
	const survivor = started(driver, "survivor");
	expect(await rebound).toEqual({ cancelled: true });
	expect(await survivor).toMatchObject({ status: "completed", text: "REPLY1:survivor" });
	expect(finals.map((final) => final.status)).toEqual(["aborted", "completed"]);
	expect(h.inputs()).toEqual([`${FLOORS}\n\n@hold`, `${FLOORS}\n\nsurvivor`]);
	await driver.stop();
});

test("the model list is the fixed model the state reports; another model and unknown cursors are refused", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	expect(await driver.availableModels()).toEqual(["agy/gemini-test"]);
	expect((await driver.state()).model).toBe("agy/gemini-test");
	expect(await driver.setModel("agy/gemini-test")).toBe("agy/gemini-test");
	expect(driver.setModel("agy/other")).rejects.toBeInstanceOf(OmpDriverError);
	expect(driver.entriesSince("no-such")).rejects.toMatchObject({ code: "unknown_since" });
	await started(driver, "one");
	const { entries, leafId } = await driver.entriesSince();
	expect(leafId).toBe(entries.at(-1)?.id ?? null);
	const after = await driver.entriesSince(entries[0]?.id);
	expect(after.entries).toHaveLength(entries.length - 1);
	await driver.stop();
	expect(existsSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE))).toBe(true);
});

test("pre-init crash rejects openSession with OmpDriverError and emits 0 onExit events", async () => {
	const h = harness();
	const driver = h.make({ model: "@crash-init" });
	const exits: OmpExitInfo[] = [];
	driver.onExit((info) => exits.push(info));
	await driver.start();
	await expect(driver.openSession()).rejects.toBeInstanceOf(OmpDriverError);
	await driver.stop();
	expect(exits).toEqual([]);
});

test("an empty result.response preserves streamed text in final and agy-last-answer.txt", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const final = await started(driver, "@empty-res");
	expect(final).toMatchObject({ status: "completed", text: "STREAMED-OK" });
	expect(readFileSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE), "utf8")).toBe("STREAMED-OK");
	await driver.stop();
});

test("abort with a steer queued ends the turn `aborted` and says the steer was not delivered", async () => {
	const h = harness();
	const driver = h.make();
	const finals: OmpFinal[] = [];
	driver.onFinal((final) => finals.push(final));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	await driver.steer("steered");
	await driver.steer("more");
	expect((await driver.state()).queuedMessageCount).toBe(2);
	await driver.abort();
	expect(finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled (steer 2건 미전달)"]]);
	expect(finals[0]?.droppedSteers).toBe(2);
	expect((await driver.state()).queuedMessageCount).toBe(0);
	expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	await driver.stop();
});

test("a child that dies with a steer queued logs the dropped steer instead of losing it silently", async () => {
	const h = harness();
	const warns: string[] = [];
	const driver = h.make({
		log: { debug: () => {}, info: () => {}, warn: (event) => warns.push(event), error: () => {} },
	});
	const exited = Promise.withResolvers<OmpExitInfo>();
	driver.onExit((info) => exited.resolve(info));
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	await driver.steer("lost follow-up");
	process.kill(h.lastPid(), "SIGKILL");
	expect(await exited.promise).toMatchObject({ expected: false });
	expect(warns).toContain("agy.print.child_died_steers_dropped");
	expect((await driver.state()).queuedMessageCount).toBe(0);
	await driver.stop();
});

test("stop() with a steer queued logs the dropped steer", async () => {
	const h = harness();
	const warns: string[] = [];
	const driver = h.make({
		log: { debug: () => {}, info: () => {}, warn: (event) => warns.push(event), error: () => {} },
	});
	await driver.start();
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	await driver.steer("lost follow-up");
	await driver.stop();
	expect(warns).toContain("agy.print.stop_steers_dropped");
});

test("a SUCCESS result ending with agy's standalone quota line turns into a 429 error and retires the child", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const quota = await started(driver, "@end-quota");
	const firstPid = h.lastPid();
	expect(quota.status).toBe("error");
	expect(quota.error).toBe(
		"agy rate limited (429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 15m59s.",
	);
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(firstPid)).toBe(false);
	expect(h.spawns()).toHaveLength(2);
	await driver.stop();
});

test("a SUCCESS result ending with prose plus the quota line completes without tools, but is a 429 after a tool", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	const notice =
		"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 15m59s.";
	// Same ACP rule as recordFinalQuotaNotice (qa-ad #53/#23): a tool-free turn whose answer only quotes the
	// line is not a quota hit; once a tool ran, the trailing line is one.
	const prose = await started(driver, "@end-quota-prose");
	expect(prose).toMatchObject({ status: "completed" });
	expect(prose.text).toBe(`한도 현황을 보고합니다\n⚠ ${notice}\n`);
	const firstPid = h.lastPid();
	const afterTool = await started(driver, "@end-quota-tool");
	expect(afterTool.status).toBe("error");
	expect(afterTool.error).toBe(`agy rate limited (429): ${notice}`);
	expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
	expect(alive(firstPid)).toBe(false);
	expect(h.spawns()).toHaveLength(2);
	await driver.stop();
});

test("newSession drops the old conversation's entries; the old cursor is unknown_since", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	await started(driver, "one");
	const before = await driver.entriesSince();
	expect(before.entries).toHaveLength(2);
	expect((await driver.state()).messageCount).toBe(2);
	const leaf = before.leafId;
	expect(await driver.newSession()).toEqual({ cancelled: false });
	expect((await driver.entriesSince()).entries).toEqual([]);
	expect((await driver.state()).messageCount).toBe(0);
	await expect(driver.entriesSince(leaf ?? undefined)).rejects.toMatchObject({ code: "unknown_since" });
	await started(driver, "two");
	const after = await driver.entriesSince();
	expect(after.entries).toHaveLength(2);
	expect(after.entries[0]?.message).toMatchObject({ role: "user", content: "two" });
	await driver.stop();
});

test("a lost conversation drops its transcript on the next prompt", async () => {
	const h = harness();
	const driver = h.make();
	await driver.start();
	await started(driver, "one");
	const working = Promise.withResolvers<void>();
	driver.onEvent((event) => event.type === "message_update" && working.resolve());
	await driver.prompt("@hold");
	await working.promise;
	await driver.abort();
	// The child is gone; the pointer now names a conversation agy no longer knows.
	writeFileSync(join(h.sessionDir, "agy-conversation.json"), `${JSON.stringify({ conversationId: "lost-123" })}\n`);
	expect(await started(driver, "two")).toMatchObject({ status: "completed", text: "REPLY1:two" });
	expect(flagOf(h.spawns().at(-1)?.argv, "--conversation")).toBeUndefined();
	const { entries } = await driver.entriesSince();
	expect(entries).toHaveLength(2);
	expect(entries[0]?.message).toMatchObject({ role: "user", content: "two" });
	expect((await driver.state()).messageCount).toBe(2);
	await driver.stop();
});

test("agy print stderr pump keeps split multibyte characters whole across chunks", async () => {
	const h = harness();
	const child = join(h.root, "emit-split.js");
	// init, then on the first prompt line the emoji's 4 UTF-8 bytes go out as two separate writes.
	writeFileSync(
		child,
		`process.stdout.write(JSON.stringify({event:"init",conversation_id:"c1",init:{}})+"\\n");process.stdin.once("data",()=>process.stderr.write(Buffer.from([0xf0,0x9f]),()=>process.stderr.write(Buffer.from([0x98,0x80]),()=>process.exit(1))));\n`,
	);
	const driver = h.make({ agyExecutable: wrap(h.root, "agy-split", child) });
	const exited = Promise.withResolvers<OmpExitInfo>();
	driver.onExit((info) => exited.resolve(info));
	await driver.start();
	await driver.prompt("hi").catch(() => "");
	const info = await exited.promise;
	expect(info.stderr).toContain("😀");
	expect(hasLoneSurrogate(info.stderr ?? "")).toBe(false);
	await driver.stop().catch(() => undefined);
});

test("agy print rolling stderr tail never starts mid-pair as the window evicts across appends", async () => {
	const h = harness();
	const child = join(h.root, "emit-evict.js");
	// Four writes: after the third the window starts on the HIGH half (pair intact); the fourth evicts
	// that half, leaving the LOW half orphaned at the edge until the guard drops it.
	writeFileSync(
		child,
		`process.stdout.write(JSON.stringify({event:"init",conversation_id:"c1",init:{}})+"\\n");process.stdin.once("data",()=>{const w=(s,cb)=>process.stderr.write(s,cb);w("A".repeat(49),()=>w("\\uD83D\\uDE00",()=>w("B".repeat(3998),()=>w("B",()=>process.exit(1)))));});\n`,
	);
	const driver = h.make({ agyExecutable: wrap(h.root, "agy-evict", child) });
	const exited = Promise.withResolvers<OmpExitInfo>();
	driver.onExit((info) => exited.resolve(info));
	await driver.start();
	await driver.prompt("hi").catch(() => "");
	const info = await exited.promise;
	const kept = info.stderr ?? "";
	expect(kept.length).toBeLessThanOrEqual(4_000);
	expect(kept.startsWith("B")).toBe(true);
	expect(hasLoneSurrogate(kept)).toBe(false);
	await driver.stop().catch(() => undefined);
});

test("agy print start-failure message keeps whole surrogate pairs at the 400-char cut", async () => {
	const h = harness();
	const start = async (stderr: string, tag: string): Promise<string> => {
		const child = join(h.root, `emit-${tag}.js`);
		writeFileSync(child, `process.stderr.write(${JSON.stringify(stderr)},()=>process.exit(1));\n`);
		const driver = h.make({ agyExecutable: wrap(h.root, `agy-${tag}`, child) });
		await driver.start();
		let message = "";
		try {
			await driver.prompt("hi");
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		await driver.stop().catch(() => undefined);
		return message;
	};
	const split = await start(`${"A".repeat(49)}😀${"B".repeat(399)}`, "split");
	expect(hasLoneSurrogate(split)).toBe(false);
	expect(split).not.toContain("😀");
	const aligned = await start(`${"A".repeat(48)}😀${"B".repeat(398)}`, "aligned");
	expect(hasLoneSurrogate(aligned)).toBe(false);
	expect(aligned).toContain("😀");
});

/** A wrapper executable that runs the given child script under bun, like the fixture's. */
function wrap(root: string, name: string, script: string): string {
	const bin = join(root, "bin", name);
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 0xdc00 && c <= 0xdfff && !(i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff))
			return true;
		if (
			c >= 0xd800 &&
			c <= 0xdbff &&
			!(i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)
		)
			return true;
	}
	return false;
}

test("a conversation past its rotateTokens budget rotates: rotated final, new child, floors again (r56 C-F4)", async () => {
	const h = harness();
	// The fake child reports 140 input tokens per turn (100 + 40 cache read): 280 hits the budget exactly.
	const driver = h.make({ rotateTokens: 280 });
	await driver.start();
	expect((await driver.state()).context).toEqual({ tokens: 0, window: 280, percent: 0 });
	const first = await started(driver, "first task");
	expect(first).toMatchObject({ status: "completed", text: "REPLY1:first task" });
	expect(first.usage).toMatchObject({
		calls: 1,
		input: 100,
		cacheRead: 40,
		output: 7,
		contextTokens: 140,
		rotated: false,
	});
	expect((await driver.state()).context).toEqual({ tokens: 140, window: 280, percent: 50 });
	const firstPointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8")) as {
		conversationId: string;
	};
	const oldPid = h.lastPid();

	// 280 cumulative tokens reaches the budget: the final carries `rotated`, so the mailbox persists it.
	const second = await started(driver, "second");
	expect(second).toMatchObject({ status: "completed", text: "REPLY2:second" });
	expect(second.usage).toMatchObject({ rotated: true });
	await goneWithin(oldPid, 5_000);

	// The rotation dropped the pointer and retired the child: the next prompt spawns a new child on a
	// new conversation, the worker floors are re-applied, and the count starts over.
	const third = await started(driver, "third");
	expect(third).toMatchObject({ status: "completed", text: "REPLY1:third" });
	expect(third.usage).toMatchObject({ rotated: false });
	expect(h.spawns()).toHaveLength(2);
	expect(h.inputs()).toEqual([`${FLOORS}\n\nfirst task`, "second", `${FLOORS}\n\nthird`]);
	const nextPointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8")) as {
		conversationId: string;
	};
	expect(nextPointer.conversationId).not.toBe(firstPointer.conversationId);
	expect((await driver.state()).context).toEqual({ tokens: 140, window: 280, percent: 50 });
	await driver.stop();
});

test("rotateTokens 0 disables rotation and hides context (r56 C-F4)", async () => {
	const h = harness();
	const driver = h.make({ rotateTokens: 0 });
	await driver.start();
	for (const text of ["one", "two", "three"]) {
		const final = await started(driver, text);
		expect(final.usage).toMatchObject({ rotated: false });
	}
	expect(h.spawns()).toHaveLength(1);
	expect((await driver.state()).context).toBeUndefined();
	await driver.stop();
});

test("an error turn does not rotate even past the budget (r56 C-F4)", async () => {
	const h = harness();
	const driver = h.make({ rotateTokens: 280 });
	await driver.start();
	await started(driver, "first task");
	const failed = await started(driver, "@error");
	expect(failed).toMatchObject({ status: "error" });
	expect(failed.usage).toBeUndefined();
	expect(h.spawns()).toHaveLength(1);
	// The failed turn added no tokens, so the next turn reaches the budget and rotates.
	const third = await started(driver, "third");
	expect(third.usage).toMatchObject({ rotated: true });
	await driver.stop();
});
