import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LaneInputError } from "../src/lanes/manager-constants";
import { OWNER_ORIGIN_MAX_CHARS, ownerOriginBlock } from "../src/lanes/owner-origin";
import { buildWorkStartTool } from "../src/lanes/tools";
import { buildLanePrompt } from "../src/lanes/trigger";
import { advertisedWorkflow, triggerWorkflow, workflowChoice } from "../src/lanes/workflow";
import type { InboundRow } from "../src/store/db-rows";
import { leadingWorkflow, WORKFLOW_NAMES, type WorkflowName } from "../src/workflow-names";
import { CHANNEL, makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("lane-workflow", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-workflow-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	const promptOf = (workflow: WorkflowName | undefined, brief = "do it"): string =>
		buildLanePrompt({
			name: "demo",
			title: "Demo",
			cwd: "/tmp/p",
			brief,
			branch: "lane/L-1",
			baseBranch: "main",
			acceptance: [],
			workflow: workflow === undefined ? undefined : { name: workflow },
		});

	describe("lane prompt completion rules", () => {
		test("the three completion rules come before the evidence line", () => {
			const prompt = promptOf(undefined);
			const evidence = prompt.indexOf("- 증거 없이 '완료'라고");
			for (const rule of ["이름은 실제 이름과 그대로 대조", "진입점(CLI·테스트·화면)", "timeout을 명시"]) {
				const at = prompt.indexOf(rule);
				expect(at).toBeGreaterThan(-1);
				expect(at).toBeLessThan(evidence);
			}
		});

		test("tells the lane to claim done as soon as ready unless the owner specified a time or condition", () => {
			const prompt = promptOf(undefined);
			expect(prompt).toContain("준비되면 예상 시간·마감을 기다리지 말고 바로 호출하세요");
			expect(prompt).toContain("오너가 명시한 전달 시각·조건이 있을 때만 보류");
		});
	});

	describe("lane prompt first line", () => {
		test("no workflow chosen: no keyword line, the prompt starts with the task", () => {
			const prompt = promptOf(undefined);
			expect(prompt.startsWith("작업: Demo\n")).toBe(true);
			expect(prompt).not.toMatch(/\bulw\b|\bsuper\b|ultrathink|orchestrate|workflowz|jevify/i);
		});

		test("each of the eight workflows opens the prompt with its name and omp's default keyword", () => {
			const expected: Record<WorkflowName, string> = {
				jevify: "jevify",
				super: "super",
				superstack: "superstack",
				"super-plan": "super-plan ultrathink",
				"super-run": "super-run orchestrate",
				"super-loop": "super-loop orchestrate",
				"super-graph": "super-graph workflowz",
				"super-research": "super-research workflowz",
			};
			expect(Object.keys(expected).sort()).toEqual([...WORKFLOW_NAMES].sort());
			for (const name of WORKFLOW_NAMES) {
				expect(promptOf(name).split("\n").slice(0, 3)).toEqual([expected[name], "", "작업: Demo"]);
			}
		});

		test("a native keyword already in the brief keeps the default keyword off the first line", () => {
			expect(promptOf("super-plan", "think with ultrathink please").split("\n")[0]).toBe("super-plan");
		});
	});

	describe("workflow choice", () => {
		test("needs a known name and a non-empty reason, nothing else", () => {
			expect(workflowChoice(undefined)).toBeUndefined();
			expect(workflowChoice({ name: "super", reason: "wide change" })).toEqual({
				name: "super",
				reason: "wide change",
			});
			expect(workflowChoice({ name: "superstack", reason: "ambitious" })).toEqual({
				name: "superstack",
				reason: "ambitious",
			});
			for (const bad of [
				null,
				"super",
				{ name: "super" },
				{ name: "super", reason: "  " },
				{ name: "debugging", reason: "x" },
				{ name: "ultrawork", reason: "x" },
				{ name: "super", reason: "x", extra: 1 },
			]) {
				expect(() => workflowChoice(bad)).toThrow(LaneInputError);
			}
		});

		test("a legacy ULW name (a reservation frozen before the rename) reads as its SUPER workflow", () => {
			const legacy: Record<string, WorkflowName> = {
				ulw: "super",
				"mass-ulw": "super-graph",
				"ulw-plan": "super-plan",
				"ulw-loop": "super-loop",
				"ulw-execute": "super-run",
				"ulw-research": "super-research",
			};
			for (const [old, name] of Object.entries(legacy)) {
				expect(workflowChoice({ name: old, reason: "frozen" })).toEqual({ name, reason: "frozen" });
			}
		});

		test("advertised only as an extension command of that exact name, whatever its description", () => {
			const command = { name: "super-plan", source: "extension", description: "Run the super-plan workflow" };
			expect(advertisedWorkflow([command], "super-plan")).toBe(true);
			expect(advertisedWorkflow([{ ...command, description: "anything" }], "super-plan")).toBe(true);
			expect(advertisedWorkflow([{ ...command, source: "skill" }], "super-plan")).toBe(false);
			expect(advertisedWorkflow([{ ...command, name: "ulw-plan" }], "super-plan")).toBe(false);
			expect(advertisedWorkflow([command], "super")).toBe(false);
			expect(
				advertisedWorkflow([{ name: "superstack", source: "extension", description: "anything" }], "superstack"),
			).toBe(true);
		});

		test("the tool schema offers the eight names", () => {
			const tool = buildWorkStartTool({} as never, CHANNEL, "o");
			const schema = (tool.parameters as { properties: { workflow: { properties: { name: { enum: string[] } } } } })
				.properties.workflow;
			expect(schema.properties.name.enum).toEqual([...WORKFLOW_NAMES]);
		});
	});

	describe("`작업:` trigger brief", () => {
		test("only a call at the very start of the brief is a choice, and it is cut from the brief", () => {
			expect(triggerWorkflow("ulw fix the bug")).toEqual({
				choice: { name: "super", reason: "오너 직접 호출" },
				brief: "fix the bug",
			});
			expect(triggerWorkflow("/ulw-execute  run spec")?.choice.name).toBe("super-run");
			expect(triggerWorkflow("/super-run  run spec")).toEqual({
				choice: { name: "super-run", reason: "오너 직접 호출" },
				brief: "run spec",
			});
			expect(triggerWorkflow("super-graph: fan out")?.choice.name).toBe("super-graph");
			expect(triggerWorkflow("/super plan it")?.choice.name).toBe("super");
			expect(triggerWorkflow("jevify\nthe plan")).toEqual({
				choice: { name: "jevify", reason: "오너 직접 호출" },
				brief: "the plan",
			});
			expect(triggerWorkflow("/superstack 문샷: 콜드 스타트")).toEqual({
				choice: { name: "superstack", reason: "오너 직접 호출" },
				brief: "문샷: 콜드 스타트",
			});
			expect(triggerWorkflow("superstack 문샷: 콜드 스타트")).toEqual({
				choice: { name: "superstack", reason: "오너 직접 호출" },
				brief: "문샷: 콜드 스타트",
			});
			expect(triggerWorkflow("/superstack")).toEqual({
				choice: { name: "superstack", reason: "오너 직접 호출" },
				brief: "",
			});
			expect(triggerWorkflow("/superstack off by one")).toEqual({
				choice: { name: "superstack", reason: "오너 직접 호출" },
				brief: "off by one",
			});
			expect(triggerWorkflow("/superstack off")).toBeUndefined();
			expect(triggerWorkflow("superstack off")).toBeUndefined();
			expect(triggerWorkflow("ulw")?.brief).toBe("");
		});

		test("the call's own default keyword is cut too; another keyword stays in the brief", () => {
			expect(triggerWorkflow("ulw-plan ultrathink write it")?.brief).toBe("write it");
			expect(triggerWorkflow("super-plan ultrathink write it")?.brief).toBe("write it");
			expect(triggerWorkflow("ulw-plan orchestrate write it")?.brief).toBe("orchestrate write it");
		});

		test("a mention in the middle, a quote, a path or an identifier is no call", () => {
			for (const brief of [
				"fix it with ulw",
				'"ulw" is the keyword',
				"ulw/path/to/file.ts is the file",
				"ulwx is a name",
				"please run ulw-plan later",
				"superb work",
				"super-planner is a name",
				"/super://host/path",
				"/superstack: foo",
				"/superstack-other x",
				"superstack/SKILL.md",
				"superstack.md",
				"/superstack://x",
				"",
			]) {
				expect(triggerWorkflow(brief)).toBeUndefined();
			}
			expect(leadingWorkflow("ulw-loop go")?.name).toBe("super-loop");
		});
	});

	describe("lane start with a workflow", () => {
		/** A harness whose fake omp is recorded, with `commands`/`models` set and extra harness seams. */
		const driverHarness = (
			driverOptions: Pick<FakeOmpDriverOptions, "commands" | "models"> = {},
			extra: Parameters<typeof laneHarness>[1] = {},
		) => {
			const sessions = new FakeSessionStore();
			const drivers: FakeOmpDriver[] = [];
			const h = laneHarness(home.dir, {
				...extra,
				driver: (_origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, ...driverOptions });
					drivers.push(driver);
					return driver;
				},
			});
			return { h, drivers };
		};

		test("a chosen workflow opens the first prompt; none chosen sends no keyword", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const chosen = await h.manager.start({
				title: "chosen",
				cwd: repo,
				channel: CHANNEL,
				workflow: { name: "super-run", reason: "spec lane" },
			});
			const plain = await h.manager.start({ title: "plain", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect(chosen.meta.workflow).toEqual({ name: "super-run", reason: "spec lane" });
			expect(plain.meta.workflow).toBeUndefined();
			expect(h.prompts(chosen.originKey)[0]?.startsWith("prompt:super-run orchestrate\n\n작업: chosen\n")).toBe(true);
			expect(h.prompts(plain.originKey)[0]?.startsWith("prompt:작업: plain\n")).toBe(true);
			h.close();
		});

		test("a bad workflow refuses the start before anything is created", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			await expect(
				h.manager.start({ title: "bad", cwd: repo, channel: CHANNEL, workflow: { name: "super", reason: "" } }),
			).rejects.toBeInstanceOf(LaneInputError);
			expect(h.store.listLanes()).toEqual([]);
			h.close();
		});

		test("a ULW workflow its omp has not loaded sends no prompt and closes the lane without worktree or branch", async () => {
			const repo = makeRepo(repos);
			const { h, drivers } = driverHarness({ commands: [] });
			const lane = await h.manager.start({
				title: "no command",
				cwd: repo,
				channel: CHANNEL,
				workflow: { name: "super-plan", reason: "plan only" },
			});
			await h.settle();
			const row = h.store.getLane(lane.name);
			expect(row?.status).toBe("closed");
			expect(row?.meta.launchFailed).toContain("super-plan");
			expect(drivers.flatMap((driver) => driver.calls.filter((call) => call.startsWith("prompt:")))).toEqual([]);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			const edits = h.transport.calls.flatMap((call) => (call.method === "editMessage" ? [call.content ?? ""] : []));
			expect(edits.some((text) => text.startsWith("❌ no command"))).toBe(true);
			h.close();
		});

		test("a lane model omp does not list sends no prompt and closes the lane; a listed one starts", async () => {
			const repo = makeRepo(repos);
			const { h, drivers } = driverHarness(
				{ models: ["fake/alpha"] },
				{
					laneModels: () => ({ high: "fake/gone", low: "fake/alpha" }),
				},
			);
			const missing = await h.manager.start({ title: "gone model", cwd: repo, channel: CHANNEL, model: "high" });
			const listed = await h.manager.start({
				title: "listed model",
				cwd: repo,
				channel: CHANNEL,
				risk: "L1",
				model: "low",
			});
			await h.settle();
			const row = h.store.getLane(missing.name);
			expect(row?.status).toBe("closed");
			expect(row?.meta.launchFailed).toContain("fake/gone");
			expect(existsSync(missing.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", missing.meta.branch ?? "")).toBe("");
			// Only the listed model's lane got a prompt.
			expect(drivers.flatMap((driver) => driver.calls.filter((call) => call.startsWith("prompt:")))).toHaveLength(1);
			expect(h.store.getLane(listed.name)?.status).toBe("working");
			h.close();
		});

		test("jevify is omp's own notice: it is not checked against the command list", async () => {
			const repo = makeRepo(repos);
			const { h, drivers } = driverHarness({ commands: [] });
			const lane = await h.manager.start({
				title: "jev",
				cwd: repo,
				channel: CHANNEL,
				workflow: { name: "jevify", reason: "review" },
			});
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(drivers.flatMap((driver) => driver.calls).some((call) => call.startsWith("prompt:jevify\n"))).toBe(true);
			h.close();
		});

		test("superstack opens a lane with its workflow line", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir);
			const lane = await h.manager.start({
				title: "moonshot",
				cwd: repo,
				channel: CHANNEL,
				workflow: { name: "superstack", reason: "moonshot" },
			});
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.prompts(lane.originKey)[0]?.startsWith("prompt:superstack\n\n작업: moonshot\n")).toBe(true);
			h.close();
		});

		test("superstack is refused when unloaded and closes the lane without worktree or branch", async () => {
			const repo = makeRepo(repos);
			const hMissing = laneHarness(home.dir, {
				driver: (_origin, sessionDir) =>
					new FakeOmpDriver({ sessionDir, store: new FakeSessionStore(), holdTurns: true, commands: [] }),
			});
			const refused = await hMissing.manager.start({
				title: "missing stack",
				cwd: repo,
				channel: CHANNEL,
				workflow: { name: "superstack", reason: "moonshot" },
			});
			await hMissing.settle();
			const row = hMissing.store.getLane(refused.name);
			expect(row?.status).toBe("closed");
			expect(row?.meta.launchFailed).toContain("superstack");
			expect(existsSync(refused.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", refused.meta.branch ?? "")).toBe("");
			hMissing.close();
		});
	});
});

