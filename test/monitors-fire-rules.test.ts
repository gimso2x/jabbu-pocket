// How a monitor fire is applied, held or dropped: manual checks follow the scheduled check's rules, a one-shot is never
// spent by a full queue, a script monitor with nowhere to report to queues nothing, and turning a monitor back on
// starts its failure notices afresh.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { type MonitorLedger, type MonitorRow, openMonitorLedger, specOfRow } from "../src/monitors/ledger";
import { refreshReply } from "../src/monitors/refresh-button";
import { MONITOR_BACKLOG_MAX, type MonitorSpec } from "../src/monitors/spec";
import { clearFreeze, readFreeze, writeFreeze } from "../src/ops/freeze";
import { collectGates } from "../src/ops/gates";
import { WallElapsed } from "../src/ops/heartbeat-clock";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { writeExecScript } from "./helpers/write-exec-script";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHANNEL_ID = "300000000000000001";

let rig: MonitorRig;
beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitors-fire-rules-", T0);
});
afterEach(() => rig.cleanup());

const row = (id: string): MonitorRow => rig.store.monitors.getMonitor(id) as MonitorRow;
const bodies = (id: string): string[] =>
	rig.store.listDeliveries({ originKey: monitorOrigin(id) }).map((delivery) => delivery.body);
const logged = (needle: string): string[] => rig.logLines.filter((line) => line.includes(needle));

/** A script that is met (printing the file) while `<dir>/<name>.txt` exists, and unmet otherwise. */
function fileScript(name: string): { script: string; state: string } {
	const state = join(rig.dir, `${name}.txt`);
	return { script: rig.writeScript(`${name}.sh`, `#!/bin/sh\n[ -f ${state} ] || exit 1\ncat ${state}\n`), state };
}

function scriptMonitor(
	script: string,
	extra: { fire?: "edge" | "every"; once?: boolean; noChannel?: boolean } = {},
): MonitorRow {
	const { noChannel = false, ...trigger } = extra;
	return rig.store.monitors.addMonitor({
		name: "board",
		trigger: { kind: "script", command: [script], intervalMs: MINUTE, ...trigger },
		instruction: "x",
		overlap: "queue",
		enabled: true,
		...(noChannel ? {} : { channel: CHANNEL_ID }),
		deliver: "verbatim",
		refreshButton: true,
	});
}

/** The gate as the running daemon sees it now: a fresh heartbeat, `guardedNow` the jump-guarded clock. */
function gate(name: string, guardedNow = rig.clock.now()) {
	const now = rig.clock.now();
	writeFileSync(join(rig.dir, "sweep-heartbeat"), `ts=${new Date(now).toISOString()} loop_ms=0 draining=0\n`, {
		mode: 0o600,
	});
	return collectGates({ homeDir: rig.dir, now, elapsed: new WallElapsed(guardedNow) }).find((one) => one.name === name);
}

async function nextCheck(): Promise<void> {
	rig.clock.advance(MINUTE);
	await rig.tick();
}

