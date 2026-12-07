import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonTaskPrLand } from "../src/daemon/daemon-task-pr-land";
import type { PrTools } from "../src/lanes/pr";
import type { TaskRow } from "../src/tasks/ledger";

/**
 * r55 F5: `#failed` posted the same stop card on every 3-error cycle. The settle path dedups with
 * `prLandNoticeKey` in `ledger.notices`; `#failed` now does the same, so a retried landing that fails
 * three more times does not post the identical card again.
 */
describe("task PR landing #failed notice dedup (r55 F5)", () => {
	test("the stop card is posted once across two 3-error cycles", async () => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-r55f5-")));
		try {
			execFileSync("git", ["init", "-q", "-b", "main", repo]);
			const sha = "a".repeat(40);
			const notices: Record<string, number> = {};
			const row = {
				taskId: "T-20261207-55",
				status: "review",
				title: "failed notice",
				branch: "task/T-20261207-55",
				repo,
				worktree: repo,
				host: null,
				baseSha: sha,
				threadRef: "111:222",
				acceptance: [],
				notices,
				land: {
					mode: "pr",
					state: "active",
					requestedBy: "owner",
					sha,
					baseBranch: "main",
					prLand: { step: "merging", number: 2, slug: "acme/widgets", pushedSha: sha, pushedAt: 0 },
				},
			} as unknown as TaskRow;
			// `pr view` says OPEN at the pinned head; `pr merge` cannot run, so every poll throws.
			const tools: PrTools = {
				git: async () => ({ code: 0, stdout: "", stderr: "" }),
				gh: async (argv) => {
					if (argv[0] === "pr" && argv[1] === "view") {
						return {
							code: 0,
							stdout: JSON.stringify({ state: "OPEN", headRefOid: sha, mergeCommit: null, title: "t", body: "b" }),
							stderr: "",
						};
					}
					throw new Error("gh boom");
				},
			};
			const posts: unknown[] = [];
			const tasks = {
				get: () => row,
				require: () => row,
				isPaused: () => false,
				setLand: (_taskId: string, land: Record<string, unknown>) => {
					row.land = { ...row.land, ...land } as typeof row.land;
				},
				recordNotice: (_taskId: string, key: string) => {
					notices[key] = 1;
				},
			};
			const ctx = {
				options: { config: { lanes: { land: { [repo]: { mode: "pr" } } } }, prLand: { tools } },
				clock: { now: () => 1_000_000 },
				clockFormat: new Intl.DateTimeFormat("ko-KR"),
				log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				channels: {
					portFor: () => ({
						post: async () => {
							posts.push(1);
							return { channel: "111", ts: "1" };
						},
						mentionUser: (id: string) => `<@${id}>`,
					}),
				},
				adapters: new Map(),
				frozen: () => undefined,
				store: { tasks },
				router: undefined,
				lanes: undefined,
				broker: undefined,
				wikiNotes: undefined,
				taskGates: undefined,
				lander: undefined,
				checkRunner: undefined,
				taskSweeper: undefined,
				requestIdleSweep: () => {},
			} as unknown as DaemonContext;
			const prLand = new DaemonTaskPrLand(ctx, new Set(), async () => []);
			await prLand.poll(row);
			await prLand.poll(row);
			await prLand.poll(row);
			expect(posts).toHaveLength(1);
			expect(row.land?.state).toBe("blocked");
			// The owner retries (머지 button / `tasks land`): the landing is active again at the same tip,
			// and fails the same way three more times.
			const land = row.land;
			if (land === null) throw new Error("no land record");
			land.state = "active";
			await prLand.poll(row);
			await prLand.poll(row);
			await prLand.poll(row);
			expect(posts).toHaveLength(1);
			expect(row.land?.state).toBe("blocked");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});
