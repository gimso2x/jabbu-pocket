import { describe, expect, it } from "bun:test";
import {
	DEFAULT_MAX_FIX_ROUNDS,
	isTerminalIntakeState,
	newIntakeRecord,
	PR_INTAKE_STATES,
	type PrIntakeEvent,
	type PrIntakeRecord,
	transitionIntake,
} from "../src/pr/intake-state";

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
