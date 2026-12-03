import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type GateRig, gateQaExhaustedReason, makeGateRig, runGateWithQaStarts } from "./helpers/task-gate-rig";

// r42 F7: the gate's second kind (QA after a CLEAR review) ran out of starts without recording the
// `gate:<sha>:<rt>:exhausted` notice, so the next sweep restarted the gate and posted the card again.
describe("TaskGateRunner second-kind exhaustion (r42 F7)", () => {
	let rig: GateRig;

	beforeEach(() => {
		rig = makeGateRig();
	});

	afterEach(() => {
		rig.cleanup();
	});

	test("both QA starts used: the run records the exhausted notice, ends with the exhausted reason, and pending() is false", async () => {
		const { runner, decideResult, end, rt } = await runGateWithQaStarts(rig, 2);
		expect(decideResult).toEqual({ state: "gating" });
		expect(end.blockers).toEqual([gateQaExhaustedReason()]);
		expect(end.landed).toBeUndefined();
		expect(end.gate).toMatchObject({ review: { verdict: "CLEAR", confidence: 0.9 } });
		expect(end.gate?.qa).toBeUndefined();
		const notices = rig.ledger.require(rig.row.taskId).notices;
		expect(`gate:${rig.tip}:${rt}:exhausted` in notices).toBe(true);
		expect(await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy)).toBe(false);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});

	test("one QA start left: the run claims it, records no exhausted notice, and pending() is false on the QA receipt", async () => {
		const { runner, decideResult, end, rt } = await runGateWithQaStarts(rig, 1);
		expect(decideResult).toEqual({ state: "gating" });
		expect(end.blockers).toEqual(["실행 QA 확인 불가(QA 실행기 없음)"]);
		expect(end.landed).toBeUndefined();
		expect(end.gate).toMatchObject({ review: { verdict: "CLEAR", confidence: 0.9 }, qa: { verdict: "inconclusive" } });
		const notices = rig.ledger.require(rig.row.taskId).notices;
		expect(`gate:${rig.tip}:${rt}:exhausted` in notices).toBe(false);
		expect(await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy)).toBe(false);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});
});
