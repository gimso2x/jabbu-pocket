import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LanePrLand } from "../src/lane-meta-deps";
import { openPrLanding, pollPrLanding } from "../src/lanes/pr-land";
import { CHANNEL } from "./helpers/bot-home";
import { git } from "./helpers/git-fixtures";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

describe("lane-pr-land", () => {
	const {
		SLUG,
		PLANTED,
		CHECK_A,
		home,
		tempDir,
		headOf,
		commitIn,
		fixture,
		prHarness,
		requireLane,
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
	} = usePrLandWorld();

	describe("AC-3 게이트: push·gh 호출 0회로 blocked", () => {
		test("AC-3 meta.checks.head가 claim과 다르면 blocked", async () => {
			const { fx, h, lane } = await closed();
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
			const { fx, h, lane } = await closed();
			writeFileSync(join(lane.cwd, "wip.txt"), "wip\n");
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("미커밋 변경");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			h.close();
		});

		test("AC-3 누출 검사에 걸리면 blocked: 일치한 글자는 어디에도 없다", async () => {
			const { fx, h, lane } = await started();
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
			const input = stubInput(dir, { sha, checksHead: undefined });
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

		test("AC-3 앞선 base와 충돌하면 충돌 파일을 적어 레인으로 되돌린다(`git merge`로 합치라고, rebase·force push 금지): push·gh 0회", async () => {
			const { fx, h, lane } = await closed();
			commitIn(fx.repo, ["a.txt"], "theirs\n");
			git(fx.repo, "push", "-q", "origin", "main");
			await land(h, lane.name);
			expect(requireLane(h, lane.name).status).toBe("working");
			expect(pushes(fx)).toHaveLength(0);
			expect(ghCalls(fx)).toHaveLength(0);
			const prompts =
				h.drivers.get(lane.originKey)?.calls.filter((call) => call.includes("git merge origin/main")) ?? [];
			expect(prompts.length).toBeGreaterThan(0);
			expect(prompts[0]).toContain("충돌: a.txt");
			expect(landOf(h, lane.name)?.prLand?.step).toBeUndefined();
			h.close();
		});

		test("base가 앞서 있어도 누출 검사는 레인 커밋 전부를 본다: 레인 것은 막고, base가 새로 받은 것은 레인 탓으로 보지 않는다", async () => {
			const { fx, h, lane } = await started();
			commitIn(lane.cwd, ["mid.txt"], `${PLANTED}\n`);
			commitIn(lane.cwd, ["mid.txt"], "clean\n");
			await lane.claim(["a.txt"]);
			commitIn(fx.repo, ["theirs.txt"], `${PLANTED}\n`);
			git(fx.repo, "push", "-q", "origin", "main");
			await land(h, lane.name);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("누출 검사 실패 1건: mid.txt:1 (denylist)");
			expect(pushes(fx)).toHaveLength(0);
			h.close();
		});

		// git answers 1 both for a conflict (with the tree it wrote) and for a commit it cannot merge (with no tree).
		test.each([1, 128, 129])(
			"merge-tree가 트리 없이 %i로 끝나면 충돌이 아니라 오류다: 저장도 push도 없다",
			async (code) => {
				const sha = "b".repeat(40);
				const input = stubInput(tempDir("jabbu-pr-land-mergetree-"), { sha });
				const calls: string[][] = [];
				const deps = stubDeps({
					git: async (argv) => {
						if (argv.includes("--is-ancestor")) return { code: 1, stdout: "", stderr: "" };
						if (argv.includes("merge-tree")) return { code, stdout: "", stderr: "not something we can merge" };
						return { code: 0, stdout: argv.includes("rev-parse") ? `${"c".repeat(40)}\n` : "", stderr: "" };
					},
					toolsGit: async (argv) => {
						calls.push(argv);
						return { code: 0, stdout: "", stderr: "" };
					},
					gh: async () => ({ code: 1, stdout: "", stderr: "unexpected gh" }),
					save: () => {
						throw new Error("nothing may be saved");
					},
				});
				await expect(openPrLanding(input, deps)).rejects.toThrow("git merge-tree 실패: not something we can merge");
				expect(calls.some((argv) => argv.includes("push"))).toBe(false);
			},
		);
	});

	describe("뒤처진 채 올린 PR", () => {
		/** `main` moves on without touching what the lane changed; the landing is then asked for. */
		const behind = async (files: string[], content?: string) => {
			const { fx, h, lane } = await closed();
			const base = commitIn(fx.repo, files, content);
			git(fx.repo, "push", "-q", "origin", "main");
			await land(h, lane.name);
			return { fx, h, lane, base };
		};

		test("base가 앞서 있어도 충돌이 없으면 돌려보내지 않고 claim 커밋 그대로 PR을 올리고, CI가 초록이면 머지·정리까지 간다", async () => {
			const { fx, h, lane, base } = await behind(["elsewhere.txt"]);
			expect(requireLane(h, lane.name).history.some((entry) => entry.event === "pr_land_rework")).toBe(false);
			expect(landOf(h, lane.name)).toMatchObject({
				state: "pr-open",
				prLand: { step: "pr-created", pushedSha: lane.sha, behindBase: base },
			});
			expect(headOf(fx.bare, `refs/heads/${lane.branch}`)).toBe(lane.sha);
			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(existsSync(lane.cwd)).toBe(false);
			expect(headOf(fx.repo, "main")).toBe(headOf(fx.bare, "main"));
			for (const file of ["a.txt", "elsewhere.txt"]) expect(git(fx.repo, "show", `main:${file}`)).toBe(file);
			h.close();
		});

		test("필수 검사는 합친 ci.yml에서 읽는다: base가 새로 더한 job이 초록일 때까지 머지하지 않는다", async () => {
			const { fx, h, lane } = await closed();
			mkdirSync(join(fx.repo, ".github/workflows"), { recursive: true });
			commitIn(fx.repo, [".github/workflows/ci.yml"], "jobs:\n  test: {}\n  added: {}\n");
			git(fx.repo, "push", "-q", "origin", "main");
			await land(h, lane.name);
			fx.fake.setCi(lane.sha, "success", ["test"]);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
			fx.fake.setCi(lane.sha, "success", ["test", "added"]);
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			h.close();
		});
	});

	describe("AC-6 PR 생성", () => {
		test("AC-6 origin에 레인 브랜치를 force 없이 push하고, 본문은 임시 파일로 넘기고, 끝나면 그 디렉터리가 없다", async () => {
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await closed();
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
			const input = stubInput(dir, { sha, checksHead: undefined });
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
			const { fx, h, lane } = await closed();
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
			const input = stubInput(dir, { sha, checksHead: undefined });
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened({ ciGraceMs: 10 * 60_000 });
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
			const { fx, h, lane } = await opened({ ciTimeoutMs: 3 * 60_000 });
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
			const { fx, h, lane } = await opened({ ciGraceMs: 10 * 60_000 });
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
			const { fx, h, lane } = await opened({ requiredChecks: ["test", "e2e"] });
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
			const { fx, h, lane } = await opened();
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
							: checksReply(sha, [run(7, "test", "in_progress", null, sha)]);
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
			const pendingRun = checksReply(sha, [run(7, "test", "in_progress", null, sha)]);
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
						return checksReply(sha, [
							run(1, "test (ubuntu-latest)", "completed", "success", sha, "https://x/1"),
							run(2, "test (windows-latest)", "completed", "success", sha, "https://x/2"),
							run(3, "lint", "completed", "success", sha, "https://x/3"),
						]);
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
			const { fx, h, lane } = await opened();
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
});
