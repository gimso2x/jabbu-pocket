import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StallEscalation } from "../src/core/mailbox";
import { OWNER_STOPPED_TEXT } from "../src/core/mailbox-notices";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { type InboundRecord, MONITOR_STALL_ABORT_MS, STALL_NOTIFY_MS } from "../src/core/types";
import { createLogger } from "../src/log";
import { OMP_LAST_ANSWER_FILE } from "../src/omp/agy-last-answer";
import { costWarningText } from "../src/omp/cost-warning";
import {
	type OmpDialogAnswerer,
	type OmpDialogResponse,
	OmpDriverError,
	type OmpEntries,
	type OmpEvent,
	type OmpFinal,
} from "../src/omp/driver";
import { buildChildEnv, buildScrubbedChildEnv, NONINTERACTIVE_GIT_ENV } from "../src/omp/env";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import {
	RpcOmpDriver,
	type RpcOmpDriverOptions,
	TAIL_HOLD_MAX_MS,
	TAIL_STATE_FRESH_MS,
	TAIL_WAIT_MS,
} from "../src/omp/rpc-driver";
import { buildRpcArgs, leafIdViaCursor } from "../src/omp/rpc-helpers";
import { ExtensionUiTap } from "../src/omp/rpc-ui-tap";
import { redact } from "../src/redact";
import type { HostToolDef } from "../src/safety/host-tools";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("omp-driver", () => {
	const tempDirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);
	afterAll(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});
	/** Teardown each test registers (drivers, routers), run in registration order after it, even when it failed. */
	const stops: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const stop of stops.splice(0)) await stop();
	});

	/** Starts `driver` and stops it after the test. */
	async function startTracked<T extends { start(): Promise<void>; stop(): Promise<void> }>(driver: T): Promise<T> {
		await driver.start();
		stops.push(() => driver.stop());
		return driver;
	}

	/** An omp whose `--version` answers only once `release()` writes its gate FIFO. */
	function gatedOmpExecutable(dir: string): { path: string; release: () => Promise<void> } {
		const path = join(dir, "omp");
		const gate = join(dir, "version-gate");
		spawnSync("mkfifo", [gate]);
		writeFileSync(path, `#!/bin/sh\nread go < '${gate}'\necho omp/19.0.0\n`);
		chmodSync(path, 0o755);
		return { path, release: () => writeFile(gate, "go\n") };
	}

	function nextFinal(driver: FakeOmpDriver): Promise<OmpFinal> {
		const { promise, resolve } = Promise.withResolvers<OmpFinal>();
		const off = driver.onFinal((final) => {
			off();
			resolve(final);
		});
		return promise;
	}

	test("buildChildEnv strips SLACK_/DISCORD_/JABBU_ and adds extras", () => {
		const env = buildChildEnv(
			{ OMP_WIKI_NOTE_DISABLE: "1" },
			{
				PATH: "/bin",
				SLACK_BOT_TOKEN: "x",
				DISCORD_BOT_TOKEN: "d",
				JABBU_HOME: "y",
				JABBU: "keep-not-prefixed",
				HOME: "/h",
				GIT_EDITOR: "vim",
				GIT_SEQUENCE_EDITOR: "nano",
				GIT_TERMINAL_PROMPT: "1",
				GCM_INTERACTIVE: "Always",
				GONE: undefined,
			},
		);
		expect(env).toEqual({
			PATH: "/bin",
			JABBU: "keep-not-prefixed",
			HOME: "/h",
			...NONINTERACTIVE_GIT_ENV,
			OMP_WIKI_NOTE_DISABLE: "1",
		});
		expect(buildChildEnv({ GIT_EDITOR: "ed" }, { GIT_EDITOR: "vim" }).GIT_EDITOR).toBe("ed");
		expect(() => buildChildEnv({ SLACK_X: "1" }, {})).toThrow(OmpDriverError);
		expect(() => buildChildEnv({ DISCORD_BOT_TOKEN: "1" }, {})).toThrow(OmpDriverError);
		expect(buildChildEnv({}, { LD_PRELOAD: "/x.so", DYLD_INSERT_LIBRARIES: "/y", KEEP: "1" })).toEqual({
			KEEP: "1",
			...NONINTERACTIVE_GIT_ENV,
		});
		expect(() => buildChildEnv({ LD_PRELOAD: "/x.so" }, {})).toThrow(OmpDriverError);
	});

	test("RpcOmpDriver fails fast with omp_executable_missing (no spawn, no retry)", async () => {
		const dir = tempDir("jabbu-missing-");
		const driver = new RpcOmpDriver({ ompExecutable: join(dir, "no-such-omp"), cwd: dir, sessionDir: join(dir, "s") });
		const started = performance.now();
		const error = await driver.start().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(OmpDriverError);
		expect(error).toMatchObject({ code: "omp_executable_missing" });
		expect(performance.now() - started).toBeLessThan(1000);
		expect(driver.pid).toBeUndefined();
	});

	test("RpcOmpDriver refuses an executable whose --version is not omp/<x.y.z>, before any spawn", async () => {
		const dir = tempDir("jabbu-notomp-");
		const peer = new FakeOmpPeer();
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir, "1.4.4"),
			cwd: dir,
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
		});
		const error = await driver.start().catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "omp_executable_missing" });
		expect(String(error)).toContain("did not print omp/<version>");
		expect(peer.spawned).toEqual([]);
	});

	test("RpcOmpDriver starts the executable itself (no bun in front) with the RPC argv and the child env", async () => {
		const dir = tempDir("jabbu-argv-");
		const peer = new FakeOmpPeer();
		const ompExecutable = fakeOmpExecutable(dir);
		const driver = new RpcOmpDriver({
			ompExecutable,
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			provider: "p",
			model: "m",
			thinking: "low",
			baseOverlayConfig: hostedOmpOverlayPath(),
			overlayConfig: "/o.yml",
			extraArgs: ["--append-system-prompt", "S"],
			env: { OMP_WIKI_NOTE_DISABLE: "1" },
			baseEnv: { PATH: process.env.PATH, SLACK_BOT_TOKEN: "xoxb-TEST-0" },
			spawn: peer.spawn,
		});
		await startTracked(driver);
		expect(peer.spawned[0]?.argv).toEqual([
			ompExecutable,
			"--mode",
			"rpc",
			"--no-title",
			"--provider",
			"p",
			"--model",
			"m",
			"--session-dir",
			join(dir, "s"),
			"--config",
			hostedOmpOverlayPath(),
			"--config",
			"/o.yml",
			"--thinking",
			"low",
			"--append-system-prompt",
			"S",
		]);
		expect(peer.spawned[0]?.options).toEqual({
			cwd: join(dir, "ws"),
			env: { PATH: process.env.PATH ?? "", ...NONINTERACTIVE_GIT_ENV, OMP_WIKI_NOTE_DISABLE: "1" },
		});
	});

	test("buildScrubbedChildEnv strips credential variables including marker-less *_KEY while keeping runtime vars and extras", () => {
		const env = buildScrubbedChildEnv(
			{ LC_ALL: "C", EXPLICIT_KEY: "allowed-extra" },
			{
				PATH: "/usr/bin",
				HOME: "/home/u",
				TMPDIR: "/tmp",
				DOCKER_HOST: "unix:///var/run/docker.sock",
				SSH_AUTH_SOCK: "/tmp/ssh.sock",
				OMP_PROFILE: "bot",
				DISCORD_BOT_TOKEN: "disc-TEST-0",
				ANTHROPIC_API_KEY: "sk-ant-TEST-0",
				OPENAI_API_KEY: "sk-TEST-0",
				AZURE_ANTHROPIC_KEY: "az-TEST-0",
				FAL_KEY: "fal-TEST-0",
				OPENAI_KEY: "ok-TEST-0",
				GEMINI_KEY: "gk-TEST-0",
				AWS_ACCESS_KEY_ID: "AKIA-TEST-0",
				GH_TOKEN: "gho-TEST-0",
				DB_PASSWORD: "pw-TEST-0",
				SERVICE_PASSWD: "pw2-TEST-0",
				GOOGLE_CREDENTIALS: "/tmp/creds.json",
				DATABASE_URL: "postgres://TEST-0",
				AUTHORIZATION: "Bearer TEST-0",
				API_KEY: "raw-TEST-0",
				TOKEN: "raw-TEST-0",
				SECRET: "raw-TEST-0",
				GONE: undefined,
			},
		);
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/home/u",
			TMPDIR: "/tmp",
			DOCKER_HOST: "unix:///var/run/docker.sock",
			SSH_AUTH_SOCK: "/tmp/ssh.sock",
			OMP_PROFILE: "bot",
			LC_ALL: "C",
			EXPLICIT_KEY: "allowed-extra",
		});
		expect(() => buildScrubbedChildEnv({ JABBU_HOME: "/x" }, {})).toThrow(OmpDriverError);
	});

	test("hosted overlay AC-1: buildRpcArgs reads src/omp/hosted-overlay.yml ahead of the owner's overlay, with or without one", () => {
		const hosted = hostedOmpOverlayPath();
		expect(hosted).toBe(join(import.meta.dir, "..", "src", "omp", "hosted-overlay.yml"));
		expect(existsSync(hosted)).toBe(true);
		expect(Bun.YAML.parse(readFileSync(hosted, "utf8"))).toEqual({
			lsp: {
				shared: false,
				lazy: true,
				diagnosticsOnWrite: false,
				diagnosticsOnEdit: false,
				formatOnWrite: false,
			},
			mcp: { shared: false },
			tools: { textToolCalls: false },
		});
		const base = { ompExecutable: "omp", cwd: "/ws", sessionDir: "/s" };
		expect(buildRpcArgs({ ...base, baseOverlayConfig: hosted }, false)).toEqual([
			"--mode",
			"rpc",
			"--no-title",
			"--session-dir",
			"/s",
			"--config",
			hosted,
		]);
		expect(buildRpcArgs({ ...base, baseOverlayConfig: hosted, overlayConfig: "/o.yml" }, false).slice(-4)).toEqual([
			"--config",
			hosted,
			"--config",
			"/o.yml",
		]);
	});

	test("FakeOmpDriver: entriesSince is strict and returns leafId", async () => {
		const driver = await startTracked(new FakeOmpDriver());
		const seeded = await driver.entriesSince();
		expect(seeded.entries.length).toBeGreaterThan(0); // like real omp, a fresh session already has entries
		expect(seeded.leafId).toBe(seeded.entries.at(-1)?.id ?? null);

		const before = await driver.leafId();
		const done = nextFinal(driver);
		await driver.prompt("hello");
		const final = await done;
		expect(final.status).toBe("completed");

		const since = await driver.entriesSince(before ?? undefined);
		expect(since.entries.map((e) => e.message?.role)).toEqual(["user", "assistant"]);
		expect(since.leafId).toBe(since.entries.at(-1)?.id ?? null);

		const leaf = await driver.leafId();
		expect((await driver.entriesSince(leaf ?? undefined)).entries).toEqual([]);
		const rejection = await driver.entriesSince("nope").catch((e: unknown) => e);
		expect(rejection).toBeInstanceOf(OmpDriverError);
		expect(rejection).toMatchObject({ code: "unknown_since" });
	});

	test("FakeOmpDriver: onFinal never precedes prompt resolution; prompt while busy rejects", async () => {
		const driver = await startTracked(new FakeOmpDriver({ holdTurns: true }));
		const order: string[] = [];
		driver.onFinal(() => order.push("final"));
		const opRef = await driver.prompt("a");
		order.push(`prompt:${opRef}`);
		await driver.steer("b");
		await expect(driver.prompt("overlap")).rejects.toMatchObject({ code: "rpc_error" });
		const done = nextFinal(driver);
		driver.release();
		const final = await done;
		expect(order).toEqual([`prompt:${opRef}`, "final"]);
		expect(final.text).toContain("b");
	});

	test("FakeOmpDriver: sessions persist across stop/start through a shared store", async () => {
		const store = new FakeSessionStore();
		const first = await startTracked(new FakeOmpDriver({ store, sessionDir: "d" }));
		const done = nextFinal(first);
		await first.prompt("one");
		await done;
		const leaf = await first.leafId();
		await first.stop();

		const second = await startTracked(new FakeOmpDriver({ store, sessionDir: "d" }));
		expect((await second.openSession()).resumed).toBe(true);
		expect(await second.leafId()).toBe(leaf);
	});

	test("FakeOmpDriver: state() counts steers queued mid-turn and clears them when the turn ends", async () => {
		const driver = await startTracked(new FakeOmpDriver({ holdTurns: true }));
		expect((await driver.state()).queuedMessageCount).toBe(0);
		await driver.prompt("first");
		await driver.steer("second");
		await driver.steer("third");
		expect((await driver.state()).queuedMessageCount).toBe(2);
		const done = nextFinal(driver);
		driver.release();
		await done;
		expect((await driver.state()).queuedMessageCount).toBe(0);
		// An idle steer starts no turn, so it is never queued.
		await driver.steer("idle");
		expect((await driver.state()).queuedMessageCount).toBe(0);
	});

	/** Prompts "hi" on a driver whose turn throws: the final is `error` with `error`, and the driver is idle again. */
	async function expectErroredTurn(driver: FakeOmpDriver, error: string, beforeFinal?: () => Promise<void>) {
		const done = nextFinal(driver);
		const opRef = await driver.prompt("hi");
		await beforeFinal?.();
		expect(await done).toEqual({ opRef, status: "error", text: "", error });
		expect((await driver.state()).idle).toBe(true);
	}

	test("FakeOmpDriver: a throwing respond ends the turn `error` and the driver takes the next prompt", async () => {
		const driver = new FakeOmpDriver({
			respond: (prompt) => {
				if (prompt === "hi") throw new Error("boom");
				return `ECHO ${prompt}`;
			},
		});
		await expectErroredTurn(await startTracked(driver), "Error: boom");
		const second = nextFinal(driver);
		await driver.prompt("again");
		expect(await second).toMatchObject({ status: "completed", text: "ECHO again" });
	});

	test("FakeOmpDriver: a throwing script with messageEvents ends the turn `error` and untilScripted() resolves", async () => {
		const driver = new FakeOmpDriver({
			messageEvents: true,
			script: () => {
				throw new Error("script boom");
			},
		});
		await expectErroredTurn(await startTracked(driver), "Error: script boom", () => driver.untilScripted());
	});

	test("FakeOmpDriver: a throwing turnUsage ends the turn `error` instead of hanging on the final", async () => {
		const driver = new FakeOmpDriver({
			turnUsage: () => {
				throw new Error("usage boom");
			},
		});
		await expectErroredTurn(await startTracked(driver), "Error: usage boom");
	});

	test("FakeOmpDriver: a throwing script without messageEvents emits agent_end once and an error final", async () => {
		const driver = new FakeOmpDriver({
			script: () => {
				throw new Error("script boom");
			},
		});
		await startTracked(driver);
		const events: string[] = [];
		driver.onEvent((event) => events.push(event.type));
		await expectErroredTurn(driver, "Error: script boom");
		expect(events).toEqual(["agent_start", "agent_end"]);
	});

	test("FakeOmpDriver: setThinking rejects a level the model does not offer", async () => {
		const driver = await startTracked(new FakeOmpDriver({ thinkingLevels: ["off", "low"] }));
		expect(await driver.thinkingLevels()).toEqual(["off", "low"]);
		await expect(driver.setThinking("medium")).rejects.toMatchObject({ code: "rpc_error" });
		await expect(driver.setThinking("medium")).rejects.toThrow('Thinking level "medium" is not offered');
		expect(driver.calls).not.toContain("setThinking:medium");
		await driver.setThinking("low");
		expect((await driver.state()).thinking).toBe("low");

		const stock = await startTracked(new FakeOmpDriver());
		await expect(stock.setThinking("xhigh")).rejects.toThrow('Thinking level "xhigh" is not offered');
		await stock.setThinking("high");
		expect((await stock.state()).thinking).toBe("high");
	});

	/** In-memory get_entries mirroring omp's selectRpcEntries: delta after `since`, unknown cursor rejects. */
	function fakeGetEntries(session: OmpEntries["entries"], calls: Array<string | undefined>) {
		return async (since?: string): Promise<OmpEntries> => {
			calls.push(since);
			const index = since === undefined ? -1 : session.findIndex((entry) => entry.id === since);
			if (since !== undefined && index === -1) {
				throw new OmpDriverError("unknown_since", `Unknown entries cursor: ${since}`);
			}
			return { entries: session.slice(index + 1), leafId: session.at(-1)?.id ?? null };
		};
	}

	test("leafIdViaCursor reads get_entries(since=cursor) and re-seeds the cache on unknown_since", async () => {
		const calls: Array<string | undefined> = [];
		const session: OmpEntries["entries"] = [{ id: "e1", type: "message" }];
		const getEntries = fakeGetEntries(session, calls);
		const cache: { since?: string } = {};

		// First read has no cursor yet: one full read, leafId cached.
		expect(await leafIdViaCursor(getEntries, cache)).toBe("e1");
		expect(calls).toEqual([undefined]);
		expect(cache.since).toBe("e1");

		// Growth between reads: only the delta moves through the pipe.
		session.push({ id: "e2", type: "message" }, { id: "e3", type: "message" });
		expect(await leafIdViaCursor(getEntries, cache)).toBe("e3");
		expect(calls).toEqual([undefined, "e1"]);

		// Cursor gone (session switch / compaction): one full read, cache re-seeded from it.
		session.length = 0;
		session.push({ id: "x1", type: "message" });
		expect(await leafIdViaCursor(getEntries, cache)).toBe("x1");
		expect(calls).toEqual([undefined, "e1", "e3", undefined]);

		// Empty session: leafId null is never fed back as a cursor (omp treats only an absent since as "everything").
		session.length = 0;
		expect(await leafIdViaCursor(getEntries, cache)).toBeNull();
		expect(calls).toEqual([undefined, "e1", "e3", undefined, "x1", undefined]);
		expect(cache.since).toBeUndefined();
	});

	test("leafIdViaCursor propagates other errors and leaves the cache untouched", async () => {
		const calls: Array<string | undefined> = [];
		const cache: { since?: string } = { since: "e1" };
		const getEntries = async (since?: string): Promise<OmpEntries> => {
			calls.push(since);
			throw new OmpDriverError("rpc_error", "child died");
		};
		const error = await leafIdViaCursor(getEntries, cache).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(OmpDriverError);
		expect(error).toMatchObject({ code: "rpc_error" });
		expect(calls).toEqual(["e1"]);
		expect(cache.since).toBe("e1");
	});

	/** An `ExtensionUiTap` with its events and replies collected; `untilReplies` resolves once `count` were written. */
	function uiTap(answer?: OmpDialogAnswerer) {
		const events: OmpEvent[] = [];
		const replies: Array<Record<string, unknown>> = [];
		let wanted: { count: number; resolve: () => void } | undefined;
		const tap = new ExtensionUiTap(
			(event) => events.push(event),
			(frame) => {
				replies.push(frame);
				if (wanted !== undefined && replies.length >= wanted.count) wanted.resolve();
			},
			answer,
		);
		const send = (frame: Record<string, unknown>) => tap.frame({ type: "extension_ui_request", ...frame });
		const untilReplies = (count: number): Promise<void> => {
			if (replies.length >= count) return Promise.resolve();
			const reached = Promise.withResolvers<void>();
			wanted = { count, resolve: reached.resolve };
			return reached.promise;
		};
		return { tap, events, replies, send, untilReplies };
	}

	test("ExtensionUiTap without an answerer emits every request and instantly cancels every dialog", () => {
		const { tap, events, replies, send } = uiTap();
		const dialogs = ["select", "confirm", "input", "editor", "ask"];
		dialogs.forEach((method, index) => {
			send({ method, id: `u${index + 1}` });
		});
		send({ method: "setWidget", id: "u8" }); // fire-and-forget notice: no response
		send({ method: "form", id: "u9", html: "<form></form>" }); // unknown method (omp 19.1 ask): cancelled, not left hanging
		tap.frame({ type: "message.update", seq: 3 }); // not a UI request: no event
		send({}); // no method/id: emitted once, never answered
		expect(events).toEqual([
			...dialogs.map((method, index) => ({ type: "extension_ui_request", method, id: `u${index + 1}` })),
			{ type: "extension_ui_request", method: "setWidget", id: "u8" },
			{ type: "extension_ui_request", method: "form", id: "u9" },
			{ type: "extension_ui_request", method: undefined, id: undefined },
		]);
		expect(replies).toEqual([
			...dialogs.map((_method, index) => ({ type: "extension_ui_response", id: `u${index + 1}`, cancelled: true })),
			{ type: "extension_ui_response", id: "u9", cancelled: true },
		]);
	});

	test("ExtensionUiTap hands dialogs to the answerer and writes its response; undefined, a throw or a bad frame is cancelled", async () => {
		const seen: string[] = [];
		const live = uiTap(async (request) => {
			seen.push(request.method);
			if (request.method === "select") return { value: request.options[1] ?? "" };
			if (request.method === "confirm") return undefined;
			throw new Error("boom");
		});
		live.send({ method: "select", id: "u1", title: "t", options: ["a", "b"] });
		live.send({ method: "confirm", id: "u2", title: "t", message: "m" });
		live.send({ method: "input", id: "u3", title: "t" });
		live.send({ method: "select", id: "u4", title: "t" }); // no options: never reaches the answerer
		live.send({ method: "notify", id: "u5", message: "hi" }); // not a dialog: no response
		await live.untilReplies(4);
		live.tap.close();
		expect(seen).toEqual(["select", "confirm", "input"]);
		expect(new Set(live.replies.map((frame) => JSON.stringify(frame)))).toEqual(
			new Set(
				[
					{ type: "extension_ui_response", id: "u4", cancelled: true },
					{ type: "extension_ui_response", id: "u1", value: "b" },
					{ type: "extension_ui_response", id: "u2", cancelled: true },
					{ type: "extension_ui_response", id: "u3", cancelled: true },
				].map((frame) => JSON.stringify(frame)),
			),
		);
	});

	test("ExtensionUiTap: a select frame carries omp's selectionMarker to the answerer, and none when omp sends none", async () => {
		const seen: unknown[] = [];
		const live = uiTap(async (request) => {
			seen.push(request.method === "select" ? request.selectionMarker : "n/a");
			return { cancelled: true };
		});
		live.send({ method: "select", id: "u1", title: "t", options: ["a"], selectionMarker: "checkbox" });
		live.send({ method: "select", id: "u2", title: "t", options: ["a"] });
		await live.untilReplies(2);
		expect(new Set(seen)).toEqual(new Set(["checkbox", undefined]));
	});

	test("ExtensionUiTap: omp's cancel aborts the waiting answer and its late response is never written", async () => {
		const late = Promise.withResolvers<OmpDialogResponse>();
		const aborted = Promise.withResolvers<void>();
		const live = uiTap(async (_request, signal) => {
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			return late.promise;
		});
		live.send({ method: "select", id: "u1", title: "t", options: ["a"] });
		live.send({ method: "cancel", id: "c1", targetId: "u1" });
		await aborted.promise;
		late.resolve({ value: "a" });
		await late.promise;
		expect(live.replies).toEqual([]);
	});

	test("ExtensionUiTap: close() aborts every waiting answer (the child is gone)", async () => {
		const aborted = Promise.withResolvers<void>();
		const live = uiTap(async (_request, signal) => {
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			return Promise.withResolvers<OmpDialogResponse>().promise;
		});
		live.send({ method: "confirm", id: "u1", title: "t", message: "m" });
		live.tap.close();
		await aborted.promise;
		expect(live.replies).toEqual([]);
	});

	test("ExtensionUiTap: a prompt that never answers leaves no command_output for the next prompt (r47 D-F5)", () => {
		const outputs: Array<{ id: string; output: string }> = [];
		const tap = new ExtensionUiTap(
			() => {},
			() => {},
			undefined,
			(id, output) => outputs.push({ id, output }),
		);
		// First prompt runs a local command, then its response never arrives (timeout): no response frame
		// splices the buffer, and endPrompt only clears notices.
		tap.beginPrompt();
		tap.frame({ type: "command_output", text: "Usage: 12 requests" });
		tap.endPrompt();
		// The next prompt starts with an empty buffer: its answer is its own output only.
		tap.beginPrompt();
		tap.frame({ type: "command_output", text: "Cost: $0.10" });
		tap.frame({ type: "response", id: "req_2", command: "prompt", success: true, data: { agentInvoked: false } });
		expect(outputs).toEqual([{ id: "req_2", output: "Cost: $0.10" }]);
	});

	/** A driver over a fake peer (stopped after the test), its finals, warn lines and a barrier proving stdout was read. */
	async function startPeerDriver(
		peer = new FakeOmpPeer(),
		extra: Partial<RpcOmpDriverOptions> = {},
		dir = tempDir("jabbu-peer-"),
	) {
		const warns: string[] = [];
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
			log: createLogger({ sink: (line) => warns.push(line), clock: { now: () => 0 }, redact }),
			...extra,
		});
		await startTracked(driver);
		const finals: OmpFinal[] = [];
		const finalWaiters: Array<{ count: number; resolve: () => void }> = [];
		driver.onFinal((final) => {
			finals.push(final);
			for (const waiter of finalWaiters.filter((w) => finals.length >= w.count)) waiter.resolve();
		});
		/** Resolves once `count` finals arrived. */
		const untilFinals = (count: number): Promise<void> => {
			if (finals.length >= count) return Promise.resolve();
			const reached = Promise.withResolvers<void>();
			finalWaiters.push({ count, resolve: reached.resolve });
			return reached.promise;
		};
		let barrier = 0;
		/** Resolves once every line written so far was read: a notify frame pushed last comes back as an event. */
		const readAll = (): Promise<void> => {
			const id = `barrier-${++barrier}`;
			const seen = Promise.withResolvers<void>();
			const off = driver.onEvent((event) => {
				if (event.type === "extension_ui_request" && event.id === id) {
					off();
					seen.resolve();
				}
			});
			peer.push({ type: "extension_ui_request", method: "notify", id });
			return seen.promise;
		};
		return { driver, peer, finals, untilFinals, warns, readAll, dir };
	}

	const promptResult = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
		type: "prompt_result",
		id,
		agentInvoked: true,
		status,
		sessionSettled: true,
		...extra,
	});

	/** omp's `get_state` data: `isSettled`/`queuedMessageCount` from the knobs, the rest as the fake peer's default. */
	function stateData(knobs: { settled: boolean; queued?: number }, extra: Record<string, unknown> = {}) {
		return {
			data: {
				sessionId: "fake-session",
				isStreaming: false,
				isCompacting: false,
				isSettled: knobs.settled,
				queuedMessageCount: knobs.queued ?? 0,
				messageCount: 0,
				...extra,
			},
		};
	}

	test("RpcOmpDriver buffers a final that arrives before prompt() resolves, then delivers it on admission", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("prompt", () => "hold");
		const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
		let promptSettled = false;
		const promptPromise = driver.prompt("hello");
		void promptPromise.then(
			() => (promptSettled = true),
			() => (promptSettled = true),
		);
		const command = await peer.command((c) => c.type === "prompt");
		const opRef = command.id ?? "";

		// The wire result lands before the prompt response: it must be buffered, not delivered.
		peer.push(promptResult(opRef, "completed"));
		await readAll();
		expect(promptSettled).toBe(false);
		expect(finals).toEqual([]);

		peer.respond(command, { data: { agentInvoked: true } });
		expect(await promptPromise).toBe(opRef);
		await untilFinals(1);
		expect(finals[0]).toEqual({ opRef, status: "completed", text: "fake assistant text" });

		// Same race with an error result: buffered, then delivered with the mapped error message.
		const second = driver.prompt("second");
		const command2 = await peer.command((c) => c.type === "prompt" && c.id !== opRef);
		peer.push(promptResult(command2.id ?? "", "error", { error: { message: "boom" } }));
		peer.respond(command2, { data: {} });
		expect(await second).toBe(command2.id ?? "");
		await untilFinals(2);
		expect(finals[1]).toEqual({ opRef: command2.id ?? "", status: "error", text: "", error: "boom" });
	});

	test("stop() during start() tears the child down instead of publishing it", async () => {
		const peer = new FakeOmpPeer();
		// Hold the first negotiation only: a second start that slips past the guard answers at once instead of hanging.
		let negotiationHeld = false;
		peer.replies.set("negotiate_protocol", () => {
			if (negotiationHeld) return { data: { protocolVersion: 2 } };
			negotiationHeld = true;
			return "hold";
		});
		const dir = tempDir("jabbu-peer-");
		// The peer's exit promise is single-use, so the restart below swaps in a fresh peer.
		let currentPeer = peer;
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: (argv, options) => currentPeer.spawn(argv, options),
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		});
		let release: () => void = () => undefined;
		try {
			const starting = driver.start();
			const negotiation = await peer.command((c) => c.type === "negotiate_protocol");
			release = () => peer.respond(negotiation, { data: { protocolVersion: 2 } });
			// A second start() while one is in flight refuses.
			await within(
				Promise.resolve(expect(driver.start()).rejects.toMatchObject({ code: "already_started" })),
				4000,
				"second start refused",
			);
			// stop() waits for the start to settle, then the start tears the child down instead of publishing it.
			const stopping = within(driver.stop(), 4000, "stop() during start()");
			release();
			release = () => undefined;
			await stopping;
			await starting;
			expect(driver.pid).toBeUndefined();
			expect(peer.signals).toContain("SIGTERM");
			await expect(driver.prompt("x")).rejects.toMatchObject({ code: "not_started" });
			// A fresh start() still works after the torn-down one.
			currentPeer = new FakeOmpPeer();
			await driver.start();
			expect(driver.pid).toBe(4242);
			await expect(driver.prompt("go")).resolves.toBeDefined();
		} finally {
			release();
			await driver.stop();
		}
	});

	test("stop() during the --version check tears the child down with no exit report", async () => {
		const peer = new FakeOmpPeer();
		const dir = tempDir("jabbu-version-");
		const exits: Array<{ code: number | null; expected: boolean }> = [];
		// The peer's exit promise is single-use, so the restart below swaps in a fresh peer.
		let currentPeer = peer;
		const omp = gatedOmpExecutable(dir);
		const driver = new RpcOmpDriver({
			ompExecutable: omp.path,
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: (argv, options) => currentPeer.spawn(argv, options),
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		});
		driver.onExit((info) => exits.push(info));
		stops.push(() => driver.stop());
		// start() has spawned the --version check by the time it returns; it answers only once released below.
		const starting = driver.start();
		// stop() while #startInner still awaits the held --version check.
		const stopping = driver.stop();
		await omp.release();
		await within(stopping, 5000, "stop() during --version");
		await starting;
		expect(driver.pid).toBeUndefined();
		expect(peer.signals).toContain("SIGTERM");
		// A child that never served reports no exit at all — in particular no `expected: false` crash report.
		expect(exits).toEqual([]);
		// A fresh start() still works after the torn-down one.
		currentPeer = new FakeOmpPeer();
		await driver.start();
		expect(driver.pid).toBe(4242);
	});

	test("RpcOmpDriver forwards retry/fallback session events once and agent events through the agent listener", async () => {
		const { driver, peer, readAll } = await startPeerDriver();
		const received: OmpEvent[] = [];
		driver.onEvent((event) => {
			if (event.type !== "extension_ui_request") received.push(event);
		});
		const retry = {
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 10,
			delayMs: 500,
			errorMessage: "429 rate_limit_error",
		};
		const tool = { type: "tool_execution_start", toolName: "bash" };
		const end = { type: "auto_retry_end", success: false, attempt: 3 }; // malformed on purpose: no finalError
		const fallback = { type: "retry_fallback_applied", from: "zai/a", to: "zai/b", role: "default", reason: "429" };
		const notice = { type: "notice", text: "n" };
		for (const frame of [retry, tool, notice, end, fallback]) peer.push(frame);
		await readAll();
		// tool_execution_start once (agent listener), and the notice once: omp's cost warning rides a notice frame.
		expect(received).toEqual([retry, tool, notice, end, fallback]);
	});

	test("RpcOmpDriver opts in to the ask dialog only when an answerer is injected", async () => {
		const optIns: unknown[] = [];
		for (const answerDialog of [undefined, async () => ({ value: "x" })] as const) {
			const { peer } = await startPeerDriver(new FakeOmpPeer(), answerDialog === undefined ? {} : { answerDialog });
			optIns.push((await peer.command((c) => c.type === "set_ask_dialog")).enabled);
		}
		expect(optIns).toEqual([false, true]);
	});

	test("RpcOmpDriver.abortAndClearQueue sends abort_and_restore_queue (not a plain abort) and drops the returned queue", async () => {
		const { driver, peer } = await startPeerDriver();
		expect(await driver.abortAndClearQueue()).toBeUndefined();
		const types = peer.commands.map((c) => c.type);
		expect(types).toContain("abort_and_restore_queue");
		expect(types).not.toContain("abort");
	});

	test("a bare FakeOmpPeer answers the discovery commands like real omp", async () => {
		const { driver } = await startPeerDriver();
		expect(await driver.availableModels()).toEqual(["fake/alpha", "fake/beta"]);
		expect(await driver.thinkingLevels()).toEqual(["off", "low", "medium", "high"]);
		expect(await driver.availableCommands()).toEqual([
			{ name: "super", source: "extension", description: "Run the super workflow" },
			{ name: "superstack", source: "extension", description: "Run the superstack workflow" },
			{ name: "super-graph", source: "extension", description: "Run the super-graph workflow" },
			{ name: "super-plan", source: "extension", description: "Run the super-plan workflow" },
			{ name: "super-loop", source: "extension", description: "Run the super-loop workflow" },
			{ name: "super-run", source: "extension", description: "Run the super-run workflow" },
			{ name: "super-research", source: "extension", description: "Run the super-research workflow" },
		]);
		const state = await driver.state();
		expect([state.model, state.thinking]).toEqual(["fake/alpha", "medium"]);
	});

	test("RpcOmpDriver.state() moves contextUsage into context and never makes up a 0", async () => {
		const peer = new FakeOmpPeer();
		let extra: Record<string, unknown> = {};
		peer.replies.set("get_state", () => stateData({ settled: true }, extra));
		const { driver } = await startPeerDriver(peer);
		extra = { contextUsage: { tokens: 123000, contextWindow: 1000000, percent: 12.3 } };
		expect((await driver.state()).context).toEqual({ tokens: 123000, window: 1000000, percent: 12.3 });

		extra = {};
		expect("context" in (await driver.state())).toBe(false);

		extra = { contextUsage: { tokens: null, contextWindow: 1000000, percent: null } };
		expect((await driver.state()).context).toEqual({ tokens: null, window: 1000000, percent: null });

		extra = { contextUsage: { tokens: "123000", contextWindow: 1000000, percent: 12.3 } };
		expect((await driver.state()).context).toEqual({ tokens: null, window: 1000000, percent: null });

		extra = { contextUsage: { tokens: 0, contextWindow: 0, percent: 0 } };
		expect("context" in (await driver.state())).toBe(false);
	});

	test("RpcOmpDriver keeps omp 19.1's configured effort apart from the effective one and reads its selectors", async () => {
		const peer = new FakeOmpPeer();
		let extra: Record<string, unknown> = {};
		peer.replies.set("get_state", () => stateData({ settled: true }, extra));
		peer.replies.set("get_available_thinking_levels", () => ({ data: { levels: ["low", "high"] } }));
		const { driver } = await startPeerDriver(peer);
		extra = { thinkingLevel: "high", configuredThinkingLevel: "auto", thinkingLevels: ["off", "auto", "low", "high"] };
		const auto = await driver.state();
		expect([auto.thinking, auto.configuredThinking]).toEqual(["high", "auto"]);
		expect(await driver.thinkingLevels()).toEqual(["off", "auto", "low", "high"]);

		extra = { thinkingLevel: "high", configuredThinkingLevel: "high" };
		expect("configuredThinking" in (await driver.state())).toBe(false);

		extra = { thinkingLevel: "high" }; // omp 19.0: no selectors in get_state
		expect("configuredThinking" in (await driver.state())).toBe(false);
		expect(await driver.thinkingLevels()).toEqual(["low", "high"]);
	});

	test("RpcOmpDriver.state() maps omp 19.9.2 paused and reviewing advisors and omits empty/false values", async () => {
		const peer = new FakeOmpPeer();
		let extra: Record<string, unknown> = {};
		peer.replies.set("get_state", () => stateData({ settled: true }, extra));
		const { driver } = await startPeerDriver(peer);

		extra = {
			paused: true,
			advisors: [
				{ name: "security", status: "running", reviewing: true },
				{ name: "style", status: "running", reviewing: false },
				{ name: "   ", status: "running", reviewing: true },
				{ name: 42, status: "running", reviewing: true },
				{ name: "  perf  ", status: "running", reviewing: true },
			],
		};
		const active = await driver.state();
		expect(active.paused).toBe(true);
		expect(active.reviewingAdvisors).toEqual(["security", "perf"]);

		extra = {
			paused: false,
			advisors: [{ name: "security", status: "running", reviewing: false }],
		};
		const cleared = await driver.state();
		expect("paused" in cleared).toBe(false);
		expect("reviewingAdvisors" in cleared).toBe(false);

		extra = {};
		const absent = await driver.state();
		expect("paused" in absent).toBe(false);
		expect("reviewingAdvisors" in absent).toBe(false);
	});

	test("an unreadable stdout line during a prompt is logged and skipped; the turn still ends with its own result (#88)", async () => {
		for (const broken of ["{ this is not json", "null", "[1,2,3]"]) {
			const { driver, peer, finals, untilFinals, warns, readAll } = await startPeerDriver();
			const opRef = await driver.prompt("hi");
			peer.push(`${broken}\n`);
			await readAll();
			expect(finals, broken).toEqual([]);
			expect(
				warns.filter((line) => line.includes("omp_stream_unreadable")),
				broken,
			).toHaveLength(1);
			peer.push(promptResult(opRef, "completed"));
			await untilFinals(1);
			expect(finals, broken).toEqual([{ opRef, status: "completed", text: "fake assistant text" }]);
			expect(peer.signals, broken).toEqual([]);
		}
	});

	test("round 35 F6: a malformed host_tool_call with no usable id is logged as omp_tool_call_malformed and sends nothing", async () => {
		const { driver, peer, finals, untilFinals, warns, readAll } = await startPeerDriver();
		const opRef = await driver.prompt("hi");
		peer.push({ type: "host_tool_call", toolCallId: "tc-2", toolName: "echo", arguments: {} });
		await readAll();
		expect(warns.filter((line) => line.includes("omp_tool_call_malformed"))).toHaveLength(1);
		expect(peer.commands.filter((c) => c.type === "host_tool_result")).toEqual([]);
		peer.push(promptResult(opRef, "completed"));
		await untilFinals(1);
		expect(finals).toEqual([{ opRef, status: "completed", text: "fake assistant text" }]);
	});

	test("blank lines and unknown event types are neither logged nor routed (#88)", async () => {
		const { driver, peer, finals, untilFinals, warns, readAll } = await startPeerDriver();
		const opRef = await driver.prompt("hi");
		peer.push(
			`\n   \n${JSON.stringify({ type: "totally_unknown_event_type", payload: 1 })}\n${JSON.stringify({ type: 12345 })}\n`,
		);
		await readAll();
		expect(finals).toEqual([]);
		expect(warns.filter((line) => line.includes("omp_stream_unreadable"))).toEqual([]);
		peer.push(promptResult(opRef, "completed"));
		await untilFinals(1);
		expect(finals).toEqual([{ opRef, status: "completed", text: "fake assistant text" }]);
	});

	test("qa-h n79: a local slash command (agentInvoked:false) ends with its command_output, not the last assistant text", async () => {
		const peer = new FakeOmpPeer();
		let local = true;
		peer.replies.set("prompt", () => (local ? { data: { agentInvoked: false } } : "hold"));
		const { driver, finals, untilFinals } = await startPeerDriver(peer);
		// omp writes the output, then answers the prompt; no prompt_result follows.
		const pending = driver.prompt("/usage");
		peer.push({ type: "command_output", text: "Usage: 12 requests" });
		peer.push({ type: "command_output", text: "Cost: $0.10" });
		const opRef = await pending;
		await untilFinals(1);
		expect(finals).toEqual([{ opRef, status: "completed", text: "Usage: 12 requests\nCost: $0.10" }]);

		// No output → "".
		local = false;
		const second = driver.prompt("/clear-todos");
		const command = await peer.command((c) => c.type === "prompt" && c.id !== opRef);
		peer.respond(command, { data: { agentInvoked: false } });
		expect(await second).toBe(command.id ?? "");
		await untilFinals(2);
		expect(finals[1]).toEqual({ opRef: command.id ?? "", status: "completed", text: "" });
	});

	test("qa-h n79: an ordinary prompt response (no agentInvoked:false) still waits for its prompt_result", async () => {
		const { driver, peer, finals, untilFinals, readAll } = await startPeerDriver();
		const opRef = await driver.prompt("hi");
		peer.push({ id: opRef, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
		await readAll();
		expect(finals).toEqual([]);
		peer.push(promptResult(opRef, "completed"));
		await untilFinals(1);
		expect(finals).toEqual([{ opRef, status: "completed", text: "fake assistant text" }]);
	});

	test("a local slash command without command_output falls back to notify messages emitted during its prompt", async () => {
		const peer = new FakeOmpPeer();
		peer.replies.set("prompt", () => "hold");
		const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
		/** An info notice from an extension, as omp writes it. */
		const notify = (id: string, message: string) =>
			peer.push({ type: "extension_ui_request", id, method: "notify", message, notifyType: "info" });
		// Startup notify before any prompt must not leak into a later local command.
		notify("n0", "Startup notice");
		await readAll();

		const p1 = driver.prompt("/superstack");
		const c1 = await peer.command((c) => c.type === "prompt");
		notify("n1", "Superstack enabled for this branch.");
		peer.respond(c1, { data: { agentInvoked: false } });
		const op1 = await p1;
		await untilFinals(1);
		expect(finals[0]).toEqual({ opRef: op1, status: "completed", text: "Superstack enabled for this branch." });

		// Mid-turn notify after agentInvoked: true must not leak into the next no-output local command.
		const p2 = driver.prompt("hi");
		const c2 = await peer.command((c) => c.type === "prompt" && c.id !== op1);
		peer.respond(c2, { data: { agentInvoked: true } });
		const op2 = await p2;
		notify("n2", "Mid-turn notice");
		await readAll();
		peer.push(promptResult(op2, "completed"));
		await untilFinals(2);

		const p3 = driver.prompt("/clear-todos");
		const c3 = await peer.command((c) => c.type === "prompt" && c.id !== op1 && c.id !== op2);
		peer.respond(c3, { data: { agentInvoked: false } });
		const op3 = await p3;
		await untilFinals(3);
		expect(finals[2]).toEqual({ opRef: op3, status: "completed", text: "" });

		// command_output takes precedence over notify in the same local command.
		const p4 = driver.prompt("/usage");
		const c4 = await peer.command((c) => c.type === "prompt" && c.id !== op1 && c.id !== op2 && c.id !== op3);
		notify("n3", "Ignored notify");
		peer.push({ type: "command_output", text: "Usage: 12 requests" });
		peer.respond(c4, { data: { agentInvoked: false } });
		const op4 = await p4;
		await untilFinals(4);
		expect(finals[3]).toEqual({ opRef: op4, status: "completed", text: "Usage: 12 requests" });
	});

	test("RpcOmpDriver reports the child's own exit as unexpected and stop()'s exit as expected", async () => {
		for (const how of ["crash", "stop"] as const) {
			const { driver, peer } = await startPeerDriver();
			const exits: Array<{ code: number | null; expected: boolean }> = [];
			const exited = Promise.withResolvers<void>();
			driver.onExit((info) => {
				exits.push({ code: info.code, expected: info.expected });
				exited.resolve();
			});
			if (how === "crash") peer.exit(7);
			else await driver.stop();
			await exited.promise;
			expect(exits, how).toEqual([how === "crash" ? { code: 7, expected: false } : { code: 143, expected: true }]);
			await driver.stop();
		}
	});

	/** One assistant message as omp writes it in `message_end` / `agent_end`. */
	const assistant = (text: string, stopReason: string, extra: Record<string, unknown> = {}) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason,
		...extra,
	});

	/** A peer whose session stays unsettled until the test flips `knobs`, and whose last assistant text is `lastText`. */
	function tailPeer(knobs: { settled: boolean; queued?: number }, lastText = "late answer"): FakeOmpPeer {
		const peer = new FakeOmpPeer();
		peer.replies.set("get_state", () => stateData(knobs));
		peer.replies.set("get_last_assistant_text", () => ({ data: { text: lastText } }));
		return peer;
	}

	test("AC-3: the wait cap (15 min) < monitor stall abort (20 min) < owner stall notice (30 min)", () => {
		expect(TAIL_WAIT_MS).toBe(15 * 60 * 1000);
		expect(MONITOR_STALL_ABORT_MS).toBe(20 * 60 * 1000);
		expect(STALL_NOTIFY_MS).toBe(30 * 60 * 1000);
		expect(TAIL_WAIT_MS).toBeLessThan(MONITOR_STALL_ABORT_MS);
		expect(MONITOR_STALL_ABORT_MS).toBeLessThan(STALL_NOTIFY_MS);
	});

	describe("osa-session-settled: a prompt whose session is not settled keeps its turn open (driver)", () => {
		test("AC-1 ①: the late run's answer ends the turn at session_settled, read once after it", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const events: string[] = [];
			driver.onEvent((event) => {
				if (event.type !== "extension_ui_request") events.push(event.type);
			});
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			peer.push({ type: "agent_start" });
			peer.push({ type: "agent_end", messages: [assistant("late answer", "stop")] });
			await readAll();
			expect(finals).toEqual([]);
			expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toEqual([]);

			peer.push({ type: "session_settled" });
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
			expect(events).toEqual(["tail_wait_start", "agent_start", "agent_end", "tail_wait_end"]);
			expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toHaveLength(1);
		});

		test("AC-1 ①: without the frame, get_state ends the wait only when settled with nothing queued", async () => {
			const knobs = { settled: false, queued: 0 };
			const peer = tailPeer(knobs);
			const { driver, finals, untilFinals } = await startPeerDriver(peer, { tailPollMs: 1 });
			const pollAfter = (count: number) =>
				peer.command(() => peer.commands.filter((c) => c.type === "get_state").length > count);
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await pollAfter(0);
			knobs.settled = true;
			knobs.queued = 1;
			// A poll is written only after the previous one was answered and judged: two more prove the queued one did not end it.
			const polls = peer.commands.filter((c) => c.type === "get_state").length;
			await pollAfter(polls + 1);
			expect(finals).toEqual([]);
			knobs.queued = 0;
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
		});

		test("a settled prompt_result (or one without the field) ends the turn at once, as before", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals } = await startPeerDriver(peer);
			const first = await driver.prompt("a");
			peer.push(promptResult(first, "completed"));
			await untilFinals(1);
			const second = await driver.prompt("b");
			peer.push({ type: "prompt_result", id: second, agentInvoked: true, status: "completed" });
			await untilFinals(2);
			expect(finals.map((final) => final.opRef)).toEqual([first, second]);
		});

		test("a steer in the finalize window throws and sends nothing: the turn already ended at omp", async () => {
			const peer = tailPeer({ settled: true });
			peer.replies.set("get_last_assistant_text", () => "hold");
			const { driver, finals, untilFinals } = await startPeerDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed"));
			// The final is being read: the window is open and no final has arrived yet.
			const read = await peer.command((c) => c.type === "get_last_assistant_text");
			expect(finals).toEqual([]);
			await expect(driver.steer("follow up")).rejects.toMatchObject({
				code: "rpc_error",
				message: expect.stringContaining("final pending"),
			});
			expect(peer.commands.filter((c) => c.type === "steer")).toEqual([]);
			peer.respond(read, { data: { text: "late answer" } });
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
		});

		test("#finalize keeps a completed turn completed when get_last_assistant_text fails (child alive)", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_last_assistant_text", () => ({ error: "timed out" }));
			const { driver, finals, untilFinals, warns } = await startPeerDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed"));
			await untilFinals(1);
			// The mailbox rebuilds the answer from the entries; the failed read only costs the text.
			expect(finals).toEqual([{ opRef, status: "completed", text: "" }]);
			expect(warns.some((line) => line.includes("event=get_last_assistant_text_failed"))).toBe(true);
		});

		test("#finalize demotes a completed turn to error only when the child is gone", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_last_assistant_text", () => "hold");
			const { driver, finals, untilFinals } = await startPeerDriver(peer);
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed"));
			// The read is in flight when the child dies: its rejection must demote, not deliver an empty answer.
			await peer.command((c) => c.type === "get_last_assistant_text");
			peer.exit(9);
			await untilFinals(1);
			expect(finals).toEqual([
				{ opRef, status: "error", text: "", error: expect.stringContaining("get_last_assistant_text failed") },
			]);
		});

		test("a prompt_result with no prompt in flight is dropped, not buffered for the next prompt", async () => {
			const peer = tailPeer({ settled: true });
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const first = await driver.prompt("a");
			peer.push(promptResult(first, "completed"));
			await untilFinals(1);
			expect(finals).toHaveLength(1);
			// No prompt is in flight: the next prompt's id is one past the largest request id seen so far.
			const seen = peer.commands
				.map((c) => /^req_(\d+)$/.exec(c.id ?? "")?.[1])
				.filter((n): n is string => n !== undefined)
				.map(Number);
			const nextId = `req_${Math.max(...seen) + 1}`;
			// The stale end would finalize with the text read now; the real end reads the text below.
			let textNow = "stale text";
			peer.replies.set("get_last_assistant_text", () => ({ data: { text: textNow } }));
			peer.push(promptResult(nextId, "completed"));
			await readAll();
			const second = await driver.prompt("b");
			expect(second).toBe(nextId);
			// The stale end was dropped: no final yet — the turn waits for its own prompt_result.
			expect(finals).toHaveLength(1);
			textNow = "real text";
			peer.push(promptResult(second, "completed"));
			await untilFinals(2);
			expect(finals[1]).toEqual({ opRef: second, status: "completed", text: "real text" });
		});

		test("a prompt that rejects drops its buffered end: the next prompt completes with its own final", async () => {
			const peer = tailPeer({ settled: true });
			peer.replies.set("prompt", () => "hold");
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const promptPromise = driver.prompt("a");
			const command = await peer.command((c) => c.type === "prompt");
			const opRef = command.id ?? "";
			peer.push(promptResult(opRef, "completed"));
			await readAll();
			peer.respond(command, { error: "boom" });
			await expect(promptPromise).rejects.toThrow("boom");
			expect(finals).toEqual([]);
			peer.replies.delete("prompt");
			const second = await driver.prompt("b");
			peer.push(promptResult(second, "completed"));
			await untilFinals(1);
			expect(finals).toEqual([{ opRef: second, status: "completed", text: "late answer" }]);
		});

		test("a second concurrent prompt() rejects with rpc_error; the running turn still ends with its own final", async () => {
			const peer = tailPeer({ settled: true });
			peer.replies.set("prompt", () => "hold");
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const first = driver.prompt("a");
			const command = await peer.command((c) => c.type === "prompt");
			const opRef = command.id ?? "";
			await expect(driver.prompt("b")).rejects.toMatchObject({ code: "rpc_error" });
			// The rejected call sent no prompt: the peer saw exactly one.
			expect(peer.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
			peer.push(promptResult(opRef, "completed"));
			await readAll();
			peer.respond(command, { data: {} });
			expect(await first).toBe(opRef);
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
		});

		test("a second prompt() after admission rejects while the first turn tail-waits; the first turn still ends with its own final", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const first = await driver.prompt("a");
			peer.push(promptResult(first, "completed", { sessionSettled: false }));
			await readAll();
			await expect(driver.prompt("b")).rejects.toMatchObject({ code: "rpc_error" });
			// The rejected call sent no prompt: the peer saw exactly one.
			expect(peer.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
			peer.push({ type: "session_settled" });
			await untilFinals(1);
			expect(finals).toEqual([{ opRef: first, status: "completed", text: "late answer" }]);
		});

		test("AC-1 ②: the wait is capped: no event for tailWaitMs ends the turn normally with tail_wait_timeout", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals, warns } = await startPeerDriver(peer, { tailWaitMs: 20 });
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
			expect(warns.filter((line) => line.includes("event=tail_wait_timeout"))).toHaveLength(1);
		});

		test("an owner dialog open at the cap keeps the wait open; the late answer still ends the turn", async () => {
			const peer = tailPeer({ settled: false });
			const answer = Promise.withResolvers<{ confirmed: boolean }>();
			const asked = Promise.withResolvers<void>();
			const answerDialog = async () => {
				asked.resolve();
				return answer.promise;
			};
			const capHit = Promise.withResolvers<void>();
			const warns: string[] = [];
			const sink = (line: string) => {
				warns.push(line);
				if (line.includes("event=tail_wait_dialog_open")) capHit.resolve();
			};
			const log = createLogger({ sink, clock: { now: () => 0 }, redact });
			const { driver, finals, untilFinals } = await startPeerDriver(peer, { tailWaitMs: 20, answerDialog, log });
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			peer.push({ type: "extension_ui_request", method: "confirm", id: "d1", title: "t", message: "m" });
			await asked.promise;
			await capHit.promise;
			expect(finals).toEqual([]);
			expect(warns.filter((line) => line.includes("event=tail_wait_timeout"))).toEqual([]);
			answer.resolve({ confirmed: true });
			await peer.command((c) => c.type === "extension_ui_response" && c.id === "d1");
			peer.push({ type: "session_settled" });
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
		});

		test("an active host tool call at the cap keeps the wait open; settling after the tool finishes ends the turn", async () => {
			const peer = tailPeer({ settled: false });
			const waiting = Promise.withResolvers<string>();
			const started = Promise.withResolvers<void>();
			const capHit = Promise.withResolvers<void>();
			const tool: HostToolDef = {
				name: "approve",
				label: "Approve",
				description: "wait for owner",
				parameters: { type: "object", properties: {}, additionalProperties: false },
				async execute() {
					started.resolve();
					return waiting.promise;
				},
			};
			const lines: string[] = [];
			const log = createLogger({
				sink: (line) => {
					lines.push(line);
					if (line.includes("event=tail_wait_host_tool_open")) capHit.resolve();
				},
				clock: { now: () => 0 },
				redact,
			});
			stops.push(() => waiting.resolve("approved")); // a failed test must not leave the tool waiting at stop()
			const { driver, finals, untilFinals } = await startPeerDriver(peer, { tailWaitMs: 20, hostTools: [tool], log });
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			peer.push({ type: "host_tool_call", id: "ht-1", toolCallId: "tc-1", toolName: "approve", arguments: {} });
			await started.promise;
			await capHit.promise;
			expect(finals).toEqual([]);
			expect(lines.filter((line) => line.includes("event=tail_wait_timeout"))).toEqual([]);
			waiting.resolve("approved");
			await peer.command((c) => c.type === "host_tool_result" && c.id === "ht-1");
			peer.push({ type: "session_settled" });
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
		});

		test("a host tool cancelled via host_tool_cancel no longer extends tail wait even if execute ignores abort", async () => {
			const peer = tailPeer({ settled: false });
			const waiting = Promise.withResolvers<string>();
			const started = Promise.withResolvers<void>();
			let sawAbort = false;
			const tool: HostToolDef = {
				name: "stuck",
				label: "Stuck",
				description: "ignores abort signal",
				parameters: { type: "object", properties: {}, additionalProperties: false },
				async execute(_params, context) {
					context.signal.addEventListener("abort", () => {
						sawAbort = true;
					});
					started.resolve();
					return waiting.promise;
				},
			};
			stops.push(() => waiting.resolve("done")); // the tool ignores its abort: resolve it before stop()
			const { driver, finals, untilFinals, warns, readAll } = await startPeerDriver(peer, {
				tailWaitMs: 20,
				hostTools: [tool],
			});
			const opRef = await driver.prompt("go");
			peer.push({ type: "host_tool_call", id: "ht-cancel", toolCallId: "tc-cancel", toolName: "stuck", arguments: {} });
			await started.promise;
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			peer.push({ type: "host_tool_cancel", targetId: "ht-cancel" });
			await readAll();
			expect(sawAbort).toBe(true);
			await untilFinals(1);
			expect(finals).toEqual([{ opRef, status: "completed", text: "late answer" }]);
			expect(warns.filter((line) => line.includes("event=tail_wait_timeout"))).toHaveLength(1);
		});

		test("AC-1 ③: an abort during the wait ends it silently; a late frame or run end brings no final", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals, readAll } = await startPeerDriver(peer);
			const events: string[] = [];
			driver.onEvent((event) => {
				if (event.type !== "extension_ui_request") events.push(event.type);
			});
			const opRef = await driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await readAll();
			await driver.abortAndClearQueue();
			expect(peer.commands.some((c) => c.type === "abort_and_restore_queue")).toBe(true);
			peer.push({ type: "agent_end", messages: [assistant("", "aborted")] });
			peer.push({ type: "session_settled" });
			await readAll();
			expect(finals).toEqual([]);
			expect(events).toEqual(["tail_wait_start", "tail_wait_end", "agent_end"]);

			const next = await driver.prompt("next");
			peer.push(promptResult(next, "completed"));
			await untilFinals(1);
			expect(finals.map((final) => final.opRef)).toEqual([next]);
		});

		test("AC-1 ④: a failed or aborted late run ends the turn with its failure and never re-reads the earlier answer", async () => {
			const peer = tailPeer({ settled: false });
			const { driver, finals, untilFinals } = await startPeerDriver(peer);
			const failed = await driver.prompt("go");
			peer.push(promptResult(failed, "completed", { sessionSettled: false }));
			peer.push({ type: "agent_start" });
			peer.push({
				type: "agent_end",
				messages: [assistant("partial", "stop"), assistant("", "error", { errorMessage: "provider down" })],
			});
			await untilFinals(1);
			expect(finals[0]).toEqual({ opRef: failed, status: "error", text: "", error: "provider down" });

			const aborted = await driver.prompt("again");
			peer.push(promptResult(aborted, "completed", { sessionSettled: false }));
			peer.push({ type: "agent_end", messages: [assistant("", "aborted")] });
			await untilFinals(2);
			expect(finals[1]).toEqual({ opRef: aborted, status: "aborted", text: "" });
			expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toEqual([]);
		});
	});

	describe("tail-hold: work left in omp keeps the turn open past the silence cap (driver)", () => {
		const MIN = 60_000;
		const WAIT_TOOL = { isStreaming: true };
		const BACKGROUND_JOB = { hasPendingAsyncWork: true };

		/**
		 * A turn waiting on an unsettled session. The driver's clock is `clock` and stands still; the silence cap
		 * (`tailWaitMs`) passes in real milliseconds, so each `untilLog(event, n)` is the n-th time the cap was judged.
		 */
		async function heldTurn(work: Record<string, unknown>, extra: Partial<RpcOmpDriverOptions> = {}) {
			const clock = { t: 0 };
			const knobs = { settled: false, extra: work, fail: false };
			const peer = new FakeOmpPeer();
			peer.replies.set("get_state", () => (knobs.fail ? { error: "no answer" } : stateData(knobs, knobs.extra)));
			peer.replies.set("get_last_assistant_text", () => ({ data: { text: "late answer" } }));
			const lines: string[] = [];
			const waiters: Array<{ done: () => boolean; resolve: () => void }> = [];
			const count = (event: string): number => lines.filter((line) => line.includes(`event=${event} `)).length;
			const log = createLogger({
				sink: (line) => {
					lines.push(line);
					for (const waiter of waiters.filter((w) => w.done())) waiter.resolve();
				},
				clock: { now: () => 0 },
				redact,
			});
			/** Resolves once `event` was logged `total` times. */
			const untilLog = (event: string, total: number): Promise<void> => {
				const seen = Promise.withResolvers<void>();
				waiters.push({ done: () => count(event) >= total, resolve: seen.resolve });
				if (count(event) >= total) seen.resolve();
				return within(seen.promise, 4000, `${event} x${total}`);
			};
			const started = await startPeerDriver(peer, { tailWaitMs: 20, tailPollMs: 1, now: () => clock.t, log, ...extra });
			/** Resolves once a `get_state` asked from now on was answered and judged (the next one is written after it). */
			const polled = async (): Promise<void> => {
				const asked = () => peer.commands.filter((c) => c.type === "get_state").length;
				const before = asked();
				await within(
					peer.command(() => asked() > before + 1),
					4000,
					"two more polls",
				);
			};
			/** Moves the clock to `to` in steps that never let the last read grow stale, and has the state read there. */
			const passTo = async (to: number): Promise<void> => {
				while (clock.t < to) {
					clock.t = Math.min(clock.t + TAIL_STATE_FRESH_MS, to);
					await polled();
				}
			};
			const opRef = await started.driver.prompt("go");
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await untilLog("tail_wait_start", 1);
			return { ...started, clock, knobs, count, untilLog, polled, passTo, opRef };
		}

		for (const [name, work] of [
			["the `wait` tool runs (idle:false)", WAIT_TOOL],
			["a background job runs (pendingWork:true)", BACKGROUND_JOB],
		] as const) {
			test(`AC-A1: ${name}: the cap does not end the turn and the later run's answer is this turn's`, async () => {
				const turn = await heldTurn(work);
				const ended = Promise.race([
					turn.untilFinals(1).then(() => "ended"),
					turn.untilLog("tail_wait_pending", 2).then(() => "held"),
				]);
				expect(await ended).toBe("held");
				expect(turn.finals).toEqual([]);
				turn.peer.push({ type: "agent_start" });
				turn.peer.push({ type: "agent_end", messages: [assistant("late answer", "stop")] });
				turn.peer.push({ type: "session_settled" });
				await turn.untilFinals(1);
				expect(turn.finals).toEqual([{ opRef: turn.opRef, status: "completed", text: "late answer" }]);
				expect(turn.count("tail_wait_timeout")).toBe(0);
			});
		}

		for (const [name, state] of [
			["unsettled with hasPendingAsyncWork:false", { hasPendingAsyncWork: false }],
			["unsettled without hasPendingAsyncWork", {}],
		] as const) {
			test(`AC-A2: an idle session ${name} ends at the cap`, async () => {
				const turn = await heldTurn(state);
				await turn.untilFinals(1);
				expect(turn.finals).toEqual([{ opRef: turn.opRef, status: "completed", text: "late answer" }]);
				expect(turn.count("tail_wait_timeout")).toBe(1);
				expect(turn.count("tail_wait_pending")).toBe(0);
			});
		}

		test("AC-A2: failed reads keep the wait open for 2 minutes after the last good one, then it ends", async () => {
			const turn = await heldTurn(BACKGROUND_JOB);
			await turn.untilLog("tail_wait_pending", 1);
			turn.knobs.fail = true;
			await turn.untilLog("tail_poll_failed", 1);
			turn.clock.t += TAIL_STATE_FRESH_MS;
			await turn.untilLog("tail_wait_pending", turn.count("tail_wait_pending") + 2);
			expect(turn.finals).toEqual([]);
			turn.clock.t += 1;
			await turn.untilFinals(1);
			expect(turn.count("tail_wait_timeout")).toBe(1);
		});

		test("AC-A3: work left for 90 minutes without an event ends the turn; the child stays up", async () => {
			const turn = await heldTurn(BACKGROUND_JOB);
			await turn.passTo(TAIL_HOLD_MAX_MS - MIN);
			await turn.untilLog("tail_wait_pending", turn.count("tail_wait_pending") + 2);
			expect(turn.finals).toEqual([]);
			turn.clock.t = TAIL_HOLD_MAX_MS;
			await turn.untilFinals(1);
			expect(turn.finals).toEqual([{ opRef: turn.opRef, status: "completed", text: "late answer" }]);
			expect(turn.count("tail_wait_timeout")).toBe(1);
			expect(turn.peer.signals).toEqual([]);
		});

		test("AC-A3: an event starts the 90 minutes over", async () => {
			const turn = await heldTurn(WAIT_TOOL);
			await turn.passTo(TAIL_HOLD_MAX_MS - MIN);
			turn.peer.push({ type: "agent_start" });
			await turn.readAll();
			await turn.passTo(2 * TAIL_HOLD_MAX_MS - 2 * MIN);
			await turn.untilLog("tail_wait_pending", turn.count("tail_wait_pending") + 2);
			expect(turn.finals).toEqual([]);
			turn.clock.t = 2 * TAIL_HOLD_MAX_MS - MIN;
			await turn.untilFinals(1);
			expect(turn.count("tail_wait_timeout")).toBe(1);
		});

		test("AC-A3: the 90 minutes start over when an open question closes", async () => {
			const answer = Promise.withResolvers<{ confirmed: boolean }>();
			const answerDialog = async () => answer.promise;
			const turn = await heldTurn(WAIT_TOOL, { answerDialog });
			turn.peer.push({ type: "extension_ui_request", method: "confirm", id: "d1", title: "t", message: "m" });
			await turn.untilLog("tail_wait_dialog_open", 1);
			// Open for longer than the cap: it still holds, and the count runs from its last open moment.
			turn.clock.t = 2 * TAIL_HOLD_MAX_MS;
			await turn.polled();
			answer.resolve({ confirmed: true });
			await turn.peer.command((c) => c.type === "extension_ui_response" && c.id === "d1");
			await turn.passTo(3 * TAIL_HOLD_MAX_MS - MIN);
			await turn.untilLog("tail_wait_pending", turn.count("tail_wait_pending") + 2);
			expect(turn.finals).toEqual([]);
			turn.clock.t += MIN;
			await turn.untilFinals(1);
			expect(turn.count("tail_wait_timeout")).toBe(1);
		});

		test("AC-A3: tailHold:false (a monitor) ends at the cap with work left", async () => {
			const turn = await heldTurn(BACKGROUND_JOB, { tailHold: false });
			await turn.untilFinals(1);
			expect(turn.count("tail_wait_timeout")).toBe(1);
			expect(turn.count("tail_wait_pending")).toBe(0);
		});

		/** A held turn whose `get_state` is in flight, asked before anything the test does next. */
		async function readInFlight() {
			const turn = await heldTurn({}, { tailWaitMs: 600_000 });
			turn.peer.replies.set("get_state", () => "hold");
			const known = turn.peer.commands.filter((c) => c.type === "get_state").length;
			const read = await turn.peer.command(
				(c) => c.type === "get_state" && turn.peer.commands.filter((x) => x.type === "get_state").indexOf(c) >= known,
			);
			const settledReply = stateData({ settled: true });
			return { ...turn, read, settledReply };
		}

		test("AC-A4: a settled answer read before an event does not end the turn; the next read does", async () => {
			const turn = await readInFlight();
			turn.peer.push({ type: "agent_start" });
			turn.peer.respond(turn.read, turn.settledReply);
			await turn.readAll();
			expect(turn.finals).toEqual([]);
			expect(turn.count("tail_wait_settled")).toBe(0);
			turn.peer.replies.set("get_state", () => turn.settledReply);
			const next = turn.peer.commands.filter((c) => c.type === "get_state").at(-1);
			if (next !== undefined && next !== turn.read) turn.peer.respond(next, turn.settledReply);
			await turn.untilFinals(1);
			expect(turn.finals).toEqual([{ opRef: turn.opRef, status: "completed", text: "late answer" }]);
		});

		test("AC-A4: a settled answer read before !stop brings no final", async () => {
			const turn = await readInFlight();
			await turn.driver.abortAndClearQueue();
			turn.peer.respond(turn.read, turn.settledReply);
			await turn.readAll();
			expect(turn.finals).toEqual([]);
			expect(turn.count("tail_wait_settled")).toBe(0);
		});

		test("AC-A4: a settled answer read before the driver stops brings no final", async () => {
			const turn = await readInFlight();
			const stopping = turn.driver.stop();
			turn.peer.respond(turn.read, turn.settledReply);
			await stopping;
			expect(turn.finals).toEqual([]);
			expect(turn.count("tail_wait_settled")).toBe(0);
		});
	});

	const MAILBOX_ORIGIN = "discord/dm/200000000000000001";

	/** A mailbox router (closed after the test) over `RpcOmpDriver`s on one fake peer and a fake clock; logs can be awaited. */
	function tailRouter(peer: FakeOmpPeer) {
		const dir = tempDir("jabbu-tail-mailbox-");
		const clock = { t: 1_000_000, now: () => clock.t };
		const store = openBotStore(join(dir, "jabbu.db"), clock);
		const lines: string[] = [];
		const waiters: Array<{ match: (line: string) => boolean; resolve: () => void }> = [];
		const escalations: StallEscalation[] = [];
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					for (const waiter of waiters.splice(0)) {
						if (waiter.match(line)) waiter.resolve();
						else waiters.push(waiter);
					}
				},
				clock,
				redact,
			}),
			statusProvider: () => "status",
			onStallEscalate: (info) => {
				escalations.push(info);
			},
			driverFactory: (_origin, sessionDir) =>
				new RpcOmpDriver({
					ompExecutable: fakeOmpExecutable(dir),
					cwd: join(dir, "ws"),
					sessionDir,
					spawn: peer.spawn,
				}),
		});
		/** Resolves once a log line containing `text` was written (already or later). */
		const untilLog = (text: string): Promise<void> => {
			if (lines.some((line) => line.includes(text))) return Promise.resolve();
			const seen = Promise.withResolvers<void>();
			waiters.push({ match: (line) => line.includes(text), resolve: seen.resolve });
			return seen.promise;
		};
		let counter = 0;
		const route = async (text: string, threadRef?: string): Promise<string> => {
			const id = `t${++counter}`;
			await router.route({
				platformMessageId: id,
				originKey: MAILBOX_ORIGIN,
				ownerVerified: true,
				text,
				threadRef: threadRef ?? id,
			});
			return id;
		};
		const rows = () => store.listDeliveries({ originKey: MAILBOX_ORIGIN }).map((d) => [d.opRef, d.body]);
		stops.push(async () => {
			await router.close();
			store.close();
		});
		return { router, store, clock, lines, escalations, untilLog, route, rows };
	}

	describe("osa-session-settled: the mailbox side of the wait", () => {
		const FIRST = "분석은 끝났어요. 백그라운드 빌드는 돌려 두었고, 끝나면 결과를 이어서 알려 드릴게요.";
		const LATE = "빌드 완료: 테스트 812개 통과.";

		/** A router turn up to its unsettled prompt_result (stop answer written, session busy, late text `lastText`). */
		async function unsettledTurn(lastText: string) {
			const peer = tailPeer({ settled: false }, lastText);
			const harness = tailRouter(peer);
			const id = await harness.route("빌드 돌려 줘");
			const prompt = await peer.command((c) => c.type === "prompt");
			await harness.untilLog("event=turn_start");
			const opRef = prompt.id ?? "";
			peer.push({ type: "message_end", message: assistant(FIRST, "stop") });
			peer.push(promptResult(opRef, "completed", { sessionSettled: false }));
			await harness.untilLog("event=interim_recorded");
			return { peer, harness, id, opRef };
		}

		/** One late omp run answering `text`: agent_start, its message, then agent_end with `end`'s fields. */
		function pushRun(peer: FakeOmpPeer, text: string, end: Record<string, unknown> = {}) {
			peer.push({ type: "agent_start" });
			peer.push({ type: "message_start", message: assistant(text, "stop") });
			peer.push({ type: "message_end", message: assistant(text, "stop") });
			peer.push({ type: "agent_end", messages: [assistant(text, "stop")], ...end });
		}

		test("AC-1 ①②: the prompt's answer goes out at once, the wait counts no stall, the late answer closes the turn", async () => {
			const { peer, harness, opRef } = await unsettledTurn(LATE);
			expect(harness.rows()).toEqual([[`${opRef}:interim:0`, FIRST]]);

			harness.clock.t += STALL_NOTIFY_MS;
			expect(harness.router.sweepStalls()).toBe(0);
			expect(harness.lines.some((line) => line.includes("stall_alert"))).toBe(false);
			expect(harness.escalations).toEqual([]);

			const ended = harness.router.mailbox(MAILBOX_ORIGIN).whenTurnEnds();
			pushRun(peer, LATE);
			peer.push({ type: "session_settled" });
			await ended;
			await harness.router.sweepIdle();
			expect(harness.rows()).toEqual([
				[`${opRef}:interim:0`, FIRST],
				[opRef, LATE],
			]);
		});

		test("AC-1 ③: !stop during the wait aborts at once and settles the turn; a late session_settled adds nothing", async () => {
			const { peer, harness, opRef } = await unsettledTurn(LATE);
			await harness.route("!stop");
			await harness.untilLog("event=owner_stop_settled");
			expect(peer.commands.some((c) => c.type === "abort_and_restore_queue")).toBe(true);
			expect(harness.router.mailbox(MAILBOX_ORIGIN).turnOpRef).toBeUndefined();
			const before = harness.rows();
			expect(before.some(([, body]) => body === OWNER_STOPPED_TEXT)).toBe(true);

			peer.push({ type: "session_settled" });
			await harness.router.sweepIdle();
			expect(harness.rows()).toEqual(before);
			expect(harness.rows().filter(([ref]) => ref === opRef)).toEqual([]);
		});

		test("AC-1 ④: a failed late run sends one failure line and never the earlier answer again", async () => {
			const { peer, harness, opRef } = await unsettledTurn(FIRST);
			peer.push({ type: "agent_start" });
			peer.push({ type: "agent_end", messages: [assistant("", "error", { errorMessage: "provider down" })] });
			await harness.untilLog("event=turn_failed");
			await harness.router.sweepIdle();
			const rows = harness.rows();
			expect(rows[0]).toEqual([`${opRef}:interim:0`, FIRST]);
			expect(rows.filter(([, body]) => body?.includes(FIRST))).toHaveLength(1);
			const failure = rows.filter(([ref]) => ref === opRef);
			expect(failure).toHaveLength(1);
			expect(failure[0]?.[1]).toContain("provider down");
			expect(failure[0]?.[1]?.split("\n")).toHaveLength(1);
		});

		test("AC-1 ⑤: during tail wait, a steered/mid run ending with awaitingAsyncWork flushes its answer before session_settled", async () => {
			const MID = "진행률 50%, 남은 백그라운드 작업 완료 후 이어서 보고할게요.";
			const { peer, harness, id, opRef } = await unsettledTurn(LATE);
			await harness.route("진행률 어때?", id);
			await peer.command((c) => c.type === "steer");
			await harness.untilLog("event=steer_delivered");

			pushRun(peer, MID, { isTerminal: false, awaitingAsyncWork: true });
			await harness.untilLog("index=1");
			expect(harness.rows()).toEqual([
				[`${opRef}:interim:0`, FIRST],
				[`${opRef}:interim:1`, MID],
			]);

			const ended = harness.router.mailbox(MAILBOX_ORIGIN).whenTurnEnds();
			pushRun(peer, LATE);
			peer.push({ type: "session_settled" });
			await ended;
			await harness.router.sweepIdle();
			expect(harness.rows()).toEqual([
				[`${opRef}:interim:0`, FIRST],
				[`${opRef}:interim:1`, MID],
				[opRef, LATE],
			]);
		});
	});

	describe("RpcOmpDriver durable answer record (r66 F1)", () => {
		test("a completed turn files its answer (+opRef) in omp-last-answer.json, 0600", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			const { driver, finals, untilFinals, dir } = await startPeerDriver(peer);
			const promptPromise = driver.prompt("hello");
			const command = await peer.command((c) => c.type === "prompt");
			peer.push(promptResult(command.id ?? "", "completed"));
			peer.respond(command, { data: { agentInvoked: true } });
			const opRef = await promptPromise;
			await untilFinals(1);
			expect(finals[0]).toEqual({ opRef, status: "completed", text: "fake assistant text" });
			expect(JSON.parse(readFileSync(join(dir, "s", OMP_LAST_ANSWER_FILE), "utf8"))).toEqual({
				opRef,
				text: "fake assistant text",
			});
			expect(statSync(join(dir, "s", OMP_LAST_ANSWER_FILE)).mode & 0o777).toBe(0o600);
		});

		test("a slash-command final files the command output, never the last assistant text", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			peer.replies.set("get_last_assistant_text", () => ({ data: { text: "previous turn answer" } }));
			const { driver, finals, untilFinals, dir } = await startPeerDriver(peer);
			const promptPromise = driver.prompt("/usage");
			const command = await peer.command((c) => c.type === "prompt");
			peer.push({ type: "command_output", text: "Usage: 12 requests" });
			peer.respond(command, { data: { agentInvoked: false } });
			const opRef = await promptPromise;
			await untilFinals(1);
			expect(finals[0]).toEqual({ opRef, status: "completed", text: "Usage: 12 requests" });
			expect(JSON.parse(readFileSync(join(dir, "s", OMP_LAST_ANSWER_FILE), "utf8"))).toEqual({
				opRef,
				text: "Usage: 12 requests",
			});
		});

		test("a failed answer write only warns (omp.answer_failed) and still delivers the final", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			const { driver, finals, untilFinals, warns, dir } = await startPeerDriver(peer);
			mkdirSync(join(dir, "s", OMP_LAST_ANSWER_FILE), { recursive: true });
			const promptPromise = driver.prompt("hello");
			const command = await peer.command((c) => c.type === "prompt");
			peer.push(promptResult(command.id ?? "", "completed"));
			peer.respond(command, { data: { agentInvoked: true } });
			await promptPromise;
			await untilFinals(1);
			expect(finals[0]).toMatchObject({ status: "completed", text: "fake assistant text" });
			expect(warns.some((line) => line.includes("omp.answer_failed"))).toBe(true);
		});

		test("an error final files nothing: no completed answer exists to record", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("prompt", () => "hold");
			const { driver, finals, untilFinals, dir } = await startPeerDriver(peer);
			const promptPromise = driver.prompt("second");
			const command = await peer.command((c) => c.type === "prompt");
			peer.push(promptResult(command.id ?? "", "error", { error: { message: "boom" } }));
			peer.respond(command, { data: {} });
			await promptPromise;
			await untilFinals(1);
			expect(finals[0]).toMatchObject({ status: "error", text: "" });
			expect(existsSync(join(dir, "s", OMP_LAST_ANSWER_FILE))).toBe(false);
		});
	});
});

