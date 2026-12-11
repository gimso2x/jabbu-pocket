import { describe, expect, test } from "bun:test";
import { DiscordChannel } from "../src/discord/channel";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import { BLOCK_RETRY_HEAD, BLOCK_RETRY_MAX, BLOCK_RETRY_WAIT_MS } from "../src/tasks/sweeper";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import {
	added,
	blocked,
	CH,
	FREEZE,
	judgement,
	MIN,
	marks,
	noop,
	posts,
	type Rig,
	reactions,
	rig,
	T0,
	T1,
	texts,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: one retry prompt before a blocked card", () => {
	const RETRIED = "**사유**: 토큰 없음 (재도전 1회 뒤)";
	const retries = (r: Rig) => r.reminders.filter((text) => text.startsWith(BLOCK_RETRY_HEAD));
	/** A block seen at T0 + 5 min gets its retry prompt; herdr then says the agent is working on it. */
	const retriedRig = async (): Promise<Rig> => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(retries(r)).toHaveLength(1);
		r.agent.value = { ok: true, status: "working" };
		return r;
	};
	/** The block went to the owner in this sweep: blocked, 🚧, one card saying the retry came first. */
	const expectRetriedCard = async (r: Rig) => {
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("working → blocked, 🚧");
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
		await r.sweeper.sweep();
		expect(texts(r)).toHaveLength(1);
		expect(added(r)).toEqual(["🚧"]);
		expect(retries(r)).toHaveLength(1);
	};

	test("AC-1: a first block sends exactly one retry prompt and nothing else; the same state again sends nothing", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toEqual(["block retry to agent"]);
		expect(r.reminders).toEqual([`${BLOCK_RETRY_HEAD}\n- blocked_reason: 토큰 없음`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(reactions(r)).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 5 * MIN}`]);
		r.clock.ms += 5 * MIN;
		const [second] = await r.sweeper.sweep();
		expect(second?.actions).toEqual(["block retry pending"]);
		expect(r.reminders).toHaveLength(1);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-2 (a): PROGRESS written after the retry with herdr idle → blocked, 🚧 and one card marked as retried", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.agent.value = { ok: true, status: "idle" };
		await expectRetriedCard(r);
		// Written after the retry with herdr neither working nor stopped (unknown) is enough on its own; unwritten is not.
		for (const [updatedAtMs, carded] of [
			[T0, false],
			[T0 + 8 * MIN, true],
		] as const) {
			const other = await retriedRig();
			other.clock.ms += 5 * MIN;
			other.next.value = blocked({ updatedAtMs });
			other.agent.value = { ok: true, status: "unknown" };
			await other.sweeper.sweep();
			expect(posts(other)).toHaveLength(carded ? 1 : 0);
		}
	});

	test("AC-2 (b): herdr gone or blocked → blocked, 🚧 and one card marked as retried", async () => {
		for (const status of ["gone", "blocked"] as const) {
			const r = await retriedRig();
			r.clock.ms += 5 * MIN;
			r.agent.value = { ok: true, status };
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toContain("working → blocked, 🚧");
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
			await r.sweeper.sweep();
			expect(texts(r)).toHaveLength(1);
		}
	});

	test("AC-2 (c): 30 minutes after the retry the card goes up whatever herdr says, even when herdr cannot be asked", async () => {
		const r = await retriedRig();
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS - 1;
		await r.sweeper.sweep();
		expect(posts(r)).toEqual([]);
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await expectRetriedCard(r);

		// A failed lookup: only the 30 minutes count, a PROGRESS write does not.
		const lost = await retriedRig();
		lost.agent.value = { ok: false, error: "herdr down" };
		lost.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		lost.clock.ms = T0 + 10 * MIN;
		await lost.sweeper.sweep();
		expect(posts(lost)).toEqual([]);
		lost.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await lost.sweeper.sweep();
		expect(texts(lost)).toHaveLength(1);
		expect(texts(lost)[0]?.split("\n")).toContain(RETRIED);
	});

	test("AC-3: PROGRESS written after the retry while herdr is working, before 30 minutes → no card", async () => {
		const r = await retriedRig();
		const calls = r.statusCalls.count;
		for (const minutes of [10, 20, 34]) {
			r.clock.ms = T0 + minutes * MIN;
			r.next.value = blocked({ updatedAtMs: T0 + (minutes - 1) * MIN, blockedReason: `시도 ${minutes}` });
			await r.sweeper.sweep();
		}
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(retries(r)).toHaveLength(1);
		// One herdr question per sweep.
		expect(r.statusCalls.count).toBe(calls + 3);
	});

	test("AC-4: needs_owner from the start goes to the card at once, without a retry", async () => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked({ needsOwner: true });
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		expect(marks(r, "blockretry:")).toEqual([]);
	});

	test("AC-4: needs_owner written after the retry goes to the card in that sweep, herdr working or not", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ needsOwner: true, updatedAtMs: T0 + 9 * MIN });
		await expectRetriedCard(r);
		expect(r.reminders).toHaveLength(1);
	});

	test("AC-5: back to working after the retry → no card, a blockcleared mark; a new block is retried once more", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 9 * MIN }) };
		const [cleared] = await r.sweeper.sweep();
		expect(cleared?.actions).toContain("block cleared after retry");
		expect(marks(r, "blockcleared:")).toEqual([`blockcleared:${T0 + 5 * MIN}`]);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");

		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 14 * MIN, blockedReason: "다른 벽" });
		await r.sweeper.sweep();
		expect(retries(r)).toHaveLength(2);
		expect(retries(r)[1]).toBe(`${BLOCK_RETRY_HEAD}\n- blocked_reason: 다른 벽`);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toHaveLength(2);
	});

	test("AC-6: the fourth block of one resume window goes to the card at once; after resumeTask it is retried again", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		for (let n = 1; n <= BLOCK_RETRY_MAX; n++) {
			r.clock.ms += 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(retries(r)).toHaveLength(n);
			r.clock.ms += 5 * MIN;
			r.next.value = { ok: true, judgement: judgement() };
			await r.sweeper.sweep();
		}
		expect(marks(r, "blockcleared:")).toHaveLength(BLOCK_RETRY_MAX);
		r.clock.ms += 5 * MIN;
		r.next.value = blocked();
		const [capped] = await r.sweeper.sweep();
		expect(capped?.actions).toEqual(["working → blocked, 🚧", "blocked notice"]);
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");

		const dispatch: TaskDispatchDeps = {
			ledger: r.ledger,
			secretsDir: "/home/secrets",
			timezone: "Asia/Seoul",
			originKey: `discord/ch/${CH}/t/${T1}`,
			threadRef: () => `${CH}:${T1}`,
			rootText: () => undefined,
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			now: () => r.clock.ms,
			workspaceDir: "/ws",
			run: async (cmd) => ({
				code: 0,
				stdout: cmd.includes("list")
					? JSON.stringify({ result: { agents: [{ name: r.row.agent, agent_status: "idle" }] } })
					: "{}",
				timedOut: false,
			}),
			log: noop,
		};
		r.clock.ms += 5 * MIN;
		await resumeTask(dispatch, { id: r.row.taskId, task: "다시 해", host: undefined });
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		const before = texts(r).length;
		r.clock.ms += 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX + 1);
		expect(
			texts(r)
				.slice(before)
				.filter((text) => text.startsWith("🚧")),
		).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-7: a failed retry send goes to the card in that sweep, unmarked, and is not sent again next sweep", async () => {
		const sent: string[] = [];
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				return { ok: false, error: "agent_gone" };
			},
		});
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(marks(r, "blockretry:")).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		await r.sweep({ after: 5 * MIN });
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(texts(r)).toHaveLength(1);
	});

	// r67 F2: a failed send must not consume one of the 3 retry windows. Three failed sends in one resume
	// window leave the budget untouched, so the fourth block still gets its retry prompt (the old code recorded
	// the mark before the send, so the fourth block went straight to the card with no prompt attempted).
	test("r67 F2: three failed retry sends leave the budget untouched — the fourth block still gets a retry prompt", async () => {
		const sent: string[] = [];
		let failuresLeft = 3;
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				if (failuresLeft > 0) {
					failuresLeft -= 1;
					return { ok: false, error: "agent_gone" };
				}
				return { ok: true };
			},
		});
		const block = async (): Promise<readonly string[] | undefined> => {
			r.next.value = blocked();
			const [result] = await r.sweeper.sweep();
			return result?.actions;
		};
		const unblock = async (): Promise<void> => {
			r.next.value = { ok: true, judgement: judgement({ updatedAtMs: r.clock.ms }) };
			await r.sweeper.sweep();
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
		};
		for (let i = 0; i < 3; i += 1) {
			r.clock.ms = T0 + (5 + i * 10) * MIN;
			expect(await block()).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
			expect(marks(r, "blockretry:")).toEqual([]);
			r.clock.ms += 5 * MIN;
			await unblock();
		}
		r.clock.ms = T0 + 40 * MIN;
		expect(await block()).toEqual(["block retry to agent"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(4);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 40 * MIN}`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(texts(r)).toHaveLength(3);
	});

	test("AC-7: a frozen or owner-paused task goes to the card at once, without a retry", async () => {
		const frozen = rig({ frozen: () => FREEZE });
		const paused = rig();
		paused.ledger.pauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			r.clock.ms = T0 + 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			expect(marks(r, "blockretry:")).toEqual([]);
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		}
	});
});
