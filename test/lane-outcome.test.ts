import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscordChannelConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import {
	buildLaneOutcomeCard,
	laneFixActionId,
	laneHoldActionId,
	lanePublishActionId,
	parseLaneActionId,
} from "../src/lanes/card";
import { LaneCore } from "../src/lanes/core";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import {
	createLaneLander,
	EXTERNAL_PR_LANE,
	type LandLane,
	type LandRequest,
	laneLandBlockers,
} from "../src/lanes/land";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import {
	defaultPrTools,
	githubRepoOfUrl,
	type ProcResult,
	type ProcRunner,
	type PrTools,
	parseExternalPrInput,
	publishPr,
	readPrBody,
	resolveExternalPr,
	resolvePushTarget,
} from "../src/lanes/pr";
import { OWNER_ACCEPTED } from "../src/lanes/status";
import { buildFixRequest, isReopenCommand, notDoneLaneCommand, parsePrCommand } from "../src/lanes/trigger";
import { defaultGit } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { ApprovalResult } from "../src/safety/approval";
import type { LaneMeta } from "../src/store/lane-meta";
import type { LaneLandState, LaneRow } from "../src/store/lane-rows";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { commitIn, git, makeRepo, makeRepoWithRemote } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("lane-external-pr", () => {
	// External PR lanes: every push goes to a local bare repository and gh is a fake;
	// nothing reaches GitHub.

	const CHECK_A = 'a.txt가 있다 [check: command ["test","-f","a.txt"]]';
	const UPSTREAM = "up/proj";
	const LOGIN = "me";

	let home: TestHome;
	let repos: string[];
	let scratch: string[];
	let harnesses: LaneHarness[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-xpr-home-");
		repos = [];
		scratch = [];
		harnesses = [];
	});

	afterEach(() => {
		for (const h of harnesses) h.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});

	const tempDir = (prefix: string): string => trackedRealTempDir(scratch, prefix);

	const headOf = (dir: string, ref = "HEAD"): string => git(dir, "rev-parse", ref);
	const refOf = (bare: string, ref: string): string | undefined => {
		const run = Bun.spawnSync(["git", "-C", bare, "rev-parse", "--verify", "-q", ref], { stdout: "pipe" });
		return run.exitCode === 0 ? run.stdout.toString().trim() : undefined;
	};

	/** One open PR as `gh pr list/view --json` prints it. */
	const prJson = (number: number, branch: string, oid: string, owner = LOGIN, base = "", draft = false) => ({
		number,
		url: `https://github.com/${UPSTREAM}/pull/${number}`,
		state: "OPEN",
		headRefName: branch,
		headRefOid: oid,
		headRepositoryOwner: { login: owner },
		baseRefName: base,
		isDraft: draft,
	});

	interface GhState {
		mine?: object[];
		byHead?: object[];
		view?: Record<number, object>;
	}

	interface FakeGh {
		run: ProcRunner;
		calls: string[][];
		/** What the fake answers; a test sets it after the lane closed. */
		state: GhState;
		bodies: { path: string; text: string; mode: number }[];
		creates(): string[][];
	}

	/** A fake gh: `api user`, `pr list` (`--author` → mine, `--head` → byHead), `pr view`, `pr create`. */
	function fakeGh(): FakeGh {
		const state: GhState = {};
		const calls: string[][] = [];
		const bodies: { path: string; text: string; mode: number }[] = [];
		const ok = (stdout: string): ProcResult => ({ code: 0, stdout, stderr: "" });
		const run: ProcRunner = async (argv) => {
			calls.push(argv);
			if (argv[0] === "api") return ok(`${LOGIN}\n`);
			if (argv[0] === "pr" && argv[1] === "list") {
				return ok(JSON.stringify(argv.includes("--author") ? (state.mine ?? []) : (state.byHead ?? [])));
			}
			if (argv[0] === "pr" && argv[1] === "view") {
				const pr = state.view?.[Number(argv[2])];
				return pr === undefined ? { code: 1, stdout: "", stderr: "no pull requests found" } : ok(JSON.stringify(pr));
			}
			if (argv[0] === "pr" && argv[1] === "create") {
				const file = argv[argv.indexOf("--body-file") + 1] ?? "";
				bodies.push({ path: file, text: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 });
				return ok(`https://github.com/${UPSTREAM}/pull/77\n`);
			}
			return { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` };
		};
		return {
			run,
			calls,
			state,
			bodies,
			creates: () => calls.filter((argv) => argv[0] === "pr" && argv[1] === "create"),
		};
	}

	type Approve = NonNullable<LaneManagerDeps["requestApproval"]>;
	type ApprovalRequest = Parameters<Approve>[0];

	interface Setup {
		h: LaneHarness;
		repo: string;
		fork: string;
		base: string;
		lane: LaneRow;
		sha: string;
		/** The lane's PR branch (`externalPr.branch`). */
		branch: string;
		gh: FakeGh;
		/** The `push` argvs the real git under the lane's PR tools ran. */
		pushes(): string[][];
		/** Every approval the lane asked for; `firstAsk` resolves at the first. */
		asked: ApprovalRequest[];
		firstAsk: Promise<ApprovalRequest>;
	}

	/**
	 * A closed external PR lane (pushRemote `fork`), its claim commit holding a.txt and (unless `noBody`) pr-body.md;
	 * approvals answer `answer` (a value, or a function of the request).
	 */
	async function closedExternal(
		answer: ApprovalResult | ((request: ApprovalRequest) => Promise<ApprovalResult>) = "approved",
		options: {
			noBody?: boolean;
			pushRemote?: string;
			prep?: (repo: string) => void;
			/** Makes `pr-body.md` in the worktree itself (a link) instead of the plain file. */
			body?: (worktree: string) => void;
			/** Starts without externalPr and attaches it after close (`!pr`) so requestPublish guards stay exercised. */
			attachAfterClose?: boolean;
			/** The PR-head `fetch` fails (a dead remote): the local objects are stale, not proof of anything. */
			fetchFails?: boolean;
		} = {},
	): Promise<Setup> {
		// A local bare repository is the `fork` remote (the push target of every test).
		const fork = tempDir("jabbu-lane-xpr-fork-");
		const repo = makeRepoWithRemote(repos, fork, { name: "fork", push: false });
		const base = "main";
		options.prep?.(repo);
		const gh = fakeGh();
		// The real git with every argv recorded.
		const gitCalls: string[][] = [];
		const prGit: ProcRunner = (argv, run) => {
			if (options.fetchFails === true && argv[0] === "fetch") {
				return Promise.resolve({ code: 128, stdout: "", stderr: "fatal: unable to connect to the remote\n" });
			}
			gitCalls.push(argv);
			return defaultPrTools.git(argv, run);
		};
		const asked: ApprovalRequest[] = [];
		const firstAsk = Promise.withResolvers<ApprovalRequest>();
		const requestApproval: Approve = async (request) => {
			asked.push(request);
			firstAsk.resolve(request);
			return typeof answer === "function" ? answer(request) : answer;
		};
		const h = laneHarness(home.dir, { requestApproval, prTools: { git: prGit, gh: gh.run } });
		harnesses.push(h);
		const started = await h.manager.start({
			title: "ext",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
			...(options.attachAfterClose === true
				? {}
				: { externalPr: { repo: UPSTREAM, pushRemote: options.pushRemote ?? "fork" } }),
		});
		await h.settle();
		if (options.body !== undefined) {
			options.body(started.cwd);
			writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
			git(started.cwd, "add", "--", "a.txt", "pr-body.md");
			git(started.cwd, "commit", "-q", "-m", "add a.txt pr-body.md");
		}
		const sha =
			options.body !== undefined
				? headOf(started.cwd)
				: commitIn(started.cwd, ...(options.noBody === true ? ["a.txt"] : ["a.txt", "pr-body.md"]));
		expect(
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		if (options.attachAfterClose === true) {
			expect(await h.manager.attachExternalPr(started.name, { repo: UPSTREAM })).toMatchObject({ handled: true });
		}
		await h.settle();
		const lane = h.store.getLane(started.name);
		if (lane === undefined) throw new Error("no lane");
		const branch = lane.meta.externalPr?.branch ?? "";
		const pushes = () => gitCalls.filter((argv) => argv[0] === "push");
		return { h, repo, fork, base, lane, sha, branch, gh, pushes, asked, firstAsk: firstAsk.promise };
	}

	const prOf = (s: Setup) => s.h.store.getLane(s.lane.name)?.meta.pr;

	/** Presses PR 게시 once gh answers `ghState` too and (with `prNumber`) the owner named that PR by `!pr`. */
	async function publish(s: Setup, ghState: GhState = {}, prNumber?: number): Promise<void> {
		Object.assign(s.gh.state, ghState);
		if (prNumber !== undefined) {
			expect(await s.h.manager.attachExternalPr(s.lane.name, { prNumber })).toMatchObject({ handled: true });
		}
		const outcome = await s.h.manager.requestPublish(s.lane.name);
		expect(outcome).toMatchObject({ handled: true });
		await s.h.settle();
	}

	// ---------------------------------------------------------------- cards (수락기준 카드 ①~④)

	function laneRow(meta: Partial<LaneMeta>): LaneRow {
		return {
			name: "ext",
			title: "외부",
			threadRef: `${CHANNEL}:1`,
			originKey: "jabbu/work/ext",
			cwd: "/tmp/ext",
			sessionDir: "/tmp/ext-s",
			status: "closed",
			history: [],
			createdAt: 0,
			updatedAt: 0,
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				branch: "lane/L-20270115-01",
				baseBranch: "main",
				sha: "a".repeat(40),
				land: { state: "pending", attempts: 0 },
				...meta,
			},
		};
	}

	const EXTERNAL = { repo: UPSTREAM, base: "main", bodyFile: "pr-body.md", title: "외부", branch: "pr/L-20270115-01" };
	const labels = (meta: Partial<LaneMeta>, kind: "ask" | "result" = "ask") =>
		(buildLaneOutcomeCard(laneRow(meta), { kind }).buttons ?? []).map((button) => button.label);

	describe("Outcome card buttons", () => {
		test("① an external PR lane's ask card offers PR 게시·보류·폐기 and no 머지", () => {
			const card = buildLaneOutcomeCard(laneRow({ externalPr: EXTERNAL }), { kind: "ask" });
			expect(card.title).toBe("📤 PR 게시 대기 · 외부");
			expect((card.buttons ?? []).map((button) => button.label)).toEqual(["PR 게시", "보류", "폐기"]);
			expect(card.text).toContain(`→ \`${UPSTREAM}:main\` PR, 본문 \`pr-body.md\``);
			expect(card.note).toContain("gh pr create");
			// The blocked card of the same lane chooses the same way.
			expect(labels({ externalPr: EXTERNAL, land: { state: "blocked", attempts: 2, reason: "x" } }, "result")).toEqual([
				"PR 게시",
				"보류",
				"폐기",
			]);
			// Held: no second 보류; published (for this commit): only 폐기; a PR from before `!reopen`: PR 갱신.
			expect(labels({ externalPr: EXTERNAL, pr: { state: "held" } })).toEqual(["PR 게시", "폐기"]);
			expect(labels({ externalPr: EXTERNAL, pr: { state: "published", url: "u", sha: "a".repeat(40) } })).toEqual([
				"폐기",
			]);
			expect(labels({ externalPr: EXTERNAL, pr: { state: "published", url: "u", sha: "b".repeat(40) } })).toEqual([
				"PR 갱신",
				"보류",
				"폐기",
			]);
			expect(labels({ externalPr: EXTERNAL, pr: { state: "asking" } })).toEqual([]);
		});

		test("② a lane with one blocking leftover offers only 폐기, names the item and the !reopen way", () => {
			const meta = { leftovers: [{ text: "오너 승인 뒤 push·PR 게시", blocking: true }] };
			const card = buildLaneOutcomeCard(laneRow(meta), { kind: "ask" });
			expect(card.title).toBe("🔍 남은 일 대기 · 외부");
			expect((card.buttons ?? []).map((button) => button.label)).toEqual(["폐기"]);
			expect(card.text).toContain("오너 승인 뒤 push·PR 게시");
			expect(card.text).toContain("!reopen <지시>");
			expect(card.text).toContain('"머지해"');
			expect(labels(meta, "result").filter((label) => label === "머지")).toEqual([]);
		});

		test("③ an ordinary lane keeps 머지·폐기", () => {
			const card = buildLaneOutcomeCard(laneRow({ leftovers: [{ text: "문서", blocking: false }] }), { kind: "ask" });
			expect(card.title).toBe("🔍 머지 대기 · 외부");
			expect((card.buttons ?? []).map((button) => button.label)).toEqual(["머지", "폐기"]);
		});

		test("③b a lane landing through a PR labels the merge button PR 올리기", () => {
			const card = buildLaneOutcomeCard(laneRow({ land: { state: "pending", attempts: 0, mode: "pr" } }), {
				kind: "ask",
			});
			expect((card.buttons ?? []).map((button) => button.label)).toEqual(["PR 올리기", "폐기"]);
			expect(card.note).toStartWith("PR 올리기 = ");
		});

		test("③c only a blocked landing's card offers 고쳐서 다시 올리기, before 폐기", () => {
			const land = (state: LaneLandState, mode?: "pr"): Partial<LaneMeta> => ({
				land: { state, attempts: 0, ...(mode === undefined ? {} : { mode }) },
			});
			const blocking = { leftovers: [{ text: "남은 일", blocking: true }] };
			expect(labels(land("blocked"), "result")).toEqual(["머지", "고쳐서 다시 올리기", "폐기"]);
			expect(labels(land("blocked", "pr"), "result")).toEqual(["PR 올리기", "고쳐서 다시 올리기", "폐기"]);
			expect(labels({ ...land("blocked"), ...blocking }, "result")).toEqual(["고쳐서 다시 올리기", "폐기"]);
			for (const state of ["pending", "pr-open", "landed", "merged-not-pushed", "discarded"] as const)
				expect(labels(land(state), "result")).not.toContain("고쳐서 다시 올리기");
			expect(labels(land("pending"))).toEqual(["머지", "폐기"]);
		});

		test("③d the fix request quotes the masked reason and the blocking leftovers only", () => {
			const reason = "누출 검사 실패 1건: xoxb-TEST-0000000000";
			const { text, quoted } = buildFixRequest(
				laneRow({
					land: { state: "blocked", attempts: 1, mode: "pr", reason },
					leftovers: [
						{ text: "막는 일", blocking: true },
						{ text: "나중 일", blocking: false },
					],
				}),
			);
			expect(isReopenCommand(text)).toBe(true);
			expect(quoted).toContain("누출 검사 실패 1건");
			expect(quoted).not.toContain("xoxb-TEST-0000000000");
			expect(quoted).toContain("막는 일");
			expect(quoted).not.toContain("나중 일");
		});

		test("④ parseLaneActionId reads publish and hold ids and refuses a bad name", () => {
			expect(parseLaneActionId(lanePublishActionId("ext-pr-오너-프로필"))).toEqual({
				kind: "publish",
				name: "ext-pr-오너-프로필",
			});
			expect(parseLaneActionId(laneHoldActionId("ext-2"))).toEqual({ kind: "hold", name: "ext-2" });
			expect(parseLaneActionId(laneFixActionId("ext-2"))).toEqual({ kind: "fix", name: "ext-2" });
			expect(parseLaneActionId("jabbu:lane:publish:Bad Name")).toBeUndefined();
			expect(parseLaneActionId("jabbu:lane:hold:")).toBeUndefined();
		});

		test("`!pr` forms", () => {
			expect(parsePrCommand("!pr")).toEqual({});
			expect(parsePrCommand("!pr up/proj")).toEqual({ repo: "up/proj" });
			expect(parsePrCommand("!pr https://github.com/up/proj/pull/12")).toEqual({ repo: "up/proj", prNumber: 12 });
			expect(parsePrCommand("!pr up/proj#3")).toEqual({ repo: "up/proj", prNumber: 3 });
			expect(parsePrCommand("!pr #4")).toEqual({ prNumber: 4 });
			expect(parsePrCommand("!pr 5")).toEqual({ prNumber: 5 });
			expect(parsePrCommand("!pr 아무거나")).toHaveProperty("problem");
			expect(parsePrCommand("!pr up/proj 더")).toBeUndefined();
			expect(parsePrCommand("!pricing")).toBeUndefined();
		});
	});

	describe("default PR tools environment", () => {
		test("an inherited GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE do not point the child git at another repository", async () => {
			const repo = makeRepo(repos);
			const elsewhere = tempDir("jabbu-xpr-elsewhere-");
			const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE, index: process.env.GIT_INDEX_FILE };
			process.env.GIT_DIR = join(elsewhere, "nope.git");
			process.env.GIT_WORK_TREE = elsewhere;
			process.env.GIT_INDEX_FILE = join(elsewhere, "index");
			try {
				const run = await defaultPrTools.git(["rev-parse", "--show-toplevel", "--git-dir"], {
					cwd: repo,
					signal: new AbortController().signal,
				});
				expect(run.stderr).toBe("");
				expect(run.code).toBe(0);
				expect(run.stdout.trim().split("\n")).toEqual([repo, ".git"]);
			} finally {
				for (const [key, value] of [
					["GIT_DIR", saved.dir],
					["GIT_WORK_TREE", saved.tree],
					["GIT_INDEX_FILE", saved.index],
				] as const) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		});
	});

	// ---------------------------------------------------------------- manager (수락기준 매니저 ①~⑭)

	describe("LaneManager external PR publish", () => {
		test("① approved: the lane commit lands on <branch> of the fork, gh pr create gets the arguments, published with url", async () => {
			const s = await closedExternal();
			expect(s.lane.meta.externalPr).toMatchObject({ repo: UPSTREAM, base: s.base, bodyFile: "pr-body.md" });
			expect(s.branch).toMatch(/^pr\/L-\d{8}-\d{2}$/);
			await publish(s);
			expect(refOf(s.fork, `refs/heads/${s.branch}`)).toBe(s.sha);
			expect(s.gh.creates()).toEqual([
				[
					"pr",
					"create",
					"--repo",
					UPSTREAM,
					"--base",
					s.base,
					"--head",
					`${LOGIN}:${s.branch}`,
					"--title",
					"ext",
					"--body-file",
					expect.stringMatching(/jabbu-pr-[^/]+\/body\.md$/),
				],
			]);
			expect(s.gh.bodies).toEqual([{ path: expect.any(String), text: "pr-body.md\n", mode: 0o600 }]);
			expect(existsSync(s.gh.bodies[0]?.path ?? "")).toBe(false);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/77`, sha: s.sha });
			expect(s.asked).toHaveLength(1);
			expect(s.asked[0]?.origin).toMatchObject({ originKey: s.lane.originKey });
			expect(s.asked[0]?.summary).toContain("새 PR");
			expect(s.asked[0]?.detail.external).toContain(`github.com/${UPSTREAM}`);
			const lane = s.h.store.getLane(s.lane.name);
			expect(lane?.history.map((entry) => entry.event)).toContain("pr_published");
			expect(lane?.meta.renderedRoot).toBe("📤 ext");
			expect(lane?.meta.renderedStatus).toBe("📤 ext · PR 게시됨");
		});

		for (const draw of ["redrawCard", "sync"] as const) {
			test(`a ${draw} that throws does not stop the publish: the approval goes out and the next request is taken`, async () => {
				const s = await closedExternal("denied");
				const broken = spyOn(LaneCore.prototype, draw).mockRejectedValueOnce(new Error("draw blew up"));
				try {
					expect(await s.h.manager.requestPublish(s.lane.name)).toMatchObject({ handled: true });
					await s.h.settle();
				} finally {
					broken.mockRestore();
				}
				expect(s.asked).toHaveLength(1);
				expect(prOf(s)).toMatchObject({ state: "held", reason: "승인 거부" });
				expect(s.h.logs.some((line) => line.includes("lane_pr_draw_failed"))).toBe(true);
				await publish(s);
				expect(s.asked).toHaveLength(2);
			});
		}

		for (const step of ["patchPr", "spawn"] as const) {
			test(`a ${step} that throws frees the lane: the publish can be asked for again`, async () => {
				const s = await closedExternal();
				const broken = spyOn(LaneCore.prototype, step).mockImplementationOnce(() => {
					throw new Error("blew up");
				});
				try {
					await expect(s.h.manager.requestPublish(s.lane.name)).rejects.toThrow("blew up");
				} finally {
					broken.mockRestore();
				}
				expect(prOf(s)?.state).not.toBe("asking");
				await publish(s);
				expect(s.asked).toHaveLength(1);
				expect(prOf(s)).toMatchObject({ state: "published" });
			});
		}

		for (const [answer, reason] of [
			["denied", "승인 거부"],
			["timeout", "승인 시간 초과"],
		] as const) {
			test(`② approval ${answer}: nothing pushed, held (${reason})`, async () => {
				const s = await closedExternal(answer);
				await publish(s);
				expect(s.pushes()).toEqual([]);
				expect(prOf(s)).toMatchObject({ state: "held", reason });
				expect(s.gh.creates()).toEqual([]);
			});
		}

		test("③ an open PR of the login's branch is updated, not created again", async () => {
			const s = await closedExternal();
			// Its head cannot be fetched (unknown): the fast-forward-only push decides.
			await publish(s, { byHead: [prJson(3, s.branch, "0".repeat(40), LOGIN, s.base)] });
			expect(s.gh.creates()).toEqual([]);
			expect(refOf(s.fork, `refs/heads/${s.branch}`)).toBe(s.sha);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/3` });
		});

		test("④ a pr-body.md link out of the worktree is refused before any approval card", async () => {
			const outside = join(tempDir("jabbu-xpr-out-"), "secret.txt");
			writeFileSync(outside, "TOP SECRET\n");
			const s = await closedExternal("approved", {
				attachAfterClose: true,
				body: (worktree) => symlinkSync(outside, join(worktree, "pr-body.md")),
			});
			const outcome = await s.h.manager.requestPublish(s.lane.name);
			expect(outcome.handled).toBe(false);
			expect(outcome.text).toContain("worktree 밖");
			expect(s.asked).toEqual([]);
			expect(s.gh.creates()).toEqual([]);
		});

		test("④ no body file: refused before any approval card", async () => {
			const s = await closedExternal("approved", { noBody: true, attachAfterClose: true });
			const outcome = await s.h.manager.requestPublish(s.lane.name);
			expect(outcome.handled).toBe(false);
			expect(outcome.text).toContain("본문 파일 없음");
			expect(s.asked).toEqual([]);
			expect(prOf(s)).toBeUndefined();
		});

		test("④ externalPr lane rejects claimDone without a valid committed bodyFile and closes once added", async () => {
			const h = laneHarness(home.dir, {
				requestApproval: async () => "approved",
				prTools: { git: defaultPrTools.git, gh: fakeGh().run },
			});
			harnesses.push(h);
			const makeExternal = async (label: string) => {
				const fork = tempDir("jabbu-lane-xpr-fork-");
				const repo = makeRepoWithRemote(repos, fork, { name: "fork", push: false });
				const started = await h.manager.start({
					title: label,
					cwd: repo,
					channel: CHANNEL,
					acceptance: [CHECK_A],
					risk: "L2",
					externalPr: { repo: UPSTREAM, pushRemote: "fork" },
				});
				await h.settle();
				return { h, started };
			};

			// missing body file
			const missing = await makeExternal("ext-missing-body");
			commitIn(missing.started.cwd, "a.txt");
			const missReply = await missing.h.manager.claimDone(missing.started.originKey, {
				repo: missing.started.cwd,
				commit: "HEAD",
				summary: "a.txt 추가",
			});
			expect(missReply).toContain("[not-done]");
			expect(missReply).toContain("본문 파일 없음");
			expect(missing.h.store.getLane(missing.started.name)?.status).toBe("not-done");

			// whitespace-only body file -> not-done, then valid body -> closed
			writeFileSync(join(missing.started.cwd, "pr-body.md"), "   \n\t\n");
			git(missing.started.cwd, "add", "--", "pr-body.md");
			git(missing.started.cwd, "commit", "-q", "-m", "blank body");
			const blankReply = await missing.h.manager.claimDone(missing.started.originKey, {
				repo: missing.started.cwd,
				commit: "HEAD",
				summary: "pr-body.md 추가",
			});
			expect(blankReply).toContain("[not-done]");
			expect(blankReply).toContain("본문 파일 없음");
			expect(missing.h.store.getLane(missing.started.name)?.status).toBe("not-done");

			writeFileSync(join(missing.started.cwd, "pr-body.md"), "PR 본문\n");
			git(missing.started.cwd, "add", "--", "pr-body.md");
			git(missing.started.cwd, "commit", "-q", "-m", "real body");
			expect(
				await missing.h.manager.claimDone(missing.started.originKey, {
					repo: missing.started.cwd,
					commit: "HEAD",
					summary: "pr-body.md 작성",
				}),
			).toContain("검증 통과");
			expect(missing.h.store.getLane(missing.started.name)?.status).toBe("closed");

			// symlink pointing outside worktree
			const outside = join(tempDir("jabbu-xpr-out-"), "secret.txt");
			writeFileSync(outside, "TOP SECRET\n");
			const linkCase = await makeExternal("ext-link-body");
			symlinkSync(outside, join(linkCase.started.cwd, "pr-body.md"));
			writeFileSync(join(linkCase.started.cwd, "a.txt"), "a.txt\n");
			git(linkCase.started.cwd, "add", "--", "a.txt", "pr-body.md");
			git(linkCase.started.cwd, "commit", "-q", "-m", "link body");
			const linkReply = await linkCase.h.manager.claimDone(linkCase.started.originKey, {
				repo: linkCase.started.cwd,
				commit: "HEAD",
				summary: "a.txt 추가",
			});
			expect(linkReply).toContain("[not-done]");
			expect(linkReply).toContain("worktree 밖");
			expect(linkCase.h.store.getLane(linkCase.started.name)?.status).toBe("not-done");
		});

		test("④ a non-fast-forward push is refused: failed, and no force argument ever", async () => {
			const s = await closedExternal();
			// Somebody else's commit already sits on that branch of the fork.
			const other = tempDir("jabbu-lane-xpr-other-");
			git(other, "init", "-q");
			writeFileSync(join(other, "z.txt"), "z\n");
			git(other, "add", "z.txt");
			git(other, "commit", "-q", "-m", "z");
			git(other, "push", "-q", s.fork, `HEAD:refs/heads/${s.branch}`);
			const before = refOf(s.fork, `refs/heads/${s.branch}`);
			await publish(s);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("push 거절");
			expect(refOf(s.fork, `refs/heads/${s.branch}`)).toBe(before);
			const pushArgs = s.pushes().flat();
			expect(pushArgs.length).toBeGreaterThan(0);
			expect(pushArgs.some((arg) => arg === "--force" || arg === "-f" || arg.startsWith("+"))).toBe(false);
			expect(s.gh.creates()).toEqual([]);
		});

		test("④ a push remote that is the upstream itself: failed without a push or an approval", async () => {
			const s = await closedExternal("approved", {
				pushRemote: "upstream",
				prep: (repo) => git(repo, "remote", "add", "upstream", `https://github.com/${UPSTREAM}.git`),
			});
			await publish(s);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("upstream에 직접 push하지 않음");
			expect(s.pushes()).toEqual([]);
			expect(s.asked).toEqual([]);
		});

		test("⑤ requestLand refuses an external PR lane (owner and auto); the base branch stays", async () => {
			const s = await closedExternal();
			const base = headOf(s.repo, s.base);
			for (const by of ["owner", "auto"] as const) {
				const outcome = await s.h.manager.requestLand(s.lane.name, by);
				expect(outcome.handled).toBe(false);
				expect(outcome.text).toContain("PR 게시");
			}
			await s.h.settle();
			expect(headOf(s.repo, s.base)).toBe(base);
			expect(s.h.store.getLane(s.lane.name)?.meta.land?.state).toBe("pending");
			const policy = { repos: [], maxRisk: "L4" } as unknown as Parameters<typeof laneLandBlockers>[1];
			expect(laneLandBlockers(s.lane, policy, true, false)).toContain(EXTERNAL_PR_LANE);
		});

		test("⑥ a second PR 게시 while the approval waits is refused; ⑨ the tick leaves a running asking alone", async () => {
			const answer = Promise.withResolvers<ApprovalResult>();
			const s = await closedExternal(() => answer.promise);
			expect((await s.h.manager.requestPublish(s.lane.name)).handled).toBe(true);
			await s.firstAsk;
			expect(prOf(s)?.state).toBe("asking");
			const second = await s.h.manager.requestPublish(s.lane.name);
			expect(second.handled).toBe(false);
			await s.h.manager.tick();
			expect(prOf(s)?.state).toBe("asking");
			answer.resolve("denied");
			await s.h.settle();
			expect(s.asked).toHaveLength(1);
			expect(prOf(s)).toMatchObject({ state: "held", reason: "승인 거부" });
			// ⑨ An `asking` no process runs (left by a forced stop) is held by the tick.
			s.h.store.patchLane(s.lane.name, undefined, { pr: { state: "asking" } });
			await s.h.manager.tick();
			expect(prOf(s)).toMatchObject({ state: "held", reason: "재시작으로 승인 대기 끊김" });
		});

		test.each([
			["⑦ a PR of the same branch name is open: a new PR is created", 9, "someone-else", "HEAD", false, "zero"],
			[
				"r25 F6: an own PR of the branch to another base is not adopted — a new PR is created",
				3,
				LOGIN,
				"develop",
				false,
				"sha",
			],
			["r25 F7: a draft PR of the branch is not adopted — a new PR is created", 3, LOGIN, "HEAD", true, "sha"],
		])("%s", async (_title, number, owner, base, draft, oid) => {
			const s = await closedExternal();
			const oidSha = oid === "zero" ? "0".repeat(40) : s.sha;
			const prBase = base === "HEAD" ? s.base : base;
			await publish(s, { byHead: [prJson(number, s.branch, oidSha, owner, prBase, draft)] });
			expect(s.gh.creates()).toHaveLength(1);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/77` });
		});

		test.each([
			["r25 F6: naming a PR whose base differs is refused with the base named", "develop", false, "base가 develop"],
			["r25 F7: naming a draft PR is refused with the draft named", "HEAD", true, "초안(draft)"],
		])("%s", async (_title, base, draft, reason) => {
			const s = await closedExternal();
			const pr = prJson(8, "side", "0".repeat(40), LOGIN, base === "HEAD" ? s.base : base, draft);
			await publish(s, { view: { 8: pr } }, 8);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain(reason);
			expect(s.gh.creates()).toEqual([]);
		});

		test("r25 F7: a draft PR in the author list is skipped and a new PR is created", async () => {
			const s = await closedExternal();
			// The draft's head already contains the lane commit: without the fix it would be adopted (no create).
			git(s.repo, "push", "-q", "fork", `${s.sha}:refs/heads/feature-y`);
			await publish(s, { mine: [prJson(5, "feature-y", s.sha, LOGIN, s.base, true)] });
			expect(s.gh.creates()).toHaveLength(1);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/77` });
		});

		test("r25 F1: the own PR 31st in the by-head list is still found (gh pr list --limit 100)", async () => {
			const s = await closedExternal();
			const decoys = Array.from({ length: 30 }, (_, i) =>
				prJson(100 + i, s.branch, "0".repeat(40), "someone-else", s.base),
			);
			await publish(s, { byHead: [...decoys, prJson(3, s.branch, "0".repeat(40), LOGIN, s.base)] });
			expect(s.gh.creates()).toEqual([]);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/3` });
			expect(
				s.gh.calls.filter((argv) => argv[0] === "pr" && argv[1] === "list").every((argv) => argv.includes("--limit")),
			).toBe(true);
		});

		test("r25 F1: the own PR 31st in the author list is still found (gh pr list --limit 100)", async () => {
			const s = await closedExternal();
			git(s.repo, "push", "-q", "fork", `${s.sha}:refs/heads/feature-y`);
			const decoys = Array.from({ length: 30 }, (_, i) =>
				prJson(100 + i, `other-${i}`, "0".repeat(40), LOGIN, "other"),
			);
			await publish(s, { mine: [...decoys, prJson(5, "feature-y", s.sha, LOGIN, s.base)] });
			expect(s.gh.creates()).toEqual([]);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/5` });
			expect(s.pushes()).toEqual([]);
			expect(
				s.gh.calls.filter((argv) => argv[0] === "pr" && argv[1] === "list").every((argv) => argv.includes("--limit")),
			).toBe(true);
		});

		test("⑧ stop() while the approval waits: held (재시작으로 끊김), nothing pushed", async () => {
			const s = await closedExternal((request) => {
				const { promise, resolve } = Promise.withResolvers<ApprovalResult>();
				request.signal.addEventListener("abort", () => resolve("denied"), { once: true });
				return promise;
			});
			await s.h.manager.requestPublish(s.lane.name);
			const asked = await s.firstAsk;
			s.h.manager.stop();
			expect(asked.signal.aborted).toBe(true);
			expect(prOf(s)).toMatchObject({ state: "held", reason: "재시작으로 끊김" });
			await s.h.settle();
			expect(prOf(s)).toMatchObject({ state: "held", reason: "재시작으로 끊김" });
			expect(s.pushes()).toEqual([]);
			expect(s.gh.creates()).toEqual([]);
		});

		test("⑩ a free-text reply is not an approval: held with the reply's start", async () => {
			const s = await closedExternal({ replied: "나중에 다시 보자" });
			await publish(s);
			expect(prOf(s)).toMatchObject({ state: "held", reason: "답장(승인 아님): 나중에 다시 보자" });
			expect(s.pushes()).toEqual([]);
		});

		test("⑪ my open PR whose head is behind the lane commit: fast-forward push to its branch, no pr create", async () => {
			const s = await closedExternal();
			const baseSha = headOf(s.repo, s.base);
			git(s.repo, "push", "-q", "fork", `${baseSha}:refs/heads/feature-x`);
			await publish(s, { mine: [prJson(5, "feature-x", baseSha, LOGIN, s.base)] });
			expect(refOf(s.fork, "refs/heads/feature-x")).toBe(s.sha);
			expect(s.gh.creates()).toEqual([]);
			const lane = s.h.store.getLane(s.lane.name);
			expect(lane?.meta.pr).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/5` });
			expect(lane?.meta.externalPr).toMatchObject({ branch: "feature-x", prNumber: 5 });
		});

		test("⑫ the lane commit is in the PR head already: published without a push", async () => {
			const s = await closedExternal();
			git(s.repo, "push", "-q", "fork", `${s.sha}:refs/heads/feature-y`);
			await publish(s, { mine: [prJson(6, "feature-y", s.sha, LOGIN, s.base)] });
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/6` });
			expect(s.pushes()).toEqual([]);
			expect(s.gh.creates()).toEqual([]);
			// Nothing goes out, so no approval card either.
			expect(s.asked).toEqual([]);
		});

		test("⑫b the PR-head fetch fails: stale local objects do not say 'contains' — the lane pushes", async () => {
			const s = await closedExternal("approved", { fetchFails: true });
			git(s.repo, "push", "-q", "fork", `${s.sha}:refs/heads/feature-y`);
			await publish(s, { view: { 6: prJson(6, "feature-y", s.sha, LOGIN, s.base) } }, 6);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/6` });
			// The push ran (a no-op fast-forward: the fork already has the commit) instead of "(이미 반영됨)".
			expect(s.pushes()).toHaveLength(1);
			expect(s.gh.creates()).toEqual([]);
			expect(s.asked).toHaveLength(1);
		});

		test("⑬ a PR head that diverged from the lane commit: failed without a push", async () => {
			const s = await closedExternal();
			git(s.repo, "checkout", "-q", "-b", "side");
			const side = commitIn(s.repo, "side.txt");
			git(s.repo, "push", "-q", "fork", "side");
			git(s.repo, "checkout", "-q", s.base);
			await publish(s, { view: { 8: prJson(8, "side", side, LOGIN, s.base) } }, 8);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("갈라짐");
			expect(refOf(s.fork, "refs/heads/side")).toBe(side);
			expect(s.pushes()).toEqual([]);
		});

		test("r47 F2: a PR closed between plan and approval is not pushed", async () => {
			const flip: { run: (() => void) | undefined } = { run: undefined };
			const s = await closedExternal(async () => {
				flip.run?.();
				return "approved";
			});
			const baseSha = headOf(s.repo, s.base);
			git(s.repo, "push", "-q", "fork", `${baseSha}:refs/heads/feature-x`);
			const open = prJson(5, "feature-x", baseSha, LOGIN, s.base);
			flip.run = () => {
				s.gh.state.view = { 5: { ...open, state: "CLOSED" } };
			};
			await publish(s, { view: { 5: open } }, 5);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("열려 있는");
			expect(refOf(s.fork, "refs/heads/feature-x")).toBe(baseSha);
			expect(s.pushes()).toEqual([]);
			expect(s.gh.creates()).toEqual([]);
		});

		test("r47 F4: an own PR on a `feature+fix` head branch is adopted", async () => {
			const s = await closedExternal();
			const baseSha = headOf(s.repo, s.base);
			git(s.repo, "push", "-q", "fork", `${baseSha}:refs/heads/feature+fix`);
			await publish(s, { mine: [prJson(5, "feature+fix", baseSha, LOGIN, s.base)] });
			expect(refOf(s.fork, "refs/heads/feature+fix")).toBe(s.sha);
			expect(s.gh.creates()).toEqual([]);
			expect(s.h.store.getLane(s.lane.name)?.meta.pr).toMatchObject({
				state: "published",
				url: `https://github.com/${UPSTREAM}/pull/5`,
			});
		});

		test("r47 F5: a push remote pointing at another fork is refused without a push or an approval", async () => {
			const s = await closedExternal("approved", {
				pushRemote: "other",
				prep: (repo) => git(repo, "remote", "add", "other", "https://github.com/someone-else/proj.git"),
			});
			await publish(s);
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("포크가 아님");
			expect(s.pushes()).toEqual([]);
			expect(s.asked).toEqual([]);
		});

		test("⑭ two candidate PRs: failed naming them; after `!pr <번호>` that PR is updated", async () => {
			const s = await closedExternal();
			const baseSha = headOf(s.repo, s.base);
			git(s.repo, "push", "-q", "fork", `${baseSha}:refs/heads/f1`, `${baseSha}:refs/heads/f2`);
			const second = prJson(6, "f2", baseSha, LOGIN, s.base);
			await publish(s, { mine: [prJson(5, "f1", baseSha, LOGIN, s.base), second], view: { 6: second } });
			expect(prOf(s)).toMatchObject({ state: "failed" });
			expect(prOf(s)?.reason).toContain("후보 2개");
			expect(s.pushes()).toEqual([]);
			await publish(s, {}, 6);
			expect(prOf(s)).toMatchObject({ state: "published", url: `https://github.com/${UPSTREAM}/pull/6` });
			expect(refOf(s.fork, "refs/heads/f2")).toBe(s.sha);
			expect(refOf(s.fork, "refs/heads/f1")).toBe(baseSha);
			expect(s.gh.creates()).toEqual([]);
		});

		test("보류 holds; !reopen keeps a published PR; 폐기 says the PR stays", async () => {
			const s = await closedExternal();
			expect(await s.h.manager.hold(s.lane.name)).toMatchObject({ handled: true });
			expect(prOf(s)).toMatchObject({ state: "held" });
			expect(s.h.store.getLane(s.lane.name)?.meta.renderedStatus).toBe("⏸ ext · 보류");
			await publish(s);
			expect(prOf(s)?.state).toBe("published");
			const discarded = await s.h.manager.discard(s.lane.name);
			expect(discarded.text).toContain(`PR https://github.com/${UPSTREAM}/pull/77은 그대로입니다.`);
		});
	});

	// ---------------------------------------------------------------- daemon (수락기준 데몬)

	describe("through the daemon: `!pr` in a closed lane's thread", () => {
		test("`!pr owner/name` records externalPr and redraws the card without reaching the lane session; bare `!pr` on a non-GitHub origin is refused", async () => {
			const bare = tempDir("jabbu-lane-xpr-origin-");
			const repo = makeRepoWithRemote(repos, bare, { push: false });
			const transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			const sessions = new FakeSessionStore();
			const drivers = new Map<string, FakeOmpDriver>();
			const clock = { now: () => Date.now() };
			const daemon = testDaemon({
				// Lanes open in the server channel `CHANNEL` (the DM has no lane channel of its own).
				config: {
					...home.config,
					channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
				},
				channels: [discordBinding(transport)],
				log: createLogger({ sink: () => undefined, clock, redact }),
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions });
					drivers.set(origin, driver);
					return driver;
				},
			});
			try {
				await daemon.start();
				await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: ask @${repo}` });
				await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
				const rootId = transport.posts((text) => text === "🔄 ask")[0]?.id ?? "";
				const claim = daemon.hostToolsFor("jabbu/work/ask").find((tool) => tool.name === "jabbu_claim_done");
				const worktree = daemon.store.getLane("ask")?.cwd ?? "";
				commitIn(worktree, "a.txt");
				const signal = new AbortController().signal;
				expect(await claim?.execute({ repo: worktree, commit: "HEAD", summary: "a.txt 추가" }, { signal })).toContain(
					"검증 통과",
				);
				await transport.waitForPosts((text) => text.startsWith("🔍 머지 대기"));
				const cardId = transport.posts((text) => text.startsWith("🔍 머지 대기"))[0]?.id ?? "";
				const send = (content: string, id: string) =>
					transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });
				const lanePrompts = () =>
					drivers.get("jabbu/work/ask")?.calls.filter((call) => call.startsWith("prompt:")) ?? [];

				await send("!pr", "7100000000000000100");
				await transport.waitForPosts((text) => text.includes("GitHub 저장소가 아니라"));
				expect(daemon.store.getLane("ask")?.meta.externalPr).toBeUndefined();

				await send("!pr up/proj", "7100000000000000200");
				await transport.waitForPosts((text) => text.includes("외부 PR 레인으로 바꿨습니다"));
				expect(daemon.store.getLane("ask")?.meta.externalPr).toMatchObject({ repo: "up/proj", bodyFile: "pr-body.md" });
				const redrawn = transport.calls.findLast((call) => call.method === "editMessage" && call.messageId === cardId);
				expect(redrawn?.method === "editMessage" ? redrawn.content : "").toContain("📤 PR 게시 대기");
				expect(JSON.stringify(redrawn?.method === "editMessage" ? redrawn.components : [])).toContain(
					lanePublishActionId("ask"),
				);
				expect(lanePrompts().some((call) => call.includes("!pr"))).toBe(false);
				expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000200`)).toMatchObject({ state: "answered" });
			} finally {
				await daemon.stop();
			}
		});
	});

	describe("publishPr", () => {
		test("a body file that vanished after approval is refused before any push", async () => {
			const dir = tempDir("jabbu-xpr-publish-");
			const pushes: string[][] = [];
			const tools: PrTools = {
				git: async (argv) => {
					pushes.push(argv);
					return { code: 0, stdout: "", stderr: "" };
				},
				gh: async () => ({ code: 0, stdout: "https://github.com/up/proj/pull/77\n", stderr: "" }),
			};
			const result = await publishPr(tools, {
				repoDir: dir,
				worktree: dir,
				externalPr: EXTERNAL,
				target: { login: LOGIN, remote: "origin", url: "https://github.com/me/proj", fork: false },
				plan: { kind: "new" },
				sha: "abc1234",
				signal: new AbortController().signal,
			});
			expect(result).toMatchObject({ ok: false });
			expect(pushes).toEqual([]);
		});
	});

	describe("parseExternalPrInput", () => {
		test("r47 F4: branch names git accepts (+, @, Hangul) pass; names git rejects fail", () => {
			for (const branch of ["feature+fix", "a@b", "기능/수정", "a.b/c-d_e", "main"]) {
				expect(parseExternalPrInput({ repo: "o/r", branch }), branch).toMatchObject({ ok: true });
			}
			for (const branch of ["a//b", "a.", "a/", "a.lock/x", "x.lock", "a..b", "HEAD", "-x", "a b"]) {
				expect(parseExternalPrInput({ repo: "o/r", branch }), branch).toMatchObject({ ok: false });
			}
			// base follows the same rule, including the HEAD refusal (r46 F6).
			expect(parseExternalPrInput({ repo: "o/r", base: "HEAD" })).toMatchObject({ ok: false });
			expect(parseExternalPrInput({ repo: "o/r", base: "main" })).toMatchObject({ ok: true });
		});
	});

	describe("githubRepoOfUrl", () => {
		test("normalizes supported GitHub remote URL variants and preserves owner/name casing", () => {
			for (const url of [
				"https://github.com/o/r.git",
				"https://github.com/o/r",
				"http://github.com/o/r",
				"https://user:pass@github.com/o/r.git",
				"https://GITHUB.COM/o/r.GIT",
				"https://github.com:443/o/r.git",
				"https://github.com//o/r.git",
				"https://github.com/o/r///",
				"https://github.com/o/r.git/",
				"https://github.com/me/../o/r.git",
				"git://github.com/o/r.git",
				"git@github.com:o/r.git",
				"git@github.com:/o/r.git",
				"github.com:o/r.git",
				"ssh://git@github.com:22/o/r.git",
				"ssh://git@ssh.github.com:443/o/r.git",
				"git@ssh.github.com:o/r.git",
			]) {
				expect(githubRepoOfUrl(url), url).toBe("o/r");
			}
			expect(githubRepoOfUrl("https://github.com/o/foo.js.git")).toBe("o/foo.js");
			expect(githubRepoOfUrl("https://github.com/Org/Repo.git")).toBe("Org/Repo");
		});

		test("rejects non-GitHub hosts, unsupported schemes, queries, fragments and malformed paths", () => {
			for (const url of [
				"https://gitlab.com/o/r.git",
				"https://ssh.github.com/o/r.git",
				"file:///tmp/o/r.git",
				"/srv/git/r.git",
				"C:\\repo\\r.git",
				"https://github.com/o/r?x=1",
				"https://github.com/o/r#frag",
				"https://github.com/o/r/.git",
				"git@github.com:o/..",
				"git@github.com:o/.",
				"https://github.com/o/r/extra",
				"",
			]) {
				expect(githubRepoOfUrl(url), url).toBeUndefined();
			}
		});
	});

	describe("resolvePushTarget", () => {
		const toolsFor = (url: string | undefined): PrTools => ({
			git: async (argv) =>
				argv[0] === "remote" && argv[1] === "get-url"
					? url === undefined
						? { code: 1, stdout: "", stderr: "no such remote" }
						: { code: 0, stdout: `${url}\n`, stderr: "" }
					: { code: 1, stdout: "", stderr: `unexpected git ${argv.join(" ")}` },
			gh: async (argv) =>
				argv[0] === "api"
					? { code: 0, stdout: `${LOGIN}\n`, stderr: "" }
					: { code: 1, stdout: "", stderr: `unexpected gh ${argv.join(" ")}` },
		});
		const target = (pushRemote: string, url: string | undefined) =>
			resolvePushTarget(toolsFor(url), {
				repoDir: "/tmp",
				externalPr: { ...EXTERNAL, pushRemote },
				signal: new AbortController().signal,
			});

		test("r47 F5: a named push remote at the login's fork is accepted; another fork or repo is refused", async () => {
			await expect(target("fork", "https://github.com/me/proj.git")).resolves.toMatchObject({
				ok: true,
				value: { remote: "fork", fork: false },
			});
			await expect(target("other", "https://github.com/someone-else/proj.git")).resolves.toMatchObject({
				ok: false,
				reason: expect.stringContaining("포크가 아님"),
			});
			await expect(target("other", "https://github.com:443/someone-else/proj.git")).resolves.toMatchObject({
				ok: false,
				reason: expect.stringContaining("포크가 아님"),
			});
			await expect(target("other", "https://github.com/me/other.git")).resolves.toMatchObject({
				ok: false,
				reason: expect.stringContaining("포크가 아님"),
			});
		});

		test("normalized GitHub upstream URL variants cannot bypass direct-push refusal", async () => {
			for (const url of [
				`https://github.com:443/${UPSTREAM}.git`,
				`git@github.com:/${UPSTREAM}.git`,
				`https://github.com//${UPSTREAM}.git`,
				`https://github.com/${UPSTREAM}///`,
				`git://github.com/${UPSTREAM}.git`,
				`ssh://git@ssh.github.com:443/${UPSTREAM}.git`,
				`https://github.com/me/../${UPSTREAM}.git`,
			]) {
				await expect(target("origin", url), url).resolves.toMatchObject({
					ok: false,
					reason: expect.stringContaining("upstream에 직접 push하지 않음"),
				});
			}
		});

		test("r47 F5: a non-GitHub push remote URL cannot be placed, so the check skips it (test harness local paths)", async () => {
			await expect(target("fork", "/tmp/somewhere/fork")).resolves.toMatchObject({ ok: true });
			await expect(target("gone", undefined)).resolves.toMatchObject({
				ok: false,
				reason: expect.stringContaining("저장소에 없습니다"),
			});
		});
	});

	describe("readPrBody", () => {
		const mkfifo = (path: string): void => {
			expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
		};

		test("a FIFO, directly or through a link, is refused at once instead of blocking", () => {
			const dir = tempDir("jabbu-xpr-fifo-");
			mkfifo(join(dir, "pr-body.md"));
			const started = performance.now();
			expect(readPrBody(dir, "pr-body.md")).toMatchObject({ ok: false });
			mkfifo(join(dir, "pipe"));
			symlinkSync("pipe", join(dir, "linked.md"));
			expect(readPrBody(dir, "linked.md")).toMatchObject({ ok: false });
			expect(performance.now() - started).toBeLessThan(20_000);
		});

		test("a link inside the worktree, an oversized file and a plain file", () => {
			const dir = tempDir("jabbu-xpr-body-");
			writeFileSync(join(dir, "real.md"), "title\nmore\n");
			symlinkSync("real.md", join(dir, "inside.md"));
			expect(readPrBody(dir, "inside.md")).toEqual({ ok: true, text: "title\nmore\n" });
			writeFileSync(join(dir, "big.md"), "x".repeat(64 * 1024 + 1));
			expect(readPrBody(dir, "big.md")).toMatchObject({ ok: false });
			expect(readPrBody(dir, "missing.md")).toMatchObject({
				ok: false,
				reason: expect.stringContaining("본문 파일 없음"),
			});
		});
	});

	describe("parseExternalPrInput", () => {
		test("r46 F6: HEAD is refused as base/branch (git refuses it as a branch name)", () => {
			expect(parseExternalPrInput({ repo: "o/r", branch: "HEAD" })).toMatchObject({ ok: false });
			expect(parseExternalPrInput({ repo: "o/r", base: "HEAD" })).toMatchObject({ ok: false });
			expect(parseExternalPrInput({ repo: "o/r", branch: "main" })).toMatchObject({ ok: true });
		});
	});
});

