import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	distinctStates,
	expectedViolation,
	judgeRun,
	MAX_DISTINCT_STATES,
	MODEL_DIR,
	MODELS,
	modelConfigs,
	temporalNames,
} from "../scripts/tla-check";
import {
	COVERED,
	MODELS as COVERED_MODELS,
	changedFiles,
	formatBlobs,
	LAND_COVERED,
	parseBlobs,
} from "../scripts/tla-covered";
import type { ProcResult, ProcRunner } from "../src/lanes/pr";
import { defaultGit } from "../src/lanes/verify";
import { refreshTlaCovered } from "../src/tasks/land-tla-covered";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

// 메일박스 TLA+ 모델의 게이트 스크립트: tla-check의 Java 없음 처리와 판정, tla-covered의 blob 대조, README 규칙 표.
describe("tla-mailbox", () => {
	const REPO = join(import.meta.dir, "..");
	const MODEL = join(REPO, MODEL_DIR);
	const scratch: string[] = [];
	afterAll(() => {
		for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const tempDir = (prefix: string): string => trackedTempDir(scratch, prefix);

	function run(script: string, args: string[], options: { cwd: string; env: Record<string, string> }) {
		const p = Bun.spawnSync([process.execPath, join(REPO, "scripts", script), ...args], {
			cwd: options.cwd,
			env: options.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
	}

	describe("tla-check without Java", () => {
		// PATH에는 java가 없는 빈 디렉터리만 둔다. CI 러너의 CI=true가 새지 않게 env를 통째로 만든다.
		const noJava = (extra: Record<string, string> = {}) => ({
			PATH: tempDir("tla-nojava-"),
			HOME: tempDir("tla-home-"),
			...extra,
		});

		test("locally it skips with exit 0", () => {
			const result = run("tla-check.ts", [], { cwd: REPO, env: noJava() });
			expect(result.out).toContain("skip: java 없음");
			expect(result.code).toBe(0);
		});

		test("with CI set it fails with exit 1", () => {
			const result = run("tla-check.ts", [], { cwd: REPO, env: noJava({ CI: "true" }) });
			expect(result.err).toContain("fail: java 없음");
			expect(result.code).toBe(1);
		});

		test("with --strict it fails with exit 1", () => {
			const result = run("tla-check.ts", ["--strict"], { cwd: REPO, env: noJava() });
			expect(result.err).toContain("fail: java 없음");
			expect(result.code).toBe(1);
		});
	});

	describe("tla-check verdicts", () => {
		const passCfg = "SPECIFICATION Spec\nINVARIANTS\n    DispatchAtMostOnce\nPROPERTIES\n    NoLostRow\n";
		const brokenInv = "\\* 깬 판\n\\* expect: DispatchAtMostOnce\nINVARIANTS\n    DispatchAtMostOnce\n";
		const brokenProp = "\\* expect: NoLostRow\nPROPERTIES\n    NoLostRow\n";
		const ok =
			"Model checking completed. No error has been found.\n12 states generated, 5 distinct states found, 0 states left on queue.";

		test("the pass model needs exit 0, the no-error line and a state count under the cap", () => {
			expect(judgeRun("Mailbox.cfg", passCfg, { exitCode: 0, output: ok })).toBeNull();
			expect(judgeRun("Mailbox.cfg", passCfg, { exitCode: 13, output: ok })).toContain("Mailbox.cfg");
			const big = `Model checking completed. No error has been found.\n${MAX_DISTINCT_STATES + 1} distinct states found`;
			expect(judgeRun("Mailbox.cfg", passCfg, { exitCode: 0, output: big })).toContain("상한");
		});

		test("a broken invariant model passes only when that invariant is reported violated (exit 12)", () => {
			const hit = { exitCode: 12, output: "Error: Invariant DispatchAtMostOnce is violated." };
			expect(judgeRun("broken-a.cfg", brokenInv, hit)).toBeNull();
			expect(
				judgeRun("broken-a.cfg", brokenInv, { exitCode: 12, output: "Error: Invariant OriginFifo is violated." }),
			).not.toBeNull();
			expect(judgeRun("broken-a.cfg", brokenInv, { exitCode: 0, output: ok })).not.toBeNull();
			// 문법 오류(150번대) 같은 다른 실패를 위반 검출로 세지 않는다.
			expect(judgeRun("broken-a.cfg", brokenInv, { exitCode: 150, output: hit.output })).not.toBeNull();
		});

		test("a broken temporal model passes on a temporal violation (exit 13)", () => {
			expect(temporalNames(brokenProp)).toEqual(["NoLostRow"]);
			expect(
				judgeRun("broken-b.cfg", brokenProp, { exitCode: 13, output: "Error: Temporal properties were violated." }),
			).toBeNull();
			expect(
				judgeRun("broken-b.cfg", brokenProp, { exitCode: 12, output: "Error: Invariant NoLostRow is violated." }),
			).not.toBeNull();
		});

		test("state counts read the last progress line", () => {
			expect(distinctStates("1,234 distinct states found\n564,300 distinct states found, 0 left")).toBe(564300);
			expect(distinctStates("nothing")).toBeUndefined();
		});
	});

	/** Mailbox.cfg의 INVARIANTS·PROPERTIES 이름(TypeOK 제외). */
	function checkedRules(): string[] {
		const names: string[] = [];
		let inList = false;
		for (const raw of readFileSync(join(MODEL, "Mailbox.cfg"), "utf8").split("\n")) {
			const line = raw.replace(/\\\*.*$/, "").trim();
			if (line === "") continue;
			if (/^[A-Z_]+$/.test(line)) {
				inList = ["INVARIANT", "INVARIANTS", "PROPERTY", "PROPERTIES"].includes(line);
				continue;
			}
			if (inList) names.push(...line.split(/\s+/).filter((name) => name !== "TypeOK"));
		}
		return names.sort();
	}

	/** README.md `## 규칙` 표 첫 칸의 규칙 이름. */
	function readmeRules(): string[] {
		const text = readFileSync(join(MODEL, "README.md"), "utf8");
		const section = text.split("## 규칙\n")[1]?.split("\n## ")[0] ?? "";
		return [...section.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1] ?? "").sort();
	}

	describe("the mailbox model files", () => {
		test("the README rule table names exactly the five rules Mailbox.cfg checks, each defined in Mailbox.tla", () => {
			const tla = readFileSync(join(MODEL, "Mailbox.tla"), "utf8");
			const rules = readmeRules();
			expect(rules).toHaveLength(5);
			expect(rules).toEqual(checkedRules());
			for (const rule of rules) expect(tla).toMatch(new RegExp(`^${rule} ==`, "m"));
		});

		test("there are at least five broken models and every rule has one", () => {
			const broken = readdirSync(MODEL).filter((name) => name.startsWith("broken-") && name.endsWith(".cfg"));
			expect(broken.length).toBeGreaterThanOrEqual(5);
			const expected = broken.map((name) => expectedViolation(readFileSync(join(MODEL, name), "utf8")));
			expect([...new Set(expected)].sort()).toEqual(readmeRules());
		});

		test("the pass model runs first and is the only cfg without an expected violation", () => {
			const cfgs = modelConfigs(MODEL);
			expect(cfgs[0]).toBe("Mailbox.cfg");
			const withoutExpect = cfgs.filter(
				(name) => expectedViolation(readFileSync(join(MODEL, name), "utf8")) === undefined,
			);
			expect(withoutExpect).toEqual(["Mailbox.cfg"]);
		});
	});

	describe("the land model files", () => {
		const LAND = join(REPO, "spec", "tla", "land");
		/** Land.cfg의 INVARIANTS 이름(TypeOK 제외). */
		const landChecked = (): string[] => {
			const names: string[] = [];
			let inList = false;
			for (const raw of readFileSync(join(LAND, "Land.cfg"), "utf8").split("\n")) {
				const line = raw.replace(/\\\*.*$/, "").trim();
				if (line === "") continue;
				if (/^[A-Z_]+$/.test(line)) {
					inList = ["INVARIANT", "INVARIANTS"].includes(line);
					continue;
				}
				if (inList) names.push(...line.split(/\s+/).filter((name) => name !== "TypeOK"));
			}
			return names.sort();
		};
		/** README.md `## 규칙` 표 첫 칸의 규칙 이름. */
		const landReadme = (): string[] => {
			const text = readFileSync(join(LAND, "README.md"), "utf8");
			const section = text.split("## 규칙\n")[1]?.split("\n## ")[0] ?? "";
			return [...section.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1] ?? "").sort();
		};

		test("the README names exactly the four rules Land.cfg checks, each defined in Land.tla", () => {
			const tla = readFileSync(join(LAND, "Land.tla"), "utf8");
			const rules = landReadme();
			expect(rules).toEqual(["HeldNotRetried", "LandAtMostOnce", "NoMergeOnRedMain", "StaleBaseReworked"]);
			expect(rules).toEqual(landChecked());
			for (const rule of rules) expect(tla).toMatch(new RegExp(`^${rule} ==`, "m"));
		});

		test("every rule has a broken model and Land.cfg is the only cfg without an expected violation", () => {
			const broken = readdirSync(LAND).filter((name) => name.startsWith("broken-") && name.endsWith(".cfg"));
			const expected = broken.map((name) => expectedViolation(readFileSync(join(LAND, name), "utf8")));
			expect([...new Set(expected)].sort()).toEqual(landReadme());
			const cfgs = modelConfigs(LAND, "Land.cfg");
			expect(cfgs[0]).toBe("Land.cfg");
			const withoutExpect = cfgs.filter(
				(name) => expectedViolation(readFileSync(join(LAND, name), "utf8")) === undefined,
			);
			expect(withoutExpect).toEqual(["Land.cfg"]);
		});

		test("the land covered list names files that exist", () => {
			for (const path of LAND_COVERED) expect(existsSync(join(REPO, path)), path).toBe(true);
		});

		test("MODELS lists both the mailbox and the land model", () => {
			expect(MODELS.map((m) => m.name)).toEqual(["mailbox", "land"]);
		});
	});

	describe("tla-covered", () => {
		test("parse and format round-trip in COVERED order", () => {
			const blobs = new Map(COVERED.map((path, i) => [path, i.toString(16).padStart(40, "0")]));
			expect(parseBlobs(formatBlobs(blobs))).toEqual(blobs);
			expect(changedFiles(blobs, blobs)).toEqual([]);
			const moved = new Map(blobs).set("src/store/db.ts", "f".repeat(40));
			expect(changedFiles(blobs, moved)).toEqual(["src/store/db.ts"]);
			expect(() => parseBlobs("zz  src/x.ts")).toThrow("읽을 수 없는 줄");
			// 착지 모델의 기록 파일이 깨지면 그 파일 이름으로 알린다(메일박스 파일이 아니라).
			expect(() => parseBlobs("zz  src/x.ts", "spec/tla/land/covered.blobs")).toThrow("spec/tla/land/covered.blobs: ");
		});

		test("a temp git repo: same → 0, one line changed → 1 naming the file, --record → 0", () => {
			const repo = tempDir("tla-covered-");
			const env = { PATH: process.env.PATH ?? "", HOME: tempDir("tla-home-"), GIT_CONFIG_NOSYSTEM: "1" };
			expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo, env }).exitCode).toBe(0);
			for (const path of [...COVERED, ...LAND_COVERED]) {
				mkdirSync(join(repo, path, ".."), { recursive: true });
				writeFileSync(join(repo, path), `// ${path}\n`);
			}
			for (const model of COVERED_MODELS) mkdirSync(join(repo, model.blobsFile, ".."), { recursive: true });

			expect(run("tla-covered.ts", ["--record"], { cwd: repo, env }).code).toBe(0);
			const same = run("tla-covered.ts", [], { cwd: repo, env });
			expect(same.code).toBe(0);

			writeFileSync(join(repo, "src/store/db.ts"), "// src/store/db.ts\n// one more line\n");
			const changed = run("tla-covered.ts", [], { cwd: repo, env });
			expect(changed.code).toBe(1);
			expect(changed.err).toContain("바뀜(mailbox): src/store/db.ts");
			expect(changed.err).not.toContain("src/core/mailbox.ts");
			expect(changed.err).toContain("--record");

			expect(run("tla-covered.ts", ["--record"], { cwd: repo, env }).code).toBe(0);
			expect(run("tla-covered.ts", [], { cwd: repo, env }).code).toBe(0);
		});
	});
});

