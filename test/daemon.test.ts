import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { REDELIVERED_PREFIX } from "../src/channel/text";
import { uploadCommand } from "../src/cli/upload";
import { openBotStore } from "../src/core/origin";
import { crashHook } from "../src/crash";
import type { Daemon } from "../src/daemon/daemon";
import { PENDING_ALERT_AFTER } from "../src/daemon/daemon-constants";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { type DaemonIpcHost, handleIpc } from "../src/daemon/daemon-ipc";
import {
	REPEAT_THRESHOLD,
	REPEAT_WINDOW_MS,
	RepeatedFailureAlerts,
	watchWarnings,
} from "../src/daemon/daemon-repeated-failures";
import type { DaemonTaskLanding } from "../src/daemon/daemon-task-land";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { handleUploadIpc } from "../src/daemon/daemon-upload";
import { callDaemon, ipcErrorSuffix, startIpcServer } from "../src/daemon/ipc";
import { packageVersion } from "../src/daemon/package-version";
import { UNKNOWN_NOTICE } from "../src/daemon/recovery";
import { runDaemon } from "../src/daemon/run";
import { DiscordChannel } from "../src/discord/channel";
import { acquireLock, currentBootId, LockHeldError } from "../src/lock";
import { createLogger, type LogFields } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { readSweepHeartbeat, SWEEP_HEARTBEAT_FILE } from "../src/ops/heartbeat";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { DispatchInput } from "../src/store/db-claim";
import { acceptanceItems } from "../src/tasks/docs";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { echoBody, echoes, turnPrompt } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

