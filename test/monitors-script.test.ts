import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { MAX_SCRIPT_OUTPUT_CHARS, MAX_SCRIPT_STDERR_TAIL_CHARS, runScript } from "../src/monitors/script";
import { REDACTED } from "../src/redact";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { writeExecScript } from "./helpers/write-exec-script";

// A steady met script check must not log `monitor_script fired=true` every interval: for `fire: "edge"` with
// the state already `met`, nothing is claimed, so there is nothing to log — the same steady-state rule the code
// already applies to quiet unmet checks. A `fire: "every"` met check always claims, so it still logs each time.
describe("monitors-script-log", () => {
	const MINUTE = 60_000;

	let rig: MonitorRig;
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitors-script-log-");
	});
	afterEach(() => rig.cleanup());

	const scriptLines = (monitorId: string): string[] =>
		rig.logLines.filter((line) => line.includes("event=monitor_script ") && line.includes(`monitor=${monitorId} `));

	describe("monitors: steady met script checks", () => {
		test.each([
			{ name: "an edge check that stays met logs its first fire once and then stays quiet", fire: "edge", logged: 1 },
			{ name: "an every check that stays met logs — and claims — on every interval", fire: "every", logged: 3 },
		] as const)("$name", async ({ fire, logged }) => {
			const { store, clock } = rig;
			const script = rig.writeScript("met.sh", "#!/bin/sh\nexit 0\n");
			const monitor = store.monitors.addMonitor({
				name: fire,
				trigger: { kind: "script", command: [script], intervalMs: MINUTE, fire },
				instruction: "x",
				overlap: "queue",
				enabled: true,
			});
			store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
			for (let i = 0; i < 3; i++) {
				clock.advance(MINUTE);
				await rig.tick();
			}
			expect(scriptLines(monitor.id)).toHaveLength(logged);
			expect(scriptLines(monitor.id).every((line) => line.includes("fired=true"))).toBe(true);
			expect(store.monitors.listEvents()).toHaveLength(logged);
		});
	});
});

// `stop()` must abort an in-flight script check like it aborts cron commands: otherwise the daemon's shutdown
// waits on `idle()` for up to the 60s script timeout, and a check that finishes during the drain still claims and
// dispatches into a router that has stopped accepting. After `stop()` no new check may start either.
describe("monitors-script-stop", () => {
	const MINUTE = 60_000;

	let rig: MonitorRig;
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitors-script-stop-");
	});
	afterEach(() => rig.cleanup());

	/** Resolves when `idle()` does; rejects after the bound, so a shutdown that waits out the script fails fast. */
	async function idleBefore(ms: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				rig.scheduler.idle(),
				new Promise<void>((_, reject) => {
					timer = setTimeout(() => reject(new Error("idle timed out")), ms);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	const marker = () => join(rig.dir, "started.txt");
	const starts = (): number => {
		try {
			return readFileSync(marker(), "utf8")
				.trim()
				.split("\n")
				.filter((line) => line !== "").length;
		} catch {
			return 0;
		}
	};

	/** Resolves once the slow script has started `n` times: the marker file is the event, the timer only bounds the wait. */
	const START_BOUND_MS = 10_000;
	async function waitForStarts(n: number): Promise<void> {
		if (starts() >= n) return;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				watcher.close();
				reject(new Error(`slow script did not start ${n} time(s)`));
			}, START_BOUND_MS);
			const watcher = watch(rig.dir, () => {
				if (starts() < n) return;
				clearTimeout(timer);
				watcher.close();
				resolve();
			});
			// The marker may have landed between the check above and the watch: re-check after attaching.
			if (starts() >= n) {
				clearTimeout(timer);
				watcher.close();
				resolve();
			}
		});
	}

	function addSlowScriptMonitor() {
		// Marks its start, then sleeps far past the idle bound: without an abort the shutdown waits it out.
		const script = rig.writeScript("slow.sh", `#!/bin/sh\necho started >> "${marker()}"\nsleep 30\n`);
		return rig.store.monitors.addMonitor({
			name: "slow",
			trigger: { kind: "script", command: [script], intervalMs: MINUTE },
			instruction: "check the thing",
			overlap: "queue",
			enabled: true,
		});
	}

	describe("monitors: script checks on stop()", () => {
		test("stop() aborts an in-flight check: idle resolves at once and nothing is claimed", async () => {
			const monitor = addSlowScriptMonitor();
			rig.clock.advance(MINUTE);
			await rig.scheduler.tick(); // the check starts; the tick itself does not wait for it
			await waitForStarts(1);

			rig.scheduler.stop();
			await idleBefore(3000);
			expect(starts()).toBe(1);
			expect(rig.store.monitors.listEvents()).toEqual([]);
			expect(rig.store.monitors.getMonitor(monitor.id)?.lastScriptState).toBeNull();
			expect(rig.store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(0);
			expect(rig.logLines.filter((line) => line.includes("event=monitor_script_aborted"))).toHaveLength(1);
			expect(rig.logLines.filter((line) => line.includes("event=monitor_script "))).toEqual([]);
		});

		test("no new check starts after stop(), even once the interval has passed", async () => {
			const monitor = addSlowScriptMonitor();
			const cursorBefore = rig.store.monitors.getMonitor(monitor.id)?.cursorAt;
			rig.clock.advance(MINUTE);
			await rig.scheduler.tick();
			await waitForStarts(1);
			// The first tick moved the cursor to the check's start time.
			expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).not.toBe(cursorBefore);

			rig.scheduler.stop();
			await idleBefore(3000);
			// The aborted check restores the cursor, so the next tick would re-run the check — but no new
			// check starts while stopping, even once the interval has passed.
			expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(cursorBefore);
			rig.clock.advance(MINUTE);
			await rig.tick();
			expect(starts()).toBe(1);
			expect(rig.store.monitors.getMonitor(monitor.id)?.cursorAt).toBe(cursorBefore);
			expect(rig.store.monitors.listEvents()).toEqual([]);
		});
	});
});

