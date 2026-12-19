import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/index";
import { loadConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import { PENDING_ALERT_AFTER } from "../src/daemon/daemon-constants";
import { auditContext, createDispatchAudit, describeCall, installProcessAudit } from "../src/dispatch/audit";
import { realProcessRunner } from "../src/dispatch/omp";
import { buildDispatchTool } from "../src/dispatch/tool";
import { createLogger } from "../src/log";
import { clearFreeze, createFreezeProbe, freezePath, readFreeze, writeFreeze } from "../src/ops/freeze";
import { collectGates, ORIGIN_SILENT_MS } from "../src/ops/gates";
import { CONTINUE_PROMPT } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import { SKILL_REVIEW_ORIGIN } from "../src/review/skills";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { isRoot } from "./helpers/privileges";
import { echoes } from "./helpers/turn-prompt";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-freeze-"));
});

afterEach(() => {
	installProcessAudit(undefined);
	rmSync(dir, { recursive: true, force: true });
});

const warns = (): { lines: string[]; log: { warn(event: string, fields?: Record<string, unknown>): void } } => {
	const lines: string[] = [];
	return { lines, log: { warn: (event) => void lines.push(event) } };
};

describe("FROZEN file", () => {
	test("write → read → clear; a repeated freeze keeps the original since and replaces the reason", () => {
		expect(readFreeze(dir)).toBeUndefined();
		const first = writeFreeze(dir, { reason: "  키 유출\n의심 ", by: "cli", now: Date.parse("2026-10-30T01:00:00Z") });
		expect(first).toEqual({ since: "2026-10-30T01:00:00.000Z", reason: "키 유출 의심", by: "cli" });
		expect(statSync(freezePath(dir)).mode & 0o777).toBe(0o600);
		const again = writeFreeze(dir, { reason: "조사 중", by: "cli", now: Date.parse("2026-10-30T09:00:00Z") });
		expect(again.since).toBe(first.since);
		expect(readFreeze(dir)?.reason).toBe("조사 중");
		expect(clearFreeze(dir)).toBe(true);
		expect(readFreeze(dir)).toBeUndefined();
		expect(clearFreeze(dir)).toBe(false);
	});

	test("clearing a freeze also stamps unfrozen-from with the freeze's start (the unfreeze grace's lower bound)", () => {
		writeFreeze(dir, { reason: "maintenance", by: "cli", now: Date.parse("2026-11-12T01:00:00Z") });
		expect(clearFreeze(dir, Date.parse("2026-11-12T01:05:00Z"))).toBe(true);
		expect(readFileSync(join(dir, "unfrozen-at"), "utf8").trim()).toBe("2026-11-12T01:05:00.000Z");
		expect(readFileSync(join(dir, "unfrozen-from"), "utf8").trim()).toBe("2026-11-12T01:00:00.000Z");
	});

	test("lifting an unreadable FROZEN clears a stale unfrozen-from instead of stamping it", () => {
		writeFileSync(join(dir, "unfrozen-from"), "2026-11-10T01:00:00.000Z\n");
		writeFileSync(freezePath(dir), "{not json");
		expect(clearFreeze(dir, Date.parse("2026-11-12T01:00:00Z"))).toBe(true);
		expect(existsSync(join(dir, "unfrozen-from"))).toBe(false);
		expect(readFileSync(join(dir, "unfrozen-at"), "utf8").trim()).toBe("2026-11-12T01:00:00.000Z");
	});

	test("a FROZEN directory: freeze fails with a clear error and no tmp, unfreeze removes it and stamps unfrozen-at (J-4)", () => {
		mkdirSync(join(freezePath(dir), "inner"), { recursive: true });
		expect(readFreeze(dir)).toBeDefined();
		expect(() => writeFreeze(dir, { reason: "dir", by: "cli", now: Date.now() })).toThrow(
			/FROZEN is not a regular file.*jabbu-pocket unfreeze/,
		);
		expect(existsSync(`${freezePath(dir)}.tmp`)).toBe(false);
		expect(readFreeze(dir)).toBeDefined(); // still frozen (fail closed)

		expect(clearFreeze(dir, Date.parse("2026-11-12T01:00:00Z"))).toBe(true);
		expect(existsSync(freezePath(dir))).toBe(false);
		expect(readFileSync(join(dir, "unfrozen-at"), "utf8").trim()).toBe("2026-11-12T01:00:00.000Z");
	});

	// skipIf(isRoot): root removes a 0o500 dir, and clearFreeze has no rm seam to fail it another way
	// biome-ignore format: keeps the reason link on the skip line
	test.skipIf(isRoot)("a failed unfreeze does not stamp unfrozen-at (J-4)", () => { // root ignores permission bits, so this setup cannot fail
		const locked = join(freezePath(dir), "locked");
		mkdirSync(locked, { recursive: true });
		writeFileSync(join(locked, "f"), "x");
		chmodSync(locked, 0o500); // FROZEN cannot be removed
		try {
			expect(() => clearFreeze(dir)).toThrow();
		} finally {
			chmodSync(locked, 0o700);
		}
		expect(existsSync(join(dir, "unfrozen-at"))).toBe(false);
		expect(readFreeze(dir)).toBeDefined();
	});

	test("an unparseable FROZEN still means frozen (fail closed)", () => {
		writeFileSync(freezePath(dir), "{not json");
		expect(readFreeze(dir)).toBeDefined();
	});

	test("a dangling FROZEN symlink still means frozen (fail closed) and unfreeze clears it", () => {
		symlinkSync(join(dir, "missing-target"), freezePath(dir));
		expect(readFreeze(dir)).toEqual({ since: "unknown", reason: "FROZEN unreadable", by: "unknown" });
		expect(clearFreeze(dir)).toBe(true);
		expect(readFreeze(dir)).toBeUndefined();
	});

	// skipIf(isRoot): root bypasses chmod 0o000 so lstat cannot fail with EACCES
	// biome-ignore format: keeps the reason link on the skip line
	test.skipIf(isRoot)("an unreadable parent directory fails closed as frozen", () => { // root ignores permission bits, so this setup cannot fail
		const lockedHome = join(dir, "locked-home");
		mkdirSync(lockedHome);
		chmodSync(lockedHome, 0o000);
		try {
			expect(readFreeze(lockedHome)).toEqual({ since: "unknown", reason: "FROZEN unreadable", by: "unknown" });
		} finally {
			chmodSync(lockedHome, 0o700);
		}
	});

	test("the probe re-reads after its cache window, so a freeze or unfreeze lands within seconds", () => {
		let now = 1_000;
		const probe = createFreezeProbe(dir, () => now, 2_000);
		expect(probe()).toBeUndefined();
		writeFreeze(dir, { by: "cli", now });
		expect(probe()).toBeUndefined();
		now += 2_000;
		expect(probe()).toBeDefined();
		clearFreeze(dir);
		now += 2_000;
		expect(probe()).toBeUndefined();
	});
});