const ORIGIN = `discord/dm/${OWNER_DM}`;
const QUOTED_HEAD = "[인용·전달된 자료]";

const rowOf = (messageId: string, text: string): InboundRow => ({
	platformMessageId: messageId,
	originKey: ORIGIN,
	epoch: 1,
	textRef: text,
	state: "pending",
	createdAt: 1,
	dispatchedAt: null,
	opRef: null,
	entryCursor: null,
	threadRef: `${ORIGIN}:T1`,
	peerUserId: null,
	uncertainReason: null,
	uncertainAt: null,
	injected: false,
});

/** A lookup returning `rows` for every origin, remembering the filters it was asked for. */
function lookupOf(rows: InboundRow[]): {
	asked: Array<{ originKey: string; limit?: number }>;
	listInbound(filter: { originKey: string; limit?: number }): InboundRow[];
	getInbound(platformMessageId: string): InboundRow | undefined;
} {
	const asked: Array<{ originKey: string; limit?: number }> = [];
	return {
		asked,
		listInbound(filter) {
			asked.push(filter);
			return rows;
		},
		getInbound: () => undefined,
	};
}

describe("ownerOriginBlock", () => {
	test("the newest owner message reaches the block inside a quoted fence, read newest-first with a cap", () => {
		const store = lookupOf([rowOf("m2", "두 번째 오너 지시"), rowOf("m1", "첫 질문")]);
		const block = ownerOriginBlock(ORIGIN, store);
		expect(block).toBeDefined();
		expect(block).toContain(QUOTED_HEAD);
		expect(block).toContain("<<<quoted-");
		expect(block).toContain("두 번째 오너 지시");
		expect(block).not.toContain("첫 질문");
		expect(store.asked).toEqual([{ originKey: ORIGIN, limit: 1 }]);
	});

	test("no origin, no rows, or a blank message leaves the block out", () => {
		expect(ownerOriginBlock(undefined, lookupOf([rowOf("m1", "있음")]))).toBeUndefined();
		expect(ownerOriginBlock(ORIGIN, lookupOf([]))).toBeUndefined();
		expect(ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", "   \n  ")]))).toBeUndefined();
	});

	test("a secret in the message is masked before it reaches the prompt", () => {
		const block = ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", "토큰은 xoxb-TEST-0 입니다")]));
		expect(block).toContain("[REDACTED]");
		expect(block).not.toContain("xoxb-TEST-0");
	});

	test("a message over the cap is cut at code points with a marker line", () => {
		const long = `${"a".repeat(OWNER_ORIGIN_MAX_CHARS - 1)}😀뒷부분`;
		const block = ownerOriginBlock(ORIGIN, lookupOf([rowOf("m1", long)]));
		expect(block).toContain(`[오너 원문 ${long.length}자 중 앞 ${OWNER_ORIGIN_MAX_CHARS}자만 포함]`);
		const body = (block ?? "").split("\n").find((line) => line.startsWith("aaa")) ?? "";
		expect(body).not.toContain("뒷부분");
		// The cut dropped the lone high surrogate (code-point safe) instead of closing the fence mid-pair.
		expect(body.length).toBe(OWNER_ORIGIN_MAX_CHARS - 1);
		expect(body).not.toContain("\uFFFD");
	});
});

describe("buildLanePrompt owner origin section", () => {
	const promptOf = (ownerOrigin?: string): string =>
		buildLanePrompt({
			name: "demo",
			title: "Demo",
			cwd: "/tmp/p",
			brief: "브리프 본문",
			branch: "lane/L-1",
			baseBranch: "main",
			acceptance: [{ id: "AC-1", text: "된다" }],
			ownerOrigin,
		});

	test("the block is its own section between the brief and the acceptance criteria", () => {
		const prompt = promptOf(`${QUOTED_HEAD} 인용 본문`);
		const briefAt = prompt.indexOf("브리프 본문");
		const originAt = prompt.indexOf("[오너 원문]");
		const acceptanceAt = prompt.indexOf("수락기준:");
		expect(briefAt).toBeGreaterThan(-1);
		expect(originAt).toBeGreaterThan(briefAt);
		expect(acceptanceAt).toBeGreaterThan(originAt);
		expect(prompt.match(/\[오너 원문\]/g)).toHaveLength(1);
	});

	test("no owner origin leaves no section", () => {
		expect(promptOf(undefined)).not.toContain("[오너 원문]");
	});
});

const tempDir = useTempDirs();

describe("buildLanePrompt test instruction", () => {
	const projectWith = (scripts?: Record<string, string>): string => {
		const dir = tempDir("jabbu-lane-test-line-");
		if (scripts !== undefined) writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
		return dir;
	};
	const related = { test: "bun test", "test:related": "bun scripts/test-related.ts" };

	const promptOf = (cwd: string, extra: Partial<Parameters<typeof buildLanePrompt>[0]> = {}): string =>
		buildLanePrompt({
			name: "demo",
			title: "Demo",
			cwd,
			branch: "lane/L-1",
			baseBranch: "develop",
			acceptance: [],
			...extra,
		});

	const expectFullSuite = (prompt: string): void => {
		expect(prompt).toContain("`bun run test`");
		expect(prompt).not.toContain("bun run test:related");
	};

	test("PR landing with a test:related script: the related command against the remote base, no full-suite line", () => {
		const prompt = promptOf(projectWith(related), { land: { mode: "pr" } });
		expect(prompt).toContain("`bun run test:related --base origin/develop`");
		const fullSuiteLines = prompt.split("\n").filter((line) => line.includes("`bun run test`"));
		expect(fullSuiteLines.every((line) => line.includes("bun run test:related"))).toBe(true);
	});

	test("the configured land remote is the base the related command compares against", () => {
		const prompt = promptOf(projectWith(related), { land: { mode: "pr", remote: "upstream" } });
		expect(prompt).toContain("`bun run test:related --base upstream/develop`");
	});

	test("PR landing without the script or without package.json keeps the full suite", () => {
		expectFullSuite(promptOf(projectWith({ test: "bun test" }), { land: { mode: "pr" } }));
		expectFullSuite(promptOf(projectWith(), { land: { mode: "pr" } }));
	});

	test("the script alone, without PR landing, keeps the full suite", () => {
		expectFullSuite(promptOf(projectWith(related)));
		expectFullSuite(promptOf(projectWith(related), { land: { mode: "ff" } }));
	});

	test("an external PR lane keeps the full suite", () => {
		const externalPr = { repo: "owner/repo", base: "main", bodyFile: "PR.md" };
		expectFullSuite(promptOf(projectWith(related), { land: { mode: "pr" }, externalPr }));
	});
});

describe("lane start picks the test instruction from the landing mode", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-related-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("only a PR-landing repository gets the related-test command in the first prompt", async () => {
		const repo = makeRepo(repos);
		writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { "test:related": "bun test" } }));
		git(repo, "add", "--", "package.json");
		git(repo, "commit", "-q", "-m", "scripts");

		const firstPrompt = async (landMode: "pr" | undefined): Promise<string> => {
			const dir = join(home.dir, landMode ?? "ff");
			mkdirSync(dir);
			const h = laneHarness(dir, {
				landMode: landMode === undefined ? undefined : async () => ({ config: { mode: landMode } }),
			});
			const lane = await h.manager.start({ title: "related", cwd: repo, channel: CHANNEL });
			await h.settle();
			const prompt = h.prompts(lane.originKey)[0] ?? "";
			h.close();
			return prompt;
		};

		expect(await firstPrompt("pr")).toContain("`bun run test:related --base origin/main`");
		const plain = await firstPrompt(undefined);
		expect(plain).toContain("`bun run test`");
		expect(plain).not.toContain("bun run test:related");
	});
});

