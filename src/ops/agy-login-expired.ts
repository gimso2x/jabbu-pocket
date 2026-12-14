// agy 계정 로그인 만료 판정: 조회 실패 사유를 healthy/expired/unknown으로 나누고, 전이(새 만료·복구)만 알린다(순수 함수만).
import { isAuthError, isSoftThrottle403 } from "../core/failure-patterns";
/** 판정에 필요한 계정 조회 결과의 최소 형태(대시보드의 `UsageAccount` 와 구조적으로 호환). */
export type AgyLoginAccount = { name: string } & ({ ok: true } | { ok: false; error: string });

/** 만료를 알린 계정 슬롯 이름을 담는 장부 커서. */
export const AGY_LOGIN_EXPIRED_CURSOR = "agy_login_expired";

export type AgyLoginState = "healthy" | "expired" | "unknown";

/** WAF·차단 문구: 로그인 만료가 아니라 일시 차단이므로 unknown으로 둔다. */
const WAF_PATTERN =
	/cloudflare|cf-ray|just\s+a\s+moment|attention\s+required|access\s+blocked|bot\s+detect|captcha|challenge[\s_-]?page|waf\b/i;

/** 로그인 만료를 가리키는 문구. */
const EXPIRED_PATTERN =
	/login\s+expired|re-?login|not\s+logged\s+in|token\s+expired|account\s+verification|계정\s*확인|로그인\s*(?:풀림|만료)|종료\s*코드\s*\d+:\s*(?:401|403)\b/i;

/** 계정 조회 결과를 판정한다. 403 소프트 스로틀·WAF·타임아웃·5xx 등은 unknown. */
export function classifyAgyLogin(account: AgyLoginAccount): AgyLoginState {
	if (account.ok) return "healthy";
	const error = account.error;
	if (isSoftThrottle403(error) || WAF_PATTERN.test(error)) return "unknown";
	if (isAuthError(error) || EXPIRED_PATTERN.test(error)) return "expired";
	return "unknown";
}

/** 장부 커서 문자열을 읽는다. 없거나 깨졌으면 `undefined`(첫 조회: 기록만 하고 알리지 않는다). */
export function parseAgyLoginExpiredTold(raw: string | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return undefined;
		const told = value
			.filter((item): item is string => typeof item === "string")
			.map((item) => item.trim())
			.filter((item) => item !== "");
		return [...new Set(told)].sort();
	} catch {
		return undefined;
	}
}

export interface AgyLoginTransition {
	/** 첫 조회(커서 없음·손상): 알림 없이 이 값만 커서에 쓴다. */
	first: boolean;
	seed: string[];
	newlyExpired: string[];
	recovered: string[];
	/** 이번 조회에 실제로 존재한 계정 슬롯 이름 전부(정렬). */
	present: string[];
}

/**
 * 이번 조회 결과를 장부와 비교해 전이를 계산한다. `accounts`가 없으면(전체 미조회) `undefined`: 커서를 건드리지 않는다.
 * unknown 계정과 목록에서 사라진 이름은 어느 목록에도 넣지 않는다.
 */
export function evaluateAgyLoginExpired(
	told: readonly string[] | undefined,
	accounts: readonly AgyLoginAccount[] | undefined,
): AgyLoginTransition | undefined {
	if (accounts === undefined) return undefined;
	// 같은 이름이 두 번 오면 나중 항목이 이긴다.
	const states = new Map<string, AgyLoginState>();
	for (const account of accounts) states.set(account.name, classifyAgyLogin(account));
	const present = [...states.keys()].sort();
	const expired = present.filter((name) => states.get(name) === "expired");
	if (told === undefined) return { first: true, seed: expired, newlyExpired: [], recovered: [], present };
	const known = new Set(told);
	return {
		first: false,
		seed: [],
		newlyExpired: expired.filter((name) => !known.has(name)),
		recovered: present.filter((name) => known.has(name) && states.get(name) === "healthy"),
		present,
	};
}

/** 다음 장부: ((이전 ∪ 알린 만료) − 알린 복구) 중 이번 조회에 존재한 이름만. 알림이 실패한 전이는 호출자가 넣지 않는다. */
export function applyAgyLoginTransitions(
	prevTold: readonly string[],
	input: {
		addExpired: readonly string[];
		removeRecovered: readonly string[];
		presentAccounts: readonly string[];
	},
): string[] {
	const present = new Set(input.presentAccounts);
	const removed = new Set(input.removeRecovered);
	const next = new Set<string>();
	for (const name of [...prevTold, ...input.addExpired]) {
		if (present.has(name) && !removed.has(name)) next.add(name);
	}
	return [...next].sort();
}

export function formatAgyLoginExpiredNotice(names: readonly string[]): string {
	return `🔑 agy 로그인 만료: ${names.join(", ")} — 재로그인이 필요합니다.`;
}

export function formatAgyLoginRecoveredNotice(names: readonly string[]): string {
	return `✅ agy 로그인 복구: ${names.join(", ")} — 정상 조회가 재개되었습니다.`;
}
