import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorFields } from "../src/channel/text";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { createResilientLogSink } from "../src/daemon/log-sink";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import { ambientOpRef, auditContext } from "../src/dispatch/audit";
import { createLogger, parseLogLevel } from "../src/log";
import { createAggregatingLogger, noiseKey, startServiceAlive } from "../src/ops/log-hygiene";
import { openLogSink, rotatingFileSink } from "../src/ops/logfile";
import { byteLength, clearSecretIndex, indexSecretValue, redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { BOT, GUILD, OWNER } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("log", () => {
	const clock = { now: () => Date.UTC(2026, 9, 19, 12, 0, 0) };
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-log-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function capture(maxLineBytes?: number) {
		const lines: string[] = [];
		const log = createLogger({ sink: (l) => lines.push(l), clock, redact, ...(maxLineBytes ? { maxLineBytes } : {}) });
		return { lines, log };
	}

	describe("logger", () => {
		test("emits grep-stable key=value lines", () => {
			const { lines, log } = capture();
			log.info("omp_exit", { code: 1, origin: "dm:U1", ok: false, note: "two words", gone: null, skip: undefined });
			expect(lines).toEqual([
				'ts=2026-10-19T12:00:00.000Z level=info event=omp_exit code=1 origin=dm:U1 ok=false note="two words" gone=null',
			]);
		});

		test("newlines and quotes cannot split a line or forge fields", () => {
			const { lines, log } = capture();
			log.warn("evt", { msg: 'a\nlevel=error "x"' });
			expect(lines).toHaveLength(1);
			expect(lines[0]).not.toContain("\n");
		});

		test("reserved and odd keys are neutralised", () => {
			const { lines, log } = capture();
			log.info("evt", { level: "forged", "a b": 1 });
			expect(lines[0]).toBe("ts=2026-10-19T12:00:00.000Z level=info event=evt f_level=forged a_b=1");
		});

		test("every line passes redact: tokens in event, keys, values and objects", () => {
			const { lines, log } = capture();
			log.error("xoxb-TEST-0", {
				token: "xoxb-TEST-0",
				app: "xapp-TEST-0",
				e: "xoxe-TEST-0",
				nested: { k: "sk-ant-TEST-0" },
			});
			const all = lines.join("\n");
			expect(all).not.toMatch(/xox[a-z]-TEST|xapp-TEST|sk-ant-TEST/);
			expect(all).toContain("[REDACTED]");
		});

		test("minLevel filters below the floor, and parseLogLevel reads level names", () => {
			const lines: string[] = [];
			const log = createLogger({ sink: (l) => lines.push(l), clock, redact, minLevel: "warn" });
			log.debug("turn_detail", { tool: "read" });
			log.info("turn_start", { ok: true });
			log.warn("slow_turn", { ms: 100 });
			log.error("turn_failed", { error: "boom" });
			expect(lines.map((l) => /event=(\w+)/.exec(l)?.[1])).toEqual(["slow_turn", "turn_failed"]);
			expect(parseLogLevel("debug")).toBe("debug");
			expect(parseLogLevel("warn")).toBe("warn");
			expect(parseLogLevel("bogus")).toBeUndefined();
			expect(parseLogLevel(undefined)).toBeUndefined();
			const verbose = createLogger({ sink: (l) => lines.push(l), clock, redact, minLevel: "debug" });
			verbose.debug("turn_detail", { tool: "read" });
			expect(lines).toHaveLength(3);
			expect(lines[2]).toContain("event=turn_detail");
		});

		test("ambient context fields join the line; explicit fields win; a throwing provider loses nothing", () => {
			const lines: string[] = [];
			const log = createLogger({
				sink: (l) => lines.push(l),
				clock,
				redact,
				context: () => ({ opRef: "op-1", origin: "dm:U1" }),
			});
			log.info("tool_failed", { error: "boom" });
			log.info("tool_failed", { opRef: "op-9" });
			expect(lines[0]).toContain("event=tool_failed");
			expect(lines[0]).toContain("opRef=op-1");
			expect(lines[0]).toContain("origin=dm:U1");
			expect(lines[1]).toContain("opRef=op-9");
			const throwing = createLogger({
				sink: (l) => lines.push(l),
				clock,
				redact,
				context: () => {
					throw new Error("nope");
				},
			});
			throwing.info("still_here", { ok: true });
			expect(lines[2]).toContain("event=still_here");
		});

		test("ambientOpRef reads the turn from auditContext, and nothing outside a turn", () => {
			const lines: string[] = [];
			const log = createLogger({ sink: (l) => lines.push(l), clock, redact, context: ambientOpRef });
			auditContext.run({ origin: "dm:U1", turn: "op-42" }, () => {
				log.error("dispatch_pending_failed", { error: "boom" });
			});
			log.error("outside_turn", { error: "boom" });
			expect(lines[0]).toContain("event=dispatch_pending_failed");
			expect(lines[0]).toContain("opRef=op-42");
			expect(lines[1]).toContain("event=outside_turn");
			expect(lines[1]).not.toContain("opRef");
		});

		test("an unstringifiable field degrades to a marker instead of dropping the event", () => {
			const { lines, log } = capture();
			const circ: Record<string, unknown> = { a: 1 };
			circ.self = circ;
			log.info("turn_finished", { origin: "dm:U1", detail: circ });
			log.info("quota_checked", { remaining: 10n as unknown as number });
			log.error("sweep_failed", {
				detail: {
					toJSON() {
						throw new Error("nope");
					},
				},
			});
			log.info("normal_after", { ok: true });
			expect(lines).toHaveLength(4);
			expect(lines[0]).toContain("event=turn_finished");
			expect(lines[0]).toContain("origin=dm:U1");
			expect(lines[0]).toContain("[circular]");
			expect(lines[1]).toContain("event=quota_checked");
			expect(lines[1]).toContain("remaining=10");
			expect(lines[2]).toContain("event=sweep_failed");
			expect(lines[2]).toContain("[unstringifiable]");
			expect(lines[3]).toContain("event=normal_after");
		});

		test("injected redact is what runs, and a throwing redact never leaks the payload", () => {
			const lines: string[] = [];
			const log = createLogger({
				sink: (l) => lines.push(l),
				clock,
				redact: () => {
					throw new Error("nope");
				},
			});
			log.info("evt", { secret: "xoxb-TEST-0" });
			expect(lines).toEqual(["ts=2026-10-19T12:00:00.000Z level=error event=log_redact_failed"]);
		});

		test("an indexed secret split by a newline leaves no 16-char fragment in the escaped line", () => {
			const secret = "Qz7Lm2Np9Rt4Vx8Wb3Kd6Hf1Jc5"; // gitleaks:allow (fake secret)
			indexSecretValue(secret);
			try {
				const { lines, log } = capture();
				log.info("evt", { text: `before ${secret.slice(0, 12)}\n${secret.slice(12)} after`, obj: { v: `${secret}` } });
				const line = lines[0] ?? "";
				expect(line).toContain("[REDACTED]");
				for (let start = 0; start + 16 <= secret.length; start++)
					expect(line).not.toContain(secret.slice(start, start + 16));
				expect(line).not.toContain(secret.slice(0, 12));
			} finally {
				clearSecretIndex();
			}
		});

		test("errorFields keeps the message and the first 5 stack frames, skipping the message line", () => {
			const err = new Error("boom");
			err.stack = [
				"Error: boom",
				"at alpha (/a.ts:1:1)",
				"at beta (/b.ts:2:2)",
				"at gamma (/c.ts:3:3)",
				"at delta (/d.ts:4:4)",
				"at epsilon (/e.ts:5:5)",
				"at zeta (/f.ts:6:6)",
				"at eta (/g.ts:7:7)",
			].join("\n");
			expect(errorFields(err)).toEqual({
				error: "boom",
				stack:
					"at alpha (/a.ts:1:1)\nat beta (/b.ts:2:2)\nat gamma (/c.ts:3:3)\nat delta (/d.ts:4:4)\nat epsilon (/e.ts:5:5)",
			});
		});

		test("errorFields without frames or without an Error keeps the message only", () => {
			const bare = new Error("bare");
			bare.stack = "Error: bare";
			expect(errorFields(bare)).toEqual({ error: "bare" });
			expect(errorFields("timeout")).toEqual({ error: "timeout" });
			expect(errorFields(undefined)).toEqual({ error: "undefined" });
		});

		test("errorFields carries the cause chain, at most two levels, and a string cause", () => {
			const inner = new Error("connect ECONNREFUSED 127.0.0.1:11434");
			const outer = new Error("omp did not become ready", { cause: inner });
			outer.stack = "Error: omp did not become ready\nat alpha (/a.ts:1:1)";
			expect(errorFields(outer)).toEqual({
				error: "omp did not become ready",
				stack: "at alpha (/a.ts:1:1)",
				cause: "connect ECONNREFUSED 127.0.0.1:11434",
			});
			const deep = new Error("c");
			const mid2 = new Error("b", { cause: deep });
			const mid1 = new Error("a", { cause: mid2 });
			const top = new Error("top", { cause: mid1 });
			expect(errorFields(top).cause).toBe("a: b");
			expect(errorFields(new Error("plain", { cause: "plain reason" })).cause).toBe("plain reason");
			expect("cause" in errorFields(new Error("no cause"))).toBe(false);
			expect("cause" in errorFields(new Error("weird", { cause: 42 }))).toBe(false);
		});

		test("an error log line carries the cause on one redacted line", () => {
			const { lines, log } = capture();
			const inner = new Error("connect ECONNREFUSED 127.0.0.1:11434");
			const outer = new Error("omp did not become ready", { cause: inner });
			log.error("omp_failed", { ...errorFields(outer) });
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("event=omp_failed");
			expect(lines[0]).toContain("cause=");
			expect(lines[0]).toContain("ECONNREFUSED");
		});

		test("an error log line carries the stack on one redacted line", () => {
			const { lines, log } = capture();
			const err = new Error("boom");
			err.stack = "Error: boom\nat alpha (/a.ts:1:1)\nat beta (xoxb-TEST-0)";
			log.error("sweep_failed", { ...errorFields(err) });
			expect(lines).toHaveLength(1);
			expect(lines[0]).not.toContain("\n");
			expect(lines[0]).toContain("error=boom");
			expect(lines[0]).toContain('stack="at alpha (/a.ts:1:1)\\nat beta ([REDACTED])"');
		});

		test("line byte budget (incl. newline) is applied after redaction", () => {
			const { lines, log } = capture(120);
			log.info("evt", { a: "xoxb-a", pad: "x".repeat(500) });
			const line = lines[0] ?? "";
			expect(byteLength(`${line}\n`)).toBeLessThanOrEqual(120);
			expect(line.endsWith(" truncated=1")).toBe(true);
			expect(line).toContain("[REDACTED]");
		});

		test("a pre-existing world-readable log file is tightened to 0600 on open", () => {
			const logs = join(dir, "logs");
			mkdirSync(logs);
			const path = join(logs, "jabbu.log");
			writeFileSync(path, "old\n");
			chmodSync(path, 0o644);
			const { sink } = openLogSink(dir);
			sink("ts=x level=info event=probe");
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(readFileSync(path, "utf8")).toContain("old\n");
		});

		test("rotatingFileSink tightens an existing 0644 file, so the audit sink is covered too", () => {
			const path = join(dir, "audit.jsonl");
			writeFileSync(path, "");
			chmodSync(path, 0o644);
			rotatingFileSink(path)("line");
			expect(statSync(path).mode & 0o777).toBe(0o600);
		});

		test("file sink writes a 0600 log with no token pattern (grep -c = 0)", () => {
			const { path, sink } = openLogSink(dir);
			const log = createLogger({ sink, clock, redact });
			log.info("startup", { bot: "xoxb-TEST-0", app: "xapp-TEST-0", other: "xoxe-TEST-0" });
			log.error("failure", { err: "auth failed for xoxp-TEST-0" });
			const text = readFileSync(path, "utf8");
			expect(text.split("\n").filter(Boolean)).toHaveLength(2);
			expect(text.match(/xox[a-z]-TEST|xapp-TEST/g)?.length ?? 0).toBe(0);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			if (process.env.JABBU_TEST_LOG_OUT) {
				Bun.write(process.env.JABBU_TEST_LOG_OUT, text);
			}
		});
	});

	describe("log hygiene", () => {
		/** A manual scheduler: `tick()` is the hour passing. */
		function manualSchedule() {
			let fn: (() => void) | undefined;
			let cancelled = false;
			return {
				schedule: (f: () => void) => {
					fn = f;
					return () => {
						cancelled = true;
					};
				},
				tick: () => fn?.(),
				get cancelled() {
					return cancelled;
				},
			};
		}

		function setup() {
			const lines: string[] = [];
			let now = Date.UTC(2026, 9, 30, 0, 0, 0);
			const clk = { now: () => now };
			// The passthrough test below asserts a `debug` line reaches the sink: the default floor is `info`.
			const inner = createLogger({ sink: (l) => lines.push(l), clock: clk, redact, minLevel: "debug" });
			const timer = manualSchedule();
			const log = createAggregatingLogger(inner, { clock: clk, schedule: timer.schedule });
			return {
				lines,
				log,
				timer,
				advance: (ms: number) => {
					now += ms;
				},
				clk,
				inner,
			};
		}

		test("routine drops are counted, not written; the hourly flush writes one log_summary with the counts", () => {
			const { lines, log, timer, advance } = setup();
			for (let i = 0; i < 5; i++) log.info("inbound_dropped", { reason: "bot_message", channel: "C1", ts: `1.${i}` });
			log.info("inbound_dropped", { reason: "not_addressed", channel: "C1", ts: "2.0" });
			expect(lines).toEqual([]);
			advance(3_600_000);
			timer.tick();
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("level=info event=log_summary window_s=3600 total=6");
			expect(lines[0]).toContain("inbound_dropped_bot_message=5");
			expect(lines[0]).toContain("inbound_dropped_not_addressed=1");
			// counters reset: a quiet hour writes nothing
			timer.tick();
			expect(lines).toHaveLength(1);
		});

		test("stranger, unmentioned-peer, partial-edit and subtype drops and boot-time gate closes are folded too", () => {
			const { lines, log, timer, advance } = setup();
			for (const reason of ["not_owner", "not_owner", "peer_not_mentioned", "edit_partial", "subtype"]) {
				log.info("inbound_dropped", { reason, channel: "C1", id: "1" });
			}
			for (const gate of ["sweep_stalled", "backup_age"])
				log.info("gate_incident_resolved", { gate, reason: "closed_at_boot" });
			// A gate that closes after an alert is a signal: it keeps its own line.
			log.info("gate_incident_resolved", { gate: "sweep_stalled" });
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("event=gate_incident_resolved gate=sweep_stalled");
			advance(3_600_000);
			timer.tick();
			expect(lines).toHaveLength(2);
			expect(lines[1]).toContain("event=log_summary window_s=3600 total=7");
			for (const key of ["not_owner=2", "peer_not_mentioned=1", "edit_partial=1", "subtype=1"]) {
				expect(lines[1]).toContain(`inbound_dropped_${key}`);
			}
			expect(lines[1]).toContain("gate_incident_resolved_closed_at_boot=2");
			expect(noiseKey("constructor", { reason: "x" })).toBeUndefined();
			expect(noiseKey("toString", { reason: "x" })).toBeUndefined();
		});

		test("warn/error, other info events and other drop reasons pass through as their own lines", () => {
			const { lines, log } = setup();
			log.warn("inbound_dropped", { reason: "bot_message" });
			log.error("inbound_dropped", { reason: "bot_message" });
			log.info("inbound_dropped", { reason: "log_channel" });
			log.info("inbound_dropped", {});
			log.info("tool_start", { tool: "read" });
			log.debug("inbound_dropped", { reason: "bot_message" });
			expect(lines.map((l) => /level=(\w+) event=(\w+)/.exec(l)?.slice(1).join(":"))).toEqual([
				"warn:inbound_dropped",
				"error:inbound_dropped",
				"info:inbound_dropped",
				"info:inbound_dropped",
				"info:tool_start",
				"debug:inbound_dropped",
			]);
		});

		test("stop cancels the timer and flushes the remaining counts, so a shutdown loses none", () => {
			const { lines, log, timer } = setup();
			log.info("inbound_dropped", { reason: "bot_message" });
			log.stop();
			expect(timer.cancelled).toBe(true);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("inbound_dropped_bot_message=1");
		});

		test("service_alive writes uptime and the snapshot each interval, survives a failing snapshot, stops on cancel", () => {
			const { lines, inner, clk, advance } = setup();
			const timer = manualSchedule();
			let busy = 0;
			const stop = startServiceAlive({
				log: inner,
				clock: clk,
				schedule: timer.schedule,
				snapshot: () => ({ origins: 3, busy: busy++, pending: 0, dispatched: 1 }),
			});
			advance(3_600_000);
			timer.tick();
			expect(lines[0]).toBe(
				"ts=2026-10-30T01:00:00.000Z level=info event=service_alive uptime_s=3600 origins=3 busy=0 pending=0 dispatched=1",
			);
			const broken = manualSchedule();
			startServiceAlive({
				log: inner,
				clock: clk,
				schedule: broken.schedule,
				snapshot: () => {
					throw new Error("db closed");
				},
			});
			broken.tick();
			expect(lines[1]).toContain("event=service_alive");
			expect(lines[1]).toContain("snapshot_error");
			stop();
			expect(timer.cancelled).toBe(true);
		});
	});
});

/** A sink over a file that can be made to fail, capturing both the file and the stderr mirror. */
function harness() {
	const file: string[] = [];
	const err: string[] = [];
	let fail = false;
	let failNote = false;
	const sink = createResilientLogSink(
		(line) => {
			if (fail || (failNote && line.startsWith("log_write_recovered"))) throw new Error("disk full");
			file.push(line);
		},
		(line) => {
			err.push(line);
		},
	);
	return {
		file,
		err,
		sink,
		setFail(value: boolean): void {
			fail = value;
		},
		setFailNote(value: boolean): void {
			failNote = value;
		},
	};
}

describe("createResilientLogSink", () => {
	test("the happy path writes every line to the file and the stderr mirror, with no notes", () => {
		const { file, err, sink } = harness();
		sink("a");
		sink("b");
		expect(file).toEqual(["a", "b"]);
		expect(err).toEqual(["a\n", "b\n"]);
	});

	test("a failure episode warns once, drops counted lines, and recovers with the dropped count (r43 F6)", () => {
		const { file, err, sink, setFail } = harness();
		sink("before");
		setFail(true);
		sink("lost-1");
		sink("lost-2");
		sink("lost-3");
		setFail(false);
		sink("after");
		expect(file).toEqual(["before", "log_write_recovered dropped=3", "after"]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(1);
		expect(err).toContain("log_write_recovered dropped=3\n");
		expect(err.slice(-1)).toEqual(["after\n"]);
	});

	test("a second failure episode warns again: the flag resets on recovery (r43 F6)", () => {
		const { file, err, sink, setFail } = harness();
		setFail(true);
		sink("lost-1");
		setFail(false);
		sink("back");
		setFail(true);
		sink("lost-2");
		setFail(false);
		sink("back-2");
		expect(file).toEqual(["log_write_recovered dropped=1", "back", "log_write_recovered dropped=1", "back-2"]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(2);
	});

	test("a recovery note that itself fails stays failed and counts the note as dropped (r43 F6)", () => {
		const { file, err, sink, setFail, setFailNote } = harness();
		setFail(true);
		sink("lost-1");
		sink("lost-2");
		sink("lost-3");
		setFail(false);
		setFailNote(true);
		sink("probe");
		// The note never landed, so the episode is still open and the note itself is a fourth dropped line.
		expect(file).toEqual([]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(1);
		setFailNote(false);
		sink("after");
		expect(file).toEqual(["log_write_recovered dropped=4", "after"]);
	});
});

describe("log-routing", () => {
	const LOG = "678901234567890123";
	const WORK = "111111111111111111";
	const WORK_THREAD = "711111111111111111";
	const DM = "123456789012345678";
	const DM_MSG = "700000000000000001";
	const clock = { now: () => 1_000_000 };

	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-log-routing-"));
		store = openStore({
			timezone: "Asia/Seoul",
			path: join(dir, "jabbu.db"),
			clock,
			redact,
			logChannel: { discord: LOG },
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** One dispatched owner message on `originKey` answered with `text`; returns the copies written to the log channel. */
	function answer(originKey: string, threadRef: string, text: string, opRef = "op1"): string[] {
		store.ensureOrigin(originKey, `sess/${originKey}`);
		const platformMessageId = `${threadRef}:${opRef}`;
		store.recordInbound({ originKey, platformMessageId, textRef: "do it", threadRef });
		store.markDispatched(platformMessageId, { opRef, entryCursor: null });
		store.recordAnswer({ originKey, opRef, threadRef, parts: [text] });
		return copies();
	}

	const copies = () =>
		store
			.listDeliveries()
			.filter((row) => row.threadRef === `${LOG}:-`)
			.map((row) => row.body);

	describe("completion copies to the log channel", () => {
		test.each(["✅ 완료: 배포 끝", ":white_check_mark: 완료 — 배포 끝"])(
			"a first line starting `%s` is copied once",
			(first) => {
				const body = `${first}\n\n세부 내용`;
				const written = answer(`discord/ch/${WORK}/t/${WORK_THREAD}`, `${WORK}:${WORK_THREAD}`, body);
				expect(written).toHaveLength(1);
				expect(written[0]).toBe(`📒 완료 보고 사본 · <#${WORK}>{{thread-link:${WORK}:${WORK_THREAD}}}\n${body}`);
				// The original answer is delivered unchanged to its own thread.
				expect(
					store.listDeliveries({ originKey: `discord/ch/${WORK}/t/${WORK_THREAD}` }).map((row) => row.body),
				).toContain(body);
			},
		);

		test("a DM answer is labelled DM; a top-level answer carries no thread link; the first non-empty line counts", () => {
			expect(answer(`discord/dm/${DM}`, `${DM}:${DM_MSG}`, "\n\n✅ 완료\nok")[0]).toStartWith(
				`📒 완료 보고 사본 · DM{{thread-link:${DM}:${DM_MSG}}}\n`,
			);
			expect(answer(`discord/dm/${DM}`, `${DM}:-`, "✅ 완료\nok2", "op2")[1]).toStartWith("📒 완료 보고 사본 · DM\n");
		});

		test("a work lane's answer is copied with the lane name, linking its Discord thread", () => {
			expect(answer("jabbu/work/demo", `${WORK}:${WORK_THREAD}`, "✅ 완료: 레인 끝")[0]).toStartWith(
				`📒 완료 보고 사본 · 작업 레인 demo{{thread-link:${WORK}:${WORK_THREAD}}}\n`,
			);
		});

		test("the marker anywhere but the first line, or a different first line, is not copied", () => {
			expect(answer(`discord/dm/${DM}`, `${DM}:1`, "작업합니다\n✅ 완료")).toEqual([]);
			expect(answer(`discord/dm/${DM}`, `${DM}:2`, "완료했습니다", "op2")).toEqual([]);
			expect(answer(`discord/dm/${DM}`, `${DM}:3`, "  ✅ 완료됨", "op3")).toHaveLength(1);
		});

		test("commands, notices and monitor answers are never copied", () => {
			// A chat command's reply (op ref `new:…`) even if it starts with the marker.
			expect(answer(`discord/dm/${DM}`, `${DM}:1`, "✅ 완료 초기화", "new:1")).toEqual([]);
			// A turn failure notice.
			store.ensureOrigin(`discord/dm/${DM}`, "sess");
			store.recordInbound({
				originKey: `discord/dm/${DM}`,
				platformMessageId: `${DM}:4`,
				textRef: "x",
				threadRef: `${DM}:4`,
			});
			store.markDispatched(`${DM}:4`, { opRef: "opf", entryCursor: null });
			store.recordTurnFailure({
				originKey: `discord/dm/${DM}`,
				opRef: "opf",
				threadRef: `${DM}:4`,
				notice: "✅ 완료 아님",
			});
			expect(copies()).toEqual([]);
			// A monitor's answer.
			const monitor = store.monitors.addMonitor({
				name: "daily",
				trigger: { kind: "cron", schedule: "* * * * *", timezone: "UTC" },
				instruction: "x",
				overlap: "queue",
				enabled: true,
			});
			expect(monitor.id).toBeTruthy();
			expect(answer(monitorOrigin(monitor.id), `${DM}:-`, "✅ 완료 모니터")).toEqual([]);
		});

		test("recording the same answer again adds no second copy; without logChannel nothing is copied", () => {
			answer(`discord/dm/${DM}`, `${DM}:${DM_MSG}`, "✅ 완료 한 번");
			store.recordAnswer({
				originKey: `discord/dm/${DM}`,
				opRef: "op1",
				threadRef: `${DM}:${DM_MSG}`,
				parts: ["✅ 완료 한 번"],
			});
			expect(copies()).toHaveLength(1);

			const plain = openStore({ timezone: "Asia/Seoul", path: join(dir, "plain.db"), clock, redact });
			try {
				plain.ensureOrigin(`discord/dm/${DM}`, "sess");
				plain.recordAnswer({
					originKey: `discord/dm/${DM}`,
					opRef: "op1",
					threadRef: `${DM}:${DM_MSG}`,
					parts: ["✅ 완료"],
				});
				expect(plain.listDeliveries()).toHaveLength(1);
			} finally {
				plain.close();
			}
		});

		test("a past slack row's answer is never copied: the Slack platform has no log channel", () => {
			answer("slack/dm/D1", "D1:1700.000001", "✅ 완료 지난 행");
			answer("jabbu/work/slack-lane", "D1:1700.000002", "✅ 완료: 지난 레인", "op2");
			expect(copies()).toEqual([]);
		});
	});

	function makeAdapter(
		transport: FakeDiscordTransport,
		recorded: string[],
		deliveries: ConstructorParameters<typeof DiscordAdapter>[0]["deliveries"] = {
			claimDue: () => [],
			confirm: () => undefined,
			fail: () => undefined,
			defer: () => undefined,
		},
	): DiscordAdapter {
		const adapter = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core: {
				onInbound: (message) => {
					recorded.push(message.text);
					return {};
				},
				onCommand: () => "",
				onAction: () => undefined,
				knowsThread: () => false,
			},
			deliveries,
			ownerUserId: OWNER,
			clock: { now: () => 1_800_000_000_000 },
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
			logChannel: LOG,
		});
		void adapter.start();
		return adapter;
	}

	describe("log channel in the Discord adapter", () => {
		test("an owner message in the log channel never becomes a turn, even with a mention", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: LOG, type: 0, guildId: GUILD });
			transport.setChannel({ id: WORK, type: 0, guildId: GUILD });
			const recorded: string[] = [];
			makeAdapter(transport, recorded);
			const message = (id: string, content: string, channel: string) => ({
				id,
				channel_id: channel,
				guild_id: GUILD,
				author: { id: OWNER, username: "owner" },
				content,
				type: 0,
			});
			await transport.emitMessage(message("700000000000000011", `<@${BOT}> 이거 해줘`, LOG));
			await transport.emitMessage(message("700000000000000012", "답글", LOG));
			expect(recorded).toEqual([]);
			// Other channels still work for a mention.
			await transport.emitMessage(message("700000000000000013", `<@${BOT}> 이거 해줘`, WORK));
			expect(recorded).toEqual(["이거 해줘"]);
		});

		test("the thread-link placeholder of a copy becomes a permalink when it is posted", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: LOG, type: 0, guildId: GUILD });
			transport.setChannel({ id: WORK, type: 0, guildId: GUILD });
			transport.setChannel({ id: WORK_THREAD, type: 11, parentId: WORK, guildId: GUILD });
			const body = `📒 완료 보고 사본 · <#${WORK}>{{thread-link:${WORK}:${WORK_THREAD}}}\n✅ 완료`;
			const queue = [
				{
					deliveryId: 1,
					originKey: `discord/ch/${WORK}/t/${WORK_THREAD}`,
					threadRef: `${LOG}:-`,
					body,
					redelivered: false,
					finishUntracked: false,
				},
			];
			const adapter = makeAdapter(transport, [], {
				claimDue: () => queue.splice(0),
				confirm: () => undefined,
				fail: () => undefined,
				defer: () => undefined,
			});
			await adapter.pumpDeliveries();
			const first = transport.calls.find((c) => c.method === "createMessage");
			expect(first && "content" in first ? first.content : "").toBe(
				`📒 완료 보고 사본 · <#${WORK}> · [스레드 보기](https://discord.com/channels/${GUILD}/${WORK_THREAD}/${WORK_THREAD})\n✅ 완료`,
			);
		});
	});

	describe("the live log file deleted from outside (#43)", () => {
		test("writes keep landing and no archive is lost", () => {
			const path = join(dir, "jabbu.log");
			const sink = rotatingFileSink(path, { maxBytes: 100, files: 3 });
			const line = (n: number) => `L${String(n).padStart(2, "0")}${"x".repeat(36)}`; // 39 bytes + newline = 40
			for (let n = 1; n <= 6; n++) sink(line(n));
			const logs = () => readdirSync(dir).filter((name) => name.startsWith("jabbu.log"));
			expect(logs().sort()).toEqual(["jabbu.log", "jabbu.log.1", "jabbu.log.2"]);
			const archived = [readFileSync(`${path}.1`, "utf8"), readFileSync(`${path}.2`, "utf8")];
			rmSync(path);

			// The counter still says the live file is full: the next write must start a fresh live file, not rotate.
			sink(line(7));
			expect(readFileSync(path, "utf8")).toBe(`${line(7)}\n`);
			expect([readFileSync(`${path}.1`, "utf8"), readFileSync(`${path}.2`, "utf8")]).toEqual(archived);

			for (let n = 8; n <= 12; n++) sink(line(n));
			expect(logs().sort()).toEqual(["jabbu.log", "jabbu.log.1", "jabbu.log.2"]);
			expect(readFileSync(path, "utf8")).toBe(`${line(11)}\n${line(12)}\n`);
		});
	});
});