describe("lane-owner-accept", () => {
	const CHECK_A = 'a.txt가 있다 [check: command ["test","-f","a.txt"]]';
	const CHECK_B = 'b.txt가 있다 [check: command ["test","-f","b.txt"]]';

	let home: TestHome;
	let repos: string[];
	let daemons: Daemon[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-owner-accept-");
		repos = [];
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	function countingLand(): { land: LandLane; calls: LandRequest[] } {
		const real = createLaneLander({
			git: defaultGit,
			pushGit: defaultGit,
			removeWorktree: (input) => createLaneHostOps().removeWorktree(input),
		});
		const calls: LandRequest[] = [];
		return {
			calls,
			land: (request, hooks) => {
				calls.push(request);
				return real(request, hooks);
			},
		};
	}

	function requireLane(h: LaneHarness, name: string): LaneRow {
		const lane = h.store.getLane(name);
		if (!lane) throw new Error(`missing lane ${name}`);
		return lane;
	}

	function updatesOf(h: LaneHarness, ts: string): string[] {
		return h.transport.calls.flatMap((call) =>
			call.method === "editMessage" && call.messageId === ts ? [call.content ?? ""] : [],
		);
	}

	async function notDoneWithFailedCheck(
		h: LaneHarness,
		repo: string,
		acceptance = [CHECK_A, CHECK_B],
	): Promise<{ lane: LaneRow; sha: string }> {
		const started = await h.manager.start({
			title: "deferred-check",
			cwd: repo,
			channel: CHANNEL,
			acceptance,
			risk: "L1",
		});
		await h.settle();
		const sha = commitIn(started.cwd, "a.txt");
		const text = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: "HEAD",
			summary: "a.txt 추가",
		});
		await h.settle();
		expect(text).toContain("[not-done]");
		expect(text).toContain("check AC-2 실패");
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		return { lane, sha };
	}

	const startHere = async (h: LaneHarness, repo: string, title: string) => {
		const started = await h.manager.start({ title, cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		return started;
	};

	describe("notDoneLaneCommand (AC-1)", () => {
		test("exact '닫아' / '폐기해' with surrounding whitespace only; phrases and other commands are none", () => {
			const command = (text: string) => notDoneLaneCommand("not-done", text);
			expect(command("닫아")).toBe("accept");
			expect(command(" 닫아 ")).toBe("accept");
			expect(command("  닫아\n")).toBe("accept");
			expect(command(" 폐기해\n")).toBe("discard");
			expect(command("닫아 줘")).toBeUndefined();
			expect(command("닫아?")).toBeUndefined();
			expect(command("닫아야 하나")).toBeUndefined();
			expect(command("폐기해야 하나?")).toBeUndefined();
			expect(command("")).toBeUndefined();
			expect(command("머지해")).toBeUndefined();
			expect(notDoneLaneCommand("working", "폐기해")).toBeUndefined();
			expect(notDoneLaneCommand("paused", "닫아")).toBeUndefined();
		});
	});

	describe("LaneManager.discard on a not-done lane", () => {
		test("removes the worktree and branch and closes the lane as discarded; a working lane is refused", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, { repoMatches: async () => true, ownerUserId: OWNER });
			const working = await h.manager.start({ title: "still-working", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect((await h.manager.discard(working.name)).handled).toBe(false);

			const { lane } = await notDoneWithFailedCheck(h, repo);
			const outcome = await h.manager.discard(lane.name);
			await h.settle();
			expect(outcome.handled).toBe(true);
			const closed = requireLane(h, lane.name);
			expect(closed.status).toBe("closed");
			expect(closed.meta.land?.state).toBe("discarded");
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "").trim()).toBe("");
			h.close();
		});

		test("r73 F2: a steer arriving while the worktree is being removed is ended by the discard — the sweep never runs it as a repo turn", async () => {
			const repo = makeRepo(repos);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const ops = createLaneHostOps();
			const removeWorktree = ops.removeWorktree.bind(ops);
			ops.removeWorktree = async (input) => {
				entered.resolve();
				await gate.promise;
				return removeWorktree(input);
			};
			const h = laneHarness(home.dir, { hostOps: ops, repoMatches: async () => true, ownerUserId: OWNER });
			const { lane } = await notDoneWithFailedCheck(h, repo);
			const discarding = h.manager.discard(lane.name);
			await within(entered.promise, 10_000, "removal started");
			const text = "삭제 중에 보낸 조종";
			await h.route({
				platformMessageId: "owner-during-discard",
				originKey: lane.originKey,
				ownerVerified: true,
				text,
				threadRef: lane.threadRef,
			});
			const delivered = () => h.drivers.get(lane.originKey)?.calls.some((call) => call.includes(text)) ?? false;
			expect(delivered()).toBe(false);
			expect(h.store.listInbound({ originKey: lane.originKey, state: "pending" }).map((row) => row.textRef)).toContain(
				text,
			);
			gate.resolve();
			const outcome = await discarding;
			expect(outcome.handled).toBe(true);
			expect(outcome.text).toContain("보내지 않았습니다");
			await h.settle();
			expect(requireLane(h, lane.name).meta.land?.state).toBe("discarded");
			expect(existsSync(lane.cwd)).toBe(false);
			// The stranded row is ended, not left pending: the row the sweep would have run as a repo turn is gone.
			expect(
				h.store.listInbound({ originKey: lane.originKey, state: "pending" }).map((row) => row.textRef),
			).not.toContain(text);
			expect(h.store.getInbound("owner-during-discard")?.state).toBe("discarded");
			// The pending sweep's drain, re-run after the discard, starts no turn for the stranded steer.
			await h.resumePending(lane.originKey);
			await h.settle();
			expect(delivered()).toBe(false);
			h.close();
		}, 15_000);
	});

	describe("LaneManager.acceptByOwner and status hints (AC-2)", () => {
		test("acceptByOwner closes a not-done lane with failed checks, holds auto-merge, posts card and logs", async () => {
			const repo = makeRepo(repos);
			const counted = countingLand();
			const h = laneHarness(home.dir, {
				land: counted.land,
				autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
				repoMatches: async () => true,
				ownerUserId: OWNER,
			});
			const { lane, sha } = await notDoneWithFailedCheck(h, repo);

			const outcome = await h.manager.acceptByOwner(lane.name);
			await h.settle();

			expect(outcome.handled).toBe(true);
			expect(outcome.text.startsWith("오너 수락으로 닫았습니다")).toBe(true);
			expect(outcome.text).toContain(sha);

			const closed = requireLane(h, lane.name);
			expect(closed.status).toBe("closed");
			expect(closed.meta.sha).toBe(sha);
			expect(closed.meta.land?.autoLandHeld).toBe(OWNER_ACCEPTED);
			expect(closed.meta.land?.state).toBe("pending");
			const closedEntry = closed.history.findLast((entry) => entry.event === "closed");
			expect(closedEntry).toMatchObject({
				event: "closed",
				sha,
				detail: "오너 수락 · 실패 검사 AC-2",
			});

			expect(
				h.logs.some(
					(line) =>
						line.includes("level=warn") &&
						line.includes("event=lane_owner_accepted") &&
						line.includes(`lane=${lane.name}`) &&
						line.includes(`sha=${sha}`),
				),
			).toBe(true);

			expect(counted.calls).toHaveLength(0);
			const cardPost = h.transport.posts((text) => text.startsWith("🔍 머지 대기"));
			expect(cardPost).toHaveLength(1);
			expect(cardPost[0]?.content).toContain("⚠️ 오너 수락으로 닫힌 레인입니다(실패한 검사를 오너가 수락).");
			expect(cardPost[0]?.content).toContain("오너 수락으로 통과");
			expect(JSON.stringify(cardPost[0]?.components)).toContain("jabbu:lane:merge:");
			expect(JSON.stringify(cardPost[0]?.components)).toContain("jabbu:lane:discard:");

			// Owner can still explicitly discard or merge the closed lane.
			const discarded = await h.manager.discard(lane.name);
			expect(discarded.handled).toBe(true);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("discarded");
			h.close();
		});

		test("refuses working, closed, HEAD-changed, dirty worktree, non-check-failure not-done, and laneBusy lanes", async () => {
			const repo = makeRepo(repos);
			let busyOrigin: string | undefined;
			const h = laneHarness(home.dir, {
				laneBusy: (originKey) => originKey === busyOrigin,
			});

			// 1. working lane
			const working = await startHere(h, repo, "working-lane");
			const rWorking = await h.manager.acceptByOwner(working.name);
			expect(rWorking.handled).toBe(false);
			expect(rWorking.text).toContain("(working)");
			expect(requireLane(h, working.name).status).toBe("working");

			// 2. closed lane
			const closedLane = await startHere(h, repo, "closed-lane");
			commitIn(closedLane.cwd, "a.txt");
			await h.manager.claimDone(closedLane.originKey, { repo: closedLane.cwd, commit: "HEAD", summary: "완료" });
			await h.settle();
			expect(requireLane(h, closedLane.name).status).toBe("closed");
			const rClosed = await h.manager.acceptByOwner(closedLane.name);
			expect(rClosed.handled).toBe(false);
			expect(rClosed.text).toContain("(closed)");
			expect(requireLane(h, closedLane.name).status).toBe("closed");

			// 3. not-done without failed checks (HEAD mismatch before any checks run)
			const noFail = await startHere(h, repo, "head-mismatch");
			const first = commitIn(noFail.cwd, "a.txt");
			commitIn(noFail.cwd, "extra.txt");
			await h.manager.claimDone(noFail.originKey, { repo: noFail.cwd, commit: first, summary: "mismatch" });
			await h.settle();
			const noFailBefore = requireLane(h, noFail.name);
			expect(noFailBefore.status).toBe("not-done");
			const rNoFail = await h.manager.acceptByOwner(noFail.name);
			expect(rNoFail.handled).toBe(false);
			expect(rNoFail.text).toContain("실패한 검사가 없습니다");
			expect(requireLane(h, noFail.name)).toEqual(noFailBefore);

			// 4. not-done with failed check, then laneBusy true
			const { lane: failedLane } = await notDoneWithFailedCheck(h, repo);
			const failedBefore = requireLane(h, failedLane.name);
			busyOrigin = failedLane.originKey;
			const rBusy = await h.manager.acceptByOwner(failedLane.name);
			expect(rBusy.handled).toBe(false);
			expect(rBusy.text).toContain("작업 중");
			expect(requireLane(h, failedLane.name)).toEqual(failedBefore);
			busyOrigin = undefined;

			// 5. not-done with failed check, then uncommitted dirty change in worktree
			writeFileSync(join(failedLane.cwd, "dirty.txt"), "dirty\n");
			const rDirty = await h.manager.acceptByOwner(failedLane.name);
			expect(rDirty.handled).toBe(false);
			expect(rDirty.text).toContain("커밋하지 않은 변경");
			expect(requireLane(h, failedLane.name)).toEqual(failedBefore);
			git(failedLane.cwd, "clean", "-fd", "-q");

			// 6. not-done with failed check, then new commit moved HEAD past checks.head
			commitIn(failedLane.cwd, "newer.txt");
			const rHeadMoved = await h.manager.acceptByOwner(failedLane.name);
			expect(rHeadMoved.handled).toBe(false);
			expect(rHeadMoved.text).toContain("HEAD가 마지막 검사 커밋이 아닙니다");
			expect(requireLane(h, failedLane.name)).toEqual(failedBefore);

			h.close();
		});

		test("refuses not-done lane whose checks are only inconclusive (timed out)", async () => {
			const repo = makeRepo(repos);
			const real = createLaneHostOps();
			const h = laneHarness(home.dir, {
				hostOps: {
					...real,
					runCheck: async () => ({ code: null, output: "", timedOut: true }),
				},
			});
			const started = await startHere(h, repo, "timed-out-only");
			commitIn(started.cwd, "a.txt");
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "slow" });
			h.advance(5 * 60_000);
			await h.manager.tick();
			await h.settle();
			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("not-done");
			const outcome = await h.manager.acceptByOwner(lane.name);
			expect(outcome.handled).toBe(false);
			expect(outcome.text).toContain("실패한 검사가 없습니다");
			expect(requireLane(h, lane.name).status).toBe("not-done");
			h.close();
		});

		test("if lane transitions to working while headOf awaits, acceptByOwner returns handled:false and does not close", async () => {
			const repo = makeRepo(repos);
			const real = createLaneHostOps();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let holdHead = false;
			const ops: LaneHostOps = {
				...real,
				async headOf(worktree) {
					if (holdHead) {
						entered.resolve();
						await release.promise;
					}
					return real.headOf(worktree);
				},
			};
			const h = laneHarness(home.dir, { hostOps: ops });
			const { lane } = await notDoneWithFailedCheck(h, repo);

			holdHead = true;
			const accepting = h.manager.acceptByOwner(lane.name);
			await entered.promise;

			// Concurrent acceptByOwner sees the `landing` lock and refuses immediately.
			const overlap = await h.manager.acceptByOwner(lane.name);
			expect(overlap.handled).toBe(false);

			// Meanwhile the lane moves back to working before headOf resolves.
			h.store.transitionLane(lane.name, "working", { event: "resumed_work" }, {});
			release.resolve();

			const outcome = await accepting;
			await h.settle();
			expect(outcome.handled).toBe(false);
			expect(outcome.text).toContain("(working)");
			expect(requireLane(h, lane.name).status).toBe("working");
			h.close();
		});

		test("laneLandBlockers holds auto-merge with '오너 수락으로 통과' and card renders owner-accepted notice", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const { lane, sha } = await notDoneWithFailedCheck(h, repo);
			const outcome = await h.manager.acceptByOwner(lane.name);
			await h.settle();
			expect(outcome.handled).toBe(true);

			const closed = requireLane(h, lane.name);
			const blockers = laneLandBlockers(closed, { repos: [repo], maxRisk: "L2" }, true, false);
			expect(blockers).toContain("오너 수락으로 통과");

			const card = buildLaneOutcomeCard(closed, { kind: "ask", ownerUserId: OWNER, skipped: blockers });
			expect(card.text).toContain("⚠️ 오너 수락으로 닫힌 레인입니다(실패한 검사를 오너가 수락).");
			expect(card.text).toContain("오너 수락으로 통과");
			expect(sha.length).toBeGreaterThan(0);
			h.close();
		});

		test("status line shows '닫아' hint only on not-done lanes with failed checks, not on working or non-check not-done", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);

			const working = await startHere(h, repo, "working-hint");
			await h.manager.tick();
			expect(updatesOf(h, working.meta.statusTs ?? "")).toEqual([]);
			expect(requireLane(h, working.name).meta.renderedStatus).not.toContain("닫아");

			// not-done without failed checks (HEAD mismatch): no hint
			const noFail = await startHere(h, repo, "nofail-hint");
			const first = commitIn(noFail.cwd, "a.txt");
			commitIn(noFail.cwd, "b.txt");
			await h.manager.claimDone(noFail.originKey, { repo: noFail.cwd, commit: first, summary: "mismatch" });
			await h.settle();
			expect(requireLane(h, noFail.name).status).toBe("not-done");
			expect(updatesOf(h, noFail.meta.statusTs ?? "").at(-1)).not.toContain("닫아");

			// not-done with failed check: hint appears in status line immediately
			const { lane: failedLane } = await notDoneWithFailedCheck(h, repo);
			const lastStatus = updatesOf(h, failedLane.meta.statusTs ?? "").at(-1) ?? "";
			expect(lastStatus).toContain(' · 계획대로 보류한 검사면 "닫아"');
			expect(requireLane(h, failedLane.name).meta.renderedStatus).toContain(' · 계획대로 보류한 검사면 "닫아"');

			h.close();
		});

		test("existing done-claimed #close behavior and '검증 통과' reply remain unchanged", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const started = await startHere(h, repo, "normal-close");
			const sha = commitIn(started.cwd, "a.txt");
			const reply = await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: "HEAD",
				summary: "a.txt 추가",
			});
			await h.settle();
			expect(reply.startsWith(`검증 통과: 커밋 ${sha}.`)).toBe(true);
			const closed = requireLane(h, started.name);
			expect(closed.status).toBe("closed");
			expect(closed.meta.land?.autoLandHeld).toBeUndefined();
			h.close();
		});
	});

	describe("daemon thread '닫아' routing (AC-3)", () => {
		test("not-done lane thread '닫아' is settled by core (op_ref lane:) without reaching omp; working lane thread '닫아' goes to omp", async () => {
			const repo = makeRepo(repos);
			const transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			const sessions = new FakeSessionStore();
			const drivers = new Map<string, FakeOmpDriver>();
			const clock = { now: () => Date.now() };
			const logs: string[] = [];
			const daemon = testDaemon({
				config: {
					...home.config,
					channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
				},
				channels: [discordBinding(transport)],
				log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions });
					drivers.set(origin, driver);
					return driver;
				},
			});
			daemons.push(daemon);
			await daemon.start();

			const sendThread = (content: string, id: string, rootId: string) =>
				transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });

			// 1. working lane: '닫아' goes to lane omp session
			await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: work-lane @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:") && text.includes("work-lane"), 1, 1500);
			const workRootId = transport.posts((text) => text === "🔄 work-lane")[0]?.id ?? "";
			await sendThread("닫아", "7100000000000000100", workRootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO 닫아"), 1, 1500);
			const workPrompts = drivers.get("jabbu/work/work-lane")?.calls.filter((c) => c.startsWith("prompt:")) ?? [];
			expect(workPrompts.some((call) => call === "prompt:닫아")).toBe(true);
			expect(daemon.store.getLane("work-lane")?.status).toBe("working");

			// 2. not-done lane with failed check: '닫아' settles by core (op_ref lane:), never reaches omp
			const acceptTool = daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((tool) => tool.name === "jabbu_work_start");
			const signal = new AbortController().signal;
			const startedText = await acceptTool?.execute(
				{ title: "accept-lane", cwd: repo, acceptance: [CHECK_A, CHECK_B] },
				{ signal },
			);
			expect(startedText).toContain("accept-lane");
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:") && text.includes("accept-lane"), 1, 1500);
			const acceptLane = daemon.store.getLane("accept-lane");
			const acceptRootId = acceptLane?.threadRef.slice(acceptLane.threadRef.indexOf(":") + 1) ?? "";
			const sha = commitIn(acceptLane?.cwd ?? "", "a.txt");
			const claimTool = daemon.hostToolsFor("jabbu/work/accept-lane").find((tool) => tool.name === "jabbu_claim_done");
			const claimResult = await claimTool?.execute(
				{ repo: acceptLane?.cwd ?? "", commit: "HEAD", summary: "a.txt만 추가" },
				{ signal },
			);
			expect(claimResult).toContain("[not-done]");
			expect(daemon.store.getLane("accept-lane")?.status).toBe("not-done");
			// Wait for the core's not-done steer turn to finish before the owner sends '닫아'.
			await transport.waitForPosts(
				(text) => text.startsWith("ECHO [jabbu] 완료 주장이 검증을 통과하지 못했습니다"),
				1,
				1500,
			);

			const promptsBefore =
				drivers.get("jabbu/work/accept-lane")?.calls.filter((c) => c.startsWith("prompt:") && c === "prompt:닫아") ??
				[];
			expect(promptsBefore).toHaveLength(0);

			await sendThread("닫아", "7100000000000000200", acceptRootId);
			await transport.waitForPosts((text) => text.startsWith("오너 수락으로 닫았습니다"), 1, 1500);

			const inbound = daemon.store.getInbound(`${CHANNEL}:7100000000000000200`);
			expect(inbound?.originKey).toBe("jabbu/work/accept-lane");
			expect(inbound?.state).toBe("answered");
			expect(inbound?.opRef).toBe(`lane:${CHANNEL}:7100000000000000200`);

			const promptsAfter =
				drivers.get("jabbu/work/accept-lane")?.calls.filter((c) => c.startsWith("prompt:") && c.includes("닫아")) ?? [];
			expect(promptsAfter).toHaveLength(0);

			const closed = daemon.store.getLane("accept-lane");
			expect(closed?.status).toBe("closed");
			expect(closed?.meta.sha).toBe(sha);
			expect(closed?.meta.land?.autoLandHeld).toBe(OWNER_ACCEPTED);
			await transport.waitForPosts((text) => text.startsWith("🔍 머지 대기"), 1, 1500);
		});
	});
});

