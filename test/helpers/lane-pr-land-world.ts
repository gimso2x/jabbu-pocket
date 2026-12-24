import { afterEach, beforeEach, expect } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LaneLandRepoConfig } from "../../src/config-validate";
import type { LanePrLand } from "../../src/lane-meta-deps";
import type { PrTools } from "../../src/lanes/pr";
import { PR_LAND_POLL_MS, type PrLandDeps, type PrLandInput } from "../../src/lanes/pr-land-steps";
import { checkLeaks } from "../../src/release/leak-check";
import type { LaneRow } from "../../src/store/lane-rows";
import { CHANNEL, makeHome, type TestHome } from "./bot-home";
import { FakeGh } from "./fake-gh";
import { git, makeRepoWithRemote } from "./git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./lane-harness";
import { trackedRealTempDir } from "./tracked-temp-dir";

export interface Fixture {
	repo: string;
	bare: string;
	fake: FakeGh;
	config: LaneLandRepoConfig;
	denylistFile: string;
	gitleaks: string;
	/** `requestApproval` calls: a PR landing never asks. */
	approvals: number;
	/** Calls of the real leak check. */
	leakChecks: number;
}

export interface Closed {
	name: string;
	originKey: string;
	cwd: string;
	branch: string;
	sha: string;
}

