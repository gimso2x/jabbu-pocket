import { describe, expect, test } from "bun:test";
import { GATE_JOB, mainVerdict, waitVerdict } from "../scripts/main-green";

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

	test("--wait은 ci-required가 끝난 뒤 비필수 job이 아직 돌아도 바로 돌아온다", async () => {
		const first = { jobs: [job("test", "in_progress"), job(GATE_JOB, "queued")], url: "u" };
		const settled = { jobs: [job("test-wsl", "in_progress"), job(GATE_JOB, "completed", "success")], url: "u" };
		let reads = 0;
		const read = () => (reads++ === 0 ? first : settled);
		const view = await waitVerdict(read, 1);
		expect(mainVerdict(view.jobs)).toBe("green");
		expect(reads).toBe(2);
	});

	test("--wait은 ci-required가 빨강이면 그대로 돌려준다", async () => {
		let reads = 0;
		const read = () => {
			reads++;
			return { jobs: [job(GATE_JOB, "completed", "failure")], url: "u" };
		};
		const view = await waitVerdict(read, 1);
		expect(mainVerdict(view.jobs)).toBe("red");
		expect(reads).toBe(1);
	});
});
