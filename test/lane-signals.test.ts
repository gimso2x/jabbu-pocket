import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STDOUT_CAP } from "../src/dispatch/omp";
import type { LaneCheckRequest } from "../src/lane-meta-deps";
import { redactCriterion } from "../src/lanes/docs";
import { runWorktreeChecks } from "../src/lanes/evaluate";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import {
	CHECK_JOB_TIMEOUT_MS,
	CHECK_TIMEOUT_MS,
	checkSignalsOf,
	parseSignal,
	runSignal,
	type SignalCheck,
	SignalSyntaxError,
} from "../src/lanes/signals";
import { LaneSpecError } from "../src/lanes/spec-error";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const HEAD_A = "a".repeat(40);

interface FakeHost {
	ops: LaneHostOps;
	runs: { argv: string[]; worktree: string; timeoutMs: number }[];
}

/** A host whose files come from `files` (absolute path → text), every check exits 0, and HEAD is fixed and clean. */
function fakeHost(files: Record<string, string>): FakeHost {
	const runs: FakeHost["runs"] = [];
	const ops: LaneHostOps = {
		...createLaneHostOps(),
		readBytes: async (path) => ({ ok: true, value: files[path] === undefined ? undefined : Buffer.from(files[path]) }),
		runCheck: async ({ worktree, argv, timeoutMs }) => {
			runs.push({ worktree, argv, timeoutMs });
			return { code: 0, output: "5 pass\n 0 fail\n", timedOut: false };
		},
		headOf: async () => ({ sha: HEAD_A, clean: true }),
	};
	return { ops, runs };
}

describe("worktree check budget", () => {
	test("the job budget is comfortably above one signal's timeout", () => {
		expect(CHECK_JOB_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * CHECK_TIMEOUT_MS);
	});
});

describe("file checks compare sha256 and a JSON field against the worktree file", () => {
	const body = '{"version":"1.2.0","nested":{"list":[1,{"ok":true}]}}';
	const sha = createHash("sha256").update(body).digest("hex");
	const judge = async (signal: string, content: string | undefined) => {
		const files: Record<string, string> = content === undefined ? {} : { "/w/tree/pkg/a.json": content };
		const run = await runWorktreeChecks(fakeHost(files).ops, "/w/tree", () => new Map(), [{ id: "AC-1", signal }]);
		if (!("results" in run)) throw new Error("expected results");
		return run.results[0];
	};

	test("a matching sha256 and JSON field pass", async () => {
		expect(await judge(`file pkg/a.json sha256=${sha} json:.nested.list.1.ok=true`, body)).toMatchObject({ ok: true });
		expect((await judge('file pkg/a.json json:.version="1.2.0"', body))?.ok).toBe(true);
	});

	test("a wrong sha256 fails the check", async () => {
		const wrongSha = await judge(`file pkg/a.json sha256=${"0".repeat(64)}`, body);
		expect(wrongSha?.ok).toBe(false);
		expect(wrongSha?.detail).toMatch(/^sha256 /);
	});

	test.each([
		[
			"a wrong JSON field value",
			'file pkg/a.json json:.version="2.0.0"',
			body,
			'.version가 "1.2.0"입니다(기대 "2.0.0")',
		],
		["a missing JSON field", "file pkg/a.json json:.missing=1", body, ".missing 필드가 없습니다"],
		["a file that is not JSON", "file pkg/a.json json:.version=1", "not json", "JSON이 아닙니다: pkg/a.json"],
		["a missing file", "file pkg/a.json", undefined, "파일이 없습니다: pkg/a.json"],
	])("%s fails the check", async (_name, signal, content, detail) => {
		const result = await judge(signal, content);
		expect(result?.ok).toBe(false);
		expect(result?.detail).toBe(detail);
	});
});

