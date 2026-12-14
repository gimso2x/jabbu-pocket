import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNumstat, renderRiskMarkdown, scorePrRisk } from "../scripts/pr-risk-score";
import { prIntakeCommand, summarizeReviewThreads, validateIntakeRecords } from "../src/cli/pr-intake";
import { flattenOneLine, launderUntrusted } from "../src/pr/intake-order";
import { type PrDetail, type PrIntakePolicy, type PrIntakePorts, runIntakeSweep } from "../src/pr/intake-runner";
import {
	DEFAULT_MAX_FIX_ROUNDS,
	isTerminalIntakeState,
	newIntakeRecord,
	PR_INTAKE_STATES,
	type PrIntakeEvent,
	type PrIntakeRecord,
	transitionIntake,
} from "../src/pr/intake-state";

describe("pr-intake-cli", () => {
	// 기본 포트 getPrDetail의 순수 부분 테스트(UP-07, r58 F4): 리뷰 스레드 요약이 미해결 스레드마다
	// 텍스트를 모으는지, 해소된 스레드는 빼는지, 커서는 가장 큰 코멘트 id를 보는지 단정한다.

	/** 스레드 하나를 흉내 낸다: 코멘트는 databaseId·body만 가진 객체 목록이다. */
	const thread = (isResolved: boolean, comments: { id: number; body: string }[]): unknown => ({
		isResolved,
		comments: { nodes: comments.map((comment) => ({ databaseId: comment.id, body: comment.body })) },
	});

	describe("summarizeReviewThreads", () => {
		it("미해결 스레드마다 첫 코멘트를 모아 | 로 잇고 해소된 스레드는 빼고 세지 않는다", () => {
			const summary = summarizeReviewThreads([
				thread(false, [{ id: 11, body: "이름을 바꿔라" }]),
				thread(true, [{ id: 12, body: "이미 해소됨" }]),
				thread(false, [{ id: 13, body: "타입을 고쳐라" }]),
			]);
			expect(summary.unresolvedReviews).toBe(2);
			expect(summary.reviewText).toBe("이름을 바꿔라 | 타입을 고쳐라");
			expect(summary.reviewCursor).toBe("13");
		});

		it("한 스레드에 코멘트가 여러 개면 첫 코멘트와 마지막 코멘트를 함께 남긴다", () => {
			const summary = summarizeReviewThreads([
				thread(false, [
					{ id: 21, body: "이 함수가 문제다" },
					{ id: 22, body: "확인했어요" },
				]),
			]);
			expect(summary.unresolvedReviews).toBe(1);
			expect(summary.reviewText).toBe("이 함수가 문제다 / 확인했어요");
			expect(summary.reviewCursor).toBe("22");
		});

		it("코멘트가 하나뿐인 스레드는 그 본문만 남긴다", () => {
			const summary = summarizeReviewThreads([thread(false, [{ id: 31, body: "지적 하나" }])]);
			expect(summary.reviewText).toBe("지적 하나");
		});

		it("코멘트가 없는 미해결 스레드는 세지만 텍스트는 남기지 않는다", () => {
			const summary = summarizeReviewThreads([thread(false, [])]);
			expect(summary.unresolvedReviews).toBe(1);
			expect(summary.reviewText).toBe("");
			expect(summary.reviewCursor).toBe("");
		});

		it("커서는 해소된 스레드의 코멘트까지 포함해 가장 큰 id를 본다", () => {
			const summary = summarizeReviewThreads([
				thread(true, [{ id: 99, body: "해소됨" }]),
				thread(false, [{ id: 5, body: "미해결" }]),
			]);
			expect(summary.reviewCursor).toBe("99");
		});

		it("스레드가 없으면 전부 비어 있다", () => {
			expect(summarizeReviewThreads([])).toEqual({ unresolvedReviews: 0, reviewCursor: "", reviewText: "" });
		});

		it("객체가 아닌 항목은 건너뛴다", () => {
			const summary = summarizeReviewThreads([null, "문자열", thread(false, [{ id: 7, body: "지적" }])]);
			expect(summary.unresolvedReviews).toBe(1);
			expect(summary.reviewCursor).toBe("7");
		});
	});

	// 상태 파일 행 검증 테스트(UP-07, r58 F8): 형태가 어긋난 행과 중복 pr 행을 파일명·행 번호와 함께
	// 큰 소리로 거부하는지 단정한다.

	const PATH = "/home/test/pr-intake-records.json";

	/** 올바른 행 하나. 검사마다 필요한 칸만 바꿔 쓴다. */
	const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
		pr: 7,
		state: "reviewing",
		fixRounds: 1,
		headSha: "sha-7",
		reviewCursor: "c1",
		reason: "",
		updatedAt: "2026-12-07T00:00:00.000Z",
		...over,
	});

	describe("validateIntakeRecords", () => {
		it("올바른 행은 그대로 돌려준다", () => {
			const records = validateIntakeRecords([row(), row({ pr: 8, state: "queued", fixRounds: 0 })], PATH);
			expect(records).toHaveLength(2);
			expect(records[0]?.pr).toBe(7);
			expect(records[1]?.state).toBe("queued");
		});

		it("배열이 아니면 파일명을 들어 던진다", () => {
			expect(() => validateIntakeRecords({ pr: 7 }, PATH)).toThrow(`pr-intake 상태 파일이 배열이 아니다: ${PATH}`);
		});

		it("객체가 아닌 행은 파일명과 행 번호를 들어 던진다", () => {
			expect(() => validateIntakeRecords([row(), "문자열"], PATH)).toThrow(`${PATH} 행 1`);
		});

		it("pr이 양의 정수가 아니면 던진다", () => {
			for (const bad of ["7", 0, -3, 7.5, undefined]) {
				expect(() => validateIntakeRecords([row({ pr: bad })], PATH)).toThrow("pr이 양의 정수가 아니다");
			}
		});

		it("state가 7개 중 하나가 아니면 던진다", () => {
			expect(() => validateIntakeRecords([row({ state: "done" })], PATH)).toThrow("7개 상태 중 하나가 아니다");
			expect(() => validateIntakeRecords([row({ state: undefined })], PATH)).toThrow("7개 상태 중 하나가 아니다");
		});

		it("fixRounds가 0 이상의 정수가 아니면 던진다", () => {
			for (const bad of [-1, 1.5, "1", undefined]) {
				expect(() => validateIntakeRecords([row({ fixRounds: bad })], PATH)).toThrow(
					"fixRounds가 0 이상의 정수가 아니다",
				);
			}
		});

		it("headSha·reviewCursor가 문자열이 아니면 던진다", () => {
			expect(() => validateIntakeRecords([row({ headSha: 7 })], PATH)).toThrow(
				"headSha·reviewCursor가 문자열이 아니다",
			);
			expect(() => validateIntakeRecords([row({ reviewCursor: undefined })], PATH)).toThrow(
				"headSha·reviewCursor가 문자열이 아니다",
			);
		});

		it("같은 pr이 두 행에 있으면 중복을 들어 던진다", () => {
			expect(() => validateIntakeRecords([row(), row({ state: "merged" })], PATH)).toThrow("pr 7이(가) 중복된다");
		});
	});
});

