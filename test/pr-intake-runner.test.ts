import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prIntakeCommand } from "../src/cli/pr-intake";
import { type PrDetail, type PrIntakePolicy, type PrIntakePorts, runIntakeSweep } from "../src/pr/intake-runner";
import type { PrIntakeRecord } from "../src/pr/intake-state";

// PR 인테이크 스윕 러너의 테스트(UP-07). GitHub 포트를 기록하는 fake로 갈아 끼워 포트 호출 순서·횟수까지 단정한다.

const NOW = "2026-12-07T00:00:00.000Z";

/** listPrs가 돌려줄 후보와 getPrDetail의 응답. detailAfterFix가 있으면 pushFix 뒤부터 그쪽을 돌려준다. */
interface FakeCandidate {
	pr: number;
	title: string;
	headSha: string;
	checksState: "pass" | "pending" | "fail";
	isDraft?: boolean;
	detail: PrDetail;
	detailAfterFix?: PrDetail;
}

/** 나머지 칸이 전부 건강한 detail. 검사마다 필요한 칸만 바꿔 쓴다. */
const detailOf = (pr: number, over: Partial<PrDetail> = {}): PrDetail => ({
	pr,
	headSha: `sha-${pr}`,
	mergeable: true,
	mergeUnknown: false,
	checksPass: true,
	unresolvedReviews: 0,
	reviewCursor: "",
	reviewText: "",
	...over,
});

/** 기본 정책(autoMerge). 검사마다 필요한 칸만 바꿔 쓴다. */
const policy = (over: Partial<PrIntakePolicy> = {}): PrIntakePolicy => ({ autoMerge: true, ...over });

/** 후보 목록과 시작 레코드로 스윕용 fake 포트를 만든다. 모든 호출은 calls에 순서대로 남긴다. */
function makePorts(specs: FakeCandidate[], records: PrIntakeRecord[] = [], canPushFix = true) {
	const calls: string[] = [];
	const comments: { pr: number; text: string }[] = [];
	const saved: PrIntakeRecord[][] = [];
	const fixedPrs = new Set<number>();
	let store = records;
	const ports: PrIntakePorts = {
		now: () => NOW,
		listPrs: () => {
			calls.push("list");
			return Promise.resolve(
				specs.map((s) => ({
					pr: s.pr,
					title: s.title,
					isDraft: s.isDraft ?? false,
					labels: [],
					checksState: s.checksState,
					headSha: s.headSha,
				})),
			);
		},
		getPrDetail: (pr) => {
			calls.push(`detail:${pr}`);
			const spec = specs.find((s) => s.pr === pr);
			if (spec === undefined) throw new Error(`fake ports에 없는 pr: ${pr}`);
			return Promise.resolve(fixedPrs.has(pr) && spec.detailAfterFix !== undefined ? spec.detailAfterFix : spec.detail);
		},
		postComment: (pr, text) => {
			calls.push(`comment:${pr}`);
			comments.push({ pr, text });
			return Promise.resolve();
		},
		canPushFix,
		pushFix: (pr) => {
			calls.push(`fix:${pr}`);
			fixedPrs.add(pr);
			return Promise.resolve({ headSha: `sha-${pr}-fix` });
		},
		mergePr: (pr) => {
			calls.push(`merge:${pr}`);
			return Promise.resolve();
		},
		loadRecords: () => {
			calls.push("load");
			return Promise.resolve(store);
		},
		saveRecords: (next) => {
			calls.push("save");
			saved.push([...next]);
			store = [...next];
			return Promise.resolve();
		},
	};
	return { ports, calls, comments, saved };
}

/** calls에서 수정을 가하는 포트 호출이 전혀 없다고 단정한다. */
function expectNoMutation(calls: string[], pr: number): void {
	for (const marker of [`comment:${pr}`, `fix:${pr}`, `merge:${pr}`, "save"]) {
		expect(calls).not.toContain(marker);
	}
}

describe("정상 리뷰→머지", () => {
	it("리뷰 없는 깨끗한 PR을 검토해 바로 머지한다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.pr).toBe(7);
		expect(outcome?.title).toBe("깨끗한 PR");
		expect(outcome?.action).toBe("merged");
		expect(outcome?.state).toBe("merged");
		expect(outcome?.reason).toBe("리뷰 통과");
		expect(result.merged).toBe(1);
		expect(result.reviewed).toBe(1);
		expect(calls).toContain("merge:7");
	});
});