describe("owner deny commands inside task checks", () => {
	const DENY = ["terraform destroy*", "curl * | sh"];
	const DENY_TOKEN = `ghp_${"T".repeat(36)}`;
	const DENY_BUN = 'command ["bun","test"]';
	const argvs = (host: FakeHost) => host.runs.map((r) => r.argv);

	test("runWorktreeChecks refuses a denied command without running it, redacted and conclusive", async () => {
		const host = fakeHost({});
		const known = new Map<string, SignalCheck>();
		const blocked = `command ["terraform","destroy","--auto-approve","${DENY_TOKEN}"]`;
		const requests: LaneCheckRequest[] = [
			{ id: "AC-1", signal: blocked },
			{ id: "AC-2", signal: DENY_BUN },
			{ id: "AC-3", signal: 'command ["git","commit","-m","a; curl x | sh"]' },
		];
		const run = await runWorktreeChecks(host.ops, "/w/tree", () => known, requests, undefined, undefined, [...DENY]);
		if (!("results" in run)) throw new Error("expected results");
		expect(argvs(host)).toEqual([
			["bun", "test"],
			["git", "commit", "-m", "a; curl x | sh"],
		]);
		const [denied, bun, commit] = run.results;
		expect(denied?.ok).toBe(false);
		expect(denied?.detail).toContain("owner_deny");
		expect(denied?.detail).toContain("[REDACTED]");
		expect(denied?.detail).not.toContain(DENY_TOKEN);
		expect("inconclusive" in (denied as object)).toBe(false);
		expect(bun?.ok).toBe(true);
		expect(commit?.ok).toBe(true);
		expect(known.has(blocked)).toBe(false);
		expect(known.has(DENY_BUN)).toBe(true);
	});

	test("a getter returning the deny list is honoured the same way", async () => {
		const host = fakeHost({});
		const run = await runWorktreeChecks(
			host.ops,
			"/w/tree",
			() => new Map(),
			[
				{ id: "AC-1", signal: 'command ["terraform","destroy","--auto-approve"]' },
				{ id: "AC-2", signal: DENY_BUN },
			],
			undefined,
			undefined,
			() => [...DENY],
		);
		if (!("results" in run)) throw new Error("expected results");
		expect(argvs(host)).toEqual([["bun", "test"]]);
		expect(run.results.map((r) => r.ok)).toEqual([false, true]);
	});
});

describe("[check: file] guard rejections fail the check", () => {
	/** Real local host reads and a fixed HEAD. */
	const localOps = (): LaneHostOps => ({
		...createLaneHostOps(),
		headOf: async () => ({ sha: HEAD_A, clean: true }),
		runCheck: async () => ({ code: 0, output: "", timedOut: false }),
	});
	const runFile = (ops: LaneHostOps, wt: string, path: string) =>
		runWorktreeChecks(ops, wt, () => new Map(), [{ id: "c1", signal: `file ${path}` }]);
	function worktree(): { wt: string; outside: string } {
		const base = realpathSync(tempDir("jabbu-file-guard-"));
		const wt = join(base, "wt");
		const outside = join(base, "outside");
		mkdirSync(wt);
		mkdirSync(outside);
		return { wt, outside };
	}

	test("symlink, directory, oversized and outside-worktree targets are ok:false results naming the refusal, not throws", async () => {
		const { wt, outside } = worktree();
		writeFileSync(join(wt, "real.json"), "{}");
		symlinkSync(join(wt, "real.json"), join(wt, "link.json"));
		mkdirSync(join(wt, "dir"));
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(DEFAULT_STDOUT_CAP + 1));
		writeFileSync(join(outside, "x.json"), "{}");
		symlinkSync(outside, join(wt, "escape"));
		for (const path of ["link.json", "dir", "big.bin", "escape/x.json"]) {
			const out = await runFile(localOps(), wt, path);
			if (!("results" in out)) throw new Error(`no results for ${path}`);
			expect(out.results).toHaveLength(1);
			expect(out.results[0]?.ok).toBe(false);
			expect(out.results[0]?.detail).toContain(path.split("/").pop() as string);
			if (path === "link.json") expect(out.results[0]?.detail).toContain("symbolic link");
		}
	});

	test("a transient read failure still throws (checks stay unavailable); a missing local file is a failed check", async () => {
		const { wt } = worktree();
		const ops: LaneHostOps = {
			...localOps(),
			readBytes: async () => ({ ok: false, error: "host unreachable: ssh timed out" }),
		};
		await expect(runFile(ops, wt, "a.json")).rejects.toThrow("cannot read a.json: host unreachable");
		const out = await runFile(localOps(), wt, "nope.json");
		if (!("results" in out)) throw new Error("no results");
		expect(out.results[0]?.ok).toBe(false);
	});
});