describe("새로고침 follows the scheduled check's rules", () => {
	test("an unmet refresh re-arms the edge, so the next met check fires", async () => {
		const { script, state } = fileScript("edge");
		const monitor = scriptMonitor(script);
		writeFileSync(state, "up\n");
		await nextCheck();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nup"]);

		await Bun.file(state).delete();
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "unmet", exitCode: 1 });
		expect(row(monitor.id).lastScriptState).toBe("unmet");
		expect(row(monitor.id).lastOutputHash).toBeNull();

		writeFileSync(state, "up\n");
		await nextCheck();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nup", "⏰ board\nup"]);
	});

	test("a refresh whose check ran ends a check error streak, met or unmet; a failed one leaves it", async () => {
		const { script, state } = fileScript("streak");
		const monitor = scriptMonitor(script);
		const streak = () => row(monitor.id).checkErrorStreak;

		rig.store.monitors.recordCheckError(monitor.id, "timed out");
		expect((await rig.scheduler.refresh(monitor.id)).kind).toBe("unmet");
		expect(streak()).toBe(0);

		rig.store.monitors.recordCheckError(monitor.id, "timed out");
		writeFileSync(state, "up\n");
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
		expect(streak()).toBe(0);

		rig.store.monitors.recordCheckError(monitor.id, "timed out");
		writeExecScript(join(rig.dir, "scripts"), "streak.sh", "#!/bin/sh\nkill -9 $$\n");
		expect((await rig.scheduler.refresh(monitor.id)).kind).toBe("check_failed");
		expect(streak()).toBe(1);
	});

	test("a wake-gated refresh does not use up the edge", async () => {
		const quiet = rig.writeScript("gate.sh", "#!/bin/sh\necho x\necho '{\"wakeAgent\": false}'\n");
		const monitor = scriptMonitor(quiet);
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "suppressed" });
		expect(row(monitor.id).lastScriptState).toBeNull();
	});

	test("a script that prints nothing is answered as nothing to post, and queues no event", async () => {
		const monitor = scriptMonitor(rig.writeScript("empty.sh", "#!/bin/sh\necho '  '\n"));
		const outcome = await rig.scheduler.refresh(monitor.id);
		expect(outcome).toEqual({ kind: "suppressed" });
		expect(refreshReply(outcome)).not.toContain("곧 올라옵니다");
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		// The check did run and was met, as a scheduled check with the same output records it.
		expect(row(monitor.id).lastScriptState).toBe("met");
	});

	/** Clicks refresh and changes the monitor while the script runs: `refresh` has read the row and started the run when it returns. */
	async function refreshWhile(change: (monitor: MonitorRow) => void) {
		const monitor = scriptMonitor(rig.writeScript("board.sh", "#!/bin/sh\necho old\n"));
		const pending = rig.scheduler.refresh(monitor.id);
		change(monitor);
		const outcome = await pending;
		await rig.scheduler.idle();
		return { monitor, outcome };
	}
	const edit = (monitor: MonitorRow, patch: Partial<MonitorSpec>) =>
		rig.store.monitors.updateMonitor(monitor.id, { ...specOfRow(monitor), ...patch });

	test("a monitor turned off while the script ran posts nothing and keeps its cleared state", async () => {
		const { monitor, outcome } = await refreshWhile((m) => edit(m, { enabled: false }));
		expect(outcome).toEqual({ kind: "disabled" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		expect(row(monitor.id).lastScriptState).toBeNull();
	});

	test("a monitor whose trigger was edited while the script ran drops the old script's output", async () => {
		const other = rig.writeScript("other.sh", "#!/bin/sh\necho new\n");
		const { monitor, outcome } = await refreshWhile((m) =>
			edit(m, { trigger: { kind: "script", command: [other], intervalMs: MINUTE } }),
		);
		expect(outcome).toEqual({ kind: "changed" });
		expect(refreshReply(outcome)).toContain("바뀌");
		expect(bodies(monitor.id)).toEqual([]);
		expect(row(monitor.id).lastScriptState).toBeNull();
		await nextCheck();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nnew"]);
	});

	test("a monitor removed while the script ran is unavailable, not an error", async () => {
		const { outcome } = await refreshWhile((m) => rig.store.monitors.removeMonitor(m.id));
		expect(outcome).toEqual({ kind: "unavailable" });
	});

	test("a freeze that starts while the script ran records nothing", async () => {
		const scheduler = rig.makeScheduler({ frozen: () => readFreeze(rig.dir) });
		const monitor = scriptMonitor(rig.writeScript("frozen.sh", "#!/bin/sh\necho old\n"));
		const pending = scheduler.refresh(monitor.id);
		writeFreeze(rig.dir, { by: "cli", now: rig.clock.now() });
		expect(await pending).toEqual({ kind: "frozen" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		expect(row(monitor.id).lastScriptState).toBeNull();
	});

	test("an edit that leaves the trigger alone keeps the result", async () => {
		const { monitor, outcome } = await refreshWhile((m) => edit(m, { instruction: "y" }));
		expect(outcome).toEqual({ kind: "started" });
		expect(bodies(monitor.id)).toEqual(["⏰ board\nold"]);
	});
});

describe("monitors test follows the scheduled check's rules", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-monitors-test-rules-");
		mkdirSync(join(home.dir, "scripts"));
	});
	afterEach(() => home.remove());

	const cli = (...args: string[]) => runCliCapture(home.dir, ["monitors", ...args]);
	const ledgerRead = <T>(read: (ledger: MonitorLedger) => T): T => {
		const ledger = openMonitorLedger(join(home.dir, "jabbu.db"));
		try {
			return read(ledger);
		} finally {
			ledger.close();
		}
	};
	const stored = () => ledgerRead((ledger) => ledger.getMonitor("watch") as MonitorRow);
	async function add(body: string, extra: Record<string, unknown> = {}): Promise<void> {
		const script = writeExecScript(join(home.dir, "scripts"), "watch.sh", body);
		const spec = {
			name: "watch",
			trigger: { kind: "script", command: [script], intervalMs: MINUTE },
			instruction: "i",
			...extra,
		};
		expect((await cli("add", "--json", JSON.stringify(spec))).code).toBe(0);
	}

	test("a met check records its state and hash and ends the error streak; an unmet one re-arms the edge", async () => {
		await add("#!/bin/sh\necho hot\n");
		ledgerRead((ledger) => ledger.recordCheckError(stored().id, "timed out"));
		expect((await cli("test", "watch")).code).toBe(0);
		expect(stored()).toMatchObject({ lastScriptState: "met", checkErrorStreak: 0 });
		expect(stored().lastOutputHash).toBeString();

		writeExecScript(join(home.dir, "scripts"), "watch.sh", "#!/bin/sh\nexit 2\n");
		const unmet = await cli("test", "watch");
		expect(unmet.code).toBe(1);
		expect(JSON.parse(unmet.stdout)).toMatchObject({ fired: false, exitCode: 2 });
		expect(stored()).toMatchObject({ lastScriptState: "unmet", lastOutputHash: null });
	});

	test("while frozen the daemon skips the event, so the edge stays armed", async () => {
		await add("#!/bin/sh\necho hot\n");
		writeFreeze(home.dir, { by: "cli", now: Date.now() });
		expect(JSON.parse((await cli("test", "watch")).stdout)).toMatchObject({ fired: true, frozen: true });
		expect(stored().lastScriptState).toBeNull();
	});

	test("a monitor that was already off is still fired by hand", async () => {
		await add("#!/bin/sh\necho hot\n", { enabled: false });
		expect(JSON.parse((await cli("test", "watch")).stdout)).toMatchObject({ fired: true });
	});

	/** Runs `monitors test` with a script that stops until the test changed the monitor (two fifos, no timing). */
	async function testWhile(change: () => void) {
		const started = join(home.dir, "started");
		const go = join(home.dir, "go");
		if (!existsSync(go)) {
			expect(Bun.spawnSync(["mkfifo", started, go]).exitCode).toBe(0);
			await add(`#!/bin/sh\necho 1 > ${started}\nread x < ${go}\necho old\n`);
		}
		const pending = cli("test", "watch");
		expect(await Bun.spawn(["cat", started]).exited).toBe(0);
		change();
		expect(await Bun.spawn(["sh", "-c", `echo 1 > ${go}`]).exited).toBe(0);
		return pending;
	}

	test("a freeze that starts or ends while the script ran is judged as it is when the event is made", async () => {
		const started = await testWhile(() => writeFreeze(home.dir, { by: "cli", now: Date.now() }));
		expect(JSON.parse(started.stdout)).toMatchObject({ fired: true, frozen: true });
		expect(stored().lastScriptState).toBeNull();

		const lifted = await testWhile(() => clearFreeze(home.dir, Date.now()));
		expect(JSON.parse(lifted.stdout)).not.toHaveProperty("frozen");
		expect(stored().lastScriptState).toBe("met");
	});

	test.each([
		["turned off", { enabled: false }],
		["given another trigger", { trigger: { kind: "at" as const, at: "2099-01-01T00:00:00.000Z" } }],
	])("a monitor %s while its script ran drops the result", async (_name, patch) => {
		const fired = await testWhile(() =>
			ledgerRead((ledger) => ledger.updateMonitor(stored().id, { ...specOfRow(stored()), ...patch })),
		);
		expect(fired.code).toBe(1);
		expect(JSON.parse(fired.stdout)).toEqual({ fired: false, dropped: "monitor_changed" });
		expect(ledgerRead((ledger) => ledger.listEvents())).toEqual([]);
		expect(stored().lastScriptState).toBeNull();
	});
});

