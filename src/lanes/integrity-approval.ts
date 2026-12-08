import { createHash } from "node:crypto";
import { parseThreadRef } from "../core/normalize";
import type { LogFields, Logger } from "../log";
import { laneDeclared } from "./declared";
import {
	classifyLaneCompletion,
	type IntegrityRefusal,
	type LaneDiffRange,
	LaneDiffUnavailable,
	laneDiffUnavailableRefusal,
	laneDiffUnreadRefusal,
} from "./integrity";
import { collectLaneDiff, coordinationRefusals, type LaneDiff } from "./lane-diff";
import { type LaneRemoteLaneSeams, laneGitOf } from "./manager-host";
import { capRefusals, refusalCardLines } from "./refusal-cap";
import type { LaneClaim, LaneRow } from "./status";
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

/** The owner approved this very verdict (same commit, same refusals) before: it is not asked about again. */
export function approvalCovers(lane: LaneRow, sha: string, refusals: readonly IntegrityRefusal[]): boolean {
	const approval = lane.meta.integrityApproval;
	return approval !== undefined && approval.sha === sha && approval.fingerprint === refusalFingerprint(refusals);
}

/**
 * The meta to record for an approval that arrived for `sha`: only while the lane still waits on a done claim and the
 * owner did not step in since the card went out (`ownerEvents` then); undefined otherwise.
 */
export function approvalRecord(
	current: LaneRow | undefined,
	ownerEvents: number,
	sha: string,
	refusals: readonly IntegrityRefusal[],
	at: number,
): NonNullable<LaneRow["meta"]["integrityApproval"]> | undefined {
	if (current?.status !== "done-claimed" || ownerEventCount(current) !== ownerEvents) return undefined;
	return { sha, fingerprint: refusalFingerprint(refusals), at };
}

/** What the integrity check needs of the manager: its seams. */
export interface IntegrityReaders {
	collectDiff?: (laneCwd: string, range: LaneDiffRange, sha: string) => ReturnType<typeof collectLaneDiff>;
	integrity?: typeof classifyLaneCompletion;
	/** The records repository (`recordsRepo`) the lane's plans are read from; undefined = the lane's worktree. */
	plansRoot: () => string | undefined;
	warn: (event: string, fields: LogFields) => void;
	/** The manager's remote-lane seams: a lane host's git (over ssh) reads the diff of a remote lane. */
	remoteLane?: Partial<Pick<LaneRemoteLaneSeams, "dispatchHosts" | "git" | "run">>;
}

/**
 * Collects the lane's diff (from the merge-base with its base branch) and judges the claim text + diff. A base branch that cannot be read is a
 * refusal of its own, and so are code files too large to read (the rest is judged); any other unreadable diff
 * degrades to text-only.
 */
export async function integrityRefusalsOf(
	readers: IntegrityReaders,
	lane: LaneRow,
	claim: LaneClaim,
	sha: string,
): Promise<IntegrityRefusal[]> {
	const classify = readers.integrity ?? classifyLaneCompletion;
	const { baseSha, baseBranch } = lane.meta;
	const range: LaneDiffRange = { baseSha, baseBranch };
	let diff = "";
	let unread: string[] = [];
	let oldBlockAt: LaneDiff["oldBlockAt"];
	if (baseSha !== undefined || baseBranch !== undefined) {
		try {
			// A remote lane's diff comes from its host's git (the manager's `remoteLane` seams carry the ssh target).
			const git = laneGitOf(readers.remoteLane, lane.meta.host, cappedDiffGit);
			({ diff, unread, oldBlockAt } = await (readers.collectDiff ?? collectLaneDiff)(lane.cwd, range, sha, git));
		} catch (error) {
			readers.warn("lane_diff_unavailable", { lane: lane.name, error: String(error) });
			if (error instanceof LaneDiffUnavailable) {
				return capRefusals([laneDiffUnavailableRefusal(error), ...classify({ summary: claim.summary, diff: "" })]);
			}
		}
	}
	const refusals = classify({
		summary: claim.summary,
		diff,
		declared: await laneDeclared(lane, readers.plansRoot()),
		oldBlockAt,
	});
	const unreadRefusals = unread.length > 0 ? [laneDiffUnreadRefusal(unread)] : [];
	return capRefusals([...unreadRefusals, ...coordinationRefusals(diff), ...refusals]);
}

/** The remedies of a refusal list, as the `not_done` event and the steer carry them. */
export const refusalRemedies = (refusals: readonly IntegrityRefusal[]): string[] =>
	refusals.map((r) => `${r.category}: ${r.remedy}`);

/**
 * Puts the integrity card to the owner. `unasked` = no approval surface or the request threw (the owner was not asked);
 * only a real `timeout` means the owner did not answer.
 */
export async function askIntegrityCard(
	deps: {
		approvals?: { request(channel: string, summary: string): Promise<"approved" | "denied" | "timeout"> };
		log: Logger;
	},
	lane: LaneRow,
	refusals: readonly IntegrityRefusal[],
): Promise<"approved" | "denied" | "timeout" | "unasked"> {
	const channel = parseThreadRef(lane.threadRef)?.channel;
	if (deps.approvals === undefined || channel === undefined) return "unasked";
	try {
		return await deps.approvals.request(
			channel,
			`레인 ${lane.name} 완료 무결성 거부 — 승인하면 그대로 닫습니다.\n${refusalCardLines(refusals).join("\n")}`,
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
