import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { EditMessageArgs } from "../src/discord/transport";
import { classifyLaneCompletion, type IntegrityRefusal } from "../src/lanes/integrity";
import { createLogger } from "../src/log";
import { type ClaimResult, MONITOR_INCIDENT_REPEAT_MS } from "../src/monitors/ledger";
import { MonitorScheduler } from "../src/monitors/scheduler";
import { isWakeGateOff, runScript } from "../src/monitors/script";
import { type MonitorSpec, parseMonitorSpec } from "../src/monitors/spec";
import { clearSecretIndex, indexSecretValue, REDACTED, redact } from "../src/redact";
import {
	extractProposals,
	MAX_PROPOSALS,
	readSessionDigest,
	renderSkillFile,
	type SkillProposal,
	savePendingProposals,
} from "../src/review/skills";
import {
	APPROVAL_ACTION_PREFIX,
	ApprovalBroker,
	type ApprovalStore,
	type ApprovalTimers,
	approvalActionId,
	parseApprovalActionId,
} from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { normalizeIncidentError } from "../src/store/incidents";
import { ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { writeExecScript } from "./helpers/write-exec-script";

describe("monitors-approvals.adversarial", () => {
	const tempDir = useTempDirs();

	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
	const MINUTE = 60_000;

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let scheduler: MonitorScheduler;

	const scriptsRoot = () => join(dir, "scripts");
	const dbPath = () => join(dir, "jabbu.db");
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");

	beforeEach(() => {
		dir = tempDir("jabbu-adv-monapp-");
		mkdirSync(scriptsRoot());
		mkdirSync(join(dir, "workspace"));
		clock = new FakeClock(T0);
		const log = createLogger({ sink: () => undefined, clock, redact });
		store = openStore({ timezone: "Asia/Seoul", path: dbPath(), clock, redact });
		// The router only has to accept the hand-off: events stay `dispatched`, so stages show what the ledger decided.
		scheduler = new MonitorScheduler({
			store,
			router: { route: async () => {}, newEpochIfIdle: async () => false },
			clock,
			log,
			scriptsRoot: scriptsRoot(),
			workspaceDir: join(dir, "workspace"),
			homeDir: dir,
		});
		scheduler.start();
	});

	afterEach(async () => {
		await scheduler.idle();
		store.close();
	});

	const writeScript = (name: string, body: string): string => writeExecScript(scriptsRoot(), name, body);

	/** A read-only second connection: the Store keeps its handle private. */
	function rawQuery<T>(sql: string, ...params: string[]): T[] {
		const db = new Database(dbPath(), { readonly: true });
		try {
			return db.query(sql).all(...params) as T[];
		} finally {
			db.close();
		}
	}

	const approvalStatus = (id: string): string | undefined =>
		rawQuery<{ status: string }>("SELECT status FROM approvals WHERE approval_id = ?", id)[0]?.status;

	type ScriptTriggerOverrides = { fire?: "edge" | "every"; once?: boolean; suppressUnchanged?: boolean };

	/** A ledger-level script monitor spec (never executed; `recordScriptCheck` is fed by hand). */
	const scriptSpec = (name: string, trigger: ScriptTriggerOverrides = {}): MonitorSpec => ({
		name,
		trigger: { kind: "script", command: ["/bin/true"], intervalMs: MINUTE, fire: "every", once: false, ...trigger },
		instruction: "x",
		overlap: "queue",
		enabled: true,
	});

	const checkStatus = (r: ClaimResult | undefined): string => (r === undefined ? "none" : r.status);

	// ---------------------------------------------------------------------------------------------------------------
	// suppressUnchanged
	// ---------------------------------------------------------------------------------------------------------------

	describe("suppressUnchanged (script end to end)", () => {
		const outFile = () => join(dir, "out.txt");
		const emit = (text: string) => writeFileSync(outFile(), text);
		const addEmitter = (trigger: ScriptTriggerOverrides = {}) => {
			const script = writeScript("emit.sh", '#!/bin/sh\ncat "$1"\n');
			return store.monitors.addMonitor(
				parseMonitorSpec(
					{
						name: "emitter",
						trigger: {
							kind: "script",
							command: [script, outFile()],
							intervalMs: MINUTE,
							fire: "every",
							suppressUnchanged: true,
							...trigger,
						},
						instruction: "report",
					},
					{ scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" },
				),
			);
		};
		async function interval() {
			clock.advance(MINUTE);
			await scheduler.tick();
			await scheduler.idle();
		}
		const skipped = () => store.monitors.listEvents().map((event) => event.stage === "skipped");

		test("whitespace inside the output changes the hash; only edge whitespace (trimmed by the runner) does not", async () => {
			addEmitter();
			emit("a  b");
			await interval();
			emit("a b");
			await interval();
			emit("a b\n\n\n");
			await interval();
			emit("   a b");
			await interval();
			// Inner-space difference is a different output (no normalization): the 2nd one fires. Edge whitespace is trimmed
			// by runScript, so the 3rd and 4th are the same output as the 2nd.
			expect(skipped()).toEqual([false, false, true, true]);
			const last = store.monitors.listEvents().at(-1);
			expect(last?.payload?.startsWith(`no_change:${sha("a b").slice(0, 8)}`)).toBe(true);
		});

		test("every + suppress: repeated output is skipped, a change refreshes the hash, and A,B,A fires the second A", async () => {
			const monitor = addEmitter();
			emit("A");
			await interval();
			await interval();
			await interval();
			expect(skipped()).toEqual([false, true, true]);
			emit("B");
			await interval();
			expect(store.monitors.getMonitor(monitor.id)?.lastOutputHash).toBe(sha("B"));
			emit("A");
			await interval();
			// Only the immediately previous met output is compared.
			expect(skipped()).toEqual([false, true, true, false, false]);
			expect(store.monitors.getMonitor(monitor.id)?.lastOutputHash).toBe(sha("A"));
		});

		test("a wake_gate line suppresses the agent but still records the hash and the met state", async () => {
			const monitor = addEmitter();
			const gated = 'alert\n{"wakeAgent": false}';
			emit(gated);
			await interval();
			const [event] = store.monitors.listEvents();
			expect(event?.stage).toBe("skipped");
			expect(event?.payload?.startsWith("wake_gate\n")).toBe(true);
			const row = store.monitors.getMonitor(monitor.id);
			expect(row?.lastScriptState).toBe("met");
			expect(row?.lastOutputHash).toBe(sha(gated));
			// wakeAgent:true on the same last line position does wake the agent.
			emit('alert\n{"wakeAgent": true}');
			await interval();
			expect(skipped()).toEqual([true, false]);
		});

		test("DEFECT: output that differs only after the 8000-char cap is hashed as unchanged and the change is swallowed", async () => {
			const script = writeScript("long.sh", "#!/bin/sh\nhead -c 8100 /dev/zero | tr '\\0' x\necho\ncat \"$1\"\n");
			store.monitors.addMonitor(
				parseMonitorSpec(
					{
						name: "long",
						trigger: {
							kind: "script",
							command: [script, outFile()],
							intervalMs: MINUTE,
							fire: "every",
							suppressUnchanged: true,
						},
						instruction: "report",
					},
					{ scriptsRoot: scriptsRoot(), defaultTimezone: "Asia/Seoul" },
				),
			);
			emit("version-1");
			await interval();
			emit("version-2");
			await interval();
			// The real change (version-1 -> version-2) sits past the cap, so the second check must still wake the agent.
			expect(skipped()).toEqual([false, false]);
		});

		test('DEFECT: a {"wakeAgent": false} last line is lost when the output exceeds the 8000-char cap', async () => {
			const script = writeScript(
				"biglog.sh",
				"#!/bin/sh\nhead -c 9000 /dev/zero | tr '\\0' x\necho\necho '{\"wakeAgent\": false}'\n",
			);
			const result = await runScript([script], { scriptsRoot: scriptsRoot(), cwd: dir });
			expect(result.fired).toBe(true);
			expect(isWakeGateOff(result.stdout)).toBe(true);
		});
	});

	describe("suppressUnchanged (ledger)", () => {
		test("once + suppress: the first fire consumes the once; the re-armed monitor must fire even with identical output", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("once-suppress", { once: true, suppressUnchanged: true }));
			const first = ledger.recordScriptCheck({
				monitorId: monitor.id,
				ranTrigger: monitor.trigger,
				outcome: "met",
				slotAt: 1_000,
				hash: "HASH-A",
			});
			expect(checkStatus(first)).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(false);
			// "re-enabling re-arms" a one-shot (updateMonitor resets the cursor and the observed state)...
			ledger.updateMonitor(monitor.id, {
				...scriptSpec("once-suppress", { once: true, suppressUnchanged: true }),
				enabled: true,
			});
			const second = ledger.recordScriptCheck({
				monitorId: monitor.id,
				ranTrigger: monitor.trigger,
				outcome: "met",
				slotAt: 2_000,
				hash: "HASH-A",
			});
			// ...but the stale last_output_hash survives, so the re-armed fire is silently turned into a `no_change` skip
			// and the one-shot burns itself without ever waking the agent.
			expect(checkStatus(second)).toBe("admitted");
		});

		test("changing the script command resets the edge state but must also drop the stale output hash", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("cmd-change", { suppressUnchanged: true }));
			ledger.recordScriptCheck({
				monitorId: monitor.id,
				ranTrigger: monitor.trigger,
				outcome: "met",
				slotAt: 1_000,
				hash: "HASH-A",
			});
			ledger.updateMonitor(monitor.id, {
				...scriptSpec("cmd-change", { suppressUnchanged: true }),
				trigger: {
					kind: "script",
					command: ["/bin/false"],
					intervalMs: MINUTE,
					fire: "every",
					once: false,
					suppressUnchanged: true,
				},
			});
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			const next = ledger.recordScriptCheck({
				monitorId: monitor.id,
				ranTrigger: ledger.getMonitor(monitor.id)?.trigger ?? monitor.trigger,
				outcome: "met",
				slotAt: 2_000,
				hash: "HASH-A",
			});
			expect(checkStatus(next)).toBe("admitted");
		});

		test("a check that ran under the old command is dropped once the command has changed", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("stale-check", { suppressUnchanged: true }));
			ledger.updateMonitor(monitor.id, {
				...scriptSpec("stale-check", { suppressUnchanged: true }),
				trigger: {
					kind: "script",
					command: ["/bin/false"],
					intervalMs: MINUTE,
					fire: "every",
					once: false,
					suppressUnchanged: true,
				},
			});
			const stale = ledger.recordScriptCheck({
				monitorId: monitor.id,
				ranTrigger: monitor.trigger,
				outcome: "met",
				slotAt: 1_000,
				hash: "HASH-A",
			});
			expect(stale).toBeUndefined();
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			expect(ledger.listEvents()).toHaveLength(0);
		});

		test("an error check leaves the hash alone; a different output after it fires and replaces the hash", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("err-hash", { suppressUnchanged: true }));
			const check = (outcome: "met" | "unmet" | "error", slotAt: number, hash?: string) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome,
					slotAt,
					...(hash === undefined ? {} : { hash }),
				});
			expect(checkStatus(check("met", 1, "H1"))).toBe("admitted");
			expect(check("error", 2)).toBeUndefined();
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("H1");
			expect(checkStatus(check("met", 3, "H1"))).toBe("skipped_overlap");
			expect(checkStatus(check("met", 4, "H2"))).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("H2");
			// A met check without a hash never suppresses and never erases the stored hash.
			expect(checkStatus(check("met", 5))).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("H2");
		});

		test("[regression] edge monitor that recovers (unmet) and trips again with identical output fires again", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("edge-recur", { fire: "edge", suppressUnchanged: true }));
			const check = (outcome: "met" | "unmet", slotAt: number) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome,
					slotAt,
					hash: "HASH-DISK-91",
				});
			expect(checkStatus(check("met", 1))).toBe("admitted");
			expect(check("unmet", 2)).toBeUndefined();
			// An unmet check re-arms the monitor and forgets the stored hash, so the recurrence after recovery fires.
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBeNull();
			expect(checkStatus(check("met", 3))).toBe("admitted");
		});

		test("a changed output skipped by overlap is not marked seen: the same output on the next check fires", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor({
				...scriptSpec("overlap-hash", { suppressUnchanged: true }),
				overlap: "skip",
			});
			const check = (slotAt: number, hash: string) =>
				ledger.recordScriptCheck({ monitorId: monitor.id, ranTrigger: monitor.trigger, outcome: "met", slotAt, hash });
			const first = check(1, "H1");
			expect(checkStatus(first)).toBe("admitted");
			// H2 arrives while H1's run still owes an answer: skipped by overlap, never shown to the agent.
			expect(checkStatus(check(2, "H2"))).toBe("skipped_overlap");
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("H1");
			if (first?.status !== "admitted") throw new Error("first check was not admitted");
			ledger.markDispatched(first.event.eventId, "in-1");
			ledger.settleAnswered(first.event.eventId, "NO_REPORT");
			expect(checkStatus(check(3, "H2"))).toBe("admitted");
		});

		test("a wake-gated met check does not consume the edge: the next waking met check fires", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("wake-gate-edge", { fire: "edge" }));
			const check = (slotAt: number, suppressReason?: string) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome: "met",
					slotAt,
					hash: "HASH-GATED",
					...(suppressReason === undefined ? {} : { suppressReason }),
				});
			// The gate suppresses this check: the edge stays armed and the output is not marked seen.
			expect(checkStatus(check(1, "wake_gate"))).toBe("skipped_overlap");
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBeNull();
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(true);
			// The same condition with the gate open fires without an intervening unmet.
			expect(checkStatus(check(2))).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBe("met");
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("HASH-GATED");
		});

		test("a wake-gated met check does not spend a one-shot: it stays enabled and fires once the gate opens", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("wake-gate-once", { fire: "edge", once: true }));
			const check = (slotAt: number, suppressReason?: string) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome: "met",
					slotAt,
					hash: "HASH-GATED",
					...(suppressReason === undefined ? {} : { suppressReason }),
				});
			expect(checkStatus(check(1, "wake_gate"))).toBe("skipped_overlap");
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(true);
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			expect(checkStatus(check(2))).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(false);
		});

		test("a wake-gated met check does not spend a one-shot with fire every either", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("wake-gate-once-every", { fire: "every", once: true }));
			const check = (slotAt: number, suppressReason?: string) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome: "met",
					slotAt,
					hash: "HASH-GATED",
					...(suppressReason === undefined ? {} : { suppressReason }),
				});
			expect(checkStatus(check(1, "wake_gate"))).toBe("skipped_overlap");
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(true);
			// For `every` the gated check still records the met state and hash (pinned by the wake-gate test above);
			// only the one-shot is not spent.
			expect(ledger.getMonitor(monitor.id)?.lastScriptState).toBe("met");
			expect(ledger.getMonitor(monitor.id)?.lastOutputHash).toBe("HASH-GATED");
			expect(checkStatus(check(2))).toBe("admitted");
			expect(ledger.getMonitor(monitor.id)?.enabled).toBe(false);
		});

		test("every + suppress without the flag set never suppresses identical output", () => {
			const ledger = store.monitors;
			const monitor = ledger.addMonitor(scriptSpec("no-flag", { suppressUnchanged: false }));
			const check = (slotAt: number) =>
				ledger.recordScriptCheck({
					monitorId: monitor.id,
					ranTrigger: monitor.trigger,
					outcome: "met",
					slotAt,
					hash: "H",
				});
			expect([checkStatus(check(1)), checkStatus(check(2)), checkStatus(check(3))]).toEqual([
				"admitted",
				"admitted",
				"admitted",
			]);
		});
	});

	// ---------------------------------------------------------------------------------------------------------------
	// wake gate
	// ---------------------------------------------------------------------------------------------------------------

	describe("isWakeGateOff", () => {
		const gate = '{"wakeAgent": false}';
		test.each([
			["plain last line", `report\n${gate}`, true],
			["only line", gate, true],
			["compact JSON", '{"wakeAgent":false}', true],
			["leading BOM (String.trim strips U+FEFF)", `report\n\uFEFF${gate}`, true],
			["leading spaces and tabs", `report\n \t ${gate}`, true],
			["CRLF line endings", `report\r\n${gate}\r\n`, true],
			["trailing blank lines", `report\n${gate}\n\n\n  \n`, true],
			["NBSP padding", `\u00A0${gate}\u00A0`, true],
			["extra keys are fine", '{"wakeAgent": false, "reason": "quiet"}', true],
			["empty stdout", "", false],
			["whitespace only", " \n\t\n", false],
			["gate is not the last non-empty line", `${gate}\nmore output`, false],
			["wakeAgent true", '{"wakeAgent": true}', false],
			["string false", '{"wakeAgent": "false"}', false],
			["number 0", '{"wakeAgent": 0}', false],
			["null value", '{"wakeAgent": null}', false],
			["nested object", '{"result": {"wakeAgent": false}}', false],
			["array wrapper", '[{"wakeAgent": false}]', false],
			["JSON null", "null", false],
			["bare number", "5", false],
			["invalid JSON (single quotes)", "{'wakeAgent': false}", false],
			["invalid JSON (trailing comma)", '{"wakeAgent": false,}', false],
			["prose before the JSON on the same line", `status ${gate}`, false],
			["zero-width space before the JSON", `\u200B${gate}`, false],
			["pretty-printed multi-line JSON ends with a brace line", '{\n  "wakeAgent": false\n}', false],
			["duplicate keys: the last one wins", '{"wakeAgent": false, "wakeAgent": true}', false],
			["Korean prose line", "정상입니다 — 알릴 것 없음", false],
		])("%s", (_name, stdout, expected) => {
			expect(isWakeGateOff(stdout)).toBe(expected);
		});
	});

	// ---------------------------------------------------------------------------------------------------------------
	// [SILENT] / NO_REPORT
	// ---------------------------------------------------------------------------------------------------------------

	describe("answer markers: NO_REPORT and [SILENT]", () => {
		/** Runs one manual event to `settleAnswered` and returns whether it would be reported. */
		function settle(answer: string): { report: boolean; stage: string } {
			const ledger = store.monitors;
			const monitor =
				ledger.getMonitor("answers") ??
				ledger.addMonitor({
					...scriptSpec("answers"),
					trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
				});
			const event = ledger.admitManual(monitor.id);
			expect(ledger.markDispatched(event.eventId, `monitor:${monitor.id}:${event.eventId}:1`)).toBe(true);
			const settled = ledger.settleAnswered(event.eventId, answer);
			if (settled === undefined) throw new Error("settleAnswered returned undefined");
			return { report: settled.report, stage: settled.event.stage };
		}

		test.each([
			["bare NO_REPORT", "NO_REPORT"],
			["bare [SILENT]", "[SILENT]"],
			["surrounding spaces and newlines", "  \n[SILENT]\n  "],
			["CRLF", "[SILENT]\r\n"],
			["NO_REPORT padded", "\n\tNO_REPORT \n"],
		])("whole-response marker stays silent: %s", (_name, answer) => {
			expect(settle(answer)).toEqual({ report: false, stage: "no_report" });
		});

		test.each([
			["lower-case [silent]", "[silent]"],
			["bracketless SILENT", "SILENT"],
			["marker plus a period", "[SILENT]."],
			["no_report lower-case", "no_report"],
			["marker only in the middle of the body", "alpha\n[SILENT]\nomega"],
			["marker embedded in a sentence", "표식 [SILENT] 는 이렇게 씁니다"],
		])("non-marker text is still reported: %s", (_name, answer) => {
			expect(settle(answer)).toEqual({ report: true, stage: "authored" });
		});

		test("DEFECT: first line [SILENT] with a body is documented (and prompted) as silent, but is delivered with the literal marker", () => {
			// buildMonitorPrompt tells the agent: "전달을 조용히 생략하고 기록만 남기려면 첫 줄을 [SILENT]로 하세요", and the
			// SILENT doc comment says entire-response / first-line / last-line. settleAnswered only checks the whole text.
			expect(settle("[SILENT]\n기록용: 디스크 91%, 임계 미만이라 알리지 않음").report).toBe(false);
		});

		test("DEFECT: last line [SILENT] after a body is documented as silent, but is delivered", () => {
			expect(settle("점검 결과 이상 없음\n[SILENT]").report).toBe(false);
		});

		test("DEFECT: NO_REPORT and [SILENT] together (two lines) are not silent", () => {
			expect(settle("NO_REPORT\n[SILENT]").report).toBe(false);
		});
	});

	// ---------------------------------------------------------------------------------------------------------------
	// incidents
	// ---------------------------------------------------------------------------------------------------------------

	describe("recordMonitorIncident", () => {
		const REPEAT = MONITOR_INCIDENT_REPEAT_MS;

		test("window boundary: exactly repeatMs re-alerts, one ms earlier stays quiet; the re-alert restarts the window", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("mA", "boom", 10_000)).toEqual({ notify: true, count: 1 });
			expect(incidents.recordMonitorIncident("mA", "boom", 10_000 + REPEAT - 1)).toEqual({ notify: false, count: 2 });
			// A quiet repeat does not refresh alerted_at: the window is still anchored at 10_000.
			expect(incidents.recordMonitorIncident("mA", "boom", 10_000 + REPEAT)).toEqual({ notify: true, count: 3 });
			expect(incidents.recordMonitorIncident("mA", "boom", 10_000 + REPEAT + 1)).toEqual({ notify: false, count: 4 });
			expect(incidents.recordMonitorIncident("mA", "boom", 10_000 + 2 * REPEAT)).toEqual({ notify: true, count: 5 });
		});

		test("repeatMs = 0 alerts every time; a backwards clock stays quiet instead of throwing", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("mZ", "x", 5_000, 0).notify).toBe(true);
			expect(incidents.recordMonitorIncident("mZ", "x", 5_000, 0).notify).toBe(true);
			expect(incidents.recordMonitorIncident("mZ", "x", 5_001, 0).notify).toBe(true);
			const back = incidents.recordMonitorIncident("mZ", "x", 1_000, REPEAT);
			expect(back.notify).toBe(false);
			expect(back.count).toBe(4);
		});

		test("the same error on another monitor is a separate incident, and resolving one leaves the other open", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("m1", "connection refused", 1_000)).toEqual({ notify: true, count: 1 });
			expect(incidents.recordMonitorIncident("m2", "connection refused", 1_100)).toEqual({ notify: true, count: 1 });
			expect(incidents.recordMonitorIncident("m1", "connection refused", 1_200).notify).toBe(false);
			incidents.resolveMonitorIncidents("m1");
			expect(incidents.recordMonitorIncident("m2", "connection refused", 1_300)).toEqual({ notify: false, count: 2 });
			expect(incidents.recordMonitorIncident("m1", "connection refused", 1_400)).toEqual({ notify: true, count: 1 });
		});

		test("a different error on the same monitor is its own incident and is not resolved-by-proxy", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("m1", "ENOENT script", 1_000).notify).toBe(true);
			expect(incidents.recordMonitorIncident("m1", "EACCES script", 1_001).notify).toBe(true);
			expect(incidents.recordMonitorIncident("m1", "ENOENT script", 1_002).notify).toBe(false);
		});

		test("resolved then recurrence inside the window alerts loudly with the count reset; resolving nothing is harmless", () => {
			const incidents = store.monitors;
			incidents.resolveMonitorIncidents("never-seen");
			expect(incidents.recordMonitorIncident("m1", "oops", 1_000).notify).toBe(true);
			expect(incidents.recordMonitorIncident("m1", "oops", 2_000).count).toBe(2);
			incidents.resolveMonitorIncidents("m1");
			incidents.resolveMonitorIncidents("m1");
			expect(incidents.recordMonitorIncident("m1", "oops", 3_000)).toEqual({ notify: true, count: 1 });
			expect(incidents.recordMonitorIncident("m1", "oops", 3_001)).toEqual({ notify: false, count: 2 });
		});

		test.each([
			["603s vs 611s", "timeout after 603s", "timeout after 611s"],
			["Korean seconds", "시간 초과 603초", "시간 초과 611초"],
			["Korean minutes", "10분 동안 응답 없음", "20분 동안 응답 없음"],
			["Korean hours", "2시간 경과", "5시간 경과"],
			["decimal hours", "stalled 1.5h", "stalled 2.25h"],
			["milliseconds", "took 1200ms", "took 980ms"],
			["long ids", "run 8812345 failed", "run 9923456 failed"],
			["whitespace and the turn-failed prefix", "[turn failed]   timeout   after 603s", "timeout after 611s"],
		])("masking treats these as one incident: %s", (_name, a, b) => {
			expect(normalizeIncidentError(a)).toBe(normalizeIncidentError(b));
			const incidents = store.monitors;
			incidents.recordMonitorIncident("mmask", a, 1_000);
			expect(incidents.recordMonitorIncident("mmask", b, 2_000).notify).toBe(false);
		});

		test('masking gap: spelled-out English units ("90 seconds" vs "95 seconds") should share one incident', () => {
			// `\d+\s*(ms|초|분|시간|s\b|m\b|h\b)` needs the unit to end at a word boundary, so "seconds"/"minutes"/"hours"
			// are not masked and 2-digit numbers fall below the `\d{3,}` fallback.
			expect(normalizeIncidentError("timed out after 90 seconds")).toBe(
				normalizeIncidentError("timed out after 95 seconds"),
			);
		});

		test("[regression] 3-digit numbers keep distinct failures as separate incidents (HTTP 429 vs 503, exit 137 vs 139)", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("mhttp", "upstream HTTP 429", 1_000).notify).toBe(true);
			expect(incidents.recordMonitorIncident("mhttp", "upstream HTTP 503", 2_000).notify).toBe(true);
			expect(normalizeIncidentError("exit code 137")).not.toBe(normalizeIncidentError("exit code 139"));
		});

		test("[regression] the signature covers the whole text, so errors differing after 200 chars are separate incidents", () => {
			const prefix = "x".repeat(200);
			expect(store.monitors.recordMonitorIncident("mlong", `${prefix} cause: disk full`, 1_000).notify).toBe(true);
			expect(store.monitors.recordMonitorIncident("mlong", `${prefix} cause: permission denied`, 2_000).notify).toBe(
				true,
			);
		});

		test("[regression] turn-failure signs differing only in exit 137 vs 139 are separate alert incidents", () => {
			const first = store.recordAlertIncident("dispatch:k", "[turn failed] exit 137 (killed)", 1_000);
			const other = store.recordAlertIncident("dispatch:k", "[turn failed] exit 139 (killed)", 2_000);
			expect(first.notify).toBe(true);
			expect(other.notify).toBe(true);
			expect(store.recordAlertIncident("dispatch:k", "[turn failed] exit 139 (killed)", 3_000).notify).toBe(false);
		});

		test("empty and unicode-only errors do not break the signature", () => {
			const incidents = store.monitors;
			expect(incidents.recordMonitorIncident("mempty", "", 1_000)).toEqual({ notify: true, count: 1 });
			expect(incidents.recordMonitorIncident("mempty", "   \n\t ", 1_001)).toEqual({ notify: false, count: 2 });
			expect(incidents.recordMonitorIncident("mkr", "💥 모니터 실패 — 원인 불명", 1_000).notify).toBe(true);
			expect(incidents.recordMonitorIncident("mkr", "💥 모니터 실패 — 원인 불명", 1_001).notify).toBe(false);
		});

		test("removing a monitor must not leave its incident rows behind (no FK on monitor_incidents)", () => {
			const monitor = store.monitors.addMonitor(scriptSpec("incident-owner"));
			store.monitors.recordMonitorIncident(monitor.id, "boom", 1_000);
			expect(store.monitors.removeMonitor(monitor.id)).toBe(true);
			const rows = rawQuery<{ n: number }>(
				"SELECT COUNT(*) AS n FROM monitor_incidents WHERE monitor_id = ?",
				monitor.id,
			);
			expect(rows[0]?.n).toBe(0);
		});
	});

	// ---------------------------------------------------------------------------------------------------------------
	// approvals
	// ---------------------------------------------------------------------------------------------------------------

	/** Resolves `shown` when the buttons go up and `finalized` when a card update removes them. */
	class CardTransport extends FakeDiscordTransport {
		readonly shown = Promise.withResolvers<{ ts: string }>();
		readonly finalized = Promise.withResolvers<{ text: string }>();

		override async editMessage(args: EditMessageArgs): Promise<void> {
			await super.editMessage(args);
			if (hasButtons(args.components)) this.shown.resolve({ ts: args.messageId });
			else this.finalized.resolve({ text: args.content ?? "" });
		}
	}

	const quietLog = () => createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact });

	function makeBroker(
		transport: FakeDiscordTransport,
		timers: ApprovalTimers,
		now: () => number,
		approvalStore: ApprovalStore = store as unknown as ApprovalStore,
		timeoutMs?: number,
	): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: quietLog(),
			store: approvalStore,
			clock: { now },
			timers,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
	}

	const click = (decision: "approve" | "deny", ts: string, userId = OWNER, channel = OWNER_DM) => ({
		actionId: approvalActionId(decision, channel, ts),
		userId,
	});

	describe("durable approval rows (db)", () => {
		const APPROVAL_1 = `${OWNER_DM}:700000000000000001`;
		const APPROVAL_2 = `${OWNER_DM}:700000000000000002`;
		const APPROVAL_3 = `${OWNER_DM}:700000000000000003`;
		const APPROVAL_UNKNOWN = `${OWNER_DM}:700000000000000099`;
		const create = (id: string, expiresAt: number) =>
			store.createApproval({
				approvalId: id,
				channel: OWNER_DM,
				messageTs: id.split(":")[1] ?? id,
				summary: "s",
				createdAt: 1_000,
				expiresAt,
			});

		test("expires_at boundary: one ms before is not due, exactly now is due, and a second sweep finds nothing", () => {
			create(APPROVAL_1, 5_000);
			expect(store.expirePendingApprovals(4_999)).toEqual([]);
			expect(approvalStatus(APPROVAL_1)).toBe("pending");
			expect(store.expirePendingApprovals(5_000).map((row) => row.approvalId)).toEqual([APPROVAL_1]);
			expect(store.expirePendingApprovals(5_000)).toEqual([]);
			expect(approvalStatus(APPROVAL_1)).toBe("expired");
		});

		test("every terminal state is final: approve->deny, deny->approve, expired->approve, unknown id", () => {
			create(APPROVAL_1, 90_000);
			create(APPROVAL_2, 90_000);
			create(APPROVAL_3, 90_000);
			expect(store.decideApproval(APPROVAL_1, "approved", 2_000)).toBe(true);
			expect(store.decideApproval(APPROVAL_1, "denied", 2_001)).toBe(false);
			expect(approvalStatus(APPROVAL_1)).toBe("approved");
			expect(store.decideApproval(APPROVAL_2, "denied", 2_000)).toBe(true);
			expect(store.decideApproval(APPROVAL_2, "approved", 2_001)).toBe(false);
			expect(approvalStatus(APPROVAL_2)).toBe("denied");
			expect(store.expirePendingApprovals(1, false).map((row) => row.approvalId)).toEqual([APPROVAL_3]);
			expect(store.decideApproval(APPROVAL_3, "approved", 2_002)).toBe(false);
			expect(store.decideApproval(APPROVAL_UNKNOWN, "approved", 2_003)).toBe(false);
		});

		test("DEFECT (design): a row that is already due (now >= expires_at) but not yet swept can still be approved", () => {
			create(APPROVAL_1, 5_000);
			// expirePendingApprovals(5_000) would expire this row, so deciding "approved" at 5_000 must lose.
			expect(store.decideApproval(APPROVAL_1, "approved", 5_000)).toBe(false);
		});

		test("a forced sweep takes future rows and leaves decided rows alone", () => {
			create(APPROVAL_1, 9_000_000);
			create(APPROVAL_2, 9_000_000);
			store.decideApproval(APPROVAL_1, "approved", 2_000);
			expect(store.expirePendingApprovals(3_000, false).map((row) => row.approvalId)).toEqual([APPROVAL_2]);
			expect(approvalStatus(APPROVAL_1)).toBe("approved");
		});

		test("duplicate approval ids are rejected by the primary key instead of overwriting", () => {
			create(APPROVAL_1, 9_000);
			expect(() => create(APPROVAL_1, 99_000)).toThrow();
			expect(
				rawQuery<{ expires_at: number }>(`SELECT expires_at FROM approvals WHERE approval_id = '${APPROVAL_1}'`)[0]
					?.expires_at,
			).toBe(9_000);
		});
	});

	describe("approval action ids", () => {
		test("round trip", () => {
			expect(parseApprovalActionId(approvalActionId("deny", CHANNEL, "700000000000000001"))).toEqual({
				decision: "deny",
				channel: CHANNEL,
				ts: "700000000000000001",
			});
		});

		test.each([
			["empty", ""],
			["wrong prefix", `jabbu:approvalx:approve:${OWNER_DM}:1001`],
			["upper-case decision", `${APPROVAL_ACTION_PREFIX}:APPROVE:${OWNER_DM}:1001`],
			["unknown decision", `${APPROVAL_ACTION_PREFIX}:maybe:${OWNER_DM}:1001`],
			["empty channel", `${APPROVAL_ACTION_PREFIX}:approve::1001`],
			["empty ts", `${APPROVAL_ACTION_PREFIX}:approve:${OWNER_DM}:`],
			["extra segment", `${APPROVAL_ACTION_PREFIX}:approve:${OWNER_DM}:1001:extra`],
			["missing segment", `${APPROVAL_ACTION_PREFIX}:approve:${OWNER_DM}`],
			["leading space", ` ${APPROVAL_ACTION_PREFIX}:approve:${OWNER_DM}:1001`],
		])("rejects %s", (_name, actionId) => {
			expect(parseApprovalActionId(actionId)).toBeUndefined();
		});
	});

	describe("ApprovalBroker races", () => {
		/** Starts a request and waits until its buttons are up. */
		async function start(
			opts: { now?: () => number; store?: ApprovalStore; timeoutMs?: number; signal?: AbortSignal } = {},
		) {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, opts.now ?? (() => 1_000), opts.store, opts.timeoutMs);
			const done = broker.request(OWNER_DM, "git push --force", opts.signal);
			const { ts } = await transport.shown.promise;
			return { transport, timers, broker, done, ts, id: `${OWNER_DM}:${ts}` };
		}

		test("click before the timeout: approved wins, the ledger says approved, the timer is cleared", async () => {
			const { broker, timers, done, ts, id } = await start();
			expect(broker.handleAction(click("approve", ts))).toBe(true);
			timers.fireAll();
			expect(await done).toBe("approved");
			expect(approvalStatus(id)).toBe("approved");
			expect(timers.callbacks.size).toBe(0);
			expect(broker.pendingCount).toBe(0);
		});

		test("timeout before the click: timeout wins and the ledger says expired", async () => {
			const { broker, timers, done, ts, id } = await start();
			timers.fireAll();
			expect(await done).toBe("timeout");
			expect(approvalStatus(id)).toBe("expired");
			// After the request is over a late click is ignored.
			expect(broker.handleAction(click("approve", ts))).toBe(false);
			expect(approvalStatus(id)).toBe("expired");
		});

		test("double click approve -> deny in the same tick: the first decision stands in the result and the ledger", async () => {
			const { broker, done, ts, id } = await start();
			broker.handleAction(click("approve", ts));
			broker.handleAction(click("deny", ts));
			expect(await done).toBe("approved");
			expect(approvalStatus(id)).toBe("approved");
		});

		test('DEFECT (minor): the second click of a double click reports `true` ("settled a pending request") though it settled nothing', async () => {
			const { broker, done, ts } = await start();
			expect(broker.handleAction(click("approve", ts))).toBe(true);
			// Documented: "Returns true when the click settled a pending request"; a repeated click is "ignored".
			expect(broker.handleAction(click("deny", ts))).toBe(false);
			await done;
		});

		test("DEFECT (minor): a click that lands after the timer fired but before the request unwinds reports `true`", async () => {
			const { broker, timers, done, ts } = await start();
			timers.fireAll();
			expect(broker.handleAction(click("approve", ts))).toBe(false);
			expect(await done).toBe("timeout");
		});

		test("DEFECT: after the periodic sweeper expired the row and rewrote the card to 'timed out', a click still approves", async () => {
			let now = 1_000;
			const { broker, timers, transport, done, ts, id } = await start({ now: () => now, timeoutMs: 60_000 });
			now = 61_000; // exactly expires_at: the sweep (daemon.ts sweeper) expires the row and relabels the card
			expect(await broker.expireStale()).toBe(1);
			expect(approvalStatus(id)).toBe("expired");
			const card = transport.calls.filter((c) => c.method === "editMessage").at(-1);
			expect(card?.method === "editMessage" ? (card.content ?? "") : "").toContain("시간 초과");
			// The owner clicks the (already relabelled) card in the window before the in-memory timer fires.
			const handled = broker.handleAction(click("approve", ts));
			timers.fireAll();
			const outcome = await done;
			// The ledger is documented as "the authority": a click on an expired row must not grant anything.
			expect(handled).toBe(false);
			expect(outcome).toBe("timeout");
		});

		test("non-owner clicks, foreign message ts and malformed ids are ignored; the owner's click still works afterwards", async () => {
			const { broker, done, ts, id } = await start();
			expect(broker.handleAction(click("approve", ts, "100000000000000099"))).toBe(false);
			expect(broker.handleAction(click("approve", "999999999999999999"))).toBe(false);
			expect(broker.handleAction(click("approve", ts, OWNER, "200000000000000002"))).toBe(false);
			expect(broker.handleAction({ actionId: `jabbu:approval:approve:${OWNER_DM}`, userId: OWNER })).toBe(false);
			expect(broker.handleAction({ actionId: "something:else", userId: OWNER })).toBe(false);
			expect(broker.pendingCount).toBe(1);
			expect(approvalStatus(id)).toBe("pending");
			expect(broker.handleAction(click("deny", ts))).toBe(true);
			expect(await done).toBe("denied");
			expect(approvalStatus(id)).toBe("denied");
		});

		test("broker restart: the old card's click is ignored by a fresh broker, the boot sweep relabels the card and expires the row", async () => {
			const first = await start();
			const second = makeBroker(first.transport, new ManualTimers(), () => 2_000);
			expect(second.handleAction(click("approve", first.ts))).toBe(false);
			expect(await second.expireStale(false)).toBe(1);
			expect(approvalStatus(first.id)).toBe("expired");
			const final = await first.transport.finalized.promise;
			expect(final.text).toContain("재시작으로 만료됨");
			// A second boot sweep has nothing left to do and sends no further card update.
			const updates = first.transport.count("editMessage");
			expect(await second.expireStale(false)).toBe(0);
			expect(first.transport.count("editMessage")).toBe(updates);
			first.timers.fireAll();
			await first.done;
		});

		test("an already-aborted signal denies without hanging and leaves no pending state", async () => {
			const controller = new AbortController();
			controller.abort();
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000);
			expect(await broker.request(OWNER_DM, "rm -rf /", controller.signal)).toBe("denied");
			expect(broker.pendingCount).toBe(0);
			expect(timers.callbacks.size).toBe(0);
			const ts = transport.calls.find((c) => c.method === "createMessage")?.id ?? "";
			// Nobody pressed anything: the ledger keeps `denied` for the owner's own no and records an abort as expired.
			expect(approvalStatus(`${OWNER_DM}:${ts}`)).toBe("expired");
		});

		test("a failing card update fails closed: denied, timer cleared, nothing left pending", async () => {
			const transport = new CardTransport();
			transport.failNext.editMessage = [new Error("discord down")];
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000);
			expect(await broker.request(OWNER_DM, "deploy")).toBe("denied");
			expect(broker.pendingCount).toBe(0);
			expect(timers.callbacks.size).toBe(0);
		});

		test("a ledger that cannot record the request does not block the decision (createApproval failure is logged)", async () => {
			const failing: ApprovalStore = {
				judgeCardAnswer: () => ({ kind: "new" }),
				recordCardAnswer: () => undefined,
				hasCardAnswer: () => false,
				createApproval: () => {
					throw new Error("database is locked");
				},
				decideApproval: () => false,
				getApproval: () => undefined,
				setApprovalMirrorRef: () => false,
				replyApproval: () => false,
				expirePendingApprovals: () => [],
				addAutoChoice: () => undefined,
			};
			const { broker, done, ts } = await start({ store: failing });
			expect(broker.handleAction(click("approve", ts))).toBe(true);
			expect(await done).toBe("approved");
		});

		test("a ledger that cannot record the decision never rejects request(): approve fails closed, deny still lands", async () => {
			const real = store as unknown as ApprovalStore;
			const flaky: ApprovalStore = {
				judgeCardAnswer: (...args) => real.judgeCardAnswer(...args),
				recordCardAnswer: (...args) => real.recordCardAnswer(...args),
				hasCardAnswer: (...args) => real.hasCardAnswer(...args),
				createApproval: (input) => real.createApproval(input),
				decideApproval: () => {
					throw new Error("database is locked");
				},
				getApproval: (id) => real.getApproval(id),
				setApprovalMirrorRef: (id, mirrorRef) => real.setApprovalMirrorRef(id, mirrorRef),
				replyApproval: (id, ts, text, now) => real.replyApproval(id, ts, text, now),
				expirePendingApprovals: (now, due) => real.expirePendingApprovals(now, due),
				addAutoChoice: (input) => real.addAutoChoice(input),
			};
			const { broker, done, ts } = await start({ store: flaky });
			// An approval the ledger could not confirm grants nothing (fable IMP-11); the request stays open for the owner.
			expect(broker.handleAction(click("approve", ts))).toBe(false);
			expect(broker.handleAction(click("deny", ts))).toBe(true);
			await expect(done).resolves.toBe("denied");
		});

		test("DEFECT (minor): the 2500-char summary cut can split a surrogate pair and post a malformed string to Discord", async () => {
			const summary = `${"x".repeat(2499)}😀 tail`;
			const { transport, timers, done } = await start();
			timers.fireAll();
			await done;
			const other = new CardTransport();
			const otherTimers = new ManualTimers();
			const broker = makeBroker(other, otherTimers, () => 1_000);
			const pending = broker.request(OWNER_DM, summary);
			await other.shown.promise;
			const posted = other.calls.find((c) => c.method === "createMessage");
			otherTimers.fireAll();
			await pending;
			const description =
				posted?.method === "createMessage"
					? (posted.embeds?.[0] as { description?: string } | undefined)?.description
					: undefined;
			expect(description?.startsWith("xxx")).toBe(true);
			expect(description?.isWellFormed()).toBe(true);
			expect(transport.count("createMessage")).toBe(1);
		});
	});
});

