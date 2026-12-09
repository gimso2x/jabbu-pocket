import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type UpdateDeps, updateCommand } from "../src/cli/update";
import { spawnRunner } from "../src/ops/apply";
import { git } from "./helpers/git-fixtures";

interface Harness {
	root: string;
	home: string;
	/** The operational checkout `update` works on. */
	repo: string;
	/** A developer clone that publishes commits and tags to `origin`. */
	dev: string;
	ensured: string[];
	/** Queued `ensureDeps` outcomes, consumed in order; empty means `{ ok: true, detail: "fake" }`. */
	ensureOutcomes: Array<{ ok: boolean; detail: string }>;
	applied: string[][];
	out: string[];
	err: string[];
	applyRc: number;
	applyStdout: string;
	/** Runs `update` with the fakes; resolves with its exit code. */
	run(...args: string[]): Promise<number>;
	/** A commit on `dev` (file `name`), optionally tagged (annotated), pushed to origin. */
	release(name: string, tag?: string): string;
	state(): { head: string; main: string; branch: string };
}

let harness: Harness;

function makeHarness(): Harness {
	const root = mkdtempSync(join(tmpdir(), "jabbu-update-"));
	const [origin, dev, repo, home] = [
		join(root, "origin.git"),
		join(root, "dev"),
		join(root, "repo"),
		join(root, "home"),
	];
	mkdirSync(home);
	git(root, "init", "--bare", "-b", "main", origin);
	git(root, "clone", origin, dev);
	const h: Harness = {
		root,
		home,
		repo,
		dev,
		ensured: [],
		ensureOutcomes: [],
		applied: [],
		out: [],
		err: [],
		applyRc: 0,
		applyStdout: "",
		run: async (...args) => {
			const deps: UpdateDeps = {
				repoDir: repo,
				run: spawnRunner,
				bun: "bun",
				ensureDeps: async (dir) => {
					h.ensured.push(dir);
					return h.ensureOutcomes.shift() ?? { ok: true, detail: "fake" };
				},
				spawnApply: async (argv, capture) => {
					h.applied.push(argv);
					if (!capture) h.out.push(h.applyStdout);
					return { code: h.applyRc, stdout: capture ? h.applyStdout : "" };
				},
				isAlive: () => true,
				out: (text) => void h.out.push(text),
				err: (text) => void h.err.push(text),
			};
			return await updateCommand(args, home, { PATH: process.env.PATH }, deps);
		},
		release: (name, tag) => {
			writeFileSync(join(dev, name), name);
			git(dev, "add", name);
			git(dev, "commit", "-m", name);
			if (tag !== undefined) git(dev, "tag", "-a", tag, "-m", tag);
			git(dev, "push", "origin", "main", "--tags");
			return git(dev, "rev-parse", "HEAD");
		},
		state: () => ({
			head: git(repo, "rev-parse", "HEAD"),
			main: git(repo, "rev-parse", "main"),
			branch: git(repo, "branch", "--show-current"),
		}),
	};
	return h;
}

/** `repo` cloned from origin with its local main on `tag`'s commit. */
function checkout(h: Harness, tag: string): void {
	git(h.root, "clone", join(h.root, "origin.git"), h.repo);
	git(h.repo, "checkout", "-B", "main", `${tag}^{commit}`);
}

const text = (lines: string[]): string => lines.join("");

beforeEach(() => {
	harness = makeHarness();
	harness.release("one", "v0.0.1");
});

afterEach(() => {
	rmSync(harness.root, { recursive: true, force: true });
});

