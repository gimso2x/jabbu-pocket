// PR 자동 인테이크 스윕(§UP-07). GitHub과 상태 저장소 접근은 전부 `PrIntakePorts`로 주입하고, 상태 전이는
// `intake-state.ts`의 순수 함수(transitionIntake)에만 맡긴다. 어느 PR의 port 오류도 스윕 전체를 죽이지 않는다.
// dry-run은 상태 조회(listPrs·getPrDetail·loadRecords)를 제외한 어떤 port 호출(코멘트·수정·머지·저장)도 하지
// 않아, 같은 저장본을 매 스윕 같은 판정으로 다시 훑을 수 있다.
import { randomUUID } from "node:crypto";
import type { PrIntakeCandidate } from "./intake-order";
import { flattenOneLine, launderUntrusted, selectIntakeTargets } from "./intake-order";
import type { PrIntakeEvent, PrIntakeRecord, PrIntakeState, PrIntakeTransition } from "./intake-state";
import { isTerminalIntakeState, newIntakeRecord, transitionIntake } from "./intake-state";

/** 스윕이 PR 하나에서 본 스냅샷. reviewText는 세탁 전 원문이며 outcome.reason으로는 나가지 않는다. */
export interface PrDetail {
	pr: number;
	headSha: string;
	mergeable: boolean;
	/** mergeStateStatus가 UNKNOWN이면 true: GitHub이 아직 머지 가능성을 계산 중이다. */
	mergeUnknown: boolean;
	checksPass: boolean;
	unresolvedReviews: number;
	reviewCursor: string;
	reviewText: string;
}

/** 스윕이 GitHub과 상태 저장소에 쓰는 모든 통로. 테스트는 여기로 가짜를 주입한다. */
export interface PrIntakePorts {
	listPrs(): Promise<readonly PrIntakeCandidate[]>;
	getPrDetail(pr: number): Promise<PrDetail>;
	postComment(pr: number, text: string): Promise<void>;
	/** 수정 커밋을 만들 수 있으면 true. 기본 포트는 만들지 못하므로 false다. */
	canPushFix: boolean;
	pushFix(pr: number, reason: string): Promise<{ headSha: string }>;
	mergePr(pr: number): Promise<void>;
	now(): string;
	loadRecords(): Promise<readonly PrIntakeRecord[]>;
	saveRecords(records: readonly PrIntakeRecord[]): Promise<void>;
}

/** 스윕 정책: 실제 머지 허용, 수정 라운드 상한(기본 DEFAULT_MAX_FIX_ROUNDS), 이번 스윕의 처리 상한. */
export interface PrIntakePolicy {
	autoMerge: boolean;
	maxFixRounds?: number;
	maxPrs?: number;
}

/** PR 하나의 스윕 판정. action은 테스트가 단정하는 문자열이고, reason은 전부 1줄로 평탄해졌다. */
export type PrIntakeAction =
	| "queued"
	| "duplicate"
	| "resumed"
	| "conflict"
	| "blocked"
	| "fixing"
	| "fix-blocked"
	| "merged"
	| "planned-merge"
	| "planned-fix"
	| "skipped"
	/** port 오류(gh 실패 등): 정책 판정이 아니므로 상태를 바꾸지 않고 다음 스윕에서 다시 본다. */
	| "error";

export interface PrIntakeOutcome {
	pr: number;
	title: string;
	state: PrIntakeState;
	action: PrIntakeAction;
	reason: string;
}

export interface PrIntakeSweepResult {
	results: readonly PrIntakeOutcome[];
	merged: number;
	blocked: number;
	skipped: number;
	reviewed: number;
	fixed: number;
	/** port 오류로 판정을 못 내린 PR 수(상태는 바뀌지 않았다). */
	errors: number;
}

/** 전이 하나를 적용한다: 수정 라운드 상한과 각인은 정책·주입 시계에서 온다. */
const applyEvent = (
	record: PrIntakeRecord,
	event: PrIntakeEvent,
	policy: PrIntakePolicy,
	now: string,
): PrIntakeTransition => transitionIntake(record, event, { maxFixRounds: policy.maxFixRounds, now });

