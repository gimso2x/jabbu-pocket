// PR 자동 인테이크 상태머신의 순수 전이 함수들(§AC-1). GitHub과 말하지 않는다(의존성 주입은 `intake-runner.ts`가
// 하고, GitHub 텍스트 세탁은 `intake-order.ts`가 한다). 이 모듈은 상태와 전이 규칙만 정의한다.
//
// 전이 그림: queued → reviewing → (review_fail) → fixing → (fix_pushed) → reviewing → … → ready_to_merge → merged
// 어느 활성 상태에서든 conflict·block은 blocked로, skip은 skipped로 정지한다. merged·blocked·skipped는 끝 상태다.
// 수정 라운드 상한(기본 2회)을 넘긴 review_fail은 fixing으로 가지 않고 blocked로 정지한다(§AC-2).
// 같은 head SHA·리뷰 커서·미해결 수를 다시 알려 주는 이벤트는 거절한다(중복 처리 방지, §AC-1).
// 스레드 해소는 새 코멘트를 만들지 않아 커서가 그대로이므로, 미해결 수가 줄면 같은 커서라도 진전으로 본다.

/** 인테이크가 진행할 수 있는 전체 상태. 테스트의 전수 대조가 쓴다. */
export const PR_INTAKE_STATES = [
	"queued",
	"reviewing",
	"fixing",
	"ready_to_merge",
	"merged",
	"blocked",
	"skipped",
] as const;

export type PrIntakeState = (typeof PR_INTAKE_STATES)[number];

/** 수정 라운드 상한의 기본값: review_fail을 두 번까지는 수정으로 받고, 세 번째는 blocked로 정지한다. */
export const DEFAULT_MAX_FIX_ROUNDS = 2;

/** 끝 상태(merged·blocked·skipped)면 true. 끝 상태의 레코드는 어떤 이벤트도 받지 않는다. */
export const isTerminalIntakeState = (state: PrIntakeState): boolean =>
	state === "merged" || state === "blocked" || state === "skipped";

/** 스윕 사이에 유지되는 PR 하나의 인테이크 상태. */
export interface PrIntakeRecord {
	pr: number;
	state: PrIntakeState;
	/** 지금까지 끝낸 수정 라운드 수(review_fail 하나가 한 라운드). */
	fixRounds: number;
	/** 마지막으로 처리한 PR head SHA. 중복 처리 방지의 절반이다. */
	headSha: string;
	/** 마지막으로 처리한 리뷰 커서(가장 큰 리뷰·스레드 코멘트 id). 중복 처리 방지의 나머지 절반이다. */
	reviewCursor: string;
	/** 마지막 리뷰 판정 때 본 미해결 스레드 수. 없으면 알 수 없음(구버전 기록)이라 진전으로 본다. */
	unresolvedReviews?: number;
	/** 마지막 사유(호출자가 1줄로 평탄해 넣는다). */
	reason: string;
	/** 마지막 전이 각인(주입한 시계의 ISO 각인; 주입이 없으면 지금 시각). */
	updatedAt: string;
}

/** 상태머신에 주는 사건 하나. head SHA·리뷰 커서·미해결 수는 사건이 본 시점의 값이다. */
export type PrIntakeEvent =
	| { type: "intake"; headSha: string }
	| { type: "review_fail"; headSha: string; reviewCursor: string; unresolvedReviews: number; reason: string }
	| { type: "review_pass"; headSha: string; reviewCursor: string; unresolvedReviews: number }
	| { type: "fix_pushed"; headSha: string }
	| { type: "merge_done" }
	| { type: "conflict"; reason: string }
	| { type: "block"; reason: string }
	| { type: "skip"; reason: string };

export interface PrIntakeTransitionOpts {
	/** 수정 라운드 상한(기본 `DEFAULT_MAX_FIX_ROUNDS`). */
	maxFixRounds?: number;
	/** `updatedAt`에 남길 각인(ISO 각인). 주입이 없으면 지금 시각을 쓴다. */
	now?: string;
}

/** 전이 결과. 거절일 때도 레코드는 그대로 돌아오므로 호출자는 undefined를 대조하지 않는다. */
export type PrIntakeTransition =
	| { ok: true; record: PrIntakeRecord }
	| { ok: false; record: PrIntakeRecord; reason: string };

/** 새 PR의 시작 레코드(queued). 미해결 수는 아직 본 적이 없으므로 0이다. */
export function newIntakeRecord(pr: number, now: string): PrIntakeRecord {
	return {
		pr,
		state: "queued",
		fixRounds: 0,
		headSha: "",
		reviewCursor: "",
		unresolvedReviews: 0,
		reason: "",
		updatedAt: now,
	};
}

const stamp = (record: PrIntakeRecord, next: Partial<PrIntakeRecord>, now: string): PrIntakeRecord => ({
	...record,
	...next,
	updatedAt: now,
});

