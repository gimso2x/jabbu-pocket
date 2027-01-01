import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import type { LaneHostOps } from "../src/lanes/host";
import { preserveLaneArtifacts } from "../src/lanes/lane-artifacts";
import { preserveFileEvidence, verifyProgressEvidence } from "../src/lanes/progress-evidence";
import { buildLaneTools } from "../src/lanes/tools";
import { gcSessions } from "../src/ops/gc";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("lane-artifacts", () => {
	// A lane's recorded file evidence is copied to <home>/lanes/<lane>/artifacts/<sha256> before its worktree goes, on every
	// path that removes the worktree (landing, discard, failed launch).

	const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-artifacts-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	const lanesDir = () => join(home.dir, "lanes");
	const artifactsOf = (name: string) => join(lanesDir(), name, "artifacts");

	/** A started lane whose worktree holds `report.txt`, reported as progress evidence. */
	async function laneWithEvidence(h: LaneHarness, repo: string, content = "green\n", commit = false) {
		const lane = await h.manager.start({ title: "proof", cwd: repo, channel: CHANNEL, risk: "L2" });
		await h.settle();
		const worktree = lane.meta.worktree ?? "";
		writeFileSync(join(worktree, "report.txt"), content);
		if (commit) {
			git(worktree, "add", "--", "report.txt");
			git(worktree, "commit", "-q", "-m", "report");
		}
		expect(await h.manager.progress(lane.originKey, "report written", { evidence: { file: "report.txt" } })).toBe(
			"progress recorded",
		);
		return { lane, worktree };
	}

	const historyEvents = (h: LaneHarness, name: string) =>
		(h.store.getLane(name)?.history ?? []).map((entry) => entry.event);

	/** Closes `lane` as a landing would find it: a claim over the committed work, verified by the core. */
	async function claim(h: LaneHarness, lane: { originKey: string }, worktree: string) {
		expect(await h.manager.claimDone(lane.originKey, { repo: worktree, commit: "HEAD", summary: "report" })).toContain(
			"검증 통과",
		);
		await h.settle();
	}

	describe("lane evidence artifacts (AC-2)", () => {
		test("landing keeps the evidence file under its sha256 and the card says so; the worktree is gone", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, { lanesDir: lanesDir() });
			const { lane, worktree } = await laneWithEvidence(h, repo, "green\n", true);
			await claim(h, lane, worktree);
			expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.land?.state).toMatch(/landed|merged-not-pushed/);
			expect(existsSync(worktree)).toBe(false);
			expect(readFileSync(join(artifactsOf(lane.name), sha256("green\n")), "utf8")).toBe("green\n");
			const closed = h.store.getLane(lane.name);
			expect(closed?.meta.evidence).toEqual([{ file: "report.txt", sha256: sha256("green\n"), preserved: true }]);
			const card = buildLaneOutcomeCard(closed as NonNullable<typeof closed>, { kind: "result" });
			expect(card.text).toContain("증거: 파일 report.txt(보존됨)");
			h.close();
		});

		test("discard keeps the file; a changed file is artifact_drift (not copied); the worktree is removed either way", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, { lanesDir: lanesDir() });
			const kept = await laneWithEvidence(h, repo, "one\n", true);
			await claim(h, kept.lane, kept.worktree);
			expect((await h.manager.discard(kept.lane.name)).handled).toBe(true);
			expect(existsSync(kept.worktree)).toBe(false);
			expect(readdirSync(artifactsOf(kept.lane.name))).toEqual([sha256("one\n")]);
			expect(historyEvents(h, kept.lane.name)).not.toContain("artifact_drift");

			const drifted = await laneWithEvidence(h, repo, "two\n", true);
			await claim(h, drifted.lane, drifted.worktree);
			writeFileSync(join(drifted.worktree, "report.txt"), "changed afterwards\n");
			expect((await h.manager.discard(drifted.lane.name)).handled).toBe(true);
			expect(existsSync(drifted.worktree)).toBe(false);
			expect(existsSync(artifactsOf(drifted.lane.name))).toBe(false);
			expect(historyEvents(h, drifted.lane.name)).toContain("artifact_drift");
			expect(h.logs.some((entry) => entry.includes("artifact_drift"))).toBe(true);
			h.close();
		});

		test("a copy that fails is artifact_copy_failed with a warning, and the worktree is still removed", async () => {
			const repo = makeRepo(repos);
			// A regular file where the lanes directory should be: mkdir under it fails.
			const blocker = join(home.dir, "not-a-directory");
			writeFileSync(blocker, "x");
			const h = laneHarness(home.dir, { lanesDir: blocker });
			const { lane, worktree } = await laneWithEvidence(h, repo, "three\n", true);
			await claim(h, lane, worktree);
			expect((await h.manager.discard(lane.name)).handled).toBe(true);
			expect(existsSync(worktree)).toBe(false);
			expect(historyEvents(h, lane.name)).toContain("artifact_copy_failed");
			expect(h.logs.some((entry) => entry.includes("artifact_copy_failed"))).toBe(true);
			expect(h.store.getLane(lane.name)?.meta.evidence?.[0]).not.toHaveProperty("preserved");
			h.close();
		});

		test("a refused launch (failLaunch) keeps the evidence, and the worktree that holds it uncommitted", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, { lanesDir: lanesDir() });
			const { lane, worktree } = await laneWithEvidence(h, repo, "four\n");
			await h.manager.failLaunch(lane.originKey, "refused");
			expect(readFileSync(join(worktree, "report.txt"), "utf8")).toBe("four\n");
			expect(readFileSync(join(artifactsOf(lane.name), sha256("four\n")), "utf8")).toBe("four\n");
			h.close();
		});

		test("gc removes a closed lane's kept evidence past the retention window, never a fresh one", () => {
			const old = join(lanesDir(), "L-old", "artifacts");
			const fresh = join(lanesDir(), "L-fresh", "artifacts");
			for (const dir of [old, fresh]) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "x"), "x");
			}
			const now = Date.now();
			const past = new Date(now - 40 * 24 * 60 * 60 * 1000);
			for (const path of [join(old, "x"), old, join(lanesDir(), "L-old")]) utimesSync(path, past, past);
			const h = laneHarness(home.dir);
			h.close();
			const result = gcSessions({ homeDir: home.dir, retentionDays: 30, now });
			expect(result.laneArtifactsRemoved).toEqual([join(lanesDir(), "L-old")]);
			expect(existsSync(join(lanesDir(), "L-old"))).toBe(false);
			expect(existsSync(fresh)).toBe(true);
			rmSync(lanesDir(), { recursive: true, force: true });
		});

		test("gc reports a lane it cannot read as skipped instead of silently dropping it", () => {
			const deep = join(lanesDir(), "L-deep");
			mkdirSync(deep, { recursive: true });
			// Paths past PATH_MAX make lstat throw (root cannot chmod a directory unreadable):
			// 25 levels of 200-char names push the walk past 4096 bytes. The tree is built by
			// bash cds down one relative name at a time: neither an absolute path past PATH_MAX
			// nor Node's chdir (which getcwd's afterwards) can go that deep, and dash's cd cannot.
			const name = "d".repeat(200);
			expect(
				Bun.spawnSync(["bash", "-c", 'for i in $(seq 1 25); do mkdir "$1" && cd "$1" || exit 1; done', "bash", name], {
					cwd: deep,
				}).exitCode,
			).toBe(0);
			const h = laneHarness(home.dir);
			h.close();
			const result = gcSessions({ homeDir: home.dir, retentionDays: 30, now: Date.now() });
			expect(result.laneArtifactsRemoved).toEqual([]);
			expect(result.laneArtifactsSkipped).toEqual([deep]);
			expect(existsSync(deep)).toBe(true);
			rmSync(lanesDir(), { recursive: true, force: true });
		});
	});

	describe("remote evidence artifacts (r66 F2)", () => {
		const sha256bytes = (data: Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

		/** `preserveLaneArtifacts` over fake remote ops: the hash says what the file is, the read says what can be pulled. */
		async function preserveRemote(content: Uint8Array, recordedSha: string, read: LaneHostOps["readBytes"]) {
			const events: string[] = [];
			const lane = { name: "demo", cwd: "/srv/wt", meta: { evidence: [{ file: "report.txt", sha256: recordedSha }] } };
			const store = {
				getLane: () => lane,
				patchLane: (_name: string, event?: { event: string }, meta?: Record<string, unknown>) => {
					if (event?.event !== undefined) events.push(event.event);
					if (meta?.evidence !== undefined) lane.meta.evidence = meta.evidence as typeof lane.meta.evidence;
					return lane;
				},
			};
			const ops = {
				readBytes: read,
				hashFile: async () => ({ ok: true, value: sha256bytes(content) }),
			} as unknown as LaneHostOps;
			await preserveLaneArtifacts(
				{ store: store as never, log: { warn: () => undefined }, lanesDir: lanesDir() },
				"demo",
				"/srv/wt",
				ops,
			);
			return events;
		}

		test("a file that grew past the read cap but kept its hash is a copy failure, not drift", async () => {
			const content = new Uint8Array(100_000).fill(7);
			const events = await preserveRemote(content, sha256bytes(content), async () => ({
				ok: false,
				error: "/srv/wt/report.txt is too large to read",
			}));
			expect(events).toEqual(["artifact_copy_failed"]);
			expect(existsSync(artifactsOf("demo"))).toBe(false);
		});

		test("a file whose hash changed is still artifact_drift", async () => {
			const content = new TextEncoder().encode("changed\n");
			const events = await preserveRemote(content, sha256("one\n"), async () => ({
				ok: true,
				value: content,
			}));
			expect(events).toEqual(["artifact_drift"]);
			expect(existsSync(artifactsOf("demo"))).toBe(false);
		});
	});
});

