// 핫스팟 적대 리뷰(P7): 디렉터리 추출, 수정 커밋 순위, 결함 종류 연결, PR 안내 렌더.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { FindingClass } from "../scripts/check-finding-gate";
import { hotspotOf, rankHotspots, renderHotspots } from "../scripts/hotspot-review";

const classes: Record<string, FindingClass> = {
	"discord-chunk-boundary": { title: "분할", count: 6, examples: [1] },
	"omp-sync-mirror": { title: "미러", count: 8, examples: [2] },
	"lanes-merge-guard": { title: "가드", count: 4, examples: [3] },
};

describe("hotspotOf", () => {
	test("takes src/<module> for src files and the first two segments otherwise", () => {
		expect(hotspotOf("src/discord/card.ts")).toBe("src/discord");
		expect(hotspotOf("src/store/db.ts")).toBe("src/store");
		expect(hotspotOf("docs/guide.md")).toBe("docs/guide.md");
		expect(hotspotOf("README.md")).toBeUndefined();
		expect(hotspotOf("src/main.ts")).toBe("src/main.ts");
	});
});

describe("rankHotspots", () => {
	test("counts only fix commits, one per commit per directory", () => {
		const hotspots = rankHotspots(
			[
				{ subject: "fix(discord): a", files: ["src/discord/a.ts", "src/discord/b.ts"] },
				{ subject: "fix(discord): b", files: ["src/discord/c.ts"] },
				{ subject: "feat(discord): c", files: ["src/discord/d.ts"] },
				{ subject: "fix(omp): d", files: ["src/omp/x.ts"] },
			],
			classes,
		);
		expect(hotspots[0]).toEqual({ dir: "src/discord", fixes: 2, classId: "discord-chunk-boundary" });
		expect(hotspots[1]).toEqual({ dir: "src/omp", fixes: 1, classId: "omp-sync-mirror" });
	});

	test("orders by count then name, and leaves the class off when none matches", () => {
		const hotspots = rankHotspots(
			[
				{ subject: "fix(z): a", files: ["src/zeta/a.ts"] },
				{ subject: "fix(a): b", files: ["src/alpha/a.ts"] },
				{ subject: "fix(a): c", files: ["src/alpha/b.ts"] },
			],
			classes,
		);
		expect(hotspots.map((h) => h.dir)).toEqual(["src/alpha", "src/zeta"]);
		expect(hotspots[1]?.classId).toBeUndefined();
	});

	test("links a class whose id starts with the directory name", () => {
		const [spot] = rankHotspots([{ subject: "fix(lanes): x", files: ["src/lanes/land.ts"] }], classes);
		expect(spot?.classId).toBe("lanes-merge-guard");
	});
});

describe("renderHotspots", () => {
	test("prints the gate and class a PR of that hotspot must declare", () => {
		const text = renderHotspots(
			[
				{ dir: "src/omp", fixes: 3, classId: "omp-sync-mirror" },
				{ dir: "src/daemon", fixes: 2 },
			],
			5,
		);
		expect(text).toContain("## 핫스팟 적대 리뷰 (상위 2개)");
		expect(text).toContain("`Gate: test, property` `Class: omp-sync-mirror`");
		expect(text).toContain("| `src/daemon` | 2 | — | `Gate: test` |");
	});
});

describe("the hotspot-review CLI", () => {
	test("--json prints JSON that parses, ending in a real newline", () => {
		const run = Bun.spawnSync([
			"bun",
			join(import.meta.dir, "..", "scripts", "hotspot-review.ts"),
			"--commits",
			"20",
			"--json",
		]);
		expect(run.exitCode).toBe(0);
		const out = run.stdout.toString();
		expect(out.endsWith("]\n")).toBe(true);
		expect(Array.isArray(JSON.parse(out))).toBe(true);
	});
});
