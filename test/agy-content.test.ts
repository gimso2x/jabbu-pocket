import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveInboundAttachment } from "../src/channel/attachments";
import { classifyFailure } from "../src/core/failure-kind";
import { createLogger, type Logger } from "../src/log";
import {
	AGY_PROMPT_REJECTED_HEAD,
	CLOAK_RULES,
	cloakAgyText,
	formatPromptRejectedError,
	hasAgyFingerprint,
	isExplicitQuotaDetail,
	isPromptFingerprintRejection,
} from "../src/omp/agy-cloak";
import {
	MAX_PROMPT_IMAGE_BYTES,
	MAX_PROMPT_TOTAL_IMAGE_BYTES,
	nextImageCap,
	overLimitNote,
	promptImageBlocks,
} from "../src/omp/agy-images";
import { appendTurnChunk, quotaRetryNotice, resetTurnText } from "../src/omp/agy-notice";
import { createPendingTurn } from "../src/omp/agy-switch";
import { redact } from "../src/redact";

describe("agy-images", () => {
	const tempDirs: string[] = [];
	afterAll(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);

	function captureLog(): { log: Logger; lines: string[] } {
		const lines: string[] = [];
		return { log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => Date.now() }, redact }), lines };
	}

	/** A home with `media/inbound/m1/` and `media/briefing/`; `png(dir, name)` writes a small png and returns its note. */
	function makeHome(): {
		media: string;
		inbound: string;
		png(dir: string, name: string): { path: string; note: string };
	} {
		const home = mkdtempSync(join(tmpdir(), "jabbu-agy-images-"));
		tempDirs.push(home);
		const media = join(home, "media");
		const inbound = join(media, "inbound");
		mkdirSync(join(inbound, "m1"), { recursive: true });
		mkdirSync(join(media, "briefing"), { recursive: true });
		return {
			media,
			inbound,
			png: (dir, name) => {
				const path = join(dir, name);
				writeFileSync(path, PNG);
				return { path, note: `[첨부: ${path} (image/png)]` };
			},
		};
	}

	test("a standalone note of an inbound png becomes one image block with the sniffed type and the file's base64", async () => {
		const home = makeHome();
		const { note } = home.png(join(home.inbound, "m1"), "img_a.png");
		const { log, lines } = captureLog();
		const { blocks } = await promptImageBlocks(`look at this\n  ${note}  \nthanks`, home.inbound, log, "o1");
		expect(blocks).toEqual([{ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") }]);
		expect(lines.some((line) => line.includes("event=agy.acp.image_attached") && line.includes("count=1"))).toBe(true);
	});

	test("notes outside the inbound root, missing, oversized or non-image files, fenced, quoted or inline notes give none", async () => {
		const home = makeHome();
		const { log, lines } = captureLog();
		const blocksFor = async (text: string, root = home.inbound) =>
			(await promptImageBlocks(text, root, log, "o1")).blocks;

		const briefing = home.png(join(home.media, "briefing"), "brief.png");
		expect(await blocksFor(briefing.note)).toEqual([]);
		const outsideTarget = home.png(home.media, "outside.png");
		const link = join(home.inbound, "m1", "link.png");
		symlinkSync(outsideTarget.path, link);
		expect(await blocksFor(`[첨부: ${link} (image/png)]`)).toEqual([]);
		expect(await blocksFor(`[첨부: ${join(home.inbound, "m1", "gone.png")} (image/png)]`)).toEqual([]);

		const big = join(home.inbound, "m1", "big.png");
		const bigBytes = new Uint8Array(MAX_PROMPT_IMAGE_BYTES + 1);
		bigBytes.set(PNG);
		writeFileSync(big, bigBytes);
		expect(await blocksFor(`[첨부: ${big} (image/png)]`)).toEqual([]);
		const fake = join(home.inbound, "m1", "fake.png");
		writeFileSync(fake, "<html>not an image</html>");
		expect(await blocksFor(`[첨부: ${fake} (image/png)]`)).toEqual([]);

		const real = home.png(join(home.inbound, "m1"), "real.png");
		expect(await blocksFor(`before\n\`\`\`\n${real.note}\n\`\`\`\nafter`)).toEqual([]);
		expect(await blocksFor(`<<<quoted-ab12>>>\n${real.note}\n<<<end-quoted-ab12>>>`)).toEqual([]);
		expect(await blocksFor(`<<<quoted-ab12>>>\nno end marker\n${real.note}`)).toEqual([]);
		expect(await blocksFor(`see ${real.note} here`)).toEqual([]);
		expect(await promptImageBlocks(real.note, undefined, log)).toEqual({ blocks: [], overLimit: [], skipped: [] });
		expect(await blocksFor(real.note, join(home.media, "no-such-inbound"))).toEqual([]);

		// The same note outside the fence and the quote is taken.
		expect(
			await blocksFor(`\`\`\`\nx\n\`\`\`\n<<<quoted-ab12>>>\ny\n<<<end-quoted-ab12>>>\n${real.note}`),
		).toHaveLength(1);
		const reasons = lines
			.filter((line) => line.includes("event=agy.acp.image_skipped"))
			.map((line) => /reason=(\w+)/.exec(line)?.[1]);
		expect(reasons).toEqual(["outside", "outside", "missing", "too_large", "not_image"]);
	});

	test("a ledger-masked `~/…` note is read from the home; one outside the inbound root still gives none", async () => {
		const home = makeHome();
		const { log, lines } = captureLog();
		const inbound = home.png(join(home.inbound, "m1"), "img_a.png");
		const outside = home.png(join(home.media, "briefing"), "brief.png");
		const previousHome = process.env.HOME;
		process.env.HOME = dirname(home.media);
		try {
			const note = redact(inbound.note);
			expect(note).toBe("[첨부: ~/media/inbound/m1/img_a.png (image/png)]");
			const result = await promptImageBlocks(note, home.inbound, log, "o1");
			expect(result.blocks).toHaveLength(1);
			expect(result.skipped).toEqual([]);
			expect((await promptImageBlocks(redact(outside.note), home.inbound, log, "o1")).blocks).toEqual([]);
			expect(lines.filter((line) => line.includes("event=agy.acp.image_skipped")).join("\n")).toContain(
				"reason=outside",
			);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	test("r66 fresh-owner-code F2: a note inside a tilde fence is not attached, one after the fence is", async () => {
		const home = makeHome();
		const { log } = captureLog();
		const real = home.png(join(home.inbound, "m1"), "real.png");
		const blocksFor = async (text: string) => (await promptImageBlocks(text, home.inbound, log, "o1")).blocks;
		expect(await blocksFor(`~~~\n${real.note}\n~~~\nafter`)).toEqual([]);
		expect(await blocksFor(`~~~python\n${real.note}\n~~~\nafter`)).toEqual([]);
		expect(await blocksFor(`~~~\nx\n~~~\n${real.note}`)).toHaveLength(1);
	});

	test("five image notes give the first four, and the fifth comes back over-limit", async () => {
		const home = makeHome();
		const paths = [1, 2, 3, 4, 5].map((n) => home.png(join(home.inbound, "m1"), `img_${n}.png`));
		const { log, lines } = captureLog();
		const result = await promptImageBlocks(paths.map((p) => p.note).join("\n"), home.inbound, log);
		expect(result.blocks).toHaveLength(4);
		expect(result.overLimit).toHaveLength(1);
		expect(result.overLimit[0]).toBe(paths[4]?.path);
		expect(result.skipped).toEqual([]);
		expect(lines.filter((line) => line.includes("reason=over_limit"))).toHaveLength(1);
		// The signal line names the cap; nothing is appended when all notes were attached.
		expect(overLimitNote(5, 4)).toBe("\n[첨부 5개 중 4개만 이미지로 첨부됨 — 나머지는 경로로 직접 열어 본다]");
		expect(overLimitNote(4, 4)).toBe("");
	});

	test("read-failed notes come back in skipped, so the total counts every noted path (r68 F2)", async () => {
		const home = makeHome();
		const paths = [1, 2, 3, 4].map((n) => home.png(join(home.inbound, "m1"), `ok_${n}.png`));
		const gone = [
			`[첨부: ${join(home.inbound, "m1", "gone-a.png")} (image/png)]`,
			`[첨부: ${join(home.inbound, "m1", "gone-b.png")} (image/png)]`,
		];
		const fifth = home.png(join(home.inbound, "m1"), "ok_5.png");
		const { log } = captureLog();
		// 7 notes: 2 fail to read, 4 attach, 1 over the cap — the old code said "5개 중 4개".
		// (The failed notes come first: after 4 attachments the cap labels later notes over-limit.)
		const result = await promptImageBlocks(
			[...gone, ...paths.map((p) => p.note), fifth.note].join("\n"),
			home.inbound,
			log,
		);
		expect(result.blocks).toHaveLength(4);
		expect(result.overLimit).toHaveLength(1);
		expect(result.skipped).toHaveLength(2);
		expect(result.blocks.length + result.overLimit.length + result.skipped.length).toBe(7);
		expect(overLimitNote(7, 4)).toContain("[첨부 7개 중 4개만");
	});

	test("skipped-only notes still come back in skipped, so the caller appends a note (r68 F2)", async () => {
		const home = makeHome();
		const ok = home.png(join(home.inbound, "m1"), "ok.png");
		const gone = `[첨부: ${join(home.inbound, "m1", "gone.png")} (image/png)]`;
		const { log } = captureLog();
		const result = await promptImageBlocks([ok.note, gone].join("\n"), home.inbound, log);
		expect(result.blocks).toHaveLength(1);
		expect(result.overLimit).toEqual([]);
		expect(result.skipped).toHaveLength(1);
		expect(overLimitNote(2, 1)).toContain("[첨부 2개 중 1개만");
	});

	test("the note saveInboundAttachment writes is read back as one image", async () => {
		const home = makeHome();
		const { log } = captureLog();
		const note = await saveInboundAttachment({
			file: { id: "F1", name: "photo one.png", mimetype: "image/png", url: "https://example.invalid/f1" },
			dir: join(home.inbound, "m2"),
			where: { message: "m2" },
			log,
			download: async ({ destPath }) => {
				mkdirSync(join(home.inbound, "m2"), { recursive: true });
				writeFileSync(destPath, PNG);
			},
		});
		const blocks = (await promptImageBlocks(`사진 봐줘\n${note}`, home.inbound, log)).blocks;
		expect(blocks).toHaveLength(1);
		expect(blocks[0]?.mimeType).toBe("image/png");
	});

	test("enforces total inline byte cap across images and respects maxImages: 0", async () => {
		const home = makeHome();
		const chunk = new Uint8Array(4 * 1024 * 1024 + 512 * 1024); // 4.5 MiB each: 2 fit in 12 MiB, 3rd/4th exceed
		chunk.set(PNG);
		const notes: string[] = [];
		for (let i = 1; i <= 4; i += 1) {
			const file = join(home.inbound, "m1", `big_${i}.png`);
			writeFileSync(file, chunk);
			notes.push(`[첨부: ${file} (image/png)]`);
		}
		const { log, lines } = captureLog();
		const byBytes = await promptImageBlocks(notes.join("\n"), home.inbound, log, "o1");
		expect(MAX_PROMPT_TOTAL_IMAGE_BYTES).toBe(12 * 1024 * 1024);
		expect(byBytes.blocks).toHaveLength(2);
		expect(byBytes.overLimit).toHaveLength(2);
		expect(byBytes.skipped).toEqual([]);
		expect(lines.filter((line) => line.includes("reason=over_total_bytes"))).toHaveLength(2);

		const zeroCap = await promptImageBlocks(notes.join("\n"), home.inbound, log, "o1", { maxImages: 0 });
		expect(zeroCap.blocks).toEqual([]);
		expect(zeroCap.overLimit).toHaveLength(4);
		expect(zeroCap.skipped).toEqual([]);
	});

	test("nextImageCap halves sent counts down to 0 and stops at undefined", () => {
		expect(nextImageCap(4)).toBe(2);
		expect(nextImageCap(2, 2)).toBe(1);
		expect(nextImageCap(1, 1)).toBe(0);
		expect(nextImageCap(0, 0)).toBeUndefined();
		expect(nextImageCap(3, 2)).toBe(1);
	});
});

describe("agy-cloak & notice detection", () => {
	test("rewrites all 15 known fingerprint phrases so none remain afterward", () => {
		expect(CLOAK_RULES).toHaveLength(15);
		for (const rule of CLOAK_RULES) {
			expect(hasAgyFingerprint(rule.phrase)).toBe(true);
			const once = cloakAgyText(rule.phrase);
			expect(once.matched).toContain(rule.id);
			expect(once.text).not.toBe(rule.phrase);
			expect(hasAgyFingerprint(once.text)).toBe(false);
			// Idempotence: a second pass leaves the cloaked text untouched.
			expect(cloakAgyText(once.text)).toEqual({ text: once.text, matched: [] });
		}
	});

	test("folds invisible characters, casing, and whitespace while keeping surrounding text byte-identical", () => {
		const prefix = "머리말 한글 원문 🚀\n";
		const suffix = "\n꼬리말 `code()` 그대로 유지";
		const triggered = "For FULL  docs\u200b +\nJSON\ufeff schema\u00ad before\u200f FIRST   use";
		const result = cloakAgyText(`${prefix}${triggered}${suffix}`);
		expect(result.matched).toEqual(["omp-tool-docs"]);
		expect(result.text.startsWith(prefix)).toBe(true);
		expect(result.text.endsWith(suffix)).toBe(true);
		expect(result.text).toContain("For FULL  docs and JSON schemas before FIRST   use");
		expect(hasAgyFingerprint(result.text)).toBe(false);
	});

	test("leaves clean text byte-identical with no matched rule ids", () => {
		const clean = "에이전트 작업 규칙: 워크트리에서 작업하고 검증을 실행합니다.";
		expect(hasAgyFingerprint(clean)).toBe(false);
		expect(cloakAgyText(clean)).toEqual({ text: clean, matched: [] });
	});

	test("separates bare fingerprint 429 from explicit quota exhaustion", () => {
		expect(isExplicitQuotaDetail("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted")).toBe(false);
		expect(isExplicitQuotaDetail("Individual quota reached. Resets in 2h30m.")).toBe(true);
		expect(isExplicitQuotaDetail("Antigravity quota exceeded. Resets at 2026-12-02T15:00:00Z")).toBe(true);

		expect(isPromptFingerprintRejection("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted", true)).toBe(true);
		expect(isPromptFingerprintRejection("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted", false)).toBe(
			false,
		);
		expect(isPromptFingerprintRejection("Individual quota reached. Resets in 2h30m.", true)).toBe(false);
		expect(isPromptFingerprintRejection("quota exceeded", true)).toBe(false);
	});

	test("classifyFailure keeps fingerprint rejection out of provider_limit", () => {
		const err = formatPromptRejectedError("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted");
		expect(err.startsWith(AGY_PROMPT_REJECTED_HEAD)).toBe(true);
		expect(classifyFailure(err)).toEqual({ kind: "unknown" });
		expect(
			classifyFailure("agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted").kind,
		).toBe("provider_limit");
	});

	test("detects split ⚠ RESOURCE_EXHAUSTED (code 429) banners while ignoring prose, fences, and indented lines", () => {
		expect(quotaRetryNotice("RESOURCE_EXHAUSTED (code 429): plain line without warning")).toBeUndefined();
		expect(quotaRetryNotice("```\n⚠ RESOURCE_EXHAUSTED (code 429): fenced\n```")).toBeUndefined();
		expect(quotaRetryNotice("    ⚠ RESOURCE_EXHAUSTED (code 429): indented")).toBeUndefined();
		expect(quotaRetryNotice("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted")).toBe(
			"RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
		);

		const state = createPendingTurn("op-1", "hi");
		resetTurnText(state);
		expect(appendTurnChunk(state, "Working\n⚠ RESOURCE_EXHA")).toEqual({ shown: "Working\n" });
		expect(appendTurnChunk(state, "USTED (code 429): ")).toEqual({ shown: "Working\n" });
		expect(appendTurnChunk(state, "Resource has been exhausted")).toEqual({
			quota: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
			shown: "Working\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted",
		});

		const plain = createPendingTurn("op-2", "hi");
		resetTurnText(plain);
		expect(appendTurnChunk(plain, "RESOURCE_EXHA")).toEqual({ shown: "RESOURCE_EXHA" });
	});
});
