import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import { createLaneHostOps } from "../src/lanes/host";
import type { IntegrityRefusal } from "../src/lanes/integrity";
import {
	type LandLane,
	type LandRequest,
	laneLandBlockers,
	QA_FAIL,
	QA_MISSING,
	REVIEW_BLOCK,
	REVIEW_MISSING,
} from "../src/lanes/land";
import { CLAIM_GRACE_MS } from "../src/lanes/manager-constants";
import { resetRunMeta } from "../src/lanes/proof-card-guard";
import { INCONCLUSIVE_APPROVED } from "../src/lanes/status";
import { defaultGit } from "../src/lanes/verify";
import type { LaneReview } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL, OWNER } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { CHECK_A, cardPosts, countingLand, realLander, requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { within } from "./helpers/within";

describe("lane-land", () => {
	const {
		NO_CHECK,
		repos,
		harness,
		ownerLand,
		tick,
		baseOf,
		headOf,
		repoWithOrigin,
		claim,
		closeLane,
		closedLane,
		startLandLane,
		countedHarness,
		autoLandHarness,
		shownNow,
		mergeId,
		discardId,
		conflictIn,
		restingClosedLane,
	} = useLandWorld();

	describe("closed → Outcome card and auto-merge (AC-5)", () => {
		const reasonTask = (reason: string): string => `자동 머지 안 함: ${reason}`;

		/** A closed lane whose auto-merge was skipped: no landing, one card with the reason line and both buttons. */
		function expectAsked(h: LaneHarness, lane: LaneRow, calls: LandRequest[], reason: string): void {
			expect(calls).toHaveLength(0);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).toContain("자동 머지 안 함: ");
			expect(cards[0]?.content).toContain(reason);
			const blocks = JSON.stringify(cards[0]?.components ?? []);
			expect(blocks).toContain(mergeId(lane));
			expect(blocks).toContain(discardId(lane));
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		}

		test("no blockers: landLane runs exactly once and one card without buttons goes up", async () => {
			const { repo, bare, base, counted, h } = autoLandHarness();
			const { lane, sha } = await closeLane(h, repo);
			expect(counted.calls).toHaveLength(1);
			expect(counted.calls[0]).toMatchObject({ repo, baseBranch: base, sha, push: true });
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", requestedBy: "auto" });
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).toContain("자동 머지");
			expect(JSON.stringify(cards[0]?.components ?? [])).not.toContain("jabbu:lane:");
			const shown = shownNow(h.transport, cards[0]?.id ?? "");
			expect(shown.components).not.toContain("jabbu:lane:");
			expect(shown.text).toContain(`origin/${base}`);
			// A later tick neither lands nor posts again.
			await tick(h);
			expect(counted.calls).toHaveLength(1);
			expect(cardPosts(h.transport, lane)).toHaveLength(1);
		});

		test("the lane's own turn is still running at the close: the card goes up, the landing waits for the turn to end", async () => {
			let busy = true;
			const { repo, bare, base, counted, h } = autoLandHarness({ laneBusy: () => busy });
			const { lane, sha } = await closeLane(h, repo);
			// Nothing removes the worktree under the turn that is writing the closing report.
			expect(counted.calls).toHaveLength(0);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
			expect(cardPosts(h.transport, lane)).toHaveLength(1);
			expect(cardPosts(h.transport, lane)[0]?.content).toContain("자동 머지");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect((await h.manager.discard(lane.name)).handled).toBe(false);
			await tick(h);
			expect(counted.calls).toHaveLength(0);

			busy = false;
			await tick(h);
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(cardPosts(h.transport, lane)).toHaveLength(1);
		});

		test("`멈춰` while the auto-merge waits for the lane's turn: the tick after the turn lands nothing, the card asks again", async () => {
			let busy = true;
			const { repo, bare, base, counted, h } = autoLandHarness({ laneBusy: () => busy });
			const { lane, sha } = await closeLane(h, repo);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
			const before = headOf(bare, `refs/heads/${base}`);

			const outcome = await h.manager.pause(lane.name, "owner-message");
			await h.settle();
			expect(outcome.text).toContain("자동 머지");
			busy = false;
			await tick(h);
			expect(counted.calls).toHaveLength(0);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			const held = requireLane(h, lane.name);
			expect(held.meta.land).toMatchObject({ state: "pending", autoLandHeld: "오너 멈춤" });
			expect(held.meta.land?.requestedBy).toBeUndefined();
			// The card offers the buttons again, and the owner's own merge still lands.
			expect(shownNow(h.transport, held.meta.land?.cardTs ?? "").components).toContain(mergeId(lane));
			expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
			await h.settle();
			expect(counted.calls).toHaveLength(1);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		});

		test("`멈춰` while the auto-merge card is going up: nothing lands and the card asks instead", async () => {
			const { repo, bare, base, counted, h } = autoLandHarness();
			// The owner's pause arrives exactly while the "auto-merge" card is being posted.
			const post = h.transport.createMessage.bind(h.transport);
			let pausedDuringPost = false;
			h.transport.createMessage = async (args) => {
				if (!pausedDuringPost && args.content?.includes("자동 머지")) {
					pausedDuringPost = true;
					const name = h.store.listLanes()[0]?.name ?? "";
					expect((await h.manager.pause(name, "owner-message")).handled).toBe(true);
				}
				return post(args);
			};
			const before = headOf(bare, `refs/heads/${base}`);
			const { lane } = await closeLane(h, repo);
			await tick(h);
			expect(pausedDuringPost).toBe(true);
			expect(counted.calls).toHaveLength(0);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			const held = requireLane(h, lane.name);
			expect(held.meta.land).toMatchObject({ state: "pending", autoLandHeld: "오너 멈춤" });
			expect(held.meta.land?.requestedBy).toBeUndefined();
			const shown = shownNow(h.transport, held.meta.land?.cardTs ?? "");
			expect(shown.components).toContain(mergeId(lane));
			expect(shown.text).toContain("오너 멈춤");
		});

		test("the owner's request while the lane's turn still runs: accepted, landed by the tick after the turn", async () => {
			let busy = true;
			const { repo, counted, h } = countedHarness(() => ({ laneBusy: () => busy }));
			const { lane } = await closeLane(h, repo);
			const outcome = await h.manager.requestLand(lane.name, "owner");
			expect(outcome.handled).toBe(true);
			expect(outcome.text).toContain("끝나는 대로");
			expect(counted.calls).toHaveLength(0);
			const queued = shownNow(h.transport, requireLane(h, lane.name).meta.land?.cardTs ?? "");
			expect(queued.text).toContain("머지 중");
			expect(queued.components).not.toContain("jabbu:lane:");
			// A second request while it waits changes nothing.
			expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
			busy = false;
			await tick(h);
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});

		test("no taskAutoLand at all: a card with both buttons and no auto-merge line", async () => {
			const { repo, counted, h } = countedHarness();
			const { lane } = await closeLane(h, repo);
			expect(counted.calls).toHaveLength(0);
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).not.toContain("자동 머지 안 함");
			expect(JSON.stringify(cards[0]?.components ?? [])).toContain(mergeId(lane));
			expect(JSON.stringify(cards[0]?.components ?? [])).toContain(discardId(lane));
		});

		test("outside repos: asked", async () => {
			const { repo, counted, h } = countedHarness(() => ({
				autoLandPolicy: () => ({ repos: [makeRepo(repos)], maxRisk: "L2" }),
			}));
			const { lane } = await closeLane(h, repo);
			expectAsked(h, lane, counted.calls, "taskAutoLand.repos 밖");
		});

		test("risk above maxRisk: asked", async () => {
			const { repo, counted, h } = autoLandHarness();
			const { lane } = await closeLane(h, repo, { risk: "L3" });
			expectAsked(h, lane, counted.calls, "위험 L3 > L2");
		});

		test("no re-run check: asked", async () => {
			const { repo, counted, h } = autoLandHarness();
			const { lane } = await closeLane(h, repo, { acceptance: [NO_CHECK] });
			expectAsked(h, lane, counted.calls, "재실행 검사 없음");
		});

		test("closed through an owner-approved integrity refusal: asked", async () => {
			const refusal: IntegrityRefusal = {
				category: "unfinished_work_marker",
				excerpt: "a.txt: 나중에",
				remedy: "끝내세요",
			};
			const { repo, counted, h } = autoLandHarness({
				integrity: () => [refusal],
				requestApproval: async () => "approved" as const,
			});
			const { lane } = await closeLane(h, repo);
			expect(requireLane(h, lane.name).meta.land?.autoLandHeld).toBe("무결성 승인");
			expectAsked(h, lane, counted.calls, "무결성 승인");
		});

		test("frozen: asked, and the owner's request still lands while frozen (AC-6)", async () => {
			let frozen = false;
			const { repo, counted, h } = autoLandHarness({
				frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
			});
			const started = await startLandLane(h, repo);
			commitIn(started.cwd, "a.txt");
			frozen = true;
			await claim(h, started, "a.txt 추가");
			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("closed");
			expectAsked(h, lane, counted.calls, "동결 중");

			await ownerLand(h, lane.name);
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});

		// T-20261113-08 AC-5: an apply code rollback's autoland.hold asks instead of merging; the owner's request still lands.
		test("autoland.hold: asked with the hold as the reason, task_autoland_held logged, the owner's request lands", async () => {
			const { repo, counted, h } = autoLandHarness({
				autoLandHold: () => "코드 롤백(apply 20261113-070000): revert 1234567",
			});
			const started = await startLandLane(h, repo);
			commitIn(started.cwd, "a.txt");
			await claim(h, started, "a.txt 추가");
			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("closed");
			expectAsked(h, lane, counted.calls, "autoland.hold: 코드 롤백(apply 20261113-070000): revert 1234567");
			expect(h.logs.some((line) => line.includes("task_autoland_held") && line.includes(lane.name))).toBe(true);

			await ownerLand(h, lane.name);
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});

		test("a failed re-run check on record: asked (the card is posted by the tick after a failed first post)", async () => {
			const { repo, counted, h } = autoLandHarness();
			const started = await startLandLane(h, repo);
			const sha = commitIn(started.cwd, "a.txt");
			// The auto-merge card cannot be posted: nothing lands on an announcement the owner never saw.
			h.transport.failNext.createMessage = [
				new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003),
			];
			await claim(h, started, "a.txt 추가");
			expect(counted.calls).toHaveLength(0);
			expect(requireLane(h, started.name).meta.land).toEqual({ state: "pending", attempts: 0 });
			h.store.patchLane(started.name, undefined, {
				checks: { head: sha, results: [{ id: "AC-1", signal: 'command ["false"]', ok: false, detail: "exit 1" }] },
			});

			await tick(h);
			// The fake transport records the failed post too: the card is the one the lane row points to.
			const lane = requireLane(h, started.name);
			expect(counted.calls).toHaveLength(0);
			expect(lane.meta.land).toMatchObject({ state: "pending", attempts: 0 });
			const card = shownNow(h.transport, lane.meta.land?.cardTs ?? "");
			expect(card.text).toContain("자동 머지 안 함: 재실행 검사 실패 1/1");
			expect(card.components).toContain(mergeId(lane));
			expect(card.components).toContain(discardId(lane));
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		});

		test("a lane closed past timed-out checks (확인 불가 승인): never auto-merged; the card asks with the ⚠️ and ⏳ lines", async () => {
			const slow = 'bun test [check: command ["sh","-c","exit 0 # slow"]]';
			const real = createLaneHostOps();
			const { repo, counted, h } = autoLandHarness({
				requestApproval: async () => "approved" as const,
				hostOps: {
					...real,
					runCheck: async (input) =>
						input.argv.at(-1) === "exit 0 # slow" ? { code: null, output: "", timedOut: true } : real.runCheck(input),
				},
			});
			const started = await startLandLane(h, repo, { acceptance: [CHECK_A, slow] });
			commitIn(started.cwd, "a.txt");
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
			h.advance(CLAIM_GRACE_MS);
			await tick(h);

			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("closed");
			expect(lane.meta.land?.autoLandHeld).toBe(INCONCLUSIVE_APPROVED);
			expectAsked(h, lane, counted.calls, "재실행 검사 확인 불가 1/2 · 확인 불가 승인으로 통과");
			const card = cardPosts(h.transport, lane)[0]?.content ?? "";
			expect(card).toContain("⚠️ 확인 불가 승인으로 닫힌 레인입니다(재실행 검사 900초 초과를 오너가 승인).");
			expect(card).toContain("✅ check 1/2 통과 · ⏳ 1 확인 불가");
			expect(card).not.toContain("❌");
			expect(card).not.toContain("재실행 검사 실패");

			// A later tick does not merge it either.
			await tick(h);
			expect(counted.calls).toHaveLength(0);
		});

		test("worker- and git-written text on an outcome card is escaped for the platform text format", async () => {
			const { repo, lane } = await closedLane();
			const hostile = "<https://evil.test|click> <!channel> a&b";
			const escaped = "&lt;https://evil.test|click&gt; &lt;!channel&gt; a&amp;b";
			const claimed = { ...lane, meta: { ...lane.meta, claim: { repo, commit: "c", summary: hostile, claimedAt: 1 } } };
			expect(buildLaneOutcomeCard(claimed, { kind: "ask" }).text).toContain(`• ${escaped}`);
			const blocked = {
				...lane,
				meta: { ...lane.meta, land: { state: "blocked" as const, attempts: 0, reason: hostile, cleanup: hostile } },
			};
			const text = buildLaneOutcomeCard(blocked, { kind: "result" }).text;
			expect(text).toContain(`사유: ${escaped}`);
			expect(text).not.toContain("<!channel>");
		});

		test("laneLandBlockers names every reason; [] only when none applies", async () => {
			const { repo, lane, sha } = await closedLane();
			const policy = { repos: [repo], maxRisk: "L2" as const };
			expect(laneLandBlockers(lane, policy, true, false)).toEqual([]);
			expect(laneLandBlockers(lane, policy, false, false)).toEqual(["저장소가 taskAutoLand.repos 밖"]);
			expect(laneLandBlockers(lane, { ...policy, maxRisk: "L1" }, true, false)).toEqual(["위험 L2 > L1"]);
			expect(laneLandBlockers(lane, policy, true, true)).toEqual(["동결 중"]);
			const noChecks = { ...lane, meta: { ...lane.meta, checks: undefined } };
			expect(laneLandBlockers(noChecks, policy, true, false)).toEqual(["재실행 검사 없음"]);
			// Checks of another commit prove nothing about the claim.
			const stale = { ...lane, meta: { ...lane.meta, checks: { head: "0".repeat(40), results: [] } } };
			expect(laneLandBlockers(stale, policy, true, false)).toEqual(["재실행 검사 없음"]);
			const failed = {
				...lane,
				meta: {
					...lane.meta,
					checks: { head: sha, results: [{ id: "AC-1", signal: "s", ok: false, detail: "exit 1" }] },
				},
			};
			expect(laneLandBlockers(failed, policy, true, false)).toEqual(["재실행 검사 실패 1/1"]);
			// A receipt made on another runtime holds the merge; the checks' own runtime never does.
			const identity = { omp: "omp 18.19.0", source: "unknown", os: process.platform, arch: process.arch };
			const reviewPolicy = { ...policy, review: { model: "m", timeoutMs: 1 } };
			const now = { identity, review: { model: "m", overlay: "0".repeat(16) } };
			const receipt = (omp: string, over = {}): LaneReview => ({
				sha,
				verdict: "CLEAR",
				model: "m",
				at: 1,
				notes: "",
				runtime: {
					head: sha,
					omp,
					source: "unknown",
					os: process.platform,
					arch: process.arch,
					overlay: "0".repeat(16),
				},
				...over,
			});
			const withReview = (review: LaneReview, checksRuntime = identity) => ({
				...lane,
				meta: {
					...lane.meta,
					review,
					checks: {
						...lane.meta.checks,
						head: sha,
						results: lane.meta.checks?.results ?? [],
						runtime: { ...checksRuntime, head: sha },
					},
				},
			});
			expect(laneLandBlockers(withReview(receipt("omp 18.19.2")), reviewPolicy, true, false, now)).toEqual([]);
			expect(laneLandBlockers(withReview(receipt("omp 18.18.7")), reviewPolicy, true, false, now)).toEqual([
				"독립 리뷰 영수증 오래됨(omp 18.18 → 18.19)",
			]);
			const earlier = { ...receipt("omp 18.18.7"), runtime: undefined };
			expect(laneLandBlockers(withReview(earlier), reviewPolicy, true, false, now)).toEqual([]);
			expect(
				laneLandBlockers(
					withReview(receipt("omp 18.19.0"), { ...identity, omp: "omp 1.0.0" }),
					reviewPolicy,
					true,
					false,
					now,
				),
			).toEqual([]);
			const timedOut = { id: "AC-2", signal: "t", ok: false, detail: "900초 안에 끝나지 않았습니다(확인 불가)" };
			const inconclusive = {
				...lane,
				meta: {
					...lane.meta,
					checks: {
						head: sha,
						results: [
							{ id: "AC-1", signal: "s", ok: true, detail: "exit 0" },
							{ ...timedOut, inconclusive: true as const },
						],
					},
				},
			};
			expect(laneLandBlockers(inconclusive, policy, true, false)).toEqual(["재실행 검사 확인 불가 1/2"]);
			const both = {
				...lane,
				meta: {
					...lane.meta,
					checks: {
						head: sha,
						results: [
							{ id: "AC-1", signal: "s", ok: false, detail: "exit 1" },
							{ ...timedOut, inconclusive: true as const },
						],
					},
				},
			};
			expect(laneLandBlockers(both, policy, true, false)).toEqual([
				"재실행 검사 실패 1/2",
				"재실행 검사 확인 불가 1/2",
			]);
			const approved = {
				...inconclusive,
				meta: {
					...inconclusive.meta,
					land: { state: "pending" as const, attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
				},
			};
			expect(laneLandBlockers(approved, policy, true, false)).toEqual([
				"재실행 검사 확인 불가 1/2",
				"확인 불가 승인으로 통과",
			]);
			const approvedCard = buildLaneOutcomeCard(approved, { kind: "ask", ownerUserId: OWNER });
			expect(approvedCard.text).toContain(
				"⚠️ 확인 불가 승인으로 닫힌 레인입니다(재실행 검사 900초 초과를 오너가 승인).",
			);
			expect(approvedCard.text).toContain("✅ check 1/2 통과 · ⏳ 1 확인 불가 — ");
			expect(approvedCard.text).not.toContain("❌");
			expect(approvedCard.fields).toContainEqual({ label: "재실행 검사", value: "1/2 · ⏳ 1 확인 불가" });
			// Without timed-out checks the card reads exactly as before.
			expect(buildLaneOutcomeCard(lane, { kind: "ask" }).text).not.toContain("확인 불가");
			expect(buildLaneOutcomeCard(lane, { kind: "ask" }).text).not.toContain("변경 보기");
			const held = {
				...lane,
				meta: { ...lane.meta, land: { state: "pending" as const, attempts: 0, autoLandHeld: "무결성 승인" } },
			};
			expect(laneLandBlockers(held, policy, true, false)).toEqual(["무결성 승인으로 통과"]);
			const all = laneLandBlockers({ ...failed, meta: { ...failed.meta, risk: "L4" } }, policy, false, true);
			expect(all).toEqual(["저장소가 taskAutoLand.repos 밖", "위험 L4 > L2", "재실행 검사 실패 1/1", "동결 중"]);

			const card = buildLaneOutcomeCard(lane, { kind: "ask", ownerUserId: OWNER, skipped: all });
			expect(card.text).toContain(reasonTask(all.join(" · ")));
			expect(card.buttons?.map((button) => button.actionId)).toEqual([mergeId(lane), discardId(lane)]);
			expect(card.buttons?.map((button) => button.label)).toEqual(["머지", "폐기"]);
		});

		test("review confidence AC-5: the confident band {L3, 0.85} lets an explicit L3 lane through on CLEAR 0.90 only", async () => {
			const { repo, lane, sha } = await closedLane({}, { risk: "L3" });
			const review = { model: "m", timeoutMs: 1000 };
			const policy = {
				repos: [repo],
				maxRisk: "L2" as const,
				review: { ...review, confident: { maxRisk: "L3" as const, minConfidence: 0.85 } },
			};
			const receipt = { sha, verdict: "CLEAR" as const, model: "m", at: 0, notes: "" };
			const withReview = (row: LaneRow, over: Partial<NonNullable<LaneRow["meta"]["review"]>> | undefined) => ({
				...row,
				meta: { ...row.meta, review: over === undefined ? undefined : { ...receipt, ...over } },
			});
			expect(laneLandBlockers(withReview(lane, { confidence: 0.9 }), policy, true, false)).toEqual([]);
			expect(laneLandBlockers(withReview(lane, { confidence: 0.85 }), policy, true, false)).toEqual([]);
			expect(laneLandBlockers(withReview(lane, { confidence: 0.8 }), policy, true, false)).toEqual([
				"독립 리뷰 CLEAR(확신도 0.80 < 0.85, 위험 L3)",
			]);
			expect(laneLandBlockers(withReview(lane, {}), policy, true, false)).toEqual([
				"독립 리뷰 CLEAR(확신도 없음, 위험 L3)",
			]);
			expect(laneLandBlockers(withReview(lane, { verdict: "BLOCK", confidence: 0.95 }), policy, true, false)).toEqual([
				REVIEW_BLOCK,
			]);
			expect(laneLandBlockers(withReview(lane, undefined), policy, true, false)).toEqual([REVIEW_MISSING]);
			expect(
				laneLandBlockers(withReview(lane, { verdict: "inconclusive", reason: "시간 초과" }), policy, true, false),
			).toEqual(["독립 리뷰 확인 불가(시간 초과)"]);
			// A lane without a risk (DEFAULT_LANE_RISK L3) and an L4 lane are outside the band: the risk only, no review reason.
			const unrated = { ...lane, meta: { ...withReview(lane, { confidence: 0.99 }).meta, risk: undefined } };
			expect(laneLandBlockers(unrated, policy, true, false)).toEqual(["위험 L3 > L2"]);
			const l4 = { ...lane, meta: { ...lane.meta, risk: "L4" as const, review: undefined } };
			expect(laneLandBlockers(l4, policy, true, false)).toEqual(["위험 L4 > L2"]);
			expect(
				laneLandBlockers({ ...unrated, meta: { ...unrated.meta, review: undefined } }, policy, true, false),
			).toEqual(["위험 L3 > L2"]);
			// Without confident an explicit L3 lane is held by its risk only, whatever its review says.
			expect(laneLandBlockers(withReview(lane, { confidence: 0.99 }), { ...policy, review }, true, false)).toEqual([
				"위험 L3 > L2",
			]);
			expect(laneLandBlockers(withReview(lane, undefined), { ...policy, review }, true, false)).toEqual([
				"위험 L3 > L2",
			]);
			// At or below maxRisk the band plays no part: a plain CLEAR without a confidence lets it through.
			const l2 = { ...withReview(lane, {}), meta: { ...withReview(lane, {}).meta, risk: "L2" as const } };
			expect(laneLandBlockers(l2, policy, true, false)).toEqual([]);
		});

		test("review confidence AC-7·D: the auto card shows the CLEAR confidence with two decimals", async () => {
			const { lane, sha } = await closedLane();
			const shown = (confidence?: number) =>
				buildLaneOutcomeCard(
					{
						...lane,
						meta: {
							...lane.meta,
							review: {
								sha,
								verdict: "CLEAR",
								model: "m/x",
								at: 0,
								notes: "",
								...(confidence === undefined ? {} : { confidence }),
							},
						},
					},
					{ kind: "auto" },
				).text;
			expect(shown(0.9)).toContain("🔎 독립 리뷰 CLEAR 0.90 · m/x");
			// An older receipt without a confidence reads as before.
			expect(shown()).toContain("🔎 독립 리뷰 CLEAR · m/x");
		});

		test("run QA AC-2·AC-3·AC-4·AC-5 (bot-org-risk-gates 단계 3): the QA reasons of laneLandBlockers", async () => {
			const { repo, lane, sha } = await closedLane({}, { risk: "L3" });
			const review = { model: "m", timeoutMs: 1000, confident: { maxRisk: "L3" as const, minConfidence: 0.8 } };
			const qa = { minRisk: "L3" as const, overlay: "/qa.omp.yml", model: "zai/glm-5.3-flash:high", timeoutMs: 1000 };
			const policy = { repos: [repo], maxRisk: "L2" as const, review, qa };
			const cleared: LaneRow = {
				...lane,
				meta: {
					...lane.meta,
					review: { sha, verdict: "CLEAR", model: "m", at: 0, notes: "", confidence: 0.9 },
				},
			};
			const withQa = (row: LaneRow, over: Partial<NonNullable<LaneRow["meta"]["qa"]>> | undefined): LaneRow => ({
				...row,
				meta: {
					...row.meta,
					qa: over === undefined ? undefined : { sha, verdict: "PASS", findings: [], model: qa.model, at: 0, ...over },
				},
			});
			// AC-1: the claim commit's PASS lets it through.
			expect(laneLandBlockers(withQa(cleared, {}), policy, true, false)).toEqual([]);
			expect(laneLandBlockers(withQa(cleared, undefined), policy, true, false)).toEqual([QA_MISSING]);
			// AC-2
			expect(laneLandBlockers(withQa(cleared, { verdict: "FAIL" }), policy, true, false)).toEqual([QA_FAIL]);
			expect(
				laneLandBlockers(withQa(cleared, { verdict: "inconclusive", reason: "시간 초과" }), policy, true, false),
			).toEqual(["실행 QA 확인 불가(시간 초과)"]);
			// AC-3: a new claim commit (its checks and review follow it) is not freed by the old commit's PASS.
			const next = "f".repeat(40);
			const passed = withQa(cleared, {});
			const reclaimed: LaneRow = {
				...passed,
				meta: {
					...passed.meta,
					sha: next,
					checks: { head: next, results: passed.meta.checks?.results ?? [] },
					review: { sha: next, verdict: "CLEAR", model: "m", at: 0, notes: "", confidence: 0.9 },
				},
			};
			expect(laneLandBlockers(reclaimed, policy, true, false)).toEqual([QA_MISSING]);
			// AC-4: an L2 lane, and any lane without policy.qa, has no QA reason.
			const l2: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: "L2" } };
			expect(laneLandBlockers(l2, policy, true, false)).toEqual([]);
			const { qa: _off, ...withoutQa } = policy;
			expect(laneLandBlockers(withQa(cleared, undefined), withoutQa, true, false)).toEqual([]);
			expect(laneLandBlockers(withQa(cleared, { verdict: "FAIL" }), withoutQa, true, false)).toEqual([]);
			// AC-5: an L4 (unreviewable) lane and an unrated one outside the band get the risk only, never a QA reason.
			const l4: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: "L4", review: undefined } };
			expect(laneLandBlockers(l4, policy, true, false)).toEqual(["위험 L4 > L2"]);
			const unrated: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: undefined } };
			expect(laneLandBlockers(unrated, policy, true, false)).toEqual(["위험 L3 > L2"]);
		});

		test("run QA: the cards show the receipt under the review line with at most three redacted findings", async () => {
			const { lane, sha } = await closedLane({}, { risk: "L3" });
			const token = ["xoxb", "TEST", "0"].join("-");
			const findings = ["bun test → 3 fail", `token ${token} 노출`, "셋째", "넷째"];
			const row = (verdict: "PASS" | "FAIL" | "inconclusive", reason?: string): LaneRow => ({
				...lane,
				meta: {
					...lane.meta,
					review: { sha, verdict: "CLEAR", model: "m/x", at: 0, notes: "" },
					qa: {
						sha,
						verdict,
						findings,
						model: "zai/glm-5.3-flash:high",
						at: 0,
						...(reason === undefined ? {} : { reason }),
					},
				},
			});
			const auto = buildLaneOutcomeCard(row("PASS"), { kind: "auto" }).text;
			expect(auto).toContain("🔎 독립 리뷰 CLEAR · m/x\n🧪 실행 QA(glm-5.3-flash): PASS");
			const ask = buildLaneOutcomeCard(row("FAIL"), { kind: "ask", skipped: [QA_FAIL] }).text;
			expect(ask).toContain("🧪 실행 QA(glm-5.3-flash): FAIL");
			expect(ask).toContain("> bun test → 3 fail");
			expect(ask).toContain("> 셋째");
			expect(ask).not.toContain("넷째");
			expect(ask).not.toContain(token);
			expect(ask).toContain("> token [REDACTED] 노출");
			const unsure = buildLaneOutcomeCard(row("inconclusive", "시간 초과"), { kind: "ask" }).text;
			expect(unsure).toContain("🧪 실행 QA(glm-5.3-flash): 확인 불가(시간 초과)");
			// A receipt of another commit is not shown.
			const stale: LaneRow = { ...row("PASS"), meta: { ...row("PASS").meta, sha: "f".repeat(40) } };
			expect(buildLaneOutcomeCard(stale, { kind: "auto" }).text).not.toContain("실행 QA");
		});
	});

	// an owner act that lands during an await is honoured after it.
	describe("land races: pause during the core rebase, auto-merge switched off (qa-tuv-land-races)", () => {
		test("defect 2: a lane paused while the core rebases stays paused: no claim, no close, no merge", async () => {
			const { repo, base } = repoWithOrigin();
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const counted = countingLand();
			const h = harness({
				land: counted.land,
				rebaseGit: async (args) => {
					if (args.includes("rebase") && !args.includes("--abort")) {
						entered.resolve();
						await gate.promise;
					}
					return defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
				},
			});
			const { lane } = await closeLane(h, repo);
			const ahead = commitIn(repo, "elsewhere.txt");

			const landing = h.manager.requestLand(lane.name, "owner");
			await within(entered.promise, 10_000, "the core rebase");
			await h.manager.pause(lane.name, "owner-message");
			expect(requireLane(h, lane.name).status).toBe("paused");
			gate.resolve();
			await landing;
			await h.settle();

			const after = requireLane(h, lane.name);
			expect(after.status).toBe("paused");
			expect(after.meta.pausedFrom).toBe("working");
			expect(after.meta.claim).toBeUndefined();
			expect(after.history.filter((entry) => entry.event === "closed")).toHaveLength(1);
			expect(counted.calls).toHaveLength(1);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
			expect(h.logs.some((line) => line.includes("event=lane_core_rebase_superseded"))).toBe(true);
		});

		test("defect 4: taskAutoLand switched off while an auto-merge waits: nothing lands, the card asks the owner", async () => {
			const { repo, bare, base } = repoWithOrigin();
			const counted = countingLand();
			let busy = true;
			let policy: { repos: string[]; maxRisk: "L2" } | undefined = { repos: [repo], maxRisk: "L2" };
			const h = harness({ land: counted.land, autoLandPolicy: () => policy, laneBusy: () => busy });
			const { lane } = await closeLane(h, repo);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
			const before = headOf(bare, `refs/heads/${base}`);

			policy = undefined;
			busy = false;
			await tick(h);
			expect(counted.calls).toHaveLength(0);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("pending");
			expect(after.meta.land?.requestedBy).toBeUndefined();
			const withdrawn = after.history.find((entry) => entry.event === "auto_land_withdrawn");
			expect(withdrawn?.detail).toContain("자동 머지 꺼짐");
			expect(headOf(repo, `refs/heads/${base}`)).not.toBe(lane.meta.sha);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			expect(shownNow(h.transport, cardPosts(h.transport, lane)[0]?.id ?? "").components).toContain(mergeId(lane));
		});

		describe("closed lanes whose land is pending or blocked", () => {
			const blockLand = (h: LaneHarness, name: string): void => {
				h.store.transitionLane(name, "working", { event: "reopened" });
				h.store.transitionLane(name, "done-claimed", { event: "claim" });
				h.store.transitionLane(
					name,
					"closed",
					{ event: "land_blocked" },
					{ land: { state: "blocked", attempts: 3, reason: "x" } },
				);
			};
			test("AC-2: blocked, the claim cherry-picked (rebased) into the base branch, worktree clean: one tick closes it landed", async () => {
				const { repo, h, lane, sha } = await closedLane();
				blockLand(h, lane.name);
				commitIn(repo, "c.txt");
				git(repo, "cherry-pick", sha);
				expect(headOf(repo)).not.toBe(sha);
				await tick(h);
				const row = requireLane(h, lane.name);
				expect(row.status).toBe("closed");
				expect(row.meta.land?.state).toBe("landed");
				expect(row.history.at(-1)).toMatchObject({ event: "landed", sha });
				expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
				expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			});

			test("AC-2 (C): a conflict resolution changed the claim's patch and the rebased tip is in the base branch only by equal patches", async () => {
				const { repo, h, lane, sha } = await closedLane();
				blockLand(h, lane.name);
				const worktree = lane.meta.worktree ?? "";
				const base = baseOf(repo);
				commitIn(repo, "c.txt");
				git(worktree, "rebase", "-q", base);
				writeFileSync(join(worktree, "a.txt"), "a.txt resolved\n");
				git(worktree, "commit", "-q", "-a", "--amend", "--no-edit");
				const resolved = headOf(worktree);
				const tip = commitIn(worktree, "d.txt");
				commitIn(repo, "e.txt");
				git(repo, "cherry-pick", resolved, tip);
				expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
				expect(() => git(repo, "merge-base", "--is-ancestor", tip, base)).toThrow();
				expect(git(repo, "cherry", base, tip)).not.toContain("+");
				await tick(h);
				expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
				expect(existsSync(worktree)).toBe(false);
				expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			});

			test("AC-3: pending and not in the base branch: nothing changes", async () => {
				const { repo, h, lane } = await closedLane();
				expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
				await tick(h);
				const row = requireLane(h, lane.name);
				expect(row.status).toBe("closed");
				expect(row.meta.land?.state).toBe("pending");
				expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
				expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			});

			test("r58 F6: a displaced outcome card joins the retire retry list, and a failed supersede edit is retried on re-close", async () => {
				const { repo } = repoWithOrigin();
				let h!: LaneHarness;
				// The landing fails after the Outcome card is up: queue edit failures for the window between the
				// land returning and the supersede edit (syncLane's redraws may take the first ones).
				const land: LandLane = async () => {
					h.transport.failNext.editMessage = [new Error("edit boom"), new Error("edit boom"), new Error("edit boom")];
					return { state: "blocked", reason: "merge conflict needs the owner" };
				};
				h = harness({
					land,
					autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
				});
				const { lane } = await closeLane(h, repo);
				const closed = requireLane(h, lane.name);
				expect(closed.meta.land?.state).toBe("blocked");
				const freshCard = closed.meta.land?.cardTs;
				if (freshCard === undefined) throw new Error("no fresh result card");
				// The displaced Outcome card is recorded for retry even though its supersede edit failed.
				const retired = closed.meta.guard?.retiredCardTs ?? [];
				expect(retired).toHaveLength(1);
				const oldCard = retired[0] ?? "";
				expect(oldCard).not.toBe(freshCard);
				expect(h.logs.some((line) => line.includes("lane_card_edit_failed"))).toBe(true);
				const editsOfOld = () => h.transport.calls.filter((c) => c.method === "editMessage" && c.messageId === oldCard);
				expect(editsOfOld()).toHaveLength(1);

				// Reopen (the current pointer joins the retry list) and close again with no card yet.
				const sha = closed.meta.baseSha ?? "HEAD";
				h.store.transitionLane(
					lane.name,
					"working",
					{ event: "reopened" },
					{ ...resetRunMeta(closed.meta, 1_800_000_000_000), land: undefined },
				);
				h.store.transitionLane(lane.name, "done-claimed", { event: "claim", sha }, { sha });
				h.store.transitionLane(
					lane.name,
					"closed",
					{ event: "closed", sha },
					{ sha, land: { state: "pending", attempts: 0 } },
				);
				expect(requireLane(h, lane.name).meta.guard?.retiredCardTs).toEqual([oldCard, freshCard]);
				h.transport.failNext.editMessage = [];
				await tick(h);
				// The re-close posts a new card and retries the supersede edit of the displaced card.
				expect(editsOfOld().length).toBeGreaterThan(1);
				expect(JSON.stringify(editsOfOld().at(-1))).toContain("지난 카드");
			});
		});
	});

	describe("the conversation that started a lane hears how its landing ended", () => {
		const PARENT_THREAD = "400000000000000001";
		const PARENT = `discord/ch/${CHANNEL}/t/${PARENT_THREAD}`;

		async function parentLane(h: LaneHarness, repo: string, parentOrigin?: string): Promise<LaneRow> {
			const started = await h.manager.start({
				title: "child",
				cwd: repo,
				channel: CHANNEL,
				acceptance: [CHECK_A],
				risk: "L2",
				...(parentOrigin === undefined ? {} : { parentOrigin }),
			});
			await h.settle();
			commitIn(started.cwd, "a.txt");
			await claim(h, started, "a.txt 추가");
			return requireLane(h, started.name);
		}

		test("landed: one [자동 후속] row in the parent conversation's own thread; showing the result again adds none", async () => {
			const { repo } = repoWithOrigin();
			const h = harness({ land: realLander() });
			const lane = await parentLane(h, repo, PARENT);
			await ownerLand(h, lane.name);
			const rows = h.store.listInbound({ originKey: PARENT });
			expect(rows.map((r) => r.platformMessageId)).toEqual([`lane:${lane.name}:parent:landed:1`]);
			const row = rows[0];
			expect(row?.threadRef).toBe(`${CHANNEL}:${PARENT_THREAD}`);
			expect(row?.textRef.startsWith("[자동 후속] 레인")).toBe(true);
			expect(row?.textRef).toContain("반영");
			await ownerLand(h, lane.name);
			expect(h.store.listInbound({ originKey: PARENT })).toHaveLength(1);
		});

		test("discarded: the parent hears it too", async () => {
			const { repo } = repoWithOrigin();
			const h = harness({ land: realLander() });
			const lane = await parentLane(h, repo, PARENT);
			await h.manager.discard(lane.name);
			await h.settle();
			const rows = h.store.listInbound({ originKey: PARENT });
			expect(rows.map((r) => r.platformMessageId)).toEqual([`lane:${lane.name}:parent:discarded:1`]);
			expect(rows[0]?.textRef).toContain("폐기");
		});

		test("r63 F3: a reopened lane blocked a second time tells the parent again as a new row", async () => {
			const { repo } = repoWithOrigin();
			const h = harness({ land: realLander() });
			const lane = await parentLane(h, repo, PARENT);
			// A dirty base checkout blocks the landing; the worktree stays, so the lane can reopen.
			writeFileSync(join(repo, "README.md"), "edited by somebody\n");
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
			expect(h.store.listInbound({ originKey: PARENT }).map((r) => r.platformMessageId)).toEqual([
				`lane:${lane.name}:parent:blocked:1`,
			]);
			// Reopen bumps the run sequence; rework and close again, and the still-dirty checkout blocks again.
			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
			await h.settle();
			commitIn(lane.cwd, "b.txt");
			await claim(h, lane, "b.txt 추가");
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
			expect(h.store.listInbound({ originKey: PARENT }).map((r) => r.platformMessageId)).toEqual([
				`lane:${lane.name}:parent:blocked:1`,
				`lane:${lane.name}:parent:blocked:2`,
			]);
		});

		test("a lane without a parent conversation sends nothing anywhere", async () => {
			const { repo } = repoWithOrigin();
			const h = harness({ land: realLander() });
			const lane = await parentLane(h, repo);
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
			expect(h.store.listInbound().filter((r) => r.platformMessageId.includes(":parent:"))).toEqual([]);
		});
	});

	describe("a closed lane's child across its landing (warm prompt cache)", () => {
		test("the child stays up after the close and a rebase conflict hands the work back to that same child", async () => {
			const { repo, base, h, lane, watched, child } = await restingClosedLane();

			// The base moved with a conflicting edit: the landing sends the lane back to work on the same child.
			conflictIn(repo);
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).status).toBe("working");
			const told = [...h.steers(lane.originKey), ...h.prompts(lane.originKey)].filter((text) => text.includes(base));
			expect(told.some((text) => text.includes("rebase"))).toBe(true);
			expect(h.drivers.get(lane.originKey)).toBe(child);
			expect(watched.up()).toBe(true);
			expect(watched.upAtRemoval).toEqual([]);
		});

		test("a landing that merges stops the resting child before it removes the worktree", async () => {
			const { h, lane, watched } = await restingClosedLane();
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
			expect(watched.upAtRemoval).toEqual([false]);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		});

		test("a child stop that fails before the cleanup keeps the worktree and does not report the landing done", async () => {
			const { h, lane } = await closedLane({
				land: realLander(),
				stopWhenIdle: async () => {
					throw new Error("ssh stop failed");
				},
			});
			expect((await ownerLand(h, lane.name)).text).not.toContain("✅");
			expect(requireLane(h, lane.name).meta.land?.state).not.toBe("landed");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(h.logs.some((line) => line.includes("event=lane_land_unavailable"))).toBe(true);
		});
	});
});
