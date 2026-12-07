import { describe, expect, it } from "bun:test";
import { validateIntakeRecords } from "../src/cli/pr-intake";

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
