import type { CandidateKind, LedgerEvent } from "./candidates";

/** One ledger line and the file text: the parse half of `candidates.ts`, kept here to stay under the LOC baseline. */
const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KINDS: Record<string, true> = { rule: true, fix: true, persona: true };

const str = (value: unknown): value is string => typeof value === "string";

/** One line to an event, or undefined for anything malformed (wrong `v`, unknown event, missing field). */
function parseLine(line: string): LedgerEvent | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	if (r.v !== 1 || !str(r.ts) || Number.isNaN(Date.parse(r.ts)) || !str(r.key) || !KEY.test(r.key)) return undefined;
	const base = { v: 1 as const, ts: r.ts, key: r.key };
	switch (r.event) {
		case "seen":
			if (!str(r.day) || !DAY.test(r.day) || Number.isNaN(Date.parse(`${r.day}T00:00:00Z`))) return undefined;
			if (!str(r.kind) || KINDS[r.kind] !== true || !str(r.summary)) return undefined;
			if (r.evidence !== undefined && !str(r.evidence)) return undefined;
			return {
				...base,
				event: "seen",
				day: r.day,
				kind: r.kind as CandidateKind,
				evidence: r.evidence ?? "",
				summary: r.summary,
			};
		case "proposed":
			if (r.via !== "log" && r.via !== "card") return undefined;
			return { ...base, event: "proposed", via: r.via, ...(str(r.ref) ? { ref: r.ref } : {}) };
		case "failed":
			return { ...base, event: "failed" };
		case "approved":
			if (!str(r.experiment)) return undefined;
			return { ...base, event: "approved", experiment: r.experiment };
		case "rejected":
			return { ...base, event: "rejected" };
		default:
			return undefined;
	}
}

/** The ledger text to events in file order; blank, broken and other-version lines are skipped, never thrown. */
export function parseLedger(text: string): LedgerEvent[] {
	return text.split("\n").flatMap((line) => parseLine(line) ?? []);
}
