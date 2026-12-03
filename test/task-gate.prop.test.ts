import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { assertAsyncProp } from "./helpers/prop";
import { type GateRig, gateQaExhaustedReason, makeGateRig, runGateWithQaStarts } from "./helpers/task-gate-rig";

// r42 F7 (property): however many QA starts were already used, the gate never restarts for the same tip once
// the run ends — the exhausted notice is what `pending()` reads, so it must be there exactly when the run
// ended on the exhausted claim.
describe("TaskGateRunner second-kind exhaustion properties (r42 F7)", () => {
	test("after the run ends, pending() is false; the exhausted notice is present exactly when both QA starts were used", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.integer({ min: 0, max: 2 }), async (qaStartsUsed) => {
				const rig: GateRig = makeGateRig();
				try {
					const { runner, end, rt } = await runGateWithQaStarts(rig, qaStartsUsed);
					const notices = rig.ledger.require(rig.row.taskId).notices;
					const exhausted = `gate:${rig.tip}:${rt}:exhausted` in notices;
					const pending = await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy);
					if (pending) throw new Error(`qaStartsUsed=${qaStartsUsed}: pending() is true after the run ended`);
					if (qaStartsUsed === 2) {
						if (!exhausted) throw new Error("both QA starts used but no exhausted notice");
						if (!end.blockers.includes(gateQaExhaustedReason()))
							throw new Error(`expected the exhausted reason in ${JSON.stringify(end.blockers)}`);
					} else {
						if (exhausted) throw new Error(`qaStartsUsed=${qaStartsUsed}: exhausted notice without an exhausted claim`);
						if (end.blockers.includes(gateQaExhaustedReason()))
							throw new Error(`expected no exhausted reason in ${JSON.stringify(end.blockers)}`);
					}
				} finally {
					rig.cleanup();
				}
			}),
			// 8 runs: the fixed seed needs that many to cover the whole {0, 1, 2} domain.
			8,
		);
	}, 30_000);
});
