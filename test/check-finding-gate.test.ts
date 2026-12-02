import { describe, expect, test } from "bun:test";
import { checkFindingGate, type FindingGateInput, isFindingPr } from "../scripts/check-finding-gate";

const classes = {
	"discord-chunk-boundary": { title: "분할", count: 2, examples: [1, 2] },
	"fresh-kind": { title: "새", count: 1, examples: [3] },
};
const FINDING = "fix(discord): keep links whole (r38 F3)";

function run(over: Partial<FindingGateInput>): string[] {
	return checkFindingGate({
		title: FINDING,
		body: "",
		changedFiles: [],
		classes,
		importsFastCheck: () => false,
		...over,
	});
}

describe("isFindingPr", () => {
	test("recognizes rNN Fk and rNN word Fk, not ordinary titles", () => {
		expect(isFindingPr("fix(discord): x (r38 F3) (#922)")).toBe(true);
		expect(isFindingPr("fix(discord): x (r24 channel F4) (#592)")).toBe(true);
		expect(isFindingPr("feat(ci): add a gate (#1)")).toBe(false);
		expect(isFindingPr("fix: handle r2 F1 edge")).toBe(false);
	});
});

describe("checkFindingGate", () => {
	test("a non-finding PR passes without a Gate line", () => {
		expect(run({ title: "feat(ci): add a gate (#1)" })).toEqual([]);
	});

	test("a finding PR without a Gate line fails", () => {
		expect(run({ body: "설명만" })[0]).toContain("Gate: 줄이 없습니다");
	});

	test("a declared gate needs a matching changed path", () => {
		expect(run({ body: "Gate: test", changedFiles: ["src/a.ts"] })[0]).toContain("`test/**/*.test.ts`");
		expect(run({ body: "Gate: test", changedFiles: ["src/a.ts", "test/a.test.ts"] })).toEqual([]);
		expect(run({ body: "Gate: lint", changedFiles: ["src/dev/finding-classes.json"] })).toHaveLength(1);
		expect(run({ body: "Gate: lint, tla", changedFiles: ["biome.json", "spec/tla/mailbox/m.tla"] })).toEqual([]);
		expect(run({ body: "Gate: tla", changedFiles: ["biome.json"] })).toHaveLength(1);
	});

	test("property accepts *.prop.test.ts or a test file importing fast-check, not a plain test", () => {
		expect(run({ body: "Gate: property", changedFiles: ["test/x.test.ts"] })).toHaveLength(1);
		expect(run({ body: "Gate: property", changedFiles: ["test/x.prop.test.ts"] })).toEqual([]);
		expect(
			run({
				body: "Gate: property",
				changedFiles: ["test/x.test.ts"],
				importsFastCheck: (f) => f === "test/x.test.ts",
			}),
		).toEqual([]);
	});

	test("an unknown gate name fails", () => {
		expect(run({ body: "Gate: vibes", changedFiles: ["test/a.test.ts"] })[0]).toContain("vibes");
	});

	test("the third occurrence of a class fails with test only, passes with property or lint", () => {
		const body = (gate: string) => `Gate: ${gate}\nClass: discord-chunk-boundary`;
		const files = ["test/a.test.ts", "test/a.prop.test.ts", "src/dev/check-x.ts"];
		expect(run({ body: body("test"), changedFiles: files })[0]).toContain("3회째");
		expect(run({ body: body("test, property"), changedFiles: files })).toEqual([]);
		expect(run({ body: body("test, lint"), changedFiles: files })).toEqual([]);
	});

	test("a class recorded fewer than twice, or an unknown class, still passes with test", () => {
		expect(run({ body: "Gate: test\nClass: fresh-kind", changedFiles: ["test/a.test.ts"] })).toEqual([]);
		expect(run({ body: "Gate: test\nClass: brand-new", changedFiles: ["test/a.test.ts"] })).toEqual([]);
	});
});
