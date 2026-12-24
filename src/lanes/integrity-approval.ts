import { createHash } from "node:crypto";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { LogFields, Logger } from "../log";
import type { ApprovalOrigin, ApprovalOutcome } from "../safety/approval";
import type { LaneClaim } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { codeText } from "./chat-text";
import { laneDeclared } from "./declared";
import {
	type classifyLaneCompletion,
	evidenceExcerpt,
	type IntegrityEvidence,
	type IntegrityInput,
	type IntegrityRefusal,
	judgeLaneCompletion,
	type LaneDiffRange,
	LaneDiffUnavailable,
	laneDiffUnavailableRefusal,
	laneDiffUnreadRefusal,
} from "./integrity";
import { collectLaneDiff, coordinationRefusals, type LaneDiff } from "./lane-diff";
import type { LaneManagerDeps } from "./manager-types";
import { capRefusals, refusalCardLines } from "./refusal-cap";
import { cappedDiffGit } from "./verify";

/** The events by which the owner steps into a lane that has claimed done: a reply, a pause, a reopen. */
const OWNER_EVENTS = new Set(["owner_reply", "paused", "reopened"]);

/** How many times the owner stepped into the lane (history; a capped history can only lose some, never add). */
export const ownerEventCount = (lane: LaneRow): number => lane.history.filter((e) => OWNER_EVENTS.has(e.event)).length;

/**
 * Names one verdict: the sha256 of each refusal's `category` + NUL + `excerpt`, sorted and joined by SOH. A different
 * summary that classifies differently (another category or excerpt) is another verdict.
 */
export function refusalFingerprint(refusals: readonly IntegrityRefusal[]): string {
	const parts = refusals.map((r) => `${r.category}\u0000${r.excerpt}`).sort();
	return createHash("sha256").update(parts.join("\u0001")).digest("hex");
}

/** One integrity judgement: what the card lists, every line behind it, and whether the lane's change was read whole. */
export interface IntegrityVerdict {
	refusals: IntegrityRefusal[];
	evidence: IntegrityEvidence[];
	/** False when the diff could not be collected, a file was left unread, or the lane has no base to compare with. */
	complete: boolean;
}

type IntegrityApproval = NonNullable<LaneRow["meta"]["integrityApproval"]>;

const evidenceKey = (e: IntegrityEvidence): string =>
	createHash("sha256").update(`${e.category}\u0000${e.file}\u0000${e.text}`).digest("hex");

