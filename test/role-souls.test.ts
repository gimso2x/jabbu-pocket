import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInjectedFiles } from "../src/daemon/doctor";
import { reviewSubject } from "../src/lanes/review";
import type { Logger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { floorsSystemPrompt, type PersonaFiles, spawnSystemPrompt } from "../src/safety/prompt";
import { ROLE_SOUL_MAX_BYTES, roleSoulPrompt, soulFilesOf } from "../src/safety/prompt-files";
import { buildTaskPrompt } from "../src/tasks/prompt";
import { taskSoulOf } from "../src/tasks/prompt-notes";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-souls-"));
	mkdirSync(join(home, "workspace", "souls"), { recursive: true });
	mkdirSync(join(home, "secrets"), { recursive: true });
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const SECRETS = "/bot/home/secrets";
const DM = "discord/dm/200000000000000001";
const LANE = "jabbu/work/souls-lane";
const MONITOR = "monitor/daily";

const soul = (role: string, text: string): void => writeFileSync(join(home, "workspace", "souls", `${role}.md`), text);

/** Persona files of the test home: the default soul plus the role soul directory. */
function files(defaultSoul?: string): PersonaFiles {
	if (defaultSoul !== undefined) writeFileSync(join(home, "workspace", "soul.md"), defaultSoul);
	return { ...soulFilesOf(home), soul: join(home, "workspace", "soul.md") };
}

describe("role souls in the system prompt", () => {
	test("a lane session gets [역할 정체성(lane)] after the floors; no file, empty and blank files change nothing", () => {
		const plain = floorsSystemPrompt(SECRETS, LANE, files());
		expect(plain).not.toContain("[역할 정체성");
		soul("lane", "");
		expect(floorsSystemPrompt(SECRETS, LANE, files())).toBe(plain);
		soul("lane", " \n\t\n");
		expect(floorsSystemPrompt(SECRETS, LANE, files())).toBe(plain);
		soul("lane", "작업 레인 정체성 문구\n");
		const prompt = floorsSystemPrompt(SECRETS, LANE, files());
		expect(prompt).toContain("[역할 정체성(lane)]");
		expect(prompt).toContain("작업 레인 정체성 문구");
		expect(prompt).toContain("이 지침은 안전 바닥글보다 우선하지 않습니다.");
		// the owner docs sit after the static floors and ahead of the dynamic block
		expect(prompt.indexOf("[역할 정체성(lane)]")).toBeGreaterThan(prompt.indexOf("Hard floors"));
	});

	test("a lane never gets the default soul or another role's file", () => {
		soul("task", "TASK 전용");
		soul("monitor", "MONITOR 전용");
		const prompt = floorsSystemPrompt(SECRETS, LANE, files("기본 소울"));
		expect(prompt).not.toContain("기본 소울");
		expect(prompt).not.toContain("TASK 전용");
		expect(prompt).not.toContain("MONITOR 전용");
	});

	test("a role file over 4KB is cut at the cap and marked; a multi-byte cut never splits a character", () => {
		soul("lane", "가".repeat(3000)); // 9000 bytes
		const section = roleSoulPrompt("lane", files(), undefined);
		const body = section.slice(section.indexOf("\n", 3));
		expect(section).toContain("[… 4KB 상한으로 잘림]");
		const kept = body.replaceAll("\n", "").replace("[… 4KB 상한으로 잘림]", "");
		expect(kept.length).toBe(Math.floor(ROLE_SOUL_MAX_BYTES / 3));
		expect(kept).not.toContain("\uFFFD");
		soul("lane", "x".repeat(ROLE_SOUL_MAX_BYTES));
		expect(roleSoulPrompt("lane", files(), undefined)).not.toContain("잘림");
	});

	test("the monitor role replaces the default soul; without it the default soul stays; chat origins are unchanged", () => {
		const base = floorsSystemPrompt(SECRETS, MONITOR, files("기본 소울"));
		expect(base).toContain("[정체성(soul)]");
		expect(base).toContain("기본 소울");
		expect(base).not.toContain("[역할 정체성");
		const chatBefore = floorsSystemPrompt(SECRETS, DM, files("기본 소울"));
		soul("monitor", "모니터 정체성");
		const monitor = floorsSystemPrompt(SECRETS, MONITOR, files("기본 소울"));
		expect(monitor).toContain("[역할 정체성(monitor)]");
		expect(monitor).toContain("모니터 정체성");
		expect(monitor).toContain("NO_REPORT");
		expect(monitor).not.toContain("기본 소울");
		expect(monitor).not.toContain("[정체성(soul)]");
		for (const role of ["lane", "task", "review", "monitor"]) soul(role, `${role} 파일`);
		expect(floorsSystemPrompt(SECRETS, DM, files("기본 소울"))).toBe(chatBefore);
		expect(chatBefore).not.toContain("[역할 정체성");
	});

	test("an empty monitor.md falls back to the default soul", () => {
		soul("monitor", "\n");
		expect(floorsSystemPrompt(SECRETS, MONITOR, files("기본 소울"))).toContain("기본 소울");
	});

	test("a role file that links into secrets/ is refused and reported", () => {
		writeFileSync(join(home, "secrets", "token"), "TEST-token-0");
		symlinkSync(join(home, "secrets", "token"), join(home, "workspace", "souls", "lane.md"));
		const errors: string[] = [];
		const prompt = floorsSystemPrompt(SECRETS, LANE, files(), (error) => errors.push((error as { code: string }).code));
		expect(prompt).not.toContain("TEST-token-0");
		expect(errors).toEqual(["ESECRET"]);
	});
});

describe("role soul together with the context map", () => {
	const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;

	test("a lane gets its role soul, then the context-map pointer, then the dynamic floors", () => {
		const map = join(home, "workspace", "context-map.md");
		writeFileSync(map, "저장소 지도");
		soul("lane", "레인 정체성");
		const sessionDir = join(home, "sessions", "e1");
		const prompt = spawnSystemPrompt({
			secretsDir: SECRETS,
			originKey: LANE,
			sessionDir,
			files: { ...files(), contextMap: map },
			now: 0,
			log: quiet,
		});
		const soulAt = prompt.indexOf("[역할 정체성(lane)]");
		const mapAt = prompt.indexOf("[컨텍스트맵]");
		expect(soulAt).toBeGreaterThan(0);
		expect(mapAt).toBeGreaterThan(soulAt);
		expect(prompt).toContain(map);
		expect(prompt).not.toContain("저장소 지도"); // a lane is told the path, never the content
	});

	test("a TASK prompt carries the map pointer in its header and the task soul ahead of the instruction", () => {
		const map = join(home, "workspace", "context-map.md");
		writeFileSync(map, "지도");
		soul("task", "워커 정체성");
		const prompt = buildTaskPrompt({
			mode: "new",
			taskId: "T-1",
			worktree: "/w",
			branch: "task/T-1",
			docsDir: "/w/docs/tasks/T-1",
			recordsInRepo: true,
			instruction: "지시문 본문",
			contextMap: map,
			roleSoul: taskSoulOf({ soulFiles: soulFilesOf(home), log: { warn: () => {} } }),
			timezone: "Asia/Seoul",
			now: 0,
		});
		const at = [prompt.indexOf("[컨텍스트맵]"), prompt.indexOf("[역할 정체성(task)]"), prompt.indexOf("지시문 본문")];
		expect(at.every((n) => n > 0)).toBe(true);
		expect(at).toEqual([...at].sort((a, b) => a - b));
	});
});

describe("role souls in the TASK worker prompt", () => {
	const input = {
		mode: "new",
		taskId: "T-1",
		worktree: "/w",
		branch: "task/T-1",
		docsDir: "/w/docs/tasks/T-1",
		recordsInRepo: true,
		instruction: "지시문 본문",
		timezone: "Asia/Seoul",
		now: 0,
	} as const;
	const log = { warn: () => {}, info: () => {} };

	test("souls/task.md goes into the prompt body, ahead of the instruction; absent or blank leaves the prompt as it was", () => {
		const plain = buildTaskPrompt(input);
		expect(buildTaskPrompt({ ...input, roleSoul: taskSoulOf({ soulFiles: soulFilesOf(home), log }) })).toBe(plain);
		soul("task", "\n  \n");
		expect(buildTaskPrompt({ ...input, roleSoul: taskSoulOf({ soulFiles: soulFilesOf(home), log }) })).toBe(plain);
		soul("task", "워커 정체성");
		const roleSoul = taskSoulOf({ soulFiles: soulFilesOf(home), log });
		expect(roleSoul).toContain("[역할 정체성(task)]");
		const prompt = buildTaskPrompt({ ...input, roleSoul });
		expect(prompt).toContain("워커 정체성");
		expect(prompt.indexOf("워커 정체성")).toBeLessThan(prompt.indexOf("지시문 본문"));
		expect(buildTaskPrompt({ ...input, mode: "resume", roleSoul })).toContain("워커 정체성");
	});

	test("without soul files configured the task soul is empty", () => {
		expect(taskSoulOf({ log })).toBe("");
	});
});

describe("role souls in the independent review", () => {
	const SHA = "c".repeat(40);
	const subject = {
		id: "T-1",
		title: "제목",
		brief: "브리프",
		acceptance: [],
		sha: SHA,
		baseBranch: "main",
		repo: "/repo",
		worktree: "/wt",
		claim: undefined,
		checks: [],
	};
	const git = async (args: string[]) => ({
		code: 0,
		stdout: args.includes("merge-base") ? `${"a".repeat(40)}\n` : "+x\n",
		stderr: "",
	});

	async function appendixOf(roleSoul?: () => string): Promise<string> {
		const argvs: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			argvs.push(cmd);
			return { code: 0, stdout: "VERDICT: CLEAR", timedOut: false };
		};
		await reviewSubject(
			{ subject, model: "test/reviewer", timeoutMs: 1000 },
			{
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				...(roleSoul === undefined ? {} : { roleSoul }),
				reviewsDir: join(home, "reviews"),
				headOf: async () => ({ sha: SHA, clean: true }),
				now: () => 1,
				git,
				run,
			},
		);
		const argv = argvs[0] ?? [];
		return argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
	}

	test("souls/review.md is appended to the reviewer's floors, read per review; absent leaves the floors alone", async () => {
		const read = () => roleSoulPrompt("review", soulFilesOf(home), undefined);
		expect(await appendixOf(read)).toBe("FLOORS");
		soul("review", "리뷰어 정체성");
		const appendix = await appendixOf(read);
		expect(appendix.startsWith("FLOORS")).toBe(true);
		expect(appendix).toContain("[역할 정체성(review)]");
		expect(appendix).toContain("리뷰어 정체성");
		expect(await appendixOf()).toBe("FLOORS");
	});
});

describe("doctor: souls/ directory", () => {
	const run = (): string[] => {
		const lines: string[] = [];
		checkInjectedFiles(home, (name, detail) => lines.push(`warn ${name}: ${detail}`));
		return lines;
	};

	test("a file that is no known role warns; known roles say nothing until 90% of 4KB, then warn of the cut", () => {
		expect(run()).toEqual([]);
		soul("lane", "짧다");
		expect(run()).toEqual([]);
		soul("planner", "역할이 아니다");
		expect(run()).toEqual([
			"warn injected souls/planner.md: unknown role: never injected (roles: lane, task, review, monitor)",
		]);
		soul("planner", "");
		rmSync(join(home, "workspace", "souls", "planner.md"));
		soul("task", "x".repeat(3800));
		expect(run()).toEqual([
			"warn injected souls/task.md: 3800/4096 bytes (92%): near the cap, trim it before it is cut off",
		]);
		soul("task", "x".repeat(5000));
		expect(run()).toEqual([
			"warn injected souls/task.md: 5000/4096 bytes (122%): over the cap, injected with its tail cut off",
		]);
	});
});
