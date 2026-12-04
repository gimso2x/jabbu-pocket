import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { receiptNowOf } from "../src/lanes/land";
import { defaultGit } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import {
	exhaustedReason,
	GATE_STARTS_MAX,
	gateRuntimeKey,
	type TaskGateDeps,
	type TaskGateHooks,
	TaskGateRunner,
} from "../src/tasks/gate";
import {
	GATE_RIG_NOW,
	type GateRig,
	gateQaExhaustedReason,
	makeGateRig,
	runGateWithQaStarts,
} from "./helpers/task-gate-rig";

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

// r49 F5: a second decide() after exhaustion returned held with empty reasons, so the reached card rendered
// "자동 머지 안 함: " with nothing after it — the new reach is a card the owner reads for the first time.
describe("TaskGateRunner exhausted decide (r49 F5)", () => {
	let rig: GateRig;

	beforeEach(() => {
		rig = makeGateRig();
	});

	afterEach(() => {
		rig.cleanup();
	});

	test("both review starts already used: the first and the second decide() both return held with the exhausted reason", async () => {
		const rt = gateRuntimeKey(receiptNowOf(rig.policy));
		for (let n = 1; n <= GATE_STARTS_MAX; n++)
			rig.ledger.recordNotice(rig.row.taskId, `gate:${rig.tip}:${rt}:review:${n}`);
		const deps: TaskGateDeps = {
			ledger: rig.ledger,
			slot: async () => () => {},
			headOf: async () => ({ sha: rig.tip, clean: true }),
			git: defaultGit,
			now: () => GATE_RIG_NOW,
			log: createLogger({ sink: () => {}, clock: { now: () => GATE_RIG_NOW }, redact }),
			// The decision ends on exhaustion, so the landing never runs; the stub only guards the shape.
			land: async () => ({ state: "held", reasons: [] }),
		};
		const hooks: TaskGateHooks = {
			judgement: {
				checks: [],
				problems: [],
				integrityWarnings: [],
				evidence: {},
				steps: [],
				summary: ["요약"],
			} as Partial<TaskJudgement> as TaskJudgement,
			gating: async () => undefined,
			ended: async () => undefined,
		};
		const runner = new TaskGateRunner(deps);
		expect(await runner.decide(rig.ledger.require(rig.row.taskId), hooks, rig.policy)).toEqual({
			state: "held",
			reasons: [exhaustedReason("review")],
		});
		expect(await runner.decide(rig.ledger.require(rig.row.taskId), hooks, rig.policy)).toEqual({
			state: "held",
			reasons: [exhaustedReason("review")],
		});
		expect(`gate:${rig.tip}:${rt}:exhausted` in rig.ledger.require(rig.row.taskId).notices).toBe(true);
		expect(runner.has(rig.row.taskId)).toBe(false);
	});
});
