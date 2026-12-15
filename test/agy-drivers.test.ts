import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { ROTATION_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { createStuckDetector } from "../src/core/stuck";
import type { InboundRecord } from "../src/core/types";
import { fallbackSystemPrompt, fallbackSystemPromptArgs } from "../src/daemon/agy-runtime";
import { createBotDriverFactory } from "../src/daemon/bot-driver";
import type { CreateOriginDriverInput } from "../src/daemon/runtime-types";
import { createLogger } from "../src/log";
import type { AgyAccountEntry, AgyAccountPool } from "../src/omp/agy-account-pool";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { AgyFallbackDriver } from "../src/omp/agy-fallback-driver";
import { AGY_FALLBACK_FOOTER_HEAD } from "../src/omp/agy-fallback-parts";
import { AGY_LOG_KEEP } from "../src/omp/agy-log-prune";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { AgyPrintDriver, type AgyPrintDriverOptions } from "../src/omp/agy-print-driver";
import { allAccountsExhaustedError } from "../src/omp/agy-quota";
import { keepTail, readTail } from "../src/omp/agy-stderr-tail";
import { OmpDriverError, type OmpEvent, type OmpExitInfo, type OmpFinal, type OmpOpenResult } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { spawnSystemPrompt } from "../src/safety/prompt";
import type { Store } from "../src/store/db";
import { agySettings } from "../src/tasks/worker-tier";
import { makeHome } from "./helpers/bot-home";
import { FakeClock } from "./helpers/fake-clock";
import { until } from "./helpers/process-wait";

describe("agy-print-driver", () => {
	const tempDirs: string[] = [];
	const FAKE_SCRIPT = join(import.meta.dir, "fixtures", "fake-agy-print-child.ts");
	const FLOORS = "FLOORS-TEST";
	const SETTINGS = agySettings(["/w/tree", "/w/docs"], ["/w/secrets"]);

	afterAll(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});
	/** Drivers `h.start()` started, stopped after their test. */
	const running: AgyPrintDriver[] = [];
	afterEach(async () => {
		for (const driver of running.splice(0)) await driver.stop();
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
		/** Every final and exit report of the drivers `make` built, in order: subscribed before their start(). */
		const finals: OmpFinal[] = [];
		const exits: OmpExitInfo[] = [];
		const make = (overrides: Partial<AgyPrintDriverOptions> = {}) => {
			const driver = new AgyPrintDriver({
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
			driver.onFinal((final) => finals.push(final));
			driver.onExit((info) => exits.push(info));
			return driver;
		};
		/** `make(overrides)`, started, and stopped after the test. */
		const start = async (overrides: Partial<AgyPrintDriverOptions> = {}): Promise<AgyPrintDriver> => {
			const driver = make(overrides);
			await driver.start();
			running.push(driver);
			return driver;
		};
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
		return { root, sessionDir, logDir, finals, exits, make, start, entries, spawns, inputs, lastPid };
	}

	function nextFinal(driver: AgyPrintDriver): Promise<OmpFinal> {
		const { promise, resolve } = Promise.withResolvers<OmpFinal>();
		const off = driver.onFinal((final) => {
			off();
			resolve(final);
		});
		return promise;
	}

	/** Prompts `text` and resolves with that turn's final (subscribed before the prompt goes out). */
	async function started(driver: AgyPrintDriver, text: string): Promise<OmpFinal> {
		const final = nextFinal(driver);
		await driver.prompt(text);
		return final;
	}

	/** Prompts a held turn (`@hold…`) and resolves with its opRef once the child is working (first message_update). */
	async function holdTurn(driver: AgyPrintDriver, text = "@hold"): Promise<string> {
		const working = Promise.withResolvers<void>();
		driver.onEvent((event) => event.type === "message_update" && working.resolve());
		const opRef = await driver.prompt(text);
		await working.promise;
		return opRef;
	}

	/** The turn that just ended retired child `retired`: the next prompt ("after") completes on a new one. */
	async function expectRetiredThenResumes(driver: AgyPrintDriver, retired: number): Promise<void> {
		expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY1:after" });
		expect(alive(retired)).toBe(false);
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
		const driver = await h.start();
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
	});

	test("a step with empty usage counts no model call and leaves no usage on the final", async () => {
		const final = await started(await harness().start(), "@empty-usage");
		expect(final).toEqual({ opRef: final.opRef, status: "completed", text: "ok" });
	});

	test("a step with only output tokens counts the call but leaves contextTokens unset", async () => {
		const final = await started(await harness().start(), "@output-only-usage");
		expect(final).toEqual({
			opRef: final.opRef,
			status: "completed",
			text: "done",
			usage: { calls: 1, input: 0, cacheRead: 0, output: 5, rotated: false },
		});
	});

	test("the last-answer file is written 0600, not world-readable", async () => {
		const h = harness();
		await started(await h.start(), "first task");
		expect(statSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE)).mode & 0o777).toBe(0o600);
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
		expect(await started(await h.start(), "first task")).toMatchObject({ status: "completed" });
		const logs = readdirSync(h.logDir).filter((name) => name.startsWith("cli-task-") && name.endsWith(".log"));
		expect(logs).toHaveLength(AGY_LOG_KEEP);
		for (const name of names.slice(0, 5)) expect(logs).not.toContain(name);
		for (const name of names.slice(5)) expect(logs).toContain(name);
		expect(existsSync(join(h.logDir, "keep-me.log"))).toBe(true);
		expect(existsSync(join(h.logDir, "cli-task-notes.txt"))).toBe(true);
	});

	test("a log dir whose files cannot be deleted still spawns: the prune never fails the spawn", async () => {
		const h = harness();
		mkdirSync(h.logDir, { recursive: true });
		for (let i = 0; i < AGY_LOG_KEEP + 1; i += 1) writeFileSync(join(h.logDir, `cli-task-t-1-${i}.log`), "stuck");
		chmodSync(h.logDir, 0o555);
		try {
			// As root the deletes succeed; on a non-root runner they fail with EACCES. Either way the
			// spawn must succeed: the prune is best-effort, never fatal.
			expect(await started(await h.start(), "first task")).toMatchObject({ status: "completed" });
		} finally {
			chmodSync(h.logDir, 0o755);
		}
	});

	test("a steer mid-turn waits for the turn's result and goes as the next line of the same opRef", async () => {
		const h = harness();
		const driver = await h.start();
		const final = nextFinal(driver);
		const opRef = await holdTurn(driver);
		await driver.steer("steered");
		expect(h.inputs()).toHaveLength(1);
		expect((await driver.state()).queuedMessageCount).toBe(1);
		process.kill(h.lastPid(), "SIGUSR1");
		expect(await final).toMatchObject({ opRef, status: "completed", text: "REPLY2:steered" });
		expect(h.inputs()).toEqual([`${FLOORS}\n\n@hold`, "steered"]);
	});

	test("steered follow-up emits first-answer message_end, message_start, then second-answer message_end in order", async () => {
		const h = harness();
		const driver = await h.start();
		const lifecycle: OmpEvent[] = [];
		driver.onEvent((event) => {
			if (event.type === "message_end" || event.type === "message_start") lifecycle.push(event);
		});
		const final = nextFinal(driver);
		await holdTurn(driver);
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
	});

	test("stream and tool events reach onEvent; an unknown step kind is logged, not dropped", async () => {
		const lines: string[] = [];
		const driver = await harness().start({
			model: "m",
			log: { debug: () => {}, info: (event) => lines.push(event), warn: () => {}, error: () => {} },
		});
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
	});

	test("output-less edit_file steps reach the stuck detector without a result, so six edits of one file are not a loop", async () => {
		const driver = await harness().start();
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
	});

	test("an error turn ends `error` and the child goes on to the next turn", async () => {
		const h = harness();
		const driver = await h.start();
		expect(await started(driver, "@error")).toMatchObject({ status: "error", error: "model exploded" });
		expect(await started(driver, "after")).toMatchObject({ status: "completed", text: "REPLY2:after" });
		expect(h.spawns()).toHaveLength(1);
	});

	test("a stdin failure ends the turn after prompt() resolves, never inside it", async () => {
		const driver = await harness().start();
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
	});

	test("a stdin failure on the steered leg ends the turn as an error and leaves no phantom steer entry", async () => {
		const h = harness();
		const driver = await h.start();
		const final = nextFinal(driver);
		// "@close-stdin" closes the child's stdin on receipt, so by the time the held turn's result
		// triggers the re-send of the queued steer, the close is long observed and the write throws.
		await holdTurn(driver, "@hold @close-stdin");
		await driver.steer("steered");
		process.kill(h.lastPid(), "SIGUSR1");
		const done = await final;
		expect(done).toMatchObject({ status: "error" });
		expect(done.error).toContain("agy stdin closed");
		const { entries } = await driver.entriesSince();
		expect(entries).toHaveLength(2);
		expect(JSON.stringify(entries)).not.toContain("steered");
		expect((await driver.state()).messageCount).toBe(2);
	});

	test("a stdout line past 1MiB ends the turn as a protocol error and the child is retired; the next prompt resumes", async () => {
		const h = harness();
		const driver = await h.start();
		const long = await started(driver, "@longline");
		expect(long.status).toBe("error");
		expect(long.error).toBe("agy line over 1MiB");
		await expectRetiredThenResumes(driver, h.lastPid());
		expect(h.spawns()).toHaveLength(2);
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
		expect(h.exits).toEqual([]);
	});

	test("a completed stdout line past 1MiB (with trailing newline) also ends the turn and retires the child", async () => {
		const h = harness();
		const driver = await h.start();
		const long = await started(driver, "@longline-nl");
		expect(long.status).toBe("error");
		expect(long.error).toBe("agy line over 1MiB");
		await expectRetiredThenResumes(driver, h.lastPid());
	});

	test("a quota error ends `agy rate limited (429)` and the driver ends the child itself; the next prompt resumes", async () => {
		const h = harness();
		const driver = await h.start();
		const quota = await started(driver, "@quota");
		expect(quota.status).toBe("error");
		expect(quota.error).toStartWith("agy rate limited (429): ");
		expect(quota.error).toContain("RESOURCE_EXHAUSTED (code 429): Individual quota reached");
		await expectRetiredThenResumes(driver, h.lastPid());
		expect(h.spawns()).toHaveLength(2);
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
		expect(h.inputs().at(-1)).toBe("after"); // same conversation: no floors again
		const notice = await started(driver, "@notice");
		expect(notice.error).toStartWith("agy rate limited (429): RESOURCE_EXHAUSTED (code 429)");
		expect(h.exits).toEqual([]);
	});

	test("a bare 429 on a fingerprinted prompt is a prompt rejection, not a quota block", async () => {
		const h = harness();
		const driver = await h.start();
		const fingerprinted = await started(driver, "you are codex, an agent based on gpt-5 @bare429");
		expect(fingerprinted.status).toBe("error");
		expect(fingerprinted.error).toStartWith("agy prompt rejected (429)");
		expect(fingerprinted.error).not.toStartWith("agy rate limited (429)");
		await expectRetiredThenResumes(driver, h.lastPid());
	});

	test("a bare 429 on a plain prompt is still a real quota error", async () => {
		const bare = await started(await harness().start(), "@bare429");
		expect(bare.status).toBe("error");
		expect(bare.error).toStartWith("agy rate limited (429): ");
		expect(bare.error).toContain("RESOURCE_EXHAUSTED (code 429)");
	});

	test("a replacement child's first tool call emits its start and end (tool state resets on spawn)", async () => {
		const h = harness();
		const driver = await h.start();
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
	});

	test("stop during a retire: a parked prompt rejects instead of spawning a child under the stopped driver", async () => {
		const h = harness();
		const driver = await h.start();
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
		const one = await h.start();
		await started(one, "hello");
		const id = (await one.state()).sessionId;
		expect((await one.state()).sessionFile).toBe(id);
		await one.stop();
		const pointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8"));
		expect(pointer).toEqual({ conversationId: id });
		const two = await h.start();
		expect(await two.openSession()).toEqual({ resumed: true, sessionId: id });
		expect((await two.state()).sessionFile).toBe(id);
		await started(two, "again");
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBe(id);
		expect(h.inputs()).toEqual([`${FLOORS}\n\nhello`, "again"]);
		const logs = h.spawns().map((spawn) => flagOf(spawn.argv, "--log-file"));
		expect(new Set(logs).size).toBe(2);
	});

	test("an unknown conversation: the pointer goes and one new child starts a new conversation with floors", async () => {
		const h = harness();
		mkdirSync(h.sessionDir, { recursive: true });
		writeFileSync(join(h.sessionDir, "agy-conversation.json"), `${JSON.stringify({ conversationId: "lost-123" })}\n`);
		const driver = await h.start();
		const opened = await driver.openSession();
		expect(opened.resumed).toBe(false);
		expect(h.spawns().map((spawn) => flagOf(spawn.argv, "--conversation"))).toEqual(["lost-123", undefined]);
		expect(await started(driver, "go")).toMatchObject({ status: "completed" });
		expect(h.inputs()).toEqual([`${FLOORS}\n\ngo`]);
		const pointer = JSON.parse(readFileSync(join(h.sessionDir, "agy-conversation.json"), "utf8"));
		expect(pointer.conversationId).toBe(opened.sessionId);
	});

	test("abort ends the turn `aborted` once without a crash; the next prompt restarts on the same conversation", async () => {
		const h = harness();
		const driver = await h.start();
		await holdTurn(driver);
		const held = h.lastPid();
		await driver.abort();
		expect(h.finals.map((final) => final.status)).toEqual(["aborted"]);
		expect(h.finals[0]?.error).toBe("cancelled"); // nothing queued: no 미전달 suffix
		expect(h.finals[0]?.droppedSteers).toBeUndefined();
		expect(alive(held)).toBe(false);
		expect((await driver.state()).idle).toBe(true);
		expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
		expect(h.finals.map((final) => final.status)).toEqual(["aborted", "completed"]);
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toStartWith("fake-");
		expect(h.inputs().at(-1)).toBe("next");
		expect(h.exits).toEqual([]);
	});

	test("newSession mid-turn ends the turn `aborted` with cancelled=true and the next prompt runs", async () => {
		const h = harness();
		const driver = await h.start();
		await holdTurn(driver);
		const held = h.lastPid();
		expect(await driver.newSession()).toEqual({ cancelled: true });
		expect(h.finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled"]]);
		expect(alive(held)).toBe(false);
		expect((await driver.state()).idle).toBe(true);
		expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
	});

	test("abort returns while a detached descendant still holds stdout: exit settles on the code, not EOF", async () => {
		const h = harness();
		const driver = await h.start();
		await holdTurn(driver, "@hold-stdout");
		// The delta can reach the driver while the grandchild spawn is still in flight: wait for the fake's
		// log to prove the detached sleeper exists before aborting, or the test passes vacuously.
		await until(() => h.entries().some((entry) => entry.kind === "grand"), "the detached sleeper");
		const held = h.lastPid();
		await driver.abort();
		expect(h.finals.map((final) => final.status)).toEqual(["aborted"]);
		expect(h.finals[0]?.error).toBe("cancelled");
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
		const driver = await h.start();
		await holdTurn(driver);
		const held = h.lastPid();
		expect(await driver.switchSession("/x/resumed-conversation.jsonl")).toEqual({ cancelled: true });
		expect(h.finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled"]]);
		expect(alive(held)).toBe(false);
		expect((await driver.state()).idle).toBe(true);
		expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBe("resumed-conversation");
		expect(h.finals).toHaveLength(2);
	});

	test("an idle newSession is cancelled=false, kills the idle child, and the next prompt starts a fresh conversation", async () => {
		const h = harness();
		const driver = await h.start();
		await driver.openSession();
		expect(await driver.newSession()).toEqual({ cancelled: false });
		expect(await driver.newSession()).toEqual({ cancelled: false });
		expect(h.finals).toEqual([]);
		expect(await started(driver, "fresh")).toMatchObject({ status: "completed", text: "REPLY1:fresh" });
		expect(h.spawns()).toHaveLength(2);
		expect(flagOf(h.spawns()[1]?.argv, "--conversation")).toBeUndefined();
		expect(h.inputs()).toEqual([`${FLOORS}\n\nfresh`]);
	});

	test("a prompt started while a mid-turn newSession settles is not cancelled by it", async () => {
		const h = harness();
		const driver = await h.start();
		await holdTurn(driver);
		const rebound = driver.newSession();
		const survivor = started(driver, "survivor");
		expect(await rebound).toEqual({ cancelled: true });
		expect(await survivor).toMatchObject({ status: "completed", text: "REPLY1:survivor" });
		expect(h.finals.map((final) => final.status)).toEqual(["aborted", "completed"]);
		expect(h.inputs()).toEqual([`${FLOORS}\n\n@hold`, `${FLOORS}\n\nsurvivor`]);
	});

	test("the model list is the fixed model the state reports; another model and unknown cursors are refused", async () => {
		const h = harness();
		const driver = await h.start();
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
		const driver = await h.start({ model: "@crash-init" });
		await expect(driver.openSession()).rejects.toBeInstanceOf(OmpDriverError);
		await driver.stop();
		expect(h.exits).toEqual([]);
	});

	test("an empty result.response preserves streamed text in final and agy-last-answer.txt", async () => {
		const h = harness();
		const final = await started(await h.start(), "@empty-res");
		expect(final).toMatchObject({ status: "completed", text: "STREAMED-OK" });
		expect(readFileSync(join(h.sessionDir, AGY_LAST_ANSWER_FILE), "utf8")).toBe("STREAMED-OK");
	});

	test("abort with a steer queued ends the turn `aborted` and says the steer was not delivered", async () => {
		const h = harness();
		const driver = await h.start();
		await holdTurn(driver);
		await driver.steer("steered");
		await driver.steer("more");
		expect((await driver.state()).queuedMessageCount).toBe(2);
		await driver.abort();
		expect(h.finals.map((final) => [final.status, final.error])).toEqual([["aborted", "cancelled (steer 2건 미전달)"]]);
		expect(h.finals[0]?.droppedSteers).toBe(2);
		expect((await driver.state()).queuedMessageCount).toBe(0);
		expect(await started(driver, "next")).toMatchObject({ status: "completed", text: "REPLY1:next" });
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
		await holdTurn(driver);
		await driver.steer("lost follow-up");
		process.kill(h.lastPid(), "SIGKILL");
		expect(await exited.promise).toMatchObject({ expected: false });
		expect(warns).toContain("agy.print.child_died_steers_dropped");
		expect((await driver.state()).queuedMessageCount).toBe(0);
		await driver.stop();
	});

	test("stop() with a steer queued logs the dropped steer", async () => {
		const warns: string[] = [];
		const driver = await harness().start({
			log: { debug: () => {}, info: () => {}, warn: (event) => warns.push(event), error: () => {} },
		});
		await holdTurn(driver);
		await driver.steer("lost follow-up");
		await driver.stop();
		expect(warns).toContain("agy.print.stop_steers_dropped");
	});

	test("a SUCCESS result ending with agy's standalone quota line turns into a 429 error and retires the child", async () => {
		const h = harness();
		const driver = await h.start();
		const quota = await started(driver, "@end-quota");
		expect(quota.status).toBe("error");
		expect(quota.error).toBe(
			"agy rate limited (429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 15m59s.",
		);
		await expectRetiredThenResumes(driver, h.lastPid());
		expect(h.spawns()).toHaveLength(2);
	});

	test("a SUCCESS result ending with prose plus the quota line completes without tools, but is a 429 after a tool", async () => {
		const h = harness();
		const driver = await h.start();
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
		await expectRetiredThenResumes(driver, firstPid);
		expect(h.spawns()).toHaveLength(2);
	});

	test("newSession drops the old conversation's entries; the old cursor is unknown_since", async () => {
		const driver = await harness().start();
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
	});

	test("a lost conversation drops its transcript on the next prompt", async () => {
		const h = harness();
		const driver = await h.start();
		await started(driver, "one");
		await holdTurn(driver);
		await driver.abort();
		// The child is gone; the pointer now names a conversation agy no longer knows.
		writeFileSync(join(h.sessionDir, "agy-conversation.json"), `${JSON.stringify({ conversationId: "lost-123" })}\n`);
		expect(await started(driver, "two")).toMatchObject({ status: "completed", text: "REPLY1:two" });
		expect(flagOf(h.spawns().at(-1)?.argv, "--conversation")).toBeUndefined();
		const { entries } = await driver.entriesSince();
		expect(entries).toHaveLength(2);
		expect(entries[0]?.message).toMatchObject({ role: "user", content: "two" });
		expect((await driver.state()).messageCount).toBe(2);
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
	}

	test("a conversation past its rotateTokens budget rotates: rotated final, new child, floors again (r56 C-F4)", async () => {
		const h = harness();
		// The fake child reports 140 input tokens per turn (100 + 40 cache read): 280 hits the budget exactly.
		const driver = await h.start({ rotateTokens: 280 });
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
	});

	test("rotateTokens 0 disables rotation and hides context (r56 C-F4)", async () => {
		const h = harness();
		const driver = await h.start({ rotateTokens: 0 });
		for (const text of ["one", "two", "three"]) {
			const final = await started(driver, text);
			expect(final.usage).toMatchObject({ rotated: false });
		}
		expect(h.spawns()).toHaveLength(1);
		expect((await driver.state()).context).toBeUndefined();
	});

	test("an error turn does not rotate even past the budget (r56 C-F4)", async () => {
		const h = harness();
		const driver = await h.start({ rotateTokens: 280 });
		await started(driver, "first task");
		const failed = await started(driver, "@error");
		expect(failed).toMatchObject({ status: "error" });
		expect(failed.usage).toBeUndefined();
		expect(h.spawns()).toHaveLength(1);
		// The failed turn added no tokens, so the next turn reaches the budget and rotates.
		const third = await started(driver, "third");
		expect(third.usage).toMatchObject({ rotated: true });
	});
});

const ORIGIN = "discord/dm/200000000000000001";
const MODEL = "example/model";
const FOOTER = `${AGY_FALLBACK_FOOTER_HEAD} ${MODEL}으로 답함`;
const ROTATION = `${ROTATION_CONTEXT_HEADER}\n- 이전 질문: TEST-earlier question`;
const FALLBACK_BODY = "FALLBACK-BODY";
const NEXT_MESSAGE_NOTE = "다음 메시지부터";

/**
 * The inner agy driver: while `blocked`, start/openSession/prompt throw the all-exhausted error like the real driver
 * (`start()` marks itself started before the binding step throws). `midTurn429` ends the next turn with the last
 * account's 429 instead of answering, and `promptError` makes prompt fail with any other error.
 */
class FakeAgy extends FakeOmpDriver {
	blocked = false;
	midTurn429 = false;
	promptError: OmpDriverError | undefined;
	readonly #accounts: AgyAccountPool;
	readonly #clock: FakeClock;
	readonly #listeners = new Set<(final: OmpFinal) => void>();
	#turns = 0;

	constructor(options: FakeOmpDriverOptions, accounts: AgyAccountPool, clock: FakeClock) {
		super(options);
		this.#accounts = accounts;
		this.#clock = clock;
	}

	#exhausted(): OmpDriverError {
		return allAccountsExhaustedError(this.#accounts, this.#clock.now());
	}

	override async start(): Promise<void> {
		await super.start();
		if (this.blocked) throw this.#exhausted();
	}

	override async openSession(): Promise<OmpOpenResult> {
		if (this.blocked) throw this.#exhausted();
		return super.openSession();
	}

	override async prompt(text: string): Promise<string> {
		if (this.promptError !== undefined) throw this.promptError;
		if (this.blocked) throw this.#exhausted();
		if (!this.midTurn429) return super.prompt(text);
		this.calls.push(`prompt:${text}`);
		this.blocked = true;
		this.#turns += 1;
		const opRef = `agy_429_${this.#turns}`;
		// Never settle before `prompt()` has resolved: the final goes out on a later macrotask (same hop the fake
		// driver uses; there is no event to await because agy itself is simulated).
		setTimeout(() => {
			for (const listener of [...this.#listeners]) {
				listener({
					opRef,
					status: "error",
					text: "",
					error: "agy rate limited (429): 모든 계정 한도 소진 (TEST)",
				});
			}
		}, 0);
		return opRef;
	}

	override onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#listeners.add(listener);
		const off = super.onFinal(listener);
		return () => {
			this.#listeners.delete(listener);
			off();
		};
	}
}

/** The fallback child: counts `stop()` calls and can hold or fail `start()` / `prompt()`. */
class FakeFallback extends FakeOmpDriver {
	stops = 0;
	promptError: OmpDriverError | undefined;
	startGate: Promise<void> | undefined;
	readonly startEntered = Promise.withResolvers<void>();

	override async start(): Promise<void> {
		this.startEntered.resolve();
		if (this.startGate !== undefined) await this.startGate;
		// Like a real child: a `stop()` that arrives while the start is in flight kills it, so the start never completes.
		if (this.stops > 0) throw new OmpDriverError("not_started", "stopped while starting");
		return super.start();
	}

	override async prompt(text: string): Promise<string> {
		if (this.promptError !== undefined) throw this.promptError;
		return super.prompt(text);
	}

	override async stop(): Promise<void> {
		this.stops += 1;
		return super.stop();
	}
}

function count(text: string, part: string): number {
	return text.split(part).length - 1;
}

describe("AgyFallbackDriver through a real Mailbox", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let lines: string[];
	let answers: string[][];
	let failures: string[];
	let settleWaiters: Array<() => void>;
	let agy: FakeAgy;
	let wrapper: AgyFallbackDriver;
	let fallbacks: FakeFallback[];
	let fallbackOptions: FakeOmpDriverOptions;
	let configureFallback: (fallback: FakeFallback) => void;
	let startBlocked: boolean;
	let agyPromptError: OmpDriverError | undefined;
	let agyMidTurn429: boolean;
	let seq = 0;

	const accounts = {
		selectAvailable: (): AgyAccountEntry | null =>
			agy.blocked ? null : { name: "TEST-acct", tier: "primary", appDataDir: "TEST-acct-dir" },
		soonestReset: () => ({ name: "TEST-acct", until: clock.t + 3_600_000 }),
	};

	function msg(text: string): InboundRecord {
		const id = `m${++seq}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	/** Resolves when the mailbox next records an answer or a turn failure. */
	function settled(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		settleWaiters.push(resolve);
		return promise;
	}

	function signalSettled(): void {
		const waiters = settleWaiters;
		settleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Routes one message and waits until its turn was recorded and the mailbox is idle again. */
	async function turn(text: string): Promise<void> {
		const done = settled();
		await router.route(msg(text));
		await done;
		await router.mailbox(ORIGIN).sweepIdle();
	}

	function logged(event: string): string[] {
		return lines.filter((line) => line.includes(`event=${event} `) || line.endsWith(`event=${event}`));
	}

	/**
	 * Everything the Mailbox keeps about a failed turn: a final error's reason is in the notice, while a rejected
	 * `prompt()` reaches the owner as its error code only and keeps the message in the `dispatch_failed` log line.
	 */
	function failureEvidence(): string {
		return [...failures, ...logged("dispatch_failed"), ...logged("turn_failed")].join("\n");
	}

	function fallbackPrompts(): string[] {
		return fallbacks.flatMap((fallback) => fallback.calls.filter((call) => call.startsWith("prompt:")));
	}

	function allAnswersText(): string {
		return answers.map((parts) => parts.join("\n")).join("\n=====\n");
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-agy-fallback-"));
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		lines = [];
		answers = [];
		failures = [];
		settleWaiters = [];
		fallbacks = [];
		fallbackOptions = { respond: () => FALLBACK_BODY };
		configureFallback = () => undefined;
		startBlocked = false;
		agyPromptError = undefined;
		agyMidTurn429 = false;
		const recordAnswer = store.recordAnswer.bind(store);
		store.recordAnswer = (input) => {
			answers.push([...input.parts]);
			const result = recordAnswer(input);
			signalSettled();
			return result;
		};
		const recordTurnFailure = store.recordTurnFailure.bind(store);
		store.recordTurnFailure = (input) => {
			failures.push(input.notice);
			const result = recordTurnFailure(input);
			signalSettled();
			return result;
		};
		const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		const agyStore = new FakeSessionStore();
		const fallbackStore = new FakeSessionStore();
		router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			driverFactory: (originKey, sessionDir) => {
				agy = new FakeAgy(
					{ sessionDir, store: agyStore, respond: (prompt) => `AGY-ANSWER to ${prompt.length}` },
					accounts as unknown as AgyAccountPool,
					clock,
				);
				agy.blocked = startBlocked;
				agy.promptError = agyPromptError;
				agy.midTurn429 = agyMidTurn429;
				wrapper = new AgyFallbackDriver({
					agy,
					createFallback: () => {
						const fallback = new FakeFallback({ ...fallbackOptions, sessionDir, store: fallbackStore });
						configureFallback(fallback);
						fallbacks.push(fallback);
						return fallback;
					},
					fallbackModel: MODEL,
					accounts,
					now: () => clock.now(),
					rotationContext: () => ROTATION,
					log,
					originKey,
				});
				return wrapper;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("AC-2: all accounts blocked on a conversation turn", () => {
		test("the turn goes to the fallback through the Mailbox with the rotation context and one footer", async () => {
			await turn("first question");
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(fallbacks).toHaveLength(0);

			agy.blocked = true;
			await turn("second question");

			expect(fallbacks).toHaveLength(1);
			const prompts = fallbackPrompts();
			expect(prompts).toHaveLength(1);
			expect(prompts[0]?.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}`)).toBe(true);
			expect(prompts[0]).toContain("second question");
			expect(fallbacks[0]?.calls[0]).toBe("openSession");

			const delivered = (answers.at(-1) ?? []).join("\n");
			expect(count(delivered, FALLBACK_BODY)).toBe(1);
			expect(count(delivered, AGY_FALLBACK_FOOTER_HEAD)).toBe(1);
			expect(delivered).toContain(`${FALLBACK_BODY}\n\n${FOOTER}`);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);

			const used = logged("agy.fallback.used");
			expect(used).toHaveLength(1);
			expect(used[0]).toContain(`origin=${ORIGIN}`);
			expect(used[0]).toContain(`model=${MODEL}`);
			expect(used[0]).toContain("soonestReset=");
		});
	});

	describe("AC-3: cold start with every account already blocked", () => {
		test("start and openSession are swallowed and the first turn is answered by the fallback", async () => {
			startBlocked = true;
			await turn("cold question");

			expect(agy.calls.filter((call) => call.startsWith("prompt:"))).toEqual([]);
			expect(fallbackPrompts()).toHaveLength(1);
			expect(fallbackPrompts()[0]).toContain("cold question");
			const delivered = (answers.at(-1) ?? []).join("\n");
			expect(count(delivered, FALLBACK_BODY)).toBe(1);
			expect(count(delivered, AGY_FALLBACK_FOOTER_HEAD)).toBe(1);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);
			expect(logged("agy.fallback.used")).toHaveLength(1);
		});
	});

	describe("AC-4: no fallback unless the whole pool is exhausted", () => {
		test("a one-account 429 where agy continues stays on agy", async () => {
			// agy rotates to its next account itself: the pool still has one, so `blocked` stays false.
			await turn("rotating question");

			expect(fallbacks).toHaveLength(0);
			expect(agy.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(allAnswersText()).not.toContain(AGY_FALLBACK_FOOTER_HEAD);
			expect(logged("agy.fallback.used")).toEqual([]);
		});

		test("an unrelated agy error fails the turn and the fallback gets no prompt", async () => {
			agyPromptError = new OmpDriverError("rpc_error", "agy account pool unavailable: broken");
			const done = settled();
			await router.route(msg("question during outage"));
			await done;
			await router.mailbox(ORIGIN).sweepIdle();

			expect(fallbackPrompts()).toEqual([]);
			expect(failures).toHaveLength(1);
			expect(failureEvidence()).toContain("agy account pool unavailable");
			expect(answers).toEqual([]);
			expect(logged("agy.fallback.used")).toEqual([]);
		});

		test("the last account's 429 mid-turn fails that turn with a next-message hint and no fallback prompt", async () => {
			agyMidTurn429 = true;
			await turn("question hitting the limit");

			expect(fallbackPrompts()).toEqual([]);
			expect(failures).toHaveLength(1);
			const notice = failures[0] ?? "";
			const expectedEnd = `agy rate limited (429): 모든 계정 한도 소진 (TEST) ${NEXT_MESSAGE_NOTE} ${MODEL}로 답합니다`;
			expect(notice).toContain(expectedEnd);
			// The hint is the last part of the reason (what follows is the notice's own tail).
			expect(notice.indexOf(NEXT_MESSAGE_NOTE)).toBeGreaterThan(notice.indexOf("agy rate limited (429)"));
			expect(count(notice, NEXT_MESSAGE_NOTE)).toBe(1);
			expect(logged("agy.fallback.used")).toEqual([]);
		});
	});

	describe("AC-5: return to agy once an account frees up", () => {
		test("the next turn runs on agy with the rotation context, the idle fallback child is stopped silently", async () => {
			await turn("one");
			agy.blocked = true;
			await turn("two");
			expect(fallbacks).toHaveLength(1);
			expect(logged("agy.fallback.returned")).toEqual([]);

			agy.blocked = false;
			await turn("three");

			const agyPrompts = agy.calls.filter((call) => call.startsWith("prompt:"));
			expect(agyPrompts).toHaveLength(2);
			expect(agyPrompts[1]?.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}`)).toBe(true);
			expect(agyPrompts[1]).toContain("three");
			expect(fallbackPrompts()).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			const third = (answers.at(-1) ?? []).join("\n");
			expect(third).not.toContain(AGY_FALLBACK_FOOTER_HEAD);

			const returned = logged("agy.fallback.returned");
			expect(returned).toHaveLength(1);
			expect(returned[0]).toContain(`origin=${ORIGIN}`);
			expect(fallbacks[0]?.stops).toBeGreaterThanOrEqual(1);
			expect(logged("answer_entries_failed")).toEqual([]);

			// The stopped fallback child's exit must not look like a crash of the Mailbox's driver, and the lane keeps working.
			await turn("four");
			expect(logged("omp_exit")).toEqual([]);
			expect(failures).toEqual([]);
			expect(answers).toHaveLength(4);
			expect((answers.at(-1) ?? []).join("\n")).toContain("AGY-ANSWER");
		});
	});

	describe("AC-6: fallback failures, abort and new session", () => {
		const failureCases: Array<{
			name: string;
			reason: string;
			options?: FakeOmpDriverOptions;
			promptError?: OmpDriverError;
		}> = [
			{
				name: "a rejecting fallback prompt",
				reason: "fallback prompt boom",
				promptError: new OmpDriverError("rpc_error", "fallback prompt boom"),
			},
			{
				name: "a rejecting fallback start",
				reason: "fallback start boom",
				options: { startError: new OmpDriverError("omp_executable_missing", "fallback start boom") },
			},
			{
				name: "an error final of the fallback turn",
				reason: "fallback respond boom",
				options: {
					respond: () => {
						throw new Error("fallback respond boom");
					},
				},
			},
		];

		for (const { name, reason, options, promptError } of failureCases) {
			test(`${name} fails the turn naming the exhaustion and the fallback's reason`, async () => {
				startBlocked = true;
				if (options !== undefined) fallbackOptions = options;
				configureFallback = (fallback) => {
					fallback.promptError = promptError;
				};
				await turn("question that cannot be answered");

				expect(failures).toHaveLength(1);
				expect(failures[0]).toContain("모든 계정 한도 소진");
				expect(failures[0]).toContain(reason);
				expect(answers).toEqual([]);
				const failed = logged("agy.fallback.failed");
				expect(failed).toHaveLength(1);
				expect(failed[0]).toContain(`origin=${ORIGIN}`);
				expect(failed[0]).toContain(`model=${MODEL}`);
				expect(failed[0]).toContain(reason);
			});
		}

		test("abort while the fallback is still starting ends the turn aborted and leaves no fallback child", async () => {
			startBlocked = true;
			const gate = Promise.withResolvers<void>();
			const createdFallback = Promise.withResolvers<FakeFallback>();
			configureFallback = (fallback) => {
				fallback.startGate = gate.promise;
				createdFallback.resolve(fallback);
			};
			const finals: OmpFinal[] = [];
			const gotFinal = Promise.withResolvers<void>();
			const done = settled();
			try {
				const routed = router.route(msg("question to abort"));
				const created = await createdFallback.promise;
				await created.startEntered.promise;
				const off = wrapper.onFinal((final) => {
					finals.push(final);
					gotFinal.resolve();
				});

				// The fallback's start() is blocked here; the abort must still end the turn and leave no child.
				const aborting = wrapper.abort();
				gate.resolve();
				await aborting;
				await routed; // prompt() resolved with an opRef: the final arrived after it
				await gotFinal.promise;
				off();
				await done;
				await router.mailbox(ORIGIN).sweepIdle();

				expect(finals).toHaveLength(1);
				expect(finals[0]?.status).toBe("aborted");
				expect(created.stops).toBeGreaterThanOrEqual(1);
				// No child left: a stopped fake driver refuses every call with `not_started`.
				await expect(created.state()).rejects.toMatchObject({ code: "not_started" });
				expect(created.calls.filter((call) => call.startsWith("prompt:"))).toEqual([]);
			} finally {
				gate.resolve();
			}
		});

		test("newSession discards the fallback session so the next fallback turn starts a fresh one", async () => {
			startBlocked = true;
			await turn("before reset");
			expect(fallbacks).toHaveLength(1);

			await wrapper.newSession();
			expect(agy.calls).toContain("newSession");

			await turn("after reset");
			const sessionCalls = fallbacks.flatMap((fallback) =>
				fallback.calls.filter((call) => call === "openSession" || call === "newSession"),
			);
			expect(sessionCalls[0]).toBe("openSession");
			expect(sessionCalls.at(-1)).toBe("newSession");
			expect(fallbackPrompts()).toHaveLength(2);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);
		});

		test("a successful newSession clears a stale pending replay so the next prompt does not start another session", async () => {
			await turn("first question");
			// The first `/new` lands while every account is blocked: swallowed, pending = "new". The throw
			// happens before the fake records the call, so attempts are counted at the patch.
			let failOnce = true;
			let attempts = 0;
			const realNewSession = agy.newSession.bind(agy);
			agy.newSession = async () => {
				attempts += 1;
				if (failOnce) {
					failOnce = false;
					throw allAccountsExhaustedError(accounts as unknown as AgyAccountPool, clock.now());
				}
				return realNewSession();
			};
			await wrapper.newSession();
			expect(attempts).toBe(1);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(0);

			// Accounts free up; the second `/new` succeeds and must clear the stale pending flag.
			await wrapper.newSession();
			expect(attempts).toBe(2);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(1);

			// The next prompt binds to the session the second `/new` created, not a replayed one.
			await turn("after reset");
			expect(attempts).toBe(2);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(failures).toEqual([]);
		});
	});

	describe("compactSide (r56 C-F5)", () => {
		test("reports the live side: agy, fallback while accounts are blocked, agy again", async () => {
			await turn("first question");
			expect(wrapper.compactSide()).toBe("agy");
			agy.blocked = true;
			await turn("second question");
			expect(fallbacks).toHaveLength(1);
			expect(wrapper.compactSide()).toBe("fallback");
			agy.blocked = false;
			await turn("third question");
			expect(wrapper.compactSide()).toBe("agy");
		});
	});
});