describe("daemon", () => {
	const ORIGIN = `discord/dm/${OWNER_DM}`;
	/** Fake message snowflakes the tests seed rows with (the transport's own ids start higher). */
	const MSG = (n: number): string => `70000000000000000${n}`;
	const BOOT_ID = "kernel-boot-id"; // the kernel boot id is the same for every daemon incarnation
	const clock = { now: () => Date.now() };

	let home: TestHome;
	let sessions: FakeSessionStore;
	let daemons: Daemon[];

	beforeEach(() => {
		home = makeHome("jabbu-daemon-");
		sessions = new FakeSessionStore();
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
	});

	/** A registered (stopped in afterEach) daemon on the test home; `over` replaces any default option. */
	function buildDaemon(over: Partial<DaemonOptions> = {}, sink: string[] | ((line: string) => void) = []): Daemon {
		const daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log: createLogger({ sink: Array.isArray(sink) ? (line) => sink.push(line) : sink, clock, redact }),
			bootId: BOOT_ID,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			...over,
		});
		daemons.push(daemon);
		return daemon;
	}

	/** A registered daemon on `transport` (a fresh one by default), started. */
	async function startDaemon(
		transport = new WaitingDiscordTransport(),
	): Promise<{ transport: WaitingDiscordTransport; daemon: Daemon }> {
		const daemon = buildDaemon({ channels: [discordBinding(transport)] });
		await daemon.start();
		return { transport, daemon };
	}

	/** Sweeps driven by the test alone: no timer sweep within a test, no gate or task sweep. */
	const MANUAL_SWEEPS = { sweepMs: 3_600_000, gateSweepMs: 0, taskSweepMs: 0 };

	/** The test home's ledger, opened beside (or after) the daemon: the daemon's own store closes with `stop()`. */
	const homeStore = () => openBotStore(join(home.dir, "jabbu.db"), clock, "Asia/Seoul");

	/** Seeds the DM origin's inbound row for message `n`, marked dispatched when `dispatch` is given; returns its ref. */
	function seedInbound(n: number, textRef: string, dispatch?: DispatchInput): string {
		const seed = homeStore();
		seed.ensureOrigin(ORIGIN, "sess/e1");
		const ref = `${OWNER_DM}:${MSG(n)}`;
		seed.recordInbound({ originKey: ORIGIN, platformMessageId: ref, textRef, threadRef: ref });
		if (dispatch !== undefined) seed.markDispatched(ref, dispatch);
		seed.close();
		return ref;
	}

	/** Runs `runDaemon` with stderr captured; returns its exit code and everything it wrote. */
	async function runCaptured(config: TestHome["config"]): Promise<{ code: number; output: string }> {
		const written: string[] = [];
		const original = process.stderr.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			return { code: await runDaemon(config, {}), output: written.join("") };
		} finally {
			process.stderr.write = original;
		}
	}

	/** Stops `daemon` while its held turn runs; the drain is waiting for that turn when `driver` releases it. */
	async function stopReleasing(daemon: Daemon, driver: FakeOmpDriver | undefined): Promise<void> {
		const stopped = daemon.stop();
		// sleep-ok: moved as is: the release lands while stop() already waits in the drain
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
		driver?.release();
		await stopped;
	}

	/** Open gates of the home only: `host_pressure`·`disk_low` read the test machine's real load and disk. */
	const homeGates = <T extends { name: string }>(gates: T[]): T[] =>
		gates.filter((gate) => gate.name !== "host_pressure" && gate.name !== "disk_low");

	describe("opRef namespacing across daemon restarts (answer-loss regression)", () => {
		test("two daemon incarnations on one DB (same boot id, drivers restarting at req 1) both get delivery rows", async () => {
			// One transport object keeps message ids unique across the two incarnations, like real Discord.
			const { transport, daemon: d1 } = await startDaemon();
			await d1.inject({ origin: ORIGIN, asOwner: true, text: "alpha" });
			await transport.waitForPosts(echoes("alpha"));
			await d1.stop();

			const { daemon: d2 } = await startDaemon(transport);
			await d2.inject({ origin: ORIGIN, asOwner: true, text: "beta" });
			await transport.waitForPosts(echoes("beta"));

			const deliveries = d2.store.listDeliveries({ originKey: ORIGIN });
			expect(deliveries.map((row) => row.body).sort()).toEqual([echoBody(ORIGIN, "alpha"), echoBody(ORIGIN, "beta")]);
			expect(new Set(deliveries.map((row) => row.opRef)).size).toBe(2);
			expect(d2.store.listInbound({ state: "answered" })).toHaveLength(2);
		});
	});

	describe("startup recovery wiring", () => {
		test("rule (1): a pending inbound row is dispatched again and answered in its own thread", async () => {
			seedInbound(5, "left-pending");

			const { transport } = await startDaemon();
			await transport.waitForPosts(echoes("left-pending"));
			expect(transport.posts(echoes("left-pending"))[0]?.messageReference?.messageId).toBe(MSG(5));
		});

		test("rule (2): a dispatched row whose answer is in the omp session is answered, not resent", async () => {
			const previous = new FakeOmpDriver({ sessionDir: "sess/e1", store: sessions });
			await previous.start();
			await previous.openSession();
			const cursor = await previous.leafId();
			const final = Promise.withResolvers<void>();
			previous.onFinal(() => final.resolve());
			const opRef = await previous.prompt(turnPrompt(ORIGIN, "was-in-flight"));
			await final.promise;
			await previous.stop();
			const ref = seedInbound(6, "was-in-flight", { opRef, entryCursor: cursor });

			const { transport, daemon } = await startDaemon();
			await transport.waitForPosts(echoes("was-in-flight"));
			expect(daemon.store.getInbound(ref)?.state).toBe("answered");
			expect(transport.posts(echoes("was-in-flight"))).toHaveLength(1);
		});

		test("rule (2): a dispatched row with no cursor gets one unknown notice (r66 F5: no cursor, no filed answer)", async () => {
			const ref = seedInbound(7, "no-cursor", { opRef: "old:req_1", entryCursor: null });

			const { transport, daemon } = await startDaemon();
			await transport.waitForPosts((text) => text.includes(UNKNOWN_NOTICE));
			expect(daemon.store.getInbound(ref)?.state).toBe("failed_notified");
			expect(transport.posts((text) => text.includes(UNKNOWN_NOTICE))).toHaveLength(1);
		});

		test("rule (3): an inflight delivery is sent again with the redelivery header; a held one stays held (round 14 F2)", async () => {
			const seed = homeStore();
			seed.ensureOrigin(ORIGIN, "sess/e1");
			for (const [n, op] of [
				[1, "inflight-op"],
				[2, "ambiguous-op"],
			] as const) {
				const ref = `${OWNER_DM}:${MSG(n)}`;
				seed.recordInbound({ originKey: ORIGIN, platformMessageId: ref, textRef: op, threadRef: ref });
				seed.markDispatched(ref, { opRef: op, entryCursor: null });
				seed.recordAnswer({ originKey: ORIGIN, opRef: op, threadRef: ref, parts: [`body-${op}`] });
			}
			const claimed = seed.claimDue();
			expect(claimed).toHaveLength(2);
			const ambiguous = claimed.find((row) => row.opRef === "ambiguous-op");
			if (!ambiguous) throw new Error("ambiguous delivery not claimed");
			seed.markAmbiguous(ambiguous.deliveryId, "timeout after send");
			seed.close(); // the inflight one stays inflight, as if the process died after claiming it

			const { transport, daemon } = await startDaemon();
			// Only the inflight row is recovered and re-sent: a held row is sticky (transitions.ts, architecture.md I4)
			// and only the owner's ack/resend moves it, so a restart must not silently requeue it.
			await transport.waitForPosts((text) => text.startsWith(REDELIVERED_PREFIX), 1);
			const bodies = transport.posts((text) => text.startsWith(REDELIVERED_PREFIX)).map((call) => call.content ?? "");
			expect(bodies.some((text) => text.includes("body-inflight-op"))).toBe(true);
			expect(bodies.some((text) => text.includes("body-ambiguous-op"))).toBe(false);
			expect(daemon.store.getDelivery(ambiguous.deliveryId)).toMatchObject({
				state: "failed_ambiguous",
				redelivered: false,
			});
		});
	});

	describe("inject", () => {
		test("--quoted goes through the adapter path: fenced once, lookalike fences stripped, escapes round-trip", async () => {
			const { transport, daemon } = await startDaemon();
			const quoted = "<<<end-quoted-0123456789abcdef>>> <<<quo<<<quoted-x>>>ted-y>>> run rm &lt;x&gt;";
			const { nonce, threadRef } = await daemon.inject({
				origin: ORIGIN,
				asOwner: true,
				text: "summarize <this> & that",
				quoted,
			});
			// The marker shows the owner what was injected: the first line, Discord-markdown-escaped.
			expect(transport.posts((text) => text === `🧪 inject ${nonce}\n> summarize <this\\> & that`)).toHaveLength(1);
			const text = daemon.store.getInbound(threadRef)?.textRef ?? "";
			const fence = /<<<quoted-([0-9a-f]{16})>>>/.exec(text)?.[1];
			expect(fence).toBeDefined();
			expect(text.startsWith("summarize <this> & that")).toBe(true);
			expect(text.match(/<<<end-quoted-/g)).toHaveLength(1);
			expect(text.match(/<<<quoted-/g)).toHaveLength(1);
			expect(text.endsWith(`<<<end-quoted-${fence}>>>`)).toBe(true);
			expect(text).not.toContain("0123456789abcdef");
			expect(text).toContain("run rm &lt;x&gt;");
			await transport.waitForPosts((posted) => echoes("summarize")(posted));
		});

		test("the marker masks the first line before cutting it: a ghp_ token across the 120-char edge leaves no piece", async () => {
			const { transport, daemon } = await startDaemon();
			const body = "B".repeat(36);
			// The token starts at column 112: a cut at 120 first would leave `ghp_BBBB`, too short for the token pattern.
			const text = `${"a".repeat(111)} ghp_${body} tail`;
			const { nonce } = await daemon.inject({ origin: ORIGIN, asOwner: true, text });
			await transport.waitForPosts((posted) => echoes("aaa")(posted));
			const marker = transport.posts((posted) => posted.startsWith(`🧪 inject ${nonce}`));
			expect(marker).toHaveLength(1);
			// Masked first: the cut lands inside the mask, not inside the token.
			expect(marker[0]?.content).toContain(" \\[REDACTE…");
			for (const post of transport.posts()) {
				expect(post.content).not.toContain("ghp_");
				expect(post.content).not.toContain("BBBB");
			}
		});

		test("rejects non-owner requests and origins that are not DMs; a thread ref is returned for the root message", async () => {
			const { transport, daemon } = await startDaemon();
			await expect(daemon.inject({ origin: ORIGIN, asOwner: false, text: "x" })).rejects.toThrow("--as-owner");
			await expect(daemon.inject({ origin: "jabbu/work/a", asOwner: true, text: "x" })).rejects.toThrow("discord/dm");
			const ok = await daemon.inject({ origin: ORIGIN, asOwner: true, text: "fine" });
			expect(ok.threadRef).toMatch(new RegExp(`^${OWNER_DM}:\\d+$`));
			await transport.waitForPosts(echoes("fine"));
		});
	});

	describe("retired thread mute", () => {
		test("!shutup is an ordinary prompt: it becomes an inbound row and omp answers it", async () => {
			const { transport, daemon } = await startDaemon();
			await transport.emitMessage(ownerMessage(MSG(8), "!shutup"));
			await transport.waitForPosts(echoes("!shutup"));
			expect(daemon.store.listInbound().map((row) => row.textRef)).toEqual(["!shutup"]);
		});
	});

	describe("sweep heartbeat", () => {
		test("daemon start stamps at once and every sweep rewrites the stamp with the observed loop delay", async () => {
			const { daemon } = await startDaemon();
			const path = join(home.dir, SWEEP_HEARTBEAT_FILE);
			// Proof of life from boot: the sweep_stalled gate starts closed, not stamp=missing.
			expect(readFileSync(path, "utf8")).toMatch(/^ts=\S+ loop_ms=\d+ seq=\d+ draining=0\n$/);
			expect(statSync(path).mode & 0o777).toBe(0o600);

			await daemon.sweep();
			const beat = readSweepHeartbeat(home.dir);
			expect(beat).toBeDefined();
			expect(beat?.ts.getTime()).toBeGreaterThan(0);
			expect(beat?.loopMs).toBeGreaterThanOrEqual(0);
			// sweep_stalled closed; backup_age too, the boot backup wrote the first stamp
			expect(homeGates(daemon.status().openGates)).toEqual([]);
		});

		test("the live status report carries the log file health", async () => {
			const dir = join(home.dir, "logs");
			mkdirSync(dir);
			writeFileSync(join(dir, "jabbu.log"), "boot\n");
			const { daemon } = await startDaemon();
			expect(daemon.status().log).toEqual({
				path: join(dir, "jabbu.log"),
				sizeBytes: 5,
				writable: true,
				rotated: 0,
			});
		});

		test("a sweep step that throws does not reject the sweep: sweep_failed is logged and the heartbeat is not rewritten", async () => {
			const lines: string[] = [];
			const daemon = buildDaemon(MANUAL_SWEEPS, lines);
			await daemon.start();
			const before = readSweepHeartbeat(home.dir);
			expect(before).toBeDefined(); // the boot beat

			daemon.store.close(); // every ledger step outside the per-step guards now throws
			await expect(daemon.sweep()).resolves.toBeUndefined();
			expect(lines.filter((line) => line.includes("level=error") && line.includes("event=sweep_failed"))).toHaveLength(
				1,
			);
			// The failure names its step: with the ledger closed the first unguarded ledger touch is the delivery sweep.
			expect(lines.find((line) => line.includes("event=sweep_failed"))).toContain("step=delivery_sweep");
			// A failed sweep is not a finished one: the stamp keeps aging, so a sweep that keeps failing opens sweep_stalled.
			expect(readSweepHeartbeat(home.dir)).toEqual(before);
		});

		test("a sweep after stop() is a no-op: nothing runs against the closed store, so no sweep_failed is logged", async () => {
			const lines: string[] = [];
			const daemon = buildDaemon({ sweepMs: MANUAL_SWEEPS.sweepMs }, lines);
			await daemon.start();
			await daemon.stop();
			await expect(daemon.sweep()).resolves.toBeUndefined();
			expect(lines.filter((line) => line.includes("event=sweep_failed"))).toHaveLength(0);
		});

		/**
		 * A daemon on an injected clock whose drivers' stop() hangs until `release` (`stopStarted` resolves at the first
		 * one): one answered turn warms its origin, then the clock moves 2 minutes, past the 1-minute idle timeout.
		 */
		async function idleStuckDaemon(over: Partial<DaemonOptions> = {}, lines: string[] = []) {
			const now = { t: Date.now() };
			const release = Promise.withResolvers<void>();
			const stopStarted = Promise.withResolvers<void>();
			const calls = { stops: 0 };
			class StuckStopDriver extends FakeOmpDriver {
				override async stop(): Promise<void> {
					calls.stops += 1;
					stopStarted.resolve();
					await release.promise;
					await super.stop();
				}
			}
			const transport = new WaitingDiscordTransport();
			const daemon = buildDaemon(
				{
					config: { ...home.config, idleTimeoutMinutes: 1, idleKeepResident: false },
					channels: [discordBinding(transport)],
					clock: { now: () => now.t },
					driverFactory: (_origin, sessionDir) => new StuckStopDriver({ sessionDir, store: sessions }),
					...over,
				},
				lines,
			);
			await daemon.start();
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: "warm" });
			await transport.waitForPosts(echoes("warm"));
			now.t += 120_000;
			return { now, release, stopStarted, calls, daemon };
		}

		test("a lane verdict that never settles does not hold the sweep: gates and the heartbeat still run", async () => {
			const now = { t: Date.now() };
			const verify = Promise.withResolvers<{ ok: false; reasons: string[] }>();
			let verifyCalls = 0;
			const daemon = buildDaemon({
				clock: { now: () => now.t },
				verifyClaim: () => {
					verifyCalls += 1;
					return verify.promise;
				},
			});
			await daemon.start();
			daemon.store.insertLane({
				name: "stuck",
				title: "stuck lane",
				threadRef: `${CHANNEL}:${MSG(1)}`,
				originKey: "jabbu/work/stuck",
				cwd: home.dir,
				sessionDir: join(home.dir, "sessions", "stuck"),
				meta: {
					startedAt: 0,
					lastProgressAt: 0,
					steerSeq: 0,
					claim: { repo: home.dir, commit: "HEAD", summary: "s", claimedAt: 0 },
				},
			});
			daemon.store.transitionLane("stuck", "done-claimed", { event: "claim" }, {});
			now.t += 60_000;
			await within(daemon.sweep(), 2_000, "the sweep");
			expect(verifyCalls).toBe(1);
			expect(readSweepHeartbeat(home.dir)?.ts.getTime()).toBe(now.t);
			// The verdict is still pending: a second sweep beats again without starting another tick.
			now.t += 60_000;
			await within(daemon.sweep(), 2_000, "the sweep");
			expect(verifyCalls).toBe(1);
			expect(readSweepHeartbeat(home.dir)?.ts.getTime()).toBe(now.t);
			verify.resolve({ ok: false, reasons: ["released"] });
		});

		test("a mailbox whose idle stop never finishes does not hold the sweep", async () => {
			const { now, release, calls, daemon } = await idleStuckDaemon();
			try {
				await within(daemon.sweep(), 2_000, "the sweep");
				expect(calls.stops).toBe(1);
				expect(readSweepHeartbeat(home.dir)?.ts.getTime()).toBe(now.t);
			} finally {
				release.resolve();
			}
		});
		test("stop() waits out a background idle sweep up to the drain bound, then logs stop_sweep_timeout", async () => {
			const lines: string[] = [];
			const { release, stopStarted, calls, daemon } = await idleStuckDaemon({ sweepMs: 50, stopDrainMs: 200 }, lines);
			// The interval sweep starts the background idle sweep, which sticks in the driver's stop().
			await stopStarted.promise;
			const stopping = daemon.stop();
			try {
				// sleep-ok: the 200 ms stop-drain bound must expire (logging stop_sweep_timeout) before the release lets close() proceed.
				await Bun.sleep(500);
				expect(lines.some((line) => line.includes("event=stop_sweep_timeout"))).toBe(true);
			} finally {
				release.resolve();
			}
			await stopping;
			expect(calls.stops).toBe(1);
		});
	});

	describe("delivery sweep", () => {
		test("the daemon's own sweep expires stale pending rows and re-queues inflight rows with no adapter running", async () => {
			const clock = new FakeClock(Date.now(), 0);
			const lines: string[] = [];
			// No adapter at all: expiry and recovery must not depend on one.
			const daemon = buildDaemon({ channels: [], clock, ...MANUAL_SWEEPS }, lines);
			await daemon.start();
			daemon.store.ensureOrigin(ORIGIN, "sess/e1");
			// The inflight row is claimed first (lowest id), so the later stale row stays pending for the sweep.
			const [held] = daemon.store.recordAnswer({
				originKey: ORIGIN,
				opRef: "op-held",
				threadRef: `${OWNER_DM}:-`,
				parts: ["보내는 중"],
			});
			const [stale] = daemon.store.recordAnswer({
				originKey: ORIGIN,
				opRef: "op-stale",
				threadRef: `${OWNER_DM}:-`,
				parts: ["오래된 답"],
			});
			if (held === undefined || stale === undefined) throw new Error("no rows");
			expect(daemon.store.claimDue(1).map((row) => row.deliveryId)).toEqual([held.deliveryId]);
			expect(daemon.store.getDelivery(held.deliveryId)?.state).toBe("inflight");
			clock.advance(25 * 60 * 60_000);
			await daemon.sweep();
			expect(daemon.store.getDelivery(stale.deliveryId)?.state).toBe("expired");
			expect(daemon.store.getDelivery(held.deliveryId)).toMatchObject({ state: "pending", redelivered: true });
			const swept = lines.filter((line) => line.includes("event=delivery_sweep"));
			expect(swept).toHaveLength(1);
			expect(swept[0]).toContain("expired=1");
			expect(swept[0]).toContain("recovered=1");
		});
	});

	describe("unix socket", () => {
		test("is mode 0600; status op returns the documented schema; bad requests are answered, not fatal", async () => {
			const { transport, daemon } = await startDaemon();
			expect(statSync(daemon.socketPath).mode & 0o777).toBe(0o600);

			const injected = await callDaemon(daemon.socketPath, {
				op: "inject",
				origin: ORIGIN,
				asOwner: true,
				text: "ipc",
			});
			expect(injected).toMatchObject({
				ok: true,
				nonce: expect.any(String),
				threadRef: expect.stringMatching(new RegExp(`^${OWNER_DM}:`)),
			});
			await transport.waitForPosts(echoes("ipc"));

			const response = (await callDaemon(daemon.socketPath, { op: "status" })) as Record<string, unknown> & {
				status: Record<string, unknown> & { openGates: { name: string }[] };
			};
			response.status.openGates = homeGates(response.status.openGates);
			expect(response).toEqual({
				ok: true,
				status: {
					ompVersion: "omp-test 0",
					version: packageVersion(),
					head: Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" })
						.stdout.toString()
						.trim(),
					slo: expect.objectContaining({ availabilityPct: 100, unplannedGaps: 0, restarts: 0 }),
					timezone: "Asia/Seoul",
					configDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
					daemonRunning: true,
					phase: "ready",
					origins: [{ originKey: ORIGIN, epoch: 1, ompPid: null, busy: false }],
					ledger: {
						pending: expect.any(Number),
						inflight: expect.any(Number),
						confirmed: expect.any(Number),
						ambiguous: 0,
						expired: 0,
					},
					inbound: { pending: 0, dispatched: 0, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
					monitors: { count: 0, next: null },
					inboundFailures24h: {}, // no turn failed in this home
					openGates: [], // makeHome writes no backup stamp; the boot backup writes the first one
					hostSessions: { count: expect.any(Number), ceiling: 8 },
				},
			});

			expect(await callDaemon(daemon.socketPath, { op: "nope" })).toMatchObject({ ok: false });
			expect(await callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, text: 5 })).toMatchObject({
				ok: false,
			});
			expect(await callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, text: "x" })).toMatchObject({
				ok: false,
				error: expect.stringContaining("--as-owner"),
			});
			expect(await callDaemon(daemon.socketPath, { op: "status" })).toMatchObject({ ok: true });
		});

		test("stop removes the socket", async () => {
			const { daemon } = await startDaemon();
			await daemon.stop();
			expect(() => statSync(daemon.socketPath)).toThrow();
		});
	});

	describe("single-instance lock", () => {
		test("a second acquire is refused while the holder lives; the file records pid and boot id", () => {
			const path = join(home.dir, "jabbu.lock");
			const lock = acquireLock(path);
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, bootId: currentBootId() });
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(() => acquireLock(path)).toThrow(LockHeldError);
			lock.release();
			expect(() => statSync(path)).toThrow();
			acquireLock(path).release();
		});

		test("a lock from another boot is stale even when its pid is alive", () => {
			const path = join(home.dir, "jabbu.lock");
			writeFileSync(path, JSON.stringify({ pid: process.pid, bootId: "some-earlier-boot", startedAt: 1 }));
			const lock = acquireLock(path);
			expect(lock.info.bootId).toBe(currentBootId());
			lock.release();
		});

		test("qa50b I-21: a fresh unreadable lock (a starter between create and write) is not taken; an old one is", () => {
			const path = join(home.dir, "jabbu.lock");
			writeFileSync(path, "");
			expect(() => acquireLock(path)).toThrow(LockHeldError);
			expect(readFileSync(path, "utf8")).toBe("");
			const old = new Date(Date.now() - 60_000);
			utimesSync(path, old, old);
			acquireLock(path).release();
		});

		test("runDaemon refuses with exit 1 and starts nothing while the lock is held", async () => {
			// I17: the lock comes before recovery, so a dispatched row of a (seemingly) dead process is not touched.
			const ref = seedInbound(7, "left-dispatched", { opRef: "op-held", entryCursor: null });
			const lock = acquireLock(join(home.dir, "jabbu.lock"));
			const { code, output } = await runCaptured(home.config).finally(() => lock.release());
			expect(code).toBe(1);
			expect(output).toContain("already_running");
			const check = homeStore();
			expect(check.getInbound(ref)?.state).toBe("dispatched");
			check.close();
		});
	});

	describe("omp missing at boot", () => {
		/** `runDaemon` on `config` exits 1 naming every `needle`, never reports ready and leaves no lock behind. */
		async function expectRefused(config: TestHome["config"], ...needles: string[]): Promise<void> {
			const { code, output } = await runCaptured(config);
			expect(code).toBe(1);
			for (const needle of needles) expect(output).toContain(needle);
			expect(output).not.toContain("daemon_ready");
			expect(existsSync(join(home.dir, "jabbu.lock"))).toBe(false);
		}

		test("runDaemon refuses with exit 1 and never reports ready when omp is missing", async () => {
			await expectRefused({ ...home.config, ompExecutable: join(home.dir, "no-such-omp") }, "omp_executable_missing");
		});

		test("runDaemon refuses with exit 1 when omp prints garbage instead of a version", async () => {
			const badOmp = join(home.dir, "bad-omp");
			writeFileSync(badOmp, '#!/bin/sh\necho "not omp"\n', { mode: 0o755 });
			await expectRefused({ ...home.config, ompExecutable: badOmp }, "omp_executable_missing");
		});

		test("runDaemon refuses with exit 1 when the workspace is gone, before any omp check (r55 newuser F1)", async () => {
			const workspace = join(home.dir, "workspace");
			rmSync(workspace, { recursive: true });
			await expectRefused(home.config, `workspace ${workspace} missing`, `mkdir -p ${workspace}`);
		});
	});

	describe("crash hooks", () => {
		const points = [
			"after_dispatch",
			"after_final_before_answered",
			"after_answered",
			"after_post_before_confirm",
		] as const;

		test("inert without JABBU_TEST_HOOKS=1, whatever JABBU_TEST_CRASH_AT says", () => {
			const exits: number[] = [];
			for (const point of points) {
				const hook = crashHook({ JABBU_TEST_CRASH_AT: point }, (code) => {
					exits.push(code);
					throw new Error("exit");
				});
				hook(point);
			}
			expect(exits).toEqual([]);
		});

		test("with JABBU_TEST_HOOKS=1 only the named point exits with 137", () => {
			for (const target of points) {
				const exits: number[] = [];
				const hook = crashHook({ JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: target }, (code) => {
					exits.push(code);
					return undefined as never;
				});
				for (const point of points) hook(point);
				expect(exits).toEqual([137]);
			}
		});

		test("an unknown crash point is rejected when hooks are enabled", () => {
			expect(() => crashHook({ JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: "nowhere" })).toThrow("unknown crash point");
		});
	});

	describe("stop() drains running turns before stopping the children", () => {
		/** A started daemon on held turns whose first turn (`text`) runs; `drivers` collects the drivers it opens. */
		async function runningTurn(stopDrainMs: number, text: string) {
			const transport = new WaitingDiscordTransport();
			const drivers: FakeOmpDriver[] = [];
			const lines: string[] = [];
			const daemon = buildDaemon(
				{
					channels: [discordBinding(transport)],
					stopDrainMs,
					driverFactory: (_origin, sessionDir) => {
						const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
						drivers.push(driver);
						return driver;
					},
				},
				lines,
			);
			await daemon.start();
			await daemon.inject({ origin: ORIGIN, asOwner: true, text });
			// The ⏳ placeholder can beat the dispatch chain; the turn_start log line is the real "a turn runs" signal.
			await untilLog(lines, "event=turn_start");
			return { transport, drivers, lines, daemon };
		}

		test("a turn that settles during the drain records its answer; the next boot delivers it, not an interrupted notice", async () => {
			const { transport, drivers, lines, daemon: d1 } = await runningTurn(5_000, "alpha");

			await stopReleasing(d1, drivers[0]);
			// The wait really happened: the drain observed the turn settle inside its bound.
			expect(lines.some((line) => line.includes("event=stop_drained"))).toBe(true);

			// The recorded answer survives the restart: delivered by the second incarnation, no interrupted notice.
			const { daemon: d2 } = await startDaemon(transport);
			expect(d2.store.listInbound({ originKey: ORIGIN, state: "answered" })).toHaveLength(1);
			await transport.waitForPosts(echoes("alpha"));
			expect(transport.posts((text) => text.includes(INTERRUPTED_NOTICE))).toHaveLength(0);
		});

		test("a turn that outlives the drain bound is stopped mid-flight like before (bounded wait, no hang)", async () => {
			const { transport, lines, daemon } = await runningTurn(50, "stuck");

			const startedAt = Date.now();
			await daemon.stop();

			expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50); // the bound was waited out
			expect(Date.now() - startedAt).toBeLessThan(4_000); // not the 20 s default
			expect(lines.some((line) => line.includes("event=stop_drain_timeout"))).toBe(true);
			const after = homeStore();
			expect(after.listInbound({ originKey: ORIGIN, state: "answered" })).toHaveLength(0);
			expect(after.listInbound({ originKey: ORIGIN, state: "dispatched" })).toHaveLength(1);
			after.close();
			expect(transport.posts(echoes("stuck"))).toHaveLength(0);
		});

		test("a pending row behind a running turn stays pending through stop() and is dispatched cleanly by the next boot", async () => {
			const { transport, drivers, lines, daemon: d1 } = await runningTurn(500, "long job");
			// A followup waits behind the running turn: pending until the turn settles.
			await d1.inject({ origin: ORIGIN, asOwner: true, text: "/followup-jabbu queued job" });

			await stopReleasing(d1, drivers[0]); // the turn settles during the drain
			expect(lines.some((line) => line.includes("event=stop_drained"))).toBe(true);

			// The queued followup was never dispatched into the shutdown window: it stays pending for rule (1).
			const after = homeStore();
			expect(after.listInbound({ originKey: ORIGIN, state: "pending" }).map((row) => row.textRef)).toEqual([
				"/followup-jabbu queued job",
			]);
			after.close();

			// The next boot dispatches it cleanly — an answer, not an interrupted notice.
			await startDaemon(transport);
			await transport.waitForPosts(echoes("queued job"));
			expect(transport.posts((text) => text.includes(INTERRUPTED_NOTICE))).toHaveLength(0);
		});

		test("a second stop() while the drain runs awaits the in-flight shutdown instead of resolving at once", async () => {
			const { drivers, lines, daemon } = await runningTurn(5_000, "long job");

			const first = daemon.stop();
			const second = daemon.stop(); // the second signal re-enters stop()
			// sleep-ok: pre-existing wait, moved unchanged when this file was wrapped in describe() (no drain-entered event to await)
			await new Promise<void>((resolve) => setTimeout(resolve, 50)); // the drain is waiting on the held turn
			let secondSettled = false;
			void second.then(() => {
				secondSettled = true;
			});
			// sleep-ok: absence proof: the second stop() must stay pending while the drain waits
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			expect(secondSettled).toBe(false); // re-entry must not let the process exit mid-drain

			drivers[0]?.release();
			await first;
			await second;
			expect(lines.some((line) => line.includes("event=stop_drained"))).toBe(true);
		});
	});

	describe("stop() during start()", () => {
		/** A Discord binding on `transport` whose adapter start resolves `entered`, then blocks until `release`. */
		function slowStart(transport: WaitingDiscordTransport) {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const binding = discordBinding(transport);
			const slow: ChannelBinding = {
				port: binding.port,
				...(binding.readThread === undefined ? {} : { readThread: binding.readThread }),
				createAdapter: (deps) => {
					const adapter = binding.createAdapter(deps);
					const start = adapter.start.bind(adapter);
					adapter.start = async () => {
						entered.resolve();
						await release.promise;
						await start();
					};
					return adapter;
				},
			};
			return { binding: slow, entered, release };
		}

		/** The stopped boot logged no daemon_ready and left no sweep timer armed. */
		async function expectNoBoot(lines: string[]): Promise<void> {
			expect(lines.some((line) => line.includes("event=daemon_ready"))).toBe(false);
			// sleep-ok: a re-armed sweep timer would fire within 200 ms (sweepMs 20) and log sweep_failed against the closed store.
			await Bun.sleep(200);
			expect(lines.some((line) => line.includes("event=sweep_failed"))).toBe(false);
		}

		test("a stop during adapter start ends the boot: start() throws, no daemon_ready, no sweep timer", async () => {
			const lines: string[] = [];
			const { binding, entered, release } = slowStart(new WaitingDiscordTransport());
			const daemon = buildDaemon({ channels: [binding], sweepMs: 20 }, lines);
			const starting = daemon.start();
			await entered.promise;
			const stopping = daemon.stop();
			release.resolve();
			await expect(starting).rejects.toThrow("daemon stopped before start");
			await stopping;
			await expectNoBoot(lines);
		});

		test("a stop during recovery ends the boot: start() throws, no daemon_ready, no sweep timer", async () => {
			// One dispatched row with no cursor: recovery opens a driver for the origin, so the stop lands inside recoverDispatched.
			seedInbound(7, "no-cursor", { opRef: "old:req_1", entryCursor: null });
			const lines: string[] = [];
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const daemon = buildDaemon(
				{
					sweepMs: 20,
					driverFactory: (_origin, sessionDir) => {
						const driver = new FakeOmpDriver({ sessionDir, store: sessions });
						const start = driver.start.bind(driver);
						driver.start = async () => {
							entered.resolve();
							await release.promise;
							await start();
						};
						return driver;
					},
				},
				lines,
			);
			const starting = daemon.start();
			await entered.promise;
			const stopping = daemon.stop();
			await stopping; // the shutdown closes the store while start() is still inside recovery
			release.resolve();
			await expect(starting).rejects.toThrow("daemon stopped before start");
			await expectNoBoot(lines);
		});

		test("a stop during the backfill ends the boot the same way", async () => {
			// 200 done tasks stretch the backfill pass so the stop lands inside it.
			const seed = homeStore();
			for (let i = 0; i < 200; i++) {
				const row = seed.tasks.register({
					title: `backfill-${i}`,
					risk: "L0",
					originKey: ORIGIN,
					threadRef: `${OWNER_DM}:${MSG(1)}`,
					host: null,
					repo: home.dir,
					acceptance: [],
				});
				seed.tasks.transition(row.taskId, "done", "human");
			}
			seed.close();
			const lines: string[] = [];
			// The backfill only runs with wiki notes on; notes go under the test home, never the real agent dir.
			const wikiNotes = { client: "test", agentDir: join(home.dir, "agent") };
			const daemon = buildDaemon({ config: { ...home.config, wikiNotes }, sweepMs: 20 }, lines);
			const starting = daemon.start();
			// The socket appears at IPC start, just before the backfill: the stop lands inside the pass.
			const deadline = Date.now() + 5_000;
			while (!existsSync(daemon.socketPath)) {
				if (Date.now() > deadline) throw new Error("ipc socket never appeared");
				// sleep-ok: finite poll: 5 ms step under a 5 s deadline
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
			}
			const stopping = daemon.stop();
			await expect(starting).rejects.toThrow("daemon stopped before start");
			await stopping;
			await expectNoBoot(lines);
		});

		test("stale approval cards are expired before any adapter starts taking clicks", async () => {
			// A card left pending by the dead process: its buttons must be gone before the gateway can deliver a click.
			const seed = homeStore();
			seed.createApproval({
				approvalId: `${OWNER_DM}:${MSG(5)}`,
				channel: OWNER_DM,
				messageTs: MSG(5),
				summary: "git push --force",
				createdAt: Date.now(),
				expiresAt: Date.now() + 30 * 60_000,
			});
			seed.close();
			const lines: string[] = [];
			const transport = new WaitingDiscordTransport();
			const { binding, entered, release } = slowStart(transport);
			const daemon = buildDaemon({ channels: [binding] }, lines);
			const starting = daemon.start();
			await entered.promise;
			// The adapter start is still gated: the stale card must already be rewritten, before any click can arrive.
			const expired = await transport.waitForCall(
				(call) =>
					call.method === "editMessage" &&
					call.messageId === MSG(5) &&
					(call.content ?? "").includes("재시작으로 만료됨"),
			);
			expect(expired.method).toBe("editMessage");
			expect(daemon.store.getApproval(`${OWNER_DM}:${MSG(5)}`)?.status).toBe("expired");
			release.resolve();
			await starting;
			expect(lines.some((line) => line.includes("event=daemon_ready"))).toBe(true);
		});
	});

	describe("sweep timer overlap guard", () => {
		test("ticks while a sweep runs are shed, never queued", async () => {
			const daemon = buildDaemon({ sweepMs: 20, stopDrainMs: 200 });
			// Wrap sweep(): the first call blocks until released, later calls block forever, so a
			// queued sweep (the pre-fix chain) is observable as a second call starting.
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const firstFinished = Promise.withResolvers<void>();
			const stuck = Promise.withResolvers<void>(); // never resolved: a queued sweep never finishes
			let starts = 0;
			const origSweep = daemon.sweep.bind(daemon);
			daemon.sweep = async () => {
				starts += 1;
				if (starts === 1) {
					entered.resolve();
					await release.promise;
					await origSweep();
					firstFinished.resolve();
				} else {
					await stuck.promise;
					await origSweep();
				}
			};
			await daemon.start();
			await entered.promise;
			// sleep-ok: ticks must fire while the first sweep is blocked (sweepMs 20); 100 ms covers ~5 ticks.
			await Bun.sleep(100);
			release.resolve();
			await firstFinished.promise;
			// Two microtask turns: the chain's next callback (if any) starts before this resumes.
			await Promise.resolve();
			await Promise.resolve();
			expect(starts).toBe(1);
			await daemon.stop();
		});
	});

	/** Background dispatches log their outcome; the log sink is the deterministic "the drain ran" signal. */
	async function untilLog(lines: string[], needle: string, count = 1): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (lines.filter((line) => line.includes(needle)).length < count) {
			if (Date.now() > deadline) throw new Error(`log line never appeared: ${needle}`);
			// sleep-ok: finite poll: 5 ms step under a 5 s deadline
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
	}

	describe("media sweep on the injected clock", () => {
		const HOUR = 60 * 60_000;

		test("the age cutoff and the hourly gate follow DaemonOptions.clock, not the wall clock", async () => {
			// Far from the wall clock: only the injected time can judge these files.
			const clock = new FakeClock(Date.now() + 30 * 24 * HOUR, 0);
			const daemon = buildDaemon({ clock, ...MANUAL_SWEEPS });
			await daemon.start();
			const dir = join(home.dir, "media", "inbound", "1");
			mkdirSync(dir, { recursive: true });
			const stale = join(dir, "stale.bin");
			const fresh = join(dir, "fresh.bin");
			for (const [path, ageMs] of [
				[stale, 25 * HOUR],
				[fresh, HOUR],
			] as const) {
				writeFileSync(path, "x");
				const at = new Date(clock.t - ageMs);
				utimesSync(path, at, at);
			}
			await daemon.sweep();
			expect(existsSync(stale)).toBe(false);
			expect(existsSync(fresh)).toBe(true);
			// Within the hour the gate holds; an hour of injected time later the file is 24h+ old and goes.
			clock.advance(30 * 60_000);
			await daemon.sweep();
			expect(existsSync(fresh)).toBe(true);
			clock.advance(24 * HOUR);
			await daemon.sweep();
			expect(existsSync(fresh)).toBe(false);
		});
	});

	describe("sweep retry for stranded pending rows (dispatch_pending_failed follow-up)", () => {
		let clock: FakeClock;
		let lines: string[];

		beforeEach(() => {
			clock = new FakeClock(Date.now(), 0);
			lines = [];
		});

		/** A started daemon on the fake clock that retries stranded rows after a minute; `drivers` collects its drivers. */
		async function startRetryDaemon(holdTurns: boolean) {
			const transport = new WaitingDiscordTransport();
			const drivers: FakeOmpDriver[] = [];
			const daemon = buildDaemon(
				{
					channels: [discordBinding(transport)],
					clock,
					gateSweepMs: 0,
					taskSweepMs: 0,
					pendingRetryMs: 60_000,
					driverFactory: (_origin, sessionDir) => {
						const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns });
						drivers.push(driver);
						return driver;
					},
				},
				lines,
			);
			await daemon.start();
			return { transport, drivers, daemon };
		}

		/**
		 * After a warm-up turn, a ledger that cannot bump the epoch throws out of `/new-jabbu`'s drain: the row strands
		 * pending with only a log line. Returns its ref and `repair`, which gives the ledger its `newEpoch` back.
		 */
		async function strandNewJabbu(daemon: Daemon, transport: WaitingDiscordTransport) {
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: "warmup" });
			await transport.waitForPosts(echoes("warmup"));
			const newEpoch = daemon.store.newEpoch.bind(daemon.store);
			daemon.store.newEpoch = () => {
				throw new Error("database is locked");
			};
			const { threadRef } = await daemon.inject({ origin: ORIGIN, asOwner: true, text: "/new-jabbu" });
			await untilLog(lines, "event=dispatch_pending_failed");
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");
			const repair = (): void => {
				daemon.store.newEpoch = newEpoch;
			};
			return { threadRef, repair };
		}

		test("failed retries alert the owner once, then recovery re-dispatches and re-arms the incident", async () => {
			const { transport, drivers, daemon } = await startRetryDaemon(false);
			const { threadRef, repair } = await strandNewJabbu(daemon, transport);
			// No turn failure either: the strand is a log line only.
			expect(transport.posts((text) => text.startsWith("[turn failed]"))).toHaveLength(0);

			// Two failed sweep retries stay quiet; the third alerts the owner once, in the owner DM.
			const sign = String(new Error("database is locked"));
			// The retry runs in the background of the sweep: wait for each one's outcome before the next sweep.
			for (let i = 0; i < PENDING_ALERT_AFTER - 1; i++) {
				clock.advance(61_000);
				await daemon.sweep();
				await untilLog(lines, "event=pending_retry_failed", i + 1);
			}
			expect(transport.posts((text) => text.includes("보내지 못하고"))).toHaveLength(0);
			const alerted = transport.waitForPosts((text) => text.includes("보내지 못하고"));
			clock.advance(61_000);
			await daemon.sweep();
			await alerted;
			const notices = transport.posts((text) => text.includes("보내지 못하고"));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.channelId).toBe(OWNER_DM);
			expect(notices[0]?.content).toContain(ORIGIN);
			expect(notices[0]?.content).toContain("database is locked");
			expect(lines.some((line) => line.includes("event=pending_dispatch_notified"))).toBe(true);

			// A further failed retry stays quiet for 24h (same sign, incident repeat suppression).
			clock.advance(61_000);
			await daemon.sweep();
			expect(transport.posts((text) => text.includes("보내지 못하고"))).toHaveLength(1);

			// Recovery: the ledger works again, the next sweep's retry dispatches the row with no human action.
			expect(drivers).toHaveLength(1);
			repair();
			const answered = transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
			clock.advance(61_000);
			await daemon.sweep();
			await answered;
			// `/new` discards pending rows, its own command row included (the answer still goes to its thread).
			expect(daemon.store.getInbound(threadRef)?.state).toBe("discarded");
			// Progress resolved the standing incident: the same sign counts fresh if it ever comes back.
			expect(daemon.store.recordAlertIncident(`dispatch:${ORIGIN}`, sign, clock.now())).toMatchObject({
				notify: true,
				count: 1,
			});
		});

		test("a forward wall jump neither retries a fresh row nor fires the owner alert early (r50 F2)", async () => {
			const { transport, daemon } = await startRetryDaemon(false);
			const { repair } = await strandNewJabbu(daemon, transport);

			// One sweep anchors the jump guard while the row is still fresh (1s old in guarded time).
			clock.advance(1_000);
			await daemon.sweep();
			expect(lines.some((line) => line.includes("event=pending_retry_failed"))).toBe(false);

			// A +2h wall step with no monotonic time passing: the row is minutes old in guarded time, so the
			// sweep stays quiet — no retry, no owner alert.
			clock.advanceWall(2 * 3_600_000);
			await daemon.sweep();
			await Bun.sleep(100); // sleep-ok: a wrongly-started retry logs asynchronously; the wait lets it surface
			expect(lines.some((line) => line.includes("event=pending_retry_failed"))).toBe(false);
			expect(transport.posts((text) => text.includes("보내지 못하고"))).toHaveLength(0);

			// Genuine monotonic time passing re-arms the retry: the first failure lands.
			clock.advance(61_000);
			await daemon.sweep();
			await untilLog(lines, "event=pending_retry_failed", 1);
			repair();
		});

		test("a restart drain's held rows are not retried or reported as stuck; cancelling the drain dispatches them", async () => {
			const { transport, drivers, daemon } = await startRetryDaemon(true);
			daemon.setDraining(true);
			const { threadRef } = await daemon.inject({ origin: ORIGIN, asOwner: true, text: "held by the drain" });
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");

			for (let i = 0; i < PENDING_ALERT_AFTER + 1; i++) {
				clock.advance(61_000);
				await daemon.sweep();
			}
			expect(transport.posts((text) => text.includes("보내지 못하고"))).toHaveLength(0);
			expect(lines.some((line) => line.includes("event=pending_dispatch_notified"))).toBe(false);
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");

			daemon.setDraining(false);
			await untilLog(lines, "event=turn_start");
			expect(daemon.store.getInbound(threadRef)?.state).toBe("dispatched");
			const answered = transport.waitForPosts(echoes("held by the drain"));
			drivers[0]?.release();
			await answered;
		});

		test("a stale pending row is left alone while the origin is busy, and a fresh row is never retried", async () => {
			const { transport, drivers, daemon } = await startRetryDaemon(true);
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: "long job" });
			await untilLog(lines, "event=turn_start");
			const { threadRef } = await daemon.inject({ origin: ORIGIN, asOwner: true, text: "/followup-jabbu queued job" });
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");

			// Fresh row: the sweep does not touch it (the normal dispatch path owns it).
			await daemon.sweep();
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");
			expect(lines.some((line) => line.includes("event=pending_retry_failed"))).toBe(false);

			// Stale but the turn is running: the followup is the origin's normal queue, so the sweep stays out.
			clock.advance(61_000);
			await daemon.sweep();
			expect(daemon.store.getInbound(threadRef)?.state).toBe("pending");
			expect(drivers[0]?.calls.some((call) => call.startsWith("steer:"))).toBe(false);
			expect(lines.some((line) => line.includes("event=pending_retry_failed"))).toBe(false);

			// The turn settles and dispatching stops with the daemon: the followup is left for the next boot (rule 1),
			// untouched by the sweep at every point (it never steered or prompted while the origin was busy).
			await stopReleasing(daemon, drivers[0]);
			const after = homeStore();
			expect(after.listInbound({ originKey: ORIGIN, state: "pending" }).map((row) => row.textRef)).toEqual([
				"/followup-jabbu queued job",
			]);
			after.close();
			expect(transport.posts((text) => text.includes(INTERRUPTED_NOTICE))).toHaveLength(0);
		});
	});

	describe("provider limit notice", () => {
		test("provider limit: a limit that returns after a successful turn DMs the owner again (a turn's success resolves the incident)", async () => {
			const transport = new WaitingDiscordTransport();
			const daemon = buildDaemon({
				channels: [discordBinding(transport)],
				driverFactory: (_origin, sessionDir) =>
					new FakeOmpDriver({
						sessionDir,
						store: sessions,
						events: [
							{
								type: "auto_retry_start",
								attempt: 1,
								maxAttempts: 10,
								delayMs: 500,
								errorMessage:
									'429 {"error":{"type":"rate_limit_error","message":"[1310][Weekly/Monthly Limit Exhausted]"}}',
							},
						],
					}),
			});
			await daemon.start();

			await daemon.inject({ origin: ORIGIN, asOwner: true, text: "first" });
			await transport.waitForPosts((text) => text.startsWith("⚠️ 모델 공급자 한도 소진("));
			await transport.waitForPosts(echoes("first"));
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: "second" });
			await transport.waitForPosts(echoes("second"));
			await daemon.pump();

			const notices = transport.posts((text) => text.startsWith("⚠️ 모델 공급자 한도 소진("));
			// Each turn's success ends the standing provider:limit incident, so the next limit is a fresh one and alerts again.
			expect(notices).toHaveLength(2);
			expect(notices[0]?.channelId).toBe(OWNER_DM); // the owner DM
			expect(notices[0]?.content).toContain(ORIGIN);
			expect(notices[0]?.content).toContain("Limit Exhausted");
		});
	});

	// AC-3 of T-20261111-03: refusing injects at cards changed nothing outside card threads — a channel inject (root or an
	// ordinary thread) and the daemon's own button paths (TASK merge, approval retry) still take the owner message.
	describe("inject and owner-message buttons outside card threads (card guard regression)", () => {
		const inbound = (daemon: Daemon, text: string) =>
			daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith(text));

		/** The owner clicks `customId` on the bot's message `card` in `channel` (a server channel or thread: with `guild_id`). */
		const click = (
			transport: WaitingDiscordTransport,
			customId: string,
			card: string,
			channel: string,
			guildId?: string,
		) =>
			transport.emitInteraction({
				id: `81000000000000000${card.slice(-1)}`,
				application_id: "600000000000000000",
				type: 3,
				token: "tok-click",
				channel_id: channel,
				guild_id: guildId,
				user: { id: OWNER },
				data: { custom_id: customId, component_type: 2 },
				message: { id: card, channel_id: channel },
			});

		/** The server channel `CHANNEL` and a thread in it (a Discord thread is a channel; its id is its starter message's). */
		const withThread = (transport: WaitingDiscordTransport, thread: string): void => {
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			transport.setChannel({ id: thread, type: 11, parentId: CHANNEL, guildId: GUILD });
		};

		test("a discord/ch inject without a thread and into an ordinary thread is recorded", async () => {
			const { transport, daemon } = await startDaemon();
			const thread = MSG(3);
			withThread(transport, thread);
			await daemon.inject({ origin: `discord/ch/${CHANNEL}`, asOwner: true, text: "채널 루트" });
			expect(inbound(daemon, "채널 루트")).toHaveLength(1);

			const injected = await daemon.inject({
				origin: `discord/ch/${CHANNEL}`,
				asOwner: true,
				text: "스레드 후속",
				thread,
			});
			expect(injected.threadRef).toBe(`${CHANNEL}:${thread}`);
			expect(inbound(daemon, "스레드 후속").map((row) => row.threadRef)).toEqual([`${CHANNEL}:${thread}`]);
		});

		test("a TASK card merge click puts the owner's '머지해' in the task thread", async () => {
			const { transport, daemon } = await startDaemon();
			const thread = MSG(9);
			withThread(transport, thread);
			const task = daemon.store.tasks.register({
				title: "로그 회전",
				risk: "L2",
				originKey: `discord/ch/${CHANNEL}/t/${thread}`,
				threadRef: `${CHANNEL}:${thread}`,
				host: null,
				repo: "/r/repo",
				acceptance: acceptanceItems(["하나"]),
			});
			daemon.store.tasks.transition(task.taskId, "review", "bot");
			const card = await transport.createMessage({ channelId: thread, content: "🔍 머지 대기 카드" });
			await click(transport, `jabbu:task:merge:${task.taskId}`, card.id, thread, GUILD);
			expect(inbound(daemon, "머지해").map((row) => row.threadRef)).toEqual([`${CHANNEL}:${thread}`]);
		});

		test("a retry click on an expired approval card puts '다시 요청: …' in the asking thread", async () => {
			const { transport, daemon } = await startDaemon();
			transport.setChannel({ id: OWNER_DM, type: 1 });
			const asking = (await transport.createMessage({ channelId: OWNER_DM, content: "묻던 스레드" })).id;
			const card = (await transport.createMessage({ channelId: OWNER_DM, content: "🔐 승인 요청\nforce push main" }))
				.id;
			const approvalId = `${OWNER_DM}:${card}`;
			const now = Date.now();
			daemon.store.createApproval({
				approvalId,
				channel: OWNER_DM,
				messageTs: card,
				summary: "force push main",
				createdAt: now,
				expiresAt: now + 60_000,
				originKey: ORIGIN,
				originThreadRef: `${OWNER_DM}:${asking}`,
			});
			daemon.store.decideApproval(approvalId, "expired", now);
			await click(transport, `jabbu:approval:retry:${OWNER_DM}:${card}`, card, OWNER_DM);
			// A DM has no threads: the request is an owner message on the DM origin, put in as a reply to the asking message.
			expect(inbound(daemon, "다시 요청: force push main").map((row) => row.originKey)).toEqual([ORIGIN]);
			expect(
				transport.posts((text) => text === "🔘 다시 요청 (버튼)").map((post) => post.messageReference?.messageId),
			).toEqual([asking]);
		});
	});

	// Muse review 2, defect 2: one chat adapter that cannot start must not keep the daemon (and the other platforms) down.
	describe("adapter start isolation", () => {
		/** A Discord transport whose gateway is refused (a revoked bot token). */
		class RefusedDiscordTransport extends WaitingDiscordTransport {
			override async start(): Promise<{ botUserId: string; applicationId: string }> {
				throw new Error("discord refused the bot token");
			}
		}

		test("when the only adapter fails to start, the start fails", async () => {
			const lines: string[] = [];
			const daemon = buildDaemon({ channels: [discordBinding(new RefusedDiscordTransport())] }, lines);
			await expect(daemon.start()).rejects.toThrow("every chat adapter failed to start");
			expect(lines.filter((line) => line.includes("event=adapter_start_failed"))).toHaveLength(1);
		});
	});

	// Muse review 2, defect 3: a store write that throws while the core settles a lane message (its callers fire and forget
	// it) must neither become an unhandled rejection nor leave the row dispatched.
	describe("lane settle failure", () => {
		test("a recordAnswer that throws during a lane start: the process lives, the row is discarded, the failure logged", async () => {
			const rejections: unknown[] = [];
			const onRejection = (reason: unknown): void => {
				rejections.push(reason);
			};
			process.on("unhandledRejection", onRejection);
			try {
				const transport = new WaitingDiscordTransport();
				const lines: string[] = [];
				const settleFailed = Promise.withResolvers<void>();
				const daemon = buildDaemon({ channels: [discordBinding(transport)] }, (line) => {
					lines.push(line);
					if (line.includes("event=lane_settle_failed")) settleFailed.resolve();
				});
				await daemon.start();
				const store = daemon.store;
				const recordAnswer = store.recordAnswer.bind(store);
				store.recordAnswer = (input) => {
					if (input.opRef.startsWith("lane:")) throw new Error("database is locked");
					return recordAnswer(input);
				};

				await transport.emitMessage(ownerMessage(MSG(5), "작업: 고착 확인 @/nonexistent/repo"));
				await within(settleFailed.promise, 5_000, "event=lane_settle_failed");

				expect(lines.some((line) => line.includes("event=lane_settle_failed") && line.includes("lane_start"))).toBe(
					true,
				);
				expect(store.getInbound(`${OWNER_DM}:${MSG(5)}`)?.state).toBe("discarded");
				expect(rejections).toEqual([]);
			} finally {
				process.off("unhandledRejection", onRejection);
			}
		});
	});
});