describe("리뷰 지적→수정→재리뷰→머지", () => {
	it("지적을 한 줄로 세탁해 코멘트하고 수정을 밀어 재리뷰 통과로 머지한다", async () => {
		const { ports, calls, comments } = makePorts([
			{
				pr: 7,
				title: "지적 있는 PR",
				headSha: "sha-7",
				checksState: "pass",
				detail: detailOf(7, { unresolvedReviews: 2, reviewCursor: "c9", reviewText: "첫 줄 지적\n둘째 줄 지적" }),
				// 실제 GitHub에서는 수정 푸시·스레드 해소가 새 코멘트를 만들지 않으므로 커서는 c9에 머문다.
				detailAfterFix: detailOf(7, { headSha: "sha-7b", reviewCursor: "c9" }),
			},
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("merged");
		expect(outcome?.reason).toBe("수정 후 재리뷰 통과");
		expect(result.fixed).toBe(1);
		expect(result.merged).toBe(1);
		const commentAt = calls.indexOf("comment:7");
		const fixAt = calls.indexOf("fix:7");
		const mergeAt = calls.indexOf("merge:7");
		expect(commentAt >= 0 && fixAt >= 0 && mergeAt >= 0).toBe(true);
		expect(commentAt).toBeLessThan(fixAt);
		expect(fixAt).toBeLessThan(mergeAt);
		const text = comments[0]?.text ?? "";
		expect(text).toContain("<<<quoted-");
		// reviewText의 개행은 세탁 경로에서 1줄로 압축돼 울타리 안에 들어간다.
		expect(text).toContain("첫 줄 지적 둘째 줄 지적");
	});
});

describe("수정 상한 초과", () => {
	it("fixRounds가 기본 상한에 닿은 fixing 레코드는 재개 뒤 review_fail에서 fix·merge 없이 blocked로 정지한다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "고치는 중",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c1", reviewText: "아직 미해결" }),
				},
			],
			[
				{
					pr: 7,
					state: "fixing",
					fixRounds: 2,
					headSha: "sha-base",
					reviewCursor: "c-base",
					reason: "",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		// 재개가 outcome 하나를 먼저 내고, 이어지는 게이트 판정이 두 번째 outcome으로 나온다.
		expect(result.results[0]?.action).toBe("resumed");
		const outcome = result.results[1];
		expect(outcome?.action).toBe("fix-blocked");
		expect(outcome?.state).toBe("blocked");
		expect(result.fixed).toBe(0);
		expect(calls).not.toContain("comment:7");
		expect(calls).not.toContain("fix:7");
		expect(calls).not.toContain("merge:7");
	});
});

describe("fixing 재개", () => {
	it("fixing 레코드는 우리가 밀었던 같은 head가 돌아오면 fix_pushed로 재개해 같은 스윕에서 merged까지 간다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "수정 밀었던 PR",
					headSha: "sha-7b",
					checksState: "pass",
					// 실제 GitHub에서는 수정 푸시가 새 코멘트를 만들지 않으므로 커서는 c1에 머문다.
					detail: detailOf(7, { headSha: "sha-7b", reviewCursor: "c1" }),
				},
			],
			[
				{
					pr: 7,
					state: "fixing",
					fixRounds: 1,
					headSha: "sha-7b",
					reviewCursor: "c1",
					reason: "수정을 밀었다",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		// 재개 outcome(state reviewing)에 이어 같은 스윕의 머지 판정이 두 번째 outcome으로 나온다.
		expect(result.results[0]?.action).toBe("resumed");
		expect(result.results[0]?.state).toBe("reviewing");
		expect(result.results[1]?.action).toBe("merged");
		expect(result.results[1]?.state).toBe("merged");
		expect(result.merged).toBe(1);
		expect(result.fixed).toBe(0);
		expect(calls).toContain("merge:7");
		expect(calls).not.toContain("fix:7");
	});
});

