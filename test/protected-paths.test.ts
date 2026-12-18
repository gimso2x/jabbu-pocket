import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COVERED, LAND_COVERED } from "../scripts/tla-covered";
import { pathRiskFloor, raisedLaneRisk } from "../src/lanes/protected-paths";
import { applyRiskFloor } from "../src/lanes/risk-floor";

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

	test("every source file that creates a jabbu.db table is a protected schema file (§4)", () => {
		// slo.db is a separate, rebuildable file (src/ops/slo-store.ts): the jabbu.db schema version (I6) does not cover it.
		const sloStore = "src/ops/slo-store.ts";
		const creators = [...new Bun.Glob("src/**/*.ts").scanSync(ROOT)]
			.filter((path) => path !== sloStore && readFileSync(join(ROOT, path), "utf8").includes("CREATE TABLE"))
			.sort();
		expect(creators.length).toBeGreaterThan(0);
		expect(creators.filter((path) => pathRiskFloor([path]).floor === "L0")).toEqual([]);
	});
});

describe("raisedLaneRisk", () => {
	test("raise only above the lane's risk (an unrated lane at its default)", () => {
		expect(raisedLaneRisk("L1", "L3", ["src/redact.ts"])).toEqual({ risk: "L3", riskRaisedBy: ["src/redact.ts"] });
		expect(raisedLaneRisk(undefined, "L3", ["src/redact.ts"])).toBeUndefined();
		expect(raisedLaneRisk("L4", "L3", ["src/release/leak-check.ts"])).toBeUndefined();
	});
});

describe("applyRiskFloor", () => {
	test("raises with a note, never lowers", () => {
		expect(applyRiskFloor("L1", ["결제 수정", "마이그레이션 추가"])).toEqual({
			risk: "L3",
			note: "위험등급을 L1→L3으로 올렸습니다(키워드: 결제, 마이그레이션).",
		});
		expect(applyRiskFloor("L4", ["결제"])).toEqual({ risk: "L4" });
		expect(applyRiskFloor("L3", ["결제"])).toEqual({ risk: "L3" });
		expect(applyRiskFloor("L2", ["오타"])).toEqual({ risk: "L2" });
	});
});

describe("CI and agent metadata protected paths", () => {
	test("CI workflows and agent metadata paths stay in L3", () => {
		const metadataPaths = [
			".github/workflows/ci.yml",
			".husky/pre-commit",
			".omp/agent/config.yml",
			".claude/settings.json",
			".codex/config.toml",
			".agents/skills/x/SKILL.md",
			".gitmodules",
			"AGENTS.md",
			"sub/AGENTS.md",
			"GEMINI.md",
			"sub/GEMINI.md",
			"CLAUDE.md",
			"nested/dir/CLAUDE.md",
		];
		for (const file of metadataPaths) {
			expect(pathRiskFloor([file])).toEqual({ floor: "L3", hits: [file] });
		}
		expect(pathRiskFloor([".github/ISSUE_TEMPLATE/bug.md"])).toEqual({ floor: "L0", hits: [] });
	});
});
