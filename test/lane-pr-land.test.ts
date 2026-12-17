import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaneLandRepoConfig } from "../src/config-validate";
import type { LanePrLand, PrStep } from "../src/lane-meta-deps";
import { laneLandBlockers } from "../src/lanes/land";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { PrTools } from "../src/lanes/pr";
import { openPrLanding, pollPrLanding } from "../src/lanes/pr-land";
import {
	type LaneLandMode,
	newRun,
	PR_LAND_POLL_MS,
	type PrLandDeps,
	type PrLandInput,
	reworkedPrLand,
	viewPr,
} from "../src/lanes/pr-land-steps";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED, OWNER_ACCEPTED, OWNER_PAUSE_HELD } from "../src/lanes/status";
import { checkLeaks } from "../src/release/leak-check";
import type { LaneLand, LaneMeta } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeGh } from "./helpers/fake-gh";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

describe("lane-pr-land", () => {
	// Own-repository PR landing: real git in temp directories, a local bare repository as the
	// GitHub copy of the repository (the remote URL is a GitHub address that `insteadOf` points at it), a fake `gh`.

	const SLUG = "acme/widgets";
	const GITHUB_URL = `https://github.com/${SLUG}.git`;
	// Planted denylist marker (not an owner identifier: the real denylist is never read here).
	const PLANTED = "planted-owner-marker-7310";
	const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';

	let home: TestHome;
	let repos: string[];
	let scratch: string[];

	beforeEach(() => {
		home = makeHome("jabbu-pr-land-home-");
		repos = [];
		scratch = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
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

	interface Fixture {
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

	/** A repository whose `origin` is a GitHub address backed by a local bare repository, plus the fake `gh` over it. */
	function fixture(config: Partial<LaneLandRepoConfig> = {}): Fixture {
		const repo = makeRepo(repos);
		const bare = tempDir("jabbu-pr-land-bare-");
		git(bare, "init", "-q", "--bare");
		git(repo, "remote", "add", "origin", GITHUB_URL);
		git(repo, "config", `url.${bare}.insteadOf`, GITHUB_URL);
		git(repo, "push", "-q", "origin", "main");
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

	interface Closed {
		name: string;
		originKey: string;
		cwd: string;
		branch: string;
		sha: string;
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
			worktree: { drift: async () => undefined, cleanUp: async () => undefined },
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

	describe("AC-3 게이트: push·gh 호출 0회로 blocked", () => {
		test("AC-3 meta.checks.head가 claim과 다르면 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			const { checks } = requireLane(h, lane.name).meta;
			h.store.patchLane(lane.name, undefined, {
				checks: { ...checks, head: "0".repeat(40), results: checks?.results ?? [] },
			});
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("재실행 검사");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			h.close();
		});

		test("AC-3 worktree에 미커밋 변경이 있으면 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			writeFileSync(join(lane.cwd, "wip.txt"), "wip\n");
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("미커밋 변경");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			h.close();
		});

		test("AC-3 누출 검사에 걸리면 blocked: 일치한 글자는 어디에도 없다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await startLane(h, fx.repo);
			await lane.claim(["a.txt"], `${PLANTED}\n`);
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("누출 검사 실패 1건");
			expect(reasonOf(h, lane.name)).toContain("a.txt:1 (denylist)");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			expectNoPlanted(fx, h, lane.name);
			h.close();
		});

		test("AC-3 검사가 없는 레인(checksHead 없음)은 게이트에 막히지 않고 PR이 열린다", async () => {
			const dir = tempDir("jabbu-pr-land-nochecks-");
			const sha = "b".repeat(40);
			// No `[check:]` acceptance: `#closeIfChecksPass` records no `meta.checks`, so the gate has no head to pin.
			const input = stubInput(dir, { worktree: dir, sha, checksHead: undefined });
			let saved: LanePrLand | undefined;
			const deps = openStubDeps(
				sha,
				async (argv) =>
					argv[0] === "pr" && argv[1] === "list"
						? { code: 0, stdout: "[]", stderr: "" }
						: argv[0] === "pr" && argv[1] === "create"
							? { code: 0, stdout: `https://github.com/${SLUG}/pull/7\n`, stderr: "" }
							: { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` },
				(state) => {
					saved = state;
				},
			);
			const outcome = await openPrLanding(input, deps);
			expect(outcome).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 7 } });
			expect(saved?.step).toBe("pr-created");
		});

		test("AC-3 base가 앞서 있으면 레인으로 되돌린다(`git merge`로 합치라고, rebase·force push 금지): push·gh 0회", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			commitIn(fx.repo, ["elsewhere.txt"]);
			git(fx.repo, "push", "-q", "origin", "main");
			await land(h, lane.name);
			expect(requireLane(h, lane.name).status).toBe("working");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			const prompts =
				h.drivers.get(lane.originKey)?.calls.filter((call) => call.includes("git merge origin/main")) ?? [];
			expect(prompts.length).toBeGreaterThan(0);
			expect(landOf(h, lane.name)?.prLand?.step).toBeUndefined();
			h.close();
		});
	});

	describe("AC-6 PR 생성", () => {
		test("AC-6 origin에 레인 브랜치를 force 없이 push하고, 본문은 임시 파일로 넘기고, 끝나면 그 디렉터리가 없다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const pushed = pushes(fx);
			expect(pushed).toHaveLength(1);
			expect(pushed[0]?.argv.slice(-3)).toEqual(["push", "origin", `${lane.sha}:refs/heads/${lane.branch}`]);
			expect(pushed[0]?.argv.some((arg) => arg.includes("force") || arg.startsWith("+") || arg === "-f")).toBe(false);
			expect(headOf(fx.bare, `refs/heads/${lane.branch}`)).toBe(lane.sha);
			expect(fx.fake.callsOf("gh", "fork")).toHaveLength(0);
			const created = fx.fake.callsOf("gh", "pr", "create");
			expect(created).toHaveLength(1);
			expect(created[0]?.argv).toContain("--body-file");
			const body = created[0]?.bodyFile;
			expect(body?.text).toContain("a.txt 추가");
			expect(body?.text).not.toContain(lane.cwd);
			expect(fx.fake.bodyDirs).toHaveLength(1);
			expect(existsSync(fx.fake.bodyDirs[0] ?? "")).toBe(false);
			expect(landOf(h, lane.name)).toMatchObject({
				state: "pr-open",
				mode: "pr",
				prLand: { number: 1, step: "pr-created" },
			});
			h.close();
		});

		test("AC-6 남의 포크 PR이 같은 브랜치 이름으로 열려 있어도 채택하지 않고 자기 PR을 만든다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			fx.fake.prs.push({
				number: 7,
				url: "https://github.com/other-dev/widgets/pull/7",
				head: lane.branch,
				base: "main",
				title: "foreign",
				body: "",
				state: "OPEN",
				headSha: "f".repeat(40),
				owner: "other-dev",
			});
			await land(h, lane.name);
			expect(fx.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(landOf(h, lane.name)?.prLand).toMatchObject({ number: 2, step: "pr-created" });
			h.close();
		});

		test("r25 F6+F7: ensurePr ignores a PR to another base or a draft PR, and adopts a ready PR on the same base (stubbed deps)", async () => {
			const dir = tempDir("jabbu-pr-land-r25f6f7-");
			const sha = "b".repeat(40);
			const listedPr = (base: string, draft: boolean) => ({
				number: 9,
				url: `https://github.com/${SLUG}/pull/9`,
				headRefOid: sha,
				headRepositoryOwner: { login: "acme" },
				baseRefName: base,
				isDraft: draft,
			});
			let listed: unknown[] = [listedPr("develop", false)];
			let creates = 0;
			const input = stubInput(dir, { worktree: dir, sha, checksHead: undefined });
			const deps = openStubDeps(sha, async (argv) => {
				if (argv[0] === "pr" && argv[1] === "list") return { code: 0, stdout: JSON.stringify(listed), stderr: "" };
				if (argv[0] === "pr" && argv[1] === "create") {
					creates += 1;
					return { code: 0, stdout: `https://github.com/${SLUG}/pull/7\n`, stderr: "" };
				}
				return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
			});
			const otherBase = await openPrLanding(input, deps);
			expect(otherBase).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 7 } });
			expect(creates).toBe(1);
			listed = [listedPr("main", true)];
			const draft = await openPrLanding(input, deps);
			expect(draft).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 7 } });
			expect(creates).toBe(2);
			listed = [listedPr("main", false)];
			const ready = await openPrLanding(input, deps);
			expect(ready).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 9 } });
			expect(creates).toBe(2);
		});

		test("AC-6 이미 열린 PR이 있으면 `gh pr create`를 부르지 않고 그 번호를 쓴다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			git(lane.cwd, "push", "-q", "origin", `${lane.sha}:refs/heads/${lane.branch}`);
			fx.fake.prs.push({
				number: 7,
				url: `https://github.com/${SLUG}/pull/7`,
				head: lane.branch,
				base: "main",
				title: "land",
				body: "",
				state: "OPEN",
				headSha: lane.sha,
			});
			await land(h, lane.name);
			expect(fx.fake.callsOf("gh", "pr", "create")).toHaveLength(0);
			expect(landOf(h, lane.name)?.prLand).toMatchObject({ number: 7, step: "pr-created" });
			h.close();
		});

		test("r25 F1: ensurePr asks `gh pr list` with --limit 100 (stubbed deps: the fixture's insteadOf is dropped by the local git wrapper, CI is the gate for it)", async () => {
			const dir = tempDir("jabbu-pr-land-r25f1-");
			const sha = "b".repeat(40);
			const ghCalls: string[][] = [];
			const input = stubInput(dir, { worktree: dir, sha, checksHead: undefined });
			const deps = openStubDeps(sha, async (argv) => {
				ghCalls.push(argv);
				return argv[0] === "pr" && argv[1] === "list"
					? { code: 0, stdout: "[]", stderr: "" }
					: argv[0] === "pr" && argv[1] === "create"
						? { code: 0, stdout: `https://github.com/${SLUG}/pull/7\n`, stderr: "" }
						: { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
			});
			const outcome = await openPrLanding(input, deps);
			expect(outcome).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 7 } });
			const lists = ghCalls.filter((argv) => argv[0] === "pr" && argv[1] === "list");
			expect(lists).toHaveLength(1);
			expect(lists[0]).toContain("--limit");
			expect(lists[0]?.[lists[0].indexOf("--limit") + 1]).toBe("100");
		});
	});

	describe("AC-7·AC-10·AC-12 착지 전체", () => {
		test("AC-7 승인 카드 0회, AC-10 squash 머지는 검사한 sha에 고정, AC-12 로컬 base == origin/base·worktree·브랜치 제거", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const before = headOf(fx.repo);
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			const landed = landOf(h, lane.name);
			expect(landed).toMatchObject({ state: "landed", pushed: "origin/main", preSha: before });
			expect(fx.approvals).toBe(0);
			const merges = fx.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toEqual(
				expect.arrayContaining(["--squash", "--delete-branch", "--match-head-commit", lane.sha]),
			);
			expect(merges[0]?.argv.some((arg) => arg === "--subject" || arg === "--body")).toBe(false);
			const remoteBase = headOf(fx.bare, "refs/heads/main");
			expect(landed?.prLand?.mergedSha).toBe(remoteBase);
			expect(headOf(fx.repo, "refs/heads/main")).toBe(remoteBase);
			expect(headOf(fx.repo)).toBe(remoteBase);
			expect(existsSync(join(fx.repo, "a.txt"))).toBe(true);
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(fx.repo, "branch", "--list", lane.branch)).toBe("");
			expect(landed?.cleanup).toBeUndefined();
			h.close();
		});

		test("AC-10 PR head가 바뀌었으면 merge 0회로 held", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			// A foreign commit on the PR branch.
			const foreign = commitIn(lane.cwd, ["foreign.txt"]);
			git(fx.repo, "push", "-q", "origin", `${foreign}:refs/heads/${lane.branch}`);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: PR head가 바뀜/);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("AC-10 merge가 종료코드 ≠ 0이어도 PR이 MERGED면 성공으로 이어 간다", async () => {
			const fx = fixture();
			fx.fake.mergeExit = 1;
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
			h.close();
		});

		test("AC-12 체크아웃이 dirty면 머지는 두고 cleanup에 merged-not-synced, worktree·브랜치는 지운다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const before = headOf(fx.repo);
			writeFileSync(join(fx.repo, "README.md"), "edited by somebody\n");
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			const landed = landOf(h, lane.name);
			expect(landed?.state).toBe("landed");
			expect(landed?.cleanup).toContain("merged-not-synced");
			expect(landed?.cleanup).toContain("미커밋 변경 1건");
			expect(headOf(fx.repo, "refs/heads/main")).toBe(before);
			expect(fx.fake.prs[0]?.state).toBe("MERGED");
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(fx.repo, "branch", "--list", lane.branch)).toBe("");
			h.close();
		});
	});

	describe("AC-6 PR landing wiring: lone root PROGRESS.md is archived (L-20261217-104)", () => {
		test("PR landing archives a lone root PROGRESS.md and removes the worktree and branch", async () => {
			const fx = fixture();
			writeFileSync(join(fx.repo, ".git", "info", "exclude"), "/PROGRESS.md\n");
			const lanes = join(home.dir, "lanes");
			const h = prHarness(fx, { lanesDir: lanes });
			const lane = await closeLane(h, fx.repo);
			writeFileSync(join(lane.cwd, "PROGRESS.md"), "PR 진행 기록\n");
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			const landed = landOf(h, lane.name);
			expect(landed).toMatchObject({ state: "landed" });
			expect(landed?.cleanup).toBeUndefined();
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(fx.repo, "branch", "--list", lane.branch)).toBe("");
			const sha = new Bun.CryptoHasher("sha256").update("PR 진행 기록\n").digest("hex");
			expect(readFileSync(join(lanes, lane.name, "artifacts", sha), "utf8")).toBe("PR 진행 기록\n");
			h.close();
		});
	});

	describe("r57 F1 손으로 닫은 PR", () => {
		test("닫힌 PR은 held 뒤 번호·URL·step을 잊고, 재개가 새 PR을 만든다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const first = landOf(h, lane.name)?.prLand;
			expect(first?.number).toBeDefined();
			expect(first?.step).toBe("pr-created");
			// The owner closes the PR by hand on GitHub, without a merge.
			const pr = fx.fake.prs[0];
			if (pr !== undefined) pr.state = "CLOSED";
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: PR이 머지 없이 닫혔습니다/);
			const forgotten = landOf(h, lane.name)?.prLand;
			expect(forgotten?.number).toBeUndefined();
			expect(forgotten?.url).toBeUndefined();
			expect(forgotten?.step).toBeUndefined();
			// The resume opens a new PR instead of polling the closed one.
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			const again = landOf(h, lane.name)?.prLand;
			expect(again?.step).toBe("pr-created");
			expect(again?.number).toBeDefined();
			expect(again?.number).not.toBe(first?.number);
			expect(fx.fake.callsOf("gh", "pr", "create")).toHaveLength(2);
			h.close();
		});

		test("watchCi: a closed PR holds and forgets its number, URL and step; the resume opens a new PR (stubbed deps)", async () => {
			const dir = tempDir("jabbu-pr-land-r57f1-watch-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			let saved = savedPrLand({ step: "pr-created" });
			let creates = 0;
			const deps = openStubDeps(
				sha,
				async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") return { code: 0, stdout: openPrView(sha, "CLOSED"), stderr: "" };
					if (argv[0] === "pr" && argv[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
					if (argv[0] === "pr" && argv[1] === "create") {
						creates += 1;
						return { code: 0, stdout: `https://github.com/${SLUG}/pull/7\n`, stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
				(state) => {
					saved = state;
				},
			);
			const heldOutcome = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(heldOutcome).toMatchObject({ kind: "held" });
			expect(saved.number).toBeUndefined();
			expect(saved.url).toBeUndefined();
			expect(saved.step).toBeUndefined();
			// The resume starts at the gate again (no step) and creates a new PR instead of polling the closed one.
			const reopened = await openPrLanding({ ...input, prLand: saved }, deps);
			expect(reopened).toMatchObject({ kind: "pr-open", prLand: { step: "pr-created", number: 7 } });
			expect(creates).toBe(1);
		});

		test("mergePr: a PR closed by hand holds and forgets its number, URL and step, without merging (stubbed deps)", async () => {
			const dir = tempDir("jabbu-pr-land-r57f1-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			let saved = savedPrLand({ step: "ci-green" });
			let merges = 0;
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") return { code: 0, stdout: openPrView(sha, "CLOSED"), stderr: "" };
					if (argv[0] === "pr" && argv[1] === "merge") {
						merges += 1;
						return { code: 0, stdout: "", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
				save: (state) => {
					saved = state;
				},
			});
			const outcome = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(outcome).toMatchObject({ kind: "held" });
			expect((outcome as { reason: string }).reason).toContain("머지 없이 닫혔습니다");
			expect(merges).toBe(0);
			expect(saved.number).toBeUndefined();
			expect(saved.url).toBeUndefined();
			expect(saved.step).toBeUndefined();
			expect(saved.slug).toBe(SLUG);
			expect(saved.pushedSha).toBe(sha);
		});
	});

	describe("AC-8 CI 판정표(호출자 쪽)", () => {
		test("AC-8 check-run이 하나도 없으면 ciGraceMs 안에서만 pending이고, 넘으면 held", async () => {
			const fx = fixture({ ciGraceMs: 10 * 60_000 });
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			expect(landOf(h, lane.name)?.prLand?.ci?.verdict).toBe("none");
			h.advance(10 * 60_000);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: CI가 돌지 않음/);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("AC-8 도는 중이면 기다리고 ciTimeoutMs를 넘으면 held", async () => {
			const fx = fixture({ ciTimeoutMs: 3 * 60_000 });
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "pending");
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { ci: { verdict: "pending" } } });
			h.advance(3 * 60_000);
			await poll(h);
			expect(reasonOf(h, lane.name)).toBe("보류: CI 시간 초과");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("r33 F1: a held landing resumed by the owner rejoins pr-open once: pushedAt is not reset on later polls, so the grace hold fires", async () => {
			const fx = fixture({ ciGraceMs: 10 * 60_000 });
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			h.advance(10 * 60_000);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: CI가 돌지 않음/);
			// The owner resumes the held landing: it rejoins the pr-open polling regime at once.
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			expect(landOf(h, lane.name)?.requestedBy).toBeUndefined();
			const resumedAt = landOf(h, lane.name)?.prLand?.pushedAt ?? 0;
			// Polls inside the grace window never reset pushedAt again.
			await poll(h);
			expect(landOf(h, lane.name)?.prLand?.pushedAt).toBe(resumedAt);
			h.advance(5 * 60_000);
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { pushedAt: resumedAt } });
			// Past the grace window from the resume: the hold fires.
			h.advance(5 * 60_000);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: CI가 돌지 않음/);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("AC-8 GitHub Actions가 아닌 앱의 success로는 머지하지 않고, 필수 체크가 하나라도 빠지면 기다린다", async () => {
			const fx = fixture({ requiredChecks: ["test", "e2e"] });
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.ci.set(lane.sha, [{ name: "test", status: "completed", conclusion: "success", appId: 99 }]);
			await poll(h);
			expect(landOf(h, lane.name)?.prLand?.ci?.verdict).toBe("none");
			fx.fake.setCi(lane.sha, "success", ["test"]);
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { ci: { verdict: "pending" } } });
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("AC-8 CI 읽기가 실패하면 상태를 그대로 두고 경고는 사유당 한 번만 올린다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const realGh = fx.fake.tools.gh;
			fx.fake.tools.gh = async (argv, options) =>
				argv[0] === "api" ? { code: 1, stdout: "", stderr: "boom" } : realGh(argv, options);
			await poll(h);
			await poll(h);
			const warnings = h.transport.posts().filter((post) => (post.content ?? "").includes("PR 반영 읽기 실패"));
			expect(warnings).toHaveLength(1);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			h.close();
		});

		test("AC-8 CI 읽기가 3번 연속 실패하면 보류한다: 그 전에는 pr-open 그대로", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const realGh = fx.fake.tools.gh;
			fx.fake.tools.gh = async (argv, options) =>
				argv[0] === "api" ? { code: 1, stdout: "", stderr: "boom" } : realGh(argv, options);
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { readFails: 1 } });
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { readFails: 2 } });
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: PR 상태를 3번 연속 읽지 못했습니다/);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("AC-8 CI 읽기가 실패하다 성공하면 실패 횟수가 초기화된다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const realGh = fx.fake.tools.gh;
			const failingGh: typeof realGh = async (argv, options) =>
				argv[0] === "api" ? { code: 1, stdout: "", stderr: "boom" } : realGh(argv, options);
			fx.fake.tools.gh = failingGh;
			await poll(h);
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { readFails: 2 } });
			fx.fake.tools.gh = realGh;
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { readFails: 0 } });
			fx.fake.tools.gh = failingGh;
			await poll(h);
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { readFails: 2 } });
			h.close();
		});

		test("r25 F5: a transient viewPr failure during the merge waits for the next poll instead of blocking (the fixture twin cannot run locally: the git wrapper drops insteadOf)", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			const realGh = fx.fake.tools.gh;
			let views = 0;
			fx.fake.tools.gh = async (argv, options) => {
				if (argv[0] === "pr" && argv[1] === "view") {
					views += 1;
					// Call 1 is watchCi's read (it must succeed to reach ci-green); calls 2-4 are mergePr's reads.
					if (views >= 2 && views <= 4) return { code: 1, stdout: "", stderr: "boom" };
				}
				return realGh(argv, options);
			};
			await poll(h);
			await poll(h);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			expect(landOf(h, lane.name)?.prLand?.step).toBe("ci-green");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			fx.fake.tools.gh = realGh;
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			h.close();
		});

		test("r25 F4 (stubbed): a rate-limit read failure does not consume the 3-strike budget (the fixture twin above cannot run locally: the git wrapper drops insteadOf)", async () => {
			const dir = tempDir("jabbu-pr-land-r25f4-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			let saved = savedPrLand();
			let apiCalls = 0;
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "api") {
						apiCalls += 1;
						return apiCalls <= 3
							? { code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded for user ID 1." }
							: {
									code: 0,
									stderr: "",
									stdout: JSON.stringify({
										total_count: 1,
										check_runs: [
											{
												id: 7,
												name: "test",
												status: "in_progress",
												conclusion: null,
												head_sha: sha,
												app: { id: 15368 },
												html_url: "https://x/y",
											},
										],
									}),
								};
					}
					return { code: 0, stderr: "", stdout: openPrView(sha) };
				},
				save: (state) => {
					saved = state;
				},
			});
			for (let i = 0; i < 3; i++) {
				const outcome = await pollPrLanding({ ...input, prLand: saved }, deps);
				expect(outcome).toMatchObject({ kind: "waiting" });
				expect(saved.readFails ?? 0).toBe(0);
			}
			const fourth = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(fourth).toMatchObject({ kind: "waiting" });
			expect(saved.readFails ?? 0).toBe(0);
			expect(saved.ci?.verdict).toBe("pending");
		});

		test("r46 F3 (stubbed): a rate-limit read after two ordinary failures resets the 3-strike budget", async () => {
			const dir = tempDir("jabbu-pr-land-r46f3-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			let saved = savedPrLand();
			let apiCalls = 0;
			const pendingRun = {
				code: 0,
				stderr: "",
				stdout: JSON.stringify({
					total_count: 1,
					check_runs: [
						{
							id: 7,
							name: "test",
							status: "in_progress",
							conclusion: null,
							head_sha: sha,
							app: { id: 15368 },
							html_url: "https://x/y",
						},
					],
				}),
			};
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "api") {
						// The workflow-runs read (r47 G-F1) answers an unknown shape: the verdict falls back, no strike counted here.
						if (argv.some((arg) => arg.includes("/actions/runs?"))) return { code: 0, stderr: "", stdout: "{}" };
						apiCalls += 1;
						if (apiCalls <= 2) return { code: 1, stdout: "", stderr: "boom" };
						if (apiCalls === 3)
							return { code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded for user ID 1." };
						if (apiCalls === 5) return { code: 1, stdout: "", stderr: "boom" };
						return pendingRun;
					}
					return { code: 0, stderr: "", stdout: openPrView(sha) };
				},
				save: (state) => {
					saved = state;
				},
			});
			for (let i = 0; i < 2; i++) {
				const outcome = await pollPrLanding({ ...input, prLand: saved }, deps);
				expect(outcome).toMatchObject({ kind: "waiting" });
				expect(saved.readFails).toBe(i + 1);
			}
			// The rate-limit wait is a successful waiting poll: the budget restarts from 0.
			const limited = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(limited).toMatchObject({ kind: "waiting" });
			expect(saved.readFails ?? 0).toBe(0);
			// A fresh read, then one ordinary failure after the reset: strike 1, not strike 3.
			const read = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(read).toMatchObject({ kind: "waiting" });
			expect(saved.readFails ?? 0).toBe(0);
			const failed = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(failed).toMatchObject({ kind: "waiting" });
			expect(saved.readFails).toBe(1);
		});

		test("r31 F1 (stubbed): a matrix ci.yml's legs satisfy the required job and the landing proceeds", async () => {
			const dir = tempDir("jabbu-pr-land-r31f1-");
			const sha = "a".repeat(40);
			const input = stubInput(dir, { frozen: true });
			let saved = savedPrLand();
			const ciYml = [
				"jobs:",
				"  test:",
				"    strategy:",
				"      matrix:",
				"        os: [ubuntu-latest, windows-latest]",
				`    runs-on: \${{ matrix.os }}`,
				"  lint:",
				"    runs-on: ubuntu-latest",
				"",
			].join("\n");
			const deps = stubDeps({
				git: async (args) => ({ code: 0, stdout: args.includes("show") ? ciYml : "", stderr: "" }),
				gh: async (argv) => {
					if (argv[0] === "api") {
						return {
							code: 0,
							stderr: "",
							stdout: JSON.stringify({
								total_count: 3,
								check_runs: [
									{
										id: 1,
										name: "test (ubuntu-latest)",
										status: "completed",
										conclusion: "success",
										head_sha: sha,
										app: { id: 15368 },
										html_url: "https://x/1",
									},
									{
										id: 2,
										name: "test (windows-latest)",
										status: "completed",
										conclusion: "success",
										head_sha: sha,
										app: { id: 15368 },
										html_url: "https://x/2",
									},
									{
										id: 3,
										name: "lint",
										status: "completed",
										conclusion: "success",
										head_sha: sha,
										app: { id: 15368 },
										html_url: "https://x/3",
									},
								],
							}),
						};
					}
					return { code: 0, stderr: "", stdout: openPrView(sha) };
				},
				save: (state) => {
					saved = state;
				},
			});
			const outcome = await pollPrLanding({ ...input, prLand: saved }, deps);
			// `frozen` stops the poll at the merge step: reaching `ci-green` is the assertion.
			expect(outcome).toMatchObject({ kind: "waiting" });
			expect(saved.step).toBe("ci-green");
			expect(saved.ci?.verdict).toBe("success");
		});

		test("r25 F4: a rate-limit read failure does not consume the 3-strike budget, and the landing proceeds when it lifts", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			const realGh = fx.fake.tools.gh;
			fx.fake.tools.gh = async (argv, options) =>
				argv[0] === "api"
					? { code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded for user ID 1." }
					: realGh(argv, options);
			await poll(h);
			await poll(h);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			expect(landOf(h, lane.name)?.prLand?.readFails ?? 0).toBe(0);
			fx.fake.tools.gh = realGh;
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			h.close();
		});
	});

	describe("r36 F2 resume resets the failure budgets (stubbed deps)", () => {
		const NOW = 1_000_000;
		const SHA = "a".repeat(40);

		/** A `PrLandHost` over a stubbed `gh`, holding a blocked landing with `saved` counters. */
		function resumeHost(
			saved: LanePrLand,
			api: () => { code: number; stdout: string; stderr: string },
		): {
			host: PrLandHost;
			saves: LanePrLand[];
			lane: LaneRow;
			at: { repo: string; worktree: string; branch: string; baseBranch: string; sha: string };
		} {
			const dir = tempDir("jabbu-pr-land-r36f2-");
			const land: LaneLand = {
				state: "blocked",
				mode: "pr",
				requestedBy: "owner",
				attempts: 0,
				prLand: saved,
			};
			const lane = {
				name: "L-1",
				title: "land",
				status: "closed",
				meta: { checks: { head: SHA, results: [] }, land },
			} as unknown as LaneRow;
			const saves: LanePrLand[] = [];
			const tools: PrTools = {
				git: async () => ({ code: 0, stdout: "", stderr: "" }),
				gh: async (argv) =>
					argv[0] === "api"
						? api()
						: {
								code: 0,
								stderr: "",
								stdout: JSON.stringify({ state: "OPEN", headRefOid: SHA, mergeCommit: null, title: "t", body: "b" }),
							},
			};
			const host = new PrLandHost({
				deps: {
					clock: { now: () => NOW },
					frozen: () => undefined,
					prLandSeams: { git: async () => ({ code: 0, stdout: "", stderr: "" }) },
					prTools: tools,
				} as unknown as LaneManagerDeps,
				removeWorktree: async () => {},
				patchLand: (_name, patch) => {
					Object.assign(land, patch);
					if (patch.prLand !== undefined) saves.push(patch.prLand);
					return lane;
				},
				preserve: async () => {},
				archiveProgress: async () => ({ ok: false, reason: "unused" }),
				sync: async (row) => row,
				showResult: async () => {},
				editCard: async () => {},
				post: async () => {},
				send: async () => false,
			});
			return {
				host,
				saves,
				lane,
				at: { repo: dir, worktree: join(dir, "none"), branch: "lane/x", baseBranch: "main", sha: SHA },
			};
		}

		const mode: LaneLandMode = { config: { mode: "pr", requiredChecks: ["test"] } };
		const failedTest = () => ({
			code: 0,
			stderr: "",
			stdout: JSON.stringify({
				total_count: 1,
				check_runs: [
					{
						id: 7,
						name: "test",
						status: "completed",
						conclusion: "failure",
						head_sha: SHA,
						app: { id: 15368 },
						html_url: "https://x/y",
					},
				],
			}),
		});

		test("a landing held after 3 read failures resumes with a fresh budget: one failed read leaves it waiting at readFails 1", async () => {
			const r = resumeHost(
				{
					branch: "lane/x",
					number: 1,
					slug: SLUG,
					pushedSha: SHA,
					pushedAt: 0,
					step: "pr-created",
					readFails: 3,
					bounces: 3,
				},
				() => ({ code: 1, stdout: "", stderr: "boom" }),
			);
			const outcome = await r.host.run(r.lane, mode, r.at);
			expect(outcome).toMatchObject({ kind: "waiting" });
			// The resume reset the clock and both budgets before the poll.
			expect(r.saves[0]).toMatchObject({ pushedAt: NOW, readFails: 0, bounces: 0 });
			expect(r.saves.at(-1)).toMatchObject({ readFails: 1 });
			expect(r.lane.meta.land?.prLand?.readFails).toBe(1);
		});

		test("a landing held after 3 bounces resumes with a fresh budget: a new CI failure reworks it at bounces 1", async () => {
			const r = resumeHost(
				{
					branch: "lane/x",
					number: 1,
					slug: SLUG,
					pushedSha: SHA,
					pushedAt: 0,
					step: "pr-created",
					bounces: 3,
					failedSig: "other#failure",
					failedSha: SHA,
				},
				failedTest,
			);
			const outcome = await r.host.run(r.lane, mode, r.at);
			expect(outcome).toMatchObject({ kind: "rework" });
			expect(r.saves[0]).toMatchObject({ pushedAt: NOW, readFails: 0, bounces: 0, failedSig: "other#failure" });
			// The rework's prLand (what `settle` persists) carries the fresh budget, not the held one.
			expect(outcome).toMatchObject({
				kind: "rework",
				prLand: { bounces: 1, failedSig: "test#failure", failedSha: SHA, readFails: 0 },
			});
		});

		test("the same CI failure after a resume is still blocked at once: the signature is kept", async () => {
			const r = resumeHost(
				{
					branch: "lane/x",
					number: 1,
					slug: SLUG,
					pushedSha: SHA,
					pushedAt: 0,
					step: "pr-created",
					bounces: 3,
					failedSig: "test#failure",
					failedSha: SHA,
				},
				failedTest,
			);
			const outcome = await r.host.run(r.lane, mode, r.at);
			expect(outcome).toMatchObject({ kind: "blocked" });
			expect(r.saves[0]).toMatchObject({ pushedAt: NOW, bounces: 0, failedSig: "test#failure" });
		});
	});

	describe("AC-9 빨강 반송", () => {
		async function redLane(fx: Fixture, h: LaneHarness) {
			const lane = await startLane(h, fx.repo);
			lane.sha = await lane.claim(["a.txt"]);
			await land(h, lane.name);
			fx.fake.setCi(lane.sha, "failure", ["test", "lint"]);
			await poll(h);
			return lane;
		}

		test("AC-9 스레드에 실패 잡 요약을 한 번 올리고 레인을 working으로 돌린다. 이어진 push는 같은 브랜치·같은 PR", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await redLane(fx, h);
			const back = requireLane(h, lane.name);
			expect(back.status).toBe("working");
			const notices = h.transport.posts().filter((post) => (post.content ?? "").includes("CI가 실패했습니다"));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.content).toContain("test");
			expect(notices[0]?.content).toContain("lint");
			expect(notices[0]?.content).toContain(`https://github.com/${SLUG}/actions/runs/`);
			expect(back.meta.land?.prLand).toMatchObject({ number: 1, bounces: 1 });
			expect(back.meta.land?.prLand?.failedSig).toBeString();
			expect(back.meta.land?.prLand?.step).toBeUndefined();
			const prompts =
				h.drivers.get(lane.originKey)?.calls.filter((call) => call.includes(`같은 브랜치 \`${lane.branch}\``)) ?? [];
			expect(prompts.length).toBeGreaterThan(0);
			expect(prompts.join("\n")).toContain("force push");

			const fixed = await lane.claim(["b.txt"]);
			await land(h, lane.name);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { number: 1, pushedSha: fixed } });
			expect(fx.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(fx.fake.prs).toHaveLength(1);
			expect(headOf(fx.bare, `refs/heads/${lane.branch}`)).toBe(fixed);
			expect(pushes(fx)).toHaveLength(2);
			expect(pushes(fx).every((call) => !call.argv.some((arg) => arg.includes("force") || arg.startsWith("+")))).toBe(
				true,
			);
			h.close();
		});

		test("AC-9 a rework prompt that never lands tells the thread and leaves the land blocked (r38 F1)", async () => {
			const fx = fixture();
			const h = prHarness(fx, { routeFails: (record) => record.platformMessageId.includes(":pr-rework:") });
			const lane = await redLane(fx, h);
			const back = requireLane(h, lane.name);
			expect(back.status).toBe("working");
			expect(back.meta.land?.state).toBe("blocked");
			expect(back.meta.land?.reason).toContain("rework 안내를 레인에 보내지 못했습니다");
			const warnings = h.transport
				.posts()
				.filter((post) => (post.content ?? "").includes("rework 안내를 레인에 보내지 못했습니다"));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.content).toContain("이 스레드에 직접 지시하세요");
			const prompts =
				h.drivers.get(lane.originKey)?.calls.filter((call) => call.includes(`같은 브랜치 \`${lane.branch}\``)) ?? [];
			expect(prompts).toHaveLength(0);
			expect(h.logs.some((line) => line.includes("lane_pr_land_rework_send_failed"))).toBe(true);
			h.close();
		});

		test("AC-9 레인이 이력을 고쳐 쓰면(비-ff) force push 없이 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await redLane(fx, h);
			git(lane.cwd, "commit", "-q", "--amend", "-m", "rewritten");
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a.txt 추가" });
			await h.settle();
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("비-ff");
			expect(fx.fake.prs).toHaveLength(1);
			expect(headOf(fx.bare, `refs/heads/${lane.branch}`)).toBe(lane.sha);
			h.close();
		});

		test("AC-9 같은 CI 실패가 고쳐지지 않으면 반송하지 않고 blocked, 반송이 3번을 넘어도 blocked", async () => {
			// Fully stubbed deps: no repository is touched (`fixture()` would push to a fake GitHub remote).
			const dir = tempDir("jabbu-pr-land-ac9-");
			const input = stubInput(dir, { config: { mode: "pr", requiredChecks: ["test"] } });
			// A real GitHub re-run mints new check-run ids: every read answers a fresh one for the same failing job,
			// so the same-failure fast path must not depend on the id.
			let runId = 5;
			const deps = () =>
				stubDeps({
					gh: async (argv) =>
						argv[0] === "api"
							? {
									code: 0,
									stderr: "",
									stdout: JSON.stringify({
										total_count: 1,
										check_runs: [
											{
												id: runId++,
												name: "test",
												status: "completed",
												conclusion: "failure",
												head_sha: "a".repeat(40),
												app: { id: 15368 },
												html_url: "https://x/y",
											},
										],
									}),
								}
							: { code: 0, stderr: "", stdout: openPrView("a".repeat(40)) },
				});
			const first = await pollPrLanding({ ...input, prLand: savedPrLand() }, deps());
			expect(first.kind).toBe("rework");
			const sig = first.kind === "rework" ? first.prLand.failedSig : undefined;
			const again = await pollPrLanding(
				{ ...input, prLand: savedPrLand({ failedSig: sig, failedSha: "a".repeat(40), bounces: 1 }) },
				deps(),
			);
			expect(again).toMatchObject({ kind: "blocked", reason: expect.stringContaining("같은 CI 실패") });
			const many = await pollPrLanding({ ...input, prLand: savedPrLand({ failedSig: "other", bounces: 3 }) }, deps());
			expect(many).toMatchObject({ kind: "blocked", reason: expect.stringContaining("3번") });
		});

		test("빨강을 처음 읽으면 실패한 잡을 한 번 다시 돌리고 기다리며, 다시 돌린 뒤에도 빨강이면 그때 반송한다", async () => {
			const dir = tempDir("jabbu-pr-land-rerun-");
			const input = stubInput(dir, { config: { mode: "pr", requiredChecks: ["test"] } });
			const sha = "a".repeat(40);
			const failing = JSON.stringify({
				total_count: 1,
				check_runs: [
					{
						id: 7,
						name: "test",
						status: "completed",
						conclusion: "failure",
						head_sha: sha,
						app: { id: 15368 },
						html_url: `https://github.com/${SLUG}/actions/runs/42/job/7`,
					},
				],
			});
			const posts: string[][] = [];
			const saves: LanePrLand[] = [];
			const deps = (now: number, postCode = 0): PrLandDeps => ({
				...stubDeps({
					gh: async (argv) => {
						if (argv.includes("POST")) {
							posts.push(argv);
							return { code: postCode, stderr: postCode === 0 ? "" : "HTTP 403", stdout: "" };
						}
						return argv[0] === "api"
							? { code: 0, stderr: "", stdout: failing }
							: { code: 0, stderr: "", stdout: openPrView(sha) };
					},
					save: (state) => saves.push(state),
				}),
				now: () => now,
			});

			const first = await pollPrLanding({ ...input, prLand: savedPrLand() }, deps(1_000));
			expect(first).toEqual({ kind: "waiting" });
			expect(posts).toEqual([["api", "--method", "POST", `repos/${SLUG}/actions/runs/42/rerun-failed-jobs`]]);
			const rerun = saves.at(-1);
			expect(rerun).toMatchObject({ rerunSha: sha, rerunAt: 1_000 });

			// Right after the request the old failed run can still be the latest one: not judged yet.
			const soon = await pollPrLanding({ ...input, prLand: savedPrLand(rerun) }, deps(60_000));
			expect(soon).toEqual({ kind: "waiting" });

			// Still red once the grace is over: no second re-run, the lane is sent back.
			const later = await pollPrLanding({ ...input, prLand: savedPrLand(rerun) }, deps(1_000 + 120_000));
			expect(later).toMatchObject({ kind: "rework", prLand: { failedSha: sha, rerunSha: sha, bounces: 1 } });
			expect(posts).toHaveLength(1);

			// A re-run GitHub refuses sends the lane back at once.
			const refused = await pollPrLanding({ ...input, prLand: savedPrLand() }, deps(1_000, 1));
			expect(refused).toMatchObject({ kind: "rework" });
		});
	});

	describe("r38 F1 rework send failure (stubbed ctx: no git, no daemon)", () => {
		/** A `PrLandHost` whose seams are recorded; `send` answers `sendResult`. */
		function reworkRig(sendResult: boolean) {
			const posts: string[] = [];
			const patches: Array<{ patch: Partial<LaneLand>; entry: { event: string; detail?: string } | undefined }> = [];
			const sends: Array<{ kind: string; text: string }> = [];
			const warns: string[] = [];
			const row = {
				name: "x",
				meta: { branch: "lane/x", land: { cardTs: "111:222", state: "pr-open", attempts: 0 } },
			} as unknown as LaneRow;
			const ctx = {
				deps: {
					store: { transitionLane: () => row },
					clock: { now: () => 1000 },
					log: {
						info: () => {},
						warn: (event: string) => {
							warns.push(event);
						},
					},
					frozen: () => undefined,
				},
				removeWorktree: async () => {},
				patchLand: (_name: string, patch: Partial<LaneLand>, entry?: { event: string; detail?: string }) => {
					patches.push({ patch, entry });
					return row;
				},
				preserve: async () => {},
				sync: async (r: LaneRow) => r,
				showResult: async () => {},
				editCard: async () => {},
				post: async (_lane: LaneRow, text: string) => {
					posts.push(text);
				},
				send: async (_name: string, kind: string, text: string) => {
					sends.push({ kind, text });
					return sendResult;
				},
			} as unknown as PrLandCtx;
			return { host: new PrLandHost(ctx), row, posts, patches, sends, warns };
		}

		const saved: LanePrLand = {
			branch: "lane/x",
			number: 1,
			slug: SLUG,
			pushedSha: "a".repeat(40),
			pushedAt: 0,
			step: "pr-created",
		};
		const outcome = { kind: "rework" as const, reason: "CI가 실패했습니다", notice: "test 잡 실패", prLand: saved };

		test("a failed rework steer tells the thread and leaves the land blocked", async () => {
			const rig = reworkRig(false);
			const result = await rig.host.settle(rig.row, outcome, false);
			expect(typeof result).toBe("string");
			expect(result).toContain("rework 안내를 레인에 보내지 못했습니다");
			expect(rig.sends).toHaveLength(1);
			expect(rig.sends[0]?.kind).toBe("pr-rework");
			expect(rig.sends[0]?.text).toContain("lane/x");
			expect(rig.patches).toEqual([
				{
					patch: { state: "blocked", reason: expect.stringContaining("rework 안내를 레인에 보내지 못했습니다") },
					entry: { event: "pr_land_rework_send_failed", detail: "CI가 실패했습니다" },
				},
			]);
			expect(rig.posts).toHaveLength(2);
			expect(rig.posts[0]).toBe("test 잡 실패");
			expect(rig.posts[1]).toContain("rework 안내를 레인에 보내지 못했습니다");
			expect(rig.posts[1]).toContain("이 스레드에 직접 지시하세요");
			expect(rig.warns).toContain("lane_pr_land_rework_send_failed");
		});

		test("a delivered rework steer keeps the land pending and claims the lane will fix it", async () => {
			const rig = reworkRig(true);
			const result = await rig.host.settle(rig.row, outcome, false);
			expect(result).toBe("🔄 CI가 실패했습니다. 레인이 같은 브랜치에 새 커밋을 쌓은 뒤 다시 완료를 주장합니다.");
			expect(rig.sends).toHaveLength(1);
			expect(rig.patches).toHaveLength(0);
			expect(rig.posts).toHaveLength(1);
			expect(rig.posts[0]).toBe("test 잡 실패");
		});
	});

	describe("r25 F5 mergePr viewPr guard (stubbed deps)", () => {
		test("a transient viewPr failure in mergePr waits instead of throwing, and the next poll merges", async () => {
			const dir = tempDir("jabbu-pr-land-r25f5-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			const prLand = savedPrLand({ step: "ci-green" });
			let views = 0;
			let merges = 0;
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						views += 1;
						// The first read fails transiently; afterwards the PR reads OPEN, then MERGED.
						if (views === 1) return { code: 1, stdout: "", stderr: "boom" };
						return { code: 0, stdout: openPrView(sha, merges === 0 ? "OPEN" : "MERGED"), stderr: "" };
					}
					if (argv[0] === "pr" && argv[1] === "merge") {
						merges += 1;
						return { code: 0, stdout: "", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
			});
			// The first poll must not throw: a read failure waits.
			const first = await pollPrLanding({ ...input, prLand }, deps);
			expect(first).toMatchObject({ kind: "waiting" });
			expect(merges).toBe(0);
			// The next poll reads the PR, merges, re-reads MERGED — and lands via the stubbed sync/cleanup path.
			const second = await pollPrLanding({ ...input, prLand: { ...prLand, step: "ci-green" } }, deps);
			expect(second).toMatchObject({ kind: "landed" });
			expect(merges).toBe(1);
		});
	});

	describe("r46 F4 mergePr viewPr budget (stubbed deps)", () => {
		test("9 consecutive viewPr failures in mergePr still wait; the 10th holds", async () => {
			const dir = tempDir("jabbu-pr-land-r46f4-");
			const input = stubInput(dir);
			let saved = savedPrLand({ step: "ci-green" });
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") return { code: 1, stdout: "", stderr: "boom" };
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
				save: (state) => {
					saved = state;
				},
			});
			for (let i = 1; i <= 9; i++) {
				const outcome = await pollPrLanding({ ...input, prLand: saved }, deps);
				expect(outcome).toMatchObject({ kind: "waiting" });
				expect(saved.mergeReadFails).toBe(i);
			}
			const tenth = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(tenth).toMatchObject({ kind: "held" });
			expect((tenth as { reason: string }).reason).toContain("10번");
			expect(saved.mergeReadFails).toBe(10);
		});

		test("a successful merge-step read resets the budget", async () => {
			const dir = tempDir("jabbu-pr-land-r46f4-reset-");
			const sha = "a".repeat(40);
			const input = stubInput(dir);
			let saved = savedPrLand({ step: "ci-green" });
			let views = 0;
			let merges = 0;
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						views += 1;
						// The first read fails; afterwards the PR reads OPEN, then MERGED.
						if (views === 1) return { code: 1, stdout: "", stderr: "boom" };
						return { code: 0, stdout: openPrView(sha, merges === 0 ? "OPEN" : "MERGED"), stderr: "" };
					}
					if (argv[0] === "pr" && argv[1] === "merge") {
						merges += 1;
						return { code: 0, stdout: "", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
				save: (state) => {
					saved = state;
				},
			});
			const first = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(first).toMatchObject({ kind: "waiting" });
			expect(saved.mergeReadFails).toBe(1);
			// The next poll reads the PR, merges, re-reads MERGED — and lands via the stubbed sync/cleanup path.
			const second = await pollPrLanding({ ...input, prLand: saved }, deps);
			expect(second).toMatchObject({ kind: "landed" });
			expect(merges).toBe(1);
			expect(saved.mergeReadFails).toBe(0);
		});
	});

	describe("r47 F3 viewPr rejects a malformed read (stubbed deps)", () => {
		const sha = "a".repeat(40);
		const view = (answer: unknown) => {
			const dir = tempDir("jabbu-pr-land-r47f3-");
			const run = newRun(
				stubInput(dir, { prLand: savedPrLand() }),
				stubDeps({
					gh: async () => ({ code: 0, stdout: JSON.stringify(answer), stderr: "" }),
				}),
			);
			return viewPr(run);
		};
		const good = { state: "OPEN", headRefOid: sha, mergeCommit: null, title: "t", body: "b" };

		test("a view without headRefOid throws instead of reading an empty head", async () => {
			const { headRefOid: _, ...missing } = good;
			await expect(view(missing)).rejects.toThrow("gh pr view: headRefOid 없음");
		});

		test("a non-string or empty headRefOid throws", async () => {
			await expect(view({ ...good, headRefOid: 42 })).rejects.toThrow("gh pr view: headRefOid 없음");
			await expect(view({ ...good, headRefOid: "" })).rejects.toThrow("gh pr view: headRefOid 없음");
		});

		test("a view without title or body throws instead of checking empty text for leaks", async () => {
			const { title: _title, ...noTitle } = good;
			await expect(view(noTitle)).rejects.toThrow("gh pr view: title 없음");
			const { body: _body, ...noBody } = good;
			await expect(view(noBody)).rejects.toThrow("gh pr view: body 없음");
		});

		test("gh's null for an empty body or a deleted head branch still reads as empty", async () => {
			await expect(view({ ...good, body: null })).resolves.toMatchObject({ body: "" });
			await expect(view({ ...good, headRefOid: null })).resolves.toMatchObject({ headRefOid: "" });
		});

		test("watchCi: a view without headRefOid waits (read failure) instead of holding on a false head change", async () => {
			const dir = tempDir("jabbu-pr-land-r47f3-");
			const { headRefOid: _, ...missing } = good;
			const deps = stubDeps({
				gh: async (argv) =>
					argv[0] === "pr" && argv[1] === "view"
						? { code: 0, stdout: JSON.stringify(missing), stderr: "" }
						: { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` },
			});
			const outcome = await pollPrLanding(stubInput(dir, { prLand: savedPrLand({ step: "pr-created" }) }), deps);
			expect(outcome).toMatchObject({ kind: "waiting" });
			expect(outcome).not.toMatchObject({ kind: "held" });
		});
	});

	describe("r33 F3 merged PR with a foreign head (stubbed deps)", () => {
		const sha = "a".repeat(40);
		const foreign = "b".repeat(40);
		const merged = "c".repeat(40);

		/** Stubbed landing deps with scripted `gh pr view` answers, `gh pr merge` exit code, and `git cherry` output. */
		function stubSeq(
			views: { state: string; headRefOid: string }[],
			mergeCode: number,
			cherry: string,
		): { deps: PrLandDeps; gitCalls: string[][]; seen: { views: number; merges: number } } {
			const gitCalls: string[][] = [];
			const seen = { views: 0, merges: 0 };
			const deps = stubDeps({
				git: async (argv) => {
					gitCalls.push(argv);
					if (argv.includes("merge-base")) return { code: 1, stdout: "", stderr: "" };
					if (argv.includes("cherry")) return { code: 0, stdout: cherry, stderr: "" };
					return { code: 0, stdout: "", stderr: "" };
				},
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						const view = views[seen.views] ?? views[views.length - 1];
						seen.views += 1;
						return {
							code: 0,
							stdout: JSON.stringify({
								state: view?.state,
								headRefOid: view?.headRefOid,
								mergeCommit: { oid: merged },
								title: "t",
								body: "b",
							}),
							stderr: "",
						};
					}
					if (argv[0] === "pr" && argv[1] === "merge") {
						seen.merges += 1;
						return { code: mergeCode, stdout: "", stderr: mergeCode === 0 ? "" : "already merged" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
			});
			return { deps, gitCalls, seen };
		}

		const stub = (cherry: string, head = foreign) => stubSeq([{ state: "MERGED", headRefOid: head }], 0, cherry);
		const input = (dir: string, step: PrStep): PrLandInput => stubInput(dir, { prLand: savedPrLand({ step }) });

		test("watchCi: a PR merged on a foreign head whose judged commit never reached the base holds, without merging", async () => {
			const dir = tempDir("jabbu-pr-land-r33f3-");
			const { deps, seen } = stub(`+ ${sha}\n`);
			const outcome = await pollPrLanding(input(dir, "pr-created"), deps);
			expect(outcome).toMatchObject({
				kind: "held",
				reason: "보류: PR이 다른 커밋으로 머지됨 — 검사한 커밋이 아닙니다.",
			});
			expect(seen).toMatchObject({ views: 1, merges: 0 });
		});

		test("watchCi: a PR merged on a foreign head whose judged commit is in the base by equal patch still lands", async () => {
			const dir = tempDir("jabbu-pr-land-r33f3-");
			const { deps, seen } = stub(`- ${sha}\n`);
			const outcome = await pollPrLanding(input(dir, "pr-created"), deps);
			expect(outcome).toMatchObject({ kind: "landed", mergedSha: merged });
			expect(seen).toMatchObject({ views: 1, merges: 0 });
		});

		test("mergePr: a PR merged on a foreign head whose judged commit never reached the base holds, without merging", async () => {
			const dir = tempDir("jabbu-pr-land-r33f3-");
			const { deps, seen } = stub(`+ ${sha}\n`);
			const outcome = await pollPrLanding(input(dir, "ci-green"), deps);
			expect(outcome).toMatchObject({
				kind: "held",
				reason: "보류: PR이 다른 커밋으로 머지됨 — 검사한 커밋이 아닙니다.",
			});
			expect(seen).toMatchObject({ views: 1, merges: 0 });
		});

		test("a PR merged on the judged head lands without a cherry check", async () => {
			const dir = tempDir("jabbu-pr-land-r33f3-");
			const { deps, gitCalls, seen } = stub(`+ ${sha}\n`, sha);
			const outcome = await pollPrLanding(input(dir, "pr-created"), deps);
			expect(outcome).toMatchObject({ kind: "landed", mergedSha: merged });
			expect(seen).toMatchObject({ views: 1, merges: 0 });
			expect(gitCalls.some((argv) => argv.includes("cherry"))).toBe(false);
			expect(gitCalls.some((argv) => argv.includes("merge-base"))).toBe(false);
		});

		test("mergePr post-merge read: a PR merged by hand on a foreign head holds, without landing (r39 B-F3)", async () => {
			const dir = tempDir("jabbu-pr-land-r39f3-");
			const { deps, seen } = stubSeq(
				[
					{ state: "OPEN", headRefOid: sha },
					{ state: "MERGED", headRefOid: foreign },
				],
				1,
				`+ ${sha}\n`,
			);
			const outcome = await pollPrLanding(input(dir, "ci-green"), deps);
			expect(outcome).toMatchObject({
				kind: "held",
				reason: "보류: PR이 다른 커밋으로 머지됨 — 검사한 커밋이 아닙니다.",
			});
			expect(seen).toMatchObject({ views: 2, merges: 1 });
		});

		test("mergePr post-merge read: a foreign head whose judged commit is in the base by equal patch still lands (r39 B-F3)", async () => {
			const dir = tempDir("jabbu-pr-land-r39f3-");
			const { deps, seen } = stubSeq(
				[
					{ state: "OPEN", headRefOid: sha },
					{ state: "MERGED", headRefOid: foreign },
				],
				1,
				`- ${sha}\n`,
			);
			const outcome = await pollPrLanding(input(dir, "ci-green"), deps);
			expect(outcome).toMatchObject({ kind: "landed", mergedSha: merged });
			expect(seen).toMatchObject({ views: 2, merges: 1 });
		});

		test("mergePr post-merge read: the bot's own merge (exit 0) lands without a cherry check (r39 B-F3)", async () => {
			const dir = tempDir("jabbu-pr-land-r39f3-");
			const { deps, gitCalls, seen } = stubSeq(
				[
					{ state: "OPEN", headRefOid: sha },
					{ state: "MERGED", headRefOid: foreign },
				],
				0,
				`+ ${sha}\n`,
			);
			const outcome = await pollPrLanding(input(dir, "ci-green"), deps);
			expect(outcome).toMatchObject({ kind: "landed", mergedSha: merged });
			expect(seen).toMatchObject({ views: 2, merges: 1 });
			expect(gitCalls.some((argv) => argv.includes("cherry"))).toBe(false);
		});

		test("watchCi: a PR merged on a foreign head whose judged commit is a merge claim cherry-picked -m 1 still lands (r55 F3)", async () => {
			const dir = tempDir("jabbu-pr-land-r55f3-");
			const probe = "d".repeat(40);
			const parent1 = "e".repeat(40);
			const parent2 = "f".repeat(40);
			const seen = { views: 0, merges: 0 };
			const deps = stubDeps({
				git: async (argv) => {
					if (argv.includes("merge-base")) return { code: 1, stdout: "", stderr: "" };
					if (argv.includes("rev-list")) return { code: 0, stdout: `${sha} ${parent1} ${parent2}\n`, stderr: "" };
					if (argv.includes("commit-tree")) return { code: 0, stdout: `${probe}\n`, stderr: "" };
					if (argv.includes("diff")) return { code: 1, stdout: "", stderr: "" };
					if (argv.includes("cherry")) {
						const last = argv[argv.length - 1] ?? "";
						return { code: 0, stdout: last === probe ? `- ${probe}\n` : "", stderr: "" };
					}
					return { code: 0, stdout: "", stderr: "" };
				},
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						seen.views += 1;
						return {
							code: 0,
							stdout: JSON.stringify({
								state: "MERGED",
								headRefOid: foreign,
								mergeCommit: { oid: merged },
								title: "t",
								body: "b",
							}),
							stderr: "",
						};
					}
					if (argv[0] === "pr" && argv[1] === "merge") {
						seen.merges += 1;
						return { code: 0, stdout: "", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
			});
			const outcome = await pollPrLanding(input(dir, "pr-created"), deps);
			expect(outcome).toMatchObject({ kind: "landed", mergedSha: merged });
			expect(seen).toMatchObject({ views: 1, merges: 0 });
		});
	});

	describe("r55 F4 merging re-entry re-checks the head and leaks (stubbed deps)", () => {
		const sha = "a".repeat(40);

		test("merging: a leak in the re-read title blocks, without merging", async () => {
			const dir = tempDir("jabbu-pr-land-r55f4-");
			const seen = { views: 0, merges: 0 };
			const deps = stubDeps({
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						seen.views += 1;
						return {
							code: 0,
							stdout: JSON.stringify({
								state: "OPEN",
								headRefOid: sha,
								mergeCommit: null,
								title: "t AKIAIOSFODNN7EXAMPLE",
								body: "b",
							}),
							stderr: "",
						};
					}
					if (argv[0] === "pr" && argv[1] === "merge") {
						seen.merges += 1;
						return { code: 0, stdout: "", stderr: "" };
					}
					return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
				},
			});
			deps.checkLeaks = async () => ({ ok: false, hits: ["AKIAIOSFODNN7EXAMPLE"], reason: "gitleaks" });
			const outcome = await pollPrLanding(stubInput(dir, { prLand: savedPrLand({ step: "merging" }) }), deps);
			expect(outcome).toMatchObject({
				kind: "blocked",
				reason: expect.stringContaining("머지 직전 누출 검사 실패"),
			});
			expect(seen).toMatchObject({ views: 1, merges: 0 });
		});
	});

	describe("r39 B-F2 land.errors is consecutive, not cumulative", () => {
		test("fetch failures spread across successful waiting polls do not block; three in a row do", async () => {
			const fx = fixture();
			let fetchFails = false;
			let frozen = false;
			const realGit = fx.fake.tools.git;
			const h = prHarness(fx, {
				prTools: {
					git: async (argv, opts) => {
						if (fetchFails && argv.includes("fetch")) throw new Error("git fetch: network down");
						return realGit(argv, opts);
					},
					gh: fx.fake.tools.gh,
				},
				frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
			});
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			// A failure, a successful waiting poll (frozen: mergePr waits), a failure, a waiting poll, a failure:
			// the budget is consecutive, so the lane is still landing-able after each waiting poll.
			for (let round = 0; round < 3; round += 1) {
				fetchFails = true;
				frozen = false;
				await poll(h);
				expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", errors: 1 });
				fetchFails = false;
				frozen = true;
				await poll(h);
				// `errors: undefined` cannot be asserted with toMatchObject: the store's JSON round-trip drops the
				// key, so a missing key must be read directly.
				expect(landOf(h, lane.name)?.state).toBe("pr-open");
				expect(landOf(h, lane.name)?.errors).toBeUndefined();
			}
			// Three failures with no successful poll between: blocked on the third.
			fetchFails = true;
			frozen = false;
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", errors: 1 });
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", errors: 2 });
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("머지를 3번 끝내지 못함");
			h.close();
		}, 120000);
	});

	describe("AC-13 동결", () => {
		test("AC-13 동결 중에는 ci-green 레인을 머지하지 않고, 풀리면 이어서 머지한다", async () => {
			const fx = fixture();
			let frozen = false;
			const h = prHarness(fx, {
				frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
			});
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			frozen = true;
			await poll(h);
			expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { step: "ci-green" } });
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			frozen = false;
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
			h.close();
		});
	});

	describe("AC-18·AC-19 누출 재검사", () => {
		test("AC-18 반송 재검사: 새 커밋으로 다시 claim하면 step이 비어 있고 누출 검사가 다시 돈다 — denylist 줄이 있으면 push 0회로 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await startLane(h, fx.repo);
			lane.sha = await lane.claim(["a.txt"]);
			await land(h, lane.name);
			const checksBefore = fx.leakChecks;
			fx.fake.setCi(lane.sha, "failure");
			await poll(h);
			const back = landOf(h, lane.name);
			expect(requireLane(h, lane.name).status).toBe("working");
			expect(back?.prLand).toMatchObject({ number: 1 });
			expect(back?.prLand?.step).toBeUndefined();
			expect(back?.prLand?.ci).toBeUndefined();

			await lane.claim(["b.txt"], `${PLANTED}\n`);
			expect(landOf(h, lane.name)?.prLand?.step).toBeUndefined();
			const pushesBefore = pushes(fx).length;
			await land(h, lane.name);
			expect(fx.leakChecks).toBeGreaterThan(checksBefore);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("누출 검사 실패");
			expect(pushes(fx)).toHaveLength(pushesBefore);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			expectNoPlanted(fx, h, lane.name);
			h.close();
		});

		test("AC-19 중간 커밋에만 있다 지운 denylist 줄은 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await startLane(h, fx.repo);
			commitIn(lane.cwd, ["leak.txt"], `${PLANTED}\n`);
			git(lane.cwd, "rm", "-q", "--", "leak.txt");
			git(lane.cwd, "commit", "-q", "-m", "remove it again");
			await lane.claim(["a.txt"]);
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("leak.txt:1 (denylist)");
			expect(pushes(fx)).toHaveLength(0);
			expectNoPlanted(fx, h, lane.name);
			h.close();
		});

		test("AC-19 커미터 이메일에 denylist가 있으면 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await startLane(h, fx.repo);
			commitIn(lane.cwd, ["a.txt"], undefined, "-c", `user.email=dev@${PLANTED}.example`);
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a.txt 추가" });
			await h.settle();
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("committer (denylist)");
			expect(pushes(fx)).toHaveLength(0);
			expectNoPlanted(fx, h, lane.name);
			h.close();
		});

		test("AC-19 머지 직전에 편집된 PR 본문의 denylist는 merge 0회로 blocked", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			const pr = fx.fake.prs[0];
			if (pr !== undefined) pr.body += `\n${PLANTED}\n`;
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("머지 직전 누출 검사 실패");
			expect(reasonOf(h, lane.name)).toContain("pr-body:");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			expectNoPlanted(fx, h, lane.name);
			h.close();
		});
	});

	describe("AC-1·AC-14 기존 경로", () => {
		test("AC-1 lanes.land 설정이 없으면 PR 경로를 타지 않는다: fake gh 호출 0회, land.mode 없음", async () => {
			const fx = fixture();
			const h = prHarness(fx, { landMode: async () => undefined });
			const lane = await closeLane(h, fx.repo);
			await land(h, lane.name);
			expect(ghCalls(fx)).toHaveLength(0);
			expect(landOf(h, lane.name)?.mode).toBeUndefined();
			expect(["landed", "merged-not-pushed", "blocked"]).toContain(landOf(h, lane.name)?.state ?? "");
			h.close();
		});

		test("AC-14 externalPr 레인은 mode와 무관하게 requestLand를 거절한다", async () => {
			const fx = fixture();
			const h = prHarness(fx);
			const started = await h.manager.start({
				title: "ext",
				cwd: fx.repo,
				channel: CHANNEL,
				acceptance: [CHECK_A],
				risk: "L2",
				externalPr: { repo: "o/r", base: "main" },
			});
			await h.settle();
			const outcome = await h.manager.requestLand(started.name, "owner");
			expect(outcome.handled).toBe(false);
			expect(outcome.text).toContain("외부 PR 레인");
			expect(ghCalls(fx)).toHaveLength(0);
			h.close();
		});
	});

	describe("AC-4 autoMerge:false — 코어는 머지하지 않고 오너 확인을 기다린다", () => {
		/** The lane's PR open, the repository with `autoMerge: false`, the open line the owner saw. */
		async function openedWithoutAutomation(): Promise<{
			fx: Fixture;
			h: LaneHarness;
			lane: Closed;
			text: string;
		}> {
			const fx = fixture({ autoMerge: false });
			const h = prHarness(fx);
			const lane = await closeLane(h, fx.repo);
			const answer = await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			return { fx, h, lane, text: answer.text };
		}

		test("PR을 열고(열림 문구도 꺼짐), CI가 초록이어도 머지 0회로 blocked", async () => {
			const { fx, h, lane, text } = await openedWithoutAutomation();
			expect(text).toContain("자동 머지 꺼짐");
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toMatch(/^보류: CI 통과 — 자동 머지 꺼짐/);
			expect(reasonOf(h, lane.name)).toContain("/pull/");
			expect(landOf(h, lane.name)?.prLand).toMatchObject({ step: "ci-green" });
			expect(landOf(h, lane.name)?.prLand?.mergeApproved).toBeUndefined();
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			h.close();
		});

		test("오너 재개(머지해/버튼)는 mergeApproved를 저장하고 머지·base sync·worktree 제거까지 간다", async () => {
			const { fx, h, lane } = await openedWithoutAutomation();
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			const before = headOf(fx.repo);
			await land(h, lane.name);
			const landed = landOf(h, lane.name);
			expect(landed?.state).toBe("landed");
			expect(landed?.prLand).toMatchObject({ mergeApproved: true });
			expect(landed?.preSha).toBe(before);
			const merges = fx.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toEqual(expect.arrayContaining(["--squash", "--match-head-commit", lane.sha]));
			const remoteBase = headOf(fx.bare, "refs/heads/main");
			expect(headOf(fx.repo, "refs/heads/main")).toBe(remoteBase);
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(fx.repo, "branch", "--list", lane.branch)).toBe("");
			h.close();
		});

		test("재개가 동결에 막혀 pr-open으로 남아도 mergeApproved·새 pushedAt이 남고, 풀리면 머지한다", async () => {
			const fx = fixture({ autoMerge: false });
			let frozen = false;
			const h = prHarness(fx, {
				frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
			});
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			const beforeResume = landOf(h, lane.name)?.prLand?.pushedAt ?? 0;
			frozen = true;
			h.advance(5 * 60_000);
			await land(h, lane.name);
			const waiting = landOf(h, lane.name);
			expect(waiting?.state).toBe("pr-open");
			expect(waiting?.prLand).toMatchObject({ mergeApproved: true, step: "ci-green", readFails: 0, bounces: 0 });
			expect(waiting?.prLand?.pushedAt ?? 0).toBeGreaterThan(beforeResume);
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			frozen = false;
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
			h.close();
		});

		test("autoMerge:true는 지금처럼 코어가 머지한다", async () => {
			const fx = fixture({ autoMerge: true });
			const h = prHarness(fx);
			const lane = await openLane(fx, h);
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
			h.close();
		});

		test("reworkedPrLand는 mergeApproved를 지운다 — 새 커밋은 오너 승인을 새로 받는다", () => {
			const saved: LanePrLand = {
				branch: "lane/x",
				number: 7,
				url: `https://github.com/${SLUG}/pull/7`,
				slug: SLUG,
				pushedSha: "a".repeat(40),
				pushedAt: 5,
				mergeApproved: true,
				step: "ci-green",
				bounces: 1,
			};
			const reworked = reworkedPrLand(saved);
			expect(reworked).not.toHaveProperty("mergeApproved");
			expect(reworked).not.toHaveProperty("step");
			expect(reworked).toMatchObject({
				branch: "lane/x",
				number: 7,
				url: `https://github.com/${SLUG}/pull/7`,
				slug: SLUG,
				pushedSha: "a".repeat(40),
				bounces: 1,
			});
		});
	});
});