describe("omp-driver-compaction-events", () => {
	const tempDirs: string[] = [];
	afterAll(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test("RpcOmpDriver forwards auto_compaction_start/_end and notice once each, with every field", async () => {
		const dir = trackedTempDir(tempDirs, "jabbu-compaction-events-");
		const peer = new FakeOmpPeer();
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
		});
		await driver.start();
		const received: OmpEvent[] = [];
		const barrier = Promise.withResolvers<void>();
		driver.onEvent((event) => {
			if (event.type === "extension_ui_request") barrier.resolve();
			else received.push(event);
		});
		try {
			const start = { type: "auto_compaction_start", reason: "threshold", action: "context-full" };
			const skipped = {
				type: "auto_compaction_end",
				action: "context-full",
				aborted: false,
				willRetry: false,
				skipped: true,
			};
			const done = {
				type: "auto_compaction_end",
				action: "context-full",
				result: { summary: "s", tokensBefore: 120_005 },
				aborted: false,
				willRetry: false,
			};
			const notice = { type: "notice", text: "n" };
			// The extension_ui_request frame is pushed last: when it arrives every frame before it was read.
			for (const frame of [start, skipped, notice, start, done]) peer.push(frame);
			peer.push({ type: "extension_ui_request", method: "notify", id: "barrier" });
			await barrier.promise;
			expect(received).toEqual([start, skipped, notice, start, done]);
		} finally {
			await driver.stop();
		}
	});
});