describe("dispatch audit", () => {
	test("describeCall names the ssh target and the remote command, local calls are `local`", () => {
		const ssh = describeCall([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=8",
			"me@box",
			"--",
			"'git'",
			"'agent'",
			"'list'",
		]);
		expect(ssh).toEqual({ host: "me@box", argv0: "ssh", text: "'git' 'agent' 'list'" });
		expect(describeCall(["git", "agent", "list"])).toEqual({
			host: "local",
			argv0: "git",
			text: "git agent list",
		});
	});

	test("describeCall reads the target after `--` (ssh <opts> -- <host> <cmd>, the offsite form)", () => {
		expect(describeCall(["ssh", "-o", "BatchMode=yes", "--", "host2", "ls"])).toEqual({
			host: "host2",
			argv0: "ssh",
			text: "ls",
		});
	});

	test("a line carries host, masked capped command, short hash, rc and ms; origin comes from the context", () => {
		const lines: string[] = [];
		const audit = createDispatchAudit({
			homeDir: dir,
			log: warns().log,
			now: () => Date.parse("2026-10-30T01:02:03Z"),
			sink: (line) => lines.push(line),
		});
		// Assembled at runtime so secret scanners (gitleaks) do not flag the fixture; the value is unchanged.
		const token = ["xoxb", "1234567890", "abcdefghijklmnop"].join("-");
		auditContext.run({ origin: `discord/dm/${OWNER_DM}`, turn: "op-7" }, () =>
			audit.record(
				["ssh", "-o", "BatchMode=yes", "wsl", "--", "echo", token, "x".repeat(1_000)],
				{ code: 7, timedOut: false },
				42,
			),
		);
		audit.record(["git", "agent", "list"], { code: null, timedOut: true }, 5);
		const first = JSON.parse(lines[0] as string);
		expect(first).toMatchObject({
			ts: "2026-10-30T01:02:03.000Z",
			host: "wsl",
			argv0: "ssh",
			rc: 7,
			ms: 42,
			origin: `discord/dm/${OWNER_DM}`,
			turn: "op-7",
		});
		expect(first.cmd).not.toContain(token);
		expect(first.cmd.length).toBeLessThanOrEqual(301);
		expect(first.cmdSha256).toMatch(/^[0-9a-f]{16}$/);
		const second = JSON.parse(lines[1] as string);
		expect(second).toMatchObject({ host: "local", argv0: "git", rc: null, timedOut: true });
		expect(second.origin).toBeUndefined();
		expect(second.turn).toBeUndefined();
	});

	test("writes 0600 JSONL under <home>/logs through the real process runner", async () => {
		installProcessAudit(createDispatchAudit({ homeDir: dir, log: warns().log }));
		const result = await realProcessRunner(["sh", "-c", "exit 3"], {});
		expect(result.code).toBe(3);
		const file = join(dir, "logs", "dispatch-audit.jsonl");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const entry = JSON.parse(readFileSync(file, "utf8").trim());
		expect(entry).toMatchObject({ host: "local", argv0: "sh", rc: 3 });
	});

	test("a write failure warns once and never blocks the call", async () => {
		writeFileSync(join(dir, "logs"), "a file where the directory should be");
		const { lines, log } = warns();
		installProcessAudit(createDispatchAudit({ homeDir: dir, log }));
		for (let n = 0; n < 3; n++) {
			expect((await realProcessRunner(["sh", "-c", "echo ok"], {})).stdout.trim()).toBe("ok");
		}
		expect(lines).toEqual(["dispatch_audit_write_failed"]);
	});
});

