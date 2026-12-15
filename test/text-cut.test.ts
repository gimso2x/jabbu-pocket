import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { PREVIEW_CHARS, previewLine, previewMemo } from "../src/core/preview-line";
import { parseForm } from "../src/omp/form";
import { continuePrompt } from "../src/ops/recovery-restart-cut";
import * as redactModule from "../src/redact";
import { clearSecretIndex, indexSecretValue, REDACTED } from "../src/redact";
import { buildAgentQuestionCard, buildAgentWaitingCard, formatWorkingSilentNotice } from "../src/tasks/notify";

test("a numeric entity naming a surrogate code point never becomes a lone surrogate in the form model", () => {
	const form = parseForm('<form><input name="a" value="x&#xD800;y&#55357;z"><input name="b" value="&#x1F600;"></form>');
	const [a, b] = form?.fields ?? [];
	expect(a?.kind === "text" ? a.value.isWellFormed() : false).toBe(true);
	expect(b?.kind === "text" ? b.value : "").toBe("😀");
});

describe("recovery-continue-prompt-surrogate", () => {
	const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
	const quoted = (approval: string): string =>
		/직전 승인 카드\((.*)\)는 취소됐습니다/.exec(continuePrompt(approval, []))?.[1] ?? "";

	test("the cancelled approval card is cut at 120 units without leaving half an emoji", () => {
		const out = quoted(`${"가".repeat(119)}😀 끝`);
		expect(LONE.test(out)).toBe(false);
		expect(out).toBe("가".repeat(119));
	});

	test("a pair that fits whole, and a card under the cap, are kept", () => {
		expect(quoted(`${"가".repeat(118)}😀 끝`)).toBe(`${"가".repeat(118)}😀`);
		expect(quoted("  짧은\n카드 😀 ")).toBe("짧은 카드 😀");
	});
});

describe("notify-card-tail-surrogate", () => {
	const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
	const row = { agent: "x", taskId: "t", branch: "b", worker: "w" } as never;
	/** The code-block line a card shows for a one-line answer. */
	const shown = (answer: string): string => {
		const lines = buildAgentQuestionCard(row, answer, "U1").text.split("```\n");
		return (lines[1] ?? "").split("\n")[0] ?? "";
	};

	test("a cut inside a surrogate pair drops only the high half", () => {
		const line = shown(`${"a".repeat(199)}😀tail`);
		expect(LONE.test(line)).toBe(false);
		expect(line).toBe("a".repeat(199));
	});

	test("a cut between whole code points keeps the raw 200-unit length, ZWJ sequences included", () => {
		expect(shown(`${"a".repeat(200)}b`)).toBe("a".repeat(200));
		const zwj = `${"a".repeat(198)}\u{1F468}\u200D\u{1F469}`;
		expect(shown(zwj).length).toBe(200);
		expect(shown(zwj)).toBe(zwj.slice(0, 200));
	});

	test("a line that fits is kept whole, emoji included", () => {
		expect(shown("짧은 답 😀")).toBe("짧은 답 😀");
	});

	test("an unreadable-screen error cut inside a surrogate pair drops only the high half, on both cards", () => {
		const error = `${"x".repeat(119)}😀 tail`;
		const silent = formatWorkingSilentNotice(row, 20, { ok: false, error });
		const waiting = buildAgentWaitingCard(row, { ok: false, error }, "U1").text;
		for (const text of [silent, waiting]) {
			expect(LONE.test(text)).toBe(false);
			expect(text).toContain(`읽지 못함 (${"x".repeat(119)})`);
		}
		const whole = `${"x".repeat(118)}😀`;
		expect(formatWorkingSilentNotice(row, 20, { ok: false, error: whole })).toContain(`(${whole})`);
	});
});

describe("previewLine: the cap counts code points", () => {
	test.each([
		["ascii", "a"],
		["hangul", "가"],
		["an astral emoji (two UTF-16 units)", "😀"],
	])("%s: a line at the cap stays whole, one past it keeps cap - 1 and an ellipsis", (_label, unit) => {
		expect(previewLine(unit.repeat(PREVIEW_CHARS))).toBe(unit.repeat(PREVIEW_CHARS));
		expect(previewLine(unit.repeat(PREVIEW_CHARS + 1))).toBe(`${unit.repeat(PREVIEW_CHARS - 1)}…`);
		expect(previewLine(unit.repeat(5_000))).toBe(`${unit.repeat(PREVIEW_CHARS - 1)}…`);
		expect(previewLine(unit.repeat(3), undefined, 2)).toBe(`${unit}…`);
	});

	test("previewMemo gives previewLine's line, also for a text asked twice", () => {
		const memo = previewMemo();
		for (const text of ["짧은 요청", `**굵게** ${"긴 요청 ".repeat(200)}`, "짧은 요청"])
			expect(memo(text)).toBe(previewLine(text));
	});
});