describe("reviewing·ready_to_merge 재진입", () => {
	it("reviewing 레코드는 다음 스윕에 다시 평가돼 해소된 리뷰를 머지까지 진행한다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "해소된 PR",
					headSha: "sha-7",
					checksState: "pass",
					// 스레드 해소는 커서를 바꾸지 않으므로 c1 그대로, 미해결만 0이 됐다.
					detail: detailOf(7, { reviewCursor: "c1" }),
				},
			],
			[
				{
					pr: 7,
					state: "reviewing",
					fixRounds: 1,
					headSha: "sha-7",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(result.results[0]?.action).toBe("merged");
		expect(result.results[0]?.state).toBe("merged");
		expect(result.merged).toBe(1);
		expect(calls).toContain("merge:7");
		expect(calls).not.toContain("fix:7");
	});

	it("ready_to_merge 레코드는 다음 스윕에 머지를 다시 시도한다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "머지 대기 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { reviewCursor: "c1" }),
				},
			],
			[
				{
					pr: 7,
					state: "ready_to_merge",
					fixRounds: 1,
					headSha: "sha-7",
					reviewCursor: "c1",
					unresolvedReviews: 0,
					reason: "",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(result.results[0]?.action).toBe("merged");
		expect(result.results[0]?.state).toBe("merged");
		expect(calls).toContain("merge:7");
	});

	it("reviewing 재진입에서 같은 커서·줄어든 미해결 수는 진전이므로 review_fail이 duplicate이 아니다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "일부 해소된 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c1", reviewText: "남은 지적" }),
				},
			],
			[
				{
					pr: 7,
					state: "reviewing",
					fixRounds: 1,
					headSha: "sha-7",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(result.results[0]?.action).toBe("fixing");
		expect(result.results[0]?.state).toBe("reviewing");
		expect(calls).toContain("fix:7");
		expect(calls).not.toContain("merge:7");
	});

	it("ready_to_merge 재진입에서 새 미해결 리뷰가 오면 review_fail로 fixing에 되돌린다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "새 지적이 달린 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c2", reviewText: "새 지적" }),
				},
			],
			[
				{
					pr: 7,
					state: "ready_to_merge",
					fixRounds: 1,
					headSha: "sha-7",
					reviewCursor: "c1",
					unresolvedReviews: 0,
					reason: "",
					updatedAt: NOW,
				},
			],
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(result.results[0]?.action).toBe("fixing");
		expect(result.results[0]?.state).toBe("reviewing");
		expect(calls).toContain("fix:7");
		expect(calls).not.toContain("merge:7");
	});
});

describe("선별 단계 차단", () => {
	it("draft는 detail도 merge도 없이 skipped로 건너뛴다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 4, title: "드래프트 PR", headSha: "sha-4", checksState: "pass", isDraft: true, detail: detailOf(4) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("skipped");
		expect(outcome?.reason).toBe("draft");
		expect(calls).not.toContain("detail:4");
		expect(calls).not.toContain("merge:4");
	});

	it("CI가 pending이면 checks-pending으로 건너뛴다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "CI 도는 PR", headSha: "sha-7", checksState: "pending", detail: detailOf(7) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("skipped");
		expect(outcome?.reason).toBe("checks-pending");
		expect(calls).not.toContain("merge:7");
	});

	it("CI 실패는 blocked로 정지하고 mergePr을 부르지 않는다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "CI 깨진 PR", headSha: "sha-7", checksState: "fail", detail: detailOf(7, { checksPass: false }) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.state).toBe("blocked");
		expect(calls).not.toContain("merge:7");
	});
});

describe("머지 가능성 UNKNOWN", () => {
	it("UNKNOWN이면 전이 없이 skipped로 건너뛰고 다음 스윕에서 다시 본다", async () => {
		const { ports, calls, saved } = makePorts([
			{
				pr: 7,
				title: "계산 중인 PR",
				headSha: "sha-7",
				checksState: "pass",
				detail: detailOf(7, { mergeable: false, mergeUnknown: true }),
			},
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("skipped");
		expect(outcome?.state).toBe("queued");
		expect(outcome?.reason).toContain("UNKNOWN");
		expect(result.reviewed).toBe(0);
		expect(calls).not.toContain("merge:7");
		expect(saved).toHaveLength(0);
	});
});

describe("기본 포트 수정 불가", () => {
	it("canPushFix가 false면 코멘트도 달지 않고 사유와 함께 blocked로 정지한다", async () => {
		const { ports, calls, saved } = makePorts(
			[
				{
					pr: 7,
					title: "지적 있는 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c1", reviewText: "지적" }),
				},
			],
			[],
			false,
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.state).toBe("blocked");
		expect(outcome?.reason).toContain("기본 포트는 수정 커밋을 만들지 않는다");
		expect(calls).not.toContain("comment:7");
		expect(calls).not.toContain("fix:7");
		expect(calls).not.toContain("merge:7");
		expect(saved[0]?.some((record) => record.state === "blocked")).toBe(true);
	});

	it("dry-run에서도 같은 판정을 미리 보여주고 포트를 하나도 바꾸지 않는다", async () => {
		const { ports, calls } = makePorts(
			[
				{
					pr: 7,
					title: "지적 있는 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c1", reviewText: "지적" }),
				},
			],
			[],
			false,
		);
		const result = await runIntakeSweep(ports, policy(), { dryRun: true });
		expect(result.results[0]?.action).toBe("blocked");
		expectNoMutation(calls, 7);
	});
});

