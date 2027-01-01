import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneOriginKey } from "../src/core/origin-prefixes";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { Logger } from "../src/log";
import { NO_TOOLS_APPROVAL_FLOOR, SUBAGENT_ACTION_FLOOR } from "../src/safety/floors-text";
import {
	buildFloorsPrompt,
	headlessFloorsPrompt,
	JABBU_BUN,
	JABBU_BUN_FLAGS,
	JABBU_MAIN,
	jabbuCli,
	type PersonaFiles,
	PINNED_OWNER_DOCS_FILE,
	type SpawnPromptOptions,
	spawnSystemPrompt,
} from "../src/safety/prompt";
import { contextMapFile, skillMapFile, soulFilesOf } from "../src/safety/prompt-files";
import { inlinePromptFile } from "./helpers/prompt-file";

const CHAT = "discord/dm/200000000000000001";
const LANE = laneOriginKey("L-1");
const NOW = Date.parse("2026-12-01T08:00:00.000Z");

let home: string;
let warnings: string[];
const log: Logger = {
	debug: () => {},
	info: () => {},
	warn: (event, fields) => void warnings.push(`${event} ${JSON.stringify(fields ?? {})}`),
	error: () => {},
};

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-safety-dispatch-"));
	warnings = [];
	mkdirSync(join(home, "workspace"));
	mkdirSync(join(home, "secrets"));
	writeFileSync(join(home, "config.json"), "{}");
	writeFileSync(join(home, "secrets", "discord-bot-token"), "TEST-discord-0");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("the simple dispatch child's floors", () => {
	const appendixOf = async (): Promise<string> => {
		let argv: string[] = [];
		const tool = buildDispatchTool({
			originKey: CHAT,
			ompExecutable: "omp",
			homeDir: home,
			workspaceDir: join(home, "workspace"),
			log,
			run: async (cmd) => {
				argv = inlinePromptFile(cmd);
				return { code: 0, stdout: "ok", timedOut: false };
			},
		});
		await tool.execute({ task: "정리해 줘" }, { signal: new AbortController().signal });
		return argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
	};

	test("no line that only a chat session can follow", async () => {
		const appendix = await appendixOf();
		for (const chatOnly of ["[자동 후속]", "[inject 대상]", "--as-owner", "followup", "답변 형식", "jabbu_monitor"])
			expect({ chatOnly, present: appendix.includes(chatOnly) }).toEqual({ chatOnly, present: false });
	});

	test("every safety floor stays: it is the headless prompt the reviewer and council get", async () => {
		const appendix = await appendixOf();
		const secrets = join(home, "secrets");
		expect(appendix).toBe(headlessFloorsPrompt(secrets));
		expect(appendix).toContain(SUBAGENT_ACTION_FLOOR.both);
		expect(appendix).toContain(secrets);
		// The chat's own numbered prohibitions that name no chat tool are all there.
		const prohibitions = buildFloorsPrompt(secrets, CHAT)
			.split("\n")
			.filter((line) => /^[1-5]\. /.test(line));
		expect(prohibitions).toHaveLength(5);
		for (const line of prohibitions) expect(appendix).toContain(line);
	});
});

describe("document pointers never name a link to a secret", () => {
	const secret = () => join(home, "secrets", "discord-bot-token");
	const files = (): PersonaFiles => ({ ...soulFilesOf(home), contextMap: contextMapFile(home) });
	const laneMapLine = (): { shown: boolean; errors: string[] } => {
		const errors: string[] = [];
		const prompt = spawnSystemPrompt({
			secretsDir: join(home, "secrets"),
			originKey: LANE,
			sessionDir: join(home, "sessions", "lane", "e1"),
			files: files(),
			onPersonaError: (error) => void errors.push((error as NodeJS.ErrnoException).code ?? "none"),
			now: NOW,
			log,
		});
		return { shown: prompt.includes("[컨텍스트맵]"), errors };
	};
	const skillLine = (): boolean =>
		buildDispatchTool({
			originKey: CHAT,
			ompExecutable: "omp",
			homeDir: home,
			workspaceDir: join(home, "workspace"),
			dispatchHosts: () => ({ box: { ssh: "box" } }),
			log,
		}).description.includes(skillMapFile(home));

	test("a symlink or a hard link to a secret or the config is left out and reported", () => {
		const links: Array<(path: string) => void> = [
			(path) => symlinkSync(secret(), path),
			(path) => linkSync(secret(), path),
			(path) => symlinkSync(join(home, "config.json"), path),
		];
		for (const link of links) {
			link(contextMapFile(home));
			link(skillMapFile(home));
			expect(laneMapLine()).toEqual({ shown: false, errors: ["ESECRET"] });
			warnings = [];
			expect(skillLine()).toBe(false);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("ESECRET");
			expect(warnings[0]).not.toContain("TEST-discord-0");
			rmSync(contextMapFile(home));
			rmSync(skillMapFile(home));
		}
	});

	test("a map that cannot be read is reported, a missing one is not", () => {
		expect(laneMapLine()).toEqual({ shown: false, errors: [] });
		symlinkSync(contextMapFile(home), contextMapFile(home));
		expect(laneMapLine()).toEqual({ shown: false, errors: ["ELOOP"] });
	});

	test("an ordinary document, also one linked from a workspace directory named secrets, is still named", () => {
		const ordinary = join(home, "workspace", "secrets");
		mkdirSync(ordinary);
		writeFileSync(join(ordinary, "map.md"), "지도");
		symlinkSync(join(ordinary, "map.md"), contextMapFile(home));
		writeFileSync(skillMapFile(home), "스킬");
		expect(laneMapLine()).toEqual({ shown: true, errors: [] });
		expect(skillLine()).toBe(true);
		expect(warnings).toEqual([]);
	});
});