describe("land-tla-covered", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function sh(cwd: string, ...args: string[]): string {
		const out = Bun.spawnSync(
			["git", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
			{ cwd },
		);
		if (out.exitCode !== 0) throw new Error(out.stderr.toString());
		return out.stdout.toString().trim();
	}

	/** A repository with the gate scripts and a covered record, committed. */
	function repo(withGate = true): string {
		const dir = mkdtempSync(join(tmpdir(), "tla-refresh-"));
		dirs.push(dir);
		sh(dir, "init", "-q");
		// The commit under test runs a plain `git commit`: CI runners have no global identity.
		sh(dir, "config", "user.name", "t");
		sh(dir, "config", "user.email", "t@t");
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "spec", "tla", "mailbox"), { recursive: true });
		if (withGate) {
			writeFileSync(join(dir, "scripts", "tla-covered.ts"), "");
			writeFileSync(join(dir, "scripts", "tla-check.ts"), "");
		}
		writeFileSync(join(dir, "spec", "tla", "mailbox", "covered.blobs"), "old\n");
		sh(dir, "add", ".");
		sh(dir, "commit", "-q", "-m", "seed");
		return dir;
	}

	/** A fake bun: each script answers the exit code given; `--record` rewrites the record like the real script. */
	function fakeRun(
		dir: string,
		codes: { covered: number; check?: number; record?: number },
	): { run: ProcRunner; calls: string[] } {
		const calls: string[] = [];
		const run: ProcRunner = async (argv) => {
			calls.push(argv.join(" "));
			const done = (code: number): ProcResult => ({ code, stdout: "", stderr: code === 0 ? "" : "tlc 위반" });
			if (argv[0] === "scripts/tla-check.ts") return done(codes.check ?? 0);
			if (argv[1] === "--record") {
				if ((codes.record ?? 0) === 0) writeFileSync(join(dir, "spec", "tla", "mailbox", "covered.blobs"), "new\n");
				return done(codes.record ?? 0);
			}
			return done(codes.covered);
		};
		return { run, calls };
	}

	describe("refreshTlaCovered", () => {
		test("a repository without the gate is left alone", async () => {
			const dir = repo(false);
			const { run, calls } = fakeRun(dir, { covered: 1 });
			expect(await refreshTlaCovered(dir, defaultGit, run)).toEqual({ kind: "none" });
			expect(calls).toEqual([]);
		});

		test("a matching record runs no model check", async () => {
			const dir = repo();
			const { run, calls } = fakeRun(dir, { covered: 0 });
			expect(await refreshTlaCovered(dir, defaultGit, run)).toEqual({ kind: "none" });
			expect(calls).toEqual(["scripts/tla-covered.ts"]);
		});

		test("a stale record with a passing model is rewritten and committed", async () => {
			const dir = repo();
			const head = sh(dir, "rev-parse", "HEAD");
			const { run, calls } = fakeRun(dir, { covered: 1 });
			expect(await refreshTlaCovered(dir, defaultGit, run)).toEqual({
				kind: "recorded",
				files: ["spec/tla/mailbox/covered.blobs"],
			});
			expect(calls).toEqual([
				"scripts/tla-covered.ts",
				"scripts/tla-check.ts --strict",
				"scripts/tla-covered.ts --record",
			]);
			expect(sh(dir, "rev-parse", "HEAD^")).toBe(head);
			expect(sh(dir, "show", "HEAD:spec/tla/mailbox/covered.blobs")).toBe("new");
			expect(sh(dir, "status", "--porcelain")).toBe("");
		});

		test("a failing model goes back to the worker and records nothing", async () => {
			const dir = repo();
			const head = sh(dir, "rev-parse", "HEAD");
			const { run, calls } = fakeRun(dir, { covered: 1, check: 1 });
			const result = await refreshTlaCovered(dir, defaultGit, run);
			expect(result.kind).toBe("rework");
			if (result.kind === "rework") expect(result.notice).toContain("tlc 위반");
			expect(calls).not.toContain("scripts/tla-covered.ts --record");
			expect(sh(dir, "rev-parse", "HEAD")).toBe(head);
		});

		test("a gate that cannot run stops the landing", async () => {
			const dir = repo();
			const { run } = fakeRun(dir, { covered: 2 });
			expect((await refreshTlaCovered(dir, defaultGit, run)).kind).toBe("stop");
		});
	});
});
