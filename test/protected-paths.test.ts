import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COVERED, LAND_COVERED } from "../scripts/tla-covered";
import {
	diffFiles,
	pathFloorBlockers,
	pathRiskFloor,
	raisedLaneRisk,
	scopeRiskFloor,
} from "../src/tasks/protected-paths";
import { applyRiskFloor, riskFloor } from "../src/tasks/risk-floor";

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

describe("riskFloor", () => {
	test("an L3 topic keyword sets L3 and is named", () => {
		expect(riskFloor(["결제 모듈 수정"])).toEqual({ floor: "L3", hits: ["결제"] });
		expect(riskFloor(["authenticate 흐름"]).floor).toBe("L3");
		expect(riskFloor(["OAuth callback"]).floor).toBe("L3");
		expect(riskFloor(["prod 배포 전 확인"]).floor).toBe("L3");
	});

	test("no keyword, an LLM token or a word containing one stays L0", () => {
		expect(riskFloor(["오타 수정"])).toEqual({ floor: "L0", hits: [] });
		expect(riskFloor(["컨텍스트 토큰 한도 조정"]).floor).toBe("L0");
		expect(riskFloor(["bug reproduction steps"]).floor).toBe("L0");
		expect(riskFloor(["author 표시 수정"]).floor).toBe("L0");
		expect(riskFloor(["authored by", "product list"]).floor).toBe("L0");
	});

	test("destructive topics set L4", () => {
		expect(riskFloor(["drop table users"]).floor).toBe("L4");
		expect(riskFloor(["force push to main"]).floor).toBe("L4");
		expect(riskFloor(["강제푸시 금지 해제"]).floor).toBe("L4");
		expect(riskFloor(["DROP TABLE", "결제"])).toEqual({ floor: "L4", hits: ["DROP TABLE", "결제"] });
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
		expect(pathFloorBlockers("L2", pathRiskFloor([".github/workflows/ci.yml"]))).toEqual([
			"보호 구역 변경: 등록 위험 L2 < 경로 하한 L3 (.github/workflows/ci.yml)",
		]);
		expect(pathRiskFloor([".github/ISSUE_TEMPLATE/bug.md"])).toEqual({ floor: "L0", hits: [] });
	});
});

describe("scopeRiskFloor", () => {
	test("raises root metadata files, dot-directories, and nested agent instruction paths to L3", () => {
		expect(scopeRiskFloor([".github/workflows/ci.yml"])).toEqual({
			floor: "L3",
			hits: [".github/workflows/ci.yml"],
		});
		expect(scopeRiskFloor([".github/"])).toEqual({ floor: "L3", hits: [".github/"] });
		expect(scopeRiskFloor([".omp/ 설정"])).toEqual({ floor: "L3", hits: [".omp/ 설정"] });
		expect(scopeRiskFloor([".gitmodules", "AGENTS.md", "GEMINI.md", "CLAUDE.md"])).toEqual({
			floor: "L3",
			hits: [".gitmodules", "AGENTS.md", "GEMINI.md", "CLAUDE.md"],
		});
		expect(scopeRiskFloor(["sub/AGENTS.md", "**/CLAUDE.md"])).toEqual({
			floor: "L3",
			hits: ["sub/AGENTS.md", "**/CLAUDE.md"],
		});
	});

	test("does not false-trigger on ordinary words or unrelated github/docs files", () => {
		expect(scopeRiskFloor(["README.md", "agents 설명 수정", "src/lanes/card.ts"])).toEqual({
			floor: "L0",
			hits: [],
		});
		expect(scopeRiskFloor([".github/ISSUE_TEMPLATE/bug.md"])).toEqual({ floor: "L0", hits: [] });
	});
});