// AC-1 of the lane `omp-작업-세션-신호-중계`: omp's own spend warning (its cost gate's `notice`) reaches the owner
// through the turn-warning path, once per turn, and only that notice.
const ORIGIN = "discord/dm/200000000000000011";
/** 2026-12-13T12:00:00Z (21:00 KST). */
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

/** What omp 19.4.11's cost gate sends (`emitNotice("warning", …, "cost-gate")`). */
const OMP_COST_MESSAGE =
	"Cost warning: this session has spent $3.10, past its $2.00 warning threshold (--warn-cost / session.warnCost).";
const costNotice = (message = OMP_COST_MESSAGE): OmpEvent => ({
	type: "notice",
	level: "warning",
	message,
	source: "cost-gate",
});

describe("costWarningText", () => {
	test("AC-1: reads omp's cost-gate notice into the owner-facing line, without its own prefix", () => {
		expect(costWarningText(costNotice())).toBe(
			"⚠️ omp 비용 경고 — this session has spent $3.10, past its $2.00 warning threshold (--warn-cost / session.warnCost).",
		);
	});

	test("AC-1: masks a secret the notice carries and keeps a message without omp's prefix whole", () => {
		expect(costWarningText(costNotice("past the threshold, token xoxb-TEST-0"))).toBe(
			"⚠️ omp 비용 경고 — past the threshold, token [REDACTED]",
		);
	});

	test("AC-1: every other notice and event is not a cost warning", () => {
		expect(costWarningText({ type: "notice", level: "warning", message: "hello", source: "mnemopi" })).toBeUndefined();
		expect(costWarningText({ type: "notice", message: "Cost warning: no source" })).toBeUndefined();
		expect(costWarningText(costNotice("   "))).toBeUndefined();
		expect(costWarningText({ type: "notice", message: 42, source: "cost-gate" })).toBeUndefined();
		expect(costWarningText({ type: "message_end", message: { role: "assistant" } })).toBeUndefined();
	});
});

