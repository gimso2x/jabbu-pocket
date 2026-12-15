// 회귀 시험: 운영 로그 결함 D1~D6 (스펙 completeness-10). 결함마다 이름이 D<번호>로 시작한다.

import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { COUNCIL_CONTEXT_FILE, createCouncilService } from "../src/daemon/daemon-council";
import { DaemonStore } from "../src/daemon/daemon-store";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import { setLocalHerdrBin } from "../src/dispatch/omp";
import { preserveLaneArtifacts } from "../src/lanes/lane-artifacts";
import { cleanupStartLeftovers } from "../src/lanes/manager-host";
import { buildClosedLaneQuestion } from "../src/lanes/trigger";
import type { GitRunner } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { HERDR_HEALTH_CHECK_MS } from "../src/ops/herdr-health";
import { buildStatus, readStatusFromDb } from "../src/ops/status";
import { redact } from "../src/redact";
import { type InboundConflict, openStore, type Store } from "../src/store/db";
import type { LaneRow } from "../src/store/lane-rows";
import type { TaskHostOps } from "../src/tasks/host";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// ---- from test/completeness-defects.d1d3.test.ts ----
describe("ledger identity and failure reason", () => {
	let dir: string;
	let dbPath: string;
	let clock: FakeClock;
	const opened: Store[] = [];

	function d1Open(onInboundConflict?: (info: InboundConflict) => void): Store {
		const store = openStore({
			timezone: "Asia/Seoul",
			path: dbPath,
			clock,
			redact: (s) => s,
			...(onInboundConflict ? { hooks: { onInboundConflict } } : {}),
		});
		opened.push(store);
		return store;
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-d1d3-"));
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock(Date.now() - 25 * 3_600_000);
	});
	afterEach(() => {
		for (const s of opened.splice(0)) {
			try {
				s.close();
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	describe("D1 identical re-delivery", () => {
		const raw = "what is the state of this lane?";
		const wrapped = buildClosedLaneQuestion(raw);

		test("D1 wrapped stored vs raw incoming is not a conflict", () => {
			const seen: InboundConflict[] = [];
			const store = d1Open((info) => seen.push(info));
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: wrapped, identityText: raw });
			const again = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: raw });
			expect(again).toMatchObject({ inserted: false, conflict: false });
			expect(seen).toEqual([]);
		});

		test("D1 wrapped stored vs wrapped incoming, and raw stored vs wrapped incoming, are not conflicts", () => {
			const seen: InboundConflict[] = [];
			const store = d1Open((info) => seen.push(info));
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: wrapped, identityText: raw });
			expect(
				store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: wrapped, identityText: raw }).conflict,
			).toBe(false);
			store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: raw });
			expect(
				store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: wrapped, identityText: raw }).conflict,
			).toBe(false);
			expect(seen).toEqual([]);
		});

		test("D1 a wrapped !followup stored vs the raw !followup incoming is not a conflict", () => {
			const store = d1Open();
			store.ensureOrigin("o1", "/s/o1");
			const text = "!followup check the docs";
			store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: buildClosedLaneQuestion(text),
				identityText: text,
			});
			expect(store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: text }).conflict).toBe(false);
		});

		test("D1 a different text is a conflict naming field text; hashes are of the compared values", () => {
			const seen: InboundConflict[] = [];
			const store = d1Open((info) => seen.push(info));
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: wrapped, identityText: raw });
			const other = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "something else" });
			expect(other.conflict).toBe(true);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.fields).toEqual(["text"]);
			expect(seen[0]?.storedLength).toBe(raw.length);
			expect(seen[0]?.newLength).toBe("something else".length);
			expect(seen[0]?.storedSha).not.toBe(seen[0]?.newSha);
		});

		test("D1 a different origin or thread is a conflict naming that field only", () => {
			const seen: InboundConflict[] = [];
			const store = d1Open((info) => seen.push(info));
			store.ensureOrigin("o1", "/s/o1");
			store.ensureOrigin("o2", "/s/o2");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: raw, threadRef: "t1" });
			expect(
				store.recordInbound({ originKey: "o2", platformMessageId: "m1", textRef: raw, threadRef: "t1" }).conflict,
			).toBe(true);
			expect(
				store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: raw, threadRef: "t2" }).conflict,
			).toBe(true);
			expect(seen.map((s) => s.fields)).toEqual([["origin"], ["thread"]]);
		});

		test("D1 the daemon warning carries field=<names>", () => {
			const lines: string[] = [];
			const log = createLogger({ sink: (l) => lines.push(l), clock, redact: (s) => s });
			const store = new DaemonStore(
				dbPath,
				clock,
				() => {},
				() => {},
				log,
				{},
				"Asia/Seoul",
			);
			opened.push(store);
			store.ensureOrigin("o1", "/s/o1");
			store.ensureOrigin("o2", "/s/o2");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: raw });
			store.recordInbound({ originKey: "o2", platformMessageId: "m1", textRef: "changed" });
			const line = lines.find((l) => l.includes("event=inbound_identity_conflict"));
			expect(line).toContain('field="origin,text"'); // the logger quotes a value holding a comma
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: raw, threadRef: "t9" });
			expect(lines.at(-1)).toContain("field=thread ");
			store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: wrapped, identityText: raw });
			store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: raw });
			expect(lines.filter((l) => l.includes("event=inbound_identity_conflict"))).toHaveLength(2);
		});
	});

	describe("D3 failure reason", () => {
		function d3Fail(store: Store, id: string, reason: string | undefined): void {
			store.recordInbound({ originKey: "o1", platformMessageId: id, textRef: "x" });
			store.markDispatched(id, { opRef: `op-${id}`, entryCursor: null });
			store.recordTurnFailure({ originKey: "o1", opRef: `op-${id}`, threadRef: "t", notice: "failed" }, reason);
		}

		test("D3 a failed turn stores its reason and status counts them by reason on both paths", () => {
			const store = d1Open();
			store.ensureOrigin("o1", "/s/o1");
			clock.advance(25 * 3_600_000);
			d3Fail(store, "a", "transient");
			d3Fail(store, "b", "transient");
			d3Fail(store, "c", "omp_exited");
			d3Fail(store, "d", undefined);
			expect(store.getInbound("a")?.state).toBe("failed_notified");
			const raw = new Database(dbPath, { readonly: true });
			expect(raw.query("SELECT fail_reason AS r FROM inbound WHERE platform_message_id = 'a'").get()).toEqual({
				r: "transient",
			});
			raw.close();
			const expected = { transient: 2, omp_exited: 1, unknown: 1 };
			const live = buildStatus(store, "v", "Asia/Seoul", () => ({ ompPid: null, busy: false }));
			expect(live.inboundFailures24h).toEqual(expected);
			expect(readStatusFromDb(dbPath, "v", "Asia/Seoul").inboundFailures24h).toEqual(expected);
		});

		test("D3 failures older than 24h are not counted; NULL and empty reasons count as unknown", () => {
			const store = d1Open();
			store.ensureOrigin("o1", "/s/o1");
			d3Fail(store, "old", "auth");
			clock.advance(25 * 3_600_000);
			d3Fail(store, "new", "auth");
			d3Fail(store, "nul", undefined);
			d3Fail(store, "emp", "");
			const report = readStatusFromDb(dbPath, "v", "Asia/Seoul");
			expect(report.inboundFailures24h).toEqual({ auth: 1, unknown: 2 });
		});

		test("D3 a database that predates the column reports an empty map", () => {
			const db = new Database(dbPath, { create: true, strict: true });
			db.run(
				"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY, platform_message_id TEXT, origin_key TEXT, state TEXT, created_at INTEGER, dispatched_at INTEGER, last_event_at INTEGER)",
			);
			db.run("CREATE TABLE deliveries (state TEXT)");
			db.run("CREATE TABLE origins (origin_key TEXT, epoch INTEGER)");
			db.run("INSERT INTO inbound VALUES (1, 'x', 'o1', 'failed_notified', ?, NULL, NULL)", [Date.now()]);
			db.close();
			expect(readStatusFromDb(dbPath, "v", "Asia/Seoul").inboundFailures24h).toEqual({});
		});
	});
});

