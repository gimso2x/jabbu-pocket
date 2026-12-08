// A remote lane's landing-open read failure is not a landing failure: a fetch/transport failure holds as
// `waiting` (the next tick fetches again) and a tip that is not the claim commit sends the lane back to work —
// neither burns the 3-strike landing error budget (r66 F1).
import { describe, expect, test } from "bun:test";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import type { LaneLandMode } from "../src/lanes/pr-land-steps";
import type { LaneLand, LaneRow } from "../src/lanes/status";
import type { TaskHostOps } from "../src/tasks/host";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

function lane(): LaneRow {
	return {
		name: "land",
		meta: { host: "node2", remoteRepo: "/srv/work/repo", laneId: "L-1", land: { mode: "pr", state: "landing" } },
	} as unknown as LaneRow;
}

const mode = { config: { mode: "pr" } } as unknown as LaneLandMode;
const at = { repo: "/tmp/repo", worktree: "/tmp/wt", branch: "lane/L-1", baseBranch: "main", sha: SHA };

function host(deps: Record<string, unknown>): { host: PrLandHost; patches: Partial<LaneLand>[] } {
	const patches: Partial<LaneLand>[] = [];
	const ctx = {
		deps: { clock: { now: () => 10 }, log: { warn: () => undefined, info: () => undefined }, ...deps },
		patchLand: (_name: string, patch: Partial<LaneLand>) => {
			patches.push(patch);
			return lane();
		},
		preserve: async () => {},
	} as unknown as PrLandCtx;
	return { host: new PrLandHost(ctx), patches };
}

const remoteLane = {
	dispatchHosts: () => ({ node2: { ssh: "worker@node2" } }),
	ops: () => ({}) as unknown as TaskHostOps,
};

describe("PrLandHost.run remote-landing read (r66 F1)", () => {
	test("a failed remote fetch at landing-open holds as waiting and touches no land patch", async () => {
		const { host: h, patches } = host({
			remoteLane,
			prTools: {
				git: async () => ({ code: 1, stdout: "", stderr: "ssh: connect to host node2 port 22: Connection timed out" }),
				gh: async () => ({ code: 0, stdout: "", stderr: "" }),
			},
		});
		const outcome = await h.run(lane(), mode, at);
		expect(outcome.kind).toBe("waiting");
		if (outcome.kind === "waiting") expect(outcome.warn).toContain("fetch 실패");
		expect(patches).toHaveLength(0);
	});

	test("a fetched tip that is not the claim commit sends the lane back to work", async () => {
		const gitArgv: string[][] = [];
		const { host: h } = host({
			remoteLane,
			prTools: {
				git: async () => ({ code: 0, stdout: "", stderr: "" }),
				gh: async () => ({ code: 0, stdout: "", stderr: "" }),
			},
			prLandSeams: {
				git: async (argv: string[]) => {
					gitArgv.push(argv);
					return argv.includes("rev-parse")
						? { code: 0, stdout: `${OTHER_SHA}\n`, stderr: "" }
						: { code: 0, stdout: "", stderr: "" };
				},
			},
		});
		const outcome = await h.run(lane(), mode, at);
		expect(outcome).toEqual({
			kind: "rework",
			reason: "원격 브랜치 끝이 클레임 커밋이 아닙니다",
			notice: `원격 브랜치 끝(${OTHER_SHA.slice(0, 12)})이 클레임 커밋(${SHA.slice(0, 12)})이 아닙니다. 같은 브랜치에 새 커밋을 쌓은 뒤 다시 완료를 주장하세요.`,
			prLand: { branch: at.branch },
		});
		// The mismatch settles without a landing: the temporary ref is dropped, not left pinning the fetch (r69 F5).
		expect(gitArgv).toContainEqual(["-C", "/tmp/repo", "update-ref", "-d", "refs/jabbu/lane/L-1"]);
	});
});
