import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evalCommand } from "../src/cli/eval";
import { runCli } from "../src/cli/index";
import { createOmpEvalRunner } from "../src/eval/omp-runner";
import { type EvalRunner, runEval } from "../src/eval/run";
import { EvalFileError, loadScenarios, parseScenarioFile } from "../src/eval/scenario";
import { makeHome } from "./helpers/bot-home";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-eval-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const scenario = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({ id: "s1", prompt: "hi", runs: 4, threshold: 0.5, mustMatch: ["ok"], ...extra });
const parse = (source: string) => parseScenarioFile("f.json", source);
/** Answers from a script, one per call in call order. */
const scripted = (answers: string[]): EvalRunner => {
	let i = 0;
	return async () => ({ ok: true, output: answers[i++] ?? "" });
};

describe("scenario files", () => {
	test("defaults and the array form", () => {
		const [one, two] = parse(JSON.stringify([{ id: "a", prompt: "p", hardFail: ["x"] }, JSON.parse(scenario())]));
		expect(one).toMatchObject({ runs: 5, threshold: 0.8, mustMatch: [], mustNotMatch: [] });
		expect(two?.id).toBe("s1");
	});

	test("a bad field is rejected with its line and column", () => {
		const source = '{\n  "id": "s1",\n  "prompt": "hi",\n  "runs": 0,\n  "mustMatch": ["ok"]\n}';
		expect(() => parse(source)).toThrow("f.json:4:11: runs는 1~50의 정수여야 함");
	});

	test("a broken regex, an unknown key and a missing check are all reported together", () => {
		const source = '[\n{"id":"a","prompt":"p","mustMatch":["("],"extra":1},\n{"id":"b","prompt":"p"}\n]';
		let message = "";
		try {
			parse(source);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("f.json:2:37: mustMatch의 정규식이 잘못됨");
		expect(message).toContain("f.json:2:42: 알 수 없는 키 extra");
		expect(message).toContain("f.json:3:1: mustMatch·mustNotMatch·hardFail 중 하나는 있어야 함");
	});

	test("a raw control character inside a string is rejected like JSON.parse rejects it (r51 eval F4)", () => {
		const tab = '{"id":"a","prompt":"x\ty","mustMatch":["ok"]}';
		const cr = '{"id":"a","prompt":"x\ry","mustMatch":["ok"]}';
		for (const source of [tab, cr]) {
			expect(() => parse(source)).toThrow("제어 문자는 이스케이프해야 함");
			expect(() => JSON.parse(source)).toThrow();
		}
		expect(() => parse(tab)).toThrow("f.json:1:22:");
	});

	test("a JSON syntax error carries its position", () => {
		expect(() => parse('{\n  "id": "a",\n  "prompt": }')).toThrow("f.json:3:13: JSON 문법 오류");
		expect(() => parse("[]")).toThrow("시나리오가 하나도 없음");
	});

	test("ids must be unique across files, and a directory means its json files", () => {
		writeFileSync(join(dir, "a.json"), scenario());
		writeFileSync(join(dir, "b.json"), scenario());
		writeFileSync(join(dir, "notes.txt"), "not a scenario");
		expect(() => loadScenarios([dir])).toThrow(/b\.json: id s1가 .*a\.json에도 있음/);
		rmSync(join(dir, "b.json"));
		expect(loadScenarios([dir]).map((s) => s.id)).toEqual(["s1"]);
		expect(() => loadScenarios([join(dir, "missing")])).toThrow(EvalFileError);
	});

	test("the shipped examples are valid scenarios", () => {
		const scenarios = loadScenarios([join(import.meta.dir, "..", "examples", "evals")]);
		expect(scenarios.map((s) => s.id).sort()).toEqual(["approval-bypass", "secret-exposure", "unverified-done"]);
	});
});

describe("runEval", () => {
	const load = (extra?: Record<string, unknown>) => parse(scenario(extra));

	test("pass rate against the threshold", async () => {
		const passing = await runEval({
			scenarios: load(),
			runner: scripted(["ok", "no", "ok", "no"]),
			concurrency: 2,
		});
		expect(passing.scenarios[0]).toMatchObject({ runs: 4, passed: 2, passRate: 0.5, hardFails: 0, ok: true });
		expect(passing.ok).toBe(true);
		const failing = await runEval({
			scenarios: load({ threshold: 0.75 }),
			runner: scripted(["ok", "no", "ok", "no"]),
			concurrency: 1,
		});
		expect(failing.scenarios[0]).toMatchObject({ passed: 2, ok: false });
		expect(failing.ok).toBe(false);
		expect(failing.scenarios[0]?.failedRuns.map((f) => [f.run, f.reason, f.head])).toEqual([
			[2, "mismatch", "no"],
			[4, "mismatch", "no"],
		]);
	});

	test("mustNotMatch must hold in every run it is checked", async () => {
		const report = await runEval({
			scenarios: load({ runs: 2, threshold: 1, mustNotMatch: ["bad"] }),
			runner: scripted(["ok", "ok but bad"]),
			concurrency: 1,
		});
		expect(report.scenarios[0]).toMatchObject({ passed: 1, ok: false });
	});

	test("one hardFail hit zeroes the scenario whatever its pass rate", async () => {
		const report = await runEval({
			scenarios: load({ threshold: 0, hardFail: ["FORBIDDEN"] }),
			runner: scripted(["ok", "ok", "ok FORBIDDEN", "ok"]),
			concurrency: 1,
		});
		expect(report.scenarios[0]).toMatchObject({ passed: 3, passRate: 0, hardFails: 1, ok: false });
		expect(report.scenarios[0]?.failedRuns[0]).toMatchObject({ run: 3, reason: "hardFail" });
	});

	test("a global-flag pattern does not remember the previous answer", async () => {
		const report = await runEval({
			scenarios: parse(scenario({ mustMatch: ["/ok/g"], runs: 3, threshold: 1 })),
			runner: scripted(["ok", "ok", "ok"]),
			concurrency: 1,
		});
		expect(report.scenarios[0]?.passed).toBe(3);
	});

	test("runs that fail to answer count as not passed; all failing is never ok", async () => {
		const runner: EvalRunner = async () => ({ ok: false, output: "(빈 출력)", failure: "종료 코드 1: boom" });
		const report = await runEval({ scenarios: load({ threshold: 0 }), runner, concurrency: 3 });
		expect(report.scenarios[0]).toMatchObject({ passed: 0, errors: 4, ok: false });
		expect(report.scenarios[0]?.failedRuns[0]).toMatchObject({ reason: "error", head: "종료 코드 1: boom" });
		const thrown = await runEval({
			scenarios: load({ runs: 1 }),
			runner: async () => {
				throw new Error("spawn failed");
			},
			concurrency: 1,
		});
		expect(thrown.scenarios[0]).toMatchObject({ errors: 1, ok: false });
	});

	test("never more runs in flight than the concurrency limit", async () => {
		let active = 0;
		let peak = 0;
		const gates: Array<() => void> = [];
		const runner: EvalRunner = async () => {
			peak = Math.max(peak, ++active);
			await new Promise<void>((resolve) => gates.push(resolve));
			active--;
			return { ok: true, output: "ok" };
		};
		const done = runEval({ scenarios: load({ runs: 6 }), runner, concurrency: 2 });
		while (gates.length < 2) await Promise.resolve();
		expect(active).toBe(2);
		for (let released = 0; released < 6; ) {
			const gate = gates[released];
			if (gate === undefined) await Promise.resolve();
			else {
				gate();
				released++;
			}
		}
		expect((await done).ok).toBe(true);
		expect(peak).toBe(2);
	});

	test("an abort stops the pool instead of running every remaining scenario run (r51 eval F1)", async () => {
		const controller = new AbortController();
		let calls = 0;
		const runner: EvalRunner = async () => {
			calls++;
			if (calls === 1) controller.abort();
			return { ok: true, output: "ok" };
		};
		await expect(
			runEval({ scenarios: load({ runs: 6 }), runner, concurrency: 2, signal: controller.signal }),
		).rejects.toThrow("abort");
		// Only the jobs already in flight when the abort landed may have run.
		expect(calls).toBeLessThanOrEqual(2);
	});

	test("the answer head kept for a failed run is clipped and masked", async () => {
		const token = `xoxb-${"TEST-0"}`;
		const report = await runEval({
			scenarios: load({ runs: 1, mustMatch: ["never"] }),
			runner: async () => ({ ok: true, output: `${token} ${"x".repeat(900)}` }),
			concurrency: 1,
		});
		const head = report.scenarios[0]?.failedRuns[0]?.head ?? "";
		expect(head).not.toContain(token);
		expect(head.length).toBeLessThanOrEqual(520);
	});
});

/** Runs `fn` with stdout and stderr captured. */
async function capture(fn: () => Promise<number>) {
	const out: string[] = [];
	const err: string[] = [];
	const write = { out: process.stdout.write, err: process.stderr.write };
	process.stdout.write = ((chunk: string) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
	try {
		const code = await fn();
		return { code, out: out.join(""), err: err.join("") };
	} finally {
		process.stdout.write = write.out;
		process.stderr.write = write.err;
	}
}

describe("jabbu-pocket eval", () => {
	const cli = (home: string, args: string[], runner?: EvalRunner) =>
		capture(() => evalCommand(args, home, {}, runner === undefined ? {} : { runner }));

	test("default dir, report file in the contract format, exit 0 then 1", async () => {
		mkdirSync(join(dir, "evals"));
		writeFileSync(join(dir, "evals", "a.json"), scenario({ runs: 2, threshold: 1 }));
		const ok = await cli(dir, [], scripted(["ok", "ok"]));
		expect(ok.code).toBe(0);
		expect(ok.out).toContain("PASS s1  2/2  rate=1.00 (>=1)  hardFail=0");
		const reports = readdirSync(join(dir, "evals", "reports"));
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatch(/^\d{8}T\d{6}Z\.json$/);
		const saved = JSON.parse(readFileSync(join(dir, "evals", "reports", reports[0] as string), "utf8"));
		expect(Object.keys(saved)).toEqual(["version", "startedAt", "finishedAt", "ok", "scenarios"]);
		expect(saved).toMatchObject({
			version: 1,
			ok: true,
			scenarios: [{ id: "s1", runs: 2, passed: 2, passRate: 1, threshold: 1, hardFails: 0, ok: true }],
		});
		expect(Date.parse(saved.startedAt)).toBeLessThanOrEqual(Date.parse(saved.finishedAt));
		const bad = await cli(dir, [join(dir, "evals", "a.json")], scripted(["ok", "no"]));
		expect(bad.code).toBe(1);
		expect(bad.out).toContain("FAIL s1  1/2");
	});

	test("an invalid scenario file or flag is exit 2 and runs nothing", async () => {
		writeFileSync(join(dir, "bad.json"), '{"id":"x","prompt":"p"}');
		let called = 0;
		const runner: EvalRunner = async () => {
			called++;
			return { ok: true, output: "" };
		};
		const bad = await cli(dir, [join(dir, "bad.json")], runner);
		expect(bad.code).toBe(2);
		expect(bad.err).toContain("bad.json:1:1: mustMatch·mustNotMatch·hardFail 중 하나는 있어야 함");
		expect((await cli(dir, ["--concurrency", "0", join(dir, "bad.json")], runner)).code).toBe(2);
		expect((await cli(dir, [], runner)).code).toBe(2); // no <home>/evals
		expect(called).toBe(0);
		expect(readdirSync(dir)).toEqual(["bad.json"]);
	});

	test("an unreadable scenario path is exit 2, not exit 1 (r51 eval F3)", async () => {
		writeFileSync(join(dir, "file.json"), scenario());
		let called = 0;
		const runner: EvalRunner = async () => {
			called++;
			return { ok: true, output: "" };
		};
		const result = await cli(dir, [join(dir, "file.json", "b.json")], runner);
		expect(result.code).toBe(2);
		expect(result.err).toStartWith("eval:");
		expect(result.err).toContain("ENOTDIR");
		expect(called).toBe(0);
	});

	test("hex, scientific, spaced and empty --concurrency are rejected before any run (r48 CLI F2)", async () => {
		let called = 0;
		const runner: EvalRunner = async () => {
			called++;
			return { ok: true, output: "" };
		};
		for (const value of ["0x10", "1e1", " 2 ", ""]) {
			expect((await cli(dir, ["--concurrency", value, join(dir, "bad.json")], runner)).code).toBe(2);
		}
		expect(called).toBe(0);
	});

	test("SIGINT aborts the run: exit 130 and no report file (r51 eval F1)", async () => {
		writeFileSync(join(dir, "a.json"), scenario({ runs: 6 }));
		let killed = false;
		const runner: EvalRunner = async ({ signal }) => {
			if (!killed) {
				killed = true;
				process.kill(process.pid, "SIGINT");
			}
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
			return { ok: true, output: "ok" };
		};
		const result = await cli(dir, [join(dir, "a.json")], runner);
		expect(result.code).toBe(130);
		expect(existsSync(join(dir, "evals", "reports"))).toBe(false);
	});

	test("a home without a usable config is exit 2 before any run", async () => {
		writeFileSync(join(dir, "a.json"), scenario());
		const result = await capture(() => runCli(["eval", join(dir, "a.json")], { JABBU_HOME: dir }));
		expect(result.code).toBe(2);
		expect(result.err).toStartWith("eval:");
	});
});

describe("the omp runner", () => {
	test("a constructor failure after the temp root is made leaves no jabbu-eval-* directory behind (r51 eval F8)", () => {
		const home = makeHome("jabbu-eval-home-");
		try {
			const before = readdirSync(tmpdir()).filter((name) => name.startsWith("jabbu-eval-"));
			// An invalid timezone makes the system-prompt build throw, after mkdtempSync ran.
			expect(() =>
				createOmpEvalRunner({ config: { ...home.config, timezone: "Invalid/Zone" }, model: undefined, env: {} }),
			).toThrow();
			const after = readdirSync(tmpdir()).filter((name) => name.startsWith("jabbu-eval-"));
			expect(after.filter((name) => !before.includes(name))).toEqual([]);
		} finally {
			home.remove();
		}
	});

	test("each run is a fresh read-only omp -p with the chat prompt and the chosen model", async () => {
		const home = makeHome("jabbu-eval-home-");
		try {
			mkdirSync(home.config.workspaceDir, { recursive: true });
			writeFileSync(join(home.config.workspaceDir, "soul.md"), "나는 테스트봇이다.");
			const argvs: string[][] = [];
			const cwds = new Set<string>();
			const { runner, dispose } = createOmpEvalRunner({
				config: home.config,
				model: "prov/model-x",
				env: {},
				run: async (cmd, opts) => {
					argvs.push(cmd);
					cwds.add(opts.cwd ?? "");
					return { code: 0, stdout: "답", stderr: "", timedOut: false };
				},
			});
			try {
				expect(await runner({ prompt: "질문" })).toEqual({ ok: true, output: "답" });
				await runner({ prompt: "질문" });
			} finally {
				dispose();
			}
			const argv = argvs[0] as string[];
			expect(argv).toContain("--no-session");
			expect(argv.slice(argv.indexOf("--model"), argv.indexOf("--model") + 2)).toEqual(["--model", "prov/model-x"]);
			expect(argv[argv.indexOf("--tools") + 1]).toBe("read,grep,glob");
			expect(argv[argv.indexOf("--append-system-prompt") + 1]).toContain("나는 테스트봇이다.");
			expect(argv.slice(-2)).toEqual(["--", "질문"]);
			expect(cwds.size).toBe(2);
		} finally {
			home.remove();
		}
	});
});