// PR 인테이크 텍스트 세탁의 길이 상한 테스트(UP-07, r58 F5). flattenOneLine의 기본값 200은
// 제목·사유용으로 유지하고, 리뷰 본문은 launderUntrusted의 max로 큰 상한을 준다.

describe("flattenOneLine", () => {
	it("기본 상한 200을 넘으면 200자까지 자르고 ...를 붙인다", () => {
		const long = "a".repeat(300);
		expect(flattenOneLine(long)).toBe(`${"a".repeat(200)}...`);
		expect(flattenOneLine(long, 4000)).toBe(long);
	});

	it("개행을 공백 하나로 압축하고 양끝 공백을 자른다", () => {
		expect(flattenOneLine("첫 줄\n둘째 줄\r\n  셋째 줄 ")).toBe("첫 줄 둘째 줄 셋째 줄");
	});
});

describe("launderUntrusted", () => {
	it("기본값은 200자로 세탁해 긴 리뷰 본문이 잘린다", () => {
		const result = launderUntrusted("a".repeat(300), "fenceid1234567890", "PR 리뷰");
		expect(result).toContain(`${"a".repeat(200)}...`);
		expect(result).not.toContain("a".repeat(201));
	});

	it("max를 크게 주면 4000자 안의 리뷰 본문이 통째로 세탁된다", () => {
		const body = "지적 ".repeat(100).trim();
		const result = launderUntrusted(body, "fenceid1234567890", "PR 리뷰", 4000);
		expect(result).toContain(body);
		expect(result).not.toContain("...");
	});

	it("빈 텍스트는 빈 문자열을 돌려준다", () => {
		expect(launderUntrusted("   \n ", "fenceid1234567890")).toBe("");
	});
});

