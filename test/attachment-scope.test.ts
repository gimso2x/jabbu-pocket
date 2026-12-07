import { describe, expect, test } from "bun:test";
import { HISTORICAL_ATTACHMENT_MARK, redactHistoricalAttachments } from "../src/channel/attachment-scope";
import { coldResumeContextBlock } from "../src/core/mailbox-cold-resume";
import { buildRecallBlock } from "../src/core/recall";
import type { RecallCandidate } from "../src/store/db-rows";

const washed = (name: string, mime?: string): string =>
	`[첨부: ${[name, mime === undefined ? "" : `(${mime})`].filter((part) => part !== "").join(" ")} - ${HISTORICAL_ATTACHMENT_MARK}]`;

describe("redactHistoricalAttachments", () => {
	test("a disk path loses its directory and keeps the file name and mime", () => {
		const text = "자료 봐줘\n[첨부: /home/dev/.jabbu/media/inbound/1_2/doc_report.txt (text/plain)]";
		const out = redactHistoricalAttachments(text);
		expect(out).toBe(`자료 봐줘\n${washed("doc_report.txt", "text/plain")}`);
		expect(out).not.toContain("/home/dev");
		expect(out).not.toContain("inbound/1_2");
	});

	test("a URL handle loses scheme, host and query", () => {
		const out = redactHistoricalAttachments(
			"[첨부: https://cdn.discordapp.com/attachments/1/2/report.pdf?ex=68&is=69 (application/pdf)]",
		);
		expect(out).toBe(washed("report.pdf", "application/pdf"));
		expect(out).not.toContain("http");
		expect(out).not.toContain("cdn.discordapp.com");
		expect(out).not.toContain("ex=68");
	});

	test("every note of a message is washed, whether it has a mime or not", () => {
		const out = redactHistoricalAttachments("두 개\n[첨부: /a/one.png (image/png)]\n[첨부: C:\\temp\\two.zip]");
		expect(out).toBe(`두 개\n${washed("one.png", "image/png")}\n${washed("two.zip")}`);
	});

	test("washing is idempotent", () => {
		const once = redactHistoricalAttachments("봐줘 [첨부: /a/b/note.md (text/markdown)]");
		expect(redactHistoricalAttachments(once)).toBe(once);
		const twice = redactHistoricalAttachments(once);
		expect(redactHistoricalAttachments(twice)).toBe(twice);
	});

	test("text without an attachment note is returned as is", () => {
		for (const text of [
			"",
			"그냥 대화",
			"경로는 /home/dev/.jabbu/media/inbound/1_2/doc_report.txt 이야",
			"[첨부 실패: huge.png - too_large]",
			"[첨부 생략: 2개 - 메시지당 최대 3개]",
			"[첨부: ]",
		]) {
			expect(redactHistoricalAttachments(text)).toBe(text);
		}
	});
});

describe("recall and cold resume inject washed handles (UP-02 AC-2)", () => {
	test("a recall item carries the file name and mark, never the persisted path", () => {
		const path = "/home/dev/.jabbu/media/inbound/1_2/doc_report.txt";
		const candidate: RecallCandidate = {
			kind: "inbound",
			originKey: "discord/ch/300000000000000001/t/1000001",
			threadRef: "300000000000000001:1000001",
			createdAt: Date.UTC(2026, 10, 1),
			text: `자료 봐줘\n[첨부: ${path} (text/plain)]`,
			opRef: null,
		};
		const result = buildRecallBlock({
			timezone: "Asia/Seoul",
			text: "저번에 자료 봐줘",
			candidates: () => [candidate],
			freshSession: false,
			channel: "300000000000000001",
		});
		expect(result.trigger).toBe("past");
		expect(result.block).toContain("doc_report.txt (text/plain)");
		expect(result.block).toContain(HISTORICAL_ATTACHMENT_MARK);
		expect(result.block).not.toContain("/home/dev");
	});

	test("the cold-resume block washes the previous epoch's question and answer", () => {
		const path = "/home/dev/.jabbu/media/inbound/1_2/plan.pdf";
		const store = {
			listOriginExchanges: () => [
				{
					question: `이 파일 봐줘 [첨부: ${path} (application/pdf)]`,
					answer: `읽었어 [첨부: ${path} (application/pdf)]`,
					askedAt: 1_000,
					answeredAt: 2_000,
				},
			],
		};
		const block = coldResumeContextBlock(
			{ store, originKey: "discord:chan:1" } as never,
			{ id: 1 } as never,
			{ previousEpoch: 1, previousFile: undefined } as never,
		);
		if (block === null) throw new Error("expected a block");
		expect(block).toContain(washed("plan.pdf", "application/pdf"));
		expect(block).not.toContain("/home/dev");
	});
});
