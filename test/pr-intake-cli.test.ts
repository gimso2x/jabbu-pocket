import { describe, expect, it } from "bun:test";
import { summarizeReviewThreads } from "../src/cli/pr-intake";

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
