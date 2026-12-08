import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { DaemonContext } from "../src/daemon/daemon-context";
import type { DaemonStore } from "../src/daemon/daemon-store";
import { createAfterSweep, type LogOnce } from "../src/daemon/task-host-removed";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { acceptanceItems } from "../src/tasks/docs";
import { TaskLedger } from "../src/tasks/ledger";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { assertAsyncProp } from "./helpers/prop";

const CHANNEL = "111111111111111111";
const THREAD = "222222222222222222";
const NOW = Date.parse("2026-10-26T06:00:00Z");

describe("removed-host notice (r61 F4)", () => {
	function rig() {
		const db = new Database(":memory:", { strict: true });
		const clock = { now: () => NOW, monoNow: () => NOW };
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock });
		const transport = new FakeDiscordTransport();
		/** Live config: the test adds/removes `node2` to re-add/remove the host. */
		const dispatchHosts: Record<string, unknown> = {};
		const logs: string[] = [];
		const ctx = {
			options: { config: { dispatchHosts } },
			clock,
			log: createLogger({ sink: (line: string) => logs.push(line), clock, redact }),
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		} as unknown as DaemonContext;
		const store = {
			tasks: ledger,
			followups: { openCount: () => 0 },
		} as unknown as DaemonStore;
		const logOnce: LogOnce = (event, row, reason) => logs.push(`${event}:${row.taskId}:${reason}`);
		const afterSweep = createAfterSweep({ ctx, store, logOnce });
		const row = ledger.register({
			title: "사라진 호스트 작업",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: "node2",
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
			runtime: "ssh-omp",
		});
		const notices = () =>
			transport.calls.filter(
				(c) =>
					c.method === "createMessage" && (c.content ?? "").includes(row.taskId) && (c.content ?? "").includes("node2"),
			);
		return { ledger, transport, dispatchHosts, afterSweep, row, notices };
	}

	test("r61 F4: a second removal after a re-add notifies again", async () => {
		const r = rig();
		// Host removed: one notice, key recorded.
		await r.afterSweep();
		expect(r.notices()).toHaveLength(1);
		expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(true);
		// Still removed: quiet.
		await r.afterSweep();
		expect(r.notices()).toHaveLength(1);
		// Host re-added: no new notice, and the key is dropped.
		r.dispatchHosts.node2 = {};
		await r.afterSweep();
		expect(r.notices()).toHaveLength(1);
		expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(false);
		// Removed again: a second notice, key recorded again.
		delete r.dispatchHosts.node2;
		await r.afterSweep();
		expect(r.notices()).toHaveLength(2);
		expect("host-removed:node2" in r.ledger.require(r.row.taskId).notices).toBe(true);
	});

	test("clearNotice drops only the named key; a missing key is a no-op", () => {
		const r = rig();
		r.ledger.recordNotice(r.row.taskId, "host-removed:node2");
		r.ledger.recordNotice(r.row.taskId, "review:1:1");
		r.ledger.clearNotice(r.row.taskId, "host-removed:node2");
		const notices = r.ledger.require(r.row.taskId).notices;
		expect("host-removed:node2" in notices).toBe(false);
		expect("review:1:1" in notices).toBe(true);
		r.ledger.clearNotice(r.row.taskId, "host-removed:node2");
		expect("review:1:1" in r.ledger.require(r.row.taskId).notices).toBe(true);
	});

	test("property (r61 F4): the notice count equals the number of removal episodes", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async (present) => {
				const r = rig();
				for (const isPresent of present) {
					if (isPresent) r.dispatchHosts.node2 = {};
					else delete r.dispatchHosts.node2;
					await r.afterSweep();
				}
				const episodes = present.filter((isPresent, i) => !isPresent && (i === 0 || present[i - 1])).length;
				expect(r.notices()).toHaveLength(episodes);
			}),
			25,
		);
	});
});