describe("jabbu_dispatch under freeze", () => {
	const noop = { info() {}, warn() {} };
	function tool(frozen: () => ReturnType<typeof readFreeze>) {
		const calls: string[][] = [];
		const built = buildDispatchTool({
			originKey: `discord/dm/${OWNER_DM}`,
			ompExecutable: "omp",
			homeDir: dir,
			workspaceDir: dir,
			dispatchHosts: () => ({ wsl: { ssh: "wsl-ssh" } }),
			frozen,
			run: async (cmd) => {
				calls.push(cmd);
				return { code: 0, stdout: "done", timedOut: false };
			},
			log: noop,
		});
		return { built, calls };
	}

	test("frozen: every mode is refused with a 동결 error and nothing runs; unfrozen runs again", async () => {
		const state = { value: readFreeze(dir) };
		const { built, calls } = tool(() => state.value);
		state.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
		const signal = new AbortController().signal;
		for (const params of [{ task: "빌드" }, { mode: "worker", name: "a", task: "x" }, { host: "wsl", name: "a" }]) {
			await expect(built.execute(params, { signal })).rejects.toThrow(/동결/);
		}
		expect(calls).toEqual([]);
		state.value = undefined;
		expect(await built.execute({ task: "빌드" }, { signal })).toBe("done");
		expect(calls).toHaveLength(1);
	});
});

