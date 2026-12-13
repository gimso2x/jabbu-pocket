import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { GATE_STALE_REASON } from "../src/tasks/gate";
import type { TaskLandOutcome } from "../src/tasks/land";
import { landKindOf, repoMatchesTask } from "../src/tasks/land-remote";
import { GATE_RUNNING_LINE, taskLandNote } from "../src/tasks/notify";
import { REVIEW_REALERT_MS } from "../src/tasks/sweeper";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { git as gitFixture } from "./helpers/git-fixtures";
import {
	BAND_POLICY,
	header,
	MIN,
	PASSED,
	POLICY,
	type Post,
	posts,
	type Rig,
	reachedJudgement,
	rig,
	T0,
	tempDir,
	textOf,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: [TASK] PR 착지의 카드(AC-18)와 레코드 상태(AC-20)", () => {
	const URL = "https://github.com/acme/widgets/pull/7";
	const PR_OPEN: TaskLandOutcome = { state: "pr-open", url: URL };
	const REWORK: TaskLandOutcome = { state: "rework", reason: "CI 실패: test" };
	const hasButton = (post: Post | undefined): boolean => JSON.stringify(post?.components ?? []).includes("custom_id");
	const everyText = (post: Post | undefined): string => `${textOf(post)}\n${JSON.stringify(post?.embeds ?? [])}`;

	function autoRig(landed: TaskLandOutcome) {
		const calls = { autoLand: 0 };
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLand: async () => {
				calls.autoLand += 1;
				return landed;
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, calls };
	}

	test("AC-18 taskLandNote는 pr-open·rework를 포함한 모든 결과 상태에 문구를 돌려주고, pr 상태 문구는 ff 머지·push origin을 말하지 않는다", () => {
		const outcomes: TaskLandOutcome[] = [
			{ state: "landed", baseBranch: "main", sha: "a".repeat(40), pushed: "origin/main", notes: [] },
			{ state: "merged-not-pushed", baseBranch: "main", sha: "a".repeat(40), reason: "거부", notes: [] },
			{ state: "handoff", reason: "worktree 없음" },
			{ state: "blocked", reason: "누출 검사 실패" },
			{ state: "in_flight" },
			{ state: "not_accepted" },
			{ state: "gating" },
			{ state: "held", reasons: ["동결 중"] },
			PR_OPEN,
			REWORK,
		];
		for (const outcome of outcomes) {
			expect(taskLandNote(outcome).trim().length).toBeGreaterThan(0);
		}
		expect(taskLandNote(PR_OPEN)).toContain(URL);
		expect(taskLandNote(REWORK)).toContain("CI 실패: test");
		for (const outcome of [PR_OPEN, REWORK]) {
			expect(taskLandNote(outcome)).not.toMatch(/ff merge|ff 머지|push origin/);
		}
	});

	test("AC-18 pr 모드 도달 카드는 ff 머지·push 문구 없이 PR 문구를 쓰고, ff 모드 카드는 그대로다", async () => {
		const pr = rig({ landKind: async () => "pr" });
		pr.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await pr.sweeper.sweep();
		const ff = rig({ landKind: async () => "ff" });
		ff.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await ff.sweeper.sweep();
		expect(posts(pr)).toHaveLength(1);
		expect(everyText(posts(pr)[0])).not.toMatch(/ff merge|ff 머지|push|close→merge/);
		expect(everyText(posts(pr)[0])).toContain("PR");
		expect(hasButton(posts(pr)[0])).toBe(true);
		expect(everyText(posts(ff)[0])).toContain("ff merge");
		expect(everyText(posts(ff)[0])).toContain("push");
	});

	test("AC-18 pr-open: 자동 머지 카드(🔄 자동 머지 · PR 열림) 한 번, 버튼·질문 없음, 다음 틱은 카드를 더 올리지 않는다", async () => {
		const { r, calls } = autoRig(PR_OPEN);
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(header(card)).toBe("🔄 자동 머지 · PR 열림 · 로그 회전");
		expect(hasButton(card)).toBe(false);
		expect(everyText(card)).toContain(URL);
		expect(everyText(card)).not.toContain("*질문*");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 rework: 스위퍼 #reachedNotice는 스레드에 카드를 올리지 않는다(워커 반송은 코어가 알린다)", async () => {
		const { r, calls } = autoRig(REWORK);
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("auto-merge rework");
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(0);
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(0);
	});

	test("AC-18 게이트 ended rework: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 반송 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [], landed: REWORK }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		// The running card is the only post; its button is gone and the running line is the rework line.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(taskLandNote(REWORK));
		expect(JSON.stringify(edit.embeds)).not.toContain("자동 머지 완료");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 게이트 ended stopped: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 중단 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [GATE_STALE_REASON] }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		// The running card is the only post; its button is gone and the running line is the stop reason.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(GATE_STALE_REASON);
		expect(JSON.stringify(edit.embeds)).not.toContain(GATE_RUNNING_LINE);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	const OTHER_STATES = ["blocked", "held", "rework"] as const;
	const SHA = "a".repeat(40);

	/** A review task of `rig` whose `land_json` is `state`; returns the sweep's PR poll calls. */
	function landed(
		state: "active" | "blocked" | "held" | "rework",
		over: Parameters<typeof rig>[1] = {},
		deps: Parameters<typeof rig>[0] = {},
	) {
		const polls: string[] = [];
		const gates = { pending: 0, autoLand: 0 };
		const r = rig(
			{
				pollTaskPrLand: async (row) => {
					polls.push(row.taskId);
				},
				gatePending: async () => {
					gates.pending += 1;
					return true;
				},
				autoLand: async () => {
					gates.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
				...deps,
			},
			over,
		);
		r.ledger.transition(r.row.taskId, "review", "bot", "outcome reached AC 2/2");
		r.ledger.setLand(r.row.taskId, {
			mode: "pr",
			state,
			requestedBy: "auto",
			sha: SHA,
			baseBranch: "main",
			prLand: { branch: r.row.branch, step: "pr-created", number: 7, url: URL, slug: "acme/widgets", pushedSha: SHA },
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, polls, gates };
	}

	const reAlerts = (r: Rig) => posts(r).filter((post) => textOf(post).includes("리뷰 대기"));

	test.each(OTHER_STATES)(
		"AC-20 레코드 상태 %s: 스위퍼는 폴링하지 않고 24시간 재알림은 평소대로 나간다",
		async (state) => {
			const { r, polls } = landed(state);
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(0);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toEqual(["review re-alert"]);
			expect(reAlerts(r)).toHaveLength(1);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 6 * MIN;
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(1);
			expect(r.ledger.require(r.row.taskId).land?.state).toBe(state);
		},
	);

	test("AC-20 레코드 상태 active: 재알림 없이 틱마다 poll만 부른다", async () => {
		const { r, polls } = landed("active");
		await r.sweeper.sweep();
		const [result] = await r.sweep({ at: T0 + REVIEW_REALERT_MS + 3 * MIN });
		expect(result).toMatchObject({ actions: ["pr land poll"], summary: "PR 반영 진행 중" });
		r.clock.ms = T0 + 3 * REVIEW_REALERT_MS;
		await r.sweeper.sweep();
		expect(polls).toEqual([r.row.taskId, r.row.taskId, r.row.taskId]);
		expect(posts(r)).toHaveLength(0);
	});

	test.each(["active", ...OTHER_STATES] as const)(
		"AC-20 레코드 상태 %s: land가 있는 로컬 L3(확신도 밴드) TASK는 gatePending이 참이어도 게이트를 다시 띄우지 않는다",
		async (state) => {
			const { r, gates, polls } = landed(
				state,
				{ risk: "L3" },
				{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
			);
			await r.sweeper.sweep();
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			await r.sweeper.sweep();
			expect(gates).toEqual({ pending: 0, autoLand: 0 });
			// `active` only has the PR read (once per tick); the other states are left alone.
			expect(polls).toHaveLength(state === "active" ? 2 : 0);
			expect(r.evaluations.count).toBe(0);
		},
	);

	test("AC-20 레코드 상태 없음(land null): 같은 L3 TASK는 게이트 재개를 평소대로 묻는다(위 시험의 대조)", async () => {
		const { r, gates } = landed(
			"active",
			{ risk: "L3" },
			{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
		);
		r.ledger.setLand(r.row.taskId, null);
		await r.sweeper.sweep();
		expect(gates.pending).toBe(1);
		expect(gates.autoLand).toBe(1);
	});
});

describe("TaskSweeper: 원격 pr TASK의 repoMatched(AC-11f)", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function repoDir(): string {
		const repo = tempDir("jabbu-remote-pr-");
		roots.push(repo);
		gitFixture(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "README.md"), "hello\n");
		gitFixture(repo, "add", "README.md");
		gitFixture(repo, "commit", "-q", "-m", "init");
		return repo;
	}

	/** The sweeper's own `landKind`/`repoMatches` (the daemon's functions) over a config naming the task's repository `/r/repo` on `wsl` (`remotes`, or `dispatchHosts.repos` alone). */
	function remoteRig(
		mode: "pr" | "ff",
		localRepo: string,
		repos: string[],
		task: Parameters<typeof rig>[1] = {},
		band = false,
		mapping: "remotes" | "repos" | "reposOnly" | "none" = "remotes",
	) {
		const useRepos = mapping === "repos" || mapping === "reposOnly";
		const landEntry = mapping === "remotes" ? { mode, remotes: { wsl: "/r/repo" } } : { mode };
		const config = {
			dispatchHosts: {
				wsl: { ssh: "wsl-ssh", workDir: "/w", ...(useRepos ? { repos: { [localRepo]: "/r/repo" } } : {}) },
			},
			...(mapping === "reposOnly" ? {} : { lanes: { land: { [localRepo]: landEntry } } }),
		};
		const landed = { autoLand: 0 };
		const r = rig(
			{
				autoLandPolicy: (): AutoLandPolicy => ({
					repos,
					maxRisk: "L2",
					...(band
						? { review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } } }
						: {}),
				}),
				landKind: (row) => landKindOf(config, row),
				repoMatches: (row, list) => repoMatchesTask(config, row, list),
				autoLand: async () => {
					landed.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
			},
			{ host: "wsl", ...task },
		);
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, landed };
	}

	const everything = (r: Rig): string => JSON.stringify(posts(r));

	test("원격 pr: repos 안의 localRepo면 스위퍼 카드에 '저장소가 taskAutoLand.repos 밖'도 '원격 호스트'도 없고 autoLand가 불린다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: repos 밖의 localRepo면 스위퍼 카드가 '저장소가 taskAutoLand.repos 밖'으로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const other = repoDir();
		const { r, landed } = remoteRig("pr", local, [other]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: 비교 대상은 원격 경로(/r/repo)가 아니라 localRepo다 — 원격 경로가 repos에 있어도 localRepo가 밖이면 막힌다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, ["/r/repo"]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 ff: repos 안의 localRepo면 '원격 호스트' 사유 없이 autoLand가 불린다(AC-2)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 ff: dispatchHosts.repos만 있는 매핑(remotes 없음)도 '원격 호스트' 없이 autoLand가 불린다(AC-1)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local], {}, false, "repos");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 ff: localRepo가 repos 밖이면 '저장소가 taskAutoLand.repos 밖'으로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const other = repoDir();
		const { r, landed } = remoteRig("ff", local, [other]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr 밴드(L3): 확신도 밴드 위험이면 repos 안·pr 모드여도 스위퍼 카드는 '원격 호스트' 사유로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local], { risk: "L3" }, true);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(posts(r)).toHaveLength(1);
	});

	test("원격 ff: lanes.land 없이 dispatchHosts.repos만 매핑돼도 autoLand가 불린다(AC-2)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local], {}, false, "reposOnly");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 미매핑 거부: remotes·repos 모두 없는 원격 TASK는 '원격 호스트' 사유로 거부하고 autoLand는 0회", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local], {}, false, "none");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
	});
});