describe("pr-intake-runner", () => {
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
				return Promise.resolve(
					fixedPrs.has(pr) && spec.detailAfterFix !== undefined ? spec.detailAfterFix : spec.detail,
				);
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
				{
					pr: 7,
					title: "CI 깨진 PR",
					headSha: "sha-7",
					checksState: "fail",
					detail: detailOf(7, { checksPass: false }),
				},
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
				{
					pr: 7,
					title: "깨끗한 PR",
					headSha: "sha-7",
					checksState: "pass",
					detail: detailOf(7, { reviewCursor: "c1" }),
				},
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
});

describe("pr-intake-state", () => {
	// PR 인테이크 상태머신의 전이 규칙 테스트(UP-07). 순수 함수만 다루므로 GitHub·저장소 없이 즉시 판정한다.

	const NOW = "2026-12-07T00:00:00.000Z";

	/** 검사 출발점이 되는 새 queued 레코드. 모든 시나리오가 같은 시계 주입을 쓰게 묶는다. */
	const fresh = (pr = 7): PrIntakeRecord => newIntakeRecord(pr, NOW);

	/** 전이가 받들려야 하는(ok:true) 사건을 적용하고 다음 레코드를 돌려준다. 거절이면 그 자리에서 실패한다. */
	function ok(
		record: PrIntakeRecord,
		event: PrIntakeEvent,
		opts: { maxFixRounds?: number; now?: string } = {},
	): PrIntakeRecord {
		const result = transitionIntake(record, event, opts);
		if (!result.ok) throw new Error(`전이가 받들려야 했다: ${result.reason}`);
		return result.record;
	}

	/** 전이가 거절돼야 하는(ok:false) 사건을 적용해 결과를 돌려준다. 받들이면 그 자리에서 실패한다. */
	function rejected(record: PrIntakeRecord, event: PrIntakeEvent): { reason: string; record: PrIntakeRecord } {
		const result = transitionIntake(record, event);
		if (result.ok) throw new Error(`거절돼야 했는데 받들었다: state=${result.record.state}`);
		return result;
	}

	describe("상태 목록과 시작 레코드", () => {
		it("PR_INTAKE_STATES는 7개 상태를 정확히 담고 수정 상한 기본값은 2다", () => {
			expect([...PR_INTAKE_STATES]).toEqual([
				"queued",
				"reviewing",
				"fixing",
				"ready_to_merge",
				"merged",
				"blocked",
				"skipped",
			]);
			expect(DEFAULT_MAX_FIX_ROUNDS).toBe(2);
			expect(isTerminalIntakeState("merged")).toBe(true);
			expect(isTerminalIntakeState("blocked")).toBe(true);
			expect(isTerminalIntakeState("skipped")).toBe(true);
			expect(isTerminalIntakeState("reviewing")).toBe(false);
		});

		it("newIntakeRecord는 모든 칸이 빈 queued 레코드를 만든다", () => {
			expect(newIntakeRecord(42, NOW)).toEqual({
				pr: 42,
				state: "queued",
				fixRounds: 0,
				headSha: "",
				reviewCursor: "",
				unresolvedReviews: 0,
				reason: "",
				updatedAt: NOW,
			});
		});
	});

	describe("정상 플로우(수정 3라운드, maxFixRounds 3)", () => {
		it("intake부터 merged까지 단계별 상태와 fixRounds 3을 남긴다", () => {
			const opts = { maxFixRounds: 3 };
			let record = ok(fresh(), { type: "intake", headSha: "h1" });
			expect(record.state).toBe("reviewing");

			record = ok(
				record,
				{ type: "review_fail", headSha: "h1", reviewCursor: "c1", unresolvedReviews: 1, reason: "지적 1" },
				opts,
			);
			expect([record.state, record.fixRounds, record.headSha, record.reviewCursor, record.reason]).toEqual([
				"fixing",
				1,
				"h1",
				"c1",
				"지적 1",
			]);

			record = ok(record, { type: "fix_pushed", headSha: "h2" });
			expect(record.state).toBe("reviewing");

			record = ok(
				record,
				{ type: "review_fail", headSha: "h2", reviewCursor: "c2", unresolvedReviews: 1, reason: "지적 2" },
				opts,
			);
			expect([record.state, record.fixRounds]).toEqual(["fixing", 2]);

			record = ok(record, { type: "fix_pushed", headSha: "h3" });
			record = ok(
				record,
				{ type: "review_fail", headSha: "h3", reviewCursor: "c3", unresolvedReviews: 1, reason: "지적 3" },
				opts,
			);
			expect([record.state, record.fixRounds]).toEqual(["fixing", 3]);

			record = ok(record, { type: "fix_pushed", headSha: "h4" });
			expect(record.state).toBe("reviewing");

			record = ok(record, { type: "review_pass", headSha: "h4", reviewCursor: "c4", unresolvedReviews: 0 });
			expect(record.state).toBe("ready_to_merge");

			record = ok(record, { type: "merge_done" });
			expect(record.state).toBe("merged");
			expect(record.fixRounds).toBe(3);
			expect(isTerminalIntakeState(record.state)).toBe(true);
		});
	});

	describe("수정 라운드 기본 상한", () => {
		it("세 번째 review_fail은 ok:true지만 사유를 보존한 blocked로 정지하고 fixRounds는 2에 머문다", () => {
			let record = ok(fresh(), { type: "intake", headSha: "h1" });
			record = ok(record, {
				type: "review_fail",
				headSha: "h1",
				reviewCursor: "c1",
				unresolvedReviews: 1,
				reason: "지적 1",
			});
			record = ok(record, { type: "fix_pushed", headSha: "h2" });
			record = ok(record, {
				type: "review_fail",
				headSha: "h2",
				reviewCursor: "c2",
				unresolvedReviews: 1,
				reason: "지적 2",
			});
			record = ok(record, { type: "fix_pushed", headSha: "h3" });

			const result = transitionIntake(record, {
				type: "review_fail",
				headSha: "h3",
				reviewCursor: "c3",
				unresolvedReviews: 1,
				reason: "지적 3",
			});
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error("받들려야 했다");
			expect(result.record.state).toBe("blocked");
			expect(result.record.reason).toBe("지적 3");
			expect(result.record.fixRounds).toBe(2);
			expect(isTerminalIntakeState(result.record.state)).toBe(true);
		});
	});

	describe("중복 거절", () => {
		it("같은 head·커서·미해결 수의 review_fail 재전달을 거절하고 레코드를 그대로 둔다", () => {
			const reviewed = ok(
				ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
					type: "review_fail",
					headSha: "h1",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
				}),
				{ type: "fix_pushed", headSha: "h2" },
			);
			const again = rejected(reviewed, {
				type: "review_fail",
				headSha: "h2",
				reviewCursor: "c1",
				unresolvedReviews: 2,
				reason: "다시 본 지적",
			});
			expect(again.reason).toContain("duplicate review cursor");
			expect(again.record).toEqual(reviewed);
		});

		it("같은 커서라도 미해결 수가 줄면 스레드 해소라는 진전이므로 review_fail을 받든다", () => {
			const reviewed = ok(
				ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
					type: "review_fail",
					headSha: "h1",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
				}),
				{ type: "fix_pushed", headSha: "h2" },
			);
			const next = ok(reviewed, {
				type: "review_fail",
				headSha: "h2",
				reviewCursor: "c1",
				unresolvedReviews: 1,
				reason: "남은 지적",
			});
			expect(next.state).toBe("fixing");
			expect(next.fixRounds).toBe(2);
			expect(next.unresolvedReviews).toBe(1);
		});

		it("같은 head·커서·미해결 수의 review_pass 재전달도 거절한다", () => {
			const reviewed = ok(
				ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
					type: "review_fail",
					headSha: "h1",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
				}),
				{ type: "fix_pushed", headSha: "h2" },
			);
			const again = rejected(reviewed, {
				type: "review_pass",
				headSha: "h2",
				reviewCursor: "c1",
				unresolvedReviews: 2,
			});
			expect(again.reason).toContain("duplicate review cursor");
			expect(again.record.state).toBe("reviewing");
		});

		it("같은 커서라도 미해결 수가 0으로 줄면 해소된 리뷰의 review_pass를 받든다", () => {
			const reviewed = ok(
				ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
					type: "review_fail",
					headSha: "h1",
					reviewCursor: "c1",
					unresolvedReviews: 2,
					reason: "지적",
				}),
				{ type: "fix_pushed", headSha: "h2" },
			);
			const passed = ok(reviewed, {
				type: "review_pass",
				headSha: "h2",
				reviewCursor: "c1",
				unresolvedReviews: 0,
			});
			expect(passed.state).toBe("ready_to_merge");
			expect(passed.unresolvedReviews).toBe(0);
		});

		it("빈 커서의 review_fail은 거절한다", () => {
			const reviewing = ok(fresh(), { type: "intake", headSha: "h1" });
			const result = rejected(reviewing, {
				type: "review_fail",
				headSha: "h1",
				reviewCursor: "",
				unresolvedReviews: 1,
				reason: "커서 없음",
			});
			expect(result.record).toEqual(reviewing);
		});
	});

	describe("첫 패스", () => {
		it("리뷰가 없던 PR(빈 커서)의 첫 review_pass는 ready_to_merge로 간다", () => {
			const record = ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
				type: "review_pass",
				headSha: "h1",
				reviewCursor: "",
				unresolvedReviews: 0,
			});
			expect(record.state).toBe("ready_to_merge");
			expect(record.reviewCursor).toBe("");
		});

		it("ready_to_merge에서 새 리뷰가 오면 review_fail이 fixing으로 되돌린다", () => {
			const ready = ok(
				ok(
					ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
						type: "review_fail",
						headSha: "h1",
						reviewCursor: "c1",
						unresolvedReviews: 1,
						reason: "지적",
					}),
					{ type: "fix_pushed", headSha: "h2" },
				),
				{ type: "review_pass", headSha: "h2", reviewCursor: "c1", unresolvedReviews: 0 },
			);
			expect(ready.state).toBe("ready_to_merge");
			const reopened = ok(ready, {
				type: "review_fail",
				headSha: "h2",
				reviewCursor: "c2",
				unresolvedReviews: 1,
				reason: "새 지적",
			});
			expect(reopened.state).toBe("fixing");
			expect(reopened.fixRounds).toBe(2);
		});
	});

	describe("잘못된 전이", () => {
		it("queued의 merge_done과 fixing의 review_pass는 거절되고 사유에 현재 상태가 들어간다", () => {
			const fromQueued = rejected(fresh(), { type: "merge_done" });
			expect(fromQueued.reason).toContain("queued");

			const fixing = ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
				type: "review_fail",
				headSha: "h1",
				reviewCursor: "c1",
				unresolvedReviews: 1,
				reason: "지적",
			});
			const fromFixing = rejected(fixing, {
				type: "review_pass",
				headSha: "h1",
				reviewCursor: "c2",
				unresolvedReviews: 0,
			});
			expect(fromFixing.reason).toContain("fixing");
		});
	});

	describe("conflict와 skip", () => {
		it("conflict는 reviewing에서 사유를 보존해 blocked로 정지한다", () => {
			const reviewing = ok(fresh(), { type: "intake", headSha: "h1" });
			const record = ok(reviewing, { type: "conflict", reason: "main과 충돌" });
			expect(record.state).toBe("blocked");
			expect(record.reason).toBe("main과 충돌");
		});

		it("skip은 queued에서 사유를 보존해 skipped로 정지한다", () => {
			const record = ok(fresh(), { type: "skip", reason: "draft" });
			expect(record.state).toBe("skipped");
			expect(record.reason).toBe("draft");
		});
	});

	describe("끝 상태", () => {
		it("merged·blocked·skipped 레코드의 intake은 사유 already <state>로 거절된다", () => {
			const mergedRecord = ok(
				ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
					type: "review_pass",
					headSha: "h1",
					reviewCursor: "c1",
					unresolvedReviews: 0,
				}),
				{ type: "merge_done" },
			);
			const blockedRecord = ok(ok(fresh(), { type: "intake", headSha: "h1" }), { type: "conflict", reason: "충돌" });
			const skippedRecord = ok(fresh(), { type: "skip", reason: "draft" });
			const stopped = [
				[mergedRecord, "merged"],
				[blockedRecord, "blocked"],
				[skippedRecord, "skipped"],
			] as const;
			for (const [record, state] of stopped) {
				const again = rejected(record, { type: "intake", headSha: "h9" });
				expect(again.reason).toBe(`already ${state}`);
				expect(again.record.state).toBe(state);
			}
		});
	});

	describe("순수성", () => {
		it("전이 후에도 입력 레코드는 참조·값 모두 그대로다", () => {
			const before = ok(ok(fresh(), { type: "intake", headSha: "h1" }), {
				type: "review_fail",
				headSha: "h1",
				reviewCursor: "c1",
				unresolvedReviews: 1,
				reason: "지적",
			});
			const snapshot = { ...before };
			const next = ok(before, { type: "fix_pushed", headSha: "h3" });
			expect(next.state).toBe("reviewing");
			expect(next.headSha).toBe("h3");
			expect(before).toEqual(snapshot);

			rejected(before, { type: "merge_done" });
			expect(before).toEqual(snapshot);
		});
	});

	describe("시각 주입", () => {
		it("opts.now를 주면 updatedAt이 그 값이고, 주입이 없으면 ISO 각인을 남긴다", () => {
			const stamp = "2026-12-07T09:30:00.000Z";
			const injected = ok(fresh(), { type: "intake", headSha: "h1" }, { now: stamp });
			expect(injected.updatedAt).toBe(stamp);

			const auto = transitionIntake(fresh(), { type: "intake", headSha: "h1" });
			expect(auto.ok).toBe(true);
			if (!auto.ok) throw new Error("받들려야 했다");
			expect(auto.record.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		});
	});
});

