import { describe, expect, test } from "bun:test";
import { planLocations, planPathsIn } from "../src/lanes/plan-locations";

describe("the plans a lane brief names", () => {
	test("planPathsIn takes repository plan paths once, not other paths or a longer suffix", () => {
		expect(
			planPathsIn(
				"스펙 doc/plans/a-b.md 와 doc/plans/a-b.md, ../doc/plans/x.md, doc/plans/sub/y.md, doc/plans/c.md.bak, doc/plans/d.md.",
			),
		).toEqual(["doc/plans/a-b.md", "doc/plans/d.md"]);
	});

	test("planLocations points at the records repository, the first five plans only", () => {
		const brief = Array.from({ length: 6 }, (_, i) => `doc/plans/p${i}.md`).join(" ");
		const lines = planLocations(brief, "/records")
			.split("\n")
			.filter((line) => line.startsWith("- "));
		expect(lines).toHaveLength(5);
		expect(lines[0]).toBe("- doc/plans/p0.md → /records/doc/plans/p0.md (읽기 전용)");
	});

	test("without a plan or a records repository there is nothing to say", () => {
		expect(planLocations("doc/plans/a.md", undefined)).toBe("");
		expect(planLocations("계획 없음", "/records")).toBe("");
		expect(planLocations(undefined, "/records")).toBe("");
	});
});