/** Shared setup of the lane-pr-land test files: own-repository PR landing over real git in temp directories, a local bare repository as the GitHub copy and a fake `gh`. Call inside a `describe`. */
export function usePrLandWorld() {
	const SLUG = "acme/widgets";
	const GITHUB_URL = `https://github.com/${SLUG}.git`;
	// Planted denylist marker (not an owner identifier: the real denylist is never read here).
	const PLANTED = "planted-owner-marker-7310";
	const CHECK_A = 'a.txt가 있다 [check: command ["test","-f","a.txt"]]';

	const home = {} as TestHome;
	const repos: string[] = [];
	const scratch: string[] = [];

	beforeEach(() => {
		Object.assign(home, makeHome("jabbu-pr-land-home-"));
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos.splice(0)) removeRepoAndWorktrees(repo);
		for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const tempDir = (prefix: string): string => trackedRealTempDir(scratch, prefix);

	const headOf = (dir: string, ref = "HEAD"): string => git(dir, "rev-parse", ref);

	/** Commits `files` in `dir`, each with `content` (default: its name); returns the new HEAD. */
	function commitIn(dir: string, files: string[], content?: string, ...config: string[]): string {
		for (const file of files) writeFileSync(join(dir, file), content ?? `${file}\n`);
		git(dir, "add", "--", ...files);
		git(dir, ...config, "commit", "-q", "-m", `add ${files.join(" ")}`);
		return headOf(dir);
	}

	/** A repository whose `origin` is a GitHub address backed by a local bare repository, plus the fake `gh` over it. */
	function fixture(config: Partial<LaneLandRepoConfig> = {}): Fixture {
		const bare = tempDir("jabbu-pr-land-bare-");
		const repo = makeRepoWithRemote(repos, bare, { url: GITHUB_URL, push: true });
		const records = tempDir("jabbu-pr-land-records-");
		const denylistFile = join(records, "denylist.txt");
		writeFileSync(denylistFile, `# planted\n${PLANTED}\n`);
		// A gitleaks that finds nothing: the leak check itself (git, denylist) is the real one.
		const gitleaks = join(records, "gitleaks");
		writeFileSync(gitleaks, "#!/bin/sh\nexit 0\n");
		chmodSync(gitleaks, 0o755);
		return {
			repo,
			bare,
			fake: new FakeGh({ slug: SLUG, bare }),
			config: { mode: "pr", ...config },
			denylistFile,
			gitleaks,
			approvals: 0,
			leakChecks: 0,
		};
	}

	/** Another change reaches the base branch on the remote: `files` (path to text), committed on `main` and pushed. */
	function pushMain(fx: Fixture, files: Record<string, string>): void {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(fx.repo, path)), { recursive: true });
			writeFileSync(join(fx.repo, path), text);
		}
		git(fx.repo, "add", "--", ...Object.keys(files));
		git(fx.repo, "commit", "-q", "-m", "main moves");
		git(fx.repo, "push", "-q", "origin", "main");
	}

	function prHarness(fx: Fixture, extra: Parameters<typeof laneHarness>[1] = {}): LaneHarness {
		return laneHarness(home.dir, {
			prTools: fx.fake.tools,
			landMode: async () => ({ config: fx.config, denylistFile: fx.denylistFile }),
			prLandSeams: {
				gitleaks: fx.gitleaks,
				checkLeaks: (input) => {
					fx.leakChecks += 1;
					return checkLeaks(input);
				},
			},
			requestApproval: async () => {
				fx.approvals += 1;
				throw new Error("a PR landing must not ask for an approval");
			},
			...extra,
		});
	}

	function requireLane(h: LaneHarness, name: string): LaneRow {
		const lane = h.store.getLane(name);
		if (lane === undefined) throw new Error(`no lane ${name}`);
		return lane;
	}

	async function startLane(
		h: LaneHarness,
		repo: string,
	): Promise<Closed & { claim(files: string[], content?: string): Promise<string> }> {
		const started = await h.manager.start({
			title: "land",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		const claim = async (files: string[], content?: string): Promise<string> => {
			const sha = commitIn(started.cwd, files, content);
			const answer = await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: "HEAD",
				summary: "a.txt 추가",
			});
			expect(answer).toContain("검증 통과");
			await h.settle();
			return sha;
		};
		const branch = requireLane(h, started.name).meta.branch ?? "";
		return { name: started.name, originKey: started.originKey, cwd: started.cwd, branch, sha: "", claim };
	}

	/** A lane with one commit (`a.txt`) claimed and closed, its landing pending. */
	async function closeLane(h: LaneHarness, repo: string): Promise<Closed> {
		const lane = await startLane(h, repo);
		return { ...lane, sha: await lane.claim(["a.txt"]) };
	}

	/** The owner asks for the merge and the background work settles. */
	async function land(h: LaneHarness, name: string): Promise<void> {
		await h.manager.requestLand(name, "owner");
		await h.settle();
	}

	/** The next poll: past the interval, one tick, background work settled. */
	async function poll(h: LaneHarness): Promise<void> {
		h.advance(PR_LAND_POLL_MS + 1);
		await h.manager.tick();
		await h.settle();
	}

	/** The lane after `land`: its PR is open. */
	async function openLane(fx: Fixture, h: LaneHarness): Promise<Closed> {
		const lane = await closeLane(h, fx.repo);
		await land(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pr-open");
		return lane;
	}

	const landOf = (h: LaneHarness, name: string) => requireLane(h, name).meta.land;
	const pushes = (fx: Fixture) => fx.fake.callsOf("git", "push");
	const ghCalls = (fx: Fixture) => fx.fake.calls.filter((call) => call.program === "gh");
	const reasonOf = (h: LaneHarness, name: string): string => landOf(h, name)?.reason ?? "";

	/** Nothing the planted text matched is in the lane, its logs, the thread or the fake's records. */
	function expectNoPlanted(fx: Fixture, h: LaneHarness, name: string): void {
		const seen = JSON.stringify([requireLane(h, name), h.logs, h.transport.calls, fx.fake.calls.map((c) => c.argv)]);
		expect(seen).not.toContain(PLANTED);
	}

	function stubInput(dir: string, overrides: Partial<PrLandInput> = {}): PrLandInput {
		const sha = overrides.sha ?? "a".repeat(40);
		return {
			repo: dir,
			worktree: join(dir, "none"),
			branch: "lane/x",
			baseBranch: "main",
			sha,
			checksHead: sha,
			title: "t",
			summary: "s",
			config: { mode: "pr" },
			denylistFile: join(dir, "denylist.txt"),
			frozen: false,
			...overrides,
		};
	}

	function savedPrLand(overrides: Partial<LanePrLand> = {}): LanePrLand {
		return {
			branch: "lane/x",
			number: 1,
			slug: SLUG,
			pushedSha: "a".repeat(40),
			pushedAt: 0,
			step: "pr-created",
			...overrides,
		};
	}

	function stubDeps(opts: {
		git?: PrLandDeps["git"];
		toolsGit?: PrTools["git"];
		gh: PrTools["gh"];
		save?: PrLandDeps["save"];
	}): PrLandDeps {
		return {
			git: opts.git ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
			tools: {
				git: opts.toolsGit ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
				gh: opts.gh,
			},
			signal: new AbortController().signal,
			checkLeaks: async () => ({ ok: true }),
			gitleaks: undefined,
			removeWorktree: async () => {},
			now: () => 10,
			save: opts.save ?? (() => {}),
		};
	}

	function openStubDeps(sha: string, gh: PrTools["gh"], save?: PrLandDeps["save"]): PrLandDeps {
		return stubDeps({
			git: async (argv) =>
				argv.includes("--get")
					? { code: 0, stdout: `${GITHUB_URL}\n`, stderr: "" }
					: { code: 0, stdout: "", stderr: "" },
			toolsGit: async (argv) =>
				argv.includes("ls-remote")
					? { code: 0, stdout: `${sha}\trefs/heads/lane/x\n`, stderr: "" }
					: { code: 0, stdout: "", stderr: "" },
			gh,
			save,
		});
	}

	const openPrView = (sha: string, state = "OPEN") =>
		JSON.stringify({ state, headRefOid: sha, mergeCommit: null, title: "t", body: "b" });

	const run = (
		id: number,
		name: string,
		status: string,
		conclusion: string | null,
		sha: string,
		url = "https://x/y",
	) => ({
		id,
		name,
		status,
		conclusion,
		head_sha: sha,
		app: { id: 15368 },
		html_url: url,
	});
	const checksReply = (_sha: string, runs: ReturnType<typeof run>[]) => ({
		code: 0,
		stderr: "",
		stdout: JSON.stringify({ total_count: runs.length, check_runs: runs }),
	});

	const started = async (config: Partial<LaneLandRepoConfig> = {}) => {
		const fx = fixture(config);
		const h = prHarness(fx);
		return { fx, h, lane: await startLane(h, fx.repo) };
	};

	const closed = async (config: Partial<LaneLandRepoConfig> = {}) => {
		const fx = fixture(config);
		const h = prHarness(fx);
		return { fx, h, lane: await closeLane(h, fx.repo) };
	};

	const opened = async (config: Partial<LaneLandRepoConfig> = {}) => {
		const { fx, h, lane } = await closed(config);
		await land(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pr-open");
		return { fx, h, lane };
	};

	return {
		SLUG,
		GITHUB_URL,
		PLANTED,
		CHECK_A,
		home,
		tempDir,
		headOf,
		commitIn,
		fixture,
		pushMain,
		prHarness,
		requireLane,
		startLane,
		closeLane,
		land,
		poll,
		openLane,
		landOf,
		pushes,
		ghCalls,
		reasonOf,
		expectNoPlanted,
		stubInput,
		savedPrLand,
		stubDeps,
		openStubDeps,
		openPrView,
		run,
		checksReply,
		started,
		closed,
		opened,
	};
}
