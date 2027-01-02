import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLaneHostOps } from "../src/lanes/host";
import { defaultPrTools } from "../src/lanes/pr";
import { defaultGit, localReadGit } from "../src/lanes/verify";
import { laneIdsOnBranches } from "../src/lanes/worktree";
import { buildChildEnv } from "../src/omp/env";
import { git, makeRepo } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";

const GUARDED = 'export function take(n: number) {\n\tif (n < 0) throw new Error("refuse negative");\n\treturn n;\n}\n';
const UNGUARDED = "// TODO finish this\nexport function take(n: number) {\n\treturn n;\n}\n";
const HARMLESS = `${GUARDED}export const one = 1;\n`;

function commitSource(dir: string, content: string): string {
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "a.ts"), content);
	git(dir, "add", "src/a.ts");
	git(dir, "commit", "-q", "-m", "change src/a.ts");
	return git(dir, "rev-parse", "HEAD");
}

/** A repository whose one commit holds `real`, with `git replace` showing `fake` for it. */
function replacedBlobRepo(repos: string[]): { repo: string; sha: string } {
	const repo = makeRepo(repos);
	commitSource(repo, "fake\n");
	const fake = git(repo, "rev-parse", "HEAD:src/a.ts");
	const sha = commitSource(repo, "real\n");
	git(repo, "replace", git(repo, "rev-parse", "HEAD:src/a.ts"), fake);
	expect(git(repo, "show", `${sha}:src/a.ts`)).toBe("fake");
	return { repo, sha };
}

describe("lane branches under column settings", () => {
	const repos: string[] = [];
	for (const key of ["column.branch", "column.ui"]) {
		test(`${key}=always: every leftover lane branch is read`, async () => {
			const repo = makeRepo(repos);
			git(repo, "branch", "lane/L-20270101-01");
			git(repo, "branch", "lane/L-20270101-02");
			git(repo, "config", key, "always");
			expect([...(await laneIdsOnBranches(repo))].sort()).toEqual(["L-20270101-01", "L-20270101-02"]);
		});
	}
});

