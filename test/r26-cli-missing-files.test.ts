import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { versionCommand } from "../src/cli/index";
import { openBotStore } from "../src/core/origin";
import { startIpcServer } from "../src/daemon/ipc";
import { writeQuotaLift } from "../src/ops/quota-gate";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";
import { emptyStatus } from "./helpers/status-report";

describe("r26-cli-f3", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f3-");
		openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
	});
	afterEach(() => home.remove());

	/** A well-formed daemon status report, shaped like `isStatusReport` requires. */
	const GOOD_STATUS = {
		ok: true,
		status: emptyStatus({
			ompVersion: "omp/9.9.9-fake",
		}),
	};

	describe("r26 F3: status with a malformed daemon answer", () => {
		test("a daemon answering garbage is named on stderr instead of silently reported as stopped", async () => {
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({ ok: true, status: { bogus: 1 } }));
			try {
				const run = await runMain(home.dir, ["status"]);
				expect(run.code, run.stderr).toBe(0);
				expect(run.stderr).toContain("malformed");
				// The database fallback still prints, and it says the daemon is stopped.
				expect(run.stdout).toContain("데몬 중지");
			} finally {
				server.stop();
			}
		});

		test("no daemon at all stays silent about malformed answers", async () => {
			const run = await runMain(home.dir, ["status"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stderr).not.toContain("malformed");
			expect(run.stdout).toContain("데몬 중지");
		});

		test("a well-formed daemon answer is used as-is, with no malformed warning", async () => {
			const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => GOOD_STATUS);
			try {
				const run = await runMain(home.dir, ["status"]);
				expect(run.code, run.stderr).toBe(0);
				expect(run.stderr).not.toContain("malformed");
				expect(run.stdout).toContain("omp/9.9.9-fake");
				expect(run.stdout).toContain("실행 중");
			} finally {
				server.stop();
			}
		});
	});
});

describe("r26-cli-f4", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r26-f4-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** Runs `fn` with stdout/stderr writes captured (restored afterwards, also on throw). */
	function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
		const out: string[] = [];
		const err: string[] = [];
		const realOut = process.stdout.write;
		const realErr = process.stderr.write;
		process.stdout.write = ((chunk: unknown) => {
			out.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: unknown) => {
			err.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			return { code: fn(), stdout: out.join(""), stderr: err.join("") };
		} finally {
			process.stdout.write = realOut;
			process.stderr.write = realErr;
		}
	}

	describe("r26 F4: --version on an unreadable or malformed package.json", () => {
		test("malformed package.json names the file and exits 1 instead of throwing raw", () => {
			const bad = join(dir, "package.json");
			writeFileSync(bad, "{bad json");
			const run = capture(() => versionCommand(bad));
			expect(run.code).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("--version: cannot read");
			expect(run.stderr).toContain(bad);
			expect(run.stderr).not.toMatch(/^--version: SyntaxError/);
		});

		test("a missing package.json also exits 1 with the file named", () => {
			const missing = join(dir, "package.json");
			const run = capture(() => versionCommand(missing));
			expect(run.code).toBe(1);
			expect(run.stderr).toContain("--version: cannot read");
			expect(run.stderr).toContain(missing);
		});

		test("a readable package.json still prints its version and exits 0", () => {
			const good = join(dir, "package.json");
			writeFileSync(good, JSON.stringify({ version: "9.9.9" }));
			const run = capture(() => versionCommand(good));
			expect(run.code).toBe(0);
			expect(run.stdout).toBe("jabbu-pocket 9.9.9\n");
			expect(run.stderr).toBe("");
		});

		test("a readable package.json without a version prints unknown", () => {
			const noVersion = join(dir, "package.json");
			writeFileSync(noVersion, JSON.stringify({ name: "x" }));
			const run = capture(() => versionCommand(noVersion));
			expect(run.code).toBe(0);
			expect(run.stdout).toBe("jabbu-pocket unknown\n");
		});
	});
});

describe("r26-cli-f8", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-r26-f8-");
	});
	afterEach(() => home.remove());

	describe("r26 F8: quota clear on a nonexistent home", () => {
		test("clear refuses a missing home directory with exit 1, like lift does", async () => {
			const missing = join(home.dir, "missing");
			const clear = await runMain(missing, ["quota", "clear"]);
			expect(clear.code, clear.stderr).toBe(1);
			expect(clear.stdout).toBe("");
			expect(clear.stderr).toBe(`quota clear: home directory does not exist: ${missing}\n`);
			const clearOne = await runMain(missing, ["quota", "clear", "anthropic"]);
			expect(clearOne.code).toBe(1);
			expect(clearOne.stderr).toContain("home directory does not exist");
		});

		test("lift on the same missing home also exits 1 (control)", async () => {
			const missing = join(home.dir, "missing");
			const lift = await runMain(missing, ["quota", "lift"]);
			expect(lift.code).toBe(1);
			expect(lift.stderr).toContain("home directory does not exist");
		});

		test("clear on an existing home with no lift file still reports count=0 and exits 0", async () => {
			const run = await runMain(home.dir, ["quota", "clear"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stdout).toBe("quota_cleared provider=* count=0\n");
		});

		test("clear on an existing home still clears a real lift file", async () => {
			const at = Date.now();
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: at + 60_000, now: at });
			const run = await runMain(home.dir, ["quota", "clear", "anthropic"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stdout).toBe("quota_cleared provider=anthropic count=1\n");
		});
	});
});
