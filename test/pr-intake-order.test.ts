import { describe, expect, it } from "bun:test";
import { flattenOneLine, launderUntrusted } from "../src/pr/intake-order";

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
