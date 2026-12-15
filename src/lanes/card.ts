import { type ActionButton, mentionToken } from "../channel/port";
import { escapeMrkdwn as baseEscapeMrkdwn, cutCodePointSafe } from "../channel/text";
import { diffViewLink } from "../dispatch/board";
import { cardReason, redact } from "../redact";
import type { LaneRow } from "../store/lane-rows";
import { formatTypicalRange, type TypicalDuration } from "../store/turn-duration";
import { PR_MERGE_LABEL, type TaskCard } from "../tasks/notify";
import { shownHits } from "../tasks/protected-paths";
import { CHECK_TIMEOUT_MS } from "../tasks/signals";
import { workerLine } from "../tasks/worker-tier";
import { overlapLine, PR_MERGE_STEPS, prOpenLines, topLine } from "./card-parts";
import { REVIEW_BLOCK } from "./land";
import { evidenceLabel } from "./progress-evidence";
import { formatConfidence } from "./review";
import { uncertainLine } from "./send-fence";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED, OWNER_ACCEPTED } from "./status";

/**
 * The Outcome card of a closed work lane, in the lane's thread: what the lane claimed, what the core re-ran, and the
 * `머지`/`폐기` buttons — then, edited in place, how the landing went. Laid out like the [TASK] reached card
 * (`buildReachedCard`); `text` is the whole card as one string for notifications and clients without cards.
 */

const LANE_MERGE_ACTION_PREFIX = "jabbu:lane:merge:";
const LANE_DISCARD_ACTION_PREFIX = "jabbu:lane:discard:";
const LANE_PAUSE_ACTION_PREFIX = "jabbu:lane:pause:";
const LANE_RESUME_ACTION_PREFIX = "jabbu:lane:resume:";
/** `PR 게시`·`보류` of an external PR lane's card. */
const LANE_PUBLISH_ACTION_PREFIX = "jabbu:lane:publish:";
const LANE_HOLD_ACTION_PREFIX = "jabbu:lane:hold:";
/** `jabbu:lane:session:<name>:<n>`: the owner picks which session file a lane continues after a terminal hand-back. */
const LANE_SESSION_ACTION_PREFIX = "jabbu:lane:session:";
/** Lane names are slugs (`slugify` in the manager) with an optional `-n` suffix. */
const LANE_NAME = /^[a-z0-9가-힣-]{1,64}$/;
const SUMMARY_MAX = 300;
/** Characters of the reviewer's findings quoted on an ask card. */
const REVIEW_NOTES_SHOWN = 600;
/** Run QA findings quoted on a card. */
const QA_FINDINGS_SHOWN = 3;
/** Paths outside the lane's scope named on a card (the rest are counted). */
const SCOPE_SHOWN = 5;
const EVIDENCE_SHOWN = 5;