// ---- from test/completeness-defects.d2.test.ts ----
const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH_A = "111111111111111111";
const CH_B = "222222222222222222";

/** A transport whose reactions report an exhausted bucket (300 ms) and refuse, like the REST layer, while it runs. */
function d2Setup() {
	let now = 1_800_000_000_000;
	const transport = new FakeDiscordTransport({ botUserId: BOT });
	for (const id of [CH_A, CH_B]) transport.setChannel({ id, type: 0, guildId: GUILD });
	const blockedUntil = new Map<string, number>();
	const refused: string[] = [];
	const waits: number[] = [];
	transport.addReaction = async (args) => {
		const until = blockedUntil.get(args.channelId) ?? 0;
		if (until > now) {
			refused.push(args.channelId);
			throw new DiscordRateLimitedError(until - now);
		}
		transport.calls.push({ method: "addReaction", ...args });
		blockedUntil.set(args.channelId, now + 300);
		return { remaining: 0, resetAfterMs: 300 };
	};
	const deliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };
	const core: CoreSink = {
		onInbound: () => undefined,
		onCommand: () => undefined,
		onAction: () => {},
		knowsThread: () => false,
		hasInbound: () => false,
		inboundOrigin: () => undefined,
	};
	const logs: string[] = [];
	const adapter = new DiscordAdapter({
		channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
		core,
		deliveries,
		ownerUserId: OWNER,
		clock: { now: () => now },
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		reactionWait: async (ms: number) => {
			waits.push(ms);
			now += ms;
		},
	});
	let seq = 0n;
	const post = async (channelId: string) => {
		seq += 1n;
		await transport.emitMessage({
			id: String(700_000_000_000_000_000n + seq),
			channel_id: channelId,
			guild_id: GUILD,
			author: { id: OWNER },
			content: `<@${BOT}> hi`,
			type: 0,
		});
	};
	return { adapter, transport, post, refused, waits, logs, tick: () => now };
}

