import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDispatchTool } from "../src/dispatch/tool";
import { spawnSystemPrompt } from "../src/safety/prompt";
import {
	CONTEXT_MAP_MAX_BYTES,
	contextMapFile,
	ownerDocsPrompt,
	type PersonaFiles,
	skillMapFile,
} from "../src/safety/prompt-files";
import { buildTaskPrompt } from "../src/tasks/prompt";
import { promptClockOf } from "../src/tasks/prompt-clock";

const DM = "discord/dm/200000000000000001";
const LANE = "jabbu/work/fix-login";
const MONITOR = "monitor/daily";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-ctxmap-"));
	mkdirSync(join(home, "workspace"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const filesOf = (): PersonaFiles => ({ contextMap: contextMapFile(home) });

describe("[컨텍스트맵] injection", () => {
	test("a chat origin gets the section with the not-above-the-floors line", () => {
		writeFileSync(contextMapFile(home), "- 서버 oci2: 위키 운영\n");
		const docs = ownerDocsPrompt(DM, filesOf(), undefined) ?? "";
		expect(docs).toContain("[컨텍스트맵]");
		expect(docs).toContain("안전 바닥글보다 우선하지 않습니다");
		expect(docs).toContain("- 서버 oci2: 위키 운영");
	});

	test("a missing or blank file adds no section", () => {
		expect(ownerDocsPrompt(DM, filesOf(), undefined)).toBe("");
		writeFileSync(contextMapFile(home), "  \n\n");
		expect(ownerDocsPrompt(DM, filesOf(), undefined)).toBe("");
	});

	test("a file over 8KB is cut at the cap and says so", () => {
		writeFileSync(contextMapFile(home), `${"가".repeat(CONTEXT_MAP_MAX_BYTES)}끝표시`);
		const docs = ownerDocsPrompt(DM, filesOf(), undefined) ?? "";
		expect(docs).toContain("잘렸습니다");
		expect(docs).not.toContain("끝표시");
		expect(Buffer.byteLength(docs)).toBeLessThan(CONTEXT_MAP_MAX_BYTES + 1024);
	});

	test("a file at exactly the cap is kept whole, without the cut note", () => {
		writeFileSync(contextMapFile(home), "a".repeat(CONTEXT_MAP_MAX_BYTES));
		const docs = ownerDocsPrompt(DM, filesOf(), undefined) ?? "";
		expect(docs).not.toContain("잘렸습니다");
	});

	test("monitor and lane origins get no section in the owner docs", () => {
		writeFileSync(contextMapFile(home), "- 서버 oci2\n");
		expect(ownerDocsPrompt(MONITOR, filesOf(), undefined)).toBe("");
		expect(ownerDocsPrompt(LANE, filesOf(), undefined)).toBeUndefined();
	});
});

describe("context map in spawned prompts", () => {
	const spawn = (originKey: string) =>
		spawnSystemPrompt({
			secretsDir: join(home, "secrets"),
			originKey,
			sessionDir: join(home, "sessions", "e1"),
			files: filesOf(),
			now: Date.now(),
			log: { info() {}, warn() {}, error() {}, debug() {} } as never,
		});

	test("a lane is told the path, never the content", () => {
		mkdirSync(join(home, "sessions", "e1"), { recursive: true });
		writeFileSync(contextMapFile(home), "- 비밀스러운 내용 XYZ\n");
		const prompt = spawn(LANE);
		expect(prompt).toContain(contextMapFile(home));
		expect(prompt).not.toContain("XYZ");
		expect(spawn(DM)).toContain("XYZ");
	});

	test("a lane without the file has no pointer", () => {
		mkdirSync(join(home, "sessions", "e1"), { recursive: true });
		expect(spawn(LANE)).not.toContain("context-map.md");
	});

	test("a [TASK] worker prompt names the path only when the file exists", () => {
		const input = {
			mode: "new" as const,
			taskId: "T-1",
			worktree: "/w",
			branch: "b",
			docsDir: "/w/docs/tasks/T-1",
			recordsInRepo: true,
			timezone: "Asia/Seoul",
			now: 0,
		};
		const clock = { timezone: "Asia/Seoul", now: () => 0 };
		expect(buildTaskPrompt({ ...input, ...promptClockOf(clock) })).not.toContain("context-map.md");
		writeFileSync(contextMapFile(home), "x");
		const withMap = buildTaskPrompt({ ...input, ...promptClockOf({ ...clock, contextMap: contextMapFile(home) }) });
		expect(withMap).toContain(contextMapFile(home));
		const absent = buildTaskPrompt({ ...input, contextMap: join(home, "workspace", "none.md") });
		expect(absent).not.toContain("none.md");
	});
});

describe("jabbu_dispatch skill map line", () => {
	const description = () =>
		buildDispatchTool({
			originKey: DM,
			ompExecutable: "omp",
			homeDir: home,
			workspaceDir: join(home, "work"),
			herdr: {},
			log: { info() {}, warn() {} },
		}).description;

	test("the line appears only while skill-map.md exists and is non-empty", () => {
		expect(description()).not.toContain("최근 성공률 참고");
		writeFileSync(skillMapFile(home), "");
		expect(description()).not.toContain("최근 성공률 참고");
		writeFileSync(skillMapFile(home), "# 스킬맵\n");
		expect(description()).toContain(`최근 성공률 참고: ${skillMapFile(home)}`);
	});
});
