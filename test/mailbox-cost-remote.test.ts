// Round 63 (remote-primitives F5): a remote lane's turn cost comes from the host's window sum, never from a local
// read of the host path; a host failure logs `turn_subagent_cost_failed` and keeps the prior values.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { refreshTurnFileCost } from "../src/core/mailbox-cost";
import { refreshRemoteTurnFileCost } from "../src/core/mailbox-cost-remote";
import type { ActiveTurn, MailboxDeps, MailboxHost } from "../src/core/mailbox-types";
import { type ProcessRunner, realProcessRunner } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import type { OmpSessionDriver, OmpState } from "../src/omp/driver";
import { redact } from "../src/redact";
import { createSubAgentCostCache } from "../src/turn/cost-cap";
import { FakeClock } from "./helpers/fake-clock";

const ORIGIN = "jabbu/work/remote-cost";

/** The fake ssh: the stdin program runs with the local `python3 -`, ignoring the ssh target. */
const fakeSsh: ProcessRunner = async (_cmd, opts) =>
	realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 });

const ts = (ms: number): string => new Date(ms).toISOString();

function writeJsonl(file: string, records: readonly unknown[]): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

/** A priced assistant call in the main session file (counted only when the main file counts fully). */
const mainCall = (at: number, cost: number): Record<string, unknown> => ({
	id: `m-${at}`,
	type: "message",
	timestamp: ts(at),
	message: { role: "assistant", usage: { cost: { total: cost } } },
});

/** A priced `model_usage` record of the main session file. */
const mainUsage = (at: number, cost: number): Record<string, unknown> => ({
	id: `u-${at}`,
	type: "model_usage",
	timestamp: ts(at),
	usage: { cost: { total: cost } },
});

/** A priced call in a sub-agent transcript beside the session file. */
const subCall = (at: number, cost: number): Record<string, unknown> => ({
	id: `sub-${at}`,
	type: "message",
	timestamp: ts(at),
	message: { role: "assistant", usage: { cost: { total: cost } } },
});

describe("refreshRemoteTurnFileCost (r63 remote-primitives F5)", () => {
	let remoteRoot: string;
	let clock: FakeClock;
	let lines: string[];
	let turn: ActiveTurn;
	let tasks: Array<Promise<void>>;
	let host: MailboxHost;
	let file: string;

	const state = (sessionFile: string | undefined): OmpState =>
		({ sessionId: "s1", sessionFile, idle: true, settled: true, queuedMessageCount: 0, messageCount: 1 }) as OmpState;

	const buildHost = (options: { remote?: boolean; run?: ProcessRunner; stateFn?: () => Promise<OmpState> }): void => {
		const deps = {
			originKey: ORIGIN,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			costCap: () => ({ turnUsd: 10 }),
			...(options.remote === false
				? {}
				: {
						remoteSessionTarget: () => ({
							sshTarget: "node2",
							sessionDir: remoteRoot,
							run: options.run ?? fakeSsh,
						}),
					}),
		} as unknown as MailboxDeps;
		const driver = { state: options.stateFn ?? (async () => state(file)) } as unknown as OmpSessionDriver;
		host = {
			deps,
			turn: () => turn,
			driver: () => driver,
			background: (_event: string, task: () => Promise<void>) => {
				tasks.push(task());
			},
			onFinal: async () => {},
		} as unknown as MailboxHost;
	};

	beforeEach(() => {
		remoteRoot = mkdtempSync(join(tmpdir(), "jabbu-remote-cost-"));
		clock = new FakeClock(Date.UTC(2026, 11, 10, 12, 0, 0));
		lines = [];
		tasks = [];
		file = join(remoteRoot, "s.jsonl");
		turn = {
			opRef: "op-remote-cost",
			threadRef: "t",
			rootId: "r",
			peer: undefined,
			startedAt: clock.now(),
			startedMono: clock.now(),
			firstResponseAt: undefined,
			costUsd: 0,
			subAgentUsd: 0,
			mainModelUsageUsd: 0,
			subAgentCache: createSubAgentCostCache(),
			subAgentSessionFile: undefined,
			costSoftSent: false,
			costStopReason: undefined,
			costRecorded: false,
			entryCursor: null,
			finalArrived: false,
		} as ActiveTurn;
	});

	afterEach(() => rmSync(remoteRoot, { recursive: true, force: true }));

	test("the host window sum splits sub-agent spend from the main file's model_usage", async () => {
		writeJsonl(file, [
			mainCall(turn.startedAt + 1_000, 1),
			mainUsage(turn.startedAt + 2_000, 0.3),
			mainCall(turn.startedAt - 60_000, 5),
		]);
		writeJsonl(join(remoteRoot, "s", "sub.jsonl"), [subCall(turn.startedAt + 3_000, 0.7)]);
		buildHost({});
		clock.advance(60_000);
		expect(await refreshRemoteTurnFileCost(host, turn)).toBe(true);
		expect(turn.subAgentUsd).toBeCloseTo(0.7, 6);
		expect(turn.mainModelUsageUsd).toBeCloseTo(0.3, 6);
		expect(turn.subAgentSessionFile).toBeUndefined();
		expect(lines.join("\n")).not.toContain("turn_subagent_cost_failed");
	});

	test("refreshTurnFileCost routes a remote turn to the host and judges it there", async () => {
		writeJsonl(file, [mainUsage(turn.startedAt + 1_000, 0.2)]);
		writeJsonl(join(remoteRoot, "s", "sub.jsonl"), [subCall(turn.startedAt + 2_000, 0.4)]);
		buildHost({});
		clock.advance(60_000);
		refreshTurnFileCost(host, turn);
		await Promise.all(tasks);
		expect(turn.subAgentUsd).toBeCloseTo(0.4, 6);
		expect(turn.mainModelUsageUsd).toBeCloseTo(0.2, 6);
		expect(turn.subAgentSessionFile).toBeUndefined();
	});

	test("a local origin returns false, so the caller takes the local path", async () => {
		buildHost({ remote: false });
		expect(await refreshRemoteTurnFileCost(host, turn)).toBe(false);
	});

	test("an unreachable host logs turn_subagent_cost_failed and keeps the prior values", async () => {
		writeJsonl(file, [mainUsage(turn.startedAt + 1_000, 0.2)]);
		turn.subAgentUsd = 0.5;
		turn.mainModelUsageUsd = 0.1;
		buildHost({
			run: async () => {
				throw new Error("ssh: connect to host node2: no route");
			},
		});
		clock.advance(60_000);
		expect(await refreshRemoteTurnFileCost(host, turn)).toBe(true);
		expect(turn.subAgentUsd).toBe(0.5);
		expect(turn.mainModelUsageUsd).toBe(0.1);
		expect(turn.subAgentSessionFile).toBeUndefined();
		expect(lines.join("\n")).toContain("turn_subagent_cost_failed");
	});

	test("a driver.state() failure is logged, not a silent 0", async () => {
		buildHost({
			stateFn: async () => {
				throw new Error("child gone");
			},
		});
		expect(await refreshRemoteTurnFileCost(host, turn)).toBe(true);
		expect(turn.subAgentUsd).toBe(0);
		expect(lines.join("\n")).toContain("turn_subagent_cost_failed");
	});

	test("no session file yet is a remote turn with nothing to read", async () => {
		buildHost({ stateFn: async () => state(undefined) });
		expect(await refreshRemoteTurnFileCost(host, turn)).toBe(true);
		expect(turn.subAgentUsd).toBe(0);
		expect(lines.join("\n")).not.toContain("turn_subagent_cost_failed");
	});
});
