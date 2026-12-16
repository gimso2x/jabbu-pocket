import { describe, expect, test } from "bun:test";
import { QUOTED_HEADER } from "../src/core/normalize";
import { buildRecallBlock } from "../src/core/recall";
import { byteLength } from "../src/redact";
import { INJECTION_WARNING_HEAD } from "../src/safety/injection";
import type { RecallCandidate } from "../src/store/db-rows";

const FENCE = "0123456789abcdef";
const scaffolded = (body: string): string =>
	[INJECTION_WARNING_HEAD, QUOTED_HEADER, `<<<quoted-${FENCE}>>>`, body, `<<<end-quoted-${FENCE}>>>`].join("\n");

const mk = (text: string, createdAt: number): RecallCandidate => ({
	kind: "inbound",
	originKey: "discord/ch/300000000000000001",
	threadRef: "300000000000000001:1001",
	createdAt,
	text,
	opRef: null,
});

const recall = (text: string, candidates: RecallCandidate[]) =>
	buildRecallBlock({
		timezone: "Asia/Seoul",
		text,
		candidates: () => candidates,
		freshSession: false,
		channel: "300000000000000001",
	});

describe("recall line scaffolding", () => {
	test("a forwarded row shows its quoted body, not the warning, header or fence markers", () => {
		const result = recall("저번에 말한 배포 스크립트 뭐였지", [
			mk(scaffolded("배포 스크립트는 always-blue 방식으로 돌린다"), 1),
		]);
		expect(result.hits).toBe(1);
		const line = (result.block ?? "").split("\n").find((l) => l.startsWith("- ")) ?? "";
		expect(line).toContain("배포 스크립트는 always-blue 방식으로 돌린다");
		expect(line).not.toContain("⚠️");
		expect(line).not.toContain("[인용·전달된 자료]");
		expect(line).not.toContain("<<<quoted-");
		expect(line).not.toContain("<<<end-quoted-");
	});

	test("a scaffold-only row next to a normal row does not break line building", () => {
		const result = recall("저번에 말한 배포 스크립트 뭐였지", [
			mk(scaffolded(""), 1),
			mk("배포 스크립트 경로는 /opt/x", 2),
		]);
		expect(result.hits).toBe(1);
		expect(result.block).toContain("배포 스크립트 경로는 /opt/x");
	});

	test("a long quoted body is still cut to the item ceiling and the block ceiling holds", () => {
		const long = `배포 스크립트 ${"가".repeat(500)}`;
		const result = recall("저번에 말한 배포 스크립트 뭐였지", [
			mk(scaffolded(long), 1),
			mk(scaffolded(long), 2),
			mk(scaffolded(long), 3),
		]);
		const lines = (result.block ?? "").split("\n").filter((l) => l.startsWith("- "));
		expect(lines.length).toBeGreaterThan(0);
		for (const l of lines) {
			expect(l).not.toContain("<<<quoted-");
			expect(byteLength(l.split("): ")[1] ?? "")).toBeLessThanOrEqual(280);
		}
		expect(byteLength(result.block ?? "")).toBeLessThanOrEqual(1200);
	});
});
