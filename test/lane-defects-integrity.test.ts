import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyLaneCompletion } from "../src/lanes/integrity";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { slugify } from "../src/lanes/manager-text";
import { normalizeLaneTitle } from "../src/lanes/trigger-format";
import { gitRunner } from "../src/lanes/verify";
import { cpuNow } from "./helpers/cpu-time";

const GUARD = "guard_deletion_without_adversarial_regression";
const REMOVED = "undeclared_feature_removal";

const diffOf = (file: string, ...lines: string[]): string =>
	[`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,9 +1,9 @@", ...lines].join("\n");

const judge = (diff: string, summary = "done", declared?: string): string[] =>
	classifyLaneCompletion({ summary, diff, declared }).map((refusal) => refusal.category);

const root = mkdtempSync(join(tmpdir(), "lane-integrity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A repository whose first commit holds `before` and whose second is `after` (undefined deletes); its lane diff. */
async function commitDiff(name: string, before: Record<string, string>, after: Record<string, string | undefined>) {
	const repo = join(root, name);
	mkdirSync(repo);
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			encoding: "utf8",
		}).trim();
	const write = (files: Record<string, string | undefined>) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, path)), { recursive: true });
			if (text === undefined) rmSync(join(repo, path));
			else writeFileSync(join(repo, path), text);
		}
	};
	git("init", "-q", "-b", "main");
	write(before);
	git("add", "--all");
	git("commit", "-qm", "before");
	const baseSha = git("rev-parse", "HEAD");
	write(after);
	git("add", "--all");
	git("commit", "-qm", "after");
	return collectLaneDiff(repo, { baseSha }, git("rev-parse", "HEAD"), gitRunner(20_000));
}

describe("the CSS word `block`", () => {
	test("deleting a rule whose selector or value says block is no guard deletion", () => {
		for (const [file, line] of [
			["src/a.css", "-.block{display:grid}"],
			["src/a.css", "-.blockquote{margin:0}"],
			["src/a.css", "-.card__block:hover, #block > p {"],
			["src/a.scss", "-  @include block($gap);"],
			["src/a.scss", "-  &.block { display: inline-block; }"],
			["src/a.css", "-.a { min-block-size: calc(100% - 2px); }"],
			["test/fixtures/a.css", "-.block{display:grid}"],
			["src/page.html", "-<style>.block{display:grid}</style>"],
			["src/page.html", '-<div class="block">'],
			["src/Card.vue", "-  div.block {"],
			["src/Card.svelte", "-  .is-blocked { color: red; }"],
			["src/Card.vue", "-  .card:not(.block) > a, &.block:hover { display: block !important; }"],
			["src/Card.vue", '-  <Button block :block="wide" class="a">block</Button>'],
			["src/Card.vue", "-  margin-block: 0; --block: 1; grid-area: block;"],
			["src/Card.vue", "-  .card:is(div.block), a:where(.x):not(p.blocked) { gap: var(--block); }"],
			["src/page.html", "-<div class=block>"],
		] as const)
			expect({ line, out: judge(diffOf(file, line)) }).toEqual({ line, out: [] });
	});

	test("a guard deleted from a file that holds CSS is still refused", () => {
		for (const [file, line] of [
			["src/page.html", "-if (bad) block(request);"],
			["src/Card.vue", '-  .block{display:grid} if (!ok) throw new Error("x");'],
			["src/Card.vue", "-  block(request);"],
			["src/Card.vue", "-  blockUser(id);"],
			["src/Card.vue", "-  this.blockedUsers.has(id) && leave();"],
			["src/Card.svelte", "-  if (blocked) return;"],
			["src/Card.svelte", "-  throw denied;"],
			["src/Card.svelte", "-{#if blocked}"],
			["src/Card.vue", "-    user.blocked &&"],
			["src/Card.vue", "-    !user.blocked"],
			["src/Card.vue", "-    user.blocked.value &&"],
			["src/Card.vue", "-  blocked.value ? leave() : go();"],
			["src/Card.vue", "-  blocked.value = true;"],
			["src/Card.vue", "-  const blocked = isBad(user);"],
			["src/Card.vue", "-  return blocked;"],
			["src/page.html", "-  while (blocked) wait();"],
			["src/page.html", "-  blocked ? leave() : go();"],
			["src/page.html", "-  state = user.blocked;"],
			["src/Card.vue", "-  check(blocked);"],
			["src/Card.svelte", "-  leaveIf(user.blocked, reason);"],
			["src/page.html", "-x=blocked;"],
			["src/page.html", "-blocked=true;"],
			["src/a.css", "-/* x */ .a { content: attr(x) } @layer validate;"],
			["src/a.ts", "-  if (blocked) return;"],
			["src/a.ts", "-  const block = true;"],
		] as const)
			expect({ line, out: judge(diffOf(file, line)) }).toEqual({ line, out: [GUARD] });
	});

	test("a long `block-` run costs time in proportion to its length", () => {
		const cost = (file: string, sign: string, chars: number, runs = 5): number => {
			const diff = diffOf(file, `${sign}${"block-".repeat(chars / 6)}`);
			let best = Number.POSITIVE_INFINITY;
			for (let i = 0; i < runs; i++) {
				const started = cpuNow();
				classifyLaneCompletion({ summary: "done", diff });
				best = Math.min(best, cpuNow() - started);
			}
			return best;
		};
		for (const file of ["src/a.css", "src/a.html", "src/a.vue"])
			for (const sign of ["-", "+"]) {
				// Warm-up, and an early end for a scan that backtracks: the ratios below would take it many minutes.
				expect(cost(file, sign, 9_600, 1)).toBeLessThan(2_000);
				const [one, two, four] = [9_600, 19_200, 38_400].map((chars) => cost(file, sign, chars)) as [
					number,
					number,
					number,
				];
				// A quadratic scan takes 4x and 16x; the floor keeps clock noise out of a sub-millisecond ratio.
				const floor = Math.max(one, 2);
				expect(two / floor).toBeLessThan(3.5);
				expect(four / floor).toBeLessThan(7);
			}
	}, 20_000);

	test("other long lines of a style file stay cheap too", () => {
		for (const unit of [
			"block",
			"block.",
			"block?.",
			"block ",
			".block{",
			"if(block ",
			"check(block ",
			"a=block",
			"blocked.x",
			"return ",
			"a.",
			"!a",
			"= ",
		]) {
			const diff = diffOf("src/a.vue", `-${unit.repeat(Math.ceil(200_000 / unit.length))}`);
			const started = cpuNow();
			classifyLaneCompletion({ summary: "done", diff });
			expect({ unit, slow: cpuNow() - started > 1_500 }).toEqual({ unit, slow: false });
		}
	}, 20_000);
});

describe("block comments and template strings exclude each other", () => {
	const edit = ['-  throw new Error("a");', '+  throw new Error("b");'];

	test("a backtick in an added block comment opens no template", () => {
		for (const comment of [["+/*", "+ * note `x", "+ */"], ["+/* note `x */"], ["+/*", "+ note ` */ const a = 1;"]]) {
			expect(judge(diffOf("src/a.ts", ...comment, ...edit))).toEqual([]);
			expect(judge(diffOf("src/a.ts", "-export const foo = 1;", ...comment, "+export const foo = 1;"))).toEqual([]);
		}
	});

	test("a comment opener in an added template opens no comment", () => {
		const template = ["+const glob = `", "+src/**/*.ts", "+`;"];
		expect(judge(diffOf("src/a.ts", ...template, ...edit))).toEqual([]);
		expect(judge(diffOf("src/a.ts", ...template, "+// TODO finish"))).toEqual(["unfinished_work_marker"]);
	});

	test("a deleted guard pasted as text of a comment or template is still gone", () => {
		const guard = "  if (!ok) throw new Error('x');";
		expect(judge(diffOf("src/a.ts", `-${guard}`, "+const t = `", `+${guard}`, "+`;"))).toEqual([GUARD]);
		expect(judge(diffOf("src/a.ts", `-${guard}`, "+/* `", `+${guard}`, "+*/"))).toEqual([GUARD]);
	});

	test("a comment opener in a deleted template does not hide the guard deleted after it", () => {
		const removed = ["-const glob = `", "-src/**/*.ts", "-`;", "-if (!ok) throw denied;"];
		expect(judge(diffOf("src/a.ts", ...removed))).toEqual([GUARD]);
	});

	test("a backtick in a regular expression or a `/*` in an HTML comment opens nothing", () => {
		const throwing = "if (!allowed(name)) throw new Error('x');";
		const glob = ['const safe = s.replace(/`/g, "");', "const glob = `src/*.ts`;"];
		const lines = (sign: string, ...texts: string[]) => texts.map((text) => `${sign}${text}`);
		expect(judge(diffOf("src/a.ts", ...lines("-", ...glob, throwing)))).toEqual([GUARD]);
		expect(judge(diffOf("src/a.ts", ...lines("-", "const re = /[/`]/;", ...glob.slice(1), throwing)))).toEqual([GUARD]);
		expect(judge(diffOf("src/a.vue", ...lines("-", "<!-- images: assets/* -->", throwing)))).toEqual([GUARD]);
		expect(judge(diffOf("src/a.ts", ...lines("+", ...glob, "if (false) go();")))).toEqual([REMOVED]);
		expect(judge(diffOf("src/a.ts", "-export const a = 1;", ...lines("+", ...glob, "export const a = 1;")))).toEqual(
			[],
		);
		const doc = ["/**", " * Refuses an invalid name.", " */"];
		expect(judge(diffOf("src/a.ts", ...lines("-", glob[0] as string, ...doc)))).toEqual([]);
		expect(judge(diffOf("src/a.ts", ...lines("-", "x = i++ / 2; /* note", " * refuses invalid", " */")))).toEqual([]);
		// A division and a closing tag are no regular expression.
		expect(judge(diffOf("src/a.ts", ...lines("-", "const r = a / b; const t = `", "/* x", "`;", throwing)))).toEqual([
			GUARD,
		]);
		expect(judge(diffOf("src/a.vue", ...lines("-", "<b>x</b><i>y</i>", throwing)))).toEqual([GUARD]);
	});

	test("a comment opener before the backtick that ends a template hides nothing after it", () => {
		const closing = "src/* // `; if (!ok) throw new Error('x');";
		expect(judge(diffOf("src/a.ts", "-const q = `", `-${closing}`))).toEqual([GUARD]);
	});

	test("a line of slashes costs time in proportion to its length", () => {
		for (const unit of ["= /a ", "=/[ ", "(/", "<!-- "]) {
			const diff = diffOf("src/a.ts", `-${unit.repeat(Math.ceil(100_000 / unit.length))}`);
			const started = cpuNow();
			classifyLaneCompletion({ summary: "done", diff });
			expect({ unit, slow: cpuNow() - started > 1_500 }).toEqual({ unit, slow: false });
		}
	}, 20_000);

	test("a hunk that starts inside a template reads the comment after it as a comment", async () => {
		const before = [
			"const t = `",
			"one",
			"two`;",
			"/* throw is described here",
			" * and refused */",
			"const a = 1;",
			"",
		];
		const { diff, oldBlockAt } = await commitDiff(
			"template-start",
			{ "a.ts": before.join("\n") },
			{ "a.ts": ["const t = `", "one`;", "const a = 1;", ""].join("\n") },
		);
		expect(diff).toContain("-two`;");
		expect(classifyLaneCompletion({ summary: "done", diff, oldBlockAt })).toEqual([]);
	});
});