describe("update: moving to a release", () => {
	test("AC-1: --no-restart fast-forwards main to the annotated tag's commit, installs once, runs no apply", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		const v2 = h.release("two", "v0.0.2");
		expect(await h.run("--no-restart")).toBe(0);
		expect(h.state()).toEqual({ head: v2, main: v2, branch: "main" });
		expect(git(h.repo, "rev-parse", "v0.0.2^{commit}")).toBe(v2);
		expect(text(h.out)).toContain("v0.0.1 -> v0.0.2");
		expect(h.ensured).toHaveLength(1);
		expect(h.applied).toHaveLength(0);
	});

	test("AC-2: already on the newest stable tag changes nothing (the already path still checks the install)", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		const before = h.state();
		expect(await h.run()).toBe(0);
		expect(h.state()).toEqual(before);
		expect(text(h.out)).toContain("이미 최신");
		expect(h.ensured).toHaveLength(1);
		expect(h.applied).toHaveLength(0);
	});

	test("AC-10 (r69 F2): a failed install is never `already` — the next run installs and finishes `updated`", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		const v2 = h.release("two", "v0.0.2");
		h.ensureOutcomes.push({ ok: false, detail: "bun install boom" });
		expect(await h.run("--no-restart")).toBe(1);
		expect(h.state().main).toBe(v2);
		expect(text(h.err)).toContain("jb apply");

		// Second run: the already-path install check fails once more, then the retry installs.
		h.ensureOutcomes.push({ ok: false, detail: "bun install boom" }, { ok: true, detail: "fake" });
		h.out.length = 0;
		h.err.length = 0;
		expect(await h.run("--json", "--no-restart")).toBe(0);
		expect(JSON.parse(text(h.out)) as Record<string, unknown>).toMatchObject({ result: "updated", rc: 0 });
		expect(h.ensured).toHaveLength(3);
		expect(h.applied).toHaveLength(0);
	});

	test("AC-4: --detach --timeout passes through to one child apply after the install; its rc is update's rc", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		h.release("two", "v0.0.2");
		expect(await h.run("--detach", "--timeout", "5")).toBe(0);
		expect(h.ensured).toHaveLength(1);
		expect(h.applied).toEqual([
			["bun", "--no-env-file", join(h.repo, "src", "main.ts"), "apply", "--detach", "--timeout", "5"],
		]);
		expect(text(h.out)).toContain("started");
		for (const rc of [1, 3]) {
			h.applyRc = rc;
			h.release(`more${rc}`, `v0.1.${rc}`);
			expect(await h.run("--timeout", "5")).toBe(rc);
		}
	});

	test("AC-6: pre-release tags are skipped unless named with --tag", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		const v2 = h.release("two", "v0.0.2");
		const rc = h.release("three", "v0.0.3-rc.1");
		expect(await h.run("--no-restart")).toBe(0);
		expect(h.state().main).toBe(v2);
		expect(await h.run("--no-restart", "--tag", "v0.0.3-rc.1")).toBe(0);
		expect(h.state().main).toBe(rc);
	});
});

describe("update: refusals leave the checkout alone", () => {
	async function refused(h: Harness, expectedRc: number, ...args: string[]): Promise<void> {
		const before = h.state();
		expect(await h.run(...args)).toBe(expectedRc);
		expect(h.state()).toEqual(before);
		expect(h.ensured).toHaveLength(0);
		expect(h.applied).toHaveLength(0);
		expect(h.err.join("").trim().split("\n")).toHaveLength(1);
	}

	test("AC-3: tracked change, other branch, diverged main, live apply.lock: rc 3", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		h.release("two", "v0.0.2");
		writeFileSync(join(h.repo, "one"), "changed");
		await refused(h, 3);
		git(h.repo, "checkout", "--", "one");

		h.err.length = 0;
		git(h.repo, "checkout", "-b", "feature");
		await refused(h, 3);
		git(h.repo, "checkout", "main");

		h.err.length = 0;
		writeFileSync(join(h.repo, "local"), "local");
		git(h.repo, "add", "local");
		git(h.repo, "commit", "-m", "local");
		await refused(h, 3);
		git(h.repo, "reset", "--hard", "v0.0.1^{commit}");

		h.err.length = 0;
		writeFileSync(
			join(h.home, "apply.lock"),
			`${JSON.stringify({ pid: process.pid, stamp: "20261209-000000", startedAt: new Date().toISOString() })}\n`,
		);
		await refused(h, 3);
	});

	test("AC-3: a tracked change under docs/ refuses", async () => {
		const h = harness;
		mkdirSync(join(h.dev, "docs"));
		writeFileSync(join(h.dev, "docs", "note.md"), "x");
		git(h.dev, "add", "docs/note.md");
		git(h.dev, "commit", "-m", "docs");
		git(h.dev, "tag", "-a", "v0.0.2", "-m", "v0.0.2");
		git(h.dev, "push", "origin", "main", "--tags");
		checkout(h, "v0.0.2");
		h.release("three", "v0.0.3");
		writeFileSync(join(h.repo, "docs", "note.md"), "edited");
		await refused(h, 3);
	});

	test("AC-5: an older --tag is refused; a missing --tag, no stable tag, a valueless --tag fail", async () => {
		const h = harness;
		h.release("two", "v0.0.2");
		checkout(h, "v0.0.2");
		await refused(h, 3, "--tag", "v0.0.1");
		h.err.length = 0;
		await refused(h, 1, "--tag", "v9.9.9");
		h.err.length = 0;
		expect(await h.run("--tag")).toBe(2);
		expect(h.applied).toHaveLength(0);
		expect(h.state().main).toBe(git(h.repo, "rev-parse", "v0.0.2^{commit}"));
	});

	test("AC-5: no stable tag on origin main is rc 1", async () => {
		const h = harness;
		git(h.dev, "tag", "-d", "v0.0.1");
		git(h.dev, "push", "origin", ":refs/tags/v0.0.1");
		git(h.dev, "tag", "-a", "v0.0.2-rc.1", "-m", "rc");
		git(h.dev, "push", "origin", "--tags");
		git(h.root, "clone", join(h.root, "origin.git"), h.repo);
		await refused(h, 1);
	});
});

