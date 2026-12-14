import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { classifyLaneCompletion } from "../src/lanes/integrity";
import { integrityRefusalsOf } from "../src/lanes/integrity-approval";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { blockStartStates, oldBlockLookup } from "../src/lanes/old-block-lookup";
import type { LaneRow } from "../src/store/lane-rows";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks } from "../src/tasks/evaluate";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import { TaskLedger } from "../src/tasks/ledger";
import { git, makeRepo } from "./helpers/git-fixtures";

describe("guard-code", () => {
	const GUARD = "guard_deletion_without_adversarial_regression";
	const DIFF = (...lines: string[]): string =>
		["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,1 @@", ...lines].join("\n");
	const verdict = (before: string, after?: string): string[] =>
		classifyLaneCompletion({
			summary: "done",
			diff: DIFF(`-${before}`, ...(after === undefined ? [] : [`+${after}`])),
		}).map((refusal) => refusal.category);
	/** `${expression}` written without the literal sequence in this source. */
	const hole = (expression: string): string => ["$", `{${expression}}`].join("");
	const template = (text: string): string => `\`${text}\``;

	describe("guard message edits (T-20261124-03 AC-3)", () => {
		const before = 'assert(x, "msg");';

		test("a plain string becomes a template that only reads values: not a deletion", () => {
			expect(verdict(before, `assert(x, ${template(`msg ${hole("name")}`)});`)).toEqual([]);
			expect(verdict(before, `assert(x, ${template(`msg ${hole("a.b")}`)});`)).toEqual([]);
			expect(verdict(before, `assert(x, ${template(`msg ${hole("a?.b")}`)});`)).toEqual([]);
			expect(verdict(before, `assert(x, ${template(`msg ${hole("a[0]")}`)});`)).toEqual([]);
			expect(verdict(before, `assert(x, ${template(`msg ${hole('a["k"]')}`)});`)).toEqual([]);
		});

		test("a call, an operator or a nested template inside the interpolation stays code", () => {
			expect(verdict(before, `assert(x, ${template(`msg ${hole("f()")}`)});`)).toEqual([GUARD]);
			expect(verdict(before, `assert(x, ${template(hole("a + b"))});`)).toEqual([GUARD]);
			expect(verdict(before, `assert(x, ${template(hole(`f(${template("x")})`))});`)).toEqual([GUARD]);
		});

		test("an assert line that is only removed is a deletion", () => {
			expect(verdict(before)).toEqual([GUARD]);
		});

		test("the template scanner follows braces and quotes inside the interpolation", () => {
			// A closing brace inside a string in the hole does not end it; the template after it is still blanked.
			const edited = `assert(x, ${template(`a ${hole('f("}")')} b`)}, ${template(`c ${hole("d")}`)});`;
			expect(verdict('assert(x, "a", "c");', edited)).toEqual([GUARD]);
			expect(verdict(`assert(x, ${template(`a ${hole("n")} b`)}, "c");`, 'assert(x, "z", "c");')).toEqual([]);
		});
	});
});

