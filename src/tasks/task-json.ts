import type { AcceptanceItem } from "../store/lane-meta-deps";
import type { SignalCheck } from "./signals";

/** A task's `[check:]` results, bound to the HEAD they ran at: reused only while the worktree is still there. */
export interface TaskChecks {
	head: string;
	results: SignalCheck[];
}

/**
 * A row's JSON columns, each on its own: an `acceptance_json` that does not parse to an array reads as `[]`, a
 * `notices_json` that does not parse to a plain object as `{}`, and `broken` names the columns that did so. One
 * damaged row never breaks a read of the others.
 */
export function parseTaskJson(
	acceptanceJson: string,
	noticesJson: string,
): { acceptance: AcceptanceItem[]; notices: Record<string, number>; broken: string[] } {
	const parse = (text: string): unknown => {
		try {
			return JSON.parse(text);
		} catch {
			return undefined;
		}
	};
	const broken: string[] = [];
	const acceptance = parse(acceptanceJson);
	if (!Array.isArray(acceptance)) broken.push("acceptance_json");
	const notices = parse(noticesJson);
	const plain = typeof notices === "object" && notices !== null && !Array.isArray(notices);
	if (!plain) broken.push("notices_json");
	return {
		acceptance: Array.isArray(acceptance) ? (acceptance as AcceptanceItem[]) : [],
		notices: plain ? (notices as Record<string, number>) : {},
		broken,
	};
}

/** A JSON column holding a plain object; null when absent, not JSON or not an object (a damaged value counts as none). */
export function parseObject<T>(json: string | null | undefined): T | null {
	try {
		const value: unknown = JSON.parse(json ?? "null");
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as T) : null;
	} catch {
		return null;
	}
}

/** Whether a JSON column holds a present-but-damaged value: absent (null or empty) is not damage. */
export function objectBroken(json: string | null | undefined): boolean {
	return json !== null && json !== undefined && json !== "" && parseObject(json) === null;
}

/**
 * A `check_json` value and whether a present value was damaged; null (no results, the checks run again) when absent,
 * not JSON, or any part of it is off: no `head`, a result that is not `{signal, ok, detail}` of the right types, or an
 * `inconclusive` one. Never partially kept. An `inconclusive` result is dropped on purpose, so it is not damage.
 */
export function parseChecks(json: string | null | undefined): { checks: TaskChecks | null; broken: boolean } {
	if (json === null || json === undefined || json === "") return { checks: null, broken: false };
	const { head, results } = parseObject<{ head?: unknown; results?: unknown }>(json) ?? {};
	if (typeof head !== "string" || head === "" || !Array.isArray(results)) return { checks: null, broken: true };
	for (const item of results) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return { checks: null, broken: true };
		const { signal, ok, detail, inconclusive } = item as Record<string, unknown>;
		if (typeof signal !== "string" || typeof ok !== "boolean" || typeof detail !== "string")
			return { checks: null, broken: true };
		if (inconclusive !== undefined) return { checks: null, broken: false };
	}
	return { checks: { head, results: results as SignalCheck[] }, broken: false };
}
