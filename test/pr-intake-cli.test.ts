import { describe, expect, it } from "bun:test";
import { summarizeReviewThreads, validateIntakeRecords } from "../src/cli/pr-intake";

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
		expect(() => validateIntakeRecords([row({ headSha: 7 })], PATH)).toThrow("headSha·reviewCursor가 문자열이 아니다");
		expect(() => validateIntakeRecords([row({ reviewCursor: undefined })], PATH)).toThrow(
			"headSha·reviewCursor가 문자열이 아니다",
		);
	});

	it("같은 pr이 두 행에 있으면 중복을 들어 던진다", () => {
		expect(() => validateIntakeRecords([row(), row({ state: "merged" })], PATH)).toThrow("pr 7이(가) 중복된다");
	});
});
