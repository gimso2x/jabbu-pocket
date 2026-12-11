// 레인 축이 보여 주는 텍스트의 글자 수 컷이 이모지(서로게이트 쌍) 중간을 끊지 않아야 한다: PR 제목(`gh pr create
// --title` 인자), 오너 무응답 추천안(스레드 공지·레인 프롬프트), QA 발견(알림 카드 인용) 모두 고아 서로게이트가
// 그대로 Discord·GitHub로 나가면 전송이 깨진다.
import { expect, test } from "bun:test";
import { ownerQuestionOf } from "../src/lanes/owner-silence";
import { parseExternalPrInput } from "../src/lanes/pr";
import { parseQaVerdict } from "../src/lanes/qa";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("externalPr.title 컷은 이모지를 통째로 버린다(TITLE_MAX 경계)", () => {
	const parsed = parseExternalPrInput({ title: `${"제".repeat(199)}😀 부가 설명` });
	expect(parsed.ok).toBe(true);
	if (parsed.ok !== true) return;
	const title = parsed.value?.title ?? "";
	expect(title.length).toBe(199);
	expect(LONE.test(title)).toBe(false);
});

test("externalPr.title이 짧으면 그대로다", () => {
	const parsed = parseExternalPrInput({ title: "짧은 제목 😀" });
	expect(parsed.ok).toBe(true);
	if (parsed.ok !== true) return;
	expect(parsed.value?.title).toBe("짧은 제목 😀");
});

test("오너 무응답 추천안 컷은 이모지를 통째로 버린다(MAX_MILESTONE_CHARS 경계)", () => {
	const question = ownerQuestionOf(
		{ needsOwner: true, reversible: true, recommend: `${"가".repeat(299)}😀 나머지` },
		0,
	);
	expect(question).toBeDefined();
	expect(question?.recommend.length).toBe(299);
	expect(LONE.test(question?.recommend ?? "")).toBe(false);
});

test("QA 발견 컷은 이모지를 통째로 버린다(FINDING_CHARS 경계)", () => {
	const output = `앞줄\n${JSON.stringify({ verdict: "FAIL", findings: [`${"발".repeat(199)}😀 뒷부분`] })}`;
	const parsed = parseQaVerdict(output);
	expect("reason" in parsed).toBe(false);
	if ("reason" in parsed) return;
	expect(parsed.findings[0]?.length).toBe(199);
	expect(LONE.test(parsed.findings[0] ?? "")).toBe(false);
});

test("QA 발견이 짧으면 그대로다", () => {
	const parsed = parseQaVerdict(JSON.stringify({ verdict: "PASS", findings: ["테스트 통과 ✅"] }));
	expect("reason" in parsed).toBe(false);
	if ("reason" in parsed) return;
	expect(parsed.findings).toEqual(["테스트 통과 ✅"]);
});