const tempDir = useTempDirs();

const root = tempDir("jabbu-preserve-evidence-");
const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A worktree holding `a.txt` with the recorded hash, and an artifacts dir with a link/FIFO planted at the old fixed temp name. */
function rig(
	name: string,
	plant: "symlink" | "fifo" | "",
): {
	worktree: string;
	artifacts: string;
	sha256: string;
	sentinel: string;
} {
	const dir = join(root, name);
	const worktree = join(dir, "wt");
	const artifacts = join(dir, "artifacts");
	mkdirSync(worktree, { recursive: true });
	mkdirSync(artifacts, { recursive: true });
	const content = "evidence bytes\n";
	writeFileSync(join(worktree, "a.txt"), content);
	const sha256 = sha256Of(content);
	const sentinel = join(dir, "sentinel");
	writeFileSync(sentinel, "do not touch\n");
	if (plant === "symlink") symlinkSync(sentinel, join(artifacts, `${sha256}.tmp`));
	if (plant === "fifo") Bun.spawnSync(["mkfifo", join(artifacts, `${sha256}.tmp`)]);
	return { worktree, artifacts, sha256, sentinel };
}

describe("preserveFileEvidence temp staging (r45 F2)", () => {
	test("a symlink at the old fixed temp name is never followed: the sentinel stays, the artifact is a regular file", async () => {
		const { worktree, artifacts, sha256, sentinel } = rig("symlink", "symlink");
		const result = await preserveFileEvidence(worktree, artifacts, [{ file: "a.txt", sha256 }]);
		expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
		const target = join(artifacts, sha256);
		expect(lstatSync(target).isSymbolicLink()).toBe(false);
		expect(lstatSync(target).isFile()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("evidence bytes\n");
		expect(result.problems).toEqual([]);
		expect(result.evidence).toEqual([{ file: "a.txt", sha256, preserved: true }]);
	});

	test("a FIFO at the old fixed temp name never blocks the copy", async () => {
		const { worktree, artifacts, sha256, sentinel } = rig("fifo", "fifo");
		// A regression hangs on the planted FIFO instead of failing: bound the wait.
		const result = await within(
			preserveFileEvidence(worktree, artifacts, [{ file: "a.txt", sha256 }]),
			5000,
			"preserveFileEvidence to pass the planted FIFO",
		);
		expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
		expect(readFileSync(join(artifacts, sha256), "utf8")).toBe("evidence bytes\n");
		expect(result.problems).toEqual([]);
	});
});

describe("lane-progress-toolcall", () => {
	// `jabbu_lane_progress` evidence `{ toolCallId }`: a finished, successful, non-jabbu tool call of the lane session.

	const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-toolcall-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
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

	async function laneWithSession(transcript: string) {
		const file = join(home.dir, "lane-session.jsonl");
		writeFileSync(file, transcript);
		const store = new FakeSessionStore();
		const h = laneHarness(home.dir, {
			driver: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store, holdTurns: true, sessionFile: file }),
		});
		const lane = await h.manager.start({ title: "research", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		return { h, lane };
	}

	describe("lane progress: tool call evidence (AC-1)", () => {
		test("a finished successful tool call is recorded as { toolCallId, tool, sha256(result) }", async () => {
			const { h, lane } = await laneWithSession(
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

		test("the tool name falls back to the assistant's call when the result does not carry it", async () => {
			const { h, lane } = await laneWithSession(call("c2", "grep") + result("c2", "3 hits"));
			await h.manager.progress(lane.originKey, "searched", { evidence: { toolCallId: "c2" } });
			expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toMatchObject({ toolCallId: "c2", tool: "grep" });
			h.close();
		});

		test("a failed call, a jabbu_* call, an unfinished call, an unknown id and file+toolCallId are refused with a reason", async () => {
			const { h, lane } = await laneWithSession(
				call("bad", "bash") +
					result("bad", "exit 1", { isError: true, toolName: "bash" }) +
					call("own", "jabbu_lane_progress") +
					result("own", "progress recorded", { toolName: "jabbu_lane_progress" }) +
					call("board", "jabbu_board_post") +
					result("board", "posted") +
					call("running", "bash"),
			);
			const before = h.store.getLane(lane.name);
			const cases: Array<[unknown, string]> = [
				[{ toolCallId: "bad" }, "failed"],
				[{ toolCallId: "own" }, "jabbu tools cannot be evidence"],
				[{ toolCallId: "board" }, "jabbu tools cannot be evidence"],
				[{ toolCallId: "running" }, "no finished tool call"],
				[{ toolCallId: "nope" }, "no finished tool call"],
				[{ toolCallId: "" }, "non-empty"],
				[{ toolCallId: 7 }, "non-empty"],
				[{ toolCallId: "bad", file: "x.txt" }, "not both"],
			];
			for (const [evidence, reason] of cases) {
				const reply = await h.manager.progress(lane.originKey, "no proof", { evidence });
				expect(reply).toStartWith("progress not recorded: ");
				expect(reply).toContain(reason);
			}
			expect(h.store.getLane(lane.name)?.meta.milestone).toBe(before?.meta.milestone);
			expect(h.store.getLane(lane.name)?.meta.evidence).toBeUndefined();
			h.close();
		});

		test("the lane host tool passes toolCallId through to the manager", async () => {
			const { h, lane } = await laneWithSession(call("c3", "read") + result("c3", "contents", { toolName: "read" }));
			const [progress] = buildLaneTools(h.manager, lane.originKey);
			const reply = await progress?.execute(
				{ text: "read it", evidence: { toolCallId: "c3" } },
				{ signal: new AbortController().signal },
			);
			expect(reply).toBe("progress recorded");
			h.close();
		});

		// Round 35 F4: a wrong-typed needsOwner is a type error, not a silent downgrade to a milestone —
		// the owner question would otherwise never be asked while the reply says "progress recorded".
		test("a wrong-typed needsOwner refuses instead of recording a plain milestone", async () => {
			const { h, lane } = await laneWithSession(call("c4", "bash") + result("c4", "ok", { toolName: "bash" }));
			const [progress] = buildLaneTools(h.manager, lane.originKey);
			for (const bad of ["true", 1]) {
				await expect(
					progress?.execute({ text: "decide this", needsOwner: bad }, { signal: new AbortController().signal }),
				).rejects.toThrow("needsOwner must be true or false");
			}
			expect(h.store.getLane(lane.name)?.meta.milestone).toBeUndefined();
			h.close();
		});
	});

	describe.skipIf(process.platform === "win32")("verifyProgressEvidence atomic open", () => {
		const dirs = useTempDirs();

		test("rejects symlinks and FIFOs without hanging and hashes regular files cleanly", async () => {
			const worktree = dirs("jabbu-evidence-open-");
			const file = join(worktree, "ok.txt");
			writeFileSync(file, "verified-bytes\n");
			symlinkSync(file, join(worktree, "sym.txt"));
			expect(Bun.spawnSync(["mkfifo", join(worktree, "pipe.txt")]).exitCode).toBe(0);

			const okRes = await verifyProgressEvidence(worktree, { file: "ok.txt" });
			expect(okRes).toEqual({
				ok: true,
				value: {
					file: "ok.txt",
					sha256: createHash("sha256").update("verified-bytes\n").digest("hex"),
				},
			});

			const symRes = await verifyProgressEvidence(worktree, { file: "sym.txt" });
			expect(symRes).toEqual({ ok: false, reason: "evidence.file is a symbolic link: sym.txt" });

			const fifoRes = await within(
				verifyProgressEvidence(worktree, { file: "pipe.txt" }),
				5000,
				"verifyProgressEvidence to reject FIFO without blocking",
			);
			expect(fifoRes).toEqual({ ok: false, reason: "evidence.file is not a regular file: pipe.txt" });
		});
	});
});