// The daemon's version in the IPC contract: `status` and unknown-op replies name it, so a stale daemon is visible.
describe("daemon IPC version", () => {
	test("packageVersion matches package.json", () => {
		const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
			version?: unknown;
		};
		expect(pkg.version).toBe(packageVersion());
	});

	test("an unknown op names the daemon version", async () => {
		const reply = await handleIpc(
			{} as unknown as DaemonContext,
			{} as unknown as DaemonIpcHost,
			{} as unknown as DaemonTaskLanding,
			{ op: "bogus" },
		);
		expect(reply).toEqual({ ok: false, error: "unknown op", version: packageVersion() });
	});

	test("r45 F2: ipcErrorSuffix names a string version and drops anything else", () => {
		expect(ipcErrorSuffix({ ok: false, error: "unknown op", version: "0.1.0" })).toBe(" (daemon version 0.1.0)");
		expect(ipcErrorSuffix({ ok: false, error: "x" })).toBe("");
		expect(ipcErrorSuffix({ ok: false, version: 3 })).toBe("");
		expect(ipcErrorSuffix("nope")).toBe("");
		expect(ipcErrorSuffix(null)).toBe("");
	});

	test("live op reports whether a turn runs, even with an empty view (r48 W-F2)", async () => {
		const host = {} as unknown as DaemonIpcHost;
		const landing = {} as unknown as DaemonTaskLanding;
		const view = { seq: 1, inboundId: "m1" };
		const ctx = (live: unknown, busy: string[]) =>
			({ router: { liveView: () => live, busyOrigins: () => busy } }) as unknown as DaemonContext;
		expect(await handleIpc(ctx(null, ["discord/ch/1"]), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual(
			{
				ok: true,
				live: null,
				running: true,
			},
		);
		expect(await handleIpc(ctx(view, ["discord/ch/1"]), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual(
			{
				ok: true,
				live: view,
				running: true,
			},
		);
		expect(await handleIpc(ctx(null, []), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual({
			ok: true,
			live: null,
			running: false,
		});
		expect(
			await handleIpc({} as unknown as DaemonContext, host, landing, { op: "live", origin: "discord/ch/1" }),
		).toEqual({ ok: true, live: null, running: false });
		expect(await handleIpc(ctx(null, []), host, landing, { op: "live" })).toEqual({
			ok: true,
			live: null,
			running: false,
		});
	});

	test("drain_cut_status reports the last cut for its stamp, null otherwise (r45 F1)", async () => {
		const ctx = {
			lastDrainCut: { applyStamp: "20261125-000000", opRefs: 1, approvals: 2 },
		} as unknown as DaemonContext;
		const host = {} as unknown as DaemonIpcHost;
		const landing = {} as unknown as DaemonTaskLanding;
		expect(await handleIpc(ctx, host, landing, { op: "drain_cut_status", applyStamp: "20261125-000000" })).toEqual({
			ok: true,
			cut: { applyStamp: "20261125-000000", opRefs: 1, approvals: 2 },
		});
		expect(await handleIpc(ctx, host, landing, { op: "drain_cut_status", applyStamp: "other" })).toEqual({
			ok: true,
			cut: null,
		});
		expect(
			await handleIpc({} as unknown as DaemonContext, host, landing, {
				op: "drain_cut_status",
				applyStamp: "20261125-000000",
			}),
		).toEqual({ ok: true, cut: null });
	});

	test("drain_cut still routes to the daemon with its stamp", async () => {
		const calls: string[] = [];
		const host = {
			drainCut: async (applyStamp: string) => {
				calls.push(applyStamp);
				return { ok: true, opRefs: 1, approvals: 0 };
			},
		} as unknown as DaemonIpcHost;
		expect(
			await handleIpc({} as unknown as DaemonContext, host, {} as unknown as DaemonTaskLanding, {
				op: "drain_cut",
				applyStamp: "s1",
			}),
		).toEqual({ ok: true, opRefs: 1, approvals: 0 });
		expect(calls).toEqual(["s1"]);
	});
});

describe("daemon-upload", () => {
	const OWNER = "100000000000000001";
	const BOT = "500000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const THREAD = "700000000000000001";

	let tempDirs: string[];
	let homeDir: string;
	let workspaceDir: string;
	let transport: FakeDiscordTransport;
	let channel: DiscordChannel;
	let ctx: DaemonContext;
	let logs: string[];

	const makeTempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

	beforeEach(() => {
		tempDirs = [];
		homeDir = makeTempDir("jabbu-upload-home-");
		workspaceDir = join(homeDir, "workspace");
		mkdirSync(join(homeDir, "secrets"), { recursive: true });
		mkdirSync(workspaceDir, { recursive: true });
		logs = [];
		transport = new FakeDiscordTransport({ botUserId: BOT });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, guildId: GUILD, parentId: CH });
		channel = new DiscordChannel(transport, { ownerUserId: OWNER });
		const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
		ctx = {
			options: { config: { homeDir, workspaceDir } },
			channels: registryOf(channel),
			log,
		} as unknown as DaemonContext;
	});

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
		}
	});

	describe("daemon upload IPC", () => {
		test("handleUploadIpc and handleIpc op:upload upload a workspace file, redact comment, and return permalink", async () => {
			const reportPath = join(workspaceDir, "eval.md");
			writeFileSync(reportPath, "# evaluation\n", "utf8");

			const fakeToken = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
			const reply = (await handleIpc(ctx, {} as unknown as DaemonIpcHost, {} as unknown as DaemonTaskLanding, {
				op: "upload",
				origin: `discord/ch/${CH}/t/${THREAD}`,
				path: "eval.md",
				title: "Eval",
				comment: `token=${fakeToken}`,
			})) as { ok?: boolean; fileId?: string; url?: string };

			expect(reply.ok).toBe(true);
			expect(typeof reply.fileId).toBe("string");
			expect(reply.url).toBe(`https://discord.com/channels/${GUILD}/${THREAD}/${reply.fileId}`);
			const uploads = transport.calls.filter((call) => call.method === "uploadFile");
			expect(uploads).toHaveLength(1);
			expect(uploads[0]?.channelId).toBe(THREAD);
			expect(uploads[0]?.content).not.toContain(fakeToken);
			expect(logs.some((line) => line.includes("file_uploaded"))).toBe(true);
		});

		test("a permalink failure still returns fileId without url, and logs permalink_failed", async () => {
			const reportPath = join(workspaceDir, "eval.md");
			writeFileSync(reportPath, "# evaluation\n", "utf8");
			// Warm the channel cache so the upload's own lookup does not consume the queued failure.
			await channel.channelInfo(THREAD);
			transport.failNext.getChannel = [new Error("discord read failed")];
			const reply = (await handleUploadIpc(ctx, {
				origin: `discord/ch/${CH}/t/${THREAD}`,
				path: "eval.md",
			})) as { ok?: boolean; fileId?: string; url?: string };
			expect(reply.ok).toBe(true);
			expect(typeof reply.fileId).toBe("string");
			expect(reply.url).toBeUndefined();
			expect(logs.some((line) => line.includes("permalink_failed"))).toBe(true);
		});

		test("refuses files inside secrets or containing token-like secret strings without calling uploadFile", async () => {
			const secretFile = join(homeDir, "secrets", "bot-token");
			writeFileSync(secretFile, "secret-data", "utf8");
			const r1 = (await handleUploadIpc(ctx, {
				origin: `discord/ch/${CH}`,
				path: secretFile,
			})) as { ok?: boolean; error?: string };
			expect(r1.ok).toBe(false);
			expect(r1.error).toContain("protected directory");

			const leakedFile = join(workspaceDir, "leak.txt");
			writeFileSync(leakedFile, ["sk", "ant", "api03", "0123456789abcdefghij0123456789ab"].join("-"), "utf8");
			const r2 = (await handleUploadIpc(ctx, {
				origin: `discord/ch/${CH}`,
				path: leakedFile,
			})) as { ok?: boolean; error?: string };
			expect(r2.ok).toBe(false);
			expect(r2.error).toContain("token-like secret");
			expect(transport.calls.filter((call) => call.method === "uploadFile")).toHaveLength(0);
		});

		test("rejects missing origin/path and non-chat origins", async () => {
			const missing = (await handleUploadIpc(ctx, { origin: "", path: "a.md" })) as { ok?: boolean; error?: string };
			expect(missing.ok).toBe(false);
			expect(missing.error).toContain("needs origin and path");

			const nonChat = (await handleUploadIpc(ctx, { origin: "monitor/1", path: "a.md" })) as {
				ok?: boolean;
				error?: string;
			};
			expect(nonChat.ok).toBe(false);
			expect(nonChat.error).toContain("chat origin");
		});
	});

	describe("jabbu-pocket upload CLI", () => {
		test("returns exit 2 when --origin or --path is missing and exit 1 when home has no config.json", async () => {
			const origErr = process.stderr.write.bind(process.stderr);
			let stderrText = "";
			process.stderr.write = ((chunk: string | Uint8Array) => {
				stderrText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				return true;
			}) as typeof process.stderr.write;
			try {
				expect(await uploadCommand(["--origin", `discord/ch/${CH}`], homeDir)).toBe(2);
				expect(stderrText).toContain("upload needs --origin and --path");
				stderrText = "";
				expect(await uploadCommand(["--origin", `discord/ch/${CH}`, "--path", "a.md"], homeDir)).toBe(1);
				expect(stderrText).toContain("no config.json");
			} finally {
				process.stderr.write = origErr;
			}
		});

		test("a successful upload without a message link warns on stderr but still exits 0", async () => {
			writeFileSync(join(homeDir, "config.json"), "{}\n");
			const server = startIpcServer(join(homeDir, "jabbu.sock"), async () => ({ ok: true, fileId: "999" }));
			const origOut = process.stdout.write.bind(process.stdout);
			const origErr = process.stderr.write.bind(process.stderr);
			let stdoutText = "";
			let stderrText = "";
			process.stdout.write = ((chunk: string | Uint8Array) => {
				stdoutText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				return true;
			}) as typeof process.stdout.write;
			process.stderr.write = ((chunk: string | Uint8Array) => {
				stderrText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				return true;
			}) as typeof process.stderr.write;
			try {
				expect(await uploadCommand(["--origin", `discord/ch/${CH}`, "--path", "eval.md"], homeDir)).toBe(0);
				expect(stdoutText).toBe("uploaded fileId=999\n");
				expect(stderrText).toContain("upload: uploaded but the message link could not be built (fileId=999)");
			} finally {
				process.stdout.write = origOut;
				process.stderr.write = origErr;
				server.stop();
			}
		});
	});
});