describe("the pinned prompt of children with and without host tools", () => {
	const sessionDir = (): string => join(home, "sessions", "dm", "e1");
	const spawn = (over: Partial<SpawnPromptOptions> = {}): string =>
		spawnSystemPrompt({
			secretsDir: join(home, "secrets"),
			originKey: CHAT,
			sessionDir: sessionDir(),
			files: { soul: join(home, "workspace", "soul.md") },
			now: NOW,
			log,
			...over,
		});
	const writeSoul = (text: string) => writeFileSync(join(home, "workspace", "soul.md"), text);

	beforeEach(() => {
		writeSoul("SOUL-v1");
		mkdirSync(sessionDir(), { recursive: true });
		const timestamp = new Date(NOW - 60_000).toISOString();
		const message = {
			role: "assistant",
			provider: "anthropic",
			model: "m",
			content: [],
			usage: { input: 1, cacheRead: 1, cacheWrite: 1 },
		};
		writeFileSync(
			join(sessionDir(), "2026-12-01T07-00-00-000Z_s1.jsonl"),
			`${JSON.stringify({ type: "message", id: "a1", timestamp, message })}\n`,
		);
	});

	test("a child without tools gets no tool line from the copy of one with tools", () => {
		expect(spawn({ hostTools: true })).toContain("jabbu_request_approval");
		const bare = spawn({ hostTools: false });
		expect(bare).not.toContain("jabbu_request_approval");
		expect(bare).toContain(NO_TOOLS_APPROVAL_FLOOR.both);
		expect(warnings).toEqual([]);
	});

	test("each kind keeps its own pinned copy while the cache is warm, whatever the other does", () => {
		const tools = spawn({ hostTools: true });
		const bare = spawn({ hostTools: false });
		writeSoul("SOUL-v2");
		expect(spawn({ hostTools: true })).toBe(tools);
		expect(spawn({ hostTools: false })).toBe(bare);
		expect(spawn()).toBe(tools);
		expect(warnings).toEqual([]);
	});

	test("the tool copy moved under the other kind's name is refused", () => {
		spawn({ hostTools: true });
		spawn({ hostTools: false });
		copyFileSync(
			join(sessionDir(), PINNED_OWNER_DOCS_FILE),
			join(sessionDir(), PINNED_OWNER_DOCS_FILE.replace(".txt", "-no-tools.txt")),
		);
		expect(spawn({ hostTools: false })).not.toContain("jabbu_request_approval");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("mac mismatch");
	});
});

describe("jabbuCli paths", () => {
	/** The words a shell makes of the command. */
	const words = (command: string): string[] =>
		new TextDecoder()
			.decode(Bun.spawnSync(["bash", "-c", `printf '%s\\n' ${command}`]).stdout)
			.trimEnd()
			.split("\n");

	test("a bun or checkout path with a blank or a quote stays one word", () => {
		const bun = "/opt/my tools/bun";
		const main = "/srv/o'neil; touch x/src/main.ts";
		expect(words(jabbuCli({}, bun, main))).toEqual([bun, ...JABBU_BUN_FLAGS, main]);
		expect(words(jabbuCli({ JABBU_HOME: "/h/a b" }, bun, main))).toEqual([
			"env",
			"JABBU_HOME=/h/a b",
			bun,
			...JABBU_BUN_FLAGS,
			main,
		]);
	});

	test("ordinary paths are written without quotes, as before", () => {
		expect(jabbuCli({}, "/usr/bin/bun", "/srv/jabbu/src/main.ts")).toBe(
			`/usr/bin/bun ${JABBU_BUN_FLAGS.join(" ")} /srv/jabbu/src/main.ts`,
		);
		expect(words(jabbuCli({}))).toEqual([JABBU_BUN, ...JABBU_BUN_FLAGS, JABBU_MAIN]);
	});
});