describe("lane-pr-autoland-relax", () => {
	const SHA = "a".repeat(40);
	const BASE_POLICY: AutoLandPolicy = { repos: ["/tmp/repo"], maxRisk: "L3" };

	function makeLane(meta: Partial<LaneMeta> = {}): LaneRow {
		return {
			name: "demo",
			title: "demo",
			threadRef: "ch:1",
			originKey: "jabbu/work/demo",
			cwd: "/tmp/repo",
			sessionDir: "/tmp/s",
			status: "closed",
			history: [],
			createdAt: 1,
			updatedAt: 1,
			meta: {
				startedAt: 1,
				lastProgressAt: 1,
				steerSeq: 0,
				sha: SHA,
				risk: "L2",
				checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: true, detail: "ok" }] },
				...meta,
			},
		};
	}

	describe("laneLandBlockers prMode relaxation", () => {
		test("prMode relaxes INTEGRITY_APPROVED, INCONCLUSIVE_APPROVED, OWNER_ACCEPTED, and scope checks", () => {
			const integrity = makeLane({ land: { state: "pending", attempts: 0, autoLandHeld: INTEGRITY_APPROVED } });
			expect(laneLandBlockers(integrity, BASE_POLICY, true, false, undefined, true)).toEqual([]);
			expect(laneLandBlockers(integrity, BASE_POLICY, true, false, undefined, false)).toContain(
				`${INTEGRITY_APPROVED}으로 통과`,
			);

			const inconclusive = makeLane({
				checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, inconclusive: true, detail: "inc" }] },
				land: { state: "pending", attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
			});
			expect(laneLandBlockers(inconclusive, BASE_POLICY, true, false, undefined, true)).toEqual([]);
			expect(laneLandBlockers(inconclusive, BASE_POLICY, true, false, undefined, false).length).toBeGreaterThan(0);

			const incWithFail = makeLane({
				checks: {
					head: SHA,
					results: [
						{ id: "AC-1", signal: "a", ok: false, detail: "fail" },
						{ id: "AC-2", signal: "b", ok: false, inconclusive: true, detail: "inc" },
					],
				},
				land: { state: "pending", attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
			});
			expect(laneLandBlockers(incWithFail, BASE_POLICY, true, false, undefined, true)).toEqual([
				"재실행 검사 실패 1/2",
			]);

			const ownerAccepted = makeLane({
				checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, detail: "fail" }] },
				land: { state: "pending", attempts: 0, autoLandHeld: OWNER_ACCEPTED },
			});
			expect(laneLandBlockers(ownerAccepted, BASE_POLICY, true, false, undefined, true)).toEqual([]);
			expect(laneLandBlockers(ownerAccepted, BASE_POLICY, true, false, undefined, false).length).toBeGreaterThan(0);

			const noChecksAccepted = makeLane({
				checks: { head: SHA, results: [] },
				land: { state: "pending", attempts: 0, autoLandHeld: OWNER_ACCEPTED },
			});
			expect(laneLandBlockers(noChecksAccepted, BASE_POLICY, true, false, undefined, true)).toContain(
				"재실행 검사 없음",
			);

			const scopeViol = makeLane({ scopeViolations: ["extra.ts"] });
			expect(laneLandBlockers(scopeViol, BASE_POLICY, true, false, undefined, true)).toEqual([]);
			expect(laneLandBlockers(scopeViol, BASE_POLICY, true, false, undefined, false)).toContain("범위 밖 파일 1개");

			const scopeErr = makeLane({ scopeError: "git diff failed" });
			expect(laneLandBlockers(scopeErr, BASE_POLICY, true, false, undefined, true)).toEqual([]);
			expect(laneLandBlockers(scopeErr, BASE_POLICY, true, false, undefined, false)).toContain(
				"범위 검사 실패(git diff failed)",
			);
		});

		test("prMode keeps safety guards (OWNER_PAUSE_HELD, failed check, L4, review BLOCK, frozen, blocking leftovers)", () => {
			const paused = makeLane({ land: { state: "pending", attempts: 0, autoLandHeld: OWNER_PAUSE_HELD } });
			expect(laneLandBlockers(paused, BASE_POLICY, true, false, undefined, true)).toContain(OWNER_PAUSE_HELD);

			const failed = makeLane({
				checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, detail: "x" }] },
			});
			expect(laneLandBlockers(failed, BASE_POLICY, true, false, undefined, true)).toContain("재실행 검사 실패 1/1");

			const highRisk = makeLane({ risk: "L4" });
			expect(laneLandBlockers(highRisk, BASE_POLICY, true, false, undefined, true)).toContain("위험 L4 > L3");

			const reviewBlock = makeLane({
				review: { sha: SHA, verdict: "BLOCK", model: "m", at: 1, notes: "bad" },
			});
			const withReview: AutoLandPolicy = { ...BASE_POLICY, review: { model: "m", timeoutMs: 1000 } };
			expect(
				laneLandBlockers(reviewBlock, withReview, true, false, undefined, true).some((b) => b.startsWith("독립 리뷰")),
			).toBe(true);

			const leftover = makeLane({ leftovers: [{ text: "todo", blocking: true }] });
			expect(laneLandBlockers(leftover, BASE_POLICY, true, false, undefined, true)).toContain("막는 남은 일 1개");

			expect(laneLandBlockers(makeLane(), BASE_POLICY, true, true, undefined, true)).toContain("동결 중");
			expect(laneLandBlockers(makeLane(), BASE_POLICY, false, false, undefined, true)).toContain(
				"저장소가 taskAutoLand.repos 밖",
			);
		});
	});

	describe("LaneManager prMode autoland flow", () => {
		let home: TestHome;
		let repos: string[];

		beforeEach(() => {
			home = makeHome("jabbu-pr-relax-");
			repos = [];
		});

		afterEach(() => {
			home.remove();
			for (const repo of repos) removeRepoAndWorktrees(repo);
		});

		test("pr mode runs review and auto-lands despite scopeViolations; ff mode stops at ask card", async () => {
			const repo = makeRepo(repos, "jabbu-pr-relax-repo-");
			const sha = commitIn(repo, "a.txt", "hi", "work");

			for (const mode of ["pr", "ff"] as const) {
				let reviewCalls = 0;
				const h = laneHarness(home.dir, {
					autoLandPolicy: () => ({ repos: [repo], maxRisk: "L3", review: { model: "m", timeoutMs: 5000 } }),
					landMode: mode === "pr" ? async () => ({ config: { mode: "pr" as const } }) : undefined,
					reviewer: {
						ompBin: "omp",
						systemPromptAppendix: "",
						reviewsDir: join(home.dir, "reviews"),
						run: async () => {
							reviewCalls += 1;
							return {
								code: 0,
								stdout: ["ok", "CONFIDENCE: 0.95", "VERDICT: CLEAR"].join("\n"),
								stderr: "",
								timedOut: false,
							};
						},
					},
				});
				const laneName = `lane-${mode}`;
				h.store.insertLane({
					name: laneName,
					title: laneName,
					threadRef: `${CHANNEL}:${mode}`,
					originKey: `jabbu/work/${laneName}`,
					cwd: repo,
					sessionDir: `/tmp/s-${mode}`,
					meta: {
						startedAt: 1,
						lastProgressAt: 1,
						steerSeq: 0,
						repo,
						worktree: repo,
						branch: "main",
						baseBranch: "main",
						sha,
						risk: "L2",
						scopeViolations: ["outside.ts"],
						checks: { head: sha, results: [{ id: "AC-1", signal: "c", ok: true, detail: "ok" }] },
						land: { state: "pending", attempts: 0 },
					},
				});
				h.store.transitionLane(laneName, "done-claimed", { event: "done_claimed" });
				h.store.transitionLane(laneName, "closed", { event: "closed" });
				await h.manager.tick();
				await h.settle();
				if (mode === "pr") {
					expect(reviewCalls).toBe(1);
					expect(h.logs.some((l) => l.includes("lane_land_started"))).toBe(true);
				} else {
					expect(reviewCalls).toBe(0);
					expect(h.logs.some((l) => l.includes("lane_autoland_skipped"))).toBe(true);
				}
				h.close();
			}
		});
	});
});