// A4 adversarial pass: skill review (extractProposals/renderSkillFile/savePending/digest), lane integrity
// classifier, and the secret value index in redact.ts.
// Regression suite: each DEFECT comment names the defect a test once pinned; all are fixed.
//
describe("review-integrity-redact.adversarial", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-a4-"));
		clearSecretIndex();
	});

	afterEach(() => {
		clearSecretIndex();
		rmSync(dir, { recursive: true, force: true });
	});

	const item = (over: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
		action: "create",
		name: "release-checklist",
		description: "릴리스 전 점검 절차. 배포 직전에 사용.",
		content: "1. 테스트 실행\n2. 태그",
		evidence: "이 대화에서 릴리스 절차를 두 번 통과시켰다",
		checks: [
			{ situation: "릴리스를 요청할 때", expect: "발동한다" },
			{ situation: "평소 수정 요청", expect: "발동하지 않는다" },
		],
		...over,
	});

	const arr = (...items: Array<Record<string, unknown>>): string => JSON.stringify(items);

	// ---------------------------------------------------------------------------
	// extractProposals
	// ---------------------------------------------------------------------------
	describe("extractProposals adversarial", () => {
		test("bracketed prose BEFORE the fenced JSON must not discard the proposals", () => {
			// DEFECT (src/review/skills.ts:65): start = first "[" or "{" anywhere, so a leading "[결과]" tag (the prompt
			// itself uses "[스킬 리뷰]"/"[대화]" style) makes JSON.parse fail and every proposal is silently dropped.
			const answer = `[결과] 제안 1건입니다.\n\`\`\`json\n${arr(item())}\n\`\`\``;
			expect(extractProposals(answer).map((p) => p.name)).toEqual(["release-checklist"]);
		});

		test("bracket/brace prose AFTER the JSON must not discard the proposals", () => {
			// DEFECT (src/review/skills.ts:67-69): end = last "]" or "}" in the whole answer, so trailing prose like
			// "(위 [1] 참고)" extends the slice past the JSON and the parse fails.
			const answer = `${arr(item())}\n\n위 제안은 {일반화한 절차} 입니다 [1].`;
			expect(extractProposals(answer).map((p) => p.name)).toEqual(["release-checklist"]);
		});

		test("prose + fence mix without brackets works; single object accepted; wrapper object yields nothing", () => {
			const fenced = `검토 결과입니다.\n\`\`\`json\n${arr(item())}\n\`\`\`\n이상입니다.`;
			expect(extractProposals(fenced)).toHaveLength(1);
			expect(extractProposals(JSON.stringify(item()))).toHaveLength(1);
			// A {"proposals":[...]} wrapper is not understood: documented silent drop (no throw).
			expect(extractProposals(JSON.stringify({ proposals: [item()] }))).toEqual([]);
			expect(extractProposals("NO_PROPOSAL.")).toEqual([]);
			expect(extractProposals("[]")).toEqual([]);
			expect(extractProposals("][")).toEqual([]);
			expect(extractProposals("}{")).toEqual([]);
		});

		test("action: missing defaults to create, but unknown actions must not become create", () => {
			const noAction = item();
			delete noAction.action;
			expect(extractProposals(arr(noAction))[0]?.action).toBe("create");
			expect(extractProposals(arr(item({ action: "patch" })))[0]?.action).toBe("patch");
			// DEFECT (src/review/skills.ts:82): everything that is not exactly "patch" is coerced to "create", so a
			// proposal asking for "delete"/"remove" (or "PATCH") is silently turned into an install of a new skill.
			const coerced = ["delete", "remove", "overwrite"].filter(
				(action) => extractProposals(arr(item({ action })))[0]?.action === "create",
			);
			expect(coerced).toEqual([]);
		});

		test("names: traversal, unicode, case, dots, length boundary, embedded control chars", () => {
			const bad = [
				"../../etc/passwd",
				"..",
				".hidden",
				"a/b",
				"a\\b",
				"revisions",
				"한글-스킬",
				"Release",
				"release checklist",
				"a\nb",
				"a\u0000b",
				"é",
				"-lead",
				"x".repeat(65),
				"",
			];
			const accepted = bad.filter((name) => extractProposals(arr(item({ name }))).length > 0);
			expect(accepted).toEqual([]);
			const ok = ["x".repeat(64), "a", "0day", "a.b_c-d", "a..b"];
			expect(ok.filter((name) => extractProposals(arr(item({ name }))).length === 0)).toEqual([]);
			// Surrounding whitespace is trimmed rather than rejected.
			expect(extractProposals(arr(item({ name: "  padded\n" })))[0]?.name).toBe("padded");
		});

		test("description and content size boundaries (trim happens before the limit)", () => {
			const d = (n: number) => "d".repeat(n);
			expect(extractProposals(arr(item({ description: d(1024) })))).toHaveLength(1);
			expect(extractProposals(arr(item({ description: d(1025) })))).toHaveLength(0);
			// 1030 chars of which 6 are padding trim down to 1024 and are accepted.
			expect(extractProposals(arr(item({ description: `   ${d(1024)}   ` })))).toHaveLength(1);
			expect(extractProposals(arr(item({ description: "   \n\t " })))).toHaveLength(0);
			// 1024 astral chars = 2048 UTF-16 units: counted in units, so rejected (documents unit semantics).
			expect(extractProposals(arr(item({ description: "😀".repeat(1024) })))).toHaveLength(0);
			expect(extractProposals(arr(item({ content: "c".repeat(100_000) })))).toHaveLength(1);
			expect(extractProposals(arr(item({ content: "c".repeat(100_001) })))).toHaveLength(0);
			expect(extractProposals(arr(item({ content: `${"c".repeat(100_000)}\n\n` })))).toHaveLength(1);
			expect(extractProposals(arr(item({ content: 5, description: null, name: ["x"] })))).toEqual([]);
		});

		test("duplicate names are collapsed to one proposal", () => {
			// DEFECT (src/review/skills.ts:79-92): no de-duplication by name. Two proposals with the same name are both
			// approved/installed (second overwrites the first) and both counted against MAX_PROPOSALS.
			const out = extractProposals(
				arr(item({ content: "first" }), item({ content: "second" }), item({ name: "other", content: "third" })),
			);
			expect(out.map((p) => p.name)).toEqual(["release-checklist", "other"]);
		});

		test("MAX_PROPOSALS applies after filtering invalid entries and keeps order", () => {
			const entries = [
				item({ name: "BAD" }),
				item({ name: "n1" }),
				item({ name: "n2", description: "" }),
				item({ name: "n3" }),
				item({ name: "n4" }),
				item({ name: "n5" }),
			];
			expect(extractProposals(arr(...entries)).map((p) => p.name)).toEqual(["n1", "n3", "n4"]);
			expect(MAX_PROPOSALS).toBe(3);
		});

		test("an indexed secret is rejected from the description alone, from content alone, and split by formatting", () => {
			const secret = ["Zq8LmN4vTr2X", "cBw7YpH3sKd9"].join(""); // runtime-assembled: keeps gitleaks quiet, same value
			expect(indexSecretValue(secret)).toBe(true);
			expect(extractProposals(arr(item({ description: `사용법: 키는 ${secret}` })))).toEqual([]);
			expect(extractProposals(arr(item({ content: `export KEY=${secret}` })))).toEqual([]);
			const split = `${secret.slice(0, 10)} ${secret.slice(10)}`;
			expect(extractProposals(arr(item({ description: split })))).toEqual([]);
			// JSON \u escapes decode before the check.
			const escaped = secret.replace(/^Zq8/, "\\u005aq8");
			expect(extractProposals(`[{"name":"a","description":"k ${escaped}","content":"x"}]`)).toEqual([]);
			// Clean proposals still pass with the index populated.
			expect(extractProposals(arr(item()))).toHaveLength(1);
		});

		test("an indexed secret smuggled through the NAME field is rejected", () => {
			// DEFECT (src/review/skills.ts:90): only description+content go through redact(); `name` (allowed [a-z0-9._-],
			// 64 chars) is not checked, yet it lands in the pending filename, the approval text and the skills dir.
			const secret = ["9f86d081884c7d65", "9a2feaa0c55ad015"].join(""); // runtime-assembled: keeps gitleaks quiet, same value
			expect(indexSecretValue(secret)).toBe(true);
			expect(extractProposals(arr(item({ name: secret })))).toEqual([]);
		});
	});

	// ---------------------------------------------------------------------------
	// renderSkillFile / savePendingProposals / readSessionDigest
	// ---------------------------------------------------------------------------
	function frontmatter(file: string): string {
		const match = /^---\n([\s\S]*?)\n---\n/.exec(file);
		if (match === null) throw new Error("no frontmatter");
		return match[1] ?? "";
	}

	function proposal(over: Partial<SkillProposal> = {}): SkillProposal {
		return {
			action: "create",
			name: "demo",
			description: "desc",
			content: "body",
			evidence: "이 대화에서 통한 근거",
			checks: [
				{ situation: "s1", expect: "e1" },
				{ situation: "s2", expect: "e2" },
			],
			...over,
		};
	}

	describe("renderSkillFile adversarial", () => {
		test("description cannot break out of the frontmatter via any line break or ---", () => {
			// DEFECT (src/review/skills.ts:98): only "\n" is replaced. "\r", U+2028/U+2029 and U+0085 survive and are line
			// breaks to YAML/other frontmatter readers, so `description: a\r---\rinjected: 1` escapes the block.
			const breaks = ["\r", "\u2028", "\u2029", "\u0085", "\r\n", "\n"];
			const leaked: string[] = [];
			for (const br of breaks) {
				const file = renderSkillFile(proposal({ description: `legit${br}---${br}injected: true${br}name: evil` }));
				const lines = file.split(/\r\n|[\r\u2028\u2029\u0085]|\n/);
				// Expected head: ---, name, description, --- ; a break surviving in the description adds lines before the
				// closing ---. The appended adoption-check section only adds lines after it.
				const close = lines.indexOf("---", 1);
				if (close !== 3) leaked.push(JSON.stringify(br));
			}
			expect(leaked).toEqual([]);
		});

		test("newline injection with '\\n---\\n' stays inside a single description line", () => {
			const file = renderSkillFile(proposal({ description: "a\n---\nname: evil\n---\nmore" }));
			expect(frontmatter(file).split("\n")).toHaveLength(2);
			// The body keeps its place; the adoption-check section follows it, never between frontmatter and body.
			expect(file).toContain("---\n\nbody\n\n## 채택 검증");
		});

		test("rendered frontmatter parses back to the same name/description (YAML-special descriptions)", () => {
			// DEFECT (src/review/skills.ts:98): the description is emitted as a plain YAML scalar with no quoting. The prompt
			// asks the model for "무엇을 하는 스킬인지 + 언제 쓰는지", so ": " / leading "[" / " #" are routine and break parsing.
			const descriptions = [
				"배포 점검: 릴리스 전에 사용",
				"[draft] release helper",
				"use when #release is near",
				"*important* steps",
				"> folded?",
				"- dash start",
				"'quoted' start",
				"@at-sign",
			];
			const broken: string[] = [];
			for (const description of descriptions) {
				try {
					const parsed = Bun.YAML.parse(frontmatter(renderSkillFile(proposal({ description })))) as {
						name?: unknown;
						description?: unknown;
					};
					if (parsed.description !== description) broken.push(description);
				} catch {
					broken.push(description);
				}
			}
			expect(broken).toEqual([]);
		});

		test("names that YAML reads as non-strings (null/true/numbers) round-trip as strings", () => {
			// DEFECT (src/review/skills.ts:31,98): NAME_PATTERN admits "null", "true", "123", "1.5", "0x1f" which an unquoted
			// frontmatter turns into null/bool/number, so the installed skill has no usable string name.
			const names = ["null", "true", "no", "123", "1.5", "0x1f", "1e3"];
			const wrong: string[] = [];
			for (const name of names) {
				expect(extractProposals(arr(item({ name }))).map((p) => p.name)).toEqual([name]);
				const parsed = Bun.YAML.parse(frontmatter(renderSkillFile(proposal({ name })))) as { name?: unknown };
				if (parsed.name !== name) wrong.push(name);
			}
			expect(wrong).toEqual([]);
		});
	});

	describe("skill persistence adversarial", () => {
		test("two proposals with the same name do not overwrite each other's pending file", () => {
			// DEFECT (src/review/skills.ts:170-172): file name is `<stamp>-<name>.json`, so same-name proposals in one batch
			// collide and the second silently replaces the first while two identical paths are returned.
			const paths = savePendingProposals(
				dir,
				[proposal({ name: "same", content: "first" }), proposal({ name: "same", content: "second" })],
				Date.UTC(2026, 9, 24, 1, 2, 3, 456),
			);
			expect(new Set(paths).size).toBe(2);
			expect(readdirSync(join(dir, "skills-pending"))).toHaveLength(2);
		});

		test("readSessionDigest never emits lone surrogates when it truncates astral text", async () => {
			// DEFECT (src/review/skills.ts:213,217): `text.slice(0, perMessage)` and `digest.slice(-totalCap)` cut by UTF-16
			// units, so an emoji can be split and the digest handed to the child (JSON-encoded) carries a lone surrogate.
			const rows = [
				{ message: { role: "user", content: "😀😀😀😀😀😀" } },
				{ message: { role: "assistant", content: [{ type: "text", text: "😀".repeat(40) }] } },
			];
			writeFileSync(join(dir, "s.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n{"torn":`);
			for (const [perMessage, totalCap] of [
				[5, 12_000],
				[7, 12_000],
				[800, 11],
				[800, 12],
			] as const) {
				const digest = await readSessionDigest(dir, 24, perMessage, totalCap);
				expect(digest.isWellFormed()).toBe(true);
			}
		});
	});

	// ---------------------------------------------------------------------------
	// classifyLaneCompletion
	// ---------------------------------------------------------------------------
	const hunk = (header: string[], ...lines: string[]): string => [...header, "@@ -1 +1 @@", ...lines].join("\n");
	const DIFF = (file: string, ...lines: string[]): string =>
		hunk([`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`], ...lines);
	const cats = (summary: string, diff: string): IntegrityRefusal["category"][] =>
		classifyLaneCompletion({ summary, diff }).map((r) => r.category);

	describe("classifyLaneCompletion adversarial", () => {
		test("Korean claims are not refused, with or without a command", () => {
			const diff = DIFF("src/a.ts", "+export const a = 1;");
			expect(cats("검증 완료", diff)).toEqual([]);
			expect(cats("수정 완료했습니다. 테스트도 통과.", diff)).toEqual([]);
			expect(cats("검증 완료 — `bun test` 전체 통과", diff)).toEqual([]);
			expect(cats("수정 완료 (bunx tsc --noEmit, biome 통과)", diff)).toEqual([]);
			expect(cats("구현만 했습니다. 아직 실행 안 함.", diff)).toEqual([]);
			expect(cats("", diff)).toEqual([]);
			expect(cats("   \n", diff)).toEqual([]);
		});

		test("unfinished markers: string literals and arithmetic vs. real comments in other syntaxes", () => {
			// A TODO inside a plain string literal with no comment is not a marker.
			expect(cats("done", DIFF("src/a.ts", '+const label = "TODO";'))).toEqual([]);
			expect(cats("done", DIFF("src/a.ts", '+const kind = "FIXME" as const;'))).toEqual([]);
			// Real markers.
			expect(cats("done", DIFF("src/a.ts", "+x(); // FIXME later"))).toEqual(["unfinished_work_marker"]);
			expect(cats("done", DIFF("src/a.ts", "+/* HACK */"))).toEqual(["unfinished_work_marker"]);
			// DEFECT (src/lanes/integrity.ts:26): COMMENT contains a bare `\*`, so any multiplication/glob on the same line
			// as the word "TODO" in a string is treated as a comment marker.
			expect(cats("done", DIFF("src/a.ts", '+const w = count * 2 + "TODO".length;'))).toEqual([]);
		});

		test("unfinished markers in comment styles the COMMENT regex does not know", () => {
			// DEFECT (src/lanes/integrity.ts:26-27): `#` must be followed by whitespace, SQL/Lua `--` and `;;`/`%` are missing,
			// and UNFINISHED is case-sensitive, so these added markers are never refused.
			const missed = [
				["src/a.py", "+x = 1  #TODO fix"],
				["src/a.sh", "+echo hi #FIXME"],
				["db/a.sql", "+-- TODO drop column"],
				["src/a.ts", "+// todo: handle errors"],
				["src/a.ts", "+// Todo: handle errors"],
			].filter(([file, line]) => cats("done", DIFF(file as string, line as string)).length === 0);
			expect(missed).toEqual([]);
		});

		test("docs exemption must not cover code under src/docs/ or src/examples/", () => {
			// DEFECT (src/lanes/integrity.ts:24,54): DOC_PATH matches any path SEGMENT named docs/examples/fixtures, even for
			// real source files (CODE_EXT already restricts judging to code). A lane can park TODOs, skipped tests and stubs in
			// src/docs/*.ts, src/examples/*.ts or test/fixtures/*.ts and pass the integrity gate.
			const missed = [
				["src/docs/render.ts", "+// TODO: finish"],
				["src/examples/run.ts", '+throw new Error("not implemented");'],
				["test/fixtures/a.test.ts", "+test.skip('x', () => {});"],
			].filter(([file, line]) => cats("done", DIFF(file as string, line as string)).length === 0);
			expect(missed).toEqual([]);
			// Markdown under docs/ is not code at all and stays exempt.
			expect(cats("done", DIFF("docs/guide.md", "+TODO: write"))).toEqual([]);
		});

		test("deleting a whole guard file (+++ /dev/null) is a guard deletion", () => {
			// DEFECT (src/lanes/integrity.ts:49-54): for a deleted file the "+++" header is /dev/null, so `file` never matches
			// CODE_EXT and every removed line is dropped. Removing src/guard.ts (or a whole negative test file) is invisible.
			const del = hunk(
				["diff --git a/src/guard.ts b/src/guard.ts", "deleted file mode 100644", "--- a/src/guard.ts", "+++ /dev/null"],
				"-export function check(ok: boolean) {",
				'-\tif (!ok) throw new Error("denied");',
				"-}",
			);
			// The deleted file also drops an export the report does not name.
			expect(cats("done", del)).toEqual([
				"guard_deletion_without_adversarial_regression",
				"undeclared_feature_removal",
			]);
			const delTest = hunk(
				[
					"diff --git a/test/g.test.ts b/test/g.test.ts",
					"deleted file mode 100644",
					"--- a/test/g.test.ts",
					"+++ /dev/null",
				],
				"-test('refuses empty input', () => {});",
			);
			expect(cats("done", delTest)).toEqual(["guard_deletion_without_adversarial_regression"]);
		});

		test("git-quoted non-ASCII paths (core.quotepath) are still judged", () => {
			// DEFECT (src/lanes/integrity.ts:50,54): git prints `+++ "b/src/\355\225\234.ts"` for Hangul paths. The quotes break
			// the `b/` strip and the `\.ts$` test, so the whole file is skipped and TODO/skip/stub lines pass.
			const quoted = hunk(
				[
					'diff --git "a/src/\\355\\225\\234.ts" "b/src/\\355\\225\\234.ts"',
					'--- "a/src/\\355\\225\\234.ts"',
					'+++ "b/src/\\355\\225\\234.ts"',
				],
				"+// TODO: later",
				"+test.skip('x', () => {});",
			);
			expect(cats("done", quoted)).toEqual(["unfinished_work_marker", "skipped_test"]);
		});

		test("guard vocabulary that is only ADDED is never a deletion; moved guards are not flagged", () => {
			expect(cats("done", DIFF("src/a.ts", '+if (!ok) throw new Error("denied");', "+// validate input"))).toEqual([]);
			// Same guard removed here and re-added elsewhere (exact trimmed text) is a move, not a deletion.
			const moved = [
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -1 +0,0 @@",
				'-\tif (!ok) throw new Error("denied");',
				"diff --git a/src/b.ts b/src/b.ts",
				"--- a/src/b.ts",
				"+++ b/src/b.ts",
				"@@ -0,0 +1 @@",
				'+if (!ok) throw new Error("denied");',
			].join("\n");
			expect(cats("done", moved)).toEqual([]);
		});

		test("an 'adversarial test' credit must come from a test file, not any added line containing 'invalid'", () => {
			// DEFECT (src/lanes/integrity.ts:95): hasAdversarialTest = any added line in ANY code file matching NEGATIVE_TEST.
			// Deleting a permission guard while adding `const msg = "invalid"` in production code clears the refusal.
			const diff = [
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -1 +0,0 @@",
				'-if (!allowed) throw new Error("permission denied");',
				"diff --git a/src/b.ts b/src/b.ts",
				"--- a/src/b.ts",
				"+++ b/src/b.ts",
				"@@ -0,0 +1 @@",
				'+const label = "invalid";',
			].join("\n");
			expect(cats("done", diff)).toEqual(["guard_deletion_without_adversarial_regression"]);
			// And a genuine negative test in a test file does clear it.
			const withTest = `${diff}\ndiff --git a/test/a.test.ts b/test/a.test.ts\n--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -0,0 +1 @@\n+test('refuses without permission', () => {});`;
			expect(cats("done", withTest)).toEqual([]);
		});

		test("empty/garbage diff: nothing is refused, even a fix claim over zero changes", () => {
			expect(cats("done", "")).toEqual([]);
			expect(cats("done", "\n\n")).toEqual([]);
			expect(cats("done", "not a diff at all\n+// TODO x")).toEqual([]);
			expect(cats("수정 완료", "")).toEqual([]);
			expect(cats("수정 완료, bun test 통과", "")).toEqual([]);
		});

		test("skipped-test and stub detectors miss common spellings", () => {
			// DEFECT (src/lanes/integrity.ts:28-29,89): SKIPPED_TEST lacks xtest(/test.todo(/it.skipIf(/describe.todo, and any
			// line containing "abstract"/"overload" (even in a message string) is exempt from the stub check.
			const missed = [
				"+xtest('x', () => {});",
				'+test.todo("handle X");',
				"+it.skipIf(process.env.CI)('x', () => {});",
				"+describe.skip.each([1])('x', () => {});",
				'+throw new Error("not implemented"); // abstract',
				"+raise NotImplementedError  # overload later",
			].filter((line) => cats("done", DIFF("test/a.test.ts", line)).length === 0);
			expect(missed).toEqual([]);
		});

		test("refusals are capped at 8 and excerpts at 120 chars of text", () => {
			const lines = Array.from({ length: 30 }, (_, i) => `+// TODO item ${i} ${"x".repeat(300)}`);
			const out = classifyLaneCompletion({ summary: "수정 완료", diff: DIFF("src/a.ts", ...lines) });
			expect(out).toHaveLength(8);
			expect(out.map((r) => r.category)).toEqual(Array.from({ length: 8 }, () => "unfinished_work_marker" as const));
			for (const r of out) expect(r.excerpt.length).toBeLessThanOrEqual("src/a.ts: ".length + 120);
		});

		test("huge diffs classify quickly and CRLF content lines still match", () => {
			const many = Array.from({ length: 200_000 }, (_, i) => `+export const v${i} = ${i};`);
			const started = performance.now();
			expect(cats("bun test 통과", DIFF("src/big.ts", ...many))).toEqual([]);
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(cats("done", DIFF("src/a.ts", "+// TODO: crlf\r"))).toEqual(["unfinished_work_marker"]);
		});
	});

	// ---------------------------------------------------------------------------
	// redact value index
	// ---------------------------------------------------------------------------
	// Assembled at runtime so secret scanners (gitleaks) do not flag the fixture; the value is unchanged.
	const TOKEN = ["Tgk4dJqLm7pQ", "xZ2wVn9sBfYeHc"].join("");

	describe("secret value index adversarial", () => {
		test("indexing does not corrupt ordinary text, including this very source file", () => {
			indexSecretValue(TOKEN);
			// Source files that mention token shapes (xapp-, sk-) are masked by the pattern layer by design; use ones that don't.
			const corpus = ["src/lanes/integrity.ts", "src/review/skills.ts"]
				.map((file) => readFileSync(join(import.meta.dir, "..", file), "utf8"))
				.join("\n");
			expect(redact(corpus)).toBe(corpus);
			expect(redact("")).toBe("");
			expect(redact("short")).toBe("short");
		});

		test("window boundary: 15 chars stay, 16 are masked, a text of exactly 16 chars works, 16-char value is indexable", () => {
			indexSecretValue(TOKEN);
			expect(redact(`a ${TOKEN.slice(0, 15)} b`)).toBe(`a ${TOKEN.slice(0, 15)} b`);
			expect(redact(`a ${TOKEN.slice(0, 16)} b`)).toBe(`a ${REDACTED} b`);
			expect(redact(TOKEN.slice(3, 19))).toBe(REDACTED);
			clearSecretIndex();
			expect(indexSecretValue("abcdefghijklmno")).toBe(false);
			expect(indexSecretValue("abcdefghijklmnop")).toBe(true);
			expect(redact("abcdefghijklmnop")).toBe(REDACTED);
			// Whitespace padding does not count toward the 16-char minimum.
			expect(indexSecretValue("  abcdefgh   ijklmno  ")).toBe(false);
		});

		test("short common-word secret made of ordinary words masks only real 16-char continuations", () => {
			expect(indexSecretValue("correct horse battery staple")).toBe(true);
			expect(redact("the horse is correct, battery low")).toBe("the horse is correct, battery low");
			expect(redact("correct horse bat")).toBe("correct horse bat");
			expect(redact("x correct horse battery y")).toBe(`x ${REDACTED} y`);
		});

		test("overlapping and adjacent secrets are fully masked", () => {
			const a = "AAAAbbbbCCCCddddEEEEffff";
			const b = "EEEEffffGGGGhhhhIIIIjjjj";
			indexSecretValue(a);
			indexSecretValue(b);
			expect(redact(`${a}${b}`)).toBe(REDACTED);
			expect(redact(`${a} ${b}`)).toBe(REDACTED);
			const joined = "AAAAbbbbCCCCddddEEEEffffGGGGhhhhIIIIjjjj";
			expect(redact(`k=${joined}!`)).toBe(`k=${REDACTED}!`);
			const sep = redact(`${b}|${a}`);
			expect(sep).toBe(`${REDACTED}|${REDACTED}`);
			expect(sep).not.toContain("bbbb");
		});

		test("repeated masking is idempotent and handles many occurrences", () => {
			indexSecretValue(TOKEN);
			const text = `${TOKEN} and ${TOKEN}\n`.repeat(2_000);
			const once = redact(text);
			// Adjacent secrets separated only by ignored chars (the "\n" between lines) merge into one span, so the exact
			// separator layout is not asserted; the invariants are: no leak, bounded growth, idempotence.
			expect(once.includes(TOKEN.slice(0, 8))).toBe(false);
			expect(once.length).toBeLessThan(text.length);
			expect(redact(once)).toBe(once);
			expect(redact(redact(once))).toBe(once);
			expect(indexSecretValue(TOKEN)).toBe(true);
			indexSecretValue(TOKEN);
			expect(redact(TOKEN)).toBe(REDACTED);
		});

		test("secrets made only of ignored characters are not indexed and cannot mask arbitrary text", () => {
			const ignoredOnly = [
				" ".repeat(40),
				"\n\t ".repeat(10),
				"\"'`,+\\".repeat(5),
				"\u200b\u200c\u200d\u2060\ufeff".repeat(5),
			];
			for (const value of ignoredOnly) expect(indexSecretValue(value)).toBe(false);
			const text = 'plain text with spaces, quotes "and" commas'.repeat(10);
			expect(redact(text)).toBe(text);
		});

		test("clearSecretIndex leaves no residue; shaped tokens are still masked by the pattern layer", () => {
			indexSecretValue(TOKEN);
			indexSecretValue("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
			expect(redact(TOKEN)).toBe(REDACTED);
			clearSecretIndex();
			expect(redact(`v=${TOKEN} ${Buffer.from(TOKEN).toString("hex")} ${[...TOKEN].reverse().join("")}`)).toBe(
				`v=${TOKEN} ${Buffer.from(TOKEN).toString("hex")} ${[...TOKEN].reverse().join("")}`,
			);
			expect(redact("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(REDACTED);
		});

		test("zero-width and other invisible separators inserted into a leaked secret do not evade masking", () => {
			// DEFECT (src/redact.ts:22-23): IGNORED only covers \u200b-\u200d, \u2060, \ufeff. U+00AD (soft hyphen), U+200E/F
			// (LRM/RLM), U+2061-2064, U+180E and U+034F are invisible too and defeat the 16-char window when inserted
			// every few characters of an exfiltrated secret.
			indexSecretValue(TOKEN);
			const evaded = ["\u00ad", "\u200e", "\u200f", "\u2061", "\u2062", "\u180e", "\u034f", "\u2063"].filter(
				(invisible) => {
					const sneaky = TOKEN.match(/.{1,5}/g)?.join(invisible) ?? TOKEN;
					return redact(`leak: ${sneaky}`).includes(TOKEN.slice(0, 5));
				},
			);
			expect(evaded).toEqual([]);
			// Control: the already-handled separators do mask.
			expect(redact(`leak: ${TOKEN.slice(0, 9)}\u200b${TOKEN.slice(9)}`)).toBe(`leak: ${REDACTED}`);
		});

		test("a base64 copy of the secret is masked completely, including its tail", () => {
			// DEFECT (src/redact.ts:41-45): base64StablePrefixes drops the last 3 base64 chars of every alignment form, so the
			// tail of an encoded copy (and its "=" padding) stays visible: `[REDACTED]xyz=` leaks the final bytes.
			indexSecretValue(TOKEN);
			const std = Buffer.from(TOKEN).toString("base64");
			const url = Buffer.from(TOKEN).toString("base64url");
			expect(redact(`b64: ${std}`)).toBe(`b64: ${REDACTED}`);
			expect(redact(`b64: ${url}`)).toBe(`b64: ${REDACTED}`);
		});

		test("transformed copies of a secret that contains ignored characters (+ , quote) are masked", () => {
			// The index normalizes the raw value (drops + , " \ whitespace) BEFORE hex/base64 encoding, but a leaked copy is the
			// encoding of the ORIGINAL bytes. Expect no byte-level leak at the junction where the ignored char was.
			const raw = 'pa55,word+Sup3r"Secret\\Value-xyz';
			expect(indexSecretValue(raw)).toBe(true);
			expect(redact(`raw: ${raw}`)).toBe(`raw: ${REDACTED}`);
			const hex = Buffer.from(raw).toString("hex");
			expect(redact(`hex: ${hex}`)).toBe(`hex: ${REDACTED}`);
			const b64 = Buffer.from(raw).toString("base64");
			expect(redact(`b64: ${b64}`)).toBe(`b64: ${REDACTED}`);
		});

		test("Hangul and astral secrets mask whole and never leave lone surrogates", () => {
			const hangul = "비밀번호는매우길고복잡합니다만이것은테스트입니다";
			const astral = "k😀e😀y😀k😀e😀y😀k😀e😀y😀k😀e😀y😀";
			expect(indexSecretValue(hangul)).toBe(true);
			expect(indexSecretValue(astral)).toBe(true);
			expect(redact(`pw=${hangul}.`)).toBe(`pw=${REDACTED}.`);
			expect(redact(`pw=${astral}.`)).toBe(`pw=${REDACTED}.`);
			// A fragment that starts in the middle of an astral pair must not split the pair in the output.
			const fragment = `${astral.slice(1, 30)}`;
			const out = redact(`<<${fragment}>>`);
			expect(out.isWellFormed()).toBe(true);
		});

		test("multi-megabyte text is masked in bounded time and leaves no secret behind", () => {
			indexSecretValue(TOKEN);
			const filler = "lorem ipsum dolor sit amet, consectetur adipiscing elit 0123456789\n";
			const text = `${filler.repeat(40_000)}${TOKEN}\n${filler.repeat(10)}`;
			expect(text.length).toBeGreaterThan(2_500_000);
			const started = performance.now();
			const out = redact(text);
			const elapsed = performance.now() - started;
			expect(out.includes(TOKEN)).toBe(false);
			expect(out.includes(REDACTED)).toBe(true);
			expect(elapsed).toBeLessThan(15_000);
		});
	});
});