describe("충돌", () => {
	it("mergeable이 false면 conflict로 분류해 blocked로 정지한다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "충돌 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7, { mergeable: false }) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("conflict");
		expect(outcome?.state).toBe("blocked");
		expect(calls).not.toContain("merge:7");
	});
});

describe("autoMerge 끄기", () => {
	it("autoMerge가 없으면 깨끗한 PR도 blocked로 정지하고 mergePr을 부르지 않는다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const result = await runIntakeSweep(ports, policy({ autoMerge: false }), { dryRun: false });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.state).toBe("blocked");
		expect(outcome?.reason).toContain("autoMerge");
		expect(calls).not.toContain("merge:7");
	});
});

describe("중복 처리 방지", () => {
	it("같은 head·커서로 두 번째 스윕을 돌려도 머지는 한 번뿐이다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7, { reviewCursor: "c1" }) },
		]);
		const first = await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(first.results[0]?.action).toBe("merged");

		const second = await runIntakeSweep(ports, policy(), { dryRun: false });
		const again = second.results[0];
		expect(again?.action === "duplicate" || again?.action === "skipped").toBe(true);
		expect(calls.filter((call) => call === "merge:7")).toHaveLength(1);
	});
});

describe("port 오류", () => {
	it("getPrDetail이 실패하면 상태머신을 바꾸지 않고 error로만 기록한다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "고장난 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const broken: PrIntakePorts = { ...ports, getPrDetail: () => Promise.reject(new Error("gh가 죽었다")) };
		const result = await runIntakeSweep(broken, policy(), { dryRun: false });
		expect(result.results[0]?.action).toBe("error");
		expect(result.results[0]?.reason).toContain("gh가 죽었다");
		expect(result.results[0]?.state).toBe("queued");
		expect(result.errors).toBe(1);
		expect(result.blocked).toBe(0);
		expect(calls).not.toContain("save");
	});
});

describe("dry-run", () => {
	it("머지 가능한 PR은 planned-merge로 계획만 남기고 포트를 하나도 바꾸지 않는다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: true });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("planned-merge");
		expect(outcome?.state).toBe("ready_to_merge");
		expectNoMutation(calls, 7);
	});

	it("지적이 있는 PR은 planned-fix로 계획만 남기고 포트를 하나도 바꾸지 않는다", async () => {
		const { ports, calls } = makePorts([
			{
				pr: 7,
				title: "지적 있는 PR",
				headSha: "sha-7",
				checksState: "pass",
				detail: detailOf(7, { unresolvedReviews: 1, reviewCursor: "c1", reviewText: "지적" }),
			},
		]);
		const result = await runIntakeSweep(ports, policy(), { dryRun: true });
		const outcome = result.results[0];
		expect(outcome?.action).toBe("planned-fix");
		expectNoMutation(calls, 7);
	});
});

describe("saveRecords", () => {
	it("실제 모드에서 레코드가 바뀌면 saveRecords를 한 번 부르고 merged 레코드를 넘긴다", async () => {
		const { ports, saved } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		await runIntakeSweep(ports, policy(), { dryRun: false });
		expect(saved).toHaveLength(1);
		expect(saved[0]?.some((record) => record.state === "merged")).toBe(true);
	});
});