/** Worker/model text cannot close or construct a `{{mention:…}}` token, including nested or mixed-case spellings. */
const neutralizeMentions = (text: string): string => text.replace(/\{\{mention:/gi, "{ {mention:");
const escapeMrkdwn = (text: string): string => baseEscapeMrkdwn(neutralizeMentions(text));

/** Worker session cost line shown on the Outcome card and in detach summaries. Fixed to 2 decimal places. */
export function laneCostLine(cost: { usd: number; calls: number }): string {
	return `💰 워커 세션 $${cost.usd.toFixed(2)} (호출 ${cost.calls}회)`;
}

export const laneMergeActionId = (name: string): string => `${LANE_MERGE_ACTION_PREFIX}${name}`;
export const laneDiscardActionId = (name: string): string => `${LANE_DISCARD_ACTION_PREFIX}${name}`;
export const lanePauseActionId = (name: string): string => `${LANE_PAUSE_ACTION_PREFIX}${name}`;
export const laneResumeActionId = (name: string): string => `${LANE_RESUME_ACTION_PREFIX}${name}`;
export const lanePublishActionId = (name: string): string => `${LANE_PUBLISH_ACTION_PREFIX}${name}`;
export const laneHoldActionId = (name: string): string => `${LANE_HOLD_ACTION_PREFIX}${name}`;
export const laneSessionActionId = (name: string, index: number): string =>
	`${LANE_SESSION_ACTION_PREFIX}${name}:${index}`;

/** What a lane card/status button click does to the lane; `undefined` for any other action id. */
export type LaneAction =
	| { kind: "merge" | "discard" | "pause" | "resume" | "publish" | "hold"; name: string }
	| { kind: "session"; name: string; index: number };

export function parseLaneActionId(actionId: string): LaneAction | undefined {
	if (actionId.startsWith(LANE_SESSION_ACTION_PREFIX)) {
		const match = /^(.+):(\d{1,3})$/.exec(actionId.slice(LANE_SESSION_ACTION_PREFIX.length));
		const name = match?.[1];
		return match === null || name === undefined || !LANE_NAME.test(name)
			? undefined
			: { kind: "session", name, index: Number(match[2]) };
	}
	for (const [prefix, kind] of [
		[LANE_MERGE_ACTION_PREFIX, "merge"],
		[LANE_DISCARD_ACTION_PREFIX, "discard"],
		[LANE_PAUSE_ACTION_PREFIX, "pause"],
		[LANE_RESUME_ACTION_PREFIX, "resume"],
		[LANE_PUBLISH_ACTION_PREFIX, "publish"],
		[LANE_HOLD_ACTION_PREFIX, "hold"],
	] as const) {
		if (!actionId.startsWith(prefix)) continue;
		const name = actionId.slice(prefix.length);
		return LANE_NAME.test(name) ? { kind, name } : undefined;
	}
	return undefined;
}

export type LaneCardView =
	/** The owner decides: both buttons. `skipped` = why `taskAutoLand` did not merge it (absent: no policy). */
	(
		| { kind: "ask"; ownerUserId?: string | undefined; skipped?: readonly string[] | undefined }
		/** The core is merging it now (`taskAutoLand`): news, no button, no mention. */
		| { kind: "auto" }
		/** How the landing ended, read from `lane.meta.land` (landed, merged-not-pushed, blocked, discarded). */
		| { kind: "result"; ownerUserId?: string | undefined }
		/** The owner asked for the merge: it runs now, or (`queued`) as soon as the lane's closing turn ends. No button. */
		| { kind: "merging"; queued: boolean }
		/** The lane is working again (base branch moved ahead, or the owner reopened it): no button. */
		| { kind: "rework"; reason: string; typical?: TypicalDuration | undefined }
		/** An older card whose content moved to a newer one: title and a pointer, no button. */
		| { kind: "superseded" }
	) & { cost?: { usd: number; calls: number }; uncertain?: number };

const clip = (text: string, max: number): string => (text.length > max ? `${cutCodePointSafe(text, max - 1)}…` : text);

/** Up to this many blocking leftovers are named on a card (the rest are counted). */
const BLOCKING_SHOWN = 3;

const discardButton = (lane: LaneRow): ActionButton => ({
	actionId: laneDiscardActionId(lane.name),
	label: "폐기",
	value: lane.name,
	style: "danger",
});

/**
 * The buttons of a card the owner decides on: an external PR lane publishes
 * (`PR 갱신` once a PR exists) — `보류` only while it is not held already; a lane with blocking leftovers only
 * discards (its merge is the owner's `머지해` in words); any other lane merges or discards.
 */
function buttonsOf(lane: LaneRow, hold = true): ActionButton[] {
	if (lane.meta.externalPr !== undefined) {
		return [
			{
				actionId: lanePublishActionId(lane.name),
				label: lane.meta.pr?.url === undefined ? "PR 게시" : "PR 갱신",
				value: lane.name,
				style: "primary",
			},
			...(hold ? [{ actionId: laneHoldActionId(lane.name), label: "보류", value: lane.name }] : []),
			discardButton(lane),
		];
	}
	if ((lane.meta.leftovers ?? []).some((item) => item.blocking)) return [discardButton(lane)];
	const label = lane.meta.land?.mode === "pr" ? PR_MERGE_LABEL : "머지";
	return [{ actionId: laneMergeActionId(lane.name), label, value: lane.name, style: "primary" }, discardButton(lane)];
}

/** What the buttons do, as the grey line of a card that has them. */
function buttonNote(lane: LaneRow): string {
	const external = lane.meta.externalPr;
	if (external !== undefined) {
		return `PR 게시 = 승인 카드 → push ${external.pushRemote ?? "<포크>"}/${external.branch} → gh pr create · 보류 = 나중에 결정 · 폐기 = worktree·브랜치 삭제`;
	}
	if ((lane.meta.leftovers ?? []).some((item) => item.blocking)) {
		return '폐기 = worktree·브랜치 삭제 · 남은 일은 `!reopen <지시>` · 그대로 머지는 "머지해"';
	}
	if (lane.meta.land?.mode === "pr")
		return `${PR_MERGE_LABEL} = ${PR_MERGE_STEPS} → worktree 정리 · 폐기 = worktree·브랜치 삭제 · 재시작은 포함 안 됨`;
	return `머지 = ff 머지 → push origin/${lane.meta.baseBranch ?? "?"} → worktree 정리 · 폐기 = worktree·브랜치 삭제 · 재시작은 포함 안 됨`;
}

/** How to get the base branch back to where it was before the merge. */
function undoLine(lane: LaneRow): string {
	const base = lane.meta.baseBranch ?? "?";
	const preSha = lane.meta.land?.preSha;
	return preSha === undefined || preSha === "unknown"
		? `되돌리기: 머지 전 커밋을 기록하지 못했습니다 — \`git -C ${lane.meta.repo ?? "<repo>"} reflog show ${base}\`에서 찾으세요.`
		: `되돌리기: 머지 전 \`${base}\`는 \`${preSha.slice(0, 12)}\`였습니다.`;
}

export function buildLaneOutcomeCard(
	lane: LaneRow,
	view: LaneCardView,
	/** `herdrBoard.url`: with it the cards that wait for the owner link the dashboard's diff view; absent = no line. */
	boardUrl?: string,
): TaskCard {
	const { meta } = lane;
	const laneTitle = neutralizeMentions(lane.title);
	const base = meta.baseBranch ?? "?";
	const steps =
		meta.land?.mode === "pr" ? `${PR_MERGE_STEPS} → worktree 정리` : `ff 머지 → push origin/${base} → worktree 정리`;
	const sha = (meta.sha ?? "").slice(0, 12);
	const acceptance = meta.acceptance ?? [];
	const checks = meta.checks !== undefined && meta.checks.head === meta.sha ? meta.checks.results : [];
	const passed = checks.filter((check) => check.ok).length;
	// Timed-out checks the owner let through: shown as waiting (⏳), never as failed.
	const inconclusive = checks.filter((check) => check.inconclusive === true).length;
	const pending = inconclusive === 0 ? "" : ` · ⏳ ${inconclusive} 확인 불가`;
	// A criterion counts as confirmed by the bot when it has a `[check: …]` and every one of them passed.
	const confirmed = acceptance.filter((item) => {
		const own = checks.filter((check) => check.id === item.id);
		return own.length > 0 && own.every((check) => check.ok);
	}).length;
	const claimed =
		meta.claim === undefined
			? []
			: [`• ${escapeMrkdwn(clip(redact(meta.claim.summary).replace(/\s+/g, " ").trim(), SUMMARY_MAX))}`];
	const worker = workerLine({
		tier: meta.tier ?? null,
		tierReason: meta.tierReason ?? null,
		workerModel: meta.workerModel ?? null,
	});
	const costLine = view.cost === undefined ? [] : [laneCostLine(view.cost)];
	const proofs = meta.evidence ?? [];
	const proofLine =
		proofs.length === 0
			? []
			: [
					`증거: ${proofs
						.slice(-EVIDENCE_SHOWN)
						.map((proof) => escapeMrkdwn(evidenceLabel(proof)))
						.join(", ")}`,
				];
	const summary = [...claimed, ...(worker === undefined ? [] : [escapeMrkdwn(worker)]), ...costLine, ...proofLine];
	const checkLine =
		checks.length === 0
			? ["재실행 검사 없음 — 봇이 직접 확인한 수락기준이 없습니다."]
			: [`✅ check ${passed}/${checks.length} 통과${pending} — 봇이 레인 worktree에서 직접 다시 실행했습니다.`];
	// What the claim commit changed (`computeLaneChanges`): only the record of this very commit is shown.
	const changes = meta.changes !== undefined && meta.changes.sha === meta.sha ? meta.changes : undefined;
	const changeLines = changes === undefined ? [] : [...topLine(changes), ...overlapLine(changes)];
	const diffLine = boardUrl === undefined ? [] : [`변경 보기: ${diffViewLink({ url: boardUrl }, `lane:${lane.name}`)}`];
	// The close's scope check and the claim's leftovers.
	const outside = meta.scopeViolations ?? [];
	const leftovers = meta.leftovers ?? [];
	const blockingLeft = leftovers.filter((item) => item.blocking).length;
	const raised = meta.riskRaisedBy;
	const scopeLines = [
		...(raised === undefined ? [] : [`⚠️ 보호 구역 변경으로 위험 ${meta.risk}: ${shownHits(raised)}`]),
		...(meta.scopeError !== undefined
			? [`⚠️ 범위 검사 실패: ${meta.scopeError}`]
			: outside.length === 0
				? []
				: [
						`⚠️ 범위 밖 파일 ${outside.length}개: ${outside.slice(0, SCOPE_SHOWN).join(", ")}${
							outside.length > SCOPE_SHOWN ? ` 외 ${outside.length - SCOPE_SHOWN}개` : ""
						}`,
					]),
	];
	const leftoverCount = `${leftovers.length}개${blockingLeft === 0 ? "" : `(막는 것 ${blockingLeft}개)`}`;
	// The run QA (`taskAutoLand.qa`) of this very commit: its verdict under the review line, at most three findings.
	const qa = meta.qa !== undefined && meta.qa.sha === meta.sha ? meta.qa : undefined;
	const qaLines =
		qa === undefined
			? []
			: [
					`🧪 실행 QA(${qa.model.replace(/^.*\//, "").replace(/:[^:]*$/, "")}): ${
						qa.verdict === "inconclusive" ? `확인 불가(${escapeMrkdwn(cardReason(qa.reason))})` : qa.verdict
					}`,
					...qa.findings.slice(0, QA_FINDINGS_SHOWN).map((finding) => `> ${escapeMrkdwn(clip(redact(finding), 200))}`),
				];
	const held = meta.land?.autoLandHeld;
	const integrity =
		held === INTEGRITY_APPROVED
			? [`⚠️ ${held}으로 닫힌 레인입니다(무결성 거부를 오너가 승인).`]
			: held === INCONCLUSIVE_APPROVED
				? [`⚠️ ${held}으로 닫힌 레인입니다(재실행 검사 ${CHECK_TIMEOUT_MS / 1000}초 초과를 오너가 승인).`]
				: held === OWNER_ACCEPTED
					? [`⚠️ ${held}으로 닫힌 레인입니다(실패한 검사를 오너가 수락).`]
					: [];
	const fields = [
		{ label: "수락기준(봇 확인/전체)", value: `${confirmed}/${acceptance.length}` },
		{ label: "재실행 검사", value: `${passed}/${checks.length}${pending}` },
		{ label: "브랜치", value: `\`${meta.branch ?? "?"}\` → \`${base}\`` },
		{ label: "커밋", value: `\`${sha}\`` },
		...(changes === undefined
			? []
			: [
					{
						label: "변경",
						value:
							changes.error === undefined
								? `${changes.files}개 파일 · +${changes.insertions} −${changes.deletions}`
								: "확인 실패",
					},
				]),
		...(meta.scope === undefined
			? []
			: [{ label: "범위 밖", value: meta.scopeError === undefined ? `${outside.length}개` : "검사 실패" }]),
		...(leftovers.length === 0 ? [] : [{ label: "남은 일", value: leftoverCount }]),
	];
	const mention = (ownerUserId: string | undefined): string =>
		ownerUserId === undefined ? "" : ` ${mentionToken(ownerUserId)}`;
	// A pointer to a newer card carries no state: every other card of a lane with parked rows heads with their count.
	const parked = view.kind === "superseded" || !view.uncertain ? undefined : uncertainLine(view.uncertain);
	const card = (title: string, lines: string[], extra: Pick<TaskCard, "buttons" | "note"> = {}): TaskCard => {
		const body = parked === undefined ? lines : [parked, ...lines];
		return { text: [title, ...body].join("\n"), title, body: body.join("\n"), fields, ...extra };
	};

	const blockingItems = leftovers.filter((item) => item.blocking);
	const blockingLines =
		blockingItems.length === 0
			? []
			: [
					"*막는 남은 일*",
					...blockingItems.slice(0, BLOCKING_SHOWN).map((item) => `> ${escapeMrkdwn(clip(redact(item.text), 200))}`),
					...(blockingItems.length > BLOCKING_SHOWN ? [`> 외 ${blockingItems.length - BLOCKING_SHOWN}개`] : []),
				];

	// An external PR lane whose work has not gone anywhere yet: its card follows `meta.pr` (설계 5 우선순위).
	const external = meta.externalPr;
	const landOpen = meta.land === undefined || meta.land.state === "pending" || meta.land.state === "blocked";
	if (external !== undefined && landOpen && (view.kind === "ask" || view.kind === "result")) {
		const ownerUserId = view.ownerUserId;
		const pr = meta.pr;
		// A PR published for an earlier claim (kept across `!reopen`) asks again: `PR 갱신`.
		const phase = pr === undefined || (pr.state === "published" && pr.sha !== meta.sha) ? "ask" : pr.state;
		const target = `→ \`${external.repo}:${external.base}\` PR, 본문 \`${external.bodyFile}\``;
		const verb = pr?.url === undefined ? "게시" : "갱신";
		if (phase === "asking") {
			return card(`📤 PR 승인 대기 · ${laneTitle}`, [
				target,
				"승인 카드에서 승인하면 push하고 PR을 만듭니다. 결과는 이 카드에 표시됩니다.",
			]);
		}
		if (phase === "published") {
			return card(
				`✅ PR 게시됨 · ${laneTitle}`,
				[
					`PR: ${pr?.url ?? "?"}`,
					`브랜치 \`${pr?.remote ?? "?"}\` \`${pr?.branch ?? external.branch}\` ← \`${sha}\``,
					...summary,
					"worktree는 리뷰 수정용으로 남겨 둡니다. 고칠 점은 `!reopen <지시>`로 적어 주세요.",
				],
				{ buttons: [discardButton(lane)], note: "폐기 = worktree·로컬 브랜치 삭제(원격 브랜치·PR은 그대로)" },
			);
		}
		if (phase === "failed") {
			return card(
				`🚧 PR ${verb} 실패 · ${laneTitle}`,
				[
					`PR을 ${verb}하지 못했습니다.${mention(ownerUserId)}`,
					`사유: ${escapeMrkdwn(redact(pr?.reason ?? "(알 수 없음)"))}`,
					target,
					...blockingLines,
					"원인을 치운 뒤 다시 누르거나, 고칠 점이 있으면 `!reopen <지시>`로 적어 주세요.",
				],
				{ buttons: buttonsOf(lane), note: buttonNote(lane) },
			);
		}
		if (phase === "held") {
			return card(
				`⏸ 보류 · ${laneTitle}`,
				[
					...(pr?.reason === undefined ? [] : [`사유: ${escapeMrkdwn(redact(pr.reason))}`]),
					target,
					...summary,
					`PR ${verb}을 미뤘습니다. 올리려면 \`PR ${verb}\`, 버리려면 \`폐기\`입니다.`,
				],
				{ buttons: buttonsOf(lane, false), note: buttonNote(lane) },
			);
		}
		return card(
			`📤 PR ${verb} 대기 · ${laneTitle}`,
			[
				...summary,
				...qaLines,
				...integrity,
				...checkLine,
				...changeLines,
				...diffLine,
				...scopeLines,
				target,
				...blockingLines,
				`이 레인은 외부 PR용입니다 — \`${base}\`에 머지하지 않습니다. PR로 올릴까요?${mention(ownerUserId)}`,
				"버튼으로 정해 주세요. 고칠 점이 있으면 `!reopen <지시>`로 적어 주세요.",
			],
			{ buttons: buttonsOf(lane), note: buttonNote(lane) },
		);
	}

	// The receipt of the independent review (`taskAutoLand.review`) for this claim commit, if there is one.
	const review = meta.review !== undefined && meta.review.sha === meta.sha ? meta.review : undefined;
	if (view.kind === "ask") {
		const skipped =
			view.skipped === undefined || view.skipped.length === 0 ? [] : [`자동 머지 안 함: ${view.skipped.join(" · ")}`];
		// A BLOCK shows what the reviewer found; an inconclusive review's reason is already in the skipped line.
		const findings =
			view.skipped?.includes(REVIEW_BLOCK) === true && review?.verdict === "BLOCK" && review.notes !== ""
				? [
						"*리뷰 지적*",
						...escapeMrkdwn(clip(redact(review.notes), REVIEW_NOTES_SHOWN))
							.split("\n")
							.map((line) => `> ${line}`),
					]
				: [];
		const common = [
			...summary,
			...skipped,
			...findings,
			...qaLines,
			...integrity,
			...checkLine,
			...changeLines,
			...diffLine,
			...scopeLines,
		];
		// Blocking leftovers: no merge button; the owner's "머지해" stays (an explicit decision in words).
		if (blockingItems.length > 0) {
			return card(
				`🔍 남은 일 대기 · ${laneTitle}`,
				[
					...common,
					`남은 일 ${leftoverCount}`,
					...blockingLines,
					`남은 일을 마치려면 \`!reopen <지시>\`, 그대로 머지하려면 "머지해"라고 답해 주세요.${mention(view.ownerUserId)}`,
				],
				{ buttons: buttonsOf(lane), note: buttonNote(lane) },
			);
		}
		return card(
			`🔍 머지 대기 · ${laneTitle}`,
			[
				...common,
				...(leftovers.length === 0 ? [] : [`남은 일 ${leftoverCount}`]),
				`브랜치 \`${meta.branch ?? "?"}\`를 \`${base}\`에 머지할까요?${mention(view.ownerUserId)}`,
				'버튼을 누르거나 이 스레드에 "머지해" 또는 "폐기해"라고만 답해 주세요. 고칠 점이 있으면 `!reopen <지시>`로 적어 주세요.',
			],
			{ buttons: buttonsOf(lane), note: buttonNote(lane) },
		);
	}
	if (view.kind === "auto") {
		return card(`🚚 자동 머지 · ${laneTitle}`, [
			`레인 완료 · 재실행 검사 ${passed}/${checks.length} 통과 — ${meta.land?.mode === "pr" ? "사람 승인 없이" : "개인 저장소라"} 바로 머지합니다(${steps}).`,
			...(review?.verdict === "CLEAR"
				? [
						`🔎 독립 리뷰 CLEAR${review.confidence === undefined ? "" : ` ${formatConfidence(review.confidence)}`} · ${review.model}`,
					]
				: []),
			...qaLines,
			...summary,
		]);
	}
	if (view.kind === "merging") {
		return card(`⏳ 머지 중 · ${laneTitle}`, [
			view.queued
				? `레인이 마무리 보고를 끝내는 대로 \`${base}\`에 머지합니다(${steps}).`
				: `\`${base}\`에 머지하고 있습니다(${steps}).`,
			"결과는 이 카드에 표시됩니다.",
		]);
	}
	if (view.kind === "rework") {
		return card(`🔄 다시 작업 중 · ${laneTitle}`, [
			escapeMrkdwn(view.reason),
			...(view.typical === undefined
				? []
				: [`레인은 보통 ${formatTypicalRange(view.typical)} 걸립니다(지난 레인 중앙값~p90).`]),
			"끝나면 새 카드로 다시 알려 드립니다.",
		]);
	}
	if (view.kind === "superseded") {
		return card(`🗂 지난 카드 · ${laneTitle}`, ["이 카드는 지난 것입니다. 아래 새 카드를 봐 주세요."]);
	}

	const land = meta.land;
	const how = land?.requestedBy === "auto" ? "자동 머지" : "오너 요청";
	if (land?.state === "pr-open") return card(`🔄 PR · CI 대기 · ${laneTitle}`, [...prOpenLines(lane), ...summary]);
	if (land?.state === "landed") {
		const push =
			land.pushed === undefined ? "push 없음(origin 원격이 없거나 push 대상이 아님)" : `push \`${land.pushed}\``;
		return card(`✅ 머지 완료 · ${laneTitle}`, [
			`\`${base}\` ← \`${sha}\` (${how}) · ${push} · ${land.cleanup === undefined ? "worktree·브랜치 정리" : `⚠️ ${escapeMrkdwn(redact(land.cleanup))}`}`,
			...summary,
			undoLine(lane),
			"서비스 반영(재시작)은 이 머지에 포함되지 않습니다.",
		]);
	}
	if (land?.state === "merged-not-pushed") {
		return card(`⚠️ 머지됨 · push 안 됨 · ${laneTitle}`, [
			`\`${base}\` ← \`${sha}\` (${how}) ${land.cleanup === undefined ? "머지와 worktree 정리는" : "머지는"} 끝났지만 push origin/${base}가 되지 않았습니다.${mention(view.ownerUserId)}`,
			`사유: ${escapeMrkdwn(redact(land.reason ?? "(알 수 없음)"))}`,
			...(land.cleanup === undefined ? [] : [`⚠️ ${escapeMrkdwn(redact(land.cleanup))}`]),
			`직접 확인한 뒤 \`git -C ${meta.repo ?? "<repo>"} push origin ${base}\`로 올려 주세요.`,
			undoLine(lane),
		]);
	}
	if (land?.state === "discarded") {
		return card(`🗑 폐기 · ${laneTitle}`, [
			`worktree와 브랜치 \`${meta.branch ?? "?"}\`를 지웠습니다. 머지하지 않았습니다.`,
			`커밋 \`${sha}\`는 \`git -C ${meta.repo ?? "<repo>"} branch <이름> ${sha}\`로 되살릴 수 있습니다(reflog에 남아 있는 동안).`,
			...(meta.pr?.url === undefined ? [] : [`PR ${meta.pr.url}은 그대로입니다.`]),
		]);
	}
	// blocked (and anything unexpected): the owner decides again.
	return card(
		`🚧 머지 막힘 · ${laneTitle}`,
		[
			`머지를 끝내지 못했습니다.${mention(view.ownerUserId)}`,
			`사유: ${escapeMrkdwn(redact(land?.reason ?? "(알 수 없음)"))}`,
			...summary,
			...diffLine,
			...blockingLines,
			blockingItems.length > 0
				? '원인을 치운 뒤 "머지해"라고 답하거나, 남은 일은 `!reopen <지시>`로 적어 주세요. 버리려면 `폐기`입니다.'
				: '원인을 치운 뒤 `머지`를 다시 누르거나 "머지해"라고 답해 주세요. 버리려면 `폐기`입니다.',
		],
		{ buttons: buttonsOf(lane), note: buttonNote(lane) },
	);
}
