import { describe, expect, test } from "bun:test";
import { GATE_JOB, mainVerdict } from "../scripts/main-green";

const job = (name: string, status: string, conclusion = "") => ({ name, status, conclusion });

describe("main-green", () => {
	test("ci-required가 성공으로 끝났으면 비필수 job이 실패해도 초록이다", () => {
		expect(mainVerdict([job("test-wsl", "completed", "failure"), job(GATE_JOB, "completed", "success")])).toBe("green");
	});

	test("ci-required가 실패·취소로 끝났으면 빨강이다", () => {
		expect(mainVerdict([job(GATE_JOB, "completed", "failure")])).toBe("red");
		expect(mainVerdict([job(GATE_JOB, "completed", "cancelled")])).toBe("red");
	});

	test("ci-required가 없거나 안 끝났으면 아직 판정하지 않는다", () => {
		expect(mainVerdict([job("test", "completed", "success")])).toBe("pending");
		expect(mainVerdict([job(GATE_JOB, "in_progress")])).toBe("pending");
	});
});
