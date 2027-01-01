// 외부 PR 게시(`!pr`, `PR 게시`, `보류`)와 PR 감시 스위치를 맡는다. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import { cutCodePointSafe } from "../channel/text";
import { parseThreadRef } from "../core/normalize";
import type { LanePr } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { codeText, unmention } from "./chat-text";
import type { LaneCore } from "./core";
import { oneLine } from "./docs";
import type { LaneManagerDeps, LaneRequestOutcome } from "./manager-types";
import {
	defaultPrTools,
	type ExternalPrInput,
	firstLineOf,
	planPr,
	publishPr,
	readPrBody,
	resolveExternalPr,
	resolvePushTarget,
} from "./pr";

/** Why an external PR lane takes no `PR 게시`/`보류` now; `undefined` = it does. */
function publishRefusal(core: LaneCore, lane: LaneRow | undefined): string | undefined {
	const land = lane?.meta.land;
	if (lane === undefined) return "레인을 찾을 수 없습니다.";
	if (lane.meta.externalPr === undefined) return "외부 PR 레인이 아닙니다 — `!pr`로 먼저 붙이세요.";
	if (lane.status !== "closed" || land === undefined || (land.state !== "pending" && land.state !== "blocked"))
		return `PR을 게시할 상태가 아닙니다 (${land?.state ?? lane.status}).`;
	if (lane.meta.pr?.state === "asking" || core.publishing.has(lane.name))
		return "이미 PR 게시 승인을 기다리고 있습니다.";
	if (core.held("landing", lane)) return "다른 처리가 진행 중입니다. 끝난 뒤 다시 시도하세요.";
	if (land.requestedBy !== undefined) return "머지가 예약돼 있어 PR을 게시할 수 없습니다.";
	return undefined;
}

/** `!pr` (설계 1): marks a closed lane's work as a GitHub PR — `repo` given, read from the PR, or from `origin` — */
/** and redraws its card. `prNumber` names the open PR the publish continues (`!pr <PR 주소|번호>`). */
export async function attachExternalPr(
	core: LaneCore,
	name: string,
	given: { repo?: string; prNumber?: number },
): Promise<LaneRequestOutcome> {
	const lane = core.deps.store.getLane(name);
	const land = lane?.meta.land;
	if (lane?.status !== "closed" || land === undefined || (land.state !== "pending" && land.state !== "blocked")) {
		return {
			handled: false,
			text: `외부 PR로 돌릴 상태가 아닙니다 (${land?.state ?? lane?.status ?? "레인 없음"}).`,
		};
	}
	const { repo, baseBranch, laneId } = lane.meta;
	if (repo === undefined || baseBranch === undefined || laneId === undefined)
		return { handled: false, text: "worktree 레인이 아니라 외부 PR로 돌릴 수 없습니다." };
	if (lane.meta.pr?.state === "asking" || core.held("landing", lane) || land.requestedBy !== undefined)
		return { handled: false, text: "머지나 PR 게시가 진행 중이라 지금은 바꿀 수 없습니다." };
	const current = lane.meta.externalPr;
	const input: ExternalPrInput & { prNumber?: number } = {
		...(current === undefined
			? {}
			: {
					base: current.base,
					bodyFile: current.bodyFile,
					title: current.title,
					branch: current.branch,
					...(current.pushRemote === undefined ? {} : { pushRemote: current.pushRemote }),
					...(given.repo === undefined ? { repo: current.repo } : {}),
					...(given.prNumber === undefined && current.prNumber !== undefined && given.repo === undefined
						? { prNumber: current.prNumber }
						: {}),
				}),
		...given,
	};
	const resolved = await resolveExternalPr(
		input,
		{ repoDir: repo, baseBranch, title: lane.title, laneId },
		(core.deps.prTools ?? defaultPrTools).git,
	);
	if (!resolved.ok) return { handled: false, text: resolved.problem };
	const external = resolved.value;
	const row = core.deps.store.patchLane(
		name,
		{
			event: "external_pr",
			detail: `${external.repo}${external.prNumber === undefined ? "" : `#${external.prNumber}`}`,
		},
		{ externalPr: external },
	);
	core.deps.log.info("lane_external_pr", { lane: name, repo: external.repo, pr: external.prNumber });
	await core.redrawCard(row);
	await core.sync(row, "transition");
	const pr = external.prNumber === undefined ? "" : ` · 기존 PR #${external.prNumber} 이어받기`;
	return {
		handled: true,
		text: `📤 외부 PR 레인으로 바꿨습니다: ${unmention(external.repo)}:${unmention(external.base)}${pr}, 본문 ${unmention(external.bodyFile)}. 카드의 \`PR 게시\`로 올립니다.`,
	};
}