describe.skipIf(process.platform === "win32")("integrity-block-comment", () => {
	const GUARD = "guard_deletion_without_adversarial_regression";
	const repos: string[] = [];
	afterAll(() => {
		for (const dir of repos) rmSync(dir, { recursive: true, force: true });
	});

	/** A one-hunk diff of `removed` lines (old line `start`), each replaced by plain code. */
	const diffOf = (path: string, start: number, removed: string[]): string =>
		[
			`--- a/${path}`,
			`+++ b/${path}`,
			`@@ -${start},${removed.length} +${start},${removed.length} @@`,
			...removed.map((line) => `-${line}`),
			...removed.map((_, i) => `+const reworded${i} = ${i};`),
			"",
		].join("\n");

	/** The guard refusals of `diff` when the old file reads `oldText` (undefined: nothing could be read). */
	async function guardRefusals(diff: string, oldText: string | undefined, reads: string[] = []): Promise<number> {
		const oldBlockAt = await oldBlockLookup(diff, async (path) => {
			reads.push(path);
			return oldText;
		});
		const refusals = classifyLaneCompletion({ summary: "done", diff, oldBlockAt });
		return refusals.filter((r) => r.category === GUARD).length;
	}

	const JSDOC_OLD = [
		"export class P {",
		"\t/**",
		"\t * Claims due deliveries and sends them. Does nothing while the post path is blocked; a block that starts mid-batch",
		"\t * (a 429) sends the rest of the batch back unsent to wait for it. Returns how many were confirmed.",
		"\t */",
		"\tclaim(): number {",
		"\t\treturn 0;",
		"\t}",
		"}",
	];
	const JSDOC_DIFF = diffOf("src/x.ts", 3, JSDOC_OLD.slice(2, 4));

	describe("a deleted line inside an old block comment is no guard deletion (T-20261201-09)", () => {
		test("AC-1: with the old file the JSDoc reword is clean; without it the report is as before", async () => {
			expect(await guardRefusals(JSDOC_DIFF, JSDOC_OLD.join("\n"))).toBe(0);
			expect(classifyLaneCompletion({ summary: "done", diff: JSDOC_DIFF }).map((r) => r.category)).toEqual([GUARD]);
			expect(await guardRefusals(JSDOC_DIFF, undefined)).toBe(1);
		});

		test("AC-2(a): a `* blocked)` multiplication continuation outside any comment is still code", async () => {
			const old = ["const total = price", "\t* blocked)", "const y = 1"];
			expect(await guardRefusals(diffOf("src/x.ts", 2, [old[1] as string]), old.join("\n"))).toBe(1);
		});

		test("AC-2(b): a hunk that starts on the line after a `*/` closer is outside the comment", async () => {
			const old = ["/**", " * doc */", "\t * blocked)"];
			expect(await guardRefusals(diffOf("src/x.ts", 3, [old[2] as string]), old.join("\n"))).toBe(1);
			// The same line one line earlier (still inside the comment) is text.
			expect(await guardRefusals(diffOf("src/x.ts", 2, [" * doc */"]), old.join("\n"))).toBe(0);
		});

		test("AC-2(c): a slash-star inside a multi-line template does not open a comment", async () => {
			const old = ["const t = `", "/* not a comment", "`;", "\t * blocked)"];
			expect(await guardRefusals(diffOf("src/x.ts", 4, [old[3] as string]), old.join("\n"))).toBe(1);
		});

		test("AC-2(d): a .yml is not scanned: its glob stays no comment and the old file is not even read", async () => {
			const old = ["paths:", "  - src/**", "  deny: all"];
			const reads: string[] = [];
			expect(await guardRefusals(diffOf("ci.yml", 3, [old[2] as string]), old.join("\n"), reads)).toBe(1);
			expect(reads).toEqual([]);
		});

		test("a guard deleted from real code in a file that also has comments is still reported", async () => {
			const old = ["/** doc */", "function f() {", "\tthrow new Error(x);", "}"];
			expect(await guardRefusals(diffOf("src/x.ts", 3, [old[2] as string]), old.join("\n"))).toBe(1);
		});

		test("only hunks that delete a guard word after line 1 cost an old-file read, once per file", async () => {
			const reads: string[] = [];
			const readOld = async (path: string): Promise<string> => {
				reads.push(path);
				return JSDOC_OLD.join("\n");
			};
			await oldBlockLookup(diffOf("src/y.ts", 3, ["const a = 1;"]), readOld);
			await oldBlockLookup(diffOf("src/y.ts", 1, ["throw x;"]), readOld);
			expect(reads).toEqual([]);
			await oldBlockLookup(`${JSDOC_DIFF}${diffOf("src/x.ts", 8, ["\tthrow x;"])}`, readOld);
			expect(reads).toEqual(["src/x.ts"]);
		});

		test("the scan gives up (undefined) on text that ends inside a comment or template", () => {
			expect(blockStartStates("a.ts", "/* open\nstill")).toBeUndefined();
			expect(blockStartStates("a.ts", "const t = `open\nstill")).toBeUndefined();
			expect(blockStartStates("a.ts", "// a `tick\nconst s = '/*';\n/* c `x` */\nz")).toEqual([
				false,
				false,
				false,
				false,
			]);
			expect(blockStartStates("a.yml", "x")).toBeUndefined();
		});
	});

	/** A repository with `src/p.ts` (a JSDoc) and/or `src/big.ts` (the same JSDoc, then over 512KB of code), reworded in a second commit. */
	function scenario(...names: Array<"p" | "big">): { dir: string; base: string; head: string } {
		const dir = makeRepo(repos, "jabbu-old-block-");
		const filler = Array.from({ length: 14_000 }, (_, i) => `export const filler${i} = ${i}; // padding padding`).join(
			"\n",
		);
		const files = (reword: boolean): Record<string, string> => {
			const doc = JSDOC_OLD.slice();
			if (reword)
				doc.splice(
					2,
					2,
					"\t * Claims due deliveries until the batch budget; nothing runs while",
					"\t * the post path is up.",
				);
			const all = { p: `${doc.join("\n")}\n`, big: `${doc.join("\n")}\n${filler}\n` };
			return Object.fromEntries(names.map((name) => [`src/${name}.ts`, all[name]]));
		};
		const commit = (reword: boolean, message: string) => {
			for (const [name, text] of Object.entries(files(reword))) {
				mkdirSync(dirname(join(dir, name)), { recursive: true });
				writeFileSync(join(dir, name), text);
			}
			git(dir, "add", "--", ...Object.keys(files(reword)));
			git(dir, "commit", "-q", "-m", message);
			return git(dir, "rev-parse", "HEAD");
		};
		const base = commit(false, "base");
		return { dir, base, head: commit(true, "reword the doc") };
	}

	/** A registered task with complete documents (every AC checked with `test:` evidence), pointing at `dir`. */
	function taskAt(dir: string, base: string) {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => 1 },
		});
		const registered = ledger.register({
			title: "doc",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: "111111111111111111:222222222222222222",
			host: null,
			repo: dir,
			acceptance: acceptanceItems(["하나"]),
		});
		const row = { ...ledger.require(registered.taskId), worktree: dir, branch: "main", baseSha: base };
		const meta = { ...row, hostLabel: "local", threadLink: "x", registeredAt: 1, timezone: "Asia/Seoul" };
		const spec = renderSpec(
			meta,
			{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: dir },
			row.acceptance,
		).replaceAll("- [ ] AC-", "- [x] AC-");
		const outcome = [
			`# ${row.taskId} Outcome 증거`,
			"## 요약",
			"바뀌었습니다.",
			...row.acceptance.flatMap((item) => [`## ${item.id}`, "- test: bun test → 5 pass 0 fail"]),
			"",
		].join("\n");
		const docs = docsDirOf(row);
		const files: Record<string, string> = {
			[`${docs}/spec.md`]: spec,
			[`${docs}/PROGRESS.md`]: renderProgress(row.taskId, 1, "Asia/Seoul"),
			[`${docs}/outcome.md`]: outcome,
		};
		return { row, files };
	}

	/** The guard-deletion lines the task judgement (blocking or warning) holds for the branch diff. */
	async function taskGuardLines(dir: string, base: string, over: Partial<TaskHostOps> = {}): Promise<string[]> {
		const { row, files } = taskAt(dir, base);
		const ops: TaskHostOps = {
			...createTaskHostOps(),
			readFile: async (path) => ({ ok: true, value: files[path] }),
			readPlan: async () => ({ ok: true, value: undefined }),
			...over,
		};
		const judged = await evaluateTask(row, ops, memoryTaskChecks());
		if (!judged.ok) throw new Error(judged.error);
		return [...judged.judgement.problems, ...judged.judgement.integrityWarnings].filter((line) => line.includes(GUARD));
	}

	/** The guard refusals the lane path (collectLaneDiff → integrityRefusalsOf) gives for `base..head`. */
	async function laneGuardRefusals(dir: string, base: string, head: string, collectDiff?: typeof collectLaneDiff) {
		const lane = { name: "l", cwd: dir, meta: { baseSha: base }, history: [] } as unknown as LaneRow;
		const readers = { collectDiff, plansRoot: () => undefined, warn: () => {} };
		const refusals = await integrityRefusalsOf(readers, lane, { summary: "done" } as never, head);
		return refusals.filter((r) => r.category === GUARD);
	}

	describe("AC-3: a JSDoc-only commit in a real repository, through both paths", () => {
		test("(i) TASK path: the branch diff's judgement holds no guard deletion; an old file over the read cap is as before", async () => {
			const small = scenario("p");
			expect(await taskGuardLines(small.dir, small.base)).toEqual([]);
			const big = scenario("big");
			const lines = await taskGuardLines(big.dir, big.base);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("src/big.ts");
		});

		test("(i) TASK path: an old file that cannot be read, or a host without the read, falls back to line by line", async () => {
			const { dir, base } = scenario("p");
			const failing = await taskGuardLines(dir, base, { fileAtBase: async () => ({ ok: false, error: "unreadable" }) });
			expect(failing).toHaveLength(1);
			const absent = await taskGuardLines(dir, base, { fileAtBase: undefined });
			expect(absent).toHaveLength(1);
			expect(absent[0]).toContain("src/p.ts");
		});

		test("(ii) lane path: collectLaneDiff → integrityRefusalsOf is clean; an old file over the git output cap stays reported", async () => {
			const small = scenario("p");
			expect(await laneGuardRefusals(small.dir, small.base, small.head)).toEqual([]);
			const big = scenario("big");
			const refusals = await laneGuardRefusals(big.dir, big.base, big.head);
			expect(refusals).toHaveLength(1);
			expect(refusals[0]?.excerpt).toContain("src/big.ts");
		});

		test("(ii) lane path: an old file git cannot show leaves the report as it was", async () => {
			const { dir, base, head } = scenario("p");
			const collected = await collectLaneDiff(dir, { baseSha: base }, head, async (args) => {
				const real = Bun.spawnSync(["git", ...args]);
				return { code: args.includes("show") ? 128 : real.exitCode, stdout: real.stdout.toString(), stderr: "" };
			});
			expect(collected.oldBlockAt).toBeUndefined();
			expect(await laneGuardRefusals(dir, base, head, async () => collected)).toHaveLength(1);
		});
	});
});