describe("a one-shot behind a full queue", () => {
	const DUE = T0 + MINUTE;
	const oneShot = (overlap: "queue" | "skip" = "queue") =>
		rig.store.monitors.addMonitor({
			name: "once",
			trigger: { kind: "at", at: new Date(DUE).toISOString() },
			instruction: "do it",
			overlap,
			enabled: true,
		});
	const fill = (id: string, count = MONITOR_BACKLOG_MAX) => {
		for (let i = 0; i < count; i++) rig.store.monitors.admitManual(id, `p${i}`);
	};
	const drain = (id: string, count = MONITOR_BACKLOG_MAX) => {
		const owed = rig.store.monitors.listEvents({ monitorId: id }).filter((event) => event.stage === "admitted");
		for (const event of owed.slice(0, count)) rig.store.monitors.skipEvent(event.eventId, "drained");
	};
	const dueSlots = (id: string) => rig.store.monitors.listSlots(id).filter((slot) => slot.slotAt === DUE);
	const dueEvents = (id: string) =>
		rig.store.monitors.listEvents({ monitorId: id }).filter((event) => event.slotAt === DUE);
	const holds = () => logged("event=monitor_at_held_backlog");

	test("waits unspent for more than a day and across a restart, logs the wait once, then fires exactly once", async () => {
		const monitor = oneShot();
		fill(monitor.id);
		rig.clock.advance(MINUTE);
		const held = await rig.scheduler.tick();
		expect([held.claimed, held.skippedOverlap]).toEqual([0, 1]);
		expect(dueSlots(monitor.id)).toEqual([]);
		expect(row(monitor.id).enabled).toBe(true);

		await nextCheck();
		rig.clock.advance(30 * HOUR);
		rig.makeScheduler();
		await rig.tick();
		expect(dueSlots(monitor.id)).toEqual([]);
		expect(row(monitor.id).enabled).toBe(true);
		expect(holds()).toHaveLength(1);

		drain(monitor.id, 1);
		await rig.tick();
		expect(dueEvents(monitor.id).map((event) => event.stage)).toEqual(["admitted"]);
		expect(row(monitor.id).enabled).toBe(false);
		await nextCheck();
		expect(dueEvents(monitor.id)).toHaveLength(1);
	});

	test("still fires when the queue emptied while the daemon was down past the catch-up age", async () => {
		const monitor = oneShot();
		fill(monitor.id);
		rig.clock.advance(MINUTE);
		await rig.tick();
		drain(monitor.id);
		rig.clock.advance(30 * HOUR);
		rig.makeScheduler();
		await rig.tick();
		expect(dueSlots(monitor.id)).toEqual([{ slotAt: DUE, state: "claimed", reason: null }]);
		expect(dueEvents(monitor.id).map((event) => event.stage)).toEqual(["admitted"]);
	});

	test("one short of the limit it joins the queue at once, as before", async () => {
		const monitor = oneShot();
		fill(monitor.id, MONITOR_BACKLOG_MAX - 1);
		rig.clock.advance(MINUTE);
		expect((await rig.scheduler.tick()).claimed).toBe(1);
		expect(dueEvents(monitor.id).map((event) => event.stage)).toEqual(["admitted"]);
		expect(row(monitor.id).enabled).toBe(false);
		expect(holds()).toEqual([]);
	});

	test.each(["queue", "skip"] as const)(
		"a %s queue that fills right before the claim does not spend it",
		async (overlap) => {
			const monitor = oneShot(overlap);
			const ledger = rig.store.monitors;
			const claimSlot = ledger.claimSlot.bind(ledger);
			ledger.claimSlot = (input) => {
				if (input.manual !== true) fill(monitor.id);
				return claimSlot(input);
			};
			// Past the due time: a manual fire takes the slot of the clock's own millisecond.
			rig.clock.advance(MINUTE + 1);
			await rig.tick();
			ledger.claimSlot = claimSlot;
			expect(dueSlots(monitor.id)).toEqual([]);
			expect(row(monitor.id).enabled).toBe(true);
			drain(monitor.id);
			await rig.tick();
			expect(dueEvents(monitor.id).map((event) => event.stage)).toEqual(["admitted"]);
			expect(row(monitor.id).enabled).toBe(false);
		},
	);

	test("a new time ends the wait: the old wait does not excuse the new time's age", async () => {
		const monitor = oneShot();
		fill(monitor.id);
		rig.clock.advance(MINUTE);
		await rig.tick();
		drain(monitor.id);
		const later = DUE + HOUR;
		const trigger = { kind: "at" as const, at: new Date(later).toISOString() };
		rig.store.monitors.updateMonitor(monitor.id, { ...specOfRow(row(monitor.id)), trigger });
		rig.clock.advance(30 * HOUR);
		await rig.tick();
		expect(rig.store.monitors.listSlots(monitor.id).filter((slot) => slot.slotAt === later)).toEqual([
			{ slotAt: later, state: "skipped", reason: "catchup_age" },
		]);
	});

	test("a recurring monitor's fire past the limit is still skipped", () => {
		const { script } = fileScript("many");
		const monitor = scriptMonitor(script, { fire: "every" });
		fill(monitor.id);
		expect(rig.store.monitors.claimSlot({ monitorId: monitor.id, slotAt: DUE }).status).toBe("skipped_overlap");
	});

	test("the monitors_stalled gate counts the wait as on purpose", () => {
		const monitor = oneShot();
		fill(monitor.id, MONITOR_BACKLOG_MAX - 1);
		rig.clock.advance(2 * HOUR);
		expect(gate("monitors_stalled")).toMatchObject({ state: "open", detail: "overdue=1" });
		fill(monitor.id, 1);
		expect(gate("monitors_stalled")).toMatchObject({ state: "closed", detail: "overdue=0" });
	});
});