/** `보류` (설계 5): the external PR waits for the owner; nothing goes out. */
export async function holdPublish(core: LaneCore, name: string): Promise<LaneRequestOutcome> {
	const refusal = publishRefusal(core, core.deps.store.getLane(name));
	if (refusal !== undefined) return { handled: false, text: refusal };
	const row = core.patchPr(name, { state: "held" }, { event: "pr_held", detail: "오너 보류" });
	await core.redrawCard(row);
	await core.sync(row, "transition");
	return { handled: true, text: "⏸ PR 게시를 보류했습니다." };
}

/**
 * `PR 게시` (설계 3): checks what needs no network first (worktree at the claim and clean, the body file), records
 * `asking`, then — in the background, so the click is answered at once — decides the push target and the PR to
 * continue, asks for approval and publishes. A stopping core aborts it (`stop()`).
 */
export async function requestPublish(core: LaneCore, name: string): Promise<LaneRequestOutcome> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	const refusal = publishRefusal(core, lane);
	if (refusal !== undefined || lane === undefined) return { handled: false, text: refusal ?? "레인 없음" };
	const approve = core.deps.requestApproval;
	const thread = parseThreadRef(lane.threadRef);
	const { worktree, sha, externalPr } = lane.meta;
	if (approve === undefined || thread === undefined || worktree === undefined || sha === undefined || !externalPr)
		return { handled: false, text: "승인 경로나 worktree가 없어 PR을 게시할 수 없습니다." };
	// Held from here: a second click finds the lane busy.
	core.take("landing", lane);
	let started = false;
	try {
		let head: { sha: string; clean: boolean };
		try {
			head = await core.ops.headOf(worktree);
		} catch (error) {
			return {
				handled: false,
				text: `worktree를 읽지 못했습니다: ${unmention(cutCodePointSafe(String(error), 200))}`,
			};
		}
		if (head.sha !== sha || !head.clean) {
			return {
				handled: false,
				text: "worktree가 완료 커밋과 다릅니다(HEAD 이동 또는 미커밋 변경). `!reopen <지시>`로 정리한 뒤 다시 닫으세요.",
			};
		}
		const body = readPrBody(worktree, externalPr.bodyFile);
		if (!body.ok) {
			log.warn("lane_pr_body_refused", { lane: name, reason: body.reason });
			return { handled: false, text: unmention(body.reason) };
		}
		const firstLine = firstLineOf(body.text);
		if (firstLine === undefined)
			return { handled: false, text: `본문 파일 없음: \`${codeText(externalPr.bodyFile)}\`가 없거나 비어 있습니다.` };
		const abort = new AbortController();
		core.publishing.set(name, abort);
		started = true;
		let asking = false;
		try {
			const row = core.patchPr(name, { state: "asking" }, { event: "pr_requested", sha });
			asking = true;
			log.info("lane_pr_requested", { lane: name, repo: externalPr.repo });
			try {
				await core.redrawCard(row);
				await core.sync(row, "transition");
			} catch (error) {
				// The approval card goes up on its own: a drawing that failed does not take the owner's publish back.
				log.warn("lane_pr_draw_failed", { lane: name, error: String(error) });
			}
			core.spawn(name, () =>
				publish(core, name, abort, { firstLine, approve, channel: thread.channel, threadTs: thread.threadTs }),
			);
		} catch (error) {
			// Nothing was started: the lane can be published again. A `stop()` meanwhile already recorded its own `held`.
			const undo = asking && core.publishing.get(name) === abort;
			core.endPublish(name, abort);
			if (undo) store.patchLane(name, undefined, { pr: lane.meta.pr });
			throw error;
		}
		return { handled: true, text: "📤 PR 게시 승인 카드를 올립니다. 결과는 이 스레드의 카드에 표시됩니다." };
	} finally {
		if (!started) core.release("landing", lane);
	}
}

