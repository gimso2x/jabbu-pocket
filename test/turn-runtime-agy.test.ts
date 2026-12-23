import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { type AgyAccountEntry, AgyAccountPool } from "../src/omp/agy-account-pool";
import { resolveAgyExecutable } from "../src/omp/agy-acp-client";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { AGY_ENTRIES_CAP, AgyEntryLog } from "../src/omp/agy-entries";
import { emptyNoticeScan } from "../src/omp/agy-notice";
import { planAgyQuotaSwitch, type QuotaSwitchPlan } from "../src/omp/agy-resume";
import { OmpDriverError, type OmpEntry } from "../src/omp/driver";
import { redact } from "../src/redact";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const tempDirs: string[] = [];
const tempDir = (): string => trackedTempDir(tempDirs, "jabbu-agy-turn-");
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const ACCT_A: AgyAccountEntry = { name: "acct-a", tier: "primary", appDataDir: "acct-a" };
const ACCT_B: AgyAccountEntry = { name: "acct-b", tier: "primary", appDataDir: "acct-b" };

const toolCall = (command: string): OmpEntry => ({
	id: "call",
	type: "message",
	message: {
		role: "assistant",
		content: [{ type: "toolCall", id: "c1", name: "run_command", arguments: { CommandLine: command } }],
	},
});

/** Plans a quota switch for a turn of `turnLength` entries that opens with one shell call. */
function planTurn(command: string, turnLength: number): QuotaSwitchPlan {
	const log = new AgyEntryLog();
	log.push({ id: "earlier", type: "message", message: { role: "user", content: "earlier turn" } });
	const start = log.endIndex;
	log.push(toolCall(command));
	for (let i = 1; i < turnLength; i++) {
		log.push({ id: `e-${i}`, type: "message", message: { role: "assistant", content: "progress" } });
	}
	return planAgyQuotaSwitch(
		{ options: { autoResumeMidTurn: true }, turnEntries: (from) => log.sliceFrom(from) },
		{
			originalPrompt: "original request",
			abortRequested: false,
			hadToolCall: true,
			quotaSwitches: 0,
			midTurnResumes: 0,
			entryStartIndex: start,
			rateLimit: "429",
			usage: { calls: 1 },
			switching: false,
			...emptyNoticeScan(),
		},
		ACCT_A,
		ACCT_B,
		{ size: () => 2, soonestReset: () => undefined } as unknown as AgyAccountPool,
		1_000,
	);
}

describe("mid-turn auto-resume against the entry window", () => {
	test("a turn whose start was trimmed away is not resumed", () => {
		const plan = planTurn("git push origin main", AGY_ENTRIES_CAP + 1);
		expect(plan.action).toBe("fail");
		if (plan.action === "fail") expect(plan.error).toContain("[자동 재개 건너뜀: empty_turn_entries]");
	});

	test("a turn that exactly fills the window keeps its first tool call in the gate", () => {
		const unsafe = planTurn("git push origin main", AGY_ENTRIES_CAP);
		expect(unsafe.action).toBe("fail");
		if (unsafe.action === "fail") expect(unsafe.error).toContain("[자동 재개 건너뜀: unsafe_command]");
		expect(planTurn("ls", AGY_ENTRIES_CAP)).toMatchObject({ action: "retry", mode: "midturn_resume" });
	});

	test("a short turn resumes after safe calls only", () => {
		expect(planTurn("ls", 3)).toMatchObject({ action: "retry", mode: "midturn_resume" });
		expect(planTurn("git push origin main", 3).action).toBe("fail");
	});
});

describe("agy executable checks", () => {
	const executableFile = (path: string, body: string): string => {
		writeFileSync(path, body);
		chmodSync(path, 0o755);
		return path;
	};

	test("a directory is not an executable, given directly or through a symlink", () => {
		const root = tempDir();
		const dir = join(root, "agy");
		mkdirSync(dir);
		symlinkSync(dir, join(root, "link"));
		for (const given of [dir, join(root, "link")]) {
			expect(() => resolveAgyExecutable(given, {})).toThrow(OmpDriverError);
			expect(() => resolveAgyExecutable(given, {})).toThrow("agy executable not found or not executable");
		}
	});

	test("a symlink to a regular executable stays valid", () => {
		const root = tempDir();
		const link = join(root, "link");
		symlinkSync(executableFile(join(root, "agy"), "#!/bin/sh\n"), link);
		expect(resolveAgyExecutable(link, {})).toBe(link);
	});

	test("a PATH lookup skips a directory named like the executable", () => {
		const root = tempDir();
		mkdirSync(join(root, "a", "agy"), { recursive: true });
		mkdirSync(join(root, "b"));
		const real = executableFile(join(root, "b", "agy"), "#!/bin/sh\n");
		expect(resolveAgyExecutable("agy", { PATH: `${join(root, "a")}:${join(root, "b")}` })).toBe(real);
	});

	test("an executable the system cannot run fails the start as a driver error", async () => {
		const root = tempDir();
		const driver = new AgyOmpDriver({
			agyExecutable: executableFile(join(root, "agy"), ""),
			cwd: join(root, "workspace"),
			sessionDir: join(root, "sessions"),
			baseEnv: { HOME: root, PATH: "/usr/bin:/bin" },
		});
		const error = await driver.start().then(
			() => undefined,
			(cause: unknown) => cause,
		);
		expect(error).toBeInstanceOf(OmpDriverError);
		expect(error).toMatchObject({ code: "rpc_error" });
		await driver.stop();
	});

	test("a switch to another account that cannot be spawned does not send the old session to it later", async () => {
		const root = tempDir();
		const accounts = join(root, "accounts");
		const geminiDir = join(root, ".gemini");
		mkdirSync(accounts);
		mkdirSync(geminiDir);
		writeFileSync(
			join(accounts, "order"),
			"acct1 agy/gemini-pro-orchestrator-neon\nacct2 agy/gemini-pro-orchestrator-neon\n",
		);
		for (const name of ["acct1", "acct2"])
			writeFileSync(join(accounts, `${name}.token`), JSON.stringify({ fake: name }), { mode: 0o600 });
		const lines: string[] = [];
		const now = (): number => 1_795_500_000_000;
		const log = createLogger({ sink: (line) => lines.push(line), clock: { now }, redact });
		const pool = new AgyAccountPool({
			config: () => ({ dir: accounts }),
			statePath: join(root, "quota.json"),
			geminiDir,
			now,
			log,
		});
		const script = join(import.meta.dir, "helpers", "fake-agy.ts");
		const working = `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`;
		const agy = executableFile(join(root, "agy"), working);
		const requests = join(root, "requests.log");
		writeFileSync(requests, "");
		const driver = new AgyOmpDriver({
			agyExecutable: agy,
			cwd: join(root, "workspace"),
			sessionDir: join(root, "sessions"),
			accounts: pool,
			now,
			log,
			env: { FAKE_AGY_LOG: requests },
			baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});
		await driver.start();
		const first = (await driver.openSession()).sessionId;
		pool.markExhausted("acct1", now() + 60_000);
		executableFile(agy, "");
		await expect(driver.prompt("hello")).rejects.toBeInstanceOf(OmpDriverError);
		executableFile(agy, working);
		await driver.prompt("again");
		expect((await driver.state()).sessionId).not.toBe(first);
		expect(readFileSync(requests, "utf8")).not.toContain("session/load");
		expect(
			lines.some((line) => line.includes("event=agy.acp.account_pointer_reset") && line.includes("from=acct1")),
		).toBe(true);
		await driver.stop();
	});
});