/**
 * 중복 판정 키: 같은 head·같은 커서·같은 미해결 수일 때만 같은 리뷰의 재전달이다. 스레드 해소는 커서를
 * 바꾸지 않으므로 미해결 수가 줄면 진전이고, 기록에 수가 없으면(구버전) 진전으로 본다.
 */
const isSameReview = (
	record: PrIntakeRecord,
	headSha: string,
	reviewCursor: string,
	unresolvedReviews: number,
): boolean =>
	record.reviewCursor !== "" &&
	reviewCursor !== "" &&
	record.reviewCursor === reviewCursor &&
	record.headSha === headSha &&
	record.unresolvedReviews !== undefined &&
	record.unresolvedReviews === unresolvedReviews;

/** 사건 하나를 상태머신에 적용한다. 순수 함수: 입력 레코드는 바꾸지 않는다. */
export function transitionIntake(
	record: PrIntakeRecord,
	event: PrIntakeEvent,
	opts: PrIntakeTransitionOpts = {},
): PrIntakeTransition {
	const now = opts.now ?? new Date().toISOString();
	const maxFixRounds = opts.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
	if (isTerminalIntakeState(record.state)) {
		return { ok: false, record, reason: `already ${record.state}` };
	}
	switch (event.type) {
		case "intake": {
			if (record.state !== "queued") {
				return { ok: false, record, reason: `intake은 queued에서만, 지금 ${record.state}` };
			}
			if (record.headSha === event.headSha && record.headSha !== "") {
				return { ok: false, record, reason: `duplicate head ${event.headSha}` };
			}
			return { ok: true, record: stamp(record, { state: "reviewing", headSha: event.headSha }, now) };
		}
		case "review_fail": {
			if (record.state !== "reviewing" && record.state !== "ready_to_merge") {
				return { ok: false, record, reason: `review_fail은 reviewing·ready_to_merge에서만, 지금 ${record.state}` };
			}
			if (event.reviewCursor === "") {
				return { ok: false, record, reason: "review_fail에는 리뷰 커서가 필요하다" };
			}
			if (isSameReview(record, event.headSha, event.reviewCursor, event.unresolvedReviews)) {
				return { ok: false, record, reason: `duplicate review cursor ${event.reviewCursor}` };
			}
			if (record.fixRounds >= maxFixRounds) {
				return {
					ok: true,
					record: stamp(
						record,
						{ state: "blocked", unresolvedReviews: event.unresolvedReviews, reason: event.reason },
						now,
					),
				};
			}
			return {
				ok: true,
				record: stamp(
					record,
					{
						state: "fixing",
						fixRounds: record.fixRounds + 1,
						headSha: event.headSha,
						reviewCursor: event.reviewCursor,
						unresolvedReviews: event.unresolvedReviews,
						reason: event.reason,
					},
					now,
				),
			};
		}
		case "review_pass": {
			if (record.state !== "reviewing") {
				return { ok: false, record, reason: `review_pass은 reviewing에서만, 지금 ${record.state}` };
			}
			// 빈 커서(리뷰가 아직 없는 PR)의 첫 패스는 정상 진행이다. 커서가 같아도 미해결 수가 줄었으면
			// 스레드 해소라는 진전이므로 받들고, 같은 커서·같은 미해결 수·같은 head만 재전달로 거절한다.
			// 진짜 재전달은 ready_to_merge 뒤의 상태 검사만으로 이미 막힌다.
			if (isSameReview(record, event.headSha, event.reviewCursor, event.unresolvedReviews)) {
				return { ok: false, record, reason: `duplicate review cursor ${event.reviewCursor}` };
			}
			return {
				ok: true,
				record: stamp(
					record,
					{
						state: "ready_to_merge",
						headSha: event.headSha,
						reviewCursor: event.reviewCursor,
						unresolvedReviews: event.unresolvedReviews,
					},
					now,
				),
			};
		}
		case "fix_pushed": {
			if (record.state !== "fixing") {
				return { ok: false, record, reason: `fix_pushed는 fixing에서만, 지금 ${record.state}` };
			}
			return { ok: true, record: stamp(record, { state: "reviewing", headSha: event.headSha }, now) };
		}
		case "merge_done": {
			if (record.state !== "ready_to_merge") {
				return { ok: false, record, reason: `merge_done은 ready_to_merge에서만, 지금 ${record.state}` };
			}
			return { ok: true, record: stamp(record, { state: "merged" }, now) };
		}
		case "conflict":
			return { ok: true, record: stamp(record, { state: "blocked", reason: event.reason }, now) };
		case "block":
			return { ok: true, record: stamp(record, { state: "blocked", reason: event.reason }, now) };
		case "skip":
			return { ok: true, record: stamp(record, { state: "skipped", reason: event.reason }, now) };
	}
}