function countEvidence(evidence: readonly IntegrityEvidence[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const e of evidence) {
		const key = evidenceKey(e);
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

/** The evidence beyond what `approval` counted; undefined when the two verdicts cannot be compared line by line. */
function evidenceSince(
	approval: IntegrityApproval,
	{ evidence, complete }: IntegrityVerdict,
): IntegrityEvidence[] | undefined {
	if (!complete || approval.evidence === undefined) return undefined;
	const left = { ...approval.evidence };
	return evidence.filter((e) => {
		const key = evidenceKey(e);
		const count = left[key] ?? 0;
		left[key] = count - 1;
		return count <= 0;
	});
}

/**
 * The owner approved everything this verdict rests on before, on whatever commit: it is not asked about again. Verdicts
 * that cannot be compared line by line are covered only as the very same one (same commit, same refusals).
 */
export function approvalCovers(lane: LaneRow, sha: string, verdict: IntegrityVerdict): boolean {
	const approval = lane.meta.integrityApproval;
	if (approval === undefined) return false;
	const added = evidenceSince(approval, verdict);
	if (added !== undefined) return added.length === 0;
	return approval.sha === sha && approval.fingerprint === refusalFingerprint(verdict.refusals);
}

/** What the card of a lane with an earlier approval says is new since then; undefined when there is none to compare with. */
function newEvidenceLine(lane: LaneRow, verdict: IntegrityVerdict): string | undefined {
	const approval = lane.meta.integrityApproval;
	const added = approval === undefined ? undefined : evidenceSince(approval, verdict);
	const first = added?.[0];
	if (added === undefined || first === undefined) return undefined;
	const excerpt = first.file === "" ? first.text : evidenceExcerpt(first.file, first.text);
	return `지난 승인 뒤 새로 생긴 근거 ${added.length}건, 첫 건: ${first.category}: ${codeText(excerpt)}`;
}

/**
 * The meta to record for an approval that arrived for `sha`: only while the lane still waits on a done claim and the
 * owner did not step in since the card went out (`ownerEvents` then); undefined otherwise.
 */
export function approvalRecord(
	current: LaneRow | undefined,
	ownerEvents: number,
	sha: string,
	verdict: IntegrityVerdict,
	at: number,
): IntegrityApproval | undefined {
	if (current?.status !== "done-claimed" || ownerEventCount(current) !== ownerEvents) return undefined;
	return {
		sha,
		fingerprint: refusalFingerprint(verdict.refusals),
		at,
		...(verdict.complete ? { evidence: countEvidence(verdict.evidence) } : {}),
	};
}

/** A refusal that is its own evidence: its excerpt names the file and says all there is. */
const evidenceOf = ({ category, excerpt }: IntegrityRefusal): IntegrityEvidence => ({
	category,
	file: "",
	text: excerpt,
});

/** What the integrity check needs of the manager: its seams. */
export interface IntegrityReaders {
	collectDiff?: (laneCwd: string, range: LaneDiffRange, sha: string) => ReturnType<typeof collectLaneDiff>;
	integrity?: typeof classifyLaneCompletion;
	/** The records repository (`recordsRepo`) the lane's plans are read from; undefined = the lane's worktree. */
	plansRoot: () => string | undefined;
	warn: (event: string, fields: LogFields) => void;
}

/**
 * Collects the lane's diff (from the merge-base with its base branch) and judges the claim text + diff. A diff that
 * cannot be read is a refusal of its own, and so are code files too large to read (the rest is judged).
 */
export async function integrityVerdictOf(
	readers: IntegrityReaders,
	lane: LaneRow,
	claim: LaneClaim,
	sha: string,
): Promise<IntegrityVerdict> {
	const judge = (input: IntegrityInput): Omit<IntegrityVerdict, "complete"> => {
		if (readers.integrity === undefined) return judgeLaneCompletion(input);
		const refusals = readers.integrity(input);
		return { refusals, evidence: refusals.map(evidenceOf) };
	};
	const { baseSha, baseBranch } = lane.meta;
	const range: LaneDiffRange = { baseSha, baseBranch };
	let diff = "";
	let unread: string[] = [];
	let oldBlockAt: LaneDiff["oldBlockAt"];
	if (baseSha !== undefined || baseBranch !== undefined) {
		try {
			({ diff, unread, oldBlockAt } = await (readers.collectDiff ?? collectLaneDiff)(
				lane.cwd,
				range,
				sha,
				cappedDiffGit,
			));
		} catch (error) {
			readers.warn("lane_diff_unavailable", { lane: lane.name, error: String(error) });
			const unavailable = error instanceof LaneDiffUnavailable ? error : new LaneDiffUnavailable(String(error));
			const judged = judge({ summary: claim.summary, diff: "" });
			return {
				refusals: capRefusals([laneDiffUnavailableRefusal(unavailable), ...judged.refusals]),
				evidence: judged.evidence,
				complete: false,
			};
		}
	}
	const { refusals, evidence } = judge({
		summary: claim.summary,
		diff,
		declared: await laneDeclared(lane, readers.plansRoot()),
		oldBlockAt,
	});
	const unreadRefusals = unread.length > 0 ? [laneDiffUnreadRefusal(unread)] : [];
	const coordination = coordinationRefusals(diff);
	return {
		refusals: capRefusals([...unreadRefusals, ...coordination, ...refusals]),
		evidence: [...coordination.map(evidenceOf), ...evidence],
		complete: unread.length === 0 && (baseSha !== undefined || baseBranch !== undefined),
	};
}

/** The remedies of a refusal list, as the `not_done` event and the steer carry them. */
export const refusalRemedies = (refusals: readonly IntegrityRefusal[]): string[] =>
	refusals.map((r) => `${r.category}: ${r.remedy}`);

/**
 * Asks the owner on a lane card with the lane's thread as the asking conversation: the card goes where approvals go
 * (escalation channel + a mirror in the lane thread), never as a bare post in the channel's main view. A free-text
 * reply counts as denied; `unasked` = no approval surface or an unreadable thread ref.
 */
export async function askLaneCard(
	deps: Pick<LaneManagerDeps, "requestApproval">,
	lane: LaneRow,
	summary: string,
): Promise<ApprovalOutcome | "unasked"> {
	const ref = parseThreadRef(lane.threadRef);
	if (deps.requestApproval === undefined || ref === undefined) return "unasked";
	const origin: ApprovalOrigin = {
		originKey: lane.originKey,
		channel: ref.channel,
		...(ref.threadTs === TOP_LEVEL_TS ? {} : { threadTs: ref.threadTs }),
	};
	// No external abort source: the card still ends on the broker's own timeout.
	const signal = new AbortController().signal;
	const result = await deps.requestApproval({ channel: ref.channel, summary, detail: {}, origin, signal });
	return typeof result === "string" ? result : "denied";
}

/**
 * Puts the integrity card to the owner. `unasked` = no approval surface or the request threw (the owner was not asked);
 * only a real `timeout` means the owner did not answer. A lane approved before is told what is new since then.
 */
export async function askIntegrityCard(
	deps: Pick<LaneManagerDeps, "requestApproval"> & { log: Logger },
	lane: LaneRow,
	verdict: IntegrityVerdict,
): Promise<ApprovalOutcome | "unasked"> {
	const added = newEvidenceLine(lane, verdict);
	try {
		return await askLaneCard(
			deps,
			lane,
			`레인 ${lane.name} 완료 무결성 거부 — 승인하면 그대로 닫습니다.\n${added === undefined ? "" : `${added}\n`}${refusalCardLines(verdict.refusals).join("\n")}`,
		);
	} catch (error) {
		deps.log.warn("lane_integrity_approval_failed", { lane: lane.name, error: String(error) });
		return "unasked";
	}
}

/**
 * The owner left the integrity card unanswered: the code holds the lane (`pausedBy` integrity-unanswered; history event
 * `integrity_unanswered`, not an owner event, so `ownerEventCount` keeps counting only the owner's own steps) and says so once (I28).
 * The notice is written from the registry re-read after the stop: a lane this hold does not hold by then (the owner
 * resumed it meanwhile) is not announced as stopped.
 */
export async function holdUnanswered(
	lanes: {
		pause(name: string, by: "integrity-unanswered", detail: string): Promise<unknown>;
		store: { getLane(name: string): LaneRow | undefined };
	},
	lane: LaneRow,
	refusals: readonly IntegrityRefusal[],
	post: (text: string) => Promise<unknown>,
): Promise<void> {
	await lanes.pause(lane.name, "integrity-unanswered", refusalRemedies(refusals).join(" | "));
	const held = lanes.store.getLane(lane.name);
	if (held?.status !== "paused" || held.meta.pausedBy !== "integrity-unanswered") return;
	await post(
		`⏸ 레인 ${lane.name}: 완료 무결성 거부 카드에 답이 없어 멈췄습니다.\n${refusalCardLines(refusals).join("\n")}\n` +
			"`계속`이라고 하면 고칠 점을 워커에게 되돌립니다. 그대로 닫으려면 그 뒤 다시 뜨는 카드에서 승인하세요.",
	);
}

/**
 * An expired card holds the lane even if the worker claimed again while it waited (the owner was asked and did not
 * answer; a re-claim does not change that, I28) — as long as the lane still waits on a claim (the owner did not step in).
 */
export const unansweredStands = (verdict: string, current: LaneRow | undefined): boolean =>
	verdict === "timeout" && current?.status === "done-claimed";

/** What the owner's `계속` hands the worker back: the fix list of the latest unanswered hold, else a fixed line. */
export function unansweredRemedies(lane: LaneRow): string[] {
	const detail = lane.history.findLast((e) => e.event === "integrity_unanswered")?.detail;
	return detail ? detail.split(" | ") : ["무결성 검사가 막았다. 다시 확인하고 완료를 알려라"];
}