describe("lane start carries the owner origin", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-owner-origin-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("a lane started from a conversation gets its latest owner message as [오너 원문]; without one, no section", async () => {
		const h = laneHarness(home.dir);
		h.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "e1"));
		h.store.recordInbound({ originKey: ORIGIN, platformMessageId: "m1", textRef: "이전 지시" });
		h.store.recordInbound({ originKey: ORIGIN, platformMessageId: "m2", textRef: "최신 오너 지시 원문" });
		const repo = makeRepo(repos);
		const withOrigin = await h.manager.start({
			title: "with origin",
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: ORIGIN,
		});
		const bareOrigin = "discord/ch/900000000000000000/t/T1";
		h.store.ensureOrigin(bareOrigin, join(home.dir, "sessions", "e2"));
		const withoutMessage = await h.manager.start({
			title: "without message",
			cwd: repo,
			channel: CHANNEL,
			parentOrigin: bareOrigin,
		});
		await h.settle();
		const originPrompt = h.prompts(withOrigin.originKey)[0] ?? "";
		expect(originPrompt).toContain("[오너 원문]");
		expect(originPrompt).toContain("최신 오너 지시 원문");
		expect(originPrompt).not.toContain("이전 지시");
		const barePrompt = h.prompts(withoutMessage.originKey)[0] ?? "";
		expect(barePrompt).not.toContain("[오너 원문]");
		h.close();
	});
});
