import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscordChannelConfig } from "../src/config";
import { wrapQuoted } from "../src/core/normalize";
import { openBotStore } from "../src/core/origin";
import { COMMAND_TEXT } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { PENDING_ALERT_AFTER } from "../src/daemon/daemon-constants";
import { buildLaneOutcomeCard, type LaneCardView } from "../src/lanes/card";
import { classifyLaneControl } from "../src/lanes/control";
import { laneLandBlockers } from "../src/lanes/land";
import { CLAIM_GRACE_MS, PROGRESS_INTERVAL_MS } from "../src/lanes/manager-constants";
import { type FenceStore, fenceUncertain, uncertainCount } from "../src/lanes/send-fence";
import type { VerifyResult } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { collectGates, LANE_STUCK_MS, ORIGIN_SILENT_MS } from "../src/ops/gates";
import { redact } from "../src/redact";
import { INJECTION_WARNING_HEAD } from "../src/safety/injection";
import type { InboundRow } from "../src/store/db-rows";
import type { LaneRow } from "../src/store/lane-rows";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

describe("lane-pause", () => {
	// Lane pause/resume: the code — never a model — decides from an exact phrase
	// match, the registry row `paused` is the single source of the hold, the turn is aborted and only a re-read state
	// (registry paused · no turn · omp settled) is reported as stopped. Everything git-related stays on this machine.

	const clock = { now: () => Date.now() };

	let home: TestHome;
	let repos: string[];
	let scratch: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-pause-home-");
		repos = [];
		scratch = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});

	/** Resolves once `cond` holds; microtask polling only (a settle bound, never a fixed wait). */
	async function until(cond: () => boolean, tries = 200): Promise<void> {
		for (let i = 0; !cond() && i < tries; i++) await Promise.resolve();
		expect(cond()).toBeTrue();
	}

	/** A driver whose omp process does not go down: the abort lands but `stop()` fails. */
	class UnstoppableDriver extends FakeOmpDriver {
		stops = 0;
		override async stop(): Promise<void> {
			this.stops += 1;
			throw new Error("kill refused");
		}
	}

	describe("classifyLaneControl: exact phrase match only (AC-1)", () => {
		test("the listed phrases pause (whitespace, trailing .!?~, case-insensitive)", () => {
			for (const text of [
				"멈춰",
				"멈춰줘",
				"멈춰봐",
				"잠깐",
				"잠깐만",
				"잠시만",
				"그만",
				"그만해",
				"일시정지",
				"중단",
				"중지",
				"stop",
				"pause",
				"!pause",
				"멈춰?",
				"잠깐?",
				"잠시만!",
				"그만해.",
				"STOP",
				"Pause~",
				"  멈춰  ",
				"중단!",
			]) {
				expect(classifyLaneControl(text)).toBe("pause");
			}
		});

		test("the listed phrases resume", () => {
			for (const text of [
				"계속",
				"계속해",
				"계속해줘",
				"재개",
				"재개해",
				"continue",
				"!unpause",
				"계속!",
				"CONTINUE",
			]) {
				expect(classifyLaneControl(text)).toBe("resume");
			}
		});

		test("anything else is an ordinary message, not a control", () => {
			for (const text of [
				"잠깐 이거 확인해줘",
				"멈추지 말고 계속 해",
				"멈춰야 하나?",
				"!resume",
				"",
				"   ",
				"!pause now",
				"멈춰 주세요",
				"잠깐만요",
				"resume",
				"unpause",
				"계속 가자",
				"그만두기 전에 이것도",
			]) {
				expect(classifyLaneControl(text)).toBeUndefined();
			}
		});

		describe("with a quote block (AC-3 b)", () => {
			const quote = wrapQuoted(["[진행] 레인 ctl 작업 중"], "abc123");

			test("a quote block appended after the owner's reply does not hide 멈춰/계속", () => {
				expect(classifyLaneControl(`멈춰\n\n${quote}`)).toBe("pause");
				expect(classifyLaneControl(`계속\n\n${quote}`)).toBe("resume");
			});

			test("a quote block at the top with the reply after it is recognised", () => {
				expect(classifyLaneControl(`${quote}\n멈춰`)).toBe("pause");
				expect(classifyLaneControl(`${quote}\n계속해줘.`)).toBe("resume");
			});

			test("an injection-warning line above the header is not the owner's words", () => {
				const warned = `${INJECTION_WARNING_HEAD} 1곳 있다.\n${quote}\n멈춰`;
				expect(classifyLaneControl(warned)).toBe("pause");
			});

			test("ordinary text, a longer owner message and a quote-only message stay unclassified", () => {
				expect(classifyLaneControl("그냥 이야기")).toBeUndefined();
				expect(classifyLaneControl(`멈춰야 하나?\n\n${quote}`)).toBeUndefined();
				expect(classifyLaneControl(quote)).toBeUndefined();
				// A control word that only sits inside the quoted material is not the owner's.
				expect(classifyLaneControl(`${wrapQuoted(["멈춰"], "abc123")}\n확인해줘`)).toBeUndefined();
				expect(classifyLaneControl(wrapQuoted(["멈춰"], "abc123"))).toBeUndefined();
			});
		});
	});

	describe("lanes inside the daemon: pause settles in the core (AC-2, AC-4, AC-5, AC-7)", () => {
		let daemons: Daemon[];
		let drivers: Map<string, FakeOmpDriver>;
		let transport: WaitingDiscordTransport;
		let sessions: FakeSessionStore;
		let logs: string[];

		beforeEach(() => {
			daemons = [];
			drivers = new Map();
			transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			sessions = new FakeSessionStore();
			logs = [];
		});

		afterEach(async () => {
			for (const daemon of daemons) await daemon.stop();
		});

		async function startDaemon(
			options: { hold?: boolean; pendingRetryMs?: number; clock?: { now(): number } } = {},
		): Promise<Daemon> {
			const daemon = testDaemon({
				config: {
					...home.config,
					channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
				},
				...(options.pendingRetryMs === undefined ? {} : { pendingRetryMs: options.pendingRetryMs }),
				...(options.clock === undefined ? {} : { clock: options.clock }),
				channels: [discordBinding(transport)],
				log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
				stopDrainMs: 10,
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({
						sessionDir,
						store: sessions,
						...(options.hold === true ? { holdTurns: true } : {}),
					});
					drivers.set(origin, driver);
					return driver;
				},
			});
			daemons.push(daemon);
			await daemon.start();
			return daemon;
		}

		const ownerMessage = (content: string, id: string, rootId: string) =>
			transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });

		/** A lane whose first turn is held (the daemon's fake omp keeps it running until aborted). */
		async function heldLane(title: string, daemon: Daemon): Promise<{ lane: LaneRow; rootId: string }> {
			const repo = makeRepo(repos);
			await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: ${title} @${repo}` });
			await transport.waitForPosts((text) => text.includes(`작업 레인 \`${title}\`을 시작했습니다`));
			const root = transport.posts((text) => text === `🔄 ${title}`)[0];
			expect(root).toBeDefined();
			await until(
				() =>
					(drivers.get(`jabbu/work/${title}`)?.calls.filter((call) => call.startsWith("prompt:")) ?? []).length === 1,
			);
			const lane = daemon.store.getLane(title);
			expect(lane?.status).toBe("working");
			return { lane: lane as LaneRow, rootId: root?.id ?? "" };
		}

		test("`멈춰` in a running lane settles as `lane:` without reaching omp; the turn aborts once; the answer reports the re-read state (AC-2)", async () => {
			const daemon = await startDaemon({ hold: true });
			const { lane, rootId } = await heldLane("pause-me", daemon);
			const origin = lane.originKey;

			await ownerMessage("멈춰", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("멈췄습니다"));

			const row = daemon.store.getInbound(`${CHANNEL}:7100000000000000100`);
			expect(row).toMatchObject({ originKey: origin, state: "answered" });
			expect(row?.opRef).toStartWith("lane:");
			const after = daemon.store.getLane("pause-me");
			expect(after?.status).toBe("paused");
			expect(after?.meta.pausedFrom).toBe("working");
			expect(after?.meta.pausedBy).toBe("owner-message");
			expect(after?.meta.pausedAt).toBeNumber();
			// omp saw neither the text nor a steer; the running turn was aborted exactly once and settled.
			const driver = drivers.get(origin);
			expect(driver?.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
			expect(driver?.calls.some((call) => call.startsWith("steer:"))).toBe(false);
			expect(driver?.calls.filter((call) => call === "abort")).toHaveLength(1);
			await expect(driver?.state()).rejects.toThrow("not started");
			// No failure notice; the answer states what was re-read after the stop.
			expect(transport.posts((text) => text.includes("[turn failed]"))).toHaveLength(0);
			const answer = daemon.store
				.listDeliveries({ originKey: origin })
				.find((delivery) => delivery.opRef === row?.opRef);
			expect(answer?.body).toContain("멈췄습니다");
			expect(answer?.body).toContain("확인");
			expect(answer?.body).toContain("omp 정리됨");
			expect(answer?.body).not.toContain("paused");
		});

		test("`계속해` in a working lane is the owner's answer: it reaches omp and is not settled as a control", async () => {
			const daemon = await startDaemon({ hold: true });
			const { lane, rootId } = await heldLane("answer-it", daemon);

			await ownerMessage("계속해", "7100000000000000150", rootId);
			const row = daemon.store.getInbound(`${CHANNEL}:7100000000000000150`);
			expect(row?.opRef ?? "").not.toStartWith("lane:");
			expect(row?.state).not.toBe("answered");
			expect(daemon.store.getLane("answer-it")?.status).toBe("working");
			expect(drivers.get(lane.originKey)?.calls.filter((call) => call === "abort")).toHaveLength(0);
			expect(transport.posts((text) => text.includes("재개했습니다"))).toHaveLength(0);
		});

		test("a held lane's owner messages stay pending with exactly one notice, and survive a daemon restart (AC-4, AC-5)", async () => {
			const first = await startDaemon({ hold: true });
			const { lane, rootId } = await heldLane("hold-it", first);
			await ownerMessage("멈춰", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("멈췄습니다"));

			await ownerMessage("이거 확인해줘", "7100000000000000200", rootId);
			await ownerMessage("그리고 이것도", "7100000000000000300", rootId);
			await until(() => transport.posts((text) => text.includes("전달하지 않았습니다")).length >= 1);
			expect(first.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("pending");
			expect(first.store.getInbound(`${CHANNEL}:7100000000000000300`)?.state).toBe("pending");
			expect(transport.posts((text) => text.includes("전달하지 않았습니다"))).toHaveLength(1);
			expect(drivers.get(lane.originKey)?.calls.filter((call) => call.startsWith("steer:"))).toHaveLength(0);

			// Restart: the registry row still holds the lane and the pending rows with it.
			await first.stop();
			const second = await startDaemon({ hold: true });
			expect(second.store.getLane("hold-it")?.status).toBe("paused");
			expect(second.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("pending");
			expect(second.store.getInbound(`${CHANNEL}:7100000000000000300`)?.state).toBe("pending");

			// `계속` delivers the held owner messages into a fresh turn of the same lane session.
			await ownerMessage("계속", "7100000000000000400", rootId);
			await transport.waitForPosts((text) => text.includes("재개했습니다"));
			expect(second.store.getLane("hold-it")?.status).toBe("working");
			await until(() =>
				(drivers.get(lane.originKey)?.calls.filter((call) => call.startsWith("prompt:")) ?? []).some((call) =>
					call.includes("이거 확인해줘"),
				),
			);
			expect(second.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("dispatched");
			expect(second.store.getInbound(`${CHANNEL}:7100000000000000300`)?.state).toBe("dispatched");
			const answer = second.store
				.listDeliveries({ originKey: lane.originKey })
				.find((delivery) => delivery.opRef === second.store.getInbound(`${CHANNEL}:7100000000000000400`)?.opRef);
			expect(answer?.body).toContain("재개했습니다");
		});

		test("a held notice whose post fails is not consumed: the next held message retries it exactly once", async () => {
			const daemon = await startDaemon({ hold: true });
			const { rootId } = await heldLane("hold-retry", daemon);
			await ownerMessage("멈춰", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("멈췄습니다"));
			const real = transport.createMessage.bind(transport);
			let dropped = 0;
			transport.createMessage = async (args) => {
				if ((args.content ?? "").includes("전달하지 않았습니다") && dropped === 0) {
					dropped++;
					throw new Error("discord_http_500");
				}
				return real(args);
			};
			await ownerMessage("이거 확인해줘", "7100000000000000200", rootId);
			await until(() => logs.some((line) => line.includes("event=lane_held_notice_failed")));
			// Let the failed post's promise chain settle (the in-flight guard clears) before the next message.
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(dropped).toBe(1);
			expect(transport.posts((text) => text.includes("전달하지 않았습니다"))).toHaveLength(0);

			await ownerMessage("그리고 이것도", "7100000000000000300", rootId);
			await until(() => transport.posts((text) => text.includes("전달하지 않았습니다")).length === 1);
			expect(transport.posts((text) => text.includes("전달하지 않았습니다"))).toHaveLength(1);
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("pending");
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000300`)?.state).toBe("pending");
		});

		test("a held message is a deliberate wait: no stuck-dispatch alert from the sweep, no origin_silent gate (AC-4)", async () => {
			let now = Date.now();
			const daemon = await startDaemon({ hold: true, pendingRetryMs: 1, clock: { now: () => now } });
			const { rootId } = await heldLane("quiet-hold", daemon);
			await ownerMessage("멈춰", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("멈췄습니다"));
			await ownerMessage("이거 확인해줘", "7100000000000000200", rootId);
			await until(() => transport.posts((text) => text.includes("전달하지 않았습니다")).length === 1);
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("pending");

			// More sweeps than the alert threshold, each past the retry interval.
			for (let i = 0; i < PENDING_ALERT_AFTER + 2; i++) {
				now += 60_000;
				await daemon.sweep();
				// Let a retry's settle (resumePending → count → notice) run before the next sweep.
				for (let turn = 0; turn < 50; turn++) await Promise.resolve();
			}
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000200`)?.state).toBe("pending");
			expect(transport.posts((text) => text.includes("보내지 못하고"))).toHaveLength(0);
			// Logged synchronously when the retry streak alerts: absent means no retry was counted at all.
			expect(logs.some((line) => line.includes("event=pending_dispatch_notified"))).toBe(false);
			const silent = collectGates({ homeDir: home.dir, now: now + ORIGIN_SILENT_MS + 60_000 }).find(
				(gate) => gate.name === "origin_silent",
			);
			expect(silent?.state).toBe("closed");
		});

		test("the ▶ 재개 button resumes a paused lane from the status message (AC-5)", async () => {
			const daemon = await startDaemon({ hold: true });
			const { lane, rootId } = await heldLane("button-resume", daemon);
			await ownerMessage("멈춰", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("멈췄습니다"));

			const interactionId = "7200000000000000001";
			await transport.emitInteraction({
				id: interactionId,
				application_id: "600000000000000000",
				type: 3,
				token: `token-${interactionId}`,
				channel_id: rootId,
				guild_id: GUILD,
				member: { user: { id: OWNER } },
				data: { custom_id: `jabbu:lane:resume:${lane.name}`, component_type: 2 },
				message: { id: lane.meta.statusTs ?? "", channel_id: rootId },
			});
			await transport.waitForPosts((text) => text.includes("재개했습니다"));
			expect(daemon.store.getLane("button-resume")?.status).toBe("working");
			expect(daemon.store.getLane("button-resume")?.meta.pausedFrom).toBeUndefined();
		});

		test("`멈춰` on a closed lane with a pending landing holds only the auto-merge; `머지해` still lands (AC-7)", async () => {
			const repo = makeRepo(repos);
			const daemon = await startDaemon();
			await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: hold-merge @${repo}` });
			await transport.waitForPosts((text) => text.includes("작업 레인 `hold-merge`을 시작했습니다"));
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const lane = daemon.store.getLane("hold-merge");
			expect(lane?.status).toBe("working");
			const root = transport.posts((text) => text === "🔄 hold-merge")[0];
			const base = git(repo, "symbolic-ref", "--short", "HEAD");
			const before = git(repo, "rev-parse", "HEAD");

			// Real work and a real claim: the lane closes with a pending landing and its Outcome card.
			writeFileSync(join(lane?.cwd ?? "", "a.txt"), "a\n");
			git(lane?.cwd ?? "", "add", "--", "a.txt");
			git(lane?.cwd ?? "", "commit", "-q", "-m", "add a.txt");
			const claim = daemon.hostToolsFor(lane?.originKey ?? "").find((tool) => tool.name === "jabbu_claim_done");
			await claim?.execute(
				{ repo: lane?.cwd ?? "", commit: "HEAD", summary: "a.txt 추가" },
				{ signal: new AbortController().signal },
			);
			await transport.waitForPosts((text) => text.includes("🔍 머지 대기"));
			expect(daemon.store.getLane("hold-merge")?.status).toBe("closed");
			expect(daemon.store.getLane("hold-merge")?.meta.land?.state).toBe("pending");

			await ownerMessage("멈춰", "7100000000000000100", root?.id ?? "");
			await transport.waitForPosts((text) => text.includes("자동 머지"));
			const held = daemon.store.getLane("hold-merge");
			expect(held?.status).toBe("closed"); // never paused
			expect(held?.meta.land?.autoLandHeld).toBe("오너 멈춤");
			expect(laneLandBlockers(held as LaneRow, { repos: [repo], maxRisk: "L2" }, true, false).join(" ")).toContain(
				"오너 멈춤",
			);

			await ownerMessage("머지해", "7100000000000000200", root?.id ?? "");
			await transport.waitForPosts((text) => text.includes("머지했습니다"));
			const landed = daemon.store.getLane("hold-merge");
			expect(landed?.meta.land?.state).toBe("landed");
			expect(git(repo, "rev-parse", base)).not.toBe(before);
		});
	});

	describe("pause outcome is the re-read state (manager, AC-3)", () => {
		test("a child that does not go down: the answer says what failed and a repeated `멈춰` retries the stop", async () => {
			const unstoppable = new Map<string, UnstoppableDriver>();
			const h = laneHarness(home.dir, {
				driver: (origin, sessionDir) => {
					const driver = new UnstoppableDriver({ sessionDir, holdTurns: true });
					unstoppable.set(origin, driver);
					return driver;
				},
			});
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "unstoppable", cwd: repo, channel: CHANNEL });
			await h.settle();
			const driver = unstoppable.get(lane.originKey);
			expect(driver).toBeDefined();

			const first = await h.manager.pause(lane.name, "owner-message");
			expect(first.handled).toBe(true);
			expect(first.text).toContain("멈추지 못했습니다");
			expect(first.text).not.toContain("멈췄습니다");
			expect(first.text).toContain("omp가 아직 정리되지 않음");
			expect(first.text).not.toContain("settled");
			expect(first.text).not.toContain("paused");
			// The registry stays paused (every autonomous action already held) and the stop ran once.
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
			expect(driver?.calls.filter((call) => call === "abort")).toHaveLength(1);
			expect(driver?.stops).toBe(1);

			const second = await h.manager.pause(lane.name, "owner-message");
			expect(second.text).toContain("멈추지 못했습니다");
			expect(driver?.stops).toBe(2);
			h.close();
		});
	});

	describe("while paused, every autonomous action is held (manager, AC-4)", () => {
		test("15 minutes pass without a status edit; the tick judges no claim, lands nothing, steers nothing", async () => {
			let verifyCalls = 0;
			let landCalls = 0;
			const h = laneHarness(home.dir, {
				// The first check cannot finish (git unavailable): the claim is left for the tick to judge after the grace.
				verify: async () => {
					verifyCalls += 1;
					if (verifyCalls === 1) throw new Error("git unavailable");
					return { ok: false, reasons: ["커밋 없음"] };
				},
				land: async () => {
					landCalls += 1;
					return { state: "landed", preSha: "x" };
				},
			});
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "quiet", cwd: repo, channel: CHANNEL });
			await h.settle();

			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "x" });
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
			expect(verifyCalls).toBe(1); // the claim's own check only; nothing is in flight now

			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("paused");

			const statusTs = h.store.getLane(lane.name)?.meta.statusTs ?? "";
			const editsOf = () =>
				h.transport.calls.filter((call) => call.method === "editMessage" && call.messageId === statusTs).length;
			const editsBefore = editsOf();
			h.advance(PROGRESS_INTERVAL_MS + 60_000);
			h.advance(CLAIM_GRACE_MS + 60_000);
			await h.manager.tick();
			await h.settle();
			expect(editsOf()).toBe(editsBefore);
			// No verdict, no landing, no steer; the claim waits under the pause.
			expect(verifyCalls).toBe(1);
			expect(landCalls).toBe(0);
			const after = h.store.getLane(lane.name);
			expect(after?.status).toBe("paused");
			expect(after?.meta.pausedFrom).toBe("done-claimed");
			expect(after?.meta.claim?.commit).toBe("a".repeat(40));
			expect(h.steers(lane.originKey)).toHaveLength(0);

			// Control: once the owner resumes, the same tick does judge the claim (so the hold above was the pause).
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			h.advance(CLAIM_GRACE_MS + 60_000);
			await h.manager.tick();
			await h.settle();
			expect(verifyCalls).toBe(2);
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			h.close();
		});

		test("a not-done verdict that lands while paused steers nothing and transitions nothing", async () => {
			const gate = Promise.withResolvers<VerifyResult>();
			const h = laneHarness(home.dir, { verify: async () => gate.promise });
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "late-notdone", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "x" });
			void settled;
			await until(() => h.store.getLane(lane.name)?.status === "done-claimed");

			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			gate.resolve({ ok: false, reasons: ["커밋 없음"] });
			await settled;
			await h.settle();
			const after = h.store.getLane(lane.name);
			expect(after?.status).toBe("paused"); // not-done never happened
			expect(after?.meta.pausedFrom).toBe("done-claimed");
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(h.prompts(lane.originKey)).toHaveLength(1); // the start prompt only
			h.close();
		});

		test("the lane tools answer a paused notice and record nothing", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "tools-held", cwd: repo, channel: CHANNEL });
			await h.settle();
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();

			const claimReply = await h.manager.claimDone(lane.originKey, {
				repo: lane.cwd,
				commit: "b".repeat(40),
				summary: "done?",
			});
			expect(claimReply).toContain("paused");
			const progressReply = await h.manager.progress(lane.originKey, "중간 보고");
			expect(progressReply).toContain("paused");
			const after = h.store.getLane(lane.name);
			expect(after?.meta.claim).toBeUndefined();
			expect(after?.meta.milestone).toBeUndefined();
			expect(after?.status).toBe("paused");
			h.close();
		});
	});

	describe("resume returns to pausedFrom and delivers the held messages (manager, AC-5)", () => {
		test("working: held owner messages go out only at resume; nothing else unpause (tick, tools)", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-working", cwd: repo, channel: CHANNEL });
			await h.settle();
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			const pausedAt = h.store.getLane(lane.name)?.meta.pausedAt;
			expect(pausedAt).toBeNumber();

			h.store.recordInbound({
				originKey: lane.originKey,
				platformMessageId: `${CHANNEL}:7100000000000000900`,
				textRef: "늦게 온 지시",
				threadRef: lane.threadRef,
			});
			await h.settle();
			expect(h.store.getInbound(`${CHANNEL}:7100000000000000900`)?.state).toBe("pending");

			// Neither the tick nor the lane tools lift the pause.
			await h.manager.tick();
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "c".repeat(40), summary: "x" });
			await h.manager.progress(lane.originKey, "보고");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("paused");

			const outcome = await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(outcome.handled).toBe(true);
			expect(outcome.text).toContain("재개했습니다");
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.store.getLane(lane.name)?.meta.pausedAt).toBeUndefined();
			expect(h.prompts(lane.originKey).some((text) => text.includes("늦게 온 지시"))).toBe(true);
			expect(h.steers(lane.originKey).some((text) => text.includes("오너가 재개했습니다"))).toBe(true);
			expect(h.store.getInbound(`${CHANNEL}:7100000000000000900`)?.state).toBe("dispatched");
			h.close();
		});

		test("a not-done lane paused and resumed is not-done again, a working lane still goes to working", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-not-done", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");

			h.store.transitionLane(lane.name, "not-done", { event: "not_done" }, {});
			await h.manager.pause(lane.name, "owner-message");
			expect(h.store.getLane(lane.name)?.meta.pausedFrom).toBe("not-done");
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			const back = h.store.getLane(lane.name);
			expect(back?.status).toBe("not-done");
			expect(back?.meta.pausedFrom).toBeUndefined();
			h.close();
		});

		test("done-claimed: the claim survives and claimedAt restarts at resume", async () => {
			const gate = Promise.withResolvers<VerifyResult>();
			const h = laneHarness(home.dir, { verify: async () => gate.promise });
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-claim", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "d".repeat(40), summary: "x" });
			void settled;
			await until(() => h.store.getLane(lane.name)?.status === "done-claimed");
			const claimedAt = h.store.getLane(lane.name)?.meta.claim?.claimedAt;

			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			const pausedAt = h.store.getLane(lane.name)?.meta.pausedAt;
			h.advance(120_000);
			const outcome = await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(outcome.text).toContain("재개했습니다");
			const after = h.store.getLane(lane.name);
			expect(after?.status).toBe("done-claimed");
			expect(after?.meta.claim?.commit).toBe("d".repeat(40));
			expect(after?.meta.claim?.claimedAt ?? 0).toBeGreaterThan(pausedAt ?? 0);
			expect(after?.meta.claim?.claimedAt ?? 0).toBeGreaterThan(claimedAt ?? 0);
			gate.resolve({ ok: true, sha: "d".repeat(40) });
			await settled;
			h.close();
		});

		test("done-claimed: an owner message held under the pause answers the claim, so resume returns to working", async () => {
			const gate = Promise.withResolvers<VerifyResult>();
			const h = laneHarness(home.dir, { verify: async () => gate.promise });
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-answered", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "e".repeat(40), summary: "x" });
			void settled;
			await until(() => h.store.getLane(lane.name)?.status === "done-claimed");
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			h.store.recordInbound({
				originKey: lane.originKey,
				platformMessageId: `${CHANNEL}:7100000000000000950`,
				textRef: "아직 아니야, 이것도 고쳐",
				threadRef: lane.threadRef,
			});

			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			const after = h.store.getLane(lane.name);
			expect(after?.status).toBe("working");
			expect(after?.meta.claim).toBeUndefined();
			gate.resolve({ ok: true, sha: "e".repeat(40) });
			await settled;
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working"); // the stale claim closes nothing
			h.close();
		});

		test("resume during a freeze: the lane is given back, no resume steer goes out, and the answer says so", async () => {
			const state: { value: { since: string; reason: string; by: string } | undefined } = { value: undefined };
			const h = laneHarness(home.dir, { frozen: () => state.value });
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-frozen", cwd: repo, channel: CHANNEL });
			await h.settle();
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			state.value = { since: "2027-01-15T00:00:00Z", reason: "점검", by: "owner" };

			const outcome = await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(outcome.text).toContain("재개했습니다");
			expect(outcome.text).toContain("보내지 않았습니다");
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(h.prompts(lane.originKey)).toHaveLength(1); // the start prompt only
			h.close();
		});

		test("two lanes started at once from the same title get distinct names", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			// Both starts have picked their name before either row exists: the status posts wait for each other.
			const post = h.transport.createMessage.bind(h.transport);
			const both = Promise.withResolvers<void>();
			let statusPosts = 0;
			h.transport.createMessage = async (args) => {
				if (args.content?.startsWith("⏳")) {
					statusPosts += 1;
					if (statusPosts === 2) both.resolve();
					await both.promise;
				}
				return post(args);
			};
			const [a, b] = await Promise.all([
				h.manager.start({ title: "twin", cwd: repo, channel: CHANNEL }),
				h.manager.start({ title: "twin", cwd: repo, channel: CHANNEL }),
			]);
			await h.settle();
			expect(a.name).not.toBe(b.name);
			expect(h.store.getLane(a.name)?.status).toBe("working");
			expect(h.store.getLane(b.name)?.status).toBe("working");
			h.close();
		});

		test("resume on a lane that is not paused changes nothing", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "not-paused", cwd: repo, channel: CHANNEL });
			await h.settle();
			const outcome = await h.manager.resume(lane.name, "owner-message");
			expect(outcome.handled).toBe(false);
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			h.close();
		});
	});

	describe("a held lane that starts working again is stopped once (AC-6)", () => {
		test("tool_execution_start outside a turn: one warning in the thread and the child goes down", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "held-work", cwd: repo, channel: CHANNEL });
			await h.settle();
			// `멈춰` stops the child, so only a lane held while its child still lives can go on working: the row alone is paused.
			h.store.transitionLane(lane.name, "paused", { event: "paused" }, { pausedFrom: "working", pausedAt: LANE_START });
			const driver = h.drivers.get(lane.originKey);
			const settled = h.turnSettled();
			driver?.release();
			await settled;
			await h.settle();
			expect(driver?.calls.filter((call) => call === "abort")).toHaveLength(0);

			driver?.emitTestEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash" });
			// More of the same runaway work: still one warning for this pause.
			driver?.emitTestEvent({ type: "tool_execution_start", toolCallId: "c2", toolName: "bash" });
			driver?.emitTestEvent({ type: "tool_execution_start", toolCallId: "c3", toolName: "bash" });
			await h.settle();
			expect(h.transport.posts((text) => text.includes("다시 작업을 시작했습니다"))).toHaveLength(1);
			expect(driver?.calls.filter((call) => call === "abort").length).toBeGreaterThan(0);
			await expect(driver?.state()).rejects.toThrow("not started");
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
			h.close();
		});
	});

	describe("the lanes CHECK constraint and the stuck gate (AC-8)", () => {
		/** The CREATE TABLE text of `lanes` in a database file (a named cast: sqlite_master rows are untyped). */
		function lanesDdl(path: string, readonly = true): string {
			const db = new Database(path, { readonly });
			const row = db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'lanes'").get() as
				| { sql: string }
				| undefined;
			db.close();
			if (row === undefined) throw new Error(`no lanes table in ${path}`);
			return row.sql;
		}

		test("a fresh database is created with `paused` in the lanes CHECK", () => {
			const h = laneHarness(home.dir);
			h.close();
			expect(lanesDdl(join(home.dir, "jabbu.db"))).toContain("'paused'");
		});

		test("a pre-pause `lanes` table is rebuilt with its rows once `paused` arrives", () => {
			const path = join(home.dir, "old-ledger.db");
			const seed = openBotStore(path, clock);
			seed.close();
			const raw = new Database(path);
			raw.run("DROP TABLE lanes");
			raw.run(`CREATE TABLE lanes (
			name TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			thread_ref TEXT NOT NULL UNIQUE,
			origin_key TEXT NOT NULL UNIQUE,
			cwd TEXT NOT NULL,
			session_dir TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'working'
				CHECK (status IN ('working','done-claimed','not-done','closed')),
			history TEXT NOT NULL DEFAULT '[]',
			meta TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`);
			raw.run(
				"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES ('old', '옛 레인', '300000000000000001:900000000000000001', 'jabbu/work/old', '/tmp/x', '/tmp/x', 'working', '[]', '{}', 1, 1)",
			);
			raw.close();

			const store = openBotStore(path, clock);
			expect(store.getLane("old")).toMatchObject({ name: "old", title: "옛 레인", status: "working" });
			store.transitionLane("old", "paused", { event: "paused" }, { pausedFrom: "working" });
			expect(store.getLane("old")?.status).toBe("paused");
			store.close();
			expect(lanesDdl(path)).toContain("'paused'");
		});

		test("the lanes_stuck gate does not count a paused lane, however long it sits", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "gate-paused", cwd: repo, channel: CHANNEL });
			await h.settle();
			// The gate reads the harness clock's future: two days after the lane's last activity.
			const later = LANE_START + 2 * LANE_STUCK_MS;
			const stuck = () => collectGates({ homeDir: home.dir, now: later }).find((gate) => gate.name === "lanes_stuck");
			expect(stuck()?.state).toBe("open"); // control: the same quiet lane counts while it is working
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			expect(stuck()?.state).toBe("closed");
			h.close();
		});
	});

	describe("the pause/resume buttons ride the status message (AC-5)", () => {
		test("working shows ⏸ 멈춤, paused shows the ⏸ text and ▶ 재개", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "button-view", cwd: repo, channel: CHANNEL });
			await h.settle();
			const statusTs = h.store.getLane(lane.name)?.meta.statusTs ?? "";
			const lastStatus = () => {
				const call = h.transport.calls.findLast((call) => call.method === "editMessage" && call.messageId === statusTs);
				return call?.method === "editMessage" ? call : undefined;
			};

			// The working status message (a post at the start, then edits) carries the pause button.
			const working = h.transport.posts().find((post) => post.id === statusTs);
			expect(working?.content).toContain("⏳ button-view");
			expect(JSON.stringify(working?.components ?? [])).toContain(`jabbu:lane:pause:${lane.name}`);

			await h.manager.pause(lane.name, "button");
			await h.settle();
			const paused = lastStatus();
			expect(paused?.content).toContain("⏸ button-view");
			expect(paused?.content).toContain("멈춤");
			expect(JSON.stringify(paused?.components ?? [])).toContain(`jabbu:lane:resume:${lane.name}`);

			await h.manager.resume(lane.name, "button");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(lastStatus()?.content).toContain("⏳ button-view");
			h.close();
		});
	});

	// an owner act (pause, a new claim) that lands between an await and its result wins.
	describe("land races: the owner's act during an await wins (qa-tuv-land-races)", () => {
		test("defect 1: a claim made while the previous claim's git check runs is judged itself, not overwritten", async () => {
			const first = Promise.withResolvers<VerifyResult>();
			const firstJudged = Promise.withResolvers<void>();
			const judged: string[] = [];
			const h = laneHarness(home.dir, {
				verify: async (claim) => {
					judged.push(claim.commit);
					if (judged.length === 1) {
						firstJudged.resolve();
						return first.promise;
					}
					return { ok: false, reasons: ["두 번째 클레임 판정"] };
				},
			});
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "claim-race", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "x" });
			// The verdict starts after the claim's sha resolves (a git call): wait for the verify call itself.
			await firstJudged.promise;
			// The lane claims again in the same millisecond while the first check still runs.
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "b".repeat(40), summary: "y" });
			expect(h.store.getLane(lane.name)?.meta.claim?.commit).toBe("b".repeat(40));

			first.resolve({ ok: false, reasons: ["첫 클레임 판정"] });
			await settled;
			await h.settle();
			expect(judged).toEqual(["a".repeat(40), "b".repeat(40)]);
			const notDone = h.store.getLane(lane.name)?.history.filter((entry) => entry.event === "not_done") ?? [];
			expect(notDone.map((entry) => entry.detail)).toEqual(["두 번째 클레임 판정"]);
			h.close();
		});

		test("defect 1: a stale verdict that passes does not close the lane on the older commit", async () => {
			const first = Promise.withResolvers<VerifyResult>();
			const second = Promise.withResolvers<VerifyResult>();
			const calls = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const judged: string[] = [];
			const h = laneHarness(home.dir, {
				verify: async (claim) => {
					judged.push(claim.commit);
					calls[judged.length - 1]?.resolve();
					return judged.length === 1 ? first.promise : second.promise;
				},
			});
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "claim-race-pass", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "x" });
			// The verdict starts after the claim's sha resolves (a git call): wait for the verify call itself.
			await calls[0]?.promise;
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "b".repeat(40), summary: "y" });

			first.resolve({ ok: true, sha: "a".repeat(40) });
			await settled;
			await calls[1]?.promise;
			const between = h.store.getLane(lane.name);
			expect(between?.status).toBe("done-claimed");
			expect(between?.meta.sha).toBeUndefined();
			second.resolve({ ok: false, reasons: ["두 번째 클레임 판정"] });
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			h.close();
		});

		test("defect 3: resuming a lane paused with a pending claim sends no resume prompt (no new turn)", async () => {
			const gate = Promise.withResolvers<VerifyResult>();
			const h = laneHarness(home.dir, { verify: async () => gate.promise });
			const repo = makeRepo(repos);
			const lane = await h.manager.start({ title: "resume-claimed-quiet", cwd: repo, channel: CHANNEL });
			await h.settle();
			const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "d".repeat(40), summary: "x" });
			await until(() => h.store.getLane(lane.name)?.status === "done-claimed");
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();

			const outcome = await h.manager.resume(lane.name, "button");
			await h.settle();
			expect(outcome.text).toContain("재개했습니다");
			expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
			const sent = [...h.steers(lane.originKey), ...h.prompts(lane.originKey)];
			expect(sent.some((text) => text.includes("오너가 재개했습니다"))).toBe(false);
			gate.resolve({ ok: true, sha: "d".repeat(40) });
			await settled;
			h.close();
		});
	});
});

// T-20261127-03: a lane whose origin has parked (`uncertain`) inbound rows takes no core steer — a not-done verdict,
// the resume word, the silence fallback (`LaneManager.#send`) — until the owner clears the rows with `/queue
// retry|close`, and the lane's Outcome card says how many are parked. The mailbox's own paths (the one-time notice,
// `/queue`) are not touched: a retried or closed row moves as before.
describe("lane-send-fence", () => {
	const MINUTE = 60_000;
	/** A claim verdict that is not done: the lane gets `not-done` and, unless held, the core's re-prompt. */
	const NOT_DONE: VerifyResult = { ok: false, reasons: ["커밋 없음"] };
	/** Every kind of Outcome card a closed lane's card goes through. */
	const VIEWS: LaneCardView[] = [
		{ kind: "ask" },
		{ kind: "auto" },
		{ kind: "merging", queued: false },
		{ kind: "rework", reason: "기준 브랜치가 앞섰습니다." },
		{ kind: "result" },
		{ kind: "superseded" },
	];

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-fence-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** Parks one inbound row of `originKey` as `uncertain` (what a send with an unknown outcome leaves); its id. */
	function parkRow(h: LaneHarness, originKey: string, threadRef: string, n: number): string {
		const id = `${CHANNEL}:7100000000000000${String(n).padStart(3, "0")}`;
		h.store.recordInbound({ originKey, platformMessageId: id, textRef: `늦게 온 지시 ${n}`, threadRef });
		h.store.markUncertain(id, "send_interrupted");
		return id;
	}

	/** The `lane_send_fenced_uncertain` log lines. */
	const fenceLogs = (h: LaneHarness): string[] =>
		h.logs.filter((line) => line.includes("event=lane_send_fenced_uncertain"));

	/** Ids of the core-authored rows (`lane:<name>:<kind>:<seq>`) routed into `originKey`: one per `#send` that went out. */
	const coreRows = (h: LaneHarness, originKey: string): string[] =>
		h.store
			.listInbound({ originKey })
			.filter((row) => row.platformMessageId.startsWith("lane:"))
			.map((row) => row.platformMessageId);

	/** Starts a lane and commits in its worktree, so a claim that real git verifies closes it. */
	async function committedLane(h: LaneHarness, repo: string, title: string): Promise<LaneRow> {
		const lane = await h.manager.start({ title, cwd: repo, channel: CHANNEL });
		writeFileSync(join(lane.cwd, "README.md"), "hello\nnew line\n");
		git(lane.cwd, "commit", "-q", "-am", "work");
		return lane;
	}

	describe("parked rows of the lane's origin fence the core's steers (AC-1~AC-3)", () => {
		test("AC-1: a not-done verdict routes nothing — no steer, no steerSeq bump — and logs lane_send_fenced_uncertain", async () => {
			const h = laneHarness(home.dir, { verify: async () => NOT_DONE });
			const lane = await h.manager.start({ title: "fenced", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			expect(h.prompts(lane.originKey)).toHaveLength(1);
			parkRow(h, lane.originKey, lane.threadRef, 1);

			const reply = await h.manager.claimDone(lane.originKey, {
				repo: lane.cwd,
				commit: "a".repeat(40),
				summary: "done?",
			});
			await h.settle();
			// The verdict itself is not held: only the re-prompt into the lane is.
			expect(reply).toContain("[not-done]");
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(coreRows(h, lane.originKey)).toEqual([`lane:${lane.name}:start:1`]);
			expect(h.store.getLane(lane.name)?.meta.steerSeq).toBe(1);
			expect(fenceLogs(h)).toHaveLength(1);
			expect(fenceLogs(h)[0]).toContain(`lane=${lane.name}`);
			expect(fenceLogs(h)[0]).toContain("kind=not-done");
			expect(fenceLogs(h)[0]).toContain("uncertain=1");
			h.close();
		});

		test("AC-1: two parked rows count as two, and every further send is fenced again", async () => {
			const h = laneHarness(home.dir, { verify: async () => NOT_DONE });
			const lane = await h.manager.start({ title: "fenced-twice", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			parkRow(h, lane.originKey, lane.threadRef, 1);
			parkRow(h, lane.originKey, lane.threadRef, 2);

			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "first" });
			await h.settle();
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "b".repeat(40), summary: "second" });
			await h.settle();
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(h.store.getLane(lane.name)?.meta.steerSeq).toBe(1);
			expect(fenceLogs(h)).toHaveLength(2);
			for (const line of fenceLogs(h)) expect(line).toContain("uncertain=2");
			h.close();
		});

		test("AC-1: the resume word is fenced the same way; the lane itself is given back to working", async () => {
			const h = laneHarness(home.dir);
			const lane = await h.manager.start({ title: "resume-fenced", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
			parkRow(h, lane.originKey, lane.threadRef, 1);

			const outcome = await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(outcome.handled).toBe(true);
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.steers(lane.originKey).some((text) => text.includes("오너가 재개했습니다"))).toBe(false);
			expect(coreRows(h, lane.originKey)).toEqual([`lane:${lane.name}:start:1`]);
			expect(fenceLogs(h)).toHaveLength(1);
			expect(fenceLogs(h)[0]).toContain("kind=resume");
			h.close();
		});

		test("AC-1: the silence fallback is fenced too, and like any held send it reports not delivered", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lane = await h.manager.start({ title: "silence-fenced", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			await h.manager.progress(lane.originKey, "A로 할까요 B로 할까요?", {
				needsOwner: true,
				reversible: true,
				recommend: "A로 진행",
			});
			parkRow(h, lane.originKey, lane.threadRef, 1);
			h.advance(30 * MINUTE);
			await h.manager.tick();
			await h.settle();

			expect((h.drivers.get(lane.originKey)?.calls ?? []).filter((call) => call.includes("오너 무응답"))).toEqual([]);
			// `#send` resolved false: the thread gets the not-delivered line, never the going-ahead line.
			const posted = h.transport.posts().map((post) => JSON.stringify(post));
			expect(posted.some((text) => text.includes("진행 지시를 전달하지 못했습니다"))).toBe(true);
			expect(posted.some((text) => text.includes("으로 진행합니다"))).toBe(false);
			expect(fenceLogs(h)).toHaveLength(1);
			expect(fenceLogs(h)[0]).toContain("kind=silence");
			h.close();
		});

		test("AC-3: parked rows of another origin do not fence this lane", async () => {
			const h = laneHarness(home.dir, { verify: async () => NOT_DONE });
			const repo = makeRepo(repos);
			const mine = await h.manager.start({ title: "mine", cwd: repo, channel: CHANNEL });
			const other = await h.manager.start({ title: "other", cwd: repo, channel: CHANNEL });
			await h.settle();
			parkRow(h, other.originKey, other.threadRef, 1);

			expect(
				await h.manager.claimDone(mine.originKey, { repo: mine.cwd, commit: "a".repeat(40), summary: "x" }),
			).toContain("[not-done]");
			await h.settle();
			expect(h.steers(mine.originKey)).toHaveLength(1);
			expect(h.steers(mine.originKey)[0]).toContain("not-done");
			expect(h.steers(other.originKey)).toHaveLength(0);
			expect(fenceLogs(h)).toEqual([]);
			h.close();
		});
	});

	describe("the fence lifts with the row (AC-2)", () => {
		test("AC-2: `/queue retry` (uncertain -> pending): the next not-done verdict is routed again", async () => {
			const h = laneHarness(home.dir, { verify: async () => NOT_DONE });
			const lane = await h.manager.start({ title: "retry", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			const id = parkRow(h, lane.originKey, lane.threadRef, 1);
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "first" });
			await h.settle();
			expect(h.steers(lane.originKey)).toHaveLength(0);

			h.store.retryUncertain(id);
			expect(h.store.getInbound(id)?.state).toBe("pending");
			expect(
				await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "b".repeat(40), summary: "again" }),
			).toContain("[not-done]");
			await h.settle();
			expect(h.steers(lane.originKey).some((text) => text.includes("not-done"))).toBe(true);
			expect(coreRows(h, lane.originKey)).toEqual([`lane:${lane.name}:start:1`, `lane:${lane.name}:not-done:2`]);
			expect(h.store.getLane(lane.name)?.meta.steerSeq).toBe(2);
			expect(fenceLogs(h)).toHaveLength(1);
			// The retried row itself went out with it: the mailbox's own path is untouched.
			expect(h.store.getInbound(id)?.state).toBe("dispatched");
			h.close();
		});

		test("AC-2: `/queue close` (uncertain -> discarded): the next not-done verdict is routed again", async () => {
			const h = laneHarness(home.dir, { verify: async () => NOT_DONE });
			const lane = await h.manager.start({ title: "close", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			const id = parkRow(h, lane.originKey, lane.threadRef, 1);
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "a".repeat(40), summary: "first" });
			await h.settle();
			expect(h.steers(lane.originKey)).toHaveLength(0);

			h.store.discard(id);
			expect(h.store.getInbound(id)?.state).toBe("discarded");
			expect(
				await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "c".repeat(40), summary: "again" }),
			).toContain("[not-done]");
			await h.settle();
			expect(h.steers(lane.originKey)).toHaveLength(1);
			expect(h.steers(lane.originKey)[0]).toContain("not-done");
			expect(coreRows(h, lane.originKey)).toEqual([`lane:${lane.name}:start:1`, `lane:${lane.name}:not-done:2`]);
			expect(fenceLogs(h)).toHaveLength(1);
			h.close();
		});
	});

	describe("the fence's own two functions (pure)", () => {
		test("uncertainCount counts the origin's parked rows only; fenceUncertain holds with their count, or lets go silently", () => {
			/** Answers `listInbound` like the store does: by origin and by state. */
			const storeOf = (...rows: Array<Pick<InboundRow, "originKey" | "state">>): FenceStore => ({
				listInbound: (filter = {}) =>
					rows.filter(
						(row) =>
							(filter.originKey === undefined || row.originKey === filter.originKey) &&
							(filter.state === undefined || row.state === filter.state),
					) as InboundRow[],
			});
			const store = storeOf(
				{ originKey: "jabbu/work/a", state: "uncertain" },
				{ originKey: "jabbu/work/a", state: "uncertain" },
				{ originKey: "jabbu/work/a", state: "pending" },
				{ originKey: "jabbu/work/a", state: "discarded" },
				{ originKey: "jabbu/work/b", state: "uncertain" },
			);
			expect(uncertainCount(store, "jabbu/work/a")).toBe(2);
			expect(uncertainCount(store, "jabbu/work/c")).toBe(0);

			const lines: string[] = [];
			const deps = { store, log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact }) };
			expect(fenceUncertain(deps, { name: "a", originKey: "jabbu/work/a" }, "not-done")).toBe(true);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("event=lane_send_fenced_uncertain");
			expect(lines[0]).toContain("lane=a kind=not-done uncertain=2");
			expect(fenceUncertain(deps, { name: "c", originKey: "jabbu/work/c" }, "not-done")).toBe(false);
			expect(lines).toHaveLength(1);
		});
	});

	describe("the lane card names the parked rows (AC-4)", () => {
		test("AC-4: a lane with a parked row gets the count and the /queue way out on its Outcome card; a lane without one does not", async () => {
			const h = laneHarness(home.dir);
			const repo = makeRepo(repos);
			const fenced = await committedLane(h, repo, "card-fenced");
			const clean = await committedLane(h, repo, "card-clean");
			await h.settle();
			parkRow(h, fenced.originKey, fenced.threadRef, 1);

			await h.manager.claimDone(fenced.originKey, { repo: fenced.cwd, commit: "HEAD", summary: "committed the line" });
			await h.manager.claimDone(clean.originKey, { repo: clean.cwd, commit: "HEAD", summary: "committed the line" });
			await h.settle();
			expect(h.store.getLane(fenced.name)?.status).toBe("closed");
			expect(h.store.getLane(clean.name)?.status).toBe("closed");

			const cards = h.transport.posts().map((post) => post.content ?? "");
			const fencedCard = cards.find((text) => text.includes("머지 대기 · card-fenced"));
			const cleanCard = cards.find((text) => text.includes("머지 대기 · card-clean"));
			expect(fencedCard).toBeDefined();
			expect(fencedCard).toContain("⚠️ 전달 불확실 1건 — 코어 발신 보류 중");
			expect(fencedCard).toContain(`${COMMAND_TEXT.queue}\`에서 \`retry <번호>\` 또는 \`close <번호>\``);
			expect(cleanCard).toBeDefined();
			expect(cleanCard).not.toContain("전달 불확실");
			h.close();
		});

		test("AC-4: every card but a superseded one opens with the line; a view without the count draws none", () => {
			const lane = { name: "demo", title: "Demo", meta: {} } as unknown as LaneRow;
			const line = `⚠️ 전달 불확실 2건 — 코어 발신 보류 중 · \`${COMMAND_TEXT.queue}\`에서 \`retry <번호>\` 또는 \`close <번호>\``;
			for (const view of VIEWS) {
				const card = buildLaneOutcomeCard(lane, { ...view, uncertain: 2 });
				if (view.kind === "superseded") {
					// A pointer to the newer card carries no state of its own.
					expect(card.text).not.toContain("전달 불확실");
				} else {
					// First line of the body, right under the title.
					expect(card.body.split("\n")[0]).toBe(line);
					expect(card.text.split("\n")[1]).toBe(line);
				}
				expect(buildLaneOutcomeCard(lane, view).text).not.toContain("전달 불확실");
				expect(buildLaneOutcomeCard(lane, { ...view, uncertain: 0 }).text).not.toContain("전달 불확실");
			}
		});
	});
});

describe("lane-followup", () => {
	// Owner messages in a closed lane's thread, driven through the real daemon -> adapter -> mailbox path. Only APIs
	// that already existed before the closed-lane change are used, so this file also runs against the old code.

	let home: TestHome;
	let repos: string[];
	let daemons: Daemon[];
	let drivers: Map<string, FakeOmpDriver>;
	let transport: WaitingDiscordTransport;

	beforeEach(() => {
		home = makeHome("jabbu-lane-followup-");
		repos = [];
		daemons = [];
		drivers = new Map();
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	function commitMore(repo: string): void {
		writeFileSync(join(repo, `work-${Math.random().toString(36).slice(2)}.txt`), "work\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "work");
	}

	/** A daemon with one lane `ask` that did real work and was closed through `jabbu_claim_done`; returns its root message id. */
	async function closedLane(): Promise<{ daemon: Daemon; rootId: string }> {
		const repo = makeRepo(repos);
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		const daemon = testDaemon({
			config: {
				...home.config,
				channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
			},
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions });
				drivers.set(origin, driver);
				return driver;
			},
		});
		daemons.push(daemon);
		await daemon.start();
		await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const rootId = transport.posts((text) => text === "🔄 ask")[0]?.id ?? "";
		const claim = daemon.hostToolsFor("jabbu/work/ask").find((tool) => tool.name === "jabbu_claim_done");
		// The lane works in its own worktree beside `repo`; that is where its commit lands.
		const worktree = daemon.store.getLane("ask")?.cwd ?? "";
		commitMore(worktree);
		const signal = new AbortController().signal;
		expect(await claim?.execute({ repo: worktree, commit: "HEAD", summary: "done" }, { signal })).toContain(
			"검증 통과",
		);
		expect(daemon.store.getLane("ask")?.status).toBe("closed");
		return { daemon, rootId };
	}

	const send = (content: string, id: string, rootId: string, author = OWNER) =>
		transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: author }, content, type: 0 });

	const laneEvents = (daemon: Daemon) => daemon.store.getLane("ask")?.history.map((entry) => entry.event) ?? [];
	const lanePrompts = () => drivers.get("jabbu/work/ask")?.calls.filter((call) => call.startsWith("prompt:")) ?? [];

	describe("owner messages in a closed lane's thread", () => {
		test("a plain question is answered by the lane session and does not reopen the lane", async () => {
			const { daemon, rootId } = await closedLane();
			await send("이거 왜 이렇게 했어?", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO") && text.includes("이거 왜 이렇게 했어?"));
			// Before the change this message reopened the lane (status working, `reopened` in history).
			expect(daemon.store.getLane("ask")?.status).toBe("closed");
			expect(laneEvents(daemon)).not.toContain("reopened");
			expect(laneEvents(daemon).at(-1)).toBe("owner_question");
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000100`)).toMatchObject({
				originKey: "jabbu/work/ask",
				state: "answered",
			});
			expect(lanePrompts().at(-1)).toContain("!reopen");
			expect(lanePrompts().at(-1)).toContain("이거 왜 이렇게 했어?");
		});

		test("control commands keep their meaning and are not recorded as questions", async () => {
			const { daemon, rootId } = await closedLane();
			const before = laneEvents(daemon);
			await send("!queue", "7100000000000000200", rootId);
			await transport.waitForPosts((text) => text.includes("대기열 비어 있음"));
			await send("!new", "7100000000000000300", rootId);
			await transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
			expect(daemon.store.getLane("ask")?.status).toBe("closed");
			expect(laneEvents(daemon)).toEqual(before);
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000200`)?.textRef).toBe("!queue");
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000300`)?.textRef).toBe("!new");
			expect(lanePrompts().some((call) => call.includes("!queue") || call.includes("!new"))).toBe(false);
		});

		test("a `!followup <work>` payload runs only as an answer-only question with the closed notice", async () => {
			const { daemon, rootId } = await closedLane();
			await send("!followup README에 한 줄 더 추가해", "7100000000000000400", rootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO") && text.includes("README에 한 줄 더 추가해"));
			expect(daemon.store.getLane("ask")?.status).toBe("closed");
			expect(laneEvents(daemon)).not.toContain("reopened");
			expect(laneEvents(daemon).at(-1)).toBe("owner_question");
			const prompt = lanePrompts().at(-1) ?? "";
			expect(prompt).toContain("README에 한 줄 더 추가해");
			expect(prompt).toContain("!reopen");
			expect(prompt).not.toContain("!followup");
		});

		test("`!reopen <지시>` reopens the lane and hands the message over as typed", async () => {
			const { daemon, rootId } = await closedLane();
			await send("!reopen 테스트 하나 더", "7100000000000000500", rootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO !reopen 테스트 하나 더"));
			expect(daemon.store.getLane("ask")?.status).toBe("working");
			// The reopened turn ends with no claim, so the core's automatic nudges may follow it in the history.
			expect(
				laneEvents(daemon)
					.filter((event) => !event.startsWith("nudge"))
					.at(-1),
			).toBe("reopened");
			expect(
				lanePrompts()
					.filter((call) => !call.includes("[자동 재촉"))
					.at(-1),
			).toBe("prompt:!reopen 테스트 하나 더");
		});

		test("a non-owner message in the thread is ignored: nothing recorded, the lane untouched", async () => {
			const { daemon, rootId } = await closedLane();
			const before = daemon.store.getLane("ask");
			await send("이거 다시 열어줘", "7100000000000000600", rootId, "700000000000000009");
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000600`)).toBeUndefined();
			expect(daemon.store.getLane("ask")?.status).toBe("closed");
			expect(daemon.store.getLane("ask")?.history).toEqual(before?.history ?? []);
			expect(lanePrompts().some((call) => call.includes("이거 다시 열어줘"))).toBe(false);
		});
	});
});