test("createBotDriverFactory wraps a conversation's agy driver only when agyAccounts.fallbackModel is set", () => {
	const h = makeHome("jabbu-fallback-factory-");
	try {
		const clock = { now: () => 1_000_000 };
		const factoryFor = (
			fallbackModel: string | undefined,
			registerHostMcp?: Parameters<typeof createBotDriverFactory>[0]["registerHostMcp"],
		) =>
			createBotDriverFactory({
				getConfig: () => ({
					...h.config,
					agent: "agy",
					agyExecutable: "/bin/true",
					agyAccounts: { dir: join(h.dir, "accounts"), ...(fallbackModel === undefined ? {} : { fallbackModel }) },
				}),
				secretsDir: join(h.dir, "secrets"),
				personaFiles: {
					persona: join(h.dir, "workspace", "persona.md"),
					soul: join(h.dir, "workspace", "soul.md"),
					owner: join(h.dir, "workspace", "owner.md"),
					secrets: { secretsDir: join(h.dir, "secrets"), configFile: h.config.configPath },
				},
				onPersonaError: () => {},
				clock,
				log: createLogger({ sink: () => {}, clock, redact }),
				ompModel: {},
				cwdFor: () => h.config.workspaceDir,
				peerTouched: () => false,
				floorsSurfaceFor: () => ({}),
				hostToolsFor: () => [],
				answerDialogsFor: () => undefined,
				rotationContextFor: () => null,
				botRpcEnv: () => ({ env: {} }),
				taskDriver: () => new FakeOmpDriver(),
				...(registerHostMcp === undefined ? {} : { registerHostMcp }),
			});
		expect(factoryFor(undefined)(ORIGIN, join(h.dir, "sessions", "a"))).toBeInstanceOf(AgyOmpDriver);
		expect(factoryFor(MODEL)(ORIGIN, join(h.dir, "sessions", "b"))).toBeInstanceOf(AgyFallbackDriver);
		// hasHostTools is true here; the fallback still gets its own tool-less prompt render (qa-ai n=49).
		const hostMcp: Parameters<typeof createBotDriverFactory>[0]["registerHostMcp"] = () => ({
			descriptor: { type: "http", name: "jabbu-host-tools", url: "http://127.0.0.1:1/mcp", headers: [] },
			revoke: () => {},
		});
		expect(factoryFor(MODEL, hostMcp)(ORIGIN, join(h.dir, "sessions", "c"))).toBeInstanceOf(AgyFallbackDriver);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

describe("fallbackSystemPrompt (qa-ai n=49)", () => {
	const inputFor = (renderSystemPrompt?: (hostTools: boolean) => string): CreateOriginDriverInput =>
		({
			origin: ORIGIN,
			sessionDir: "/tmp/sessions/e1",
			systemPrompt: "PROMPT-WITH-TOOLS",
			unattended: false,
			...(renderSystemPrompt === undefined ? {} : { renderSystemPrompt }),
		}) as CreateOriginDriverInput;

	test("re-renders with hostTools:false and otherwise keeps the agy prompt", () => {
		const seen: boolean[] = [];
		const reRendered = fallbackSystemPrompt(
			inputFor((hostTools) => {
				seen.push(hostTools);
				return hostTools ? "TOOLS" : "NO-TOOLS";
			}),
		);
		expect(reRendered).toBe("NO-TOOLS");
		expect(seen).toEqual([false]);
		expect(fallbackSystemPrompt(inputFor())).toBe("PROMPT-WITH-TOOLS");
	});

	test("fallbackSystemPromptArgs: the re-rendered prompt becomes an owner-only file path in the fallback's session dir, not argv text", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-fallback-args-"));
		try {
			const big = `NO-TOOLS\n${"소울".repeat(50_000)}`;
			const args = fallbackSystemPromptArgs(
				join(dir, "omp-fallback"),
				inputFor(() => big),
			);
			expect(args).toEqual(["--append-system-prompt", join(dir, "omp-fallback", "system-prompt.md")]);
			expect(readFileSync(args[1] as string, "utf8")).toBe(big);
			expect(statSync(args[1] as string).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hostTools:false drops every host tool line and adds the no-tools text", () => {
		const h = makeHome("jabbu-fallback-prompt-");
		try {
			const clock = { now: () => 1_000_000 };
			const render = (hostTools: boolean) =>
				spawnSystemPrompt({
					secretsDir: join(h.dir, "secrets"),
					originKey: ORIGIN,
					sessionDir: join(h.dir, "sessions", "e1"),
					hostTools,
					now: clock.now(),
					log: createLogger({ sink: () => {}, clock, redact }),
				});
			const withTools = render(true);
			const without = render(false);
			expect(withTools).toContain("jabbu_request_approval");
			expect(without).not.toContain("jabbu_request_approval");
		} finally {
			rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

async function* chunks(...parts: number[][]): AsyncGenerator<Uint8Array> {
	for (const part of parts) yield Uint8Array.from(part);
}

const read = async (limit: number, ...parts: number[][]): Promise<string> => {
	const owner = { stderr: "" };
	await readTail(chunks(...parts), owner, limit);
	return owner.stderr;
};

const EMOJI = [0xf0, 0x9f, 0x98, 0x80]; // U+1F600, one surrogate pair

test("readTail decodes a character split across chunks whole", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f], [0x98, 0x80, 0x42])).toBe("A😀B");
	expect(await read(100, [0xf0], [0x9f], [0x98], [0x80])).toBe("😀");
});

test("readTail flushes an incomplete sequence at EOF to U+FFFD, like one-shot decoding", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe("A\uFFFD");
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe(new TextDecoder().decode(Uint8Array.from([0x41, 0xf0, 0x9f])));
});

test("readTail with no output leaves stderr empty", async () => {
	expect(await read(100)).toBe("");
	expect(await read(100, [])).toBe("");
});

test("readTail's rolling window never starts on an orphaned low half, across appends", async () => {
	const owner = { stderr: "" };
	const seen: string[] = [];
	async function* feed(): AsyncGenerator<Uint8Array> {
		// 3 + pair + 7 units, limit 8: the third append cuts the window exactly between the pair's halves.
		for (const part of [new Array<number>(3).fill(0x42), EMOJI, new Array<number>(7).fill(0x42)]) {
			yield Uint8Array.from(part);
			await Promise.resolve();
			seen.push(owner.stderr);
		}
	}
	await readTail(feed(), owner, 8);
	expect(seen[1]).toBe("BBB😀");
	expect(owner.stderr).toBe("BBBBBBB");
	for (const tail of [...seen, owner.stderr]) expect(tail).not.toMatch(/^[\uDC00-\uDFFF]/);
});

test("keepTail keeps a whole pair when the cut lands before it and drops only the orphaned half when it lands inside", () => {
	expect(keepTail("AAA😀BB", 4)).toBe("😀BB");
	expect(keepTail("AAA😀BB", 3)).toBe("BB");
	expect(keepTail("AB", 5)).toBe("AB");
	expect(keepTail("", 5)).toBe("");
});