describe("a declared deletion of a file with an unusual path", () => {
	const text = "export const gone = 1;\n";

	test("the paths git ends with a tab or puts in quotes are recognised", async () => {
		for (const [name, path] of [
			["space", "src/my file.ts"],
			["quote", 'src/my"file.ts'],
			["hangul", "src/한글 파일.ts"],
			["plain", "src/plain.ts"],
		] as const) {
			const { diff } = await commitDiff(name, { [path]: text }, { [path]: undefined });
			expect({ path, out: judge(diff, `${path} 파일을 삭제했다`) }).toEqual({ path, out: [] });
			expect({ path, out: judge(diff, "done", `- delete ${path}`) }).toEqual({ path, out: [] });
			expect({ path, out: judge(diff) }).toEqual({ path, out: [REMOVED] });
			expect({ path, out: judge(diff, `${path}는 삭제하지 않는다`) }).toEqual({ path, out: [REMOVED] });
		}
	});

	test("a file that is only edited, or whose text looks like a deletion header, is not a deleted file", () => {
		const said = "src/a.ts의 옛 코드를 삭제했다";
		expect(judge(diffOf("src/a.ts", "-export const gone = 1;"), said)).toEqual([REMOVED]);
		const forged = ["--- a/src/a.ts", "+++ /dev/null", "-export const gone = 1;"];
		expect(judge(diffOf("src/a.ts", ...forged), said)).toEqual([REMOVED]);
	});
});

test("a secret in a title is masked before the lane name is made from it", () => {
	const { title } = normalizeLaneTitle("배포 키 xoxb-TEST-0 교체");
	expect(slugify(title)).toBe("배포-키-redacted-교체");
});