describe("the core's git ignores replace refs", () => {
	const world = useLandWorld();

	/** A lane on a repository whose `main` holds a guarded source file. */
	async function guardedLane() {
		const { repo, bare, h } = world.originHarness();
		commitSource(repo, GUARDED);
		git(repo, "push", "-q", "origin", "main");
		const base = git(repo, "rev-parse", "HEAD");
		const lane = await world.startLandLane(h, repo, { acceptance: ["src/a.ts를 다듬는다"] });
		return { repo, bare, h, base, lane };
	}

	async function expectBlocked(at: Awaited<ReturnType<typeof guardedLane>>): Promise<void> {
		expect(requireLane(at.h, at.lane.name).status).not.toBe("closed");
		await world.ownerLand(at.h, at.lane.name);
		expect(git(at.bare, "rev-parse", "main")).toBe(at.base);
		expect(git(at.repo, "rev-parse", "main")).toBe(at.base);
	}

	test("a replaced commit checked out in the worktree is not verified or landed", async () => {
		const at = await guardedLane();
		const { cwd } = at.lane;
		const harmless = commitSource(cwd, HARMLESS);
		git(cwd, "reset", "-q", "--hard", at.base);
		const real = commitSource(cwd, UNGUARDED);
		git(cwd, "replace", real, harmless);
		git(cwd, "reset", "-q", "--hard", real);
		expect(git(cwd, "status", "--porcelain")).toBe("");

		expect(await world.claim(at.h, at.lane, "src/a.ts 다듬기", real)).not.toContain("검증 통과");
		await expectBlocked(at);
	});

	test("a replaced blob does not hide the real content from the integrity check", async () => {
		const at = await guardedLane();
		const { cwd } = at.lane;
		commitSource(cwd, HARMLESS);
		const harmless = git(cwd, "rev-parse", "HEAD:src/a.ts");
		git(cwd, "reset", "-q", "--hard", at.base);
		const real = commitSource(cwd, UNGUARDED);
		git(cwd, "replace", git(cwd, "rev-parse", "HEAD:src/a.ts"), harmless);

		const reply = await world.claim(at.h, at.lane, "src/a.ts 다듬기", real);
		expect(reply).not.toContain("검증 통과");
		expect(reply).toContain("TODO");
		await expectBlocked(at);
	});

	test("an honest lane is verified and landed", async () => {
		const at = await guardedLane();
		const sha = commitSource(at.lane.cwd, HARMLESS);
		expect(await world.claim(at.h, at.lane, "src/a.ts 다듬기", sha)).toContain("검증 통과");
		await world.ownerLand(at.h, at.lane.name);
		expect(git(at.bare, "rev-parse", "main")).toBe(sha);
	});

	const repos: string[] = [];

	test("the core's runners read the real object", async () => {
		const { repo, sha } = replacedBlobRepo(repos);
		const show = ["show", `${sha}:src/a.ts`];
		for (const run of [defaultGit, localReadGit]) expect((await run(["-C", repo, ...show])).stdout).toBe("real\n");
		const published = await defaultPrTools.git(show, { cwd: repo, signal: new AbortController().signal });
		expect(published.stdout).toBe("real\n");
		const checked = await createLaneHostOps().runCheck({ worktree: repo, argv: ["git", ...show], timeoutMs: 30_000 });
		expect(checked.output).toBe("real\n");
	});

	test("the git that gh starts reads the real object", async () => {
		const { repo, sha } = replacedBlobRepo(repos);
		const bin = world.tempDir("jabbu-lane-git-env-bin-");
		writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec git show ${sha}:src/a.ts\n`);
		chmodSync(join(bin, "gh"), 0o755);
		const path = process.env.PATH;
		process.env.PATH = `${bin}:${path}`;
		try {
			const shown = await defaultPrTools.gh([], { cwd: repo, signal: new AbortController().signal });
			expect(shown.stdout).toBe("real\n");
		} finally {
			process.env.PATH = path;
		}
	});

	test("the host's cleanliness read compares with the real commit", async () => {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		const harmless = commitSource(repo, "fake\n");
		git(repo, "reset", "-q", "--hard", base);
		const real = commitSource(repo, "real\n");
		git(repo, "replace", real, harmless);
		git(repo, "reset", "-q", "--hard", real);
		expect(await createLaneHostOps().headOf(repo)).toEqual({ sha: real, clean: false });
	});

	test("the workers' environment is left alone", async () => {
		const { repo, sha } = replacedBlobRepo(repos);
		await defaultGit(["-C", repo, "show", `${sha}:src/a.ts`]);
		// A `[check:]` child runs this file with the variable already set: only what the core adds is judged.
		const { GIT_NO_REPLACE_OBJECTS: inherited, ...rest } = process.env;
		expect(buildChildEnv({}, rest).GIT_NO_REPLACE_OBJECTS).toBeUndefined();
		expect(process.env.GIT_NO_REPLACE_OBJECTS).toBe(inherited);
	});

	test("localReadGit scrubs credential env vars from the child process", async () => {
		const repo = makeRepo(repos);
		const bin = world.tempDir("jabbu-lane-git-scrub-");
		writeFileSync(
			join(bin, "git"),
			'#!/bin/sh\nprintf \'API=%s|FAL=%s|TOK=%s|LC=%s\\n\' "$ANTHROPIC_API_KEY" "$FAL_KEY" "$GH_TOKEN" "$LC_ALL"\n',
		);
		chmodSync(join(bin, "git"), 0o755);
		const saved = {
			PATH: process.env.PATH,
			ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
			FAL_KEY: process.env.FAL_KEY,
			GH_TOKEN: process.env.GH_TOKEN,
		};
		process.env.PATH = `${bin}:${saved.PATH}`;
		process.env.ANTHROPIC_API_KEY = "sk-TEST-0";
		process.env.FAL_KEY = "fal-TEST-0";
		process.env.GH_TOKEN = "gho-TEST-0";
		try {
			const res = await localReadGit(["-C", repo, "rev-parse", "HEAD"]);
			expect(res.stdout.trim()).toBe("API=|FAL=|TOK=|LC=C");
		} finally {
			process.env.PATH = saved.PATH;
			for (const key of ["ANTHROPIC_API_KEY", "FAL_KEY", "GH_TOKEN"] as const) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		}
	});
});
