// 승인 재요청(`다시 요청`)에 인용하는 승인 요약 첫 줄의 200자 컷이 이모지(서로게이트 쌍) 중간을 끊으면
// 고아 서로게이트가 정규화 과정에서 U+FFFD(�)가 되어 인바운드 행(프롬프트로 이어짐)에 남는다. 컷은 이모지를 통째로 버려야 한다.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ApprovalRetryHarness } from "./helpers/approval-retry";
import { OWNER_DM } from "./helpers/bot-home";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

let h: ApprovalRetryHarness;

beforeEach(async () => {
	h = await ApprovalRetryHarness.start({ prefix: "jabbu-approval-retry-emoji-" });
});

afterEach(() => h.stop());

test("다시 요청 인용 컷은 이모지를 통째로 버린다(200자 경계)", async () => {
	const { canonicalTs, mirrorTs } = await h.seed({ summary: `${"가".repeat(199)}😀\n자세히` });
	await h.retry(canonicalTs, { channel: OWNER_DM, ts: mirrorTs });
	const rows = h.daemon.store.listInbound().filter((row) => row.textRef.startsWith("다시 요청: "));
	expect(rows).toHaveLength(1);
	const quoted = rows[0]?.textRef.split("\n")[0] ?? "";
	expect(quoted).toBe(`다시 요청: ${"가".repeat(199)}`);
	expect(quoted).not.toContain("\uFFFD");
	expect(LONE.test(quoted)).toBe(false);
});

test("짧은 요약은 그대로 인용된다", async () => {
	const { canonicalTs, mirrorTs } = await h.seed({ summary: "짧은 요약 😀\n자세히" });
	await h.retry(canonicalTs, { channel: OWNER_DM, ts: mirrorTs });
	const rows = h.daemon.store.listInbound().filter((row) => row.textRef.startsWith("다시 요청: "));
	expect(rows).toHaveLength(1);
	expect(rows[0]?.textRef.split("\n")[0]).toBe("다시 요청: 짧은 요약 😀");
});
