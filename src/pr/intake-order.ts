// PR 자동 인테이크의 순서 정하기와 GitHub 텍스트 세탁(§UP-07). 상태 전이는 `intake-state.ts`가, GitHub 접근은
// `intake-runner.ts`가 맡고, 이 모듈은 후보 선별(selectIntakeTargets)과 비신뢰 텍스트의 1줄 압축(flattenOneLine),
// 인용 울타리 세탁(launderUntrusted)만 한다. GitHub에서 온 제목·본문·리뷰 코멘트는 상태머신이나 출력으로 들어가기
// 전에 반드시 이 두 세탁 경로를 거친다.
import { wrapQuoted } from "../core/normalize";

/** `gh pr list`에서 넘어온 인테이크 후보 PR 하나. checksState는 필수 체크의 묶음 판정이다. */
export interface PrIntakeCandidate {
	pr: number;
	title: string;
	isDraft: boolean;
	labels: readonly string[];
	checksState: "pass" | "fail" | "pending" | "unknown";
	headSha: string;
}

/** 선별 정책: draft 통과 여부, CI 미완료 건너뛰기, 라벨 우선순위(앞에 둔 라벨부터 먼저 처리). */
export interface PrIntakeOrderPolicy {
	allowDraft: boolean;
	skipPendingChecks: boolean;
	labelPriority: readonly string[];
}

/** 선별 결과: 처리 순서가 매겨진 후보와, 사유별로 걸러진 후보. */
export interface PrIntakeSelection {
	selected: readonly PrIntakeCandidate[];
	skipped: readonly { pr: number; reason: string }[];
}

// 체크 상태의 정렬 순위: 통과가 가장 앞이고, fail·unknown도 선별은 통과하므로 pending만 맨 뒤로 보낸다.
const CHECKS_RANK = { pass: 0, fail: 1, unknown: 2, pending: 3 } as const;

/** 후보의 라벨 순위: labelPriority 중 후보가 가진 첫 라벨의 자리. 하나도 없으면 labelPriority.length. */
const labelRank = (labels: readonly string[], priority: readonly string[]): number => {
	for (let index = 0; index < priority.length; index++) {
		const wanted = priority[index];
		if (wanted !== undefined && labels.includes(wanted)) return index;
	}
	return priority.length;
};

/**
 * draft와(정책이 막을 때) CI 미완료를 걸러 내고, 남은 후보에 라벨 → 체크 상태 → PR 번호 순위를 매긴다.
 * fail·unknown은 선별을 통과한다(러너가 blocked로 판정한다). 입력 배열은 바꾸지 않고 복사본으로 정렬한다.
 */
export function selectIntakeTargets(
	candidates: readonly PrIntakeCandidate[],
	policy: PrIntakeOrderPolicy,
): PrIntakeSelection {
	const selected: PrIntakeCandidate[] = [];
	const skipped: { pr: number; reason: string }[] = [];
	for (const candidate of candidates) {
		if (candidate.isDraft && !policy.allowDraft) {
			skipped.push({ pr: candidate.pr, reason: "draft" });
			continue;
		}
		if (candidate.checksState === "pending" && policy.skipPendingChecks) {
			skipped.push({ pr: candidate.pr, reason: "checks-pending" });
			continue;
		}
		selected.push(candidate);
	}
	const ordered = [...selected].sort((a, b) => {
		const byLabel = labelRank(a.labels, policy.labelPriority) - labelRank(b.labels, policy.labelPriority);
		if (byLabel !== 0) return byLabel;
		const byChecks = CHECKS_RANK[a.checksState] - CHECKS_RANK[b.checksState];
		if (byChecks !== 0) return byChecks;
		return a.pr - b.pr;
	});
	return { selected: ordered, skipped };
}

/**
 * GitHub이 준 비신뢰 텍스트를 1줄로 만든다: 모든 개행(\r\n·\n·\r·\u2028·\u2029 포함)을 공백으로 바꾸고, 공백
 * 연속을 하나로 압축하며, 양끝 공백을 잘라 내고, max를 넘으면 max까지 자르고 "..."를 덧붙인다.
 */
export function flattenOneLine(text: string, max = 200): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, max)}...`;
}

/**
 * 비신뢰 텍스트의 유일한 세탁 경로: flattenOneLine로 1줄로 만든 뒤 wrapQuoted의 인용 울타리(fenceId는 호출자가
 * 준다)로 감싸 반환한다. 빈 텍스트는 빈 문자열을 반환한다(wrapQuoted가 빈 부분을 버린다).
 * max는 1줄 상한이다: 제목·사유용 기본값 200을 그대로 두고, 리뷰 본문처럼 긴 텍스트는 호출자가 큰 값을 준다.
 */
export function launderUntrusted(text: string, fenceId: string, scanAs?: string, max = 200): string {
	const flat = flattenOneLine(text, max);
	if (flat === "") return "";
	return wrapQuoted([flat], fenceId, scanAs);
}
