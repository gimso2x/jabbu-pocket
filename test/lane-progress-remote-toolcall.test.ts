// `jabbu_lane_progress` evidence `{ toolCallId }` on a remote lane: the session lives on the lane's host, so the
// lookup runs over ssh (a fake ssh here: the stdin program runs with the local `python3 -`). The host path is never
// read from this machine's fs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { ProcessRunner } from "../src/dispatch/omp";
import { realProcessRunner } from "../src/dispatch/omp";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

let home: TestHome;
let repos: string[];
let remoteRoot: string;

beforeEach(() => {
	home = makeHome("jabbu-lane-remote-toolcall-home-");
	remoteRoot = mkdtempSync(join(tmpdir(), "jabbu-remote-lane-"));
	repos = [];
});

afterEach(() => {
	home.remove();
	rmSync(remoteRoot, { recursive: true, force: true });
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

const line = (message: unknown) => `${JSON.stringify({ type: "message", message })}\n`;
const call = (id: string, name: string) =>
	line({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
const result = (id: string, text: string, extra: Record<string, unknown> = {}) =>
	line({
		role: "toolResult",
		toolCallId: id,
		toolName: extra.toolName,
		isError: extra.isError === true,
		content: [{ type: "text", text }],
	});

/** The fake ssh: the stdin program runs with the local `python3 -`, ignoring the ssh target. */
const fakeSsh: ProcessRunner = async (_cmd, opts) =>
	realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 });

function remoteSeams(run: ProcessRunner = fakeSsh) {
	return {
		remoteLane: {
			dispatchHosts: (): Record<string, DispatchHostConfig> => ({
				node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: remoteRoot },
			}),
			run,
		},
	};
}

async function laneOnHost(sessionFile: string | undefined, transcript?: string) {
	if (transcript !== undefined && sessionFile !== undefined) writeFileSync(sessionFile, transcript);
	const store = new FakeSessionStore();
	const h = laneHarness(home.dir, {
		...remoteSeams(),
		driver: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store, holdTurns: true, sessionFile }),
	});
	const lane = await h.manager.start({ title: "research", cwd: makeRepo(repos), channel: CHANNEL });
	await h.settle();
	// The lane runs on node2: its session dir is the host epoch dir under the host's lane session root.
	h.store.patchLane(lane.name, undefined, {
		host: "node2",
		remoteSessionDir: join(remoteRoot, lane.originKey, "e1"),
	});
	return { h, lane };
}

describe("lane progress: remote tool call evidence (r63 remote-primitives F1)", () => {
	test("a running driver's session is read over ssh and recorded", async () => {
		const file = join(home.dir, "remote-lane-session.jsonl");
		const { h, lane } = await laneOnHost(
			file,
			call("c1", "bash") + result("c1", "42 tests passed", { toolName: "bash" }),
		);
		expect(await h.manager.progress(lane.originKey, "ran the suite", { evidence: { toolCallId: "c1" } })).toBe(
			"progress recorded",
		);
		const expected = { toolCallId: "c1", tool: "bash", sha256: sha256("42 tests passed") };
		const stored = h.store.getLane(lane.name);
		expect(stored?.meta.milestoneEvidence).toEqual(expected);
		expect(stored?.meta.evidence).toEqual([expected]);
		h.close();
	});

	test("without a driver the newest session file of the host epoch dir is discovered", async () => {
		const { h, lane } = await laneOnHost(undefined);
		const epochDir = join(remoteRoot, lane.originKey, "e1");
		mkdirSync(epochDir, { recursive: true });
		const file = join(epochDir, "s.jsonl");
		writeFileSync(file, call("c2", "grep") + result("c2", "3 hits"));
		expect(await h.manager.progress(lane.originKey, "searched", { evidence: { toolCallId: "c2" } })).toBe(
			"progress recorded",
		);
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toMatchObject({ toolCallId: "c2", tool: "grep" });
		h.close();
	});

	test("after /new the newest session file of the host epoch dir is discovered (r71 F1)", async () => {
		const { h, lane } = await laneOnHost(undefined);
		const e1 = join(remoteRoot, lane.originKey, "e1");
		const e2 = join(remoteRoot, lane.originKey, "e2");
		mkdirSync(e1, { recursive: true });
		mkdirSync(e2, { recursive: true });
		writeFileSync(join(e1, "old.jsonl"), call("c1", "bash") + result("c1", "old run"));
		writeFileSync(join(e2, "s.jsonl"), call("c2", "grep") + result("c2", "3 hits"));
		h.store.newEpoch(lane.originKey, join(home.dir, "sessions", lane.originKey, "e2"));
		expect(await h.manager.progress(lane.originKey, "searched", { evidence: { toolCallId: "c2" } })).toBe(
			"progress recorded",
		);
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toMatchObject({ toolCallId: "c2", tool: "grep" });
		// The pre-`/new` call is no longer evidence: discovery follows the live epoch, not the frozen e1 dir.
		const stale = await h.manager.progress(lane.originKey, "old run", { evidence: { toolCallId: "c1" } });
		expect(stale).toStartWith("progress not recorded: ");
		expect(stale).toContain("no finished tool call c1");
		h.close();
	});

	test("without a driver and without a host session file there is nothing to check", async () => {
		const { h, lane } = await laneOnHost(undefined);
		const reply = await h.manager.progress(lane.originKey, "no proof", { evidence: { toolCallId: "c1" } });
		expect(reply).toStartWith("progress not recorded: ");
		expect(reply).toContain("no session file");
		expect(h.store.getLane(lane.name)?.meta.evidence).toBeUndefined();
		h.close();
	});

	test("an unreachable host refuses with a reason instead of recording", async () => {
		const store = new FakeSessionStore();
		const file = join(home.dir, "remote-lane-session.jsonl");
		writeFileSync(file, call("c1", "bash") + result("c1", "ok", { toolName: "bash" }));
		const h = laneHarness(home.dir, {
			...remoteSeams(async () => {
				throw new Error("ssh: connect to host node2: no route");
			}),
			driver: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store, holdTurns: true, sessionFile: file }),
		});
		const lane = await h.manager.start({ title: "research", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		h.store.patchLane(lane.name, undefined, {
			host: "node2",
			remoteSessionDir: join(remoteRoot, lane.originKey, "e1"),
		});
		const reply = await h.manager.progress(lane.originKey, "no proof", { evidence: { toolCallId: "c1" } });
		expect(reply).toStartWith("progress not recorded: ");
		expect(reply).toContain("could not be read");
		expect(h.store.getLane(lane.name)?.meta.evidence).toBeUndefined();
		h.close();
	});

	test("a failed call and a jabbu_* call on the host are refused with a reason", async () => {
		const file = join(home.dir, "remote-lane-session.jsonl");
		const { h, lane } = await laneOnHost(
			file,
			call("bad", "bash") +
				result("bad", "exit 1", { isError: true, toolName: "bash" }) +
				call("own", "jabbu_lane_progress") +
				result("own", "progress recorded", { toolName: "jabbu_lane_progress" }),
		);
		for (const [evidence, reason] of [
			[{ toolCallId: "bad" }, "failed"],
			[{ toolCallId: "own" }, "jabbu tools cannot be evidence"],
		] as Array<[unknown, string]>) {
			const reply = await h.manager.progress(lane.originKey, "no proof", { evidence });
			expect(reply).toStartWith("progress not recorded: ");
			expect(reply).toContain(reason);
		}
		expect(h.store.getLane(lane.name)?.meta.evidence).toBeUndefined();
		h.close();
	});
});