describe("maxPrs", () => {
	it("maxPrs를 주면 앞의 2개만 처리한다", async () => {
		const { ports, calls } = makePorts(
			[1, 2, 3].map(
				(pr): FakeCandidate => ({
					pr,
					title: `제목 ${pr}`,
					headSha: `sha-${pr}`,
					checksState: "pass",
					detail: detailOf(pr),
				}),
			),
		);
		const result = await runIntakeSweep(ports, policy({ maxPrs: 2 }), { dryRun: false });
		expect(result.results.filter((outcome) => outcome.action === "merged")).toHaveLength(2);
		expect(calls).toContain("merge:1");
		expect(calls).toContain("merge:2");
		expect(calls).not.toContain("merge:3");
	});
});

describe("pr-intake CLI", () => {
	let home = "";
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-pr-intake-cli-"));
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("--dry-run은 저장 없이 계획을 출력하고 레코드 파일을 만들지 않는다", async () => {
		const { ports, calls } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const out: string[] = [];
		const code = await prIntakeCommand(["--dry-run", "--repo", "owner/repo"], home, {
			ports: () => Promise.resolve(ports),
			stdout: (line) => {
				out.push(line);
			},
		});
		expect(code).toBe(0);
		expect(out.some((line) => line.startsWith("pr-intake pr="))).toBe(true);
		expect(out.some((line) => line.startsWith("pr_intake_done dry_run=1"))).toBe(true);
		expect(calls).not.toContain("save");
		expect(existsSync(join(home, "pr-intake-records.json"))).toBe(false);
	});

	it("--apply는 포트가 주입돼도 saveRecords로 실제 저장한다", async () => {
		const { ports, saved } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const code = await prIntakeCommand(["--apply", "--repo", "owner/repo"], home, {
			ports: () => Promise.resolve(ports),
		});
		expect(code).toBe(0);
		expect(saved).toHaveLength(1);
	});

	it("--apply와 --dry-run이 함께 오면 사용법 오류로 2를 돌려준다", async () => {
		const { ports } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const code = await prIntakeCommand(["--apply", "--dry-run"], home, { ports: () => Promise.resolve(ports) });
		expect(code).toBe(2);
	});

	it("--help는 사용법을 출력하고 0으로 끝난다", async () => {
		const out: string[] = [];
		const code = await prIntakeCommand(["--help"], home, {
			stdout: (line) => {
				out.push(line);
			},
		});
		expect(code).toBe(0);
		expect(out.join("\n")).toContain("pr-intake");
	});

	it("--repo가 없으면 origin에서 가져온 저장소를 stderr에 한 번 알리고 진행한다 (r68 F1)", async () => {
		const { ports } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const errChunks: string[] = [];
		const errWrite = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			errChunks.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		const gitCalls: string[][] = [];
		try {
			const code = await prIntakeCommand(["--dry-run"], home, {
				ports: () => Promise.resolve(ports),
				git: (argv) => {
					gitCalls.push(argv);
					return Promise.resolve({ code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" });
				},
			});
			expect(code).toBe(0);
		} finally {
			process.stderr.write = errWrite;
		}
		expect(gitCalls).toEqual([["remote", "get-url", "origin"]]);
		const err = errChunks.join("");
		expect(err).toContain("pr-intake: --repo가 없어 이 체크아웃의 origin에서 저장소를 가져왔다: owner/repo ");
	});

	it("--repo가 없고 origin이 GitHub 저장소가 아니면 사용법 오류로 2를 돌려준다", async () => {
		const { ports } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const errChunks: string[] = [];
		const errWrite = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			errChunks.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			const code = await prIntakeCommand(["--dry-run"], home, {
				ports: () => Promise.resolve(ports),
				git: () => Promise.resolve({ code: 2, stdout: "", stderr: "error: No such remote 'origin'\n" }),
			});
			expect(code).toBe(2);
		} finally {
			process.stderr.write = errWrite;
		}
		expect(errChunks.join("")).toContain("pr-intake: --repo가 필요하다");
	});

	it("--repo를 주면 origin 경고가 나가지 않는다 (r68 F1)", async () => {
		const { ports } = makePorts([
			{ pr: 7, title: "깨끗한 PR", headSha: "sha-7", checksState: "pass", detail: detailOf(7) },
		]);
		const errChunks: string[] = [];
		const errWrite = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			errChunks.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			const code = await prIntakeCommand(["--dry-run", "--repo", "owner/repo"], home, {
				ports: () => Promise.resolve(ports),
			});
			expect(code).toBe(0);
		} finally {
			process.stderr.write = errWrite;
		}
		expect(errChunks.join("")).not.toContain("origin에서 저장소를 가져왔다");
	});
});