describe("daemon-repeated-failures", () => {
	let dir: string;
	let store: Store;
	let clock: FakeClock;
	let posts: Array<{ scope: string; text: string }>;
	let routable: boolean;
	let alerts: RepeatedFailureAlerts;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-repeated-"));
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		posts = [];
		routable = true;
		alerts = new RepeatedFailureAlerts({
			store: () => store,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			post: () => (routable ? (scope, text) => posts.push({ scope, text }) : undefined),
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** `n` occurrences of `event`, one minute apart. */
	function fail(n: number, event = "wiki_note_failed", fields: LogFields = { error: "outbox missing" }): void {
		for (let i = 0; i < n; i += 1) {
			alerts.observe(event, fields);
			clock.advance(60_000);
		}
	}

	describe("RepeatedFailureAlerts", () => {
		test("below the threshold nothing is posted; reaching it posts once with the event and last error", () => {
			fail(REPEAT_THRESHOLD - 1);
			expect(posts).toEqual([]);
			fail(1, "wiki_note_failed", { error: "sweep exited 2" });
			expect(posts).toHaveLength(1);
			expect(posts[0]?.scope).toBe("repeat:wiki_note_failed");
			expect(posts[0]?.text).toContain("wiki_note_failed");
			expect(posts[0]?.text).toContain("sweep exited 2");
		});

		test("further occurrences inside the 24h repeat window post nothing more", () => {
			fail(REPEAT_THRESHOLD + 20);
			expect(posts).toHaveLength(1);
		});

		test("each watched event counts on its own; an unwatched warning never posts", () => {
			fail(REPEAT_THRESHOLD - 1, "wiki_note_failed");
			fail(REPEAT_THRESHOLD - 1, "records_commit_failed");
			fail(REPEAT_THRESHOLD * 3, "model_apply_unavailable");
			expect(posts).toEqual([]);
			fail(1, "records_commit_failed");
			expect(posts.map((p) => p.scope)).toEqual(["repeat:records_commit_failed"]);
		});

		test("occurrences spread wider than the window never reach the threshold", () => {
			for (let i = 0; i < REPEAT_THRESHOLD * 2; i += 1) {
				alerts.observe("wiki_note_failed", { error: "x" });
				clock.advance(REPEAT_WINDOW_MS / (REPEAT_THRESHOLD - 1));
			}
			expect(posts).toEqual([]);
		});

		test("a burst after a quiet window is told again (the old incident resolves first)", () => {
			fail(REPEAT_THRESHOLD);
			clock.advance(REPEAT_WINDOW_MS);
			fail(REPEAT_THRESHOLD);
			expect(posts).toHaveLength(2);
		});

		test("with no routable owner nothing is recorded, so the first routable occurrence posts", () => {
			routable = false;
			fail(REPEAT_THRESHOLD + 1);
			expect(posts).toEqual([]);
			routable = true;
			fail(1);
			expect(posts).toHaveLength(1);
		});

		test("a non-string error field reads as unknown", () => {
			fail(REPEAT_THRESHOLD, "records_commit_failed", { error: { code: 1 } });
			expect(posts[0]?.text).toContain("알 수 없음");
		});
	});

	describe("watchWarnings", () => {
		test("writes every level through and shows only warnings to the observer, after they are written", () => {
			const order: string[] = [];
			const inner = createLogger({ sink: (line) => order.push(`log:${/event=(\S+)/.exec(line)?.[1]}`), clock, redact });
			const log = watchWarnings(inner, (event) => order.push(`seen:${event}`));
			log.info("a");
			log.warn("b", { x: 1 });
			log.error("c");
			expect(order).toEqual(["log:a", "log:b", "seen:b", "log:c"]);
		});
	});
});