describe("update: after a code rollback", () => {
	/** main on v0.0.2 (the cause), lastGood v0.0.1; the journal names both. Returns the shas. */
	function rolledBack(h: Harness, detached: boolean): { cause: string; lastGood: string } {
		const cause = h.release("two", "v0.0.2");
		checkout(h, "v0.0.2");
		const lastGood = git(h.repo, "rev-parse", "v0.0.1^{commit}");
		writeFileSync(
			join(git(h.repo, "rev-parse", "--absolute-git-dir"), "jabbu-code-rollback.json"),
			JSON.stringify({ lastGood, head: cause, stamp: "20261209-000000", home: h.home }),
		);
		if (detached) git(h.repo, "checkout", "--detach", lastGood);
		return { cause, lastGood };
	}

	for (const detached of [true, false]) {
		const label = detached ? "detached@lastGood" : "main@journal.head";
		test(`AC-7: ${label}: the cause commit is refused, a newer tag fast-forwards main`, async () => {
			const h = harness;
			const { cause } = rolledBack(h, detached);
			const before = h.state();
			expect(await h.run("--no-restart", "--tag", "v0.0.2")).toBe(3);
			expect(h.state()).toEqual(before);
			expect(before.branch).toBe(detached ? "" : "main");

			const v3 = h.release("three", "v0.0.3");
			h.err.length = 0;
			expect(await h.run("--no-restart")).toBe(0);
			expect(h.state()).toEqual({ head: v3, main: v3, branch: "main" });
			expect(h.err.join("")).toContain("코드 롤백 기록");
			expect(cause).not.toBe(v3);
		});
	}

	test("AC-7: detached@lastGood with a target that is not a descendant of main stays detached, rc 3", async () => {
		const h = harness;
		rolledBack(h, false);
		writeFileSync(join(h.repo, "local"), "local");
		git(h.repo, "add", "local");
		git(h.repo, "commit", "-m", "local");
		const head = git(h.repo, "rev-parse", "HEAD");
		const lastGood = git(h.repo, "rev-parse", "v0.0.1^{commit}");
		writeFileSync(
			join(git(h.repo, "rev-parse", "--absolute-git-dir"), "jabbu-code-rollback.json"),
			JSON.stringify({ lastGood, head, stamp: "20261209-000000", home: h.home }),
		);
		git(h.repo, "checkout", "--detach", lastGood);
		h.release("three", "v0.0.3");
		const before = h.state();
		expect(await h.run("--no-restart")).toBe(3);
		expect(h.state()).toEqual(before);
		expect(before.branch).toBe("");
	});
});

describe("update --json", () => {
	test("AC-8: stdout is one JSON document on every path, with result, apply and rc", async () => {
		const h = harness;
		checkout(h, "v0.0.1");
		const parse = (): Record<string, unknown> => {
			const doc = JSON.parse(text(h.out)) as Record<string, unknown>;
			h.out.length = 0;
			return doc;
		};
		expect(await h.run("--json")).toBe(0);
		expect(parse()).toMatchObject({ result: "already", apply: "skipped", rc: 0 });

		h.release("two", "v0.0.2");
		expect(await h.run("--json", "--no-restart")).toBe(0);
		expect(parse()).toMatchObject({ result: "updated", apply: "skipped", rc: 0, fromTag: "v0.0.1", toTag: "v0.0.2" });

		h.release("three", "v0.0.3");
		h.applyStdout = "step one\nstep two\n";
		h.applyRc = 1;
		expect(await h.run("--json")).toBe(1);
		expect(parse()).toMatchObject({ result: "updated", apply: "done", rc: 1, applyOutput: "step one\nstep two\n" });

		writeFileSync(join(h.repo, "one"), "dirty");
		h.release("four", "v0.0.4");
		expect(await h.run("--json")).toBe(3);
		expect(parse()).toMatchObject({ result: "refused", apply: "skipped", rc: 3 });
	});
});

describe("jb entry point", () => {
	test("AC-9: package.json bin has jb and jabbu-pocket on src/main.ts; --help lists update", async () => {
		const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
			bin: Record<string, string>;
		};
		expect(pkg.bin.jb).toBe("src/main.ts");
		expect(pkg.bin["jabbu-pocket"]).toBe("src/main.ts");
		const proc = Bun.spawn(["bun", "--no-env-file", "src/main.ts", "--help"], {
			cwd: join(import.meta.dir, ".."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const help = await new Response(proc.stderr).text();
		expect(await proc.exited).toBe(0);
		expect(help).toMatch(/^ {2}update /m);
	});
});
