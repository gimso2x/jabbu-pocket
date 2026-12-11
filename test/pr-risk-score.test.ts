import { describe, expect, test } from "bun:test";
import { parseNumstat, renderRiskMarkdown, scorePrRisk } from "../scripts/pr-risk-score";

describe("pr-risk-score", () => {
	test("docs and test only changes score low (green)", () => {
		const res = scorePrRisk([
			{ path: "README.md", additions: 10, deletions: 2 },
			{ path: "test/foo.test.ts", additions: 25, deletions: 0 },
		]);
		expect(res.grade).toBe("low");
		expect(res.score).toBe(8);
		expect(res.pathFloor).toBe("L0");
	});

	test("regular src change scores medium (orange) and adds churn/file penalties", () => {
		const files = Array.from({ length: 11 }, (_, i) => ({ path: `src/cli/f${i}.ts`, additions: 20, deletions: 0 }));
		const res = scorePrRisk(files);
		expect(res.grade).toBe("medium");
		expect(res.score).toBe(54);
	});

	test("protected path (L4/L3) or workflow scores high (red)", () => {
		const l4 = scorePrRisk([{ path: "src/release/leak-check.ts", additions: 5, deletions: 1 }]);
		expect(l4.grade).toBe("high");
		expect(l4.pathFloor).toBe("L4");
		expect(l4.score).toBe(72);

		const wf = scorePrRisk([{ path: ".github/workflows/ci.yml", additions: 4, deletions: 1 }]);
		expect(wf.grade).toBe("high");
		expect(wf.pathFloor).toBe("L0");
	});

	test("parseNumstat handles text and binary entries and renderRiskMarkdown includes signal", () => {
		const nul = String.fromCharCode(0);
		const parsed = parseNumstat(`12	3	src/a.ts${nul}-	-	assets/logo.png${nul}`);
		expect(parsed).toEqual([
			{ path: "src/a.ts", additions: 12, deletions: 3, binary: false },
			{ path: "assets/logo.png", additions: 0, deletions: 0, binary: true },
		]);
		const res = scorePrRisk(parsed);
		expect(res.score).toBe(56);
		expect(renderRiskMarkdown(res, "main", "HEAD")).toContain("🟠 MEDIUM");
	});
});