describe("pr-risk-score", () => {
	test("docs and test only changes score low (green)", () => {
		const res = scorePrRisk([
			{ path: "README.md", additions: 10, deletions: 2 },
			{ path: "test/foo.test.ts", additions: 25, deletions: 0 },
		]);
		expect(res.grade).toBe("low");
		expect(res.score).toBe(8);
		expect(res.pathFloor).toBe("L0");
	});

	test("regular src change scores medium (orange) and adds churn/file penalties", () => {
		const files = Array.from({ length: 11 }, (_, i) => ({ path: `src/cli/f${i}.ts`, additions: 20, deletions: 0 }));
		const res = scorePrRisk(files);
		expect(res.grade).toBe("medium");
		expect(res.score).toBe(54);
	});

	test("protected path (L4/L3) or workflow scores high (red)", () => {
		const l4 = scorePrRisk([{ path: "src/release/leak-check.ts", additions: 5, deletions: 1 }]);
		expect(l4.grade).toBe("high");
		expect(l4.pathFloor).toBe("L4");
		expect(l4.score).toBe(72);

		const wf = scorePrRisk([{ path: ".github/workflows/ci.yml", additions: 4, deletions: 1 }]);
		expect(wf.grade).toBe("high");
		expect(wf.pathFloor).toBe("L0");
	});

	test("parseNumstat handles text and binary entries and renderRiskMarkdown includes signal", () => {
		const nul = String.fromCharCode(0);
		const parsed = parseNumstat(`12	3	src/a.ts${nul}-	-	assets/logo.png${nul}`);
		expect(parsed).toEqual([
			{ path: "src/a.ts", additions: 12, deletions: 3, binary: false },
			{ path: "assets/logo.png", additions: 0, deletions: 0, binary: true },
		]);
		const res = scorePrRisk(parsed);
		expect(res.score).toBe(56);
		expect(renderRiskMarkdown(res, "main", "HEAD")).toContain("🟠 MEDIUM");
	});
});
