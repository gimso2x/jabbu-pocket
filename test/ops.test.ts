import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { STALL_STATUS_TEXT } from "../src/channel/text";
import { doctorCommand } from "../src/cli/index";
import { isProviderLimit, type ProviderLimitInfo, type StallEscalation, type TurnProgress } from "../src/core/mailbox";
import { toolActivityText } from "../src/core/mailbox-helpers";
import { TOP_LEVEL_TS, threadRefOf } from "../src/core/normalize";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { taskOriginKey } from "../src/core/origin-prefixes";
import { remoteSshArgv } from "../src/core/remote-shell";
import {
	FIRST_EVENT_STALL_MS,
	type InboundRecord,
	MONITOR_STALL_ABORT_MS,
	STALL_MS,
	STALL_NOTIFY_COUNT,
	STALL_NOTIFY_MS,
	STALL_RELEASE_MS,
} from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { GATE_RESOLVE_CLOSED_SWEEPS } from "../src/daemon/daemon-constants";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { checkBackupBundle, runDoctor } from "../src/daemon/doctor";
import { callDaemon } from "../src/daemon/ipc";
import { renderStatusText } from "../src/daemon/status-render";
import type { EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { MONITOR_SCHEMA } from "../src/monitors/ledger";
import type { MonitorSpec } from "../src/monitors/spec";
import { OmpDriverError, type OmpEvent, type OmpState } from "../src/omp/driver";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { readStamp, runBackup, STAMP_FILE } from "../src/ops/backup";
import { BackupError } from "../src/ops/backup-error";
import { collectGates, INBOUND_STARVATION_MS, SWEEP_STALLED_MS, TURNS_FAILING_WINDOW_MS } from "../src/ops/gates";
import { type GcOptions, type GcResult, gcSessions } from "../src/ops/gc";
import { activeWorkOrigins } from "../src/ops/gc-lanes";
import { SWEEP_HEARTBEAT_FILE } from "../src/ops/heartbeat";
import { LOG_FILES, LOG_MAX_BYTES, LogDirError, openLogSink, rotatingFileSink } from "../src/ops/logfile";
import { redact } from "../src/redact";
import { ALERT_INCIDENT_REPEAT_MS, type Store } from "../src/store/db";
import { normalizeIncidentError } from "../src/store/incidents";
import { localDay } from "../src/time";
import { hasTable } from "../src/turn/gc-ledger";
import {
	BOT,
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
import { killSpawned, runMain, spawnDaemon } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { FakeClock } from "./helpers/fake-clock";
import { type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { writeStampAt } from "./helpers/gates-ledger";
import { ListeningDriver } from "./helpers/listening-driver";
import { isRoot } from "./helpers/privileges";
import { echoes } from "./helpers/turn-prompt";
import { within } from "./helpers/within";
import { writeExecScript } from "./helpers/write-exec-script";

const T = (text: string) => expect.objectContaining({ text, state: "running" });
const ORIGIN = `discord/dm/${OWNER_DM}`;
const DAY_MS = 24 * 60 * 60 * 1000;

function makeBackdatedSession(
	path: string,
	ageDays: number,
	opts: { backdateParent?: boolean; fileAgeDays?: number } = {},
): void {
	mkdirSync(path, { recursive: true });
	const file = join(path, "session.jsonl");
	writeFileSync(file, "{}\n");
	const fileTime = new Date(Date.now() - (opts.fileAgeDays ?? ageDays) * DAY_MS);
	const dirTime = new Date(Date.now() - ageDays * DAY_MS);
	utimesSync(file, fileTime, fileTime);
	utimesSync(path, dirTime, dirTime);
	if (opts.backdateParent) utimesSync(dirname(path), dirTime, dirTime);
}

function writeOpsConfig(homeDir: string, extra: Record<string, unknown>): void {
	writeFileSync(
		join(homeDir, "config.json"),
		JSON.stringify({
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: OWNER,
					applicationId: "600000000000000000",
					botTokenFile: "secrets/discord-bot-token",
				},
			},
			workspaceDir: "workspace",
			...extra,
		}),
		{ mode: 0o600 },
	);
}

/** Fake driver whose events, steer failures and prompt failures the test controls. */
class OpsDriver extends ListeningDriver {
	/** Rejects the next cursor reads: nothing was sent yet, so the mailbox leaves the row pending. */
	failLeafIds = 0;
	failPrompts = 0;
	/** Message a failing prompt throws; the default is the stale-model sign. */
	failPromptMessage?: string;

	override async leafId(): Promise<string | null> {
		if (this.failLeafIds > 0) {
			this.failLeafIds--;
			throw new Error("steer refused");
		}
		return super.leafId();
	}

	override async prompt(text: string): Promise<string> {
		if (this.failPrompts > 0) {
			this.failPrompts--;
			throw new OmpDriverError("rpc_error", this.failPromptMessage ?? "Could not restore model: fake/alpha");
		}
		return super.prompt(text);
	}

	/** Make `state()` fail like a child that does not answer `get_state`. */
	failState = false;
	override async state(): Promise<OmpState> {
		if (this.failState) throw new OmpDriverError("rpc_error", "get_state timed out");
		return super.state();
	}
}

let counter = 0;
function msg(text: string): InboundRecord {
	const id = `m${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
}

/** Dispatch is fire-and-forget behind the 👀 ack, so a test simulating turn silence waits for `turn_start` first. */
async function untilLine(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for a log line");
		// sleep-ok: finite poll: 5 ms step under a 5 s deadline
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** The driver of the first omp child the test started. */
function firstDriver(drivers: readonly OpsDriver[]): OpsDriver {
	const driver = drivers[0];
	if (!driver) throw new Error("no driver was started");
	return driver;
}

/** A UTC cron monitor that runs `check` and queues an overlapping fire. */
const cronMonitor = (name: string, schedule: string): MonitorSpec => ({
	name,
	trigger: { kind: "cron", schedule, timezone: "UTC" },
	instruction: "check",
	overlap: "queue",
	enabled: true,
});

/** omp's first `auto_retry_start` of a turn (attempt 1 of 10) for `errorMessage`. */
const retryStart = (errorMessage: unknown): OmpEvent => ({
	type: "auto_retry_start",
	attempt: 1,
	maxAttempts: 10,
	delayMs: 500,
	errorMessage,
});

describe("event log lines and stall detection (mailbox, fake clock)", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let drivers: OpsDriver[];
	let lines: string[];
	let stalls: Array<{ originKey: string; threadRef: string; stalled: boolean; silentMs: number }>;
	let escalations: StallEscalation[];
	/** What `onStallEscalate` reports back: `false` = the notice was not delivered (re-arm); `undefined` = delivered. */
	let stallEscalateResult: boolean | Promise<boolean> | undefined;
	let providerLimits: ProviderLimitInfo[];
	let activities: Array<{ originKey: string; threadRef: string; progress: TurnProgress }>;
	let driverOptions: FakeOmpDriverOptions;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ops-"));
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		lines = [];
		stalls = [];
		escalations = [];
		stallEscalateResult = undefined;
		providerLimits = [];
		activities = [];
		driverOptions = { holdTurns: true };
		const sessions = new FakeSessionStore();
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			statusProvider: () => "status",
			onStall: (info) => stalls.push(info),
			onStallEscalate: (info) => {
				escalations.push(info);
				return stallEscalateResult;
			},
			onProviderLimit: (info) => providerLimits.push(info),
			onProgress: (info) => activities.push(info),
			driverFactory: (_origin, sessionDir) => {
				const driver = new OpsDriver({ ...driverOptions, sessionDir, store: sessions });
				drivers.push(driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("turn_start, steer_delivered, steer_failed action=defer and omp_exit are key=value lines", async () => {
		await router.route(msg("first"));
		await router.route(msg("second"));
		const driver = firstDriver(drivers);
		driver.failLeafIds = 1;
		await router.route(msg("third"));
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle(); // runs behind the exit handler on the actor's chain

		expect(lines.find((l) => l.includes("event=turn_start"))).toMatch(
			/ level=info event=turn_start origin=discord\/dm\/200000000000000001 epoch=1 opRef=\S+$/,
		);
		expect(lines.find((l) => l.includes("event=steer_delivered"))).toMatch(
			/ level=info event=steer_delivered origin=discord\/dm\/200000000000000001 id=m\d+ opRef=\S+$/,
		);
		expect(lines.find((l) => l.includes("event=steer_failed"))).toMatch(
			/ level=warn event=steer_failed origin=discord\/dm\/200000000000000001 id=m\d+ action=defer error=/,
		);
		expect(lines.find((l) => l.includes("event=omp_exit"))).toMatch(
			/ level=warn event=omp_exit origin=discord\/dm\/200000000000000001 code=137 expected=false stderr="fake crash"$/,
		);
	});

	test("a turn with no event for 120 s raises one stall_alert; an event clears it and re-arms the detector", async () => {
		await router.route(msg("long task"));
		const driver = firstDriver(drivers);
		const turn = store.listInbound({ originKey: ORIGIN })[0];

		// A-1: a turn with no output at all is in the first-event phase and alerts at FIRST_EVENT_STALL_MS from start.
		clock.advance(FIRST_EVENT_STALL_MS - 1);
		expect(router.sweepStalls()).toBe(0);
		expect(lines.some((l) => l.includes("stall_alert"))).toBe(false);

		clock.advance(1);
		expect(router.sweepStalls()).toBe(1);
		const alert = lines.filter((l) => l.includes("event=stall_alert"));
		expect(alert).toHaveLength(1);
		expect(alert[0]).toMatch(
			/ level=info event=stall_alert origin=discord\/dm\/200000000000000001 silentMs=60000 opRef=\S+ phase=first_event$/,
		);
		expect(stalls).toEqual([
			{ originKey: ORIGIN, threadRef: turn?.threadRef ?? "missing", stalled: true, silentMs: FIRST_EVENT_STALL_MS },
		]);

		clock.advance(STALL_MS); // still silent: no second alert for the same silence
		expect(router.sweepStalls()).toBe(0);
		expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(1);

		// The first output ends the first-event phase: later stalls run on the 120 s stream clock.
		driver.emitEvent({ type: "tool_execution_update" });
		expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(true);

		clock.advance(STALL_MS - 1);
		expect(router.sweepStalls()).toBe(0);
		clock.advance(1);
		expect(router.sweepStalls()).toBe(1); // a new silence of the same turn is a new stall, merged into the alert
		expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(1);
		expect(lines.filter((l) => l.includes("event=stall_repeat"))).toHaveLength(1);
	});

	test("repeated stalls of one turn log stall_alert once then stall_repeat; the status text does not flip", async () => {
		await router.route(msg("long task"));
		const driver = firstDriver(drivers);
		// The 2026-10-30 pattern: 2 min silence, one event, 3 min calm... silence again.
		for (let round = 0; round < 3; round++) {
			clock.advance(STALL_MS);
			expect(router.sweepStalls()).toBe(1);
			clock.advance(8 * 60_000);
			driver.emitEvent({ type: "tool_execution_update" });
			clock.advance(3 * 60_000 - STALL_MS); // below the release window: the next stall comes first
		}
		expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(1);
		const repeats = lines.filter((l) => l.includes("event=stall_repeat"));
		expect(repeats).toHaveLength(2);
		expect(repeats[1]).toMatch(/ count=3 totalSilentMs=\d+$/);
		expect(stalls.map((s) => s.stalled)).toEqual([true]);
	});

	test("the stalled status text is released once the turn runs past the release window without stalling", async () => {
		await router.route(msg("long task"));
		const driver = firstDriver(drivers);
		clock.advance(STALL_MS);
		router.sweepStalls();
		driver.emitEvent({ type: "tool_execution_update" });
		clock.advance(STALL_RELEASE_MS - 1);
		driver.emitEvent({ type: "tool_execution_update" }); // keeps the turn lively but is not a reason to release yet
		router.sweepStalls();
		expect(stalls.map((s) => s.stalled)).toEqual([true]);
		clock.advance(1);
		router.sweepStalls();
		expect(stalls.map((s) => s.stalled)).toEqual([true, false]);
		expect(lines.some((l) => l.includes("event=stall_released"))).toBe(true);
	});

	/** `STALL_NOTIFY_COUNT` stalls of one turn, each ended by an event a minute later; `beforeRound` runs before each. */
	const stallRounds = (driver: OpsDriver, beforeRound: (round: number) => void = () => {}) => {
		for (let round = 0; round < STALL_NOTIFY_COUNT; round++) {
			beforeRound(round);
			clock.advance(STALL_MS);
			router.sweepStalls();
			clock.advance(60_000);
			driver.emitEvent({ type: "tool_execution_update" });
		}
	};

	test("conversation origin: the third stall of a turn asks the owner once and never aborts the turn", async () => {
		await router.route(msg("long task"));
		const driver = firstDriver(drivers);
		stallRounds(driver, () => expect(escalations).toHaveLength(0));
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({ originKey: ORIGIN, kind: "notify", count: STALL_NOTIFY_COUNT });
		clock.advance(STALL_MS);
		router.sweepStalls(); // a fourth stall of the same turn: no second DM
		clock.advance(60 * 60_000);
		router.sweepStalls();
		expect(escalations).toHaveLength(1);
		expect(driver.calls).not.toContain("abort");
		expect(lines.filter((l) => l.includes("event=stall_escalated"))).toHaveLength(1);
	});

	test("a stall escalation whose notice was not delivered re-arms: the next stall check asks the owner again", async () => {
		stallEscalateResult = false; // the first post is not delivered
		await router.route(msg("long task"));
		stallRounds(firstDriver(drivers));
		expect(escalations).toHaveLength(1);
		await Promise.resolve(); // let the re-arm (a promise continuation) land before the next check
		// The undelivered notice re-arms the escalation: the next stall check asks again.
		stallEscalateResult = Promise.resolve(true);
		clock.advance(STALL_MS);
		router.sweepStalls();
		expect(escalations).toHaveLength(2);
		expect(lines.filter((l) => l.includes("event=stall_escalated"))).toHaveLength(2);
		// A delivered notice stays once per turn.
		clock.advance(STALL_MS);
		router.sweepStalls();
		expect(escalations).toHaveLength(2);
	});

	test("a stall escalation whose post rejects re-arms: the next stall check asks the owner again", async () => {
		await router.route(msg("long task"));
		stallRounds(firstDriver(drivers), (round) => {
			// Created on the last round only: a rejected promise with no handler yet would be unhandled.
			if (round === STALL_NOTIFY_COUNT - 1) stallEscalateResult = Promise.reject(new Error("store locked"));
		});
		expect(escalations).toHaveLength(1);
		// The rejection takes two promise hops to reach the re-arm (await, then the catch on the voided call).
		await Promise.resolve();
		await Promise.resolve();
		expect(lines.some((l) => l.includes("event=stall_escalate_failed"))).toBe(true);
		// The rejected notice re-arms the escalation: the next stall check asks again.
		stallEscalateResult = Promise.resolve(true);
		clock.advance(STALL_MS);
		router.sweepStalls();
		expect(escalations).toHaveLength(2);
		expect(lines.filter((l) => l.includes("event=stall_escalated"))).toHaveLength(2);
	});

	test("conversation origin: one long silence past the time threshold asks the owner once", async () => {
		await router.route(msg("stuck forever"));
		clock.advance(STALL_MS);
		router.sweepStalls();
		clock.advance(STALL_NOTIFY_MS - STALL_MS - 1);
		router.sweepStalls();
		expect(escalations).toHaveLength(0);
		clock.advance(1);
		router.sweepStalls();
		clock.advance(5 * 60_000);
		router.sweepStalls();
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({ kind: "notify", count: 1, totalSilentMs: STALL_NOTIFY_MS });
		expect(store.listInbound({ originKey: ORIGIN })[0]?.state).toBe("dispatched");
	});

	test("a new turn of the same origin counts its stalls from zero", async () => {
		await router.route(msg("first"));
		const driver = firstDriver(drivers);
		for (let round = 0; round < 2; round++) {
			clock.advance(STALL_MS);
			router.sweepStalls();
			driver.emitEvent({ type: "tool_execution_update" });
		}
		driver.release();
		await untilLine(() => store.listInbound({ originKey: ORIGIN }).every((r) => r.state !== "dispatched"));
		await router.route(msg("second"));
		clock.advance(STALL_MS);
		router.sweepStalls();
		expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(2);
		expect(escalations).toHaveLength(0);
	});

	/** Fires monitor `monitorId` by hand (a new `watch` monitor by default) and waits until a turn has started. */
	const fireWatchEvent = async (monitorId = store.monitors.addMonitor(cronMonitor("watch", "0 0 1 1 *")).id) => {
		const event = store.monitors.admitManual(monitorId);
		const origin = `monitor/${monitorId}`;
		const id = `monitor:${monitorId}:${event.eventId}:1`;
		expect(store.monitors.markDispatched(event.eventId, id)).toBe(true);
		await router.route({
			platformMessageId: id,
			originKey: origin,
			ownerVerified: true,
			text: "check",
			threadRef: threadRefOf(OWNER_DM, TOP_LEVEL_TS),
		});
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		return { monitorId, event, origin };
	};

	test("monitor origin: silence past the abort threshold aborts the turn, fails the monitor event and tells the owner once", async () => {
		const { event, origin } = await fireWatchEvent();
		const driver = firstDriver(drivers);
		// A-1: the first output puts the turn on the stream clock, which this test measures against.
		driver.emitEvent({ type: "message_update" });

		clock.advance(STALL_MS);
		router.sweepStalls();
		clock.advance(MONITOR_STALL_ABORT_MS - STALL_MS - 1);
		router.sweepStalls();
		expect(escalations).toHaveLength(0);
		expect(driver.calls).not.toContain("abort");

		clock.advance(1);
		router.sweepStalls();
		await untilLine(() => store.monitors.getEvent(event.eventId)?.stage === "failed");
		expect(driver.calls).toContain("abort");
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({ originKey: origin, kind: "abort", totalSilentMs: MONITOR_STALL_ABORT_MS });
		expect(store.monitors.getEvent(event.eventId)?.error).toContain("stall_abort");
		expect(router.mailbox(origin).state.busy).toBe(false);
		router.sweepStalls();
		expect(escalations).toHaveLength(1);
	});

	test("monitor origin: a stall-abort notice lost to a failed post is retried until it lands", async () => {
		const { event, origin } = await fireWatchEvent();
		const driver = firstDriver(drivers);
		stallEscalateResult = false; // the first post is not delivered
		clock.advance(MONITOR_STALL_ABORT_MS);
		router.sweepStalls();
		await untilLine(() => escalations.length === 1); // the first attempt was dropped
		// The retry re-asks while the post reports not delivered: the second attempt lands.
		stallEscalateResult = Promise.resolve(true);
		await untilLine(() => escalations.length === 2);
		expect(escalations).toHaveLength(2);
		expect(escalations[0]).toMatchObject({ originKey: origin, kind: "abort", totalSilentMs: MONITOR_STALL_ABORT_MS });
		await untilLine(() => store.monitors.getEvent(event.eventId)?.stage === "failed");
		expect(driver.calls).toContain("abort");
		expect(store.monitors.getEvent(event.eventId)?.error).toContain("stall_abort");
		expect(router.mailbox(origin).state.busy).toBe(false);
		// The turn is aborted: no third attempt, no re-arm.
		router.sweepStalls();
		expect(escalations).toHaveLength(2);
	});

	test("monitor origin: a failure while settling the aborted turn is logged as stall_abort_settle_failed", async () => {
		await fireWatchEvent();
		store.recordTurnFailure = () => {
			throw new Error("ledger write failed");
		};
		clock.advance(MONITOR_STALL_ABORT_MS);
		router.sweepStalls();
		await untilLine(() => lines.some((l) => l.includes("event=stall_abort_settle_failed")));
		expect(lines.some((l) => l.includes("event=stall_abort_settle_failed") && l.includes("ledger write failed"))).toBe(
			true,
		);
		expect(lines.some((l) => l.includes("event=stall_abort_failed"))).toBe(false);
	});

	test("monitor origin: a fire queued behind the stalled turn runs on a fresh child after the abort", async () => {
		const { monitorId } = await fireWatchEvent();
		const first = firstDriver(drivers);
		first.failLeafIds = 1; // the steer cannot start: the row stays pending behind the running turn
		await fireWatchEvent(monitorId);

		clock.advance(MONITOR_STALL_ABORT_MS);
		router.sweepStalls();
		await untilLine(() => drivers.length === 2);
		expect(first.calls).toContain("abort");
		await untilLine(() => drivers[1]?.calls.some((c) => c.startsWith("prompt:")) === true);
		expect(first.calls.filter((c) => c.startsWith("prompt:"))).toHaveLength(1);
	});

	test("no stall_alert while a host tool (approval wait) runs; silence after it returns alerts as before", async () => {
		await router.route(msg("deploy"));
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);
		// A-1: the first output puts the turn on the stream clock, so the tool rest is measured against STALL_MS.
		driver.emitEvent({ type: "message_update" });
		const mailbox = router.mailbox(ORIGIN);
		const click = Promise.withResolvers<string>();
		const approval = mailbox.trackHostTool(() => click.promise);
		expect(router.hostToolsRunning()).toBe(1);

		clock.advance(3 * STALL_MS); // the owner takes minutes to click
		expect(router.sweepStalls()).toBe(0);
		clock.advance(2 * STALL_NOTIFY_MS);
		expect(router.sweepStalls()).toBe(0);
		expect(escalations).toHaveLength(0);
		expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(false);

		click.resolve("approved");
		expect(await approval).toBe("approved");
		expect(router.hostToolsRunning()).toBe(0);
		// The silence is measured from the tool's return, not from the turn's last omp event.
		clock.advance(STALL_MS - 1);
		expect(router.sweepStalls()).toBe(0);
		clock.advance(1);
		expect(router.sweepStalls()).toBe(1);
		expect(lines.filter((l) => l.includes("event=stall_alert"))).toHaveLength(1);
	});

	test("a failing host tool still ends its rest from stall detection", async () => {
		await router.route(msg("upload"));
		const mailbox = router.mailbox(ORIGIN);
		await expect(mailbox.trackHostTool(() => Promise.reject(new Error("upload refused")))).rejects.toThrow(
			"upload refused",
		);
		expect(mailbox.hostToolsRunning).toBe(0);
		clock.advance(STALL_MS);
		expect(router.sweepStalls()).toBe(1);
	});

	test("an idle origin never raises a stall", async () => {
		await router.route(msg("quick"));
		const driver = firstDriver(drivers);
		const settled = new Promise<void>((resolve) => driver.onFinal(() => resolve()));
		driver.release();
		await settled;
		await router.mailbox(ORIGIN).sweepIdle(); // runs behind the final handler on the actor's chain
		clock.advance(10 * STALL_MS);
		expect(router.sweepStalls()).toBe(0);
	});

	test("a long turn that keeps emitting events keeps inbound_starved closed; silence opens it", async () => {
		await router.route(msg("long task"));
		const driver = firstDriver(drivers);
		const starved = () => collectGates({ homeDir: dir, now: clock.t }).find((g) => g.name === "inbound_starved");

		for (let i = 0; i < 4; i++) {
			clock.advance(INBOUND_STARVATION_MS - 60_000);
			driver.emitEvent({ type: "tool_execution_update" });
		}
		expect(starved()?.state).toBe("closed");

		clock.advance(INBOUND_STARVATION_MS);
		expect(starved()?.state).toBe("open");
	});

	test("tool_execution_start reaches onProgress: the tool count and one line per call (tool name plus short args)", async () => {
		driverOptions.toolCalls = [
			{ name: "bash", args: { command: "git status", cwd: "/tmp" } },
			{ name: "read", args: { file_path: "a.ts" } },
		];
		const record = msg("job");
		await router.route(record);
		// The fake driver reports tool calls from a macrotask (socket delivery), after the turn is recorded.
		await untilLine(() => activities.length >= 2);
		const base = { steers: 0, retries: 0 };
		expect(activities).toEqual([
			{
				originKey: ORIGIN,
				threadRef: record.threadRef,
				progress: { ...base, tools: 1, recentTools: [T("bash command=git status")] },
			},
			{
				originKey: ORIGIN,
				threadRef: record.threadRef,
				progress: { ...base, tools: 2, recentTools: [T("bash command=git status"), T("read file_path=a.ts")] },
			},
		]);
		// The events still count as turn events: no stall is raised while tools keep starting.
		expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(false);
	});

	test("progress: todo results, steered messages and model retries reach onProgress; view reads and errors do not", async () => {
		const record = msg("job");
		await router.route(record);
		const driver = firstDriver(drivers);
		const phases = [
			{
				name: "구현",
				tasks: [
					{ content: "드라이버", status: "completed" },
					{ content: "카드", status: "in_progress" },
					{ content: "버린 일", status: "abandoned" },
					{ content: "문서", status: "pending" },
				],
			},
		];
		const todoEnd = (op: string, isError = false): OmpEvent => ({
			type: "tool_execution_end",
			toolName: "todo",
			isError,
			result: { content: [], details: { op, phases } },
		});
		driver.emitEvent(todoEnd("view"));
		driver.emitEvent(todoEnd("done", true));
		expect(activities).toEqual([]);
		driver.emitEvent(todoEnd("start"));
		driver.emitEvent({ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 1, errorMessage: "timeout" });
		await router.route(msg("추가 지시"));
		const todo = { done: 1, total: 3, current: "카드" };
		expect(activities.map((a) => a.progress)).toEqual([
			{ tools: 0, recentTools: [], steers: 0, retries: 0, todo },
			{ tools: 0, recentTools: [], steers: 0, retries: 2, todo },
			{ tools: 0, recentTools: [], steers: 1, retries: 2, todo },
		]);
		expect(activities.every((a) => a.threadRef === record.threadRef)).toBe(true);
	});

	const ZAI_LIMIT_ERROR =
		'429 {"type":"error","error":{"type":"rate_limit_error","code":"1310","message":"[1310][Weekly/Monthly Limit Exhausted]"}}';
	const TIMEOUT_ERROR = "OpenAI completions stream timed out while waiting for the first event";

	test("provider limit: the fake driver's scripted auto_retry_start calls onProviderLimit once, even when repeated", async () => {
		driverOptions.events = [retryStart(ZAI_LIMIT_ERROR)];
		const record = msg("job");
		await router.route(record);
		await untilLine(() => providerLimits.length >= 1);
		const driver = firstDriver(drivers);
		driver.emitEvent(retryStart(ZAI_LIMIT_ERROR));
		driver.emitEvent({ ...retryStart(ZAI_LIMIT_ERROR), attempt: 2 });
		expect(providerLimits).toEqual([
			{ originKey: ORIGIN, threadRef: record.threadRef, attempt: 1, maxAttempts: 10, errorMessage: ZAI_LIMIT_ERROR },
		]);
		expect(lines.filter((l) => l.includes("event=provider_limit_hit"))).toHaveLength(1);
		expect(lines.some((l) => l.includes("event=provider_limit_hit") && l.includes("Limit Exhausted"))).toBe(true);
	});

	test("provider limit: a first-event timeout, malformed errorMessage values and malformed auto_retry_end events do not call the hook", async () => {
		await router.route(msg("job"));
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);
		driver.emitEvent(retryStart(TIMEOUT_ERROR));
		driver.emitEvent(retryStart(undefined));
		driver.emitEvent(retryStart(429));
		driver.emitEvent({ type: "auto_retry_start", attempt: 1 });
		driver.emitEvent({ type: "auto_retry_end", success: false, attempt: 3 }); // no finalError
		driver.emitEvent({ type: "auto_retry_end", success: false, attempt: 3, finalError: 429 });
		driver.emitEvent({ type: "auto_retry_end", success: true, attempt: 2, finalError: "429 rate_limit_error" });
		expect(providerLimits).toEqual([]);
		expect(lines.some((l) => l.includes("event=provider_limit_hit"))).toBe(false);
		driver.release();
	});

	test("provider limit: auto_retry_end with finalError alone (retry.maxDelayMs path) calls the hook with maxAttempts 0, once per turn with a later retry start", async () => {
		const record = msg("job");
		await router.route(record);
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);
		driver.emitEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: "exceeds retry.maxDelayMs … Original error: 429 rate_limit_error",
		});
		driver.emitEvent(retryStart(ZAI_LIMIT_ERROR));
		expect(providerLimits).toEqual([
			{
				originKey: ORIGIN,
				threadRef: record.threadRef,
				attempt: 3,
				maxAttempts: 0,
				errorMessage: "exceeds retry.maxDelayMs … Original error: 429 rate_limit_error",
			},
		]);
		driver.release();
	});

	test("provider limit: retry and fallback events do not refresh the stall clock", async () => {
		await router.route(msg("job"));
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);
		clock.advance(STALL_MS);
		expect(router.sweepStalls()).toBe(1);
		expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(true);
		driver.emitEvent(retryStart(ZAI_LIMIT_ERROR));
		driver.emitEvent({ type: "retry_fallback_applied", from: "zai/a", to: "zai/b", role: "default", reason: "429" });
		expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(false);
		expect(lines.some((l) => l.includes("event=retry_fallback_applied") && l.includes("to=zai/b"))).toBe(true);
		driver.emitEvent({ type: "message_update" }); // a real event still clears it
		expect(lines.some((l) => l.includes("event=stall_cleared"))).toBe(true);
		driver.release();
	});

	test("provider limit: isProviderLimit separates usage limits from other retry causes", () => {
		for (const message of [
			ZAI_LIMIT_ERROR,
			"429 Too Many Requests",
			"Too Many Requests",
			"rate-limit exceeded",
			"You exceeded your quota",
			"Usage limit reached",
			"rate_limit",
		]) {
			expect(isProviderLimit(message)).toBe(true);
		}
		for (const message of [TIMEOUT_ERROR, "connection reset", "overloaded_error 529", "", "error 14290"]) {
			expect(isProviderLimit(message)).toBe(false);
		}
	});

	test("toolActivityText prefers naming keys, keeps at most two scalars and degrades to the tool name", () => {
		expect(toolActivityText("bash", { command: "git status", cwd: "/tmp" })).toBe("bash command=git status");
		expect(toolActivityText("web", { q: "omp discord", depth: 2 })).toBe("web q=omp discord depth=2"); // no naming key: first two
		expect(toolActivityText("mcp", { payload: { nested: true } })).toBe("mcp"); // non-scalar args are not shown
		expect(toolActivityText("bash", "git push --force")).toBe("bash git push --force");
		expect(toolActivityText("bash", undefined)).toBe("bash");
		// omp's intent (or an `i` left in the args) names the call better than a heredoc's first characters.
		expect(toolActivityText("bash", { command: "cat > /tmp/a.js <<'EOF'" }, "Reading  Discord\nthread")).toBe(
			"bash · Reading Discord thread",
		);
		expect(toolActivityText("read", { path: "a.ts", i: "Reading config" })).toBe("read · Reading config");
		expect(toolActivityText("bash", { command: "git status" }, "  ")).toBe("bash command=git status");
	});
});

/** Records every message edit's text so a test can await the one it expects. */
class UpdateWatchingTransport extends WaitingDiscordTransport {
	readonly updates: string[] = [];
	readonly #waiters = new Set<() => void>();

	override async editMessage(args: EditMessageArgs): Promise<void> {
		await super.editMessage(args);
		this.updates.push(args.content ?? "");
		for (const waiter of [...this.#waiters]) waiter();
	}

	/** Resolves on the first update at or after index `from` whose text satisfies `match` (bounded wait). */
	waitForUpdate(match: (text: string) => boolean, from = 0, timeoutMs = 10_000): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (!this.updates.slice(from).some(match)) return;
			clearTimeout(timer);
			this.#waiters.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			this.#waiters.delete(check);
			reject(new Error(`timed out waiting for a status update; saw ${JSON.stringify(this.updates)}`));
		}, timeoutMs);
		this.#waiters.add(check);
		check();
		return promise;
	}
}

/**
 * A test daemon on `home` whose omp children are `OpsDriver`s built from `driver`, each handed to `onDriver` as it
 * starts; every log line lands in `lines`. `daemon` adds daemon options.
 */
function opsDaemon(rig: {
	home: TestHome;
	transport: WaitingDiscordTransport;
	clock: FakeClock;
	lines: string[];
	onDriver: (driver: OpsDriver) => void;
	driver?: FakeOmpDriverOptions;
	daemon?: Partial<DaemonOptions>;
}): Daemon {
	const sessions = new FakeSessionStore();
	const { clock, lines } = rig;
	return testDaemon({
		config: rig.home.config,
		channels: [discordBinding(rig.transport)],
		clock,
		log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
		...rig.daemon,
		driverFactory: (_origin, sessionDir) => {
			const driver = new OpsDriver({ ...rig.driver, sessionDir, store: sessions });
			rig.onDriver(driver);
			return driver;
		},
	});
}

describe("daemon surface: status text, stall status, delivery_state", () => {
	let home: TestHome;
	let clock: FakeClock;
	let transport: UpdateWatchingTransport;
	let daemon: Daemon;
	let drivers: OpsDriver[];
	let lines: string[];

	beforeEach(() => {
		home = makeHome("jabbu-ops-daemon-");
		clock = new FakeClock();
		clock.t = Date.now();
		transport = new UpdateWatchingTransport();
		drivers = [];
		lines = [];
	});

	afterEach(async () => {
		await daemon?.stop();
		killSpawned();
		home.remove();
	});

	async function startDaemon(driver: FakeOmpDriverOptions = {}): Promise<void> {
		daemon = opsDaemon({ home, transport, clock, lines, driver, onDriver: (started) => drivers.push(started) });
		await daemon.start();
	}

	test("the status message shows '⏸ 응답 없음 2분' after 120 s of silence and returns to '⏳' when events resume", async () => {
		await startDaemon({ holdTurns: true });
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "long task" });
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);

		clock.advance(STALL_MS);
		await daemon.sweep();
		await transport.waitForUpdate((text) => text.startsWith(STALL_STATUS_TEXT));
		expect(lines.some((l) => l.includes("event=stall_alert"))).toBe(true);

		// Events resuming do not flip the text back at once (stalls of one turn are merged)...
		driver.emitEvent({ type: "message_update" });
		await daemon.sweep();
		expect(transport.updates.at(-1)?.startsWith(STALL_STATUS_TEXT)).toBe(true);
		// ...only a calm stretch of STALL_RELEASE_MS after the clearing event releases it.
		const before = transport.updates.length;
		clock.advance(STALL_RELEASE_MS);
		driver.emitEvent({ type: "message_update" });
		await daemon.sweep();
		await transport.waitForUpdate((text) => text.startsWith("⏳ 작업 중"), before);

		driver.release();
		await transport.waitForPosts((text) => echoes("long task")(text));
	});

	test("the running status shows '⏳ 작업 중 · mm:ss · 도구 N회' plus the tool lines, and the stall text takes the first line", async () => {
		await startDaemon({ holdTurns: true, toolCalls: [{ name: "bash", args: { command: "git status" } }] });
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "long task" });
		await untilLine(() => lines.some((l) => l.includes("event=turn_start")));
		const driver = firstDriver(drivers);

		// Tool activity is stored as it happens and rendered on the regular 15 s cadence. The fake reports the tool call
		// a macrotask after `turn_start`: a sweep before it lands renders the bare status and spends the cadence slot, so
		// the activity would wait for a next sweep that never comes. `tool_start` is logged in the step that stores it.
		await untilLine(() => lines.some((l) => l.includes("event=tool_start")));
		clock.advance(16_000);
		await daemon.sweep();
		await transport.waitForUpdate((text) => text.includes("bash command=git status"));
		expect(transport.updates.at(-1)).toMatch(/^⏳ 작업 중 · \d{2}:\d{2} · 도구 1회\n▸ bash command=git status$/);

		// Silence puts the stall text on the first line; the progress lines stay under it.
		clock.advance(STALL_MS);
		await daemon.sweep();
		const stalled = transport.updates.at(-1)?.split("\n") ?? [];
		expect(stalled[0]?.startsWith(`${STALL_STATUS_TEXT} · `)).toBe(true);
		expect(stalled.slice(1)).toEqual(["▸ bash command=git status"]);

		// Events resume: back to ⏳ with the last known activity.
		driver.emitEvent({ type: "message_update" });
		await transport.waitForUpdate((text) => text.startsWith("⏳ 작업 중") && text.includes("bash"));
		driver.release();
		await transport.waitForPosts((text) => echoes("long task")(text));
	});

	test("delivery rows log from=new -> pending -> inflight -> confirmed", async () => {
		await startDaemon();
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "hello" });
		await transport.waitForPosts((text) => echoes("hello")(text));
		await daemon.pump(); // the confirm of the delivery runs behind the post
		const states = lines
			.filter((l) => l.includes("event=delivery_state"))
			.map((l) => /from=(\S+) to=(\S+)/.exec(l)?.slice(1));
		expect(states).toEqual([
			["new", "pending"],
			["pending", "inflight"],
			["inflight", "confirmed"],
		]);
		expect(lines.find((l) => l.includes("event=delivery_state"))).toMatch(
			/ event=delivery_state id=1 from=new to=pending$/,
		);
	});

	test("!status answers this conversation's context line, then exactly what `jabbu-pocket status` prints", async () => {
		await startDaemon();
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "hello" });
		await transport.waitForPosts((text) => echoes("hello")(text));
		await daemon.pump();
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "!status" });
		await transport.waitForPosts((text) => text.startsWith("이 대화 컨텍스트:"));
		const ack = transport.posts((text) => text.startsWith("이 대화 컨텍스트:"))[0];
		const cli = await runMain(home.dir, ["status"]);
		expect(cli.code, cli.stderr).toBe(0);
		const [first, ...rest] = (ack?.content ?? "").split("\n");
		// The fake child reports no context use: the line says so instead of a made-up 0.
		expect(first).toBe("이 대화 컨텍스트: 알 수 없음 · 모델 fake/alpha");
		const body = rest.join("\n");
		expect(body).toContain("데몬 실행 중");
		// host_pressure reads this machine's live load and memory at each call: its numbers may move between the reads.
		// The typed `!status` is itself a ledger row, so the reply was cut while it was still dispatched: only the two
		// ledger lines differ from the CLI read taken after it was answered.
		const steady = (text: string | undefined) =>
			text
				?.replace(/host_pressure .*/, "host_pressure <live>")
				.split("\n")
				.filter((line) => !line.startsWith("장부 ") && !line.startsWith("입수 "))
				.join("\n");
		expect(steady(cli.stdout)).toBe(`${steady(body)}\n`);
		expect(steady(renderStatusText(daemon.status()))).toBe(steady(body));
	});

	test("!status starts with the asking conversation's context: use, idle session, unreadable child", async () => {
		await startDaemon({ context: { tokens: 123000, window: 1000000, percent: 12.3 } });
		const failing = "discord/dm/200000000000000003";
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "hello" });
		await daemon.inject({ origin: failing, asOwner: true, text: "hi" });
		await transport.waitForPosts((text) => text.startsWith("ECHO"), 2);
		const [, broken] = drivers;
		if (!broken) throw new Error("no driver for the failing origin");
		broken.failState = true;
		const used = "이 대화 컨텍스트: 123k / 1,000k (12%) · 모델 fake/alpha";

		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "!status" });
		await transport.waitForPosts((text) => text.startsWith("이 대화 컨텍스트:"));
		const typed = transport.posts((text) => text.startsWith("이 대화 컨텍스트:"));
		expect(typed.map((post) => [post.channelId, post.content?.split("\n")[0]])).toEqual([[OWNER_DM, used]]);
		expect(typed[0]?.content).toContain("데몬 실행 중");

		const firstLine = async (origin: string) => {
			const isContext = (text: string) => text.startsWith("이 대화 컨텍스트:");
			const known = transport.posts(isContext).length;
			await daemon.inject({ origin, asOwner: true, text: "!status" });
			await transport.waitForPosts(isContext, known + 1);
			return transport.posts(isContext).at(-1)?.content?.split("\n")[0];
		};
		expect(await firstLine(ORIGIN)).toBe(used);
		expect(await firstLine("discord/dm/200000000000000002")).toBe(
			"이 대화 컨텍스트: 세션 쉬는 중(다음 메시지 때 다시 읽음)",
		);
		expect(await firstLine(failing)).toBe("이 대화 컨텍스트: 알 수 없음");
		expect(lines.some((line) => line.includes("event=status_context_failed"))).toBe(true);
	});

	test("!model typed in a DM and in a channel answers in the conversation where it was typed: no thread, no placeholder root post", async () => {
		await startDaemon();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const typedInDm = ownerMessage("700000000000000001", "!model");
		const typedInChannel = ownerMessage("700000000000000002", `<@${BOT}> !model`, {
			channel_id: CHANNEL,
			guild_id: GUILD,
		});
		for (const [i, event] of [typedInDm, typedInChannel].entries()) {
			await transport.emitMessage(event);
			await transport.waitForPosts((text) => text.includes("현재 모델:"), i + 1);
		}
		const answers = transport.posts((text) => text.includes("현재 모델:"));
		expect(answers.map((post) => [post.channelId, post.messageReference?.messageId])).toEqual([
			[OWNER_DM, typedInDm.id],
			[CHANNEL, typedInChannel.id],
		]);
		expect(transport.calls.filter((call) => call.method === "startThread")).toEqual([]);
		expect(transport.posts((text) => text.startsWith("🧪 inject"))).toEqual([]);
	});
});

describe("alert incidents: owner-notice repeat suppression (store)", () => {
	test("first occurrence notifies, the same sign stays quiet 24h, then re-alerts; resolve re-arms", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-incidents-"));
		const clock = new FakeClock();
		const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		try {
			const scope = "turns:discord/dm/200000000000000001";
			const record = () => store.recordAlertIncident(scope, "Could not restore model: x", clock.now());
			expect(record()).toMatchObject({ notify: true, count: 1 });
			clock.advance(60_000);
			expect(record()).toMatchObject({ notify: false, count: 2 });
			clock.advance(ALERT_INCIDENT_REPEAT_MS);
			expect(record()).toMatchObject({ notify: true, count: 3 });
			store.resolveAlertIncidents(scope);
			clock.advance(60_000);
			expect(record()).toMatchObject({ notify: true, count: 1 });
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("daemon self-diagnosis (무인 신뢰성 루프: 자가 보고)", () => {
	let home: TestHome;
	let clock: FakeClock;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let drivers: OpsDriver[];
	let lines: string[];

	beforeEach(() => {
		home = makeHome("jabbu-ops-selfdiag-");
		clock = new FakeClock();
		clock.t = Date.now();
		transport = new WaitingDiscordTransport();
		drivers = [];
		lines = [];
	});

	afterEach(async () => {
		await daemon?.stop();
		killSpawned();
		home.remove();
	});

	/**
	 * Builds the daemon without starting it, so a test can probe mid-`start()` behaviour. `bootBackup` defaults to one
	 * that fails, so `backup_age` stays open from boot: most tests here use it as the gate they open and close. The
	 * boot backup itself is tested with `runBackup`.
	 */
	function buildDaemon(
		options: {
			gateSweepMs?: number;
			failPrompts?: number;
			/** Fake omp options: `holdTurns` (no final, so the mailbox can stall), `events` every turn emits. */
			driver?: FakeOmpDriverOptions;
			bootBackup?: DaemonOptions["bootBackup"];
			/** Pass the default backup through (the worker path, not an injected runner), running this tar. */
			workerBackupTar?: string;
		} = {},
	): void {
		const failPrompts = options.failPrompts ?? 0;
		daemon = opsDaemon({
			home,
			transport,
			clock,
			lines,
			driver: options.driver,
			onDriver: (driver) => {
				driver.failPrompts = failPrompts;
				drivers.push(driver);
			},
			daemon: {
				// The fake clock is wall and mono at once: without this the gate sweep would read the real
				// performance.now(), and a fake-clock advance would look like a clock jump (r48 F1/F2).
				monoNow: () => clock.now(),
				...(options.workerBackupTar === undefined
					? {
							bootBackup:
								options.bootBackup ??
								(() => {
									throw new BackupError("vacuum_failed", "boot backup off in this test");
								}),
						}
					: { bootBackupTarBin: options.workerBackupTar }),
				...(options.gateSweepMs === undefined ? {} : { gateSweepMs: options.gateSweepMs }),
			},
		});
	}

	async function startDaemon(options: Parameters<typeof buildDaemon>[0] = {}): Promise<void> {
		buildDaemon(options);
		await daemon.start();
		// Discord has no owner DM known from the config: the notices go to the home the owner has set.
		daemon.store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
	}

	/** Starts with no backup stamp, so backup_age is open from boot, and waits for the first sweep's open DM. */
	async function startWithBackupAgeOpen(): Promise<void> {
		await startDaemon({ gateSweepMs: 5_000 });
		await daemon.sweep();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 열림"));
	}

	/** Makes the first post containing `fragment` fail like a Discord 500; returns how many posts were dropped. */
	function dropFirstPost(fragment: string): () => number {
		const real = transport.createMessage.bind(transport);
		let dropped = 0;
		transport.createMessage = async (args) => {
			if ((args.content ?? "").includes(fragment) && dropped === 0) {
				dropped++;
				throw new Error("discord_http_500");
			}
			return real(args);
		};
		return () => dropped;
	}

	test("a gate opening DMs the owner once, recovery reports, a quick re-open stays quiet (24h suppression)", async () => {
		await startWithBackupAgeOpen();
		expect(transport.posts((text) => text.includes("[자가진단] 게이트 backup_age"))).toHaveLength(1);

		writeStampAt(home.dir, new Date());
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));

		rmSync(join(home.dir, "backups", STAMP_FILE)); // flaps open again within 24h
		await sweepOnce();
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(1);
	});

	test("a failed gate-close notice is retried on the next sweep and the incident stays alerted until it lands", async () => {
		await startWithBackupAgeOpen();
		const dropped = dropFirstPost("게이트 backup_age 회복");
		writeStampAt(home.dir, new Date());
		await sweepOnce(); // close: the post is dropped, the gate stays open-adjacent for a retry
		expect(dropped()).toBe(1);
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(0);
		expect(gateIncidentStatus("backup_age")).toBe("alerted");
		expect(lines.some((line) => line.includes("event=gate_close_notice_failed"))).toBe(true);

		await sweepOnce(); // retry: the close notice lands
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(1);
		expect(gateIncidentStatus("backup_age")).toBe("alerted"); // resolves only after 3 closed sweeps
		await sweepOnce(); // closedSweeps=2
		await sweepOnce(); // closedSweeps=3 -> resolved
		expect(gateIncidentStatus("backup_age")).toBe("resolved");
	});

	test("cost_cap is a window gate: its day-rollover close sends no recovery DM, the incident still resolves", async () => {
		home.config.costCap = { dailyUsd: 10 };
		await startDaemon({ gateSweepMs: 5_000 });
		daemon.store.addDailyUsage({
			day: localDay(clock.now(), "Asia/Seoul"),
			originKey: ORIGIN,
			cost: 12.5,
			calls: 1,
		});
		await sweepOnce(); // open: today's spend is over the cap
		await transport.waitForPosts((text) => text.includes("게이트 cost_cap 열림"));
		expect(gateIncidentStatus("cost_cap")).toBe("alerted");

		clock.advance(25 * 60 * 60 * 1000); // past midnight: the new day's spend is 0 again
		await sweepOnce(); // close: a window gate's close is bookkeeping, never a recovery DM
		expect(transport.posts((text) => text.includes("게이트 cost_cap 회복"))).toHaveLength(0);
		await sweepOnce(); // closedSweeps=2
		await sweepOnce(); // closedSweeps=3 -> incident resolved
		expect(gateIncidentStatus("cost_cap")).toBe("resolved");
		expect(transport.posts((text) => text.includes("게이트 cost_cap 회복"))).toHaveLength(0);
	});

	test("a flapping gate sends one recovery DM per alerted open, not one per close", async () => {
		await startWithBackupAgeOpen();

		writeStampAt(home.dir, new Date());
		await sweepOnce(); // close: recovery DM 1
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));

		rmSync(join(home.dir, "backups", STAMP_FILE)); // flaps open again within 24h: silent
		await sweepOnce();
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(1);

		writeStampAt(home.dir, new Date());
		await sweepOnce(); // close again: no second recovery DM for the same suppressed open
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(1);

		await sweepOnce(); // closedSweeps=2
		await sweepOnce(); // closedSweeps=3 -> incident resolved
		expect(gateIncidentStatus("backup_age")).toBe("resolved");

		rmSync(join(home.dir, "backups", STAMP_FILE)); // a fresh open after the resolve alerts again
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 열림"), 2);
		writeStampAt(home.dir, new Date());
		await sweepOnce(); // close: recovery DM 2, one per alerted open
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"), 2);
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(2);
	});

	// a first start makes the first backup before the first gate check.
	test("boot without a stamp: the daemon backs up before the first gate check, so backup_age never opens", async () => {
		expect(readStamp(join(home.dir, "backups"))).toBeUndefined();
		await startDaemon({ gateSweepMs: 5_000, bootBackup: runBackup });
		expect(readStamp(join(home.dir, "backups"))).toBeDefined();
		await daemon.sweep();
		expect(gateIncidentStatus("backup_age")).toBeUndefined();
		expect(daemon.status().openGates.map((gate) => gate.name)).not.toContain("backup_age");
		expect(transport.posts((text) => text.includes("backup_age"))).toHaveLength(0);
		expect(lines.some((line) => line.includes("event=boot_backup_done"))).toBe(true);
	});

	/**
	 * A session file (so the backup takes the worker path) and a tar that blocks on a FIFO before its first run: the
	 * worker backup stays mid-run until `release`, for as long as the test needs, instead of tarring a bundle big
	 * enough to take seconds. `held` settles once the backup's tar is blocked on the gate (its read end opened).
	 */
	function gatedBootBackup(): { tar: string; held: Promise<FileHandle>; release(): Promise<void> } {
		mkdirSync(join(home.dir, "sessions"), { recursive: true });
		writeFileSync(join(home.dir, "sessions", "s.jsonl"), "{}\n");
		const dir = join(home.dir, "gated-tar");
		mkdirSync(dir);
		const fifo = join(dir, "gate");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const realTar = Bun.which("tar");
		if (realTar === null) throw new Error("tar not on PATH");
		const passed = join(dir, "passed");
		const tar = writeExecScript(
			dir,
			"tar",
			`#!/bin/sh\nif [ ! -e '${passed}' ]; then read _ < '${fifo}'; : > '${passed}'; fi\nexec '${realTar}' "$@"\n`,
		);
		const held = open(fifo, "w");
		return {
			tar,
			held,
			async release() {
				// A read end of our own completes the writer's open even when the tar never came, so none stays pending.
				const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
				try {
					const writer = await held;
					await writer.write("go\n");
					await writer.close();
				} finally {
					closeSync(reader);
				}
			},
		};
	}

	test("boot without a stamp: a slow backup runs off the event loop, so the daemon stays live while it runs", async () => {
		expect(readStamp(join(home.dir, "backups"))).toBeUndefined();
		const backup = gatedBootBackup();
		buildDaemon({ gateSweepMs: 5_000, workerBackupTar: backup.tar });
		const starting = daemon.start();
		try {
			// The backup's tar is now blocked in the worker until the release below: a synchronous backup would block
			// this loop with it, so neither this continuation nor the timer after it could run until the gate opened.
			await within(backup.held, 10_000, "the boot backup's tar to reach the gate");
			const tick = Promise.withResolvers<void>();
			setTimeout(tick.resolve, 0);
			await within(tick.promise, 10_000, "a timer while the boot backup is held");
			expect(lines.some((line) => line.includes("event=boot_backup_done"))).toBe(false);
		} finally {
			await backup.release();
			await starting;
		}
		daemon.store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
		expect(readStamp(join(home.dir, "backups"))).toBeDefined();
		expect(lines.some((line) => line.includes("event=boot_backup_done"))).toBe(true);
	});

	test("boot without a stamp: IPC answers while the boot backup is still running (r34 F2)", async () => {
		expect(readStamp(join(home.dir, "backups"))).toBeUndefined();
		const backup = gatedBootBackup();
		buildDaemon({ gateSweepMs: 5_000, workerBackupTar: backup.tar });
		const starting = daemon.start();
		let answer: unknown;
		try {
			// The backup is held mid-run until the release below, so this answer lands while it is still running, or
			// `apply`'s 120 s ready wait cannot see the daemon at all while the boot backup runs: on the old code IPC
			// starts only after the backup, so the call fails here deterministically.
			await within(backup.held, 10_000, "the boot backup's tar to reach the gate");
			answer = await callDaemon(daemon.socketPath, { op: "status" }, 2_000);
			expect(lines.some((line) => line.includes("event=boot_backup_done"))).toBe(false);
		} finally {
			await backup.release();
			await starting;
		}
		expect(answer).toMatchObject({ ok: true });
		expect(readStamp(join(home.dir, "backups"))).toBeDefined();
		expect(lines.some((line) => line.includes("event=boot_backup_done"))).toBe(true);
		daemon.store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
	});

	test("a failed boot backup is logged and backup_age still opens and DMs the owner", async () => {
		await startDaemon({ gateSweepMs: 5_000 }); // the helper's boot backup fails
		expect(lines.some((line) => line.includes("event=boot_backup_failed"))).toBe(true);
		await daemon.sweep();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 열림"));
		expect(gateIncidentStatus("backup_age")).toBe("alerted");
	});

	test("three failed turns DM the owner once, further failures stay quiet, /status lists the open gate", async () => {
		await startDaemon({ failPrompts: 99 }); // every prompt fails with the stale-model sign
		const dm = transport.waitForPosts((text) => text.includes("연속 실패"));
		for (let i = 0; i < 3; i++) {
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		}
		await dm;
		const posted = transport.posts((text) => text.includes("연속 실패"));
		expect(posted).toHaveLength(1);
		expect(posted[0]?.content).toContain(ORIGIN);
		expect(posted[0]?.content).toContain("3번 연속 실패");
		expect(posted[0]?.channelId).toBe(OWNER_DM); // the owner DM, not the failing thread
		expect(lines.some((line) => line.includes("event=turn_failures_notified"))).toBe(true);

		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "job 3" });
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"), 4);
		expect(transport.posts((text) => text.includes("연속 실패"))).toHaveLength(1); // same sign, still one DM

		const status = renderStatusText(daemon.status());
		expect(status).toContain("자가진단 게이트");
		expect(status).toContain("turns_failing recent=4");
	});

	test("a stall DM lost to a failed post is retried on the next stall check, exactly once", async () => {
		await startDaemon({ driver: { holdTurns: true } });
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "long job" });
		await untilLine(() => lines.some((line) => line.includes("event=turn_start")));
		const dropped = dropFirstPost("응답 없이");
		const driver = firstDriver(drivers);
		try {
			for (let round = 0; round < STALL_NOTIFY_COUNT; round++) {
				clock.advance(STALL_MS);
				await daemon.sweep();
				clock.advance(60_000);
				driver.emitEvent({ type: "tool_execution_update" });
			}
			await Promise.resolve(); // let the failed post's re-arm land before the next check
			expect(dropped()).toBe(1);
			expect(transport.posts((text) => text.includes("응답 없이"))).toHaveLength(0);
			// The incident row is the retry memory: recorded before the post, resolved by the failed post so
			// the next escalation re-notifies instead of staying quiet for 24h.
			const opRef = daemon.store.listInbound({ originKey: ORIGIN })[0]?.opRef;
			expect(opRef).toBeDefined();
			expect(incidentStatus(`stall:${opRef}`)).toBe("resolved");
			// The next stall check retries the escalation: the DM lands exactly once, and the re-recorded
			// incident stays alerted.
			clock.advance(STALL_MS);
			await daemon.sweep();
			await transport.waitForPosts((text) => text.includes("응답 없이"));
			expect(transport.posts((text) => text.includes("응답 없이"))).toHaveLength(1);
			expect(incidentStatus(`stall:${opRef}`)).toBe("alerted");
			// A delivered stall notice stays once per turn.
			clock.advance(STALL_MS);
			await daemon.sweep();
			expect(transport.posts((text) => text.includes("응답 없이"))).toHaveLength(1);
		} finally {
			// Release the held turn so the daemon can stop even when an assertion above fails.
			driver.release();
		}
		await transport.waitForPosts((text) => echoes("long job")(text));
	});

	test("a sustained provider-limit outage DMs the owner once for the limit, not again as turn failures", async () => {
		// Short-window 429: the quota gate skips its hold for `rate_limited`, so the failing turns keep running.
		const limitMessage =
			'429 {"error":{"type":"rate_limit_error","message":"Rate limit exceeded, retry in 60 seconds"}}';
		await startDaemon({ gateSweepMs: 5_000, driver: { events: [retryStart(limitMessage)] } });
		// The first turn hits the limit (retry event) but answers: one provider-limit DM.
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "job 0" });
		await transport.waitForPosts((text) => text.startsWith("⚠️ 모델 공급자 한도 소진("));
		await transport.waitForPosts((text) => echoes("job 0")(text));
		// The limit now fails the prompt outright: three consecutive failures would escalate on any other cause.
		const driver = firstDriver(drivers);
		driver.failPrompts = 99;
		driver.failPromptMessage = limitMessage;
		for (let i = 1; i <= 3; i++) {
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		}
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"), 3);
		expect(transport.posts((text) => text.startsWith("⚠️ 모델 공급자 한도 소진("))).toHaveLength(1);
		expect(transport.posts((text) => text.includes("연속 실패"))).toHaveLength(0);
		expect(lines.some((line) => line.includes("event=turn_failures_notified"))).toBe(false);
		// The gate leg is a different lens and still reports: three failures in an hour open turns_failing.
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 turns_failing 열림"));
	});

	test("a failed owner DM of the turn-failure escalation re-arms the incident: the next failure notifies again, not 24h later", async () => {
		await startDaemon({ failPrompts: 99 });
		const dropped = dropFirstPost("연속 실패");
		for (let i = 0; i < 3; i++) await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"), 3);
		for (let i = 3; i < 8; i++) await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		clock.advance(23 * 3_600_000);
		for (let i = 8; i < 11; i++) await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		expect(dropped()).toBe(1);
		// the dropped DM did not start a 24h silence: a later failure of the same sign reached the owner
		expect(transport.posts((text) => text.includes("연속 실패"))).toHaveLength(1);
	});

	test("turns_failing (a window gate) closes silently when its evidence ages out: no false '회복' DM", async () => {
		await startDaemon({ gateSweepMs: 5_000, failPrompts: 99 }); // every prompt fails with the stale-model sign
		const dm = transport.waitForPosts((text) => text.includes("연속 실패"));
		for (let i = 0; i < 3; i++) {
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${i}` });
		}
		await dm;
		await sweepOnce(); // past the gate sweep interval, still deep inside the 1h evidence window
		await transport.waitForPosts((text) => text.includes("게이트 turns_failing 열림"));

		// The bot is still broken; only the 1h evidence window elapsed. A "이전 문제가 해결되었습니다" DM would be a lie.
		clock.advance(TURNS_FAILING_WINDOW_MS + 60_000);
		await daemon.sweep();
		expect(daemon.status().openGates.map((gate) => gate.name)).not.toContain("turns_failing");
		expect(transport.posts((text) => text.includes("게이트 turns_failing 회복"))).toHaveLength(0);
		// The recovery notice is the only ✅ [자가진단] text (the open notice says "회복되면 다시 알립니다").
		expect(transport.posts((text) => text.startsWith("✅ [자가진단]"))).toHaveLength(0);
	});

	test("a restart does not forget an alerted gate: the recovery DM still fires when the gate closes", async () => {
		await startWithBackupAgeOpen();
		await daemon.stop();

		// A new incarnation on the same ledger: the 24h suppression keeps the still-open gate quiet, but the
		// standing incident re-seeds "the owner was alerted", so the recovery DM must not be skipped.
		await startDaemon({ gateSweepMs: 5_000 });
		await daemon.sweep();
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(1);

		writeStampAt(home.dir, new Date());
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(1);
	});

	/** Status of the alert incident row for `scope` read straight from the ledger (WAL-safe readonly open). */
	function incidentStatus(scope: string): string | undefined {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			const row = db.query("select status from alert_incidents where scope = ?").get(scope) as {
				status: string;
			} | null;
			return row?.status;
		} finally {
			db.close();
		}
	}
	const gateIncidentStatus = (gate: string) => incidentStatus(`gate:${gate}`);

	/** Advances one gate-sweep interval and runs the sweep chain. */
	async function sweepOnce(): Promise<void> {
		clock.advance(6_000);
		await daemon.sweep();
	}

	test("an alerted gate that stayed closed for 3 sweeps re-alerts when it opens again", async () => {
		await startWithBackupAgeOpen();

		writeStampAt(home.dir, new Date());
		await sweepOnce(); // close: recovery DM, closedSweeps=1
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));
		await sweepOnce(); // closedSweeps=2
		expect(gateIncidentStatus("backup_age")).toBe("alerted");
		await sweepOnce(); // closedSweeps=3 -> incident resolved
		expect(gateIncidentStatus("backup_age")).toBe("resolved");

		rmSync(join(home.dir, "backups", STAMP_FILE));
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 열림"), 2);
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(2);
	});

	test("a re-open one sweep after the recovery stays quiet (flap suppression, incident not resolved)", async () => {
		await startWithBackupAgeOpen();

		writeStampAt(home.dir, new Date());
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 회복"));
		rmSync(join(home.dir, "backups", STAMP_FILE));
		await sweepOnce(); // open again before the 3rd closed sweep
		await sweepOnce();
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(1);
		expect(gateIncidentStatus("backup_age")).toBe("alerted");

		// A pending resolve must not survive an interruption: close again, then it needs a fresh run of 3 sweeps.
		writeStampAt(home.dir, new Date());
		await sweepOnce(); // closedSweeps=1 (no second recovery DM: the reopen stayed quiet)
		await sweepOnce(); // 2
		expect(gateIncidentStatus("backup_age")).toBe("alerted");
		await sweepOnce(); // 3
		expect(gateIncidentStatus("backup_age")).toBe("resolved");
	});

	test("a gate already closed at boot clears its leftover alerted incident, so the next open alerts", async () => {
		await startWithBackupAgeOpen();
		await daemon.stop();
		expect(gateIncidentStatus("backup_age")).toBe("alerted");

		writeStampAt(home.dir, new Date()); // closed by the time the new incarnation looks
		await startDaemon({ gateSweepMs: 5_000 });
		await daemon.sweep(); // first observation: closed -> stale row resolved
		expect(gateIncidentStatus("backup_age")).toBe("resolved");
		expect(transport.posts((text) => text.includes("게이트 backup_age 회복"))).toHaveLength(0);

		rmSync(join(home.dir, "backups", STAMP_FILE));
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 backup_age 열림"), 2);
		expect(transport.posts((text) => text.includes("게이트 backup_age 열림"))).toHaveLength(2);
	});

	/** Fails three more owner turns (every prompt fails) and sweeps once, so turns_failing opens; waits for its DM. */
	async function openTurnsFailing(round: number): Promise<void> {
		for (let i = 0; i < 3; i++) {
			await daemon.inject({ origin: ORIGIN, asOwner: true, text: `job ${round}-${i}` });
		}
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"), 3 * round);
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 turns_failing 열림"), round);
	}

	test("a window gate's incident resolves silently after the closed sweeps, so a recurrence alerts again", async () => {
		await startDaemon({ gateSweepMs: 5_000, failPrompts: 99 }); // every prompt fails with the stale-model sign
		await openTurnsFailing(1);
		expect(gateIncidentStatus("turns_failing")).toBe("alerted");

		clock.advance(TURNS_FAILING_WINDOW_MS); // the evidence ages out: the next sweep sees the gate closed
		for (let sweep = 1; sweep < GATE_RESOLVE_CLOSED_SWEEPS; sweep++) {
			await sweepOnce();
			expect(gateIncidentStatus("turns_failing")).toBe("alerted");
		}
		await sweepOnce();
		expect(gateIncidentStatus("turns_failing")).toBe("resolved");
		// Resolving is bookkeeping only: an aged-out window is not a fix, so no recovery DM.
		expect(transport.posts((text) => text.includes("게이트 turns_failing 회복"))).toHaveLength(0);

		await openTurnsFailing(2); // well inside 24h of the first alert: only the resolve lets it notify again
		expect(transport.posts((text) => text.includes("게이트 turns_failing 열림"))).toHaveLength(2);
		expect(gateIncidentStatus("turns_failing")).toBe("alerted");
	});

	test("a window gate already closed at boot resolves its leftover alerted incident without a recovery DM", async () => {
		await startDaemon({ gateSweepMs: 5_000, failPrompts: 99 });
		await openTurnsFailing(1);
		await daemon.stop();
		expect(gateIncidentStatus("turns_failing")).toBe("alerted");

		clock.advance(TURNS_FAILING_WINDOW_MS); // aged out by the time the new incarnation looks
		await startDaemon({ gateSweepMs: 5_000 });
		await daemon.sweep(); // first observation: closed -> stale row resolved
		expect(gateIncidentStatus("turns_failing")).toBe("resolved");
		expect(transport.posts((text) => text.includes("게이트 turns_failing 회복"))).toHaveLength(0);
	});

	test("an unknown gate (nothing to judge) keeps its previous state: no notice, no resolve, recovery only on a real close", async () => {
		await startDaemon({ gateSweepMs: 5_000 });
		writeStampAt(home.dir, new Date());
		await daemon.sweep(); // first observation: sweep_stalled closed
		const heartbeat = join(home.dir, SWEEP_HEARTBEAT_FILE);
		const notices = (gate: string) => transport.posts((text) => text.includes(`[자가진단] 게이트 ${gate}`));

		// (a) closed -> unknown: the stamp is gone, so the heartbeat gate cannot be judged; nothing is said.
		rmSync(heartbeat);
		// (d) unknown is not an open gate for status.
		expect(daemon.status().openGates.map((gate) => gate.name)).not.toContain("sweep_stalled");
		await sweepOnce();
		expect(notices("sweep_stalled")).toHaveLength(0);

		// sweep_stalled opens: the stamp written by the last sweep is older than three sweeps.
		clock.advance(SWEEP_STALLED_MS + 6_000);
		await daemon.sweep();
		await transport.waitForPosts((text) => text.includes("게이트 sweep_stalled 열림"));
		expect(gateIncidentStatus("sweep_stalled")).toBe("alerted");

		// (b) open -> unknown for longer than the resolve run: no "회복", the alerted row stays.
		for (let sweep = 0; sweep < GATE_RESOLVE_CLOSED_SWEEPS + 1; sweep++) {
			rmSync(heartbeat);
			await sweepOnce();
		}
		expect(transport.posts((text) => text.includes("게이트 sweep_stalled 회복"))).toHaveLength(0);
		expect(gateIncidentStatus("sweep_stalled")).toBe("alerted");

		// (c) a real close (fresh stamp from the last sweep) reports the recovery once.
		await sweepOnce();
		await transport.waitForPosts((text) => text.includes("게이트 sweep_stalled 회복"));
		expect(transport.posts((text) => text.includes("게이트 sweep_stalled 회복"))).toHaveLength(1);
	});

	test("gateSweepMs=0 disables gate reporting entirely: an open gate never DMs, status still lists it", async () => {
		await startDaemon({ gateSweepMs: 0 }); // no backup stamp -> backup_age is open from boot
		await daemon.sweep();
		expect(transport.posts((text) => text.includes("[자가진단]"))).toHaveLength(0);
		expect(daemon.status().openGates.map((gate) => gate.name)).toContain("backup_age");
	});
});

describe("jabbu-pocket doctor agy agent", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-doctor-agy-"));
		chmodSync(dir, 0o700);
		mkdirSync(join(dir, "secrets"), { recursive: true });
		writeFileSync(join(dir, "secrets", "discord-bot-token"), "TEST-discord-0\n", { mode: 0o600 });
		const fakeAgy = join(dir, "agy");
		writeFileSync(fakeAgy, "#!/bin/sh\necho '1.0.0'\n", { mode: 0o755 });
		writeOpsConfig(dir, { ompExecutable: process.execPath, agent: "agy", agyExecutable: fakeAgy });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("agent agy never spawns omp: no omp runtime line (its ompExecutable here is a standalone binary)", async () => {
		const lines: string[] = [];
		await runDoctor(dir, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
		expect(lines.filter((line) => line.includes("omp runtime"))).toEqual([]);
		// The rest of the report still runs: the offline network fails the Discord bot lookup.
		expect(lines.find((line) => line.includes("discord users/@me"))).toStartWith("fail discord users/@me: ");
	}, 30_000);
});

describe("jabbu-pocket doctor omp runtime check", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-doctor-runtime-"));
		mkdirSync(join(dir, "secrets"));
		writeFileSync(join(dir, "secrets", "discord-bot-token"), "TEST-discord-0\n", { mode: 0o600 });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	async function runtimeLine(ompExecutable: string): Promise<string | undefined> {
		writeOpsConfig(dir, { ompExecutable });
		const lines: string[] = [];
		await runDoctor(dir, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
		return lines.find((line) => line.includes("omp runtime"));
	}

	function executable(version: string): string {
		const root = mkdtempSync(join(dir, "bin-"));
		writeFileSync(join(root, "omp"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
		return join(root, "omp");
	}

	test("an executable that does not answer omp/<x.y.z> fails; one that does (cli.js or a standalone binary) passes", async () => {
		expect(await runtimeLine(executable("1.4.4"))).toStartWith("fail omp runtime: omp_executable_missing ");
		const ok = executable("omp/19.0.0");
		expect(await runtimeLine(ok)).toBe(`ok omp runtime: executable=${ok}`);
	}, 30_000);

	test("an ompExecutable that is a directory is a failed line, and the rest of the report still runs", async () => {
		const folder = mkdtempSync(join(dir, "omp-dir-"));
		writeOpsConfig(dir, { ompExecutable: folder });
		const lines: string[] = [];
		await runDoctor(dir, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
		// checkOmpRuntime reports the directory as a problem (the same code the gate and the RPC driver give).
		expect(lines.find((line) => line.includes("omp runtime"))).toStartWith(
			`fail omp runtime: omp_executable_missing ${folder} cannot be run`,
		);
		expect(lines.some((line) => line.includes("backup bundle"))).toBe(true);
		expect(lines.some((line) => line.startsWith("fail discord users/@me: "))).toBe(true);
	}, 30_000);

	test("token file problems get one line each with the fix, and every later check still runs", async () => {
		chmodSync(join(dir, "secrets", "discord-bot-token"), 0o644);
		await runtimeLine(process.execPath);
		const lines: string[] = [];
		await runDoctor(dir, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
		expect(lines).toContain(`ok config: ${join(dir, "config.json")}`);
		expect(lines).toContain("fail discord token: mode=0644 expected=0600");
		expect(lines.some((line) => line.includes("discord users/@me"))).toBe(false); // no request with a loose token file
		expect(lines.some((line) => /^(ok|fail) omp: /.test(line))).toBe(true);
		expect(lines).toContain(FIRST_INSTALL_LINE);
	});
});

describe("jabbu-pocket doctor backup bundle check", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-doctor-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** Only the `backup bundle` line matters here, so the rest of doctor (config, secrets, Discord) is out of scope. */
	async function bundleLine(): Promise<string | undefined> {
		const lines: string[] = [];
		await runDoctor(dir, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
		return lines.find((line) => line.includes("backup bundle"));
	}

	/** `checkBackupBundle` alone: the lines it reports (ok, fail, warn) and how many were failures. */
	function bundleCheck(): { lines: string[]; failures: number } {
		const lines: string[] = [];
		let failures = 0;
		checkBackupBundle(
			dir,
			(ok, name, detail) => {
				if (!ok) failures += 1;
				lines.push(`${ok ? "ok" : "fail"} ${name}: ${detail}`);
			},
			(name, detail) => lines.push(`warn ${name}: ${detail}`),
		);
		return { lines, failures };
	}

	test("a ledger-only home passes without a bundle; a home with sources must name one", async () => {
		// A ledger-only home: a stamp from a backup that had no bundle sources, and none since.
		writeStampAt(dir, new Date());
		expect(await bundleLine()).toBe("ok backup bundle: sources=none (ledger-only home)");

		mkdirSync(join(dir, "sessions"), { recursive: true });
		expect(await bundleLine()).toBe("fail backup bundle: bundle=none (run jabbu-pocket backup again)");
	});

	test("a stamp whose db file was deleted fails, even with its bundle still there (r31 F1)", async () => {
		mkdirSync(join(dir, "backups"), { recursive: true });
		writeFileSync(join(dir, "backups", "jabbu-x.db"), "db");
		writeFileSync(join(dir, "backups", "jabbu-bundle-x.tar.gz"), "bundle");
		writeFileSync(
			join(dir, "backups", STAMP_FILE),
			`ts=${new Date().toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check bundle=jabbu-bundle-x.tar.gz bundle_bytes=6 bundle_sha256=def\n`,
		);
		expect(await bundleLine()).toContain("ok backup bundle: bundle=jabbu-bundle-x.tar.gz");
		rmSync(join(dir, "backups", "jabbu-x.db"));
		expect(await bundleLine()).toBe("fail backup bundle: file=jabbu-x.db missing");
	});

	// before the daemon's first start there is no DB to back up.
	test("first install (no jabbu.db, no stamp): a warning that never counts as a failure", async () => {
		const { lines, failures } = bundleCheck();
		expect(failures).toBe(0);
		expect(lines).toEqual([FIRST_INSTALL_LINE]);
		expect(await bundleLine()).toBe(FIRST_INSTALL_LINE);
	});

	test("an apply backup (skipBundle) after a bundled backup keeps the bundle line passing", async () => {
		new Database(join(dir, "jabbu.db")).close();
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(join(dir, "sessions", "s.jsonl"), "{}\n");
		runBackup({ homeDir: dir, now: new Date(Date.now() - 60_000) });
		const skipped = runBackup({ homeDir: dir, skipBundle: true });
		expect(skipped.bundle).toBeUndefined();
		const { lines, failures } = bundleCheck();
		expect(failures).toBe(0);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("ok backup bundle: bundle=jabbu-bundle-");
	});

	test("a DB without a stamp (the daemon ran, no backup succeeded) still fails", async () => {
		new Database(join(dir, "jabbu.db")).close();
		const line = await bundleLine();
		expect(line).toStartWith("fail backup bundle: stamp=missing");
	});
});

const FIRST_INSTALL_LINE =
	"warn backup bundle: stamp=missing (first install: the daemon makes the first backup when it starts)";

describe("jabbu-pocket doctor dispatch hosts", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-doctor-hosts-");
		rewriteConfig((config) => ({
			...config,
			herdr: {},
			dispatchHosts: { wsl: { ssh: "wsl" }, oci: { ssh: "host2" } },
		}));
	});
	afterEach(() => home.remove());

	/** Rewrites config.json as `change` returns it. */
	function rewriteConfig(change: (config: Record<string, unknown>) => Record<string, unknown>): void {
		const path = join(home.dir, "config.json");
		writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))), { mode: 0o600 });
	}
	/** Rewrites config.json's herdr section (`undefined` drops it together with dispatchHosts, which needs herdr). */
	function setHerdr(herdr: { bin?: string } | undefined): void {
		rewriteConfig(({ dispatchHosts, herdr: _old, ...rest }) =>
			herdr === undefined ? rest : { ...rest, herdr, dispatchHosts },
		);
	}
	/** A doctor that prints only its config line and exits `code`. */
	const stubDoctor =
		(code = 0) =>
		async (_home: string, write: (line: string) => void) => {
			write("ok config: stub");
			return code;
		};
	/** A finished process: exit 0 with empty output unless `result` says otherwise. */
	const ran = (result: Partial<RunProcessResult> = {}): RunProcessResult => ({
		code: 0,
		stdout: "",
		stderr: "",
		timedOut: false,
		...result,
	});
	/** `herdr integration status`, local (`<bin> integration status`) or over ssh (quoted remote words). */
	const isIntegrationStatus = (cmd: string[]) =>
		(cmd[1] === "integration" && cmd[2] === "status") || cmd.slice(-2).join(" ") === "'integration' 'status'";
	const INTEGRATION_CURRENT =
		"codex: not installed (/home/u/.codex/hooks.json)\nomp: current (v10) (/home/u/.omp/agent/extensions/herdr-omp-agent-state.ts)\n";

	test("herdr on: the local herdr --version line comes first; a missing herdr fails the exit code", async () => {
		setHerdr({ bin: "/opt/herdr/bin/herdr" });
		const calls: string[][] = [];
		const ok: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			if (isIntegrationStatus(cmd)) return ran({ stdout: INTEGRATION_CURRENT });
			return ran({ stdout: cmd[0] === "/opt/herdr/bin/herdr" ? "herdr 0.9.1\n" : "" });
		};
		const lines: string[] = [];
		expect(await doctorCommand(home.dir, (line) => lines.push(line), { doctor: stubDoctor(), run: ok })).toBe(0);
		expect(lines).toEqual([
			"ok config: stub",
			"ok herdr: /opt/herdr/bin/herdr herdr 0.9.1",
			"ok herdr omp integration: omp: current (v10)",
			"ok dispatch host wsl: ssh wsl",
			"ok herdr omp integration on wsl: omp: current (v10)",
			"ok dispatch host oci: ssh host2",
			"ok herdr omp integration on oci: omp: current (v10)",
		]);
		expect(calls[0]).toEqual(["/opt/herdr/bin/herdr", "--version"]);

		setHerdr({});
		const missing: ProcessRunner = async (cmd) =>
			cmd[0] === "herdr" ? { code: null, stdout: "spawn failed: ENOENT", timedOut: false } : ran();
		const failed: string[] = [];
		expect(await doctorCommand(home.dir, (line) => failed.push(line), { doctor: stubDoctor(), run: missing })).toBe(1);
		expect(failed[1]).toBe("fail herdr: herdr spawn failed: ENOENT");
	});

	test("herdr off: no herdr line and nothing is run", async () => {
		setHerdr(undefined);
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return ran();
		};
		const lines: string[] = [];
		expect(await doctorCommand(home.dir, (line) => lines.push(line), { doctor: stubDoctor(), run })).toBe(0);
		expect(lines).toEqual(["ok config: stub"]);
		expect(calls).toEqual([]);
	});

	test("herdr omp integration: current is ok; not installed or a failing command is a warning that keeps the exit code", async () => {
		setHerdr({ bin: "/opt/herdr/bin/herdr" });
		rewriteConfig((config) => ({
			...config,
			dispatchHosts: { wsl: { ssh: "wsl", herdrBin: "/home/u/.local/bin/herdr" } },
		}));
		const lineOf = async (integration: RunProcessResult, doctorCode: number) => {
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				if (isIntegrationStatus(cmd)) return integration;
				return ran({ stdout: "herdr 0.9.5\n" });
			};
			const lines: string[] = [];
			const code = await doctorCommand(home.dir, (line) => lines.push(line), { doctor: stubDoctor(doctorCode), run });
			return { code, lines, calls };
		};
		const notInstalled = ran({
			stdout: "omp: not installed (/home/u/.omp/agent/extensions/herdr-omp-agent-state.ts)\n",
		});
		const broken = ran({ code: 2, stderr: "error: unrecognized subcommand 'integration'\n" });
		for (const doctorCode of [0, 1]) {
			const missing = await lineOf(notInstalled, doctorCode);
			expect(missing.code).toBe(doctorCode);
			expect(missing.lines[2]).toBe(
				"fail herdr omp integration: omp: not installed — herdr integration install omp (warning only)",
			);
			expect(missing.lines[4]).toBe(
				"fail herdr omp integration on wsl: omp: not installed — herdr integration install omp (warning only)",
			);
			const failing = await lineOf(broken, doctorCode);
			expect(failing.code).toBe(doctorCode);
			expect(failing.lines[2]).toBe(
				"fail herdr omp integration: integration status failed: error: unrecognized subcommand 'integration' — herdr integration install omp (warning only)",
			);
			const current = await lineOf(ran({ stdout: INTEGRATION_CURRENT }), doctorCode);
			expect(current.code).toBe(doctorCode);
			expect(current.lines[2]).toBe("ok herdr omp integration: omp: current (v10)");
			expect(current.calls).toContainEqual(["/opt/herdr/bin/herdr", "integration", "status"]);
			expect(current.calls).toContainEqual(remoteSshArgv("wsl", "/home/u/.local/bin/herdr", ["integration", "status"]));
		}
	});

	test("one ok/fail line per dispatch host through the injected runner; a down host never changes the exit code", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			if (isIntegrationStatus(cmd) && !cmd.includes("wsl")) return ran({ stdout: INTEGRATION_CURRENT });
			if (cmd[0] === "herdr") return ran({ stdout: "herdr 0.9.1\n" });
			return cmd.includes("wsl")
				? ran({ code: 255, stderr: "ssh: connect to host x port 2222: Connection refused\n" })
				: ran();
		};
		for (const doctorCode of [0, 1]) {
			const lines: string[] = [];
			const code = await doctorCommand(home.dir, (line) => lines.push(line), { doctor: stubDoctor(doctorCode), run });
			expect(code).toBe(doctorCode);
			expect(lines).toEqual([
				"ok config: stub",
				"ok herdr: herdr herdr 0.9.1",
				"ok herdr omp integration: omp: current (v10)",
				"fail dispatch host wsl: ssh: connect to host x port 2222: Connection refused (warning only)",
				"fail herdr omp integration on wsl: integration status failed: ssh: connect to host x port 2222: Connection refused — herdr integration install omp (warning only)",
				"ok dispatch host oci: ssh host2",
				"ok herdr omp integration on oci: omp: current (v10)",
			]);
		}
		expect(calls[2]).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", "wsl", "true"]);
	});
});

describe("jabbu-pocket backup bundle size cap (config maxBundleBytes + --max-bundle-bytes)", () => {
	let home: TestHome;

	beforeEach(() => {
		home = makeHome("jabbu-ops-bundlecap-");
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});

	/** A seeded ledger plus a sessions tree well past a 10-byte cap (and past the config's reach-around). */
	function seedBackedUpHome(): void {
		const db = new Database(join(home.dir, "jabbu.db"), { create: true, strict: true });
		db.run("CREATE TABLE origins (origin_key TEXT PRIMARY KEY)");
		db.close();
		mkdirSync(join(home.dir, "sessions", "discord-dm-200000000000000001", "e1"), { recursive: true });
		writeFileSync(
			join(home.dir, "sessions", "discord-dm-200000000000000001", "e1", "s.jsonl"),
			'{"message":{"role":"user","content":"안녕"}}\n',
		);
	}

	test("config maxBundleBytes reaches the backup and the flag overrides it", async () => {
		writeOpsConfig(home.dir, { ompExecutable: join(home.dir, "fake-omp"), maxBundleBytes: 10 });
		seedBackedUpHome();

		const capped = await runMain(home.dir, ["backup"]);
		expect(capped.code, capped.stderr).toBe(1);
		expect(capped.stderr).toContain("bundle_too_large");
		expect(existsSync(join(home.dir, "backups", STAMP_FILE))).toBe(false);

		const lifted = await runMain(home.dir, ["backup", "--max-bundle-bytes", String(512 * 1024 * 1024)]);
		expect(lifted.code, lifted.stderr).toBe(0);
		expect(lifted.stdout).toContain("backup bundle file=");
	});

	test("an invalid cap is refused: the flag with exit 2, the config with ConfigError exit 1", async () => {
		seedBackedUpHome();
		const flag = await runMain(home.dir, ["backup", "--max-bundle-bytes", "0"]);
		expect(flag.code).toBe(2);
		expect(flag.stderr).toContain("--max-bundle-bytes must be a positive integer");

		writeOpsConfig(home.dir, { ompExecutable: join(home.dir, "fake-omp"), maxBundleBytes: -5 });
		const config = await runMain(home.dir, ["backup"]);
		expect(config.code).toBe(1);
		expect(config.stderr).toContain("field=maxBundleBytes");
	});
});

describe("log rotation", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ops-log-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("the defaults are 10 MB x 5 files", () => {
		expect(LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
		expect(LOG_FILES).toBe(5);
	});

	test("rotates before a write would pass maxBytes, keeps `files` files in total and drops the oldest", () => {
		const path = join(dir, "jabbu.log");
		const sink = rotatingFileSink(path, { maxBytes: 100, files: 3 });
		const line = (n: number) => `${String(n).padStart(2, "0")}${"x".repeat(37)}`; // 39 bytes + newline = 40
		for (let n = 1; n <= 9; n++) sink(line(n));
		expect(readdirSync(dir).sort()).toEqual(["jabbu.log", "jabbu.log.1", "jabbu.log.2"]);
		for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name)).length).toBeLessThanOrEqual(100);
		expect(readFileSync(path, "utf8")).toBe(`${line(9)}\n`);
		expect(readFileSync(`${path}.1`, "utf8")).toBe(`${line(7)}\n${line(8)}\n`);
		expect(readFileSync(`${path}.2`, "utf8")).toBe(`${line(5)}\n${line(6)}\n`);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	test("an existing live file counts towards the limit after a restart", () => {
		const path = join(dir, "jabbu.log");
		writeFileSync(path, `${"y".repeat(79)}\n`);
		rotatingFileSink(path, { maxBytes: 100, files: 2 })("z".repeat(30));
		expect(readFileSync(`${path}.1`, "utf8")).toBe(`${"y".repeat(79)}\n`);
		expect(readFileSync(path, "utf8")).toBe(`${"z".repeat(30)}\n`);
	});
});

describe("refusing to start when the log directory is unusable", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-ops-logdir-");
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});

	test("a logs path that is not a directory raises log_dir_unwritable", () => {
		writeFileSync(join(home.dir, "logs"), "not a directory");
		expect(() => openLogSink(home.dir)).toThrow(LogDirError);
		expect(() => openLogSink(home.dir)).toThrow(/^log_dir_unwritable: .*logs/);
	});

	// biome-ignore format: keeps the reason link on the skip line
	test.skipIf(isRoot)("a read-only logs directory raises log_dir_unwritable", () => { // root ignores permission bits, so this setup cannot fail
		mkdirSync(join(home.dir, "logs"), { mode: 0o500 });
		try {
			expect(() => openLogSink(home.dir)).toThrow(/^log_dir_unwritable: .*logs \(EACCES\)/);
		} finally {
			chmodSync(join(home.dir, "logs"), 0o700);
		}
	});

	test("the daemon process exits 1 with the reason on stderr and holds no lock or socket", async () => {
		writeFileSync(join(home.dir, "logs"), "not a directory");
		const daemon = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"));
		const reason = await daemon.waitLog(/refusing to start: log_dir_unwritable: .*logs/);
		expect(reason).toContain(home.dir);
		expect(await daemon.exited).toBe(1);
		expect(existsSync(join(home.dir, "jabbu.lock"))).toBe(false);
		expect(existsSync(join(home.dir, "jabbu.sock"))).toBe(false);
	});
});

/** `gcSessions` on `homeDir` with the 30-day retention as of now; `options` overrides any of it. */
function runGc(homeDir: string, options: Partial<GcOptions> = {}): GcResult {
	return gcSessions({ homeDir, retentionDays: 30, now: Date.now(), ...options });
}

/** Whether the ledger of `homeDir` still has an origin row for `key`. */
function hasOrigin(homeDir: string, key: string): boolean {
	const check = openBotStore(join(homeDir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
	try {
		return check.getOrigin(key) !== undefined;
	} finally {
		check.close();
	}
}

/** `SELECT COUNT(*)` over `from` (a table, with an optional alias and WHERE) in the ledger of `homeDir`. */
function countRows(homeDir: string, from: string): number {
	const db = new Database(join(homeDir, "jabbu.db"), { readonly: true, strict: true });
	try {
		return (db.query(`SELECT COUNT(*) AS n FROM ${from}`).get() as { n: number }).n;
	} finally {
		db.close();
	}
}

describe("jabbu-pocket gc", () => {
	let home: TestHome;
	const sessionsRoot = () => join(home.dir, "sessions");
	const sessionOf = (origin: string, epoch: number) => sessionDirFor(sessionsRoot(), origin, epoch);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin(ORIGIN, sessionOf(ORIGIN, 1));
		store.newEpoch(ORIGIN, sessionOf(ORIGIN, 2));
		store.newEpoch(ORIGIN, sessionOf(ORIGIN, 3));
		store.ensureOrigin("discord/dm/200000000000000002", sessionOf("discord/dm/200000000000000002", 1));
		store.close();
		makeBackdatedSession(sessionOf(ORIGIN, 1), 60); // previous epoch, old: the only one to delete
		makeBackdatedSession(sessionOf(ORIGIN, 2), 60, { fileAgeDays: 2 }); // previous epoch, directory old but a file written 2 days ago
		makeBackdatedSession(sessionOf(ORIGIN, 3), 60); // CURRENT epoch, old: never deleted
		makeBackdatedSession(sessionOf("discord/dm/200000000000000002", 1), 60); // current (only) epoch of another origin
		makeBackdatedSession(sessionOf("discord/dm/200000000000000099", 1), 60); // origin unknown to the ledger
		makeBackdatedSession(join(dirname(sessionOf(ORIGIN, 1)), "notes"), 60); // not named e<N>
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});

	test("deletes only previous-epoch directories whose newest file is past the retention window", () => {
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.removed).toEqual([sessionOf(ORIGIN, 1)]);
		expect(existsSync(sessionOf(ORIGIN, 1))).toBe(true);

		const result = runGc(home.dir);
		expect(result.removed).toEqual([sessionOf(ORIGIN, 1)]);
		expect(result.retained).toEqual([sessionOf(ORIGIN, 2)]);
		expect(existsSync(sessionOf(ORIGIN, 1))).toBe(false);
		for (const kept of [
			sessionOf(ORIGIN, 2),
			sessionOf(ORIGIN, 3),
			sessionOf("discord/dm/200000000000000002", 1),
			sessionOf("discord/dm/200000000000000099", 1),
			join(dirname(sessionOf(ORIGIN, 1)), "notes"),
		]) {
			expect(existsSync(kept), kept).toBe(true);
		}
	});

	test("prunes apply receipts past the newest 30 and keeps the newest", () => {
		const logs = join(home.dir, "logs");
		mkdirSync(logs);
		const stamps: string[] = [];
		for (let day = 1; day <= 31; day++) stamps.push(`202601${String(day).padStart(2, "0")}-000000`);
		for (let day = 1; day <= 4; day++) stamps.push(`202602${String(day).padStart(2, "0")}-000000`);
		for (const stamp of stamps) writeFileSync(join(logs, `apply-${stamp}.json`), "{}\n");
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.applyReceiptsRemoved).toEqual(stamps.slice(0, 5).map((stamp) => `apply-${stamp}.json`));
		expect(existsSync(join(logs, `apply-${stamps[0]}.json`))).toBe(true);
		const result = runGc(home.dir);
		expect(result.applyReceiptsRemoved).toEqual(stamps.slice(0, 5).map((stamp) => `apply-${stamp}.json`));
		for (const stamp of stamps.slice(0, 5)) expect(existsSync(join(logs, `apply-${stamp}.json`))).toBe(false);
		for (const stamp of stamps.slice(5)) expect(existsSync(join(logs, `apply-${stamp}.json`))).toBe(true);
	});

	test("prunes pre-heal session backups past the newest 5 per origin and keeps the newest", () => {
		const backups = join(home.dir, "session-backups", encodeURIComponent(ORIGIN));
		mkdirSync(backups, { recursive: true });
		const stamps: string[] = [];
		for (let n = 1; n <= 7; n++) stamps.push(`2026112${n}T000000000Z`);
		for (const stamp of stamps) writeFileSync(join(backups, `${stamp}.jsonl`), "{}\n");
		const other = join(home.dir, "session-backups", encodeURIComponent("discord/dm/200000000000000002"));
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "20261129T000000000Z.jsonl"), "{}\n");
		const expected = stamps.slice(0, 2).map((stamp) => `session-backups/${encodeURIComponent(ORIGIN)}/${stamp}.jsonl`);
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.sessionBackupsRemoved).toEqual(expected);
		expect(existsSync(join(backups, `${stamps[0]}.jsonl`))).toBe(true);
		const result = runGc(home.dir);
		expect(result.sessionBackupsRemoved).toEqual(expected);
		for (const stamp of stamps.slice(0, 2)) expect(existsSync(join(backups, `${stamp}.jsonl`))).toBe(false);
		for (const stamp of stamps.slice(2)) expect(existsSync(join(backups, `${stamp}.jsonl`))).toBe(true);
		expect(existsSync(join(other, "20261129T000000000Z.jsonl"))).toBe(true);
	});

	/** A cron monitor added through the store, with a claimed `monitor_slots` row (created at its slot) per `slotAts`. */
	function monitorWithSlots(name: string, slotAts: number[]): string {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		const monitor = store.monitors.addMonitor(cronMonitor(name, "* * * * *"));
		store.close();
		const db = new Database(join(home.dir, "jabbu.db"));
		const insert = db.query(
			"INSERT INTO monitor_slots (monitor_id, slot_at, state, created_at) VALUES (?, ?, 'claimed', ?)",
		);
		for (const slotAt of slotAts) insert.run(monitor.id, slotAt, slotAt);
		db.close();
		return monitor.id;
	}

	test("gc prunes monitor_slots past the ledger retention window and keeps fresh ones", () => {
		const now = Date.now();
		monitorWithSlots("slots", [now - 100 * DAY_MS, now - 91 * DAY_MS, now - DAY_MS]);
		const result = runGc(home.dir, { now });
		expect(result.ledgerRemoved.monitorSlots).toBe(2);
		expect(countRows(home.dir, "monitor_slots")).toBe(1);
	});

	test("gc keeps an old claimed slot while its event still owes a turn, and the re-claim stays a duplicate", () => {
		const now = Date.now();
		const liveSlotAt = now - 100 * DAY_MS;
		const doneSlotAt = now - 100 * DAY_MS + 1;
		const orphanSlotAt = now - 100 * DAY_MS + 2;
		const monitorId = monitorWithSlots("slots-live", [liveSlotAt, doneSlotAt, orphanSlotAt]);
		const db = new Database(join(home.dir, "jabbu.db"));
		const insertEvent = db.query(
			"INSERT INTO monitor_events (monitor_id, slot_at, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
		);
		insertEvent.run(monitorId, liveSlotAt, "admitted", liveSlotAt, liveSlotAt);
		insertEvent.run(monitorId, doneSlotAt, "delivered", doneSlotAt, doneSlotAt);
		db.close();
		const result = runGc(home.dir, { now });
		expect(result.ledgerRemoved.monitorSlots).toBe(2);
		const reopened = openBotStore(join(home.dir, "jabbu.db"), { now: () => now }, "Asia/Seoul");
		try {
			const kept = reopened.monitors.claimSlot({ monitorId, slotAt: liveSlotAt });
			expect(kept).toEqual({ status: "duplicate" });
			expect(countRows(home.dir, "monitor_slots")).toBe(1);
		} finally {
			reopened.close();
		}
	});

	test("gc prunes inbound_conflicts past the ledger retention window and keeps fresh ones", () => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.close();
		const now = Date.now();
		const db = new Database(join(home.dir, "jabbu.db"));
		const insert = db.query(
			"INSERT INTO inbound_conflicts (platform_message_id, origin_key, created_at) VALUES (?, ?, ?)",
		);
		insert.run("m-old", "origin-a", now - 100 * DAY_MS);
		insert.run("m-edge", "origin-a", now - 91 * DAY_MS);
		insert.run("m-fresh", "origin-a", now - DAY_MS);
		db.close();
		const result = runGc(home.dir, { now });
		expect(result.ledgerRemoved.inboundConflicts).toBe(2);
		expect(countRows(home.dir, "inbound_conflicts")).toBe(1);
	});

	test("a resumed older epoch stays live when the home is reached through a symlink", () => {
		const link = join(home.dir, "..", `${basename(home.dir)}-link`);
		symlinkSync(home.dir, link);
		try {
			const db = new Database(join(home.dir, "jabbu.db"));
			db.run("UPDATE origins SET session_dir = ? WHERE origin_key = ?", [sessionOf(ORIGIN, 1), ORIGIN]);
			db.close();
			const result = runGc(link);
			expect(result.removed).toEqual([]);
			expect(existsSync(sessionOf(ORIGIN, 1))).toBe(true);
		} finally {
			unlinkSync(link);
		}
	});

	test("a retention window longer than the age deletes nothing", () => {
		expect(runGc(home.dir, { retentionDays: 90 }).removed).toEqual([]);
	});

	test("`jabbu-pocket gc` honours --dry-run and then deletes with the default 30-day retention", async () => {
		const dry = await runMain(home.dir, ["gc", "--dry-run"]);
		expect(dry.code, dry.stderr).toBe(0);
		expect(dry.stdout).toContain(`gc would_remove path=${sessionOf(ORIGIN, 1)}`);
		expect(existsSync(sessionOf(ORIGIN, 1))).toBe(true);
		const real = await runMain(home.dir, ["gc"]);
		expect(real.code, real.stderr).toBe(0);
		expect(real.stdout).toContain(`gc removed path=${sessionOf(ORIGIN, 1)}`);
		expect(real.stdout).toContain("gc_done removed=1 retained=1");
		expect(existsSync(sessionOf(ORIGIN, 1))).toBe(false);
	});
});

describe("jabbu-pocket gc: a ledger from before later tables existed", () => {
	test("a db with only origins and inbound finishes, dry run and real", () => {
		const home = makeHome("jabbu-ops-gc-old-");
		try {
			const db = new Database(join(home.dir, "jabbu.db"), { create: true, strict: true });
			db.run(
				"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
			db.run(
				"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY, origin_key TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
			);
			db.close();
			expect(() => runGc(home.dir, { dryRun: true })).not.toThrow();
			expect(() => runGc(home.dir)).not.toThrow();
		} finally {
			home.remove();
		}
	});
});

describe("jabbu-pocket gc: thread-scoped sessions", () => {
	let home: TestHome;
	const sessionOf = (origin: string, epoch = 1) => sessionDirFor(join(home.dir, "sessions"), origin, epoch);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-thread-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin(`discord/ch/${CHANNEL}`, sessionOf(`discord/ch/${CHANNEL}`));
		store.ensureOrigin("discord/ch/300000000000000001/t/100", sessionOf("discord/ch/300000000000000001/t/100")); // fresh thread: kept
		store.ensureOrigin("discord/ch/300000000000000001/t/50", sessionOf("discord/ch/300000000000000001/t/50")); // expired thread: removed
		store.ensureOrigin(ORIGIN, sessionOf(ORIGIN));
		store.close();
		makeBackdatedSession(sessionOf(`discord/ch/${CHANNEL}`), 60, { backdateParent: true });
		makeBackdatedSession(sessionOf("discord/ch/300000000000000001/t/100"), 1, { backdateParent: true });
		makeBackdatedSession(sessionOf("discord/ch/300000000000000001/t/50"), 60, { backdateParent: true });
		makeBackdatedSession(sessionOf(ORIGIN), 1, { backdateParent: true });
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});

	test("an expired thread origin loses directory and ledger row; fresh ones and channel/DM origins stay", () => {
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.threadOriginsRemoved).toEqual(["discord/ch/300000000000000001/t/50"]);
		expect(existsSync(sessionOf("discord/ch/300000000000000001/t/50"))).toBe(true);

		const result = runGc(home.dir);
		expect(result.threadOriginsRemoved).toEqual(["discord/ch/300000000000000001/t/50"]);
		expect(existsSync(sessionOf("discord/ch/300000000000000001/t/50"))).toBe(false);
		expect(existsSync(sessionOf("discord/ch/300000000000000001/t/100"))).toBe(true);
		// Channel and DM origins are epoch-managed: gc only ever touches their previous epochs.
		expect(existsSync(sessionOf(`discord/ch/${CHANNEL}`))).toBe(true);
		expect(existsSync(sessionOf(ORIGIN))).toBe(true);
		// The ledger row is gone; a later message simply opens a fresh origin.
		expect(hasOrigin(home.dir, "discord/ch/300000000000000001/t/50")).toBe(false);
		expect(hasOrigin(home.dir, "discord/ch/300000000000000001/t/100")).toBe(true);
	});

	test("an origin directory swapped for a symlink is skipped: nothing outside sessions/ is deleted (J-9)", () => {
		// the owner DM moves to epoch 2, and its origin directory becomes a link to a tree whose e1 is old.
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.newEpoch(ORIGIN, sessionOf(ORIGIN, 2));
		store.close();
		const outside = join(home.dir, "outside");
		makeBackdatedSession(join(outside, "e1"), 60, { backdateParent: true });
		rmSync(dirname(sessionOf(ORIGIN)), { recursive: true });
		symlinkSync(outside, dirname(sessionOf(ORIGIN)));
		// The expired thread origin's directory is a link too (backdated, so it reads as expired).
		const threadOutside = join(home.dir, "thread-outside");
		makeBackdatedSession(join(threadOutside, "e1"), 60, { backdateParent: true });
		const threadDir = dirname(sessionOf("discord/ch/300000000000000001/t/50"));
		rmSync(threadDir, { recursive: true });
		symlinkSync(threadOutside, threadDir);
		const old = new Date(Date.now() - 60 * DAY_MS);
		lutimesSync(threadDir, old, old);

		const result = runGc(home.dir);
		expect(existsSync(join(outside, "e1", "session.jsonl"))).toBe(true);
		expect(result.removed).toEqual([]);
		expect(existsSync(join(threadOutside, "e1", "session.jsonl"))).toBe(true);
		expect(result.threadOriginsRemoved).not.toContain("discord/ch/300000000000000001/t/50");
		expect(hasOrigin(home.dir, "discord/ch/300000000000000001/t/50")).toBe(true);
	});

	test("a thread origin with no directory yet is kept while its ledger row is fresh (J-10)", () => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin("discord/ch/300000000000000001/t/200", sessionOf("discord/ch/300000000000000001/t/200")); // row now, no directory yet
		store.close();
		const result = runGc(home.dir);
		expect(result.threadOriginsRemoved).toEqual(["discord/ch/300000000000000001/t/50"]);
		expect(hasOrigin(home.dir, "discord/ch/300000000000000001/t/200")).toBe(true);
	});

	test("an expired thread origin with pending inbound is kept whole (J-11)", () => {
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.run(
			"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('m1', 'discord/ch/300000000000000001/t/50', 1, 'x', 'pending', 0)",
		);
		db.close();
		const result = runGc(home.dir);
		expect(result.threadOriginsRemoved).toEqual([]);
		expect(existsSync(sessionOf("discord/ch/300000000000000001/t/50"))).toBe(true);
		expect(hasOrigin(home.dir, "discord/ch/300000000000000001/t/50")).toBe(true);
	});

	test.each(["pending", "sending"])(
		"a %s inbound that arrives after gc scanned the ledger keeps its expired thread origin",
		(late) => {
			const thread = "discord/ch/300000000000000001/t/50";
			const result = runGc(home.dir, {
				afterScan: () => {
					// The daemon takes a message for the expired thread between gc's scan and its delete.
					const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
					db.run("PRAGMA busy_timeout = 5000");
					db.run(
						"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at) VALUES ('late', ?, 1, 'x', ?, 0)",
						[thread, late],
					);
					db.close();
				},
			});
			expect(result.threadOriginsRemoved).toEqual([]);
			expect(existsSync(sessionOf(thread))).toBe(true);
			expect(hasOrigin(home.dir, thread)).toBe(true);
			const orphans = "inbound i WHERE NOT EXISTS (SELECT 1 FROM origins o WHERE o.origin_key = i.origin_key)";
			expect(countRows(home.dir, orphans)).toBe(0);
		},
	);
});

describe("jabbu-pocket gc: uncertain inbound keeps its origin", () => {
	let home: TestHome;
	const THREAD = "discord/ch/300000000000000001/t/50";
	const dirOf = () => sessionDirFor(join(home.dir, "sessions"), THREAD, 1);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-uncertain-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin(THREAD, dirOf());
		store.recordInbound({ originKey: THREAD, platformMessageId: "u1", textRef: "x" });
		store.markUncertain("u1", "steer_threw");
		store.close();
		// An expired thread session: old files and old origin row, so only the uncertain row can keep it.
		mkdirSync(dirOf(), { recursive: true });
		const file = join(dirOf(), "session.jsonl");
		writeFileSync(file, "{}\n");
		const old = new Date(Date.now() - 60 * DAY_MS);
		for (const path of [file, dirOf(), dirname(dirOf())]) utimesSync(path, old, old);
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.run("UPDATE origins SET updated_at = ? WHERE origin_key = ?", [old.getTime(), THREAD]);
		db.close();
	});

	afterEach(() => home.remove());

	test("dry-run and a real run both retain it; after the owner closes the row the usual rule removes it", () => {
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.retained).toContain(dirname(dirOf()));
		expect(dry.threadOriginsRemoved).toEqual([]);
		const real = runGc(home.dir);
		expect(real.retained).toContain(dirname(dirOf()));
		expect(real.threadOriginsRemoved).toEqual([]);
		expect(existsSync(dirOf())).toBe(true);

		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.discard("u1", "queue:close");
		store.close();
		const after = runGc(home.dir);
		expect(after.threadOriginsRemoved).toEqual([THREAD]);
		expect(existsSync(dirOf())).toBe(false);
	});
});

describe.each([
	["Slack", "slack/dm/D1", "slack/ch/C1/t/50.9"],
	["Teams", "teams/dm/t0123456789abcdef", "teams/ch/t0123456789abcdef/t/1700000000000"],
])("jabbu-pocket gc: rows left by the removed %s channel", (_name, DM_KEY, THREAD_KEY) => {
	let home: TestHome;
	const sessionOf = (origin: string, epoch = 1) => sessionDirFor(join(home.dir, "sessions"), origin, epoch);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-slack-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin(DM_KEY, sessionOf(DM_KEY, 1));
		store.newEpoch(DM_KEY, sessionOf(DM_KEY, 2));
		store.ensureOrigin(THREAD_KEY, sessionOf(THREAD_KEY));
		store.close();
		makeBackdatedSession(sessionOf(DM_KEY, 1), 60, { backdateParent: true });
		makeBackdatedSession(sessionOf(DM_KEY, 2), 1, { backdateParent: true });
		makeBackdatedSession(sessionOf(THREAD_KEY), 60, { backdateParent: true });
	});
	afterEach(() => home.remove());

	test("its origins in the ledger do not stop gc: dry run and real finish, old epochs go, an expired thread goes whole", () => {
		expect(() => runGc(home.dir, { dryRun: true })).not.toThrow();
		const result = runGc(home.dir);
		expect(result.removed).toEqual([sessionOf(DM_KEY, 1)]);
		expect(result.threadOriginsRemoved).toEqual([THREAD_KEY]);
		expect(existsSync(sessionOf(DM_KEY, 2))).toBe(true);
		expect(existsSync(sessionOf(THREAD_KEY))).toBe(false);
		expect(hasOrigin(home.dir, THREAD_KEY)).toBe(false);
	});
});

describe.each([
	["Slack", "slack/dm/D1", "slack/ch/C1/t/10.1"],
	["Teams", "teams/dm/t0123456789abcdef", "teams/ch/t0123456789abcdef/t/1700000000000"],
])("daemon start: open inbound rows of the removed %s channel", (_name, dm, thread) => {
	let home: TestHome;
	let daemon: Daemon;

	beforeEach(() => {
		home = makeHome("jabbu-ops-removed-rows-");
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	/**
	 * Starts the daemon on the seeded ledger and checks that inbound rows `dmId` and `threadId` were discarded at start
	 * with reason=platform_removed, one line per origin; returns the log lines and every prompt an omp child was sent.
	 */
	async function startDiscarding(dmId: string, threadId: string): Promise<{ lines: string[]; prompts: string[] }> {
		const lines: string[] = [];
		const prompts: string[] = [];
		const clock = new FakeClock();
		clock.t = Date.now();
		daemon = opsDaemon({
			home,
			transport: new WaitingDiscordTransport(),
			clock,
			lines,
			onDriver: (driver) => {
				const prompt = driver.prompt.bind(driver);
				driver.prompt = async (text) => {
					prompts.push(text);
					return prompt(text);
				};
			},
		});
		await daemon.start();
		expect(daemon.store.getInbound(dmId)?.state).toBe("discarded");
		expect(daemon.store.getInbound(threadId)?.state).toBe("discarded");
		const discarded = lines.filter((line) => line.includes("event=inbound_discarded"));
		expect(discarded).toHaveLength(2);
		for (const line of discarded) expect(line).toContain("reason=platform_removed");
		expect(discarded.some((line) => line.endsWith(`origin=${dm}`))).toBe(true);
		expect(discarded.some((line) => line.endsWith(`origin=${thread}`))).toBe(true);
		return { lines, prompts };
	}

	test("its pending and dispatched rows and pending deliveries are discarded at start with reason=platform_removed, and no turn runs", async () => {
		const seed = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		seed.ensureOrigin(dm, join(home.dir, "sessions", "removed-dm"));
		seed.ensureOrigin(thread, join(home.dir, "sessions", "removed-thread"));
		seed.recordInbound({ originKey: dm, platformMessageId: "D1:1.0", textRef: "pending", threadRef: "D1:1.0" });
		seed.recordInbound({
			originKey: thread,
			platformMessageId: "C1:10.1",
			textRef: "dispatched",
			threadRef: "C1:10.1",
		});
		seed.markDispatched("C1:10.1", { opRef: "op-removed-1", entryCursor: null });
		const deliveries = seed.recordAnswer({
			originKey: dm,
			opRef: "op-removed-delivery",
			threadRef: "D1:1.0",
			parts: ["보낼 답"],
		});
		expect(deliveries).toHaveLength(1);
		const deliveryId = deliveries[0]?.deliveryId ?? 0;
		seed.close();

		const { lines, prompts } = await startDiscarding("D1:1.0", "C1:10.1");
		expect(daemon.store.getDelivery(deliveryId)?.state).toBe("expired");
		const deliveryDiscarded = lines.filter((line) => line.includes("event=delivery_discarded"));
		expect(deliveryDiscarded).toHaveLength(1);
		expect(deliveryDiscarded[0]).toContain("reason=platform_removed");
		expect(deliveryDiscarded[0]).toContain(`origin=${dm}`);
		await daemon.sweep();
		expect(prompts).toEqual([]);
		expect(lines.some((line) => line.includes("event=turn_start"))).toBe(false);
	});

	test("its sending and uncertain rows are discarded at start, with no uncertain notice delivery", async () => {
		const seed = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		seed.ensureOrigin(dm, join(home.dir, "sessions", "removed-dm"));
		seed.ensureOrigin(thread, join(home.dir, "sessions", "removed-thread"));
		seed.recordInbound({ originKey: dm, platformMessageId: "D1:2.0", textRef: "sending", threadRef: "D1:2.0" });
		seed.claimSending("D1:2.0", null);
		seed.recordInbound({ originKey: thread, platformMessageId: "C1:10.2", textRef: "uncertain", threadRef: "C1:10.2" });
		seed.markUncertain("C1:10.2", "send_interrupted");
		seed.close();

		const { lines, prompts } = await startDiscarding("D1:2.0", "C1:10.2");
		// No stillborn `uncertain:` notice delivery for rows no adapter can answer — at start or after a sweep.
		expect(daemon.store.listDeliveries()).toEqual([]);
		await daemon.sweep();
		expect(prompts).toEqual([]);
		expect(daemon.store.listDeliveries()).toEqual([]);
		expect(lines.some((line) => line.includes("event=turn_start"))).toBe(false);
	});
});

describe("jabbu-pocket gc: deleted-monitor origins", () => {
	let home: TestHome;
	const sessionOf = (origin: string, epoch = 1) => sessionDirFor(join(home.dir, "sessions"), origin, epoch);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-monitor-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		for (const key of ["monitor/mold", "monitor/mnew", "monitor/mlive", "discord/ch/300000000000000001/t/50"]) {
			store.ensureOrigin(key, sessionOf(key));
		}
		store.close();
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.exec(MONITOR_SCHEMA);
		db.run(
			"INSERT INTO monitors (id, name, trigger_json, instruction, cursor_at, created_at, updated_at) VALUES ('mlive', 'live', '{}', 'x', 0, 0, 0)",
		);
		db.close();
		makeBackdatedSession(sessionOf("monitor/mold"), 60, { backdateParent: true }); // deleted monitor, expired: removed
		makeBackdatedSession(sessionOf("monitor/mnew"), 1, { backdateParent: true }); // deleted monitor, recent: retained
		makeBackdatedSession(sessionOf("monitor/mlive"), 60, { backdateParent: true }); // live monitor: never touched
		makeBackdatedSession(sessionOf("discord/ch/300000000000000001/t/50"), 60, { backdateParent: true });
	});
	afterEach(() => home.remove());

	test("an orphan monitor origin past retention loses directory and ledger row", () => {
		const result = runGc(home.dir);
		expect(result.monitorOriginsRemoved).toEqual(["monitor/mold"]);
		expect(existsSync(sessionOf("monitor/mold"))).toBe(false);
		expect(hasOrigin(home.dir, "monitor/mold")).toBe(false);
		// Thread origins keep their own list and behavior.
		expect(result.threadOriginsRemoved).toEqual(["discord/ch/300000000000000001/t/50"]);
	});

	test("an orphan monitor origin newer than the cutoff is retained", () => {
		const result = runGc(home.dir);
		expect(result.monitorOriginsRemoved).not.toContain("monitor/mnew");
		expect(existsSync(sessionOf("monitor/mnew"))).toBe(true);
		expect(hasOrigin(home.dir, "monitor/mnew")).toBe(true);
	});

	test("a live monitor's origin is never touched, however old", () => {
		const result = runGc(home.dir);
		expect(result.monitorOriginsRemoved).not.toContain("monitor/mlive");
		expect(existsSync(sessionOf("monitor/mlive"))).toBe(true);
		expect(hasOrigin(home.dir, "monitor/mlive")).toBe(true);
	});

	test("dry-run reports the orphan but removes nothing", () => {
		const result = runGc(home.dir, { dryRun: true });
		expect(result.monitorOriginsRemoved).toEqual(["monitor/mold"]);
		expect(existsSync(sessionOf("monitor/mold"))).toBe(true);
		expect(hasOrigin(home.dir, "monitor/mold")).toBe(true);
	});

	test("an orphan at epoch 2 is removed even though pruning its e1 dir bumps the origin dir mtime", () => {
		const key = "monitor/mepoch";
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 2, ?, 0)", [
			key,
			sessionOf(key, 2),
		]);
		db.close();
		makeBackdatedSession(sessionOf(key, 1), 60, { backdateParent: true });
		makeBackdatedSession(sessionOf(key, 2), 60, { backdateParent: true });
		const dry = runGc(home.dir, { dryRun: true });
		expect(dry.monitorOriginsRemoved).toContain(key);
		const result = runGc(home.dir);
		expect(result.monitorOriginsRemoved).toContain(key);
		expect(existsSync(dirname(sessionOf(key, 1)))).toBe(false);
		expect(hasOrigin(home.dir, key)).toBe(false);
	});

	test("a home without a monitors table skips the rule instead of failing", () => {
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.exec("DROP TABLE monitor_events; DROP TABLE monitor_slots; DROP TABLE monitor_incidents; DROP TABLE monitors");
		db.close();
		const result = runGc(home.dir);
		expect(result.monitorOriginsRemoved).toEqual([]);
		expect(existsSync(sessionOf("monitor/mold"))).toBe(true);
	});
});

describe("jabbu-pocket gc: ledger retention", () => {
	let home: TestHome;
	const NOW = Date.UTC(2026, 10, 13);
	const KEY = "discord/ch/300000000000000001/t/11";
	const dbFile = () => join(home.dir, "jabbu.db");
	/** Ids of rows the fixture made, by name. */
	const ids = new Map<string, number>();

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-ledger-");
		const store = openBotStore(dbFile(), { now: () => NOW }, "Asia/Seoul");
		store.ensureOrigin(KEY, join(home.dir, "sessions", "t"));
		store.close();
		const db = new Database(dbFile(), { strict: true });
		const inbound = (
			name: string,
			ageDays: number,
			state: string,
			opRef: string,
			threadRef = "300000000000000001:11",
			originKey = KEY,
		) => {
			const row = db
				.query(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, op_ref, thread_ref) VALUES (?, ?, 1, 'x', ?, ?, ?, ?) RETURNING inbound_id",
				)
				.get(name, originKey, state, NOW - ageDays * DAY_MS, opRef, threadRef) as { inbound_id: number };
			ids.set(name, row.inbound_id);
		};
		const delivery = (name: string, ageDays: number, state: string) => {
			const row = db
				.query(
					"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES (?, ?, 0, '300000000000000001:11', 'b', ?, 0, ?) RETURNING delivery_id",
				)
				.get(KEY, `op-${name}`, state, NOW - ageDays * DAY_MS) as { delivery_id: number };
			ids.set(name, row.delivery_id);
		};
		const approval = (id: string, status: string, threadRef: string) =>
			db
				.query(
					"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key, origin_thread_ref) VALUES (?, '300000000000000001', ?, 's', ?, 0, 0, ?, ?)",
				)
				.run(id, id, status, KEY, threadRef);
		inbound("in-old-answered", 91, "answered", "opA");
		inbound("in-old-failed", 91, "failed_notified", "opA2");
		inbound("in-old-discarded", 91, "discarded", "opA3");
		inbound("in-approval-done", 91, "answered", "opA4", "300000000000000001:88");
		inbound("in-89", 89, "answered", "opK");
		inbound("in-old-pending", 91, "pending", "opK2");
		inbound("in-old-dispatched", 91, "dispatched", "opK3");
		inbound("in-approval-pending", 91, "answered", "opK6", "300000000000000001:77");
		// Rows whose origin is gone (origins expire at 30 days, inbound at 90): finished ones go at any age.
		const GONE = "discord/ch/300000000000000001/t/99";
		inbound("in-orphan-answered", 1, "answered", "opO1", "300000000000000001:99", GONE);
		inbound("in-orphan-discarded", 1, "discarded", "opO2", "300000000000000001:99", GONE);
		inbound("in-orphan-old", 91, "failed_notified", "opO3", "300000000000000001:99", GONE);
		inbound("in-orphan-pending", 1, "pending", "opO4", "300000000000000001:99", GONE);
		inbound("in-orphan-approval", 1, "answered", "opO5", "300000000000000001:77", GONE);
		delivery("d-old-confirmed", 91, "confirmed");
		delivery("d-old-expired", 91, "expired");
		delivery("d-old-ambiguous", 91, "failed_ambiguous");
		delivery("d-89", 89, "confirmed");
		delivery("d-old-pending", 91, "pending");
		delivery("d-old-inflight", 91, "inflight");
		approval("ap-pending", "pending", "300000000000000001:77");
		approval("ap-done", "approved", "300000000000000001:88");
		db.close();
	});
	afterEach(() => {
		killSpawned();
		home.remove();
		ids.clear();
	});

	function names(table: "inbound" | "deliveries"): string[] {
		const db = new Database(dbFile(), { readonly: true, strict: true });
		try {
			const column = table === "inbound" ? "inbound_id" : "delivery_id";
			const present = new Set(
				(db.query(`SELECT ${column} AS id FROM ${table}`).all() as Array<{ id: number }>).map((row) => row.id),
			);
			const prefix = table === "inbound" ? "in-" : "d-";
			return [...ids]
				.filter(([name, id]) => name.startsWith(prefix) && present.has(id))
				.map(([name]) => name)
				.sort();
		} finally {
			db.close();
		}
	}

	const KEPT_INBOUND = [
		"in-89",
		"in-approval-pending",
		"in-old-dispatched",
		"in-old-pending",
		"in-orphan-approval",
		"in-orphan-pending",
	];
	const KEPT_DELIVERIES = ["d-89", "d-old-inflight", "d-old-pending"];
	const NONE = {
		inbound: 0,
		inboundOrphans: 0,
		deliveries: 0,
		monitorEvents: 0,
		monitorSlots: 0,
		inboundConflicts: 0,
		alertIncidents: 0,
		monitorIncidents: 0,
		boardPosts: 0,
		boardReads: 0,
	};
	// The 91-day orphan counts under `inbound` (the age rule); `inboundOrphans` are the younger ones.
	const EXPECTED = { ...NONE, inbound: 5, inboundOrphans: 2, deliveries: 3 };

	test("91-day finished rows and younger finished orphans go; 89-day, waiting and pending-approval rows stay", () => {
		const result = runGc(home.dir, { now: NOW });
		expect(result.ledgerRemoved).toEqual(EXPECTED);
		expect(names("inbound")).toEqual(KEPT_INBOUND);
		expect(names("deliveries")).toEqual(KEPT_DELIVERIES);
		expect(countRows(home.dir, "approvals")).toBe(2);
		// A second pass finds nothing more.
		expect(runGc(home.dir, { now: NOW }).ledgerRemoved).toEqual(NONE);
	});

	test("dry-run counts the same rows and deletes none", () => {
		const result = runGc(home.dir, { now: NOW, dryRun: true });
		expect(result.ledgerRemoved).toEqual(EXPECTED);
		expect(names("inbound")).toHaveLength(13);
		expect(names("deliveries")).toHaveLength(6);
	});

	test("a home without the approvals table prunes by age, state and origin alone", () => {
		const db = new Database(dbFile(), { strict: true });
		db.exec("DROP TABLE approvals");
		db.close();
		const result = runGc(home.dir, { now: NOW });
		expect(result.ledgerRemoved).toEqual({ ...NONE, inbound: 6, inboundOrphans: 3, deliveries: 3 });
		expect(names("inbound")).toEqual(["in-89", "in-old-dispatched", "in-old-pending", "in-orphan-pending"]);
		expect(names("deliveries")).toEqual(["d-89", "d-old-inflight", "d-old-pending"]);
	});

	test("`jabbu-pocket gc --dry-run` prints the ledger counts in gc_done", async () => {
		const dry = await runMain(home.dir, ["gc", "--dry-run"]);
		expect(dry.code, dry.stderr).toBe(0);
		expect(dry.stdout).toMatch(
			/gc_done .* board_posts=\d+ board_reads=\d+ inbound=\d+ inbound_orphans=\d+ deliveries=\d+ monitor_events=\d+ monitor_slots=\d+ inbound_conflicts=\d+\n/,
		);
		expect(names("inbound")).toHaveLength(13);
	});
});

describe("jabbu-pocket gc: closed lane and finished task origins", () => {
	let home: TestHome;
	const sessionOf = (origin: string) => sessionDirFor(join(home.dir, "sessions"), origin, 1);

	beforeEach(() => {
		home = makeHome("jabbu-ops-gc-work-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		for (const k of [
			"jabbu/work/closed-lane",
			"jabbu/work/open-lane",
			"jabbu/task/done-task",
			"jabbu/task/live-task",
		]) {
			store.ensureOrigin(k, sessionOf(k));
			makeBackdatedSession(sessionOf(k), 60, { backdateParent: true });
		}
		store.close();
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		db.run(
			"INSERT INTO lanes (name,title,thread_ref,origin_key,cwd,session_dir,status,created_at,updated_at) VALUES ('closed-lane','t','r1','jabbu/work/closed-lane','/tmp','s1','closed',1,1)",
		);
		db.run(
			"INSERT INTO lanes (name,title,thread_ref,origin_key,cwd,session_dir,status,created_at,updated_at) VALUES ('open-lane','t','r2','jabbu/work/open-lane','/tmp','s2','working',1,1)",
		);
		db.run(
			"INSERT INTO tasks (task_id,title,risk,origin_key,thread_ref,repo,worktree,branch,agent,status,acceptance_json,created_at,updated_at) VALUES ('T-1','t','L1','jabbu/task/done-task','r3','/tmp','/tmp','b1','a1','done','[]',1,1)",
		);
		db.run(
			"INSERT INTO tasks (task_id,title,risk,origin_key,thread_ref,repo,worktree,branch,agent,status,acceptance_json,created_at,updated_at) VALUES ('T-2','t','L1','jabbu/task/live-task','r4','/tmp','/tmp','b2','a2','working','[]',1,1)",
		);
		db.close();
	});
	afterEach(() => home.remove());

	test("prunes expired closed lane and done task sessions while keeping active lane/task sessions", () => {
		const result = runGc(home.dir);
		expect(result.workOriginsRemoved.sort()).toEqual(["jabbu/task/done-task", "jabbu/work/closed-lane"]);
		expect(existsSync(sessionOf("jabbu/work/closed-lane"))).toBe(false);
		expect(existsSync(sessionOf("jabbu/task/done-task"))).toBe(false);
		expect(existsSync(sessionOf("jabbu/work/open-lane"))).toBe(true);
		expect(existsSync(sessionOf("jabbu/task/live-task"))).toBe(true);
	});
});

describe("jabbu-pocket gc: worker origins of unfinished [TASK] rows", () => {
	let home: TestHome;
	const sessionOf = (origin: string) => sessionDirFor(join(home.dir, "sessions"), origin, 1);
	const kept = ["w-working", "w-blocked", "w-review"].map(taskOriginKey);
	const done = taskOriginKey("w-done");
	const insertTask =
		"INSERT INTO tasks (task_id,title,risk,origin_key,thread_ref,repo,worktree,branch,agent,status,acceptance_json,created_at,updated_at) VALUES (?,'t','L1',?,?,'/tmp','/tmp','b',?,?,'[]',1,1)";

	beforeEach(() => {
		home = makeHome("jabbu-gc-task-origins-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		for (const origin of [...kept, done]) {
			store.ensureOrigin(origin, sessionOf(origin));
			makeBackdatedSession(sessionOf(origin), 60, { backdateParent: true });
		}
		store.close();
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		// The task's own origin_key differs from the worker's, so only the agent-derived key can protect the worker.
		// The last row is a control: an unfinished row whose agent is empty must neither protect anything nor fail the run.
		const rows: Array<[string, string]> = [
			["working", "w-working"],
			["blocked", "w-blocked"],
			["review", "w-review"],
			["done", "w-done"],
			["working", ""],
		];
		for (const [i, [status, agent]] of rows.entries())
			db.run(insertTask, [`T-${i}`, `jabbu/task/own-${agent || "empty"}`, `r${i}`, agent, status]);
		db.close();
	});
	afterEach(() => home.remove());

	test("working, blocked and review workers keep their session directory and origins row; a done worker is removed", () => {
		const result = runGc(home.dir);
		for (const origin of kept) {
			expect(existsSync(sessionOf(origin))).toBe(true);
			expect(result.workOriginsRemoved).not.toContain(origin);
			expect(hasOrigin(home.dir, origin)).toBe(true);
		}
		expect(result.workOriginsRemoved).toEqual([done]);
		expect(existsSync(sessionOf(done))).toBe(false);
		expect(hasOrigin(home.dir, done)).toBe(false);
	});

	test("activeWorkOrigins adds the agent origin and ignores an empty or NULL agent", () => {
		const db = new Database(join(home.dir, "jabbu.db"), { strict: true });
		try {
			const active = activeWorkOrigins(db, hasTable);
			expect(active.has(kept[0] as string)).toBe(true);
			expect(active.has(done)).toBe(false);
			expect(active.has(taskOriginKey(""))).toBe(false);
			expect(active.has("jabbu/task/own-empty")).toBe(true);
		} finally {
			db.close();
		}
		const loose = new Database(":memory:", { strict: true });
		try {
			loose.run("CREATE TABLE tasks (origin_key TEXT, agent TEXT, status TEXT)");
			loose.run("INSERT INTO tasks VALUES ('jabbu/task/own-null', NULL, 'review')");
			expect([...activeWorkOrigins(loose, hasTable)]).toEqual(["jabbu/task/own-null"]);
		} finally {
			loose.close();
		}
	});
});

describe("normalizeIncidentError linear-time scan", () => {
	test("stays linear on long digit runs and keeps its output", () => {
		const timed = (n: number): number => {
			const start = performance.now();
			normalizeIncidentError("1".repeat(n));
			return performance.now() - start;
		};
		expect(["timeout after 603s", "timeout after 611s", "code 42"].map(normalizeIncidentError)).toEqual([
			"timeout after N",
			"timeout after N",
			"code 42",
		]);
		timed(4000);
		const small = timed(4000);
		const big = timed(64000);
		expect(big).toBeLessThan(500);
		expect(big / Math.max(small, 0.25)).toBeLessThanOrEqual(20);
	});
});

describe("examples/ops-check-jabbu.json", () => {
	test("is a proposal of uniquely identified checks for the jabbu unit and status command", () => {
		const proposal = JSON.parse(
			readFileSync(join(import.meta.dir, "..", "examples", "ops-check-jabbu.json"), "utf8"),
		) as {
			checks: Array<{ id: string; type: string; unit?: string; cmd?: string; expect?: string }>;
		};
		const ids = proposal.checks.map((check) => check.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(proposal.checks.find((check) => check.type === "systemd")?.unit).toBe("jabbu.service");
		const status = proposal.checks.find((check) => check.type === "cmd");
		expect(status?.cmd).toContain("main.ts status");
		expect(status?.expect).toBe("데몬 실행 중");
	});
});
