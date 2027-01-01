import { join } from "node:path";
import type { JabbuConfig } from "../config";
import type { LanePrLand, PrLandOutcome } from "../lane-meta-deps";
import { redact } from "../redact";
import { checkLeaks, findGitleaks } from "../release/leak-check";
import type { LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import type { LaneCardView } from "./card";
import { unmention } from "./chat-text";
import type { LandResult } from "./land";
import type { ProgressArchiveResult } from "./lane-artifacts";
import type { LaneManagerDeps } from "./manager-types";
import { defaultPrTools } from "./pr";
import { isPollStep, runPrLanding } from "./pr-land";
import { runPrLandSerialized } from "./pr-land-queue";
import {
	allowMergeOf,
	type LaneLandMode,
	type PrLandDeps,
	type PrLandInput,
	prOpenedText,
	reworkedPrLand,
} from "./pr-land-steps";
import { nextRetiredCardTs } from "./proof-card-guard";
import { repoMatchesCommonDir } from "./repo-match";
import { landWithdrawn, laneStartOf } from "./status";
import { defaultGit } from "./verify";

/** `lanes.land` entry of the repository `repo` (live config), matched like `taskAutoLand.repos`; `undefined` = none. */
export async function landModeOf(
	config: Pick<JabbuConfig, "lanes" | "recordsRepo">,
	repo: string,
	matches: typeof repoMatchesCommonDir = repoMatchesCommonDir,
): Promise<LaneLandMode | undefined> {
	const { recordsRepo } = config;
	for (const [path, entry] of Object.entries(config.lanes?.land ?? {})) {
		if (!(await matches(repo, [path]))) continue;
		if (recordsRepo === undefined) return { config: entry };
		return { config: entry, denylistFile: join(recordsRepo, "release", "denylist.txt") };
	}
	return undefined;
}

/** What the PR landing needs of its lane manager. */
export interface PrLandCtx {
	deps: LaneManagerDeps;
	removeWorktree: PrLandDeps["removeWorktree"];
	patchLand(name: string, patch: Partial<LaneLand>, entry?: { event: string; detail?: string }): LaneRow;
	/** `LaneCore.holdTurns`. */
	holdTurns(lane: LaneRow): Promise<boolean>;
	preserve(name: string, worktree: string): Promise<void>;
	archiveProgress(name: string, worktree: string): Promise<ProgressArchiveResult>;
	sync(row: LaneRow): Promise<LaneRow>;
	showResult(row: LaneRow, fresh: boolean): Promise<void>;
	editCard(row: LaneRow, cardTs: string, view: LaneCardView): Promise<void>;
	post(lane: LaneRow, text: string): Promise<unknown>;
	send(name: string, kind: string, text: string): Promise<boolean>;
	/** The owner-facing text of a rework held by a freeze; `undefined` when not frozen. */
	holdRework(lane: LaneRow, reason: string): Promise<string | undefined>;
}

/** Steered into a lane sent back to work: it stacks new commits on the same branch. */
const reworkPrompt = (branch: string, reason: string, notice: string): string =>
	[
		`[jabbu] PR 반영을 마치지 못했습니다: ${reason}. 레인을 다시 working으로 돌렸습니다.`,
		notice,
		`- 같은 브랜치 \`${branch}\`에 새 커밋을 쌓으세요. rebase·amend·force push는 하지 마세요(이미 올라간 커밋을 고쳐 쓰면 push가 거절됩니다).`,
		"- 머지·push는 코어가 합니다. 끝나면 `jabbu_claim_done`을 다시 호출하세요. 코어가 검사와 누출 검사를 다시 돌린 뒤 같은 PR에 올립니다.",
	].join("\n");

/** Runs and settles the PR landings (`land.mode` pr) of the lane manager. */
export class PrLandHost {
	readonly #ctx: PrLandCtx;
	readonly #abort = new AbortController();
	/** The last read failure posted per lane: the same reason is not repeated until a read succeeds. */
	readonly #warned = new Map<string, string>();

	constructor(ctx: PrLandCtx) {
		this.#ctx = ctx;
	}

	/** The reads of a poll are cut; the write steps are not aborted — a re-run continues from the saved step. */
	stop(): void {
		this.#abort.abort();
	}

	/** One run of the lane's PR landing from its saved step; rejects when git or gh cannot run.
	 * Runs of the same repository are serialized (`runPrLandSerialized`): two lanes landing to one repo
	 * must not race for the local base sync. */
	async run(
		lane: LaneRow,
		mode: LaneLandMode | undefined,
		at: { repo: string; worktree: string; branch: string; baseBranch: string; sha: string },
		autoStop?: PrLandInput["autoStop"],
	): Promise<PrLandOutcome> {
		const { deps } = this.#ctx;
		const name = lane.name;
		const land = lane.meta.land;
		if (mode?.config.mode !== "pr")
			return { kind: "blocked", reason: "이 반영은 PR 모드로 시작했지만 lanes.land 설정이 pr이 아닙니다." };
		// `lane` was read before the caller's awaits: a `멈춰` that came since must not be written over below.
		const withdrawn = (): boolean => landWithdrawn(deps.store.getLane(name)?.meta.land);
		if (withdrawn()) return { kind: "waiting" };
		const now = deps.clock.now();
		let prLand = land?.prLand;
		// The owner's resume of a held landing starts its CI wait afresh — once: the resumed landing joins the
		// `pr-open` polling regime, so the next ticks poll it on the 60 s throttle instead of re-running (and
		// re-resetting) it from `tickLanding`. Clearing `requestedBy` without `pr-open` would strand it instead:
		// `tickLanding` needs `requestedBy`, `tickPrLand` needs `pr-open`. The resume also resets the CI failure
		// budgets: the clock and the failure budgets start over.
		const resumed = land?.requestedBy === "owner" && prLand !== undefined && isPollStep(prLand);
		if (resumed && prLand !== undefined)
			prLand = {
				...prLand,
				mergeApproved: true,
				pushedAt: now,
				readFails: 0,
				bounces: 0,
				mergeReadFails: 0,
			};
		const autoMerge = mode.config.autoMerge !== false;
		if (land?.mode !== "pr" || prLand !== land.prLand || autoMerge !== land.autoMerge) {
			const row = this.#ctx.patchLand(name, {
				mode: "pr",
				autoMerge,
				...(resumed ? { state: "pr-open", requestedBy: undefined } : {}),
				...(prLand === undefined ? {} : { prLand }),
			});
			// The open PR's card says who merges it: a setting changed since is shown at this read.
			if (row.meta.land?.state === "pr-open" && autoMerge !== (land?.autoMerge !== false))
				await this.#ctx.showResult(row, false);
		}
		const seams = deps.prLandSeams ?? {};
		return runPrLandSerialized(at.repo, () =>
			runPrLanding(
				{
					...at,
					checksHead: lane.meta.checks?.head,
					title: lane.title,
					summary: redact(lane.meta.claim?.summary ?? lane.title),
					config: mode.config,
					denylistFile: mode.denylistFile,
					frozen: () => deps.frozen?.() !== undefined,
					withdrawn,
					autoStop,
					start: laneStartOf(lane),
					allowMerge: resumed ? "owner" : allowMergeOf({ prLand, config: mode.config }),
					prLand,
				},
				{
					git: seams.git ?? defaultGit,
					tools: deps.prTools ?? defaultPrTools,
					signal: this.#abort.signal,
					checkLeaks: seams.checkLeaks ?? checkLeaks,
					gitleaks: "gitleaks" in seams ? seams.gitleaks : findGitleaks(),
					crash: seams.crash,
					removeWorktree: this.#ctx.removeWorktree,
					// An idle child of this lane still has the worktree as its cwd: it stops only now, so a PR sent
					// back to work (CI failure, base conflict) resumes on the same child and its warm prompt cache.
					beforeCleanup: async () => {
						const empty = await this.#ctx.holdTurns(lane);
						await this.#ctx.preserve(name, at.worktree);
						return empty;
					},
					archiveProgress: () => this.#ctx.archiveProgress(name, at.worktree),
					now: () => deps.clock.now(),
					save: (saved) => void this.#ctx.patchLand(name, { prLand: saved }),
				},
			),
		);
	}

	/**
	 * Records what a run ended with. `landed`, `blocked` and `held` come back as the `LandResult` the lane manager's own
	 * landing code finishes with; the others are settled here and answered with the owner-facing text.
	 */
	async settle(lane: LaneRow, outcome: PrLandOutcome, unattended: boolean): Promise<string | LandResult> {
		const { store, log, clock } = this.#ctx.deps;
		const name = lane.name;
		const ended = outcome.kind === "landed" || outcome.kind === "blocked" || outcome.kind === "held";
		// The owner said `멈춰` while this ran: the lane keeps waiting for the owner, whatever the run would do next.
		const land = store.getLane(name)?.meta.land;
		if (!ended && landWithdrawn(land))
			return `⏸ 오너가 멈춰 머지를 보류했습니다.${land?.prLand?.number === undefined ? "" : " 만든 PR은 그대로 둡니다."}`;
		switch (outcome.kind) {
			case "landed":
				return {
					state: "landed",
					preSha: outcome.preSha,
					pushed: outcome.pushed,
					...(outcome.cleanup === undefined ? {} : { cleanup: outcome.cleanup }),
				};
			case "blocked":
			case "held":
				return { state: "blocked", reason: outcome.reason };
			case "waiting": {
				const saved = store.getLane(name)?.meta.land?.prLand;
				// A waiting poll is a successful, non-terminal run: it resets the consecutive-error budget
				// (guide: "세 번 연속").
				if (saved !== undefined)
					this.#ctx.patchLand(name, { errors: undefined, prLand: { ...saved, lastPolledAt: clock.now() } });
				if (outcome.warn === undefined) this.#warned.delete(name);
				else if (this.#warned.get(name) !== outcome.warn) {
					this.#warned.set(name, outcome.warn);
					log.warn("lane_pr_land_read_failed", { lane: name, reason: outcome.warn });
					await this.#ctx.post(lane, `⚠️ PR 반영 읽기 실패 · ${unmention(outcome.warn)}`);
				}
				return saved?.headWaitSince === undefined
					? "⏳ PR의 CI를 기다리는 중입니다."
					: "⏳ PR이 방금 올린 커밋을 보여 줄 때까지 기다리는 중입니다.";
			}
			case "pr-open": {
				const row = this.#ctx.patchLand(
					name,
					{
						state: "pr-open",
						// An auto-merge keeps its mark while the PR waits: it is judged again right before it merges.
						requestedBy: store.getLane(name)?.meta.land?.requestedBy === "auto" ? "auto" : undefined,
						errors: undefined,
						reason: undefined,
						mode: "pr",
						prLand: outcome.prLand,
					},
					{ event: "pr_land_open", detail: outcome.prLand.url ?? "" },
				);
				log.info("lane_pr_land_open", { lane: name, url: outcome.prLand.url ?? "" });
				await this.#ctx.showResult(await this.#ctx.sync(row), unattended);
				return prOpenedText(outcome.prLand.url, outcome.autoMerge !== false);
			}
			case "rework":
				return this.#rework(lane, outcome.reason, outcome.notice, outcome.prLand);
		}
	}

	/** The lane works again on the same branch; its thread gets the failure once (`notice`), the lane a prompt. */
	async #rework(lane: LaneRow, reason: string, notice: string, saved: LanePrLand): Promise<string> {
		const held = await this.#ctx.holdRework(lane, reason);
		if (held !== undefined) return held;
		const { store, clock, log } = this.#ctx.deps;
		const name = lane.name;
		const now = clock.now();
		// As the ledger has it now: the card may have gone up while the landing ran.
		const { land, guard } = (store.getLane(name) ?? lane).meta;
		const cardTs = land?.cardTs;
		const retiredCardTs = nextRetiredCardTs({ land, guard });
		const branch = lane.meta.branch ?? "";
		const working = store.transitionLane(
			name,
			"working",
			{ event: "pr_land_rework", detail: reason },
			{
				startedAt: now,
				lastProgressAt: now,
				milestone: undefined,
				milestoneEvidence: undefined,
				claim: undefined,
				sha: undefined,
				changes: undefined,
				// With the card listed here, an edit below that fails is tried again with the lane's next card.
				...(retiredCardTs === undefined ? {} : { guard: { ...(guard ?? { runSeq: 1 }), retiredCardTs } }),
				land: { state: "pending", attempts: lane.meta.land?.attempts ?? 0, mode: "pr", prLand: reworkedPrLand(saved) },
			},
		);
		log.info("lane_pr_land_rework", { lane: name, reason });
		await this.#ctx.sync(working);
		if (cardTs !== undefined) {
			await this.#ctx.editCard(working, cardTs, {
				kind: "rework",
				reason: `${reason} — 레인이 같은 브랜치 \`${branch}\`를 고칩니다.`,
			});
		}
		await this.#ctx.post(working, unmention(notice));
		const sent = await this.#ctx.send(name, "pr-rework", reworkPrompt(branch, reason, notice));
		if (!sent) {
			// The lane is `working` with the failure notice already in its thread, but no worker instruction:
			// say so in the thread and leave the land record `blocked` instead of `pending`, so the owner can
			// retry the merge and the lane does not look live while nobody told it to rework.
			const unsent = `rework 안내를 레인에 보내지 못했습니다: ${reason}`;
			this.#ctx.patchLand(
				name,
				{ state: "blocked", reason: unsent },
				{ event: "pr_land_rework_send_failed", detail: reason },
			);
			await this.#ctx.post(
				working,
				`⚠️ ${unmention(unsent)} — 레인이 working으로 돌아갔지만 지시를 받지 못했습니다. 이 스레드에 직접 지시하세요.`,
			);
			log.warn("lane_pr_land_rework_send_failed", { lane: name, reason });
			return `🔄 ${reason}. ⚠️ rework 안내를 레인에 보내지 못했습니다 — 레인이 지시를 받지 못했으니 이 스레드에 직접 지시하세요.`;
		}
		return `🔄 ${reason}. 레인이 같은 브랜치에 새 커밋을 쌓은 뒤 다시 완료를 주장합니다.`;
	}
}