/** open PR 후보를 한 번 훑어 리뷰 → 수정 → 머지까지 진행한다. */
export async function runIntakeSweep(
	ports: PrIntakePorts,
	policy: PrIntakePolicy,
	opts: { dryRun: boolean },
): Promise<PrIntakeSweepResult> {
	const candidates = await ports.listPrs();
	const selection = selectIntakeTargets(candidates, { allowDraft: false, skipPendingChecks: true, labelPriority: [] });
	const byPr = new Map<number, PrIntakeRecord>();
	for (const record of await ports.loadRecords()) byPr.set(record.pr, record);
	const candidateOf = new Map(candidates.map((candidate) => [candidate.pr, candidate]));

	const results: PrIntakeOutcome[] = [];
	let reviewed = 0;
	let fixed = 0;
	let changed = false;

	const emit = (pr: number, title: string, state: PrIntakeState, action: PrIntakeAction, reason: string): void => {
		results.push({ pr, title: flattenOneLine(title), state, action, reason: flattenOneLine(reason) });
	};

	// ① 선별에서 걸러진 PR(draft·checks-pending): 전이 없이 기록만 남긴다(레코드가 이미 있으면 그 상태, 없으면 queued).
	for (const skip of selection.skipped) {
		emit(skip.pr, candidateOf.get(skip.pr)?.title ?? "", byPr.get(skip.pr)?.state ?? "queued", "skipped", skip.reason);
	}

	// ② 정책 상한이 있으면 앞에서부터 그 수만 처리한다(나머지는 outcome 없이 다음 스윕으로 넘긴다).
	const take = policy.maxPrs === undefined ? selection.selected.length : Math.max(policy.maxPrs, 0);
	for (const candidate of selection.selected.slice(0, take)) {
		let record = byPr.get(candidate.pr);
		if (record === undefined) {
			record = newIntakeRecord(candidate.pr, ports.now());
			byPr.set(candidate.pr, record);
		}
		// ok:true로 끝난 전이의 레코드를 맵에 되돌려 놓는다.
		const keep = (next: { ok: true; record: PrIntakeRecord }): void => {
			record = next.record;
			byPr.set(candidate.pr, record);
			changed = true;
		};
		try {
			const fenceId = randomUUID().replaceAll("-", "").slice(0, 16);
			const detail0 = await ports.getPrDetail(candidate.pr);
			let detail = detail0;
			let fixedThisPr = false;

			// a. 끝 상태(merged·blocked·skipped): 어떤 전이도 받지 않고 건너뛴다.
			if (isTerminalIntakeState(record.state)) {
				emit(candidate.pr, candidate.title, record.state, "skipped", `already ${record.state}`);
				continue;
			}
			// a2. 머지 가능성 계산 중(UNKNOWN): "모른다"를 "된다"로 보지 않는다. 전이 없이 이번 스윕만
			// 건너뛰고 다음 스윕에서 다시 본다(진입 게이트보다 먼저여서 상태를 바꾸지 않는다).
			if (detail.mergeUnknown) {
				emit(candidate.pr, candidate.title, record.state, "skipped", "머지 가능성 계산 중(UNKNOWN): 다음 스윕 재평가");
				continue;
			}
			// b. queued → reviewing(intake). 거절은 같은 스윕의 중복 처리로 본다.
			//    fixing은 예외로 재개한다: 지난 스윕에서 밀어 둔 수정(push 직후라 CI가 아직 빨강일 수 있다)을
			//    fix_pushed로 reviewing에 다시 세워 게이트 c~f를 이어 평가한다. head가 우리 fix와 같든 남이
			//    그 위에 더 밀었든 현재 head로 세우며, fix 라운드 수는 그대로 둔다(상한은 review_fail만 센다).
			//    재개에 성공하면 intake을 묻지 않는다(intake은 queued에서만 통과한다).
			//    reviewing도 재진입한다: 지난 스윕에서 reviewing으로 끝난 PR은 다음 스윕에 게이트 c~f부터
			//    다시 평가한다(리뷰어 해소·CI 완료를 스윕 경계 너머로 본다). head가 바뀌었으면 새 head로
			//    재리뷰하고, 상태는 이미 reviewing이라 전이가 필요 없다. duplicate은 같은 스윕 안의
			//    재전달에만 쓴다.
			//    ready_to_merge도 재진입한다: 머지 시도 실패 뒤에도 다음 스윕에 머지 게이트부터 다시 본다.
			//    미해결 리뷰가 다시 생겼으면 게이트 e가 review_fail로 fixing에 되돌린다.
			if (record.state === "fixing") {
				const resume = applyEvent(record, { type: "fix_pushed", headSha: detail.headSha }, policy, ports.now());
				if (!resume.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", resume.reason);
					continue;
				}
				keep(resume);
				emit(candidate.pr, candidate.title, record.state, "resumed", flattenOneLine("수정 재개 심사"));
			} else if (record.state === "queued") {
				const intake = applyEvent(record, { type: "intake", headSha: detail.headSha }, policy, ports.now());
				if (!intake.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", intake.reason);
					continue;
				}
				keep(intake);
				reviewed++;
			}
			// reviewing·ready_to_merge는 전이 없이 게이트 c~f로 이어 평가한다(끝 상태는 위 (a)에서 걸러진다).
			// c. 머지 충돌: blocked로 정지한다.
			if (!detail.mergeable) {
				const conflict = applyEvent(
					record,
					{ type: "conflict", reason: flattenOneLine("머지 충돌") },
					policy,
					ports.now(),
				);
				if (!conflict.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", conflict.reason);
					continue;
				}
				keep(conflict);
				emit(candidate.pr, candidate.title, record.state, "conflict", "머지 충돌");
				continue;
			}
			// d. 필수 체크 미통과: blocked로 정지한다.
			if (!detail.checksPass) {
				const block = applyEvent(
					record,
					{ type: "block", reason: flattenOneLine("필수 체크 미통과") },
					policy,
					ports.now(),
				);
				if (!block.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", block.reason);
					continue;
				}
				keep(block);
				emit(candidate.pr, candidate.title, record.state, "blocked", "필수 체크 미통과");
				continue;
			}
			// e. 미해결 리뷰: review_fail → 상한 초과면 fix-blocked, dry-run은 계획만, 실제는 코멘트·수정·재조회.
			//    기본 포트(canPushFix가 false)는 수정 커밋을 만들지 못하므로, 던질 것이 확실한 pushFix에
			//    앞서 코멘트를 달지 않고 사유와 함께 blocked로 정지한다(가이드 §pr-intake).
			if (detail.unresolvedReviews > 0 && !ports.canPushFix) {
				const reason = flattenOneLine(
					`기본 포트는 수정 커밋을 만들지 않는다: 리뷰 미해소 ${detail.unresolvedReviews}건`,
				);
				const blocked = applyEvent(record, { type: "block", reason }, policy, ports.now());
				if (!blocked.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", blocked.reason);
					continue;
				}
				keep(blocked);
				emit(candidate.pr, candidate.title, record.state, "blocked", reason);
				continue;
			}
			if (detail.unresolvedReviews > 0) {
				const failReason = flattenOneLine(`리뷰 미해소 ${detail.unresolvedReviews}건: ${detail.reviewText}`);
				const fail = applyEvent(
					record,
					{
						type: "review_fail",
						headSha: detail.headSha,
						reviewCursor: detail.reviewCursor,
						unresolvedReviews: detail.unresolvedReviews,
						reason: failReason,
					},
					policy,
					ports.now(),
				);
				if (!fail.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", fail.reason);
					continue;
				}
				const blockedNow = fail.record.state === "blocked";
				keep(fail);
				if (blockedNow) {
					// 수정 라운드 상한 초과: 상태머신이 fixing 대신 blocked로 정지시켰다.
					emit(candidate.pr, candidate.title, record.state, "fix-blocked", failReason);
					continue;
				}
				if (opts.dryRun) {
					emit(candidate.pr, candidate.title, record.state, "planned-fix", `수정 ${record.fixRounds}회째 계획`);
					continue;
				}
				// 리뷰 원문은 울타리로 세탁해 코멘트로 달고, 사유(1줄)는 pushFix로 넘긴다.
				// 리뷰 본문은 4000자까지 세탁한다(기본 200자는 제목·사유용이다).
				await ports.postComment(candidate.pr, launderUntrusted(detail.reviewText, fenceId, "PR 리뷰", 4000));
				const fix = await ports.pushFix(candidate.pr, failReason);
				const pushed = applyEvent(record, { type: "fix_pushed", headSha: fix.headSha }, policy, ports.now());
				if (!pushed.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", pushed.reason);
					continue;
				}
				keep(pushed);
				fixed++;
				// 재조회는 딱 한 번: 게이트가 모두 충족되면 그 스냅샷으로 곧바로 머지 단계로 간다.
				const detail2 = await ports.getPrDetail(candidate.pr);
				if (!(detail2.mergeable && detail2.checksPass && detail2.unresolvedReviews === 0)) {
					emit(candidate.pr, candidate.title, record.state, "fixing", flattenOneLine("재리뷰 미충족"));
					continue;
				}
				detail = detail2;
				fixedThisPr = true;
			}
			// f. 머지 게이트(AC-2): reviewing·ready_to_merge 상태와 세 조건을 하나라도 빠뜨리면 절대 mergePr을
			//    부르지 않는다. ready_to_merge 재진입은 이미 패스했으므로 review_pass 없이 바로 머지한다.
			//    (keep이 폐쇄로 record를 갱신하므로 TS 좁히기가 틀린 값을 고정하지 않게 맵에서 다시 읽는다.)
			const stateNow = byPr.get(candidate.pr)?.state;
			if (
				(stateNow === "reviewing" || stateNow === "ready_to_merge") &&
				detail.mergeable &&
				detail.checksPass &&
				detail.unresolvedReviews === 0
			) {
				if (stateNow === "reviewing") {
					const pass = applyEvent(
						record,
						{
							type: "review_pass",
							headSha: detail.headSha,
							reviewCursor: detail.reviewCursor,
							unresolvedReviews: detail.unresolvedReviews,
						},
						policy,
						ports.now(),
					);
					if (!pass.ok) {
						emit(candidate.pr, candidate.title, record.state, "duplicate", pass.reason);
						continue;
					}
					keep(pass);
				}
				if (opts.dryRun) {
					// dry-run은 ready_to_merge에 머문다: 저장도 없으므로 다음 실제 스윕이 같은 판정을 다시 내린다.
					emit(candidate.pr, candidate.title, record.state, "planned-merge", "리뷰 통과");
					continue;
				}
				if (!policy.autoMerge) {
					const block = applyEvent(
						record,
						{ type: "block", reason: flattenOneLine("autoMerge 정책이 꺼져 머지하지 않는다") },
						policy,
						ports.now(),
					);
					if (!block.ok) {
						emit(candidate.pr, candidate.title, record.state, "duplicate", block.reason);
						continue;
					}
					keep(block);
					emit(candidate.pr, candidate.title, record.state, "blocked", "autoMerge 정책이 꺼져 머지하지 않는다");
					continue;
				}
				await ports.mergePr(candidate.pr);
				const done = applyEvent(record, { type: "merge_done" }, policy, ports.now());
				if (!done.ok) {
					emit(candidate.pr, candidate.title, record.state, "duplicate", done.reason);
					continue;
				}
				keep(done);
				emit(candidate.pr, candidate.title, record.state, "merged", fixedThisPr ? "수정 후 재리뷰 통과" : "리뷰 통과");
			}
		} catch (error) {
			// port 오류(gh 실패·네트워크)는 정책 판정이 아니다: 상태머신을 바꾸지 않고 error로만 기록해
			// 다음 스윕에서 같은 상태로 다시 본다. blocked는 충돌·상한·체크 실패 등 정책 결과만 담는다.
			const reason = flattenOneLine(`인테이크 실패: ${error instanceof Error ? error.message : String(error)}`);
			emit(candidate.pr, candidate.title, record.state, "error", reason);
		}
	}

	// ③ 실제 모드에서만 저장한다. dry-run은 저장본을 바꾸지 않는다(중복 커서가 매 스윕 같은 판정을 내게 유지).
	if (!opts.dryRun && changed) await ports.saveRecords([...byPr.values()]);
	const merged = results.filter((result) => result.action === "merged").length;
	const blocked = results.filter((result) => result.action === "blocked").length;
	const skipped = results.filter((result) => result.action === "skipped").length;
	const errors = results.filter((result) => result.action === "error").length;
	return { results, merged, blocked, skipped, reviewed, fixed, errors };
}