describe("a monitor turned back on", () => {
	/** A turn of the monitor that started and has not answered yet. */
	const startTurn = (id: string): number => {
		const { eventId } = rig.store.monitors.admitManual(id, "p");
		rig.store.monitors.markDispatched(eventId, `monitor:${id}:${eventId}:1`);
		return eventId;
	};
	/** The owner notice of that turn's terminal failure; `undefined` when the failure stays quiet. */
	const fail = (eventId: number) => rig.store.failMonitorEvent(eventId, "boom", { retry: false });
	beforeEach(() => rig.store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" })); // gitleaks:allow (fake snowflake)

	test("tells the owner about its first failure, even when a turn failed the same way while it was off", () => {
		const { script } = fileScript("again");
		const monitor = scriptMonitor(script);
		const { monitors } = rig.store;
		const running = startTurn(monitor.id);
		monitors.updateMonitor(monitor.id, { ...specOfRow(monitor), enabled: false });
		// The turn that was running when the monitor was turned off fails afterwards.
		expect(fail(running)).toBeDefined();
		monitors.updateMonitor(monitor.id, { ...specOfRow(monitor), enabled: true });
		rig.clock.advance(HOUR);
		expect(fail(startTurn(monitor.id))).toBeDefined();
	});

	test("an edit of a running monitor keeps the repeat silence", () => {
		const { script } = fileScript("quiet");
		const monitor = scriptMonitor(script);
		expect(fail(startTurn(monitor.id))).toBeDefined();
		rig.store.monitors.updateMonitor(monitor.id, { ...specOfRow(monitor), instruction: "y" });
		rig.clock.advance(HOUR);
		expect(fail(startTurn(monitor.id))).toBeUndefined();
	});
});

describe("a script monitor with nowhere to report to", () => {
	const routable = () => rig.store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
	const skippedSlots = (id: string) => rig.store.monitors.listSlots(id).filter((slot) => slot.reason === "unroutable");
	const events = (id: string) => rig.store.monitors.listEvents({ monitorId: id });

	test("skips its fires as unroutable with one warning, and posts only new ones once the owner has a home", async () => {
		const monitor = scriptMonitor(rig.writeScript("many.sh", "#!/bin/sh\necho hot\n"), {
			fire: "every",
			noChannel: true,
		});
		for (let i = 0; i < 3; i++) await nextCheck();
		expect(events(monitor.id)).toEqual([]);
		expect(skippedSlots(monitor.id)).toHaveLength(3);
		expect(row(monitor.id).lastScriptState).toBe("met");
		expect(row(monitor.id).lastOutputHash).toBeString();
		expect(logged("reason=unroutable")).toHaveLength(1);

		routable();
		await rig.tick();
		expect(bodies(monitor.id)).toEqual([]);
		await nextCheck();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nhot"]);
	});

	test("with a channel of its own it fires without an owner home", async () => {
		const monitor = scriptMonitor(rig.writeScript("own.sh", "#!/bin/sh\necho hot\n"));
		await nextCheck();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nhot"]);
	});

	test("a `once` monitor keeps its one fire waiting for a destination", async () => {
		const monitor = scriptMonitor(rig.writeScript("once.sh", "#!/bin/sh\necho hot\n"), {
			once: true,
			noChannel: true,
		});
		for (let i = 0; i < 3; i++) await nextCheck();
		expect(events(monitor.id).map((event) => event.stage)).toEqual(["admitted"]);
		routable();
		await rig.tick();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nhot"]);
	});
});

describe("origin_silent after a freeze", () => {
	/** An autonomous row that waited through a freeze lifted at `T0 + 20m`; `mono` ms really passed since, the wall clock shows `wall`. */
	function gateAfterThaw(mono: number, wall: number) {
		const { store, clock, dir } = rig;
		store.ensureOrigin("discord/ch/1", "s");
		store.recordInbound({
			originKey: "discord/ch/1",
			platformMessageId: "lane:x:run:1",
			textRef: "t",
			threadRef: "1:1",
		});
		clock.advance(20 * MINUTE);
		writeFileSync(join(dir, "unfrozen-at"), `${new Date(clock.now()).toISOString()}\n`, { mode: 0o600 });
		const guardedNow = clock.now() + mono;
		clock.advance(wall);
		return gate("origin_silent", guardedNow);
	}

	test("a forward wall-clock jump does not end the grace of rows the freeze held", () => {
		expect(gateAfterThaw(1_000, 2 * HOUR)?.state).toBe("closed");
	});

	test("the grace still ends once its time really passed", () => {
		expect(gateAfterThaw(HOUR, HOUR)?.state).toBe("open");
	});
});