describe("D2 reaction pacing per channel bucket", () => {
	test("D2 five reactions on one channel all succeed, waiting 300 ms between them, none rate limited", async () => {
		const s = d2Setup();
		await s.adapter.start();
		for (let i = 0; i < 5; i++) await s.post(CH_A);
		expect(s.transport.calls.filter((c) => c.method === "addReaction")).toHaveLength(5);
		expect(s.refused).toHaveLength(0);
		expect(s.logs.some((l) => l.includes("discord_rate_limited"))).toBe(false);
		expect(s.waits).toEqual([300, 300, 300, 300]);
	});

	test("D2 a reaction on another channel does not wait while the first channel is blocked", async () => {
		const s = d2Setup();
		await s.adapter.start();
		await s.post(CH_A);
		await s.post(CH_A);
		expect(s.waits).toEqual([300]);
		await s.post(CH_B);
		expect(s.waits).toEqual([300]);
		const sent = s.transport.calls.filter((c) => c.method === "addReaction");
		expect(sent.map((c) => (c as { channelId: string }).channelId)).toEqual([CH_A, CH_A, CH_B]);
		expect(s.refused).toHaveLength(0);
	});
});

// ---- from test/completeness-defects.d4.test.ts ----
const D4_SHA = "0123456789abcdef0123456789abcdef01234567";
const D4_BASE = "fedcba9876543210fedcba9876543210fedcba98";

function d4LaneRow(meta: Partial<LaneRow["meta"]> = {}): LaneRow {
	return {
		name: "L-1",
		title: "lane",
		threadRef: "thread-1",
		originKey: "lane:origin",
		cwd: "/wt",
		sessionDir: "/sessions",
		status: "working",
		history: [],
		meta: {
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			laneId: "L-1",
			repo: "/repo",
			worktree: "/gone-wt",
			branch: "lane/L-1",
			baseBranch: "main",
			...meta,
		},
		createdAt: 0,
		updatedAt: 0,
	};
}

