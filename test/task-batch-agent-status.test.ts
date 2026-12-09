import { expect, test } from "bun:test";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { TaskRow } from "../src/tasks/ledger";
import { batchAgentStatuses } from "../src/tasks/runtime";

/** A `herdr agent list` fake: one list per host key, with every call recorded. */
function listRun(lists: Record<string, unknown>): { run: ProcessRunner; calls: string[][] } {
	const calls: string[][] = [];
	const run: ProcessRunner = async (cmd) => {
		calls.push(cmd);
		const list = lists[cmd.join(" ")];
		if (list === undefined) return { code: 1, stdout: "", timedOut: false };
		return { code: 0, stdout: JSON.stringify(list), timedOut: false };
	};
	return { run, calls };
}

const row = (over: { taskId: string; agent: string; host?: string | null; runtime?: TaskRow["runtime"] }): TaskRow =>
	({ taskId: over.taskId, agent: over.agent, host: over.host ?? null, runtime: over.runtime ?? "herdr" }) as TaskRow;

const LIST = {
	result: {
		agents: [
			{ name: "agent-a", agent_status: "working", agent_session: { kind: "path", value: "/s/a.jsonl" } },
			{ name: "agent-b", agent_status: "idle" },
			{ name: "agent-x", agent_status: "weird" },
		],
	},
};

test("r55 opt F2: one list fetch per host answers every task on it", async () => {
	const { run, calls } = listRun({ "herdr agent list": LIST });
	const rows = [row({ taskId: "T-1", agent: "agent-a" }), row({ taskId: "T-2", agent: "agent-b" })];
	const statuses = await batchAgentStatuses(rows, () => ({ run }));
	expect(calls).toHaveLength(1);
	expect(statuses.get("T-1")).toEqual({ ok: true, status: "working", sessionPath: "/s/a.jsonl" });
	expect(statuses.get("T-2")).toEqual({ ok: true, status: "idle" });
});

test("r55 opt F2: a missing agent is gone, an unreported status is unknown, another host fetches again", async () => {
	const { run, calls } = listRun({ "herdr agent list": LIST });
	const rows = [
		row({ taskId: "T-1", agent: "agent-missing" }),
		row({ taskId: "T-2", agent: "agent-x" }),
		row({ taskId: "T-3", agent: "agent-a", host: "peer" }),
	];
	const statuses = await batchAgentStatuses(rows, () => ({ run }));
	expect(calls).toHaveLength(2);
	expect(statuses.get("T-1")).toEqual({ ok: true, status: "gone" });
	expect(statuses.get("T-2")).toEqual({ ok: true, status: "unknown" });
	expect(statuses.get("T-3")).toEqual({ ok: true, status: "working", sessionPath: "/s/a.jsonl" });
});

test("r55 opt F2: a failed list leaves its tasks out (the caller falls back); non-herdr rows are skipped", async () => {
	const { run, calls } = listRun({});
	const rows = [
		row({ taskId: "T-1", agent: "agent-a" }),
		row({ taskId: "T-2", agent: "agent-a", runtime: "headless" }),
	];
	const statuses = await batchAgentStatuses(rows, () => ({ run }));
	expect(calls).toHaveLength(1);
	expect(statuses.size).toBe(0);
});