describe("omp cost warning through the mailbox", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	let warnings: Array<{ originKey: string; threadRef: string; text: string; kind: "cost" | "model" }>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cost-warning-"));
		clock = new FakeClock(T0);
		store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
		drivers = [];
		warnings = [];
		router = buildRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function buildRouter(events: readonly OmpEvent[] = []): OriginRouter {
		const sessionStore = new FakeSessionStore();
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "status: ok",
			onTurnWarning: (info) => warnings.push(info),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessionStore, events });
				drivers.push(driver);
				return driver;
			},
		});
	}

	let counter = 0;
	function msg(text: string): InboundRecord {
		const id = `m${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	/** Runs one turn to its final (the fake emits its `events` inside it) and settles the mailbox after it. */
	async function runTurn(text: string): Promise<string> {
		const row = msg(text);
		await router.route(row);
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("the mailbox started no driver");
		const settled = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			settled.resolve();
		});
		await settled.promise;
		await router.mailbox(ORIGIN).sweepIdle();
		return row.threadRef;
	}

	test("AC-1: a cost-gate notice is relayed to the turn's thread as a cost warning", async () => {
		router = buildRouter([costNotice()]);
		const threadRef = await runTurn("한 턴");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.kind).toBe("cost");
		expect(warnings[0]?.originKey).toBe(ORIGIN);
		expect(warnings[0]?.threadRef).toBe(threadRef);
		expect(warnings[0]?.text).toBe(`⚠️ omp 비용 경고 — ${OMP_COST_MESSAGE.replace("Cost warning: ", "")}`);
	});

	test("AC-1: the same warning twice in one turn is relayed once; a new turn may warn again", async () => {
		router = buildRouter([costNotice(), costNotice()]);
		await runTurn("첫 턴");
		expect(warnings).toHaveLength(1);
		const second = await runTurn("둘째 턴");
		expect(warnings).toHaveLength(2);
		expect(warnings[1]?.threadRef).toBe(second);
	});

	test("AC-1: another notice (a memory recall skip) is not relayed as a cost warning", async () => {
		router = buildRouter([
			{ type: "notice", level: "warning", message: "Automatic memory recall skipped", source: "mnemopi" },
		]);
		await runTurn("다른 알림");
		expect(warnings).toHaveLength(0);
	});
});

describe("omp cost_cap prompt_result through RpcOmpDriver and mailbox", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-omp-cost-cap-rpc-"));
		clock = new FakeClock(T0);
		store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
	});

	afterEach(async () => {
		await router?.close();
		router = undefined;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("surfaces cost_cap guidance without counting toward failure escalation", async () => {
		const peer = new FakeOmpPeer();
		const settled = Promise.withResolvers<void>();
		const escalations: unknown[] = [];
		const logLines: string[] = [];
		const ompBin = fakeOmpExecutable(dir);
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "status: ok",
			escalateAfter: 1,
			onEscalate: (info) => escalations.push(info),
			driverFactory: (_origin, sessionDir) => {
				const driver = new RpcOmpDriver({
					ompExecutable: ompBin,
					cwd: dir,
					sessionDir,
					spawn: peer.spawn,
					settlementRetryDelaysMs: [],
					tailWaitMs: 600_000,
					tailPollMs: 600_000,
				});
				const off = driver.onFinal(() => {
					off();
					settled.resolve();
				});
				return driver;
			},
		});

		await router.route({
			platformMessageId: "cap-1",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "비용 상한 테스트",
			threadRef: "cap-1",
		});
		const promptCmd = await peer.command((cmd) => cmd.type === "prompt");
		const message = "Cost cap reached: this session spent $3.00 of its $2.00 cap (--max-cost / session.maxCost).";
		peer.push({
			type: "prompt_result",
			id: promptCmd.id,
			agentInvoked: true,
			status: "error",
			sessionSettled: true,
			error: { message, code: "cost_cap", retryable: false },
		});
		await settled.promise;
		await router.mailbox(ORIGIN).sweepIdle();

		const deliveries = store.listDeliveries({ originKey: ORIGIN });
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.body).toContain(`cost_cap: ${message}`);
		expect(deliveries[0]?.body).toContain("비용 상한");
		expect(deliveries[0]?.body).toContain("!new");
		expect(escalations).toHaveLength(0);
		expect(logLines.some((line) => line.includes("event=turn_failures_escalated"))).toBe(false);
	});
});