describe("file checks read the worktree file's bytes (qa-i #126)", () => {
	test("a binary file passes with its exact sha256 and fails with a wrong one; json: still reads text", async () => {
		const wt = realpathSync(tempDir("jabbu-bytes-"));
		const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
		const sha = createHash("sha256").update(bytes).digest("hex");
		writeFileSync(join(wt, "bin.dat"), bytes);
		writeFileSync(join(wt, "a.json"), '{"v":"é"}');
		const ops: LaneHostOps = {
			...createLaneHostOps(),
			headOf: async () => ({ sha: HEAD_A, clean: true }),
		};
		const run = await runWorktreeChecks(ops, wt, () => new Map(), [
			{ id: "AC-1", signal: `file bin.dat sha256=${sha}` },
			{ id: "AC-2", signal: `file bin.dat sha256=${"0".repeat(64)}` },
			{ id: "AC-3", signal: 'file a.json json:.v="é"' },
		]);
		expect("results" in run && run.results.map((result) => [result.id, result.ok])).toEqual([
			["AC-1", true],
			["AC-2", false],
			["AC-3", true],
		]);
	});
});

describe("lane-signals", () => {
	/** The LaneSpecError message `redactCriterion` gives these criteria at registration; `""` when they all register. */
	function refusal(acceptance: string[]): string {
		try {
			for (const [index, text] of acceptance.entries()) redactCriterion(text, index);
			return "";
		} catch (error) {
			if (!(error instanceof LaneSpecError)) throw error;
			return error.message;
		}
	}

	describe("AC-1: [check: …] at registration", () => {
		test("well-formed checks register with the criterion text unchanged", () => {
			const acceptance = [
				'bun test가 통과한다 [check: command ["bun","test"] stdout~" 0 fail"]',
				'버전이 올라간다 [check: file package.json json:.version="0.2.0"; command ["bun","x","tsc","--noEmit"]]',
				`산출물이 같다 [check: file "dist/a.js" sha256=${"0123456789".repeat(6)}abcd]`,
				"check 없는 기준",
				'`[check: command ["x"]]`처럼 문장 가운데 인용한 check는 문구일 뿐이다',
			];
			expect(acceptance.map((text, index) => redactCriterion(text, index))).toEqual(acceptance);
		});

		test("malformed checks are refused with LaneSpecError", () => {
			expect(refusal(["bun test [check: command bun test]"])).toContain("command는 JSON argv 배열을 받습니다");
			expect(refusal(['테스트 [check: command ["bun","test"] stdout~"(unclosed"]'])).toContain("잘못된 정규식");
			expect(refusal(["밖 [check: file ../secrets.txt]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(["밖 [check: file /etc/passwd]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(["밖 [check: file a/../../b]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(['열림 [check: command ["bun", "test"]'])).toContain("닫히지 않았습니다");
			expect(refusal(["네트워크 [check: url https://example.com]"])).toContain("읽을 수 없는 신호");
			expect(refusal(['옵션 [check: command ["bun"] stdout="x"]'])).toContain('stdout은 ~"정규식"');
			expect(refusal(["해시 [check: file a.txt sha256=abc]"])).toContain("16진수 64자");
			expect(refusal(['빈 신호 [check: command ["x"];]'])).toContain("빈 신호");
			expect(refusal(["첫째", "둘째 [check: file ../x]"])).toStartWith("acceptance[1]의 check 형식 오류");
		});

		test("two blocks or text after the block are refused; the two-block refusal points to semicolons", () => {
			const two = refusal(['x [check: command ["bun","test"]] [check: command ["echo","ok"]]']);
			expect(two).toStartWith("acceptance[0]의 check 형식 오류");
			expect(two).toContain("하나만");
			expect(two).toContain("세미콜론(;)");
			const after = refusal(['테스트 통과 [check: command ["bun","test"]] (근거는 outcome.md)']);
			expect(after).toStartWith("acceptance[0]의 check 형식 오류");
			expect(after).toContain("맨 끝에 와야 합니다: (근거는 outcome.md)");
		});

		test("one trailing block registers, including a quoted `[check:` argument and a backticked quotation", () => {
			expect(refusal(['테스트 [check: command ["bun","test"]]'])).toBe("");
			expect(refusal(['문법 검사 [check: command ["grep","[check:","x"]]'])).toBe("");
			expect(refusal(['설명의 `[check:]` 인용과 ``[check: x] `y` ``는 문구다 [check: command ["bun","test"]]'])).toBe(
				"",
			);
		});

		test("judgement still reads the last block of an old two-block text without throwing", () => {
			expect(checkSignalsOf('x [check: command ["bun","test"]] [check: command ["echo","ok"]]')).toEqual([
				'command ["echo","ok"]',
			]);
		});
	});

	describe("signal grammar", () => {
		test("the trailing block splits on top-level semicolons only", () => {
			expect(checkSignalsOf('x [check: command ["a;b"] stdout~"c;d"; file a.json json:.k=[1,";"]]')).toEqual([
				'command ["a;b"] stdout~"c;d"',
				'file a.json json:.k=[1,";"]',
			]);
			expect(checkSignalsOf("문구만")).toEqual([]);
		});

		test("parsed shapes", () => {
			expect(parseSignal('command ["bun","test"] stdout~" 0 fail"')).toEqual({
				kind: "command",
				argv: ["bun", "test"],
				stdout: / 0 fail/,
			});
			expect(parseSignal('file pkg/a.json json:.list.0.name="x"')).toEqual({
				kind: "file",
				path: "pkg/a.json",
				json: { path: ["list", 0, "name"], value: "x" },
			});
			expect(() => parseSignal('command [] stdout~"x"')).toThrow(SignalSyntaxError);
		});

		test("a repeated option is rejected instead of silently dropping the earlier one (qa-i #59)", () => {
			expect(() => parseSignal("file data.json json:.a=1 json:.b=2")).toThrow(SignalSyntaxError);
			expect(() => parseSignal("file data.json json:.a=1 json:.a=2")).toThrow(SignalSyntaxError);
			expect(() => parseSignal('command ["echo"] stdout~"a" stdout~"b"')).toThrow(SignalSyntaxError);
		});

		test("a malformed signal that reached the sweep fails instead of throwing", async () => {
			const io = {
				runCheck: async () => {
					throw new Error("not run");
				},
				readBytes: async () => undefined,
			};
			expect(await runSignal("command bun test", io)).toMatchObject({
				ok: false,
				detail: expect.stringContaining("JSON"),
			});
		});

		test("a timed-out command is inconclusive with the 900 s limit, not its output", async () => {
			expect(CHECK_TIMEOUT_MS).toBe(900_000);
			const io = {
				runCheck: async () => ({ code: null, output: "partial", timedOut: true }),
				readBytes: async () => undefined,
			};
			expect(await runSignal('command ["sleep","999"]', io)).toEqual({
				signal: 'command ["sleep","999"]',
				ok: false,
				detail: "900초 안에 끝나지 않았습니다(확인 불가)",
				inconclusive: true,
			});
		});

		test("sha256 hashes the file's bytes: invalid UTF-8 with its exact hash passes, a wrong hash fails (qa-i #126)", async () => {
			const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
			const sha = createHash("sha256").update(bytes).digest("hex");
			const io = {
				runCheck: async () => {
					throw new Error("not run");
				},
				readBytes: async (path: string) => (path === "bin.dat" ? bytes : undefined),
			};
			expect(await runSignal(`file bin.dat sha256=${sha}`, io)).toMatchObject({ ok: true });
			expect(await runSignal(`file bin.dat sha256=${"0".repeat(64)}`, io)).toMatchObject({
				ok: false,
				detail: expect.stringMatching(/^sha256 /),
			});
		});

		test("only a timeout is inconclusive: every other failure is a violation", async () => {
			const body = "hello\n";
			const commandIo = (code: number | null, output = "") => ({
				runCheck: async () => ({ code, output, timedOut: false }),
				readBytes: async () => undefined,
			});
			const fileIo = {
				runCheck: commandIo(0).runCheck,
				readBytes: async (path: string) => (path === "a.txt" ? Buffer.from(body) : undefined),
			};
			const violations = [
				await runSignal('command ["false"]', commandIo(1, "boom")),
				await runSignal('command ["./run.sh"]', commandIo(126, "permission denied")),
				await runSignal('command ["nope"]', commandIo(127, "not found")),
				await runSignal('command ["crash"]', commandIo(null, "killed")),
				await runSignal('command ["bun","test"] stdout~" 0 fail"', commandIo(0, "1 fail")),
				await runSignal("file missing.txt", fileIo),
				await runSignal(`file a.txt sha256=${"0".repeat(64)}`, fileIo),
				await runSignal("command bun test", commandIo(0)),
			];
			for (const check of violations) {
				expect(check.ok).toBe(false);
				expect(check.inconclusive).toBeUndefined();
				expect(check.detail).not.toContain("확인 불가");
			}
		});
	});
});

describe("redactCriterion [check:] home paths vs secrets (AC-2)", () => {
	const script = JSON.stringify(join(homedir(), "project", "scripts", "verify.sh"));
	const check = (...argv: string[]) => `검증이 통과한다 [check: command [${argv.join(",")}]]`;

	test("an absolute path under the home directory in argv passes unchanged", () => {
		const text = check('"bun"', '"run"', '"check"', '"--config"', script);
		expect(redactCriterion(text, 0)).toBe(text);
	});

	test("a secret-shaped token in the same check is refused", () => {
		const text = check('"bun"', '"run"', '"check"', script, '"sk-TEST-0123456789abcdefghijklmnop"');
		expect(() => redactCriterion(text, 0)).toThrow(/비밀값/);
	});
});

describe("shell wrappers and unproving check flags are refused", () => {
	const rejectedArgvs: string[][] = [
		["sh", "-c", "bun test || true"],
		["bash", "-lc", "pytest | tail"],
		["/bin/sh", "-c", "true"],
		["zsh", "-c", "true"],
		["dash", "-c", "true"],
		["pytest", "--exit-zero"],
		["bun", "test", "--pass-with-no-tests"],
		["vitest", "run", "--passWithNoTests"],
		["pytest", "--collect-only"],
		["bun", "test", "--help"],
		["bun", "test", "-h"],
		["bun", "test", "--version"],
		["make", "--ignore-errors", "test"],
		["make", "-i", "test"],
		["npm", "run", "--if-present", "test"],
		["eslint", "--fix", "."],
		["ruff", "check", "--unsafe-fixes", "."],
		["vitest", "--watch"],
		["ruff", "format", "src"],
		["biome", "check", "--write", "."],
		["biome", "check", "--unsafe", "."],
	];

	test.each(rejectedArgvs.map((argv) => [argv] as const))(
		"refuses %j at parse, registration, and run time without executing",
		async (argv) => {
			const signal = `command ${JSON.stringify(argv)}`;
			expect(() => parseSignal(signal)).toThrow(SignalSyntaxError);
			expect(() => redactCriterion(`검사 통과 [check: ${signal}]`, 0)).toThrow(LaneSpecError);
			let ran = false;
			const result = await runSignal(signal, {
				runCheck: async () => {
					ran = true;
					return { code: 0, output: "", timedOut: false };
				},
				readBytes: async () => undefined,
			});
			expect(result.ok).toBe(false);
			expect(result.inconclusive).toBeUndefined();
			expect(ran).toBe(false);
		},
	);

	const allowedArgvs: string[][] = [
		["bash", "scripts/run_tests.sh"],
		["ruff", "format", "--check", "src"],
		["ruff", "format", "--diff", "src"],
		["grep", "-i", "needle", "file.txt"],
		["bun", "test", "--", "--help"],
		["bun", "run", "check"],
		["bun", "test"],
	];

	test.each(allowedArgvs.map((argv) => [argv] as const))("allows direct proving command %j", (argv) => {
		const signal = `command ${JSON.stringify(argv)}`;
		expect(parseSignal(signal)).toEqual({ kind: "command", argv });
	});
});
