/**
 * Lane acceptance-criterion helpers: whitespace collapsing, secret masking of a criterion (a `[check: …]` block stays
 * byte for byte), the `AC-<n>` snapshot, tier-confidence parsing and the worker worktree path.
 * `[check: command …]` rejects direct shell wrappers (`sh`/`bash`/`zsh`/`dash` with `-c`/`-lc`) and info-only,
 * error-ignoring, or mutating flags (`--exit-zero`, `--pass-with-no-tests`, `--collect-only`, `--fix`, `--watch`,
 * `make -i`, bare `ruff format`, `biome --write`/`--unsafe`, etc.) at registration and run time.
 */
import type { AcceptanceItem } from "../lane-meta-deps";
import { redact, redactSecrets } from "../redact";
import { trailingCheckOpen } from "./signal-scan";
import { assertCheckPlacement, checkSignalsOf, parseChecks, type Signal, SignalSyntaxError } from "./signals";
import { LaneSpecError } from "./spec-error";

/** A tier confidence argument: a finite number in [0, 1]; `undefined` (absent) passes. Null = not acceptable. */
export function parseTierConfidence(value: unknown): number | undefined | null {
	if (value === undefined) return undefined;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** Reads a stored confidence (TEXT or number) back; anything that is not a finite number in [0, 1] reads null. */
export function readTierConfidence(value: unknown): number | null {
	const text = typeof value === "number" ? String(value) : value;
	return typeof text === "string" && text.trim() !== "" ? (parseTierConfidence(Number(text)) ?? null) : null;
}

/** Collapses whitespace runs (including newlines) so a field is always one line of a document. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Start of the trailing `[check: …]` that `checkSignalsOf` reads in `text`; `-1` without one. */
function checkBlockStart(text: string): number {
	if (checkSignalsOf(text).length === 0) return -1;
	// One scan for the `[check:` whose own bracket closes the (trimmed) text; a quoted one inside the block never does.
	// The index is reported against the untrimmed `text`, so the leading blanks trimmed away are added back.
	const open = trailingCheckOpen(text.trim(), new Map());
	return open === -1 ? -1 : open + (text.length - text.trimStart().length);
}

/** `oneLine` for a criterion: the prose before a trailing `[check: …]` collapses; the block stays byte for byte except line breaks. */
function criterionLine(text: string): string {
	let start = -1;
	try {
		start = checkBlockStart(text);
	} catch (error) {
		// A malformed block is refused at registration and reported by the checker; here it is just text.
		if (!(error instanceof SignalSyntaxError)) throw error;
	}
	if (start === -1) return oneLine(text);
	const prose = oneLine(text.slice(0, start));
	const block = text
		.slice(start)
		.trim()
		.replace(/[\r\n]+/g, " ");
	return prose === "" ? block : `${prose} ${block}`;
}

/**
 * One acceptance criterion at registration: a malformed `[check: …]` (or a direct shell wrapper / info-only /
 * error-ignoring / mutating flag inside `command`) is refused here; the prose before the block is
 * masked; the block is never changed (the sweep re-runs it as written), so one `redact` would change is refused.
 */
export function redactCriterion(text: string, index: number): string {
	let signals: Signal[];
	try {
		assertCheckPlacement(text);
		signals = parseChecks(text);
	} catch (error) {
		if (!(error instanceof SignalSyntaxError)) throw error;
		throw new LaneSpecError(`acceptance[${index}]의 check 형식 오류: ${redact(error.message)}`);
	}
	let start = -1;
	try {
		start = checkBlockStart(text);
	} catch (error) {
		if (!(error instanceof SignalSyntaxError)) throw error;
	}
	if (start === -1) return oneLine(redact(text));
	const block = text
		.slice(start)
		.trim()
		.replace(/[\r\n]+/g, " ");
	// The decoded values too: a JSON `\u` escape spells the token differently in the block than in the argv run.
	const decoded = signals.flatMap((signal) =>
		signal.kind === "command"
			? [...signal.argv, signal.stdout?.source ?? ""]
			: [
					signal.path,
					...(signal.json === undefined ? [] : [...signal.json.path.map(String), JSON.stringify(signal.json.value)]),
				],
	);
	if (redactSecrets(block) !== block || decoded.some((value) => redactSecrets(value) !== value)) {
		throw new LaneSpecError(
			`수락기준 AC-${index + 1}의 [check:] 명령에 비밀값으로 보이는 문자열이 있습니다 — 환경변수나 파일 경로로 넘기세요`,
		);
	}
	const prose = oneLine(redact(text.slice(0, start)));
	return prose === "" ? block : `${prose} ${block}`;
}

/** Worktree path of a lane worker: the repo path plus the lower-cased lane id. */
export const worktreePathOf = (repo: string, taskId: string): string => `${repo}-${taskId.toLowerCase()}`;

/** Drops a leading `AC-<n>:` the caller already wrote, so the generated id is not shown twice. */
const stripAcPrefix = (text: string): string => text.replace(/^AC-\d+\s*[:.)]\s*/, "");

export const acceptanceItems = (texts: readonly string[]): AcceptanceItem[] =>
	texts.map((text, index) => ({ id: `AC-${index + 1}`, text: stripAcPrefix(criterionLine(text)) }));