describe("gate and CLI", () => {
	test("the frozen gate is open exactly while FROZEN exists, with the reason in the detail", () => {
		const gate = () => collectGates({ homeDir: dir, now: Date.now() }).find((g) => g.name === "frozen");
		expect(gate()).toMatchObject({ state: "closed", detail: "off" });
		writeFreeze(dir, { reason: "key leak", by: "cli", now: Date.now() });
		expect(gate()?.state).toBe("open");
		expect(gate()?.detail).toContain("reason=key_leak");
		clearFreeze(dir);
		expect(gate()?.state).toBe("closed");
	});

	test("qa-l #16: an unfrozen-at that is a directory or a FIFO makes unfreeze exit 1 with the errno, FROZEN kept", async () => {
		const stamp = join(dir, "unfrozen-at");
		for (const kind of ["dir", "fifo"] as const) {
			writeFreeze(dir, { reason: "x", by: "cli", now: Date.now() });
			if (kind === "dir") mkdirSync(stamp);
			else expect(Bun.spawnSync(["mkfifo", stamp]).exitCode).toBe(0);
			const err: string[] = [];
			const write = process.stderr.write.bind(process.stderr);
			process.stderr.write = ((chunk: string) => {
				err.push(String(chunk));
				return true;
			}) as typeof process.stderr.write;
			let code: number;
			try {
				code = await runCli(["unfreeze"], { JABBU_HOME: dir });
			} finally {
				process.stderr.write = write;
			}
			expect(code).toBe(1);
			expect(err.join("")).toContain(`unfreeze: ${stamp}: ${kind === "dir" ? "EISDIR" : "EINVAL"}`);
			expect(readFreeze(dir)).toBeDefined();
			rmSync(stamp, { recursive: true, force: true });
			rmSync(freezePath(dir), { force: true });
		}
	});

	test("jabbu-pocket freeze / gates --json / unfreeze round trip", async () => {
		const out: string[] = [];
		const write = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string) => {
			out.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			const env = { JABBU_HOME: dir, JABBU_TEST_HOOKS: "1", JABBU_TEST_HOST_LOAD: "idle", JABBU_TEST_STATFS: "roomy" };
			expect(await runCli(["freeze", "--reason", "test"], env)).toBe(0);
			expect(readFreeze(dir)?.reason).toBe("test");
			expect(await runCli(["gates", "--json"], env)).toBe(1);
			const gates = JSON.parse(out.at(-1) as string).gates as Array<{ name: string; state: string }>;
			expect(gates.find((g) => g.name === "frozen")?.state).toBe("open");
			expect(await runCli(["unfreeze"], env)).toBe(0);
			expect(existsSync(freezePath(dir))).toBe(false);
			expect(out.at(-1)).toBe("unfrozen\n");
		} finally {
			process.stdout.write = write;
		}
	});
});

describe("daemon under freeze", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	beforeEach(() => {
		home = makeHome("jabbu-freeze-daemon-");
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	test("owner conversation turns still get answered and status reports FROZEN", async () => {
		writeFreeze(home.dir, { reason: "test", by: "cli", now: Date.now() });
		const sessions = new FakeSessionStore();
		const transport = new WaitingDiscordTransport();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: "안녕" });
		await transport.waitForPosts((posted) => echoes("안녕")(posted));
		expect(daemon.status().frozen?.reason).toBe("test");
	});

	test("leftover skillReviewTurns in config.json warns unknown_key and still boots", async () => {
		const configPath = join(home.dir, "config.json");
		const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(configPath, JSON.stringify({ ...parsed, skillReviewTurns: 10 }), { mode: 0o600 });
		const loaded = loadConfig(home.dir, { checkTokens: false });
		expect(loaded.warnings).toContainEqual({ field: "skillReviewTurns", reason: "unknown_key" });

		const transport = new WaitingDiscordTransport();
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: loaded,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	test("!distill does not start a skill review while frozen (skill_review_skipped_frozen)", async () => {
		writeFreeze(home.dir, { reason: "test", by: "cli", now: Date.now() });
		const sessions = new FakeSessionStore();
		const transport = new WaitingDiscordTransport();
		const lines: string[] = [];
		const origins: string[] = [];
		const clock = { now: () => Date.now() };
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (origin, sessionDir) => {
				origins.push(origin);
				return new FakeOmpDriver({ sessionDir, store: sessions });
			},
		});
		await daemon.start();
		await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: "!distill" });
		await transport.waitForPosts((posted) => posted.includes("동결 중"));
		expect(origins).not.toContain(SKILL_REVIEW_ORIGIN);
		expect(lines.filter((line) => line.includes("event=skill_review_skipped_frozen"))).toHaveLength(1);
		expect(daemon.drainCounts().turns).toBe(0);
	});
});

