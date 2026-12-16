import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isWakeGateOff, MAX_SCRIPT_OUTPUT_CHARS, runScript, trimmedHash } from "../src/monitors/script";
import { LastLineTracker } from "../src/monitors/script-stream";
import { parseMonitorSpec, type SpecContext } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { killSpawned } from "./helpers/daemon-process";
import { disposableTempDir } from "./helpers/tracked-temp-dir";
import { writeExecScript } from "./helpers/write-exec-script";

const cleanups: Array<() => void> = [];

afterEach(() => {
	killSpawned();
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tempDir = (prefix: string): string => disposableTempDir(cleanups, prefix);

function home(prefix: string): TestHome {
	const h = makeHome(prefix);
	cleanups.push(h.remove);
	mkdirSync(join(h.dir, "scripts"), { recursive: true });
	return h;
}

function ctxOf(h: TestHome): SpecContext {
	return {
		scriptsRoot: join(h.dir, "scripts"),
		workspaceDir: h.config.workspaceDir,
		defaultTimezone: "Asia/Seoul",
	};
}

describe("qa-ad #9 & #10: script check error streak on disable and trigger edit", () => {
	test("#9: disabling a monitor mid-check drops late error/met results and blocks recordCheckError at DB level", () => {
		const h = home("qa-ad-9-");
		const script = writeExecScript(join(h.dir, "scripts"), "check.sh", "#!/bin/sh\nexit 0\n");
		let now = 1_700_000_000_000;
		const store = openStore({
			path: join(h.dir, "jabbu.db"),
			clock: { now: () => now },
			timezone: "Asia/Seoul",
			redact,
		});
		cleanups.push(() => store.close());

		const spec = parseMonitorSpec(
			{ name: "m9", trigger: { kind: "script", command: [script], intervalMs: 60_000 }, instruction: "x" },
			ctxOf(h),
		);
		const mon = store.monitors.addMonitor(spec);
		const ranTrigger = mon.trigger;

		store.monitors.recordScriptCheck({ monitorId: mon.id, ranTrigger, outcome: "error", error: "err-1", slotAt: now });
		store.monitors.recordScriptCheck({
			monitorId: mon.id,
			ranTrigger,
			outcome: "error",
			error: "err-2",
			slotAt: now + 1,
		});
		expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(2);

		store.monitors.setEnabled(mon.id, false);
		expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(0);
		expect(store.monitors.getMonitor(mon.id)?.lastCheckError).toBeNull();

		now += 1000;
		expect(
			store.monitors.recordScriptCheck({
				monitorId: mon.id,
				ranTrigger,
				outcome: "error",
				error: "timed out",
				slotAt: now,
			}),
		).toBeUndefined();
		expect(
			store.monitors.recordScriptCheck({
				monitorId: mon.id,
				ranTrigger,
				outcome: "met",
				slotAt: now + 1,
				payload: "late",
			}),
		).toBeUndefined();
		expect(store.monitors.recordCheckError(mon.id, "direct late error")).toBe(0);

		const after = store.monitors.getMonitor(mon.id);
		expect(after?.enabled).toBe(false);
		expect(after?.checkErrorStreak).toBe(0);
		expect(after?.lastCheckError).toBeNull();
		expect(after?.lastScriptState).toBeNull();
		expect(store.monitors.listEvents({ monitorId: mon.id })).toHaveLength(0);
	});

	test("#10: editing a script monitor's trigger resets check_error_streak and resolves open incidents", () => {
		const h = home("qa-ad-10-");
		const scriptA = writeExecScript(join(h.dir, "scripts"), "a.sh", "#!/bin/sh\nexit 0\n");
		const scriptB = writeExecScript(join(h.dir, "scripts"), "b.sh", "#!/bin/sh\nexit 0\n");
		let now = 1_700_000_000_000;
		const dbPath = join(h.dir, "jabbu.db");
		const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
		cleanups.push(() => store.close());

		const origin = `discord/dm/${OWNER_DM}`;
		store.ensureOrigin(origin, "sess/e1");
		store.recordInbound({
			originKey: origin,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});

		const ctx = ctxOf(h);
		const specA = parseMonitorSpec(
			{ name: "m10", trigger: { kind: "script", command: [scriptA], intervalMs: 60_000 }, instruction: "x" },
			ctx,
		);
		const mon = store.monitors.addMonitor(specA);
		const queuedEvent = store.monitors.admitManual(mon.id, "existing fire");

		for (let i = 0; i < 3; i++) {
			now += 60_000;
			store.monitors.recordScriptCheck({
				monitorId: mon.id,
				ranTrigger: mon.trigger,
				outcome: "error",
				error: "old script failed",
				slotAt: now,
			});
		}
		expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(3);

		const raw = new Database(dbPath, { readonly: true, strict: true });
		cleanups.push(() => raw.close());
		expect(raw.query("SELECT status FROM monitor_incidents WHERE monitor_id = ?").all(mon.id)).toEqual([
			{ status: "alerted" },
		]);
		expect((raw.query("SELECT COUNT(*) AS n FROM deliveries").get() as { n: number }).n).toBe(1);

		const specB = parseMonitorSpec(
			{ name: "m10", trigger: { kind: "script", command: [scriptB], intervalMs: 60_000 }, instruction: "x" },
			ctx,
		);
		const updated = store.monitors.updateMonitor(mon.id, specB);
		expect(updated.checkErrorStreak).toBe(0);
		expect(updated.lastCheckError).toBeNull();
		expect(updated.lastCheckErrorAt).toBeNull();
		expect(raw.query("SELECT status FROM monitor_incidents WHERE monitor_id = ?").all(mon.id)).toEqual([
			{ status: "resolved" },
		]);
		// Editing an enabled monitor's trigger must NOT skip already-admitted events.
		expect(store.monitors.getEvent(queuedEvent.eventId)?.stage).toBe("admitted");

		// New command failing 3 times must alert again from streak 1 -> 2 -> 3.
		for (let i = 0; i < 3; i++) {
			now += 60_000;
			store.monitors.recordScriptCheck({
				monitorId: mon.id,
				ranTrigger: updated.trigger,
				outcome: "error",
				error: "new script failed",
				slotAt: now,
			});
		}
		expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(3);
		expect((raw.query("SELECT COUNT(*) AS n FROM deliveries").get() as { n: number }).n).toBe(2);
	});
});

describe("qa-ad #31: raw-byte trimmedHash and UTF-8 StringDecoder in runScript", () => {
	test("#31: trimmedHash distinguishes non-UTF-8 byte sequences while trimming ASCII spaces", () => {
		const hashA = trimmedHash();
		hashA.update(Buffer.from(" \t\r\n"));
		hashA.update(Buffer.from([0xff, 0xfe, 0xfd]));
		hashA.update(Buffer.from("  \x0b\x0c "));

		const hashB = trimmedHash();
		hashB.update(Buffer.from([0xff, 0xfe, 0xfc]));

		const expectedA = createHash("sha256")
			.update(Buffer.from([0xff, 0xfe, 0xfd]))
			.digest("hex");
		const expectedB = createHash("sha256")
			.update(Buffer.from([0xff, 0xfe, 0xfc]))
			.digest("hex");

		expect(hashA.digest()).toBe(expectedA);
		expect(hashB.digest()).toBe(expectedB);
		expect(expectedA).not.toBe(expectedB);

		// Multi-chunk internal whitespace + non-ASCII NBSP preserved in Uint8Array mode.
		const hashMid = trimmedHash();
		hashMid.update(Buffer.from("  a"));
		hashMid.update(Buffer.from("   "));
		hashMid.update(Buffer.from([0xc2, 0xa0]));
		hashMid.update(Buffer.from("b  "));
		expect(hashMid.digest()).toBe(
			createHash("sha256")
				.update(Buffer.concat([Buffer.from("a   "), Buffer.from([0xc2, 0xa0]), Buffer.from("b")]))
				.digest("hex"),
		);

		// String mode preserves JS \s trimming (including NBSP).
		const hashStr = trimmedHash();
		hashStr.update(" \u00a0abc\n ");
		expect(hashStr.digest()).toBe(createHash("sha256").update("abc").digest("hex"));
	});

	test("#31: runScript produces distinct outputHash for distinct invalid UTF-8 bytes and decodes split UTF-8", async () => {
		const dir = tempDir("qa-ad-31-");
		const scripts = join(dir, "scripts");
		mkdirSync(scripts);

		const s1 = writeExecScript(
			scripts,
			"raw1.js",
			"#!/usr/bin/env bun\nprocess.stdout.write(Buffer.from([0xff, 0xfe, 0xfd]));\n",
		);
		const s2 = writeExecScript(
			scripts,
			"raw2.js",
			"#!/usr/bin/env bun\nprocess.stdout.write(Buffer.from([0xff, 0xfe, 0xfc]));\n",
		);
		const r1 = await runScript([s1], { scriptsRoot: scripts, cwd: dir });
		const r2 = await runScript([s2], { scriptsRoot: scripts, cwd: dir });
		expect(r1.fired).toBe(true);
		expect(r2.fired).toBe(true);
		expect(r1.outputHash).not.toBe(r2.outputHash);
		expect(r1.outputHash).toBe(
			createHash("sha256")
				.update(Buffer.from([0xff, 0xfe, 0xfd]))
				.digest("hex"),
		);

		// Split 4-byte emoji across writes + incomplete trailing UTF-8 flushed on end().
		const split = writeExecScript(
			scripts,
			"split-utf8.js",
			`#!/usr/bin/env bun
const emoji = Buffer.from("😀");
process.stdout.write(emoji.subarray(0, 2));
process.stdout.write(emoji.subarray(2));
process.stdout.write(Buffer.from("\\n"));
process.stdout.write(Buffer.from([0xf0, 0x9f]));
`,
		);
		const splitRes = await runScript([split], { scriptsRoot: scripts, cwd: dir });
		expect(splitRes.fired).toBe(true);
		expect(splitRes.stdout).toBe("😀\n\uFFFD");
	});
});

describe("qa-ad #32: 4MiB collect boundary does not fabricate line break for wakeOff", () => {
	test("#32: LastLineTracker tracks real last non-empty line across arbitrary splits and overflows", () => {
		const tracker1 = new LastLineTracker(64);
		tracker1.update(`${"A".repeat(100)}\n{"wakeAgent":`);
		tracker1.update(` false}MORE\n\n  \r\n`);
		expect(tracker1.finish()).toEqual({ line: '{"wakeAgent": false}MORE', overflow: false });

		const tracker2 = new LastLineTracker(64);
		tracker2.update(`{"wakeAgent": false}${" ".repeat(200)}\n`);
		expect(tracker2.finish()).toEqual({ line: '{"wakeAgent": false}', overflow: false });

		const tracker3 = new LastLineTracker(64);
		tracker3.update(`{"wakeAgent": false}${"X".repeat(100)}`);
		expect(tracker3.finish().overflow).toBe(true);

		const tracker4 = new LastLineTracker(64);
		tracker4.update(`a${" ".repeat(200)}b`);
		expect(tracker4.finish().overflow).toBe(true);

		const tracker5 = new LastLineTracker(64);
		tracker5.update("abc");
		tracker5.update("  ");
		tracker5.update("def   ");
		expect(tracker5.finish()).toEqual({ line: "abc  def", overflow: false });
	});

	test("#32: runScript distinguishes exact 4MiB boundary gate vs non-gate suffix", async () => {
		const dir = tempDir("qa-ad-32-");
		const scripts = join(dir, "scripts");
		mkdirSync(scripts);

		const falsePositive = writeExecScript(
			scripts,
			"boundary-more.js",
			`#!/usr/bin/env bun
process.stdout.write("A".repeat(4_194_283) + '\\n{"wakeAgent": false}MORE\\n');
`,
		);
		const rMore = await runScript([falsePositive], { scriptsRoot: scripts, cwd: dir });
		expect(rMore.fired).toBe(true);
		expect(rMore.wakeOff).toBe(false);
		expect(isWakeGateOff(rMore.stdout)).toBe(false);
		expect(rMore.stdout.endsWith('{"wakeAgent": false}MORE')).toBe(true);
		expect(rMore.stdout).toContain("...[truncated]...");
		expect(rMore.stdout.length).toBeLessThanOrEqual(MAX_SCRIPT_OUTPUT_CHARS);

		const realGate = writeExecScript(
			scripts,
			"boundary-gate.js",
			`#!/usr/bin/env bun
process.stdout.write("A".repeat(4_194_283) + '\\n{"wakeAgent": false}\\n');
`,
		);
		const rGate = await runScript([realGate], { scriptsRoot: scripts, cwd: dir });
		expect(rGate.fired).toBe(true);
		expect(rGate.wakeOff).toBe(true);
		expect(isWakeGateOff(rGate.stdout)).toBe(true);
		expect(rGate.stdout.endsWith('{"wakeAgent": false}')).toBe(true);
		expect(rGate.stdout).toContain("...[truncated]...");
		expect(rGate.stdout.length).toBeLessThanOrEqual(MAX_SCRIPT_OUTPUT_CHARS);

		// A single >64KiB line past 4MiB overflows LastLineTracker -> wakeOff must be false.
		const longLine = writeExecScript(
			scripts,
			"long-last.js",
			`#!/usr/bin/env bun
process.stdout.write("A".repeat(4_194_283) + "\\n" + "B".repeat(70_000) + '{"wakeAgent": false}');
`,
		);
		const rLong = await runScript([longLine], { scriptsRoot: scripts, cwd: dir });
		expect(rLong.fired).toBe(true);
		expect(rLong.wakeOff).toBe(false);
		expect(isWakeGateOff(rLong.stdout)).toBe(false);
		expect(rLong.stdout.length).toBeLessThanOrEqual(MAX_SCRIPT_OUTPUT_CHARS);

		// 4MiB of leading whitespace before a gate line still keeps the gate without spurious leading newline.
		const spaceLead = writeExecScript(
			scripts,
			"space-lead.js",
			`#!/usr/bin/env bun
process.stdout.write(" ".repeat(4_194_304) + '{"wakeAgent": false}\\n');
`,
		);
		const rSpaces = await runScript([spaceLead], { scriptsRoot: scripts, cwd: dir });
		expect(rSpaces.fired).toBe(true);
		expect(rSpaces.wakeOff).toBe(true);
		expect(rSpaces.stdout).toBe('{"wakeAgent": false}');
	});
});