// The monitor script payload and stderr tail cuts must not split a surrogate pair: the head cap and the
// keep-the-gate cut drop only a trailing high half, and the stderr tail drops only a leading low half.
describe("monitors-script-surrogate", () => {
	const tempDir = useTempDirs();

	const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
	const TRUNCATION_MARK = "\n...[truncated]...\n";

	let dir: string;
	beforeEach(() => {
		dir = tempDir("jabbu-monitors-script-surrogate-");
	});
	const writeScript = (name: string, body: string): string => writeExecScript(dir, name, body);

	test("the stdout payload cap drops only the trailing high half", async () => {
		const text = `${"A".repeat(MAX_SCRIPT_OUTPUT_CHARS - 1)}😀${"Z".repeat(30)}`;
		const script = writeScript("head.sh", `#!/bin/sh\nprintf '%s' '${text}'\nexit 0\n`);
		const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
		expect(result.fired).toBe(true);
		expect(LONE.test(result.stdout)).toBe(false);
		expect(result.stdout).toBe("A".repeat(MAX_SCRIPT_OUTPUT_CHARS - 1));
	});

	test("the keep-the-gate cut drops only the high half and the wake gate survives", async () => {
		const gate = JSON.stringify({ wakeAgent: false });
		const keep = MAX_SCRIPT_OUTPUT_CHARS - gate.length - TRUNCATION_MARK.length;
		const text = `${"A".repeat(keep - 1)}😀${"Z".repeat(40)}\n${gate}`;
		const script = writeScript("gate.sh", `#!/bin/sh\nprintf '%s' '${text}'\nexit 0\n`);
		const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
		expect(result.fired).toBe(true);
		expect(result.wakeOff).toBe(true);
		expect(LONE.test(result.stdout)).toBe(false);
		expect(result.stdout).toBe(`${"A".repeat(keep - 1)}${TRUNCATION_MARK}${gate}`);
	});

	test("the stderr tail drops only the leading low half", async () => {
		const text = `${"X".repeat(20)}😀${"B".repeat(MAX_SCRIPT_STDERR_TAIL_CHARS - 1)}`;
		const script = writeScript("tail.sh", `#!/bin/sh\nprintf '%s' '${text}' >&2\nexit 0\n`);
		const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
		expect(result.fired).toBe(true);
		expect(LONE.test(result.stderr)).toBe(false);
		expect(result.stderr).toBe("B".repeat(MAX_SCRIPT_STDERR_TAIL_CHARS - 1));
	});
});

// Redaction runs before the payload and stderr cuts: a token straddling a cap is masked whole, never cut in half.
describe("monitors-script-redact", () => {
	const tempDir = useTempDirs();
	// Fake token shape assembled at runtime: ghp_ + 36 chars.
	const FAKE_TOKEN = `ghp_${"T".repeat(36)}`;
	const BODY_FRAGMENT = "T".repeat(8);

	let dir: string;
	beforeEach(() => {
		dir = tempDir("jabbu-monitors-script-redact-");
	});
	const run = async (body: string) => {
		const script = writeExecScript(dir, "check.sh", body);
		return runScript([script], { scriptsRoot: dir, cwd: dir });
	};
	const fill = (char: string, count: number): string => `head -c ${count} /dev/zero | tr '\\0' '${char}'`;

	test("a token that straddles the payload cap is masked, not cut in half", async () => {
		const result = await run(`#!/bin/sh\n${fill("a", 7990)}\nprintf '%s' '${FAKE_TOKEN}'\nprintf '\\n'\n`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(REDACTED);
		expect(result.stdout).not.toContain(BODY_FRAGMENT);
		expect(result.stdout).not.toContain("ghp_");
	});

	test("the same token is masked before the head buffer overflow path cuts it", async () => {
		const result = await run(
			`#!/bin/sh\n${fill("a", 7950)}\nprintf '%s' '${FAKE_TOKEN}'\n${fill("b", 4 * 1024 * 1024 + 4096)}\nprintf '\\nfinal-line\\n'\n`,
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(REDACTED);
		expect(result.stdout).not.toContain(BODY_FRAGMENT);
		expect(result.stdout).not.toContain("ghp_");
		expect(result.stdout.length).toBeLessThanOrEqual(8000);
		expect(result.stdout).toContain("final-line");
	});

	test("a token that straddles the stderr tail boundary is masked", async () => {
		const result = await run(
			`#!/bin/sh\nprintf 'err ' >&2\nprintf '%s' '${FAKE_TOKEN}' >&2\n${fill("s", 1980)} >&2\nprintf '\\n' >&2\necho done\n`,
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("done");
		expect(result.stderr).toContain(REDACTED);
		expect(result.stderr).not.toContain(BODY_FRAGMENT);
		expect(result.stderr).not.toContain("ghp_");
	});
});
