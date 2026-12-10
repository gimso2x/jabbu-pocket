import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COVERED, LAND_COVERED } from "../scripts/tla-covered";
import { diffFiles, pathFloorBlockers, pathRiskFloor, raisedLaneRisk } from "../src/tasks/protected-paths";

const ROOT = join(import.meta.dir, "..");

describe("pathRiskFloor", () => {
	test("the strictest zone a file touches sets the floor and names its files", () => {
		expect(pathRiskFloor(["README.md", "src/lanes/card.ts"])).toEqual({ floor: "L0", hits: [] });
		expect(pathRiskFloor(["src/safety/approval.ts", "README.md"])).toEqual({
			floor: "L3",
			hits: ["src/safety/approval.ts"],
		});
		expect(pathRiskFloor(["src/core/mailbox-park.ts", "src/release/leak-check.ts"])).toEqual({
			floor: "L4",
			hits: ["src/release/leak-check.ts"],
		});
	});

	test("every file the mailbox and landing TLA+ models cover is protected, and every listed file exists", () => {
		for (const path of [...COVERED, ...LAND_COVERED]) expect(pathRiskFloor([path]).floor).not.toBe("L0");
		const listed = ["src/release/leak-check.ts", "src/store/schema-version.ts", "src/redact.ts"];
		for (const path of listed) expect(existsSync(join(ROOT, path))).toBe(true);
	});
});

describe("diffFiles", () => {
	test("both sides of each `diff --git` header at a line start, once each (an added line is no header)", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"+diff --git a/added/line b/added/line",
			"diff --git a/old.ts b/src/safety/new.ts",
			"rename from old.ts",
		].join("\n");
		expect(diffFiles(diff)).toEqual(["src/a.ts", "old.ts", "src/safety/new.ts"]);
	});
});

describe("raisedLaneRisk and pathFloorBlockers", () => {
	test("raise only above the lane's risk (an unrated lane at its default)", () => {
		expect(raisedLaneRisk("L1", "L3", ["src/redact.ts"])).toEqual({ risk: "L3", riskRaisedBy: ["src/redact.ts"] });
		expect(raisedLaneRisk(undefined, "L3", ["src/redact.ts"])).toBeUndefined();
		expect(raisedLaneRisk("L4", "L3", ["src/release/leak-check.ts"])).toBeUndefined();
	});

	test("a task registered below its branch's floor is held; at it, not", () => {
		expect(pathFloorBlockers("L1", { floor: "L3", hits: ["src/redact.ts"] })).toEqual([
			"보호 구역 변경: 등록 위험 L1 < 경로 하한 L3 (src/redact.ts)",
		]);
		expect(pathFloorBlockers("L3", { floor: "L3", hits: ["src/redact.ts"] })).toEqual([]);
		expect(pathFloorBlockers("L0", undefined)).toEqual([]);
	});
});