/** Fake git: the worktree path is gone (`-C /gone-wt` fails); the branch ref resolves unless `branchGone`. */
function d4Git(branchGone = false): { git: GitRunner; calls: string[] } {
	const calls: string[] = [];
	const git: GitRunner = async (args) => {
		const joined = args.join(" ");
		calls.push(joined);
		if (args[1] === "/gone-wt")
			return { code: 128, stdout: "", stderr: "fatal: cannot change to '/gone-wt': No such file or directory" };
		if (joined.includes("rev-parse refs/heads/lane/L-1")) {
			return branchGone
				? { code: 128, stdout: "", stderr: "fatal: ambiguous argument 'refs/heads/lane/L-1'" }
				: { code: 0, stdout: `${D4_SHA}\n`, stderr: "" };
		}
		if (joined.includes("merge-base")) return { code: 0, stdout: `${D4_BASE}\n`, stderr: "" };
		if (args.includes(`${D4_BASE}..${D4_SHA}`))
			return {
				code: 0,
				stdout: args.includes("--stat") ? " x.ts | 1 +\n" : "diff --git a/x.ts b/x.ts\n+1\n",
				stderr: "",
			};
		return { code: 0, stdout: "", stderr: "" };
	};
	return { git, calls };
}

function d4Harness(lane: LaneRow, git: GitRunner) {
	const home = mkdtempSync(join(tmpdir(), "d4-council-"));
	const prompts: string[] = [];
	const warns: string[] = [];
	const ctx = {
		options: { config: { homeDir: home, timezone: "UTC", council: { models: ["a/one", "b/two"] } } },
		clock: { now: () => 1_000 },
		frozen: () => undefined,
		store: {
			getLaneByOrigin: () => lane,
			getLaneByThread: () => undefined,
			addDailyUsage: () => {},
			dailyCost: () => 0,
			recordAnswer: () => {},
		},
		log: { info: () => {}, warn: (event: string) => void warns.push(event) },
	} as unknown as DaemonContext;
	const stdout = JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
	});
	const service = createCouncilService(
		ctx,
		async (cmd) => {
			prompts.push(cmd.at(-1) ?? "");
			return { code: 0, stdout, timedOut: false } as never;
		},
		git,
	);
	return { service, prompts, warns, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

describe("D4 council lane context without a worktree", () => {
	test("D4 a deleted worktree falls back to the lane branch: no skip warning, header names branch, sha and the missing worktree", async () => {
		const { git, calls } = d4Git();
		const h = d4Harness(d4LaneRow(), git);
		try {
			const reply = await h.service.request("lane:origin", "thread-1", "Q?");
			expect(reply).toContain(`커밋 \`${D4_SHA.slice(0, 12)}\``);
			await h.service.idle();
			expect(h.warns).not.toContain("council_lane_context_skipped");
			const prompt = h.prompts[0] ?? "";
			expect(prompt).toContain("브랜치 lane/L-1");
			expect(prompt).toContain(D4_SHA);
			expect(prompt).toContain("worktree 없음");
			expect(prompt).toContain(COUNCIL_CONTEXT_FILE);
			expect(calls.some((c) => c.includes("status --porcelain") && !c.startsWith("-C /gone-wt"))).toBe(false);
		} finally {
			h.cleanup();
		}
	});

	test("D4 a worktree-less lane whose branch does not resolve either still warns and runs a plain council", async () => {
		const h = d4Harness(d4LaneRow(), d4Git(true).git);
		try {
			const reply = await h.service.request("lane:origin", "thread-1", "Q?");
			expect(reply).not.toContain("레인 `");
			await h.service.idle();
			expect(h.warns).toContain("council_lane_context_skipped");
		} finally {
			h.cleanup();
		}
	});

	test("D4 a lane with neither worktree nor branch keeps the skip warning", async () => {
		const h = d4Harness(d4LaneRow({ worktree: undefined, branch: undefined }), d4Git().git);
		try {
			await h.service.request("lane:origin", "thread-1", "Q?");
			await h.service.idle();
			expect(h.warns).toContain("council_lane_context_skipped");
		} finally {
			h.cleanup();
		}
	});

	for (const landState of ["landed", "discarded"] as const) {
		test(`D4 a closed ${landState} lane looked up by thread from a regular chat origin skips without warning`, async () => {
			const closed: LaneRow = {
				...d4LaneRow(),
				status: "closed",
				meta: { ...d4LaneRow().meta, land: { state: landState, attempts: 0 } },
			};
			const home = mkdtempSync(join(tmpdir(), `d4-council-${landState}-`));
			const warns: string[] = [];
			const ctx = {
				options: { config: { homeDir: home, timezone: "UTC", council: { models: ["a/one", "b/two"] } } },
				clock: { now: () => 1_000 },
				frozen: () => undefined,
				store: {
					getLaneByOrigin: () => undefined,
					getLaneByThread: () => closed,
					addDailyUsage: () => {},
					dailyCost: () => 0,
					recordAnswer: () => {},
				},
				log: { info: () => {}, warn: (event: string) => void warns.push(event) },
			} as unknown as DaemonContext;
			const stdout = JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
			});
			const service = createCouncilService(
				ctx,
				async () => ({ code: 0, stdout, timedOut: false }) as never,
				d4Git(true).git,
			);
			try {
				const reply = await service.request("discord/ch/1/t/2", "thread-1", "Q?");
				expect(reply).not.toContain("레인 `");
				await service.idle();
				expect(warns).not.toContain("council_lane_context_skipped");
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		});
	}

	test("D4 an open lane looked up by thread from a regular chat origin still attaches lane context", async () => {
		const home = mkdtempSync(join(tmpdir(), "d4-council-open-thread-"));
		const warns: string[] = [];
		const ctx = {
			options: { config: { homeDir: home, timezone: "UTC", council: { models: ["a/one", "b/two"] } } },
			clock: { now: () => 1_000 },
			frozen: () => undefined,
			store: {
				getLaneByOrigin: () => undefined,
				getLaneByThread: () => d4LaneRow(),
				addDailyUsage: () => {},
				dailyCost: () => 0,
				recordAnswer: () => {},
			},
			log: { info: () => {}, warn: (event: string) => void warns.push(event) },
		} as unknown as DaemonContext;
		const stdout = JSON.stringify({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
		});
		const service = createCouncilService(ctx, async () => ({ code: 0, stdout, timedOut: false }) as never, d4Git().git);
		try {
			const reply = await service.request("discord/ch/1/t/2", "thread-1", "Q?");
			expect(reply).toContain(`커밋 \`${D4_SHA.slice(0, 12)}\``);
			await service.idle();
			expect(warns).not.toContain("council_lane_context_skipped");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

// ---- from test/completeness-defects.d5.test.ts ----
const tempDir = useTempDirs();
const repos: string[] = [];
afterAll(() => {
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

const d5Sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A lane row whose evidence lists `files` (relative names), plus the warn log and history the store recorded. */
function d5Rig(cwd: string, worktree: string, files: string[], text: string, extra: { preserved?: boolean } = {}) {
	const warns: string[] = [];
	const history: string[] = [];
	const lane = {
		name: "demo",
		cwd,
		meta: { worktree, evidence: files.map((file) => ({ file, sha256: d5Sha(text), ...extra })) },
	};
	const deps = {
		store: {
			getLane: () => lane,
			patchLane: (_name: string, entry?: { event: string }, meta?: Record<string, unknown>) => {
				if (entry !== undefined) history.push(entry.event);
				if (meta?.evidence !== undefined) lane.meta.evidence = meta.evidence as typeof lane.meta.evidence;
				return lane;
			},
		} as never,
		log: { warn: (event: string) => void warns.push(event) },
		lanesDir: join(tempDir("d5-home-"), "lanes"),
	};
	return { lane, deps, warns, history };
}

describe("D5 artifact_drift is one verdict per file and looks in the lane work folder", () => {
	test("D5 a file inside the lane cwd (a sub folder of the worktree) is found: no artifact_drift, bytes preserved", async () => {
		const worktree = tempDir("d5-wt-");
		const cwd = join(worktree, "sub");
		mkdirSync(cwd);
		writeFileSync(join(cwd, "report.txt"), "green\n");
		const rig = d5Rig(cwd, worktree, ["report.txt"], "green\n");
		await preserveLaneArtifacts(rig.deps, "demo", worktree);
		expect(rig.warns).toEqual([]);
		expect(rig.history).toEqual([]);
		expect(rig.lane.meta.evidence).toEqual([{ file: "report.txt", sha256: d5Sha("green\n"), preserved: true }]);
	});

	test("D5 a path that escapes the work folder is still drift", async () => {
		const worktree = tempDir("d5-wt-");
		const outside = tempDir("d5-outside-");
		writeFileSync(join(outside, "secret.txt"), "green\n");
		const rig = d5Rig(worktree, worktree, [join(outside, "secret.txt")], "green\n");
		await preserveLaneArtifacts(rig.deps, "demo", worktree);
		expect(rig.warns).toEqual(["artifact_drift"]);
	});

	test("D5 a missing file listed twice yields exactly one artifact_drift log and one history entry", async () => {
		const worktree = tempDir("d5-wt-");
		const rig = d5Rig(worktree, worktree, ["gone.txt", "gone.txt"], "x\n");
		await preserveLaneArtifacts(rig.deps, "demo", worktree);
		expect(rig.warns).toEqual(["artifact_drift"]);
		expect(rig.history).toEqual(["artifact_drift"]);
	});

	test("D5 an entry already preserved is not re-verified after its worktree is gone", async () => {
		const worktree = join(tempDir("d5-wt-"), "removed");
		const rig = d5Rig(worktree, worktree, ["gone.txt"], "x\n", { preserved: true });
		await preserveLaneArtifacts(rig.deps, "demo", worktree);
		expect(rig.warns).toEqual([]);
		expect(rig.history).toEqual([]);
	});

	test("D5 the retried removal of a refused start does not record the same drift again", async () => {
		const repo = makeRepo(repos);
		git(repo, "branch", "lane-d5");
		const worktree = join(tempDir("d5-wt-"), "removed");
		const rig = d5Rig(worktree, worktree, ["gone.txt"], "x\n");
		const ops = {
			removeWorktree: async () => undefined,
			hashFile: async () => ({ ok: true, value: undefined }),
		} as unknown as TaskHostOps;
		await cleanupStartLeftovers(rig.deps, ops, { repo, worktree, branch: "lane-d5", laneId: "demo" });
		expect(rig.warns.filter((event) => event === "artifact_drift")).toEqual(["artifact_drift"]);
		expect(rig.history).toEqual(["artifact_drift"]);
		rmSync(repo, { recursive: true, force: true });
	});
});

// ---- from test/completeness-defects.d6.test.ts ----
type D6Result = { code: number | null; stdout: string; stderr?: string; timedOut: boolean };
const D6_MISSING: D6Result = {
	code: null,
	stdout: "",
	stderr: 'spawn_failed: Executable not found in $PATH: "herdr"',
	timedOut: false,
};
const D6_TIMEOUT: D6Result = { code: null, stdout: "", timedOut: true };
const D6_RUNNING: D6Result = { code: 0, stdout: "status: running\n", timedOut: false };

describe("D6 herdr_health_failed logs once per cause", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	beforeEach(() => {
		home = makeHome("jabbu-d6-");
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		setLocalHerdrBin(undefined);
		home.remove();
	});

	async function d6Boot() {
		const lines: string[] = [];
		const clock = { ms: Date.UTC(2026, 11, 14) };
		let next: D6Result = D6_MISSING;
		daemon = testDaemon({
			herdrRun: async () => next,
			config: { ...home.config, herdr: {} },
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock: { now: () => clock.ms },
			log: createLogger({ sink: (line) => void lines.push(line), clock: { now: () => clock.ms }, redact }),
			bootId: "boot-d6",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
		});
		await daemon.start();
		const warns = () => lines.filter((l) => l.includes("event=herdr_health_failed"));
		/** `count` checks, one every health interval, each answering `result`. */
		const run = async (result: D6Result, count: number) => {
			next = result;
			for (let i = 0; i < count; i++) {
				clock.ms += HERDR_HEALTH_CHECK_MS;
				await daemon?.checkHerdrHealth();
			}
		};
		return { run, warns };
	}

	test("D6 twelve checks in an hour with the same cause warn once", async () => {
		const { run, warns } = await d6Boot();
		await run(D6_MISSING, 12);
		expect(warns()).toHaveLength(1);
		expect(warns()[0]).toContain("fails=1");
	});

	test("D6 a different cause warns again once", async () => {
		const { run, warns } = await d6Boot();
		await run(D6_MISSING, 3);
		await run(D6_TIMEOUT, 3);
		expect(warns()).toHaveLength(2);
		expect(warns()[1]).toContain("timed_out");
	});

	test("D6 a success resets the latch so the same cause warns again", async () => {
		const { run, warns } = await d6Boot();
		await run(D6_MISSING, 2);
		await run(D6_RUNNING, 1);
		await run(D6_MISSING, 2);
		expect(warns()).toHaveLength(2);
		expect(warns()[1]).toContain("fails=1");
	});
});
