import { describe, expect, test } from "bun:test";
import { redactHistoricalAttachments } from "../src/channel/attachment-scope";
import { coldResumeContextBlock } from "../src/core/mailbox-cold-resume";
import { buildRecallBlock } from "../src/core/recall";

const NOTE_LINE = "[첨부: /home/dev/.jabbu/media/inbound/1_2/doc_report.txt (text/plain)]";

describe("redactHistoricalAttachments", () => {
	test("a disk-path note keeps the name and mime, drops the handle, and says it is past material", () => {
		expect(redactHistoricalAttachments(`자료 봐줘\n${NOTE_LINE}`)).toBe(
			"자료 봐줘\n[과거 첨부: doc_report.txt (text/plain) — 현재 메시지 첨부 아님]",
		);
	});

	test("a CDN URL note loses its query and fragment, keeping the file name", () => {
		const out = redactHistoricalAttachments(
			"[첨부: https://cdn.discordapp.com/attachments/11/22/사진.png?ex=abc&is=def&hm=123 (image/png)]",
		);
		expect(out).toBe("[과거 첨부: 사진.png (image/png) — 현재 메시지 첨부 아님]");
	});

	test("a note without a mime keeps the name only", () => {
		expect(redactHistoricalAttachments("[첨부: /home/dev/x/메모.md]")).toBe(
			"[과거 첨부: 메모.md — 현재 메시지 첨부 아님]",
		);
	});

	test("parens inside a handle do not fool the mime tail", () => {
		expect(redactHistoricalAttachments("[첨부: /p/a (1).txt (text/plain)]")).toBe(
			"[과거 첨부: a (1).txt (text/plain) — 현재 메시지 첨부 아님]",
		);
	});

	test("every note in a body is redone", () => {
		const out = redactHistoricalAttachments("a\n[첨부: /p/one.txt (text/plain)]\nb\n[첨부: https://cdn/x/two.png]\nc");
		expect(out).not.toContain("/p/");
		expect(out).not.toContain("https://");
		expect(out.match(/\[과거 첨부:/g)?.length).toBe(2);
	});

	test("text without attachment notes is byte-identical, failure notices included", () => {
		const body = "본문만 있다\n[첨부 실패: 사진.png — url 없음]\n<<<quoted-abc123>>>\n인용글";
		expect(redactHistoricalAttachments(body)).toBe(body);
	});

	test("running twice changes nothing", () => {
		const once = redactHistoricalAttachments(`a\n${NOTE_LINE}\n[첨부: https://cdn/x/t.png?e=1]`);
		expect(redactHistoricalAttachments(once)).toBe(once);
	});
});

describe("replay paths wash past attachment handles", () => {
	test("a recall block carries the file name and the past marker, not the disk path", () => {
		const result = buildRecallBlock({
			text: "저번에 report 파일 준 거 봐줘",
			candidates: () => [
				{
					kind: "inbound",
					originKey: "discord/ch/1/t/2",
					threadRef: "1:2",
					createdAt: Date.UTC(2026, 11, 1, 9, 0),
					text: `report 파일 분석해줘\n${NOTE_LINE}`,
					opRef: null,
				},
			],
			freshSession: false,
			channel: "1",
			timezone: "Asia/Seoul",
		});
		if (result.block === null) throw new Error("expected a recall block");
		expect(result.block).toContain("doc_report.txt");
		expect(result.block).toContain("과거 첨부");
		expect(result.block).not.toContain("/home/dev");
		expect(result.block).not.toContain("[첨부: ");
	});

	test("a cold-resume exchange block carries the file name and the past marker, not the disk path", () => {
		const store = {
			listOriginExchanges: () => [{ question: `질문\n${NOTE_LINE}`, answer: "답", askedAt: 1_000, answeredAt: 2_000 }],
		};
		const block = coldResumeContextBlock(
			{ store, originKey: "discord:chan:1" } as never,
			{ id: 1 } as never,
			{ previousEpoch: 1, previousFile: undefined } as never,
		);
		if (block === null) throw new Error("expected a block");
		expect(block).toContain("doc_report.txt");
		expect(block).toContain("과거 첨부");
		expect(block).not.toContain("/home/dev");
		expect(block).not.toContain("[첨부: ");
	});
});