describe("autonomous rows under freeze", () => {
	const realNow = Date.now;
	let home: TestHome;
	let daemon: Daemon | undefined;
	let lines: string[];
	let started: string[];
	let waiters: Set<() => void>;
	let t: number;

	beforeEach(() => {
		home = makeHome("jabbu-freeze-hold-");
		lines = [];
		started = [];
		waiters = new Set();
		t = realNow();
		// The freeze probe reads `Date.now` captured at construction: a fake lets a test cross its cache window.
		Date.now = () => t;
	});
	afterEach(async () => {
		Date.now = realNow;
		await daemon?.stop();
		home.remove();
	});

	const seed = (rows: Array<{ originKey: string; id: string; text: string; injected?: boolean }>) => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => t });
		for (const row of rows) {
			store.ensureOrigin(row.originKey, join(home.dir, "sess", row.originKey.replace(/\W/g, "_")));
			store.recordInbound({
				originKey: row.originKey,
				platformMessageId: row.id,
				textRef: row.text,
				threadRef: row.id,
				...(row.injected === true ? { injected: true } : {}),
			});
		}
		store.close();
	};
	const boot = async (): Promise<Daemon> => {
		const sessions = new FakeSessionStore();
		const clock = { now: () => t };
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					for (const wake of [...waiters]) wake();
				},
				clock,
				redact,
			}),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			pendingRetryMs: 60_000,
			driverFactory: (origin, sessionDir) => {
				started.push(origin);
				return new FakeOmpDriver({ sessionDir, store: sessions });
			},
		});
		await daemon.start();
		return daemon;
	};
	const waitForStarted = (count: number): Promise<void> => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (started.length < count) return;
			clearTimeout(timer);
			waiters.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			waiters.delete(check);
			reject(new Error(`only ${started.length} turns started`));
		}, 4_000);
		waiters.add(check);
		check();
		return promise;
	};
	const stateOf = (id: string) => daemon?.store.getInbound(id)?.state;
	const MONITOR = { originKey: "monitor/m1", id: "monitor:m1:1", text: "tick" };
	const LANE = { originKey: `discord/dm/${OWNER_DM}`, id: "lane:l1:nudge:1", text: "자동 재촉" };

	test("AC-1/AC-5: start frozen leaves monitor and lane rows pending with no turn and no retry or alert; after the unfreeze the first sweep dispatches them even under 60s old", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([MONITOR, LANE]);
		const d = await boot();
		expect(started).toEqual([]);
		expect(stateOf(MONITOR.id)).toBe("pending");
		expect(stateOf(LANE.id)).toBe("pending");

		// More sweeps than the alert threshold, each past the retry age: nothing is retried, nothing is reported.
		for (let i = 0; i < PENDING_ALERT_AFTER + 2; i++) {
			t += 61_000;
			await d.sweep();
		}
		expect(started).toEqual([]);
		expect(lines.some((line) => /event=(pending_retry_failed|pending_dispatch_notified)/.test(line))).toBe(false);
		expect(d.store.recordAlertIncident("dispatch:monitor/m1", "x", t)).toMatchObject({ count: 1 });
		d.store.resolveAlertIncidents("dispatch:monitor/m1");

		// A row younger than the retry age when the freeze lifts is still resumed by the very next sweep.
		d.store.recordInbound({ originKey: LANE.originKey, platformMessageId: "lane:l1:nudge:2", textRef: "새 지시" });
		clearFreeze(home.dir);
		t += 3_000;
		await d.sweep();
		await waitForStarted(2);
		expect(started.sort()).toEqual([LANE.originKey, MONITOR.originKey].sort());
	});

	test("AC-6: an owner !stop while frozen leaves the held autonomous row pending", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([LANE]);
		const d = await boot();
		await d.inject({ origin: LANE.originKey, asOwner: true, text: "!stop" });
		expect(stateOf(LANE.id)).toBe("pending");
		await d.inject({ origin: LANE.originKey, asOwner: true, text: "!queue" });
		expect(started).toEqual([]);
	});

	// An injected `[자동 후속` apply report is autonomous work (I18/D20): held while frozen, never the owner's own text.
	const FOLLOWUP = { originKey: LANE.originKey, id: "inj:1", text: "[자동 후속] 재시작 후속 확인", injected: true };
	const OWNER_LOOKALIKE = { originKey: LANE.originKey, id: "owner:1", text: "[자동 후속 흉내] 내가 직접 쓴 글" };

	test("auto-followup under freeze: an injected [자동 후속 row stays pending with no turn, an owner row with the same prefix still runs", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([FOLLOWUP, OWNER_LOOKALIKE]);
		await boot();
		await waitForStarted(1);
		expect(stateOf(FOLLOWUP.id)).toBe("pending");
		expect(started).toEqual([LANE.originKey]);
	});

	test("auto-followup under freeze: an injected row without the prefix runs", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([{ originKey: LANE.originKey, id: "inj:2", text: "다음 작업 진행해 줘", injected: true }]);
		await boot();
		await waitForStarted(1);
		expect(started).toEqual([LANE.originKey]);
	});

	test("auto-followup under freeze: after the unfreeze the first sweep dispatches the held row", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([FOLLOWUP]);
		const d = await boot();
		expect(started).toEqual([]);
		clearFreeze(home.dir);
		t += 3_000;
		await d.sweep();
		await waitForStarted(1);
		expect(started).toEqual([LANE.originKey]);
	});

	// The row a restart-cut [자동 후속] turn leaves behind (recovery stamps the prefix, test/recovery.test.ts).
	const CUT_FOLLOWUP = {
		originKey: LANE.originKey,
		id: "cut-inj:1",
		text: `[자동 후속] ${CONTINUE_PROMPT}`,
		injected: true,
	};

	test("restart-cut auto-followup under freeze: the resume row stays pending with no turn; after the unfreeze the first sweep delivers it", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([CUT_FOLLOWUP]);
		const d = await boot();
		expect(started).toEqual([]);
		expect(stateOf(CUT_FOLLOWUP.id)).toBe("pending");
		clearFreeze(home.dir);
		t += 3_000;
		await d.sweep();
		await waitForStarted(1);
		expect(started).toEqual([LANE.originKey]);
	});

	test("restart-cut auto-followup without a freeze: the resume row continues at once", async () => {
		seed([CUT_FOLLOWUP]);
		await boot();
		await waitForStarted(1);
		expect(started).toEqual([LANE.originKey]);
	});

	test("auto-followup under freeze: origin_silent does not count the held row", async () => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: t });
		seed([FOLLOWUP]);
		await boot();
		const gate = collectGates({ homeDir: home.dir, now: t + 2 * ORIGIN_SILENT_MS }).find(
			(g) => g.name === "origin_silent",
		);
		expect(stateOf(FOLLOWUP.id)).toBe("pending");
		expect(gate).toMatchObject({ state: "closed", detail: "waiting=0" });
	});
});