describe("lane-pr-title-cut", () => {
	const git = async () => ({ code: 1, stdout: "", stderr: "" });
	const titleOf = async (title: string): Promise<string> => {
		const resolved = await resolveExternalPr(
			{ repo: "o/r" },
			{ repoDir: "/tmp/none", baseBranch: "main", title, laneId: "lane-1" },
			git as never,
		);
		if (!resolved.ok) throw new Error(resolved.problem);
		return resolved.value.title;
	};

	describe("resolveExternalPr default title cut", () => {
		test("a short title is kept whole", async () => {
			expect(await titleOf("Fix 1A")).toBe("Fix 1A");
		});

		for (const last of ["A", "Z", "9", "b", "d", "f", "u", "x"]) {
			test(`a title cut at the limit keeps its last char ${last}`, async () => {
				const title = `${"a".repeat(199)}${last}tail`;
				expect(await titleOf(title)).toBe(`${"a".repeat(199)}${last}`);
			});
		}

		test("a surrogate pair split by the limit drops the lone high surrogate", async () => {
			const out = await titleOf(`${"a".repeat(199)}😀tail`);
			expect(out).toBe("a".repeat(199));
			expect(out.isWellFormed()).toBe(true);
		});

		test("a surrogate pair that fits is kept", async () => {
			const out = await titleOf(`${"a".repeat(198)}😀tail`);
			expect(out).toBe(`${"a".repeat(198)}😀`);
		});
	});
});