describe("previewMemo across builds", () => {
	const SECRET = "TEST-secret-value-0123456789"; // 28 chars, no token shape: only the secret index can mask it
	const ask = `다음 값을 쓰세요 ${SECRET} 끝`;
	afterEach(() => clearSecretIndex());

	test("a text asked in a later build is made once while the secret index is the same", () => {
		const spy = spyOn(redactModule, "redact");
		try {
			const first = previewMemo()("빌드를 넘겨 다시 나오는 요청");
			const second = previewMemo()("빌드를 넘겨 다시 나오는 요청");
			expect(second).toBe(first);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("a secret indexed after a line was memoized masks that line the next time it is asked", () => {
		expect(previewMemo()(ask)).toContain(SECRET);
		expect(indexSecretValue(SECRET)).toBe(true);
		const masked = previewMemo()(ask);
		expect(masked).not.toContain(SECRET);
		expect(masked).toContain(REDACTED);
		expect(masked).toBe(previewLine(ask));
	});

	test("clearing the index shows the line unmasked again, never the old masked one", () => {
		indexSecretValue(SECRET);
		expect(previewMemo()(ask)).toContain(REDACTED);
		clearSecretIndex();
		expect(previewMemo()(ask)).toBe(previewLine(ask));
		expect(previewMemo()(ask)).toContain(SECRET);
	});

	test("more texts than the memo keeps still come back as previewLine's lines", () => {
		const memo = previewMemo();
		const texts = Array.from({ length: 2_500 }, (_, n) => `요청 ${n}`);
		for (const text of [...texts, ...texts.slice(0, 50)]) expect(memo(text)).toBe(previewLine(text));
	});

	const redactCalls = <T>(run: () => T): { value: T; calls: number } => {
		const spy = spyOn(redactModule, "redact");
		try {
			const value = run();
			return { value, calls: spy.mock.calls.length };
		} finally {
			spy.mockRestore();
		}
	};

	test("a full memo answers every kept text again without evicting any", () => {
		const memo = previewMemo();
		const texts = Array.from({ length: 2_048 }, (_, n) => `full-memo-hit ${n}`);
		for (const text of texts) memo(text);
		const { calls } = redactCalls(() => {
			for (const text of texts) memo(text);
		});
		expect(calls).toBe(0);
	});

	test("a miss on a full memo evicts the least recently used text and keeps the hot ones", () => {
		const memo = previewMemo();
		const texts = Array.from({ length: 2_048 }, (_, n) => `lru-order ${n}`);
		for (const text of texts) memo(text);
		const hot = texts[0] as string;
		const second = texts[1] as string;
		const third = texts[2] as string;
		expect(redactCalls(() => memo(hot)).calls).toBe(0); // refreshed: now the newest
		expect(redactCalls(() => memo("lru-order new")).calls).toBe(1); // evicts `second`, the oldest
		expect(redactCalls(() => memo(hot)).calls).toBe(0);
		expect(redactCalls(() => memo(third)).calls).toBe(0);
		expect(redactCalls(() => memo(second)).calls).toBe(1);
	});

	test("a long text is made once and answered from the memo on a repeat", () => {
		const memo = previewMemo();
		const long = `long-request ${"긴 요청 ".repeat(100)}`;
		expect(long.length).toBeGreaterThan(256);
		const first = redactCalls(() => memo(long));
		const second = redactCalls(() => memo(long));
		expect(first.calls).toBe(1);
		expect(second.calls).toBe(0);
		expect(second.value).toBe(first.value);
		expect(second.value).toBe(previewLine(long));
	});

	test("a long text memoized before a secret was indexed is masked right away after", () => {
		const memo = previewMemo();
		const long = `long-secret ${SECRET} ${"뒤 ".repeat(200)}`;
		expect(long.length).toBeGreaterThan(256);
		expect(memo(long)).toContain(SECRET);
		indexSecretValue(SECRET);
		const masked = memo(long);
		expect(masked).toBe(previewLine(long));
		expect(masked).toContain(REDACTED);
		expect(masked).not.toContain(SECRET);
	});
});