/** The background half of `requestPublish`; every step after an await first checks that `stop()` did not cut it. */
async function publish(
	core: LaneCore,
	name: string,
	abort: AbortController,
	input: {
		firstLine: string;
		approve: NonNullable<LaneManagerDeps["requestApproval"]>;
		channel: string;
		threadTs: string;
	},
): Promise<void> {
	const { store, log } = core.deps;
	const { signal } = abort;
	const tools = core.deps.prTools ?? defaultPrTools;
	const finish = async (patch: LanePr, entry: { event: string; detail?: string; sha?: string }) => {
		if (signal.aborted) return;
		const row = core.patchPr(name, patch, entry);
		if (patch.state === "failed") log.warn("lane_pr_failed", { lane: name, reason: patch.reason });
		if (patch.state === "published") log.info("lane_pr_published", { lane: name, url: patch.url });
		core.endPublish(name, abort);
		await core.redrawCard(row);
		await core.sync(row, "transition");
	};
	try {
		const lane = store.getLane(name);
		const { repo, worktree, sha, externalPr, leftovers, changes } = lane?.meta ?? {};
		if (lane === undefined || repo === undefined || worktree === undefined || sha === undefined || !externalPr)
			return await finish({ state: "failed", reason: "레인 정보가 사라졌습니다." }, { event: "pr_failed" });
		const fail = (reason: string) => finish({ state: "failed", reason }, { event: "pr_failed", detail: reason });
		const target = await resolvePushTarget(tools, { repoDir: repo, externalPr, signal });
		if (signal.aborted) return;
		if (!target.ok) return await fail(target.reason);
		const planInput = { repoDir: repo, worktree, externalPr, target: target.value, sha, signal };
		const plan = await planPr(tools, planInput);
		if (signal.aborted) return;
		if (!plan.ok) return await fail(plan.reason);
		const published = (url: string, branch: string, detail: string) =>
			finish(
				{
					state: "published",
					url,
					branch,
					remote: target.value.remote,
					sha,
					at: core.deps.clock.now(),
					// A (re)publish restarts the pr-watch: a fresh baseline, an earlier `!prwatch off` dropped.
					watch: undefined,
					watchOff: undefined,
				},
				{ event: "pr_published", detail, sha },
			);
		if (plan.value.kind === "update") {
			// The PR's own head branch is where the lane's commit goes from now on.
			store.patchLane(name, undefined, {
				externalPr: { ...externalPr, branch: plan.value.pr.headRefName, prNumber: plan.value.pr.number },
			});
			// The lane commit is in the PR already: nothing goes out, so nothing to approve.
			if (!plan.value.push)
				return await published(plan.value.pr.url, plan.value.pr.headRefName, `${plan.value.pr.url} (이미 반영됨)`);
		}
		const branch = plan.value.kind === "update" ? plan.value.pr.headRefName : externalPr.branch;
		const what = plan.value.kind === "update" ? `기존 PR #${plan.value.pr.number} 갱신` : "새 PR";
		const blocking = (leftovers ?? []).filter((item) => item.blocking).map((item) => item.text);
		const changed =
			changes?.sha === sha && changes.error === undefined
				? `${changes.files}개 파일 +${changes.insertions} −${changes.deletions}`
				: "확인 안 됨";
		const summary = [
			`외부 PR 게시(${what}): ${unmention(externalPr.repo)}:${unmention(externalPr.base)} ← ${target.value.login}:${unmention(branch)}`,
			`레인 ${codeText(lane.title)} · 커밋 ${sha.slice(0, 12)} · 변경 ${changed}`,
			`push 대상: ${target.value.url}${target.value.fork && plan.value.kind === "new" ? " (포크를 새로 만듦)" : ""}`,
			`본문 ${unmention(externalPr.bodyFile)} 첫 줄: ${codeText(cutCodePointSafe(input.firstLine, 200))}`,
			...(blocking.length === 0 ? [] : [`막는 남은 일: ${codeText(blocking.slice(0, 3).join(" · "))}`]),
		].join("\n");
		const result = await input.approve({
			channel: input.channel,
			summary,
			signal,
			origin: { originKey: lane.originKey, channel: input.channel, threadTs: input.threadTs },
			detail: {
				external: `github.com/${externalPr.repo} 공개 PR(누구나 봄)`,
				action: `git push ${target.value.remote} ${sha.slice(0, 12)}:refs/heads/${unmention(branch)} (force 없음)${
					plan.value.kind === "new"
						? ` → gh pr create --repo ${unmention(externalPr.repo)} --base ${unmention(externalPr.base)}`
						: ""
				}`,
				rollback: "gh pr close <url> + 원격 브랜치 삭제(이미 본 사람은 되돌릴 수 없음)",
			},
		});
		if (signal.aborted) return;
		if (result !== "approved") {
			const reason =
				result === "denied"
					? "승인 거부"
					: result === "timeout"
						? "승인 시간 초과"
						: `답장(승인 아님): ${cutCodePointSafe(oneLine(result.replied), 80)}`;
			return await finish({ state: "held", reason }, { event: "pr_held", detail: reason });
		}
		// The approval can take minutes or hours: re-decide the plan — the picked PR may have closed or merged.
		if (plan.value.kind === "update") {
			const fresh = await planPr(tools, planInput);
			if (signal.aborted) return;
			if (!fresh.ok) return await fail(fresh.reason);
			if (fresh.value.kind !== "update" || fresh.value.pr.number !== plan.value.pr.number)
				return await fail(`승인 뒤 PR #${plan.value.pr.number}이 닫혔습니다 — 다시 게시하세요.`);
		}
		const done = await publishPr(tools, {
			repoDir: repo,
			worktree,
			externalPr,
			target: target.value,
			plan: plan.value,
			sha,
			signal,
		});
		if (signal.aborted) return;
		if (!done.ok) return await fail(done.reason);
		return await published(done.url, done.branch, done.url);
	} catch (error) {
		if (signal.aborted) return;
		await finish(
			{ state: "failed", reason: `게시 중 오류: ${cutCodePointSafe(String(error), 200)}` },
			{ event: "pr_failed", detail: cutCodePointSafe(String(error), 200) },
		);
	} finally {
		// `finish` released it on every recorded end; an abort was released by `stop()`.
		core.endPublish(name, abort);
	}
}
