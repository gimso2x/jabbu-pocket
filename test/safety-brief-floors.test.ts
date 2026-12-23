import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBAGENT_ACTION_FLOOR } from "../src/safety/floors-text";
import { buildFloorsPrompt, headlessFloorsPrompt, JABBU_MAIN } from "../src/safety/prompt";

const CHAT = "discord/dm/200000000000000001";
const LANGUAGES = ["both", "ko", "en"] as const;

let root: string;
let botHome: string;
let userHome: string;
let bin: string;
let savedHome: string | undefined;

beforeEach(() => {
	savedHome = process.env.JABBU_HOME;
	root = mkdtempSync(join(tmpdir(), "jb-"));
	// A space in the path: the command the prompt prints must quote it.
	botHome = join(root, "second bot");
	userHome = join(root, "user");
	bin = join(userHome, ".local", "bin");
	mkdirSync(botHome);
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(botHome, "config.json"), "{}");
});

afterEach(() => {
	if (savedHome === undefined) delete process.env.JABBU_HOME;
	else process.env.JABBU_HOME = savedHome;
	rmSync(root, { recursive: true, force: true });
});

/** Every backticked command in `text` that runs `subcommand`. */
const commandsFor = (text: string, subcommand: string): string[] =>
	[...text.matchAll(/`([^`\n]*)`/g)].map((m) => m[1] as string).filter((code) => code.includes(` ${subcommand}`));

const stub = (name: string, body: string): void => {
	writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
};

/**
 * Runs `command` as a child of a second install would: no JABBU_HOME, another HOME, and a PATH of stubs only, so
 * that nothing reaches systemd. A bare `jabbu-pocket` resolves to this checkout and so acts on `$HOME/.jabbu`.
 */
async function runAsChild(command: string): Promise<{ code: number; stdout: string; stderr: string }> {
	stub("jabbu-pocket", `exec '${process.execPath}' --no-env-file '${JABBU_MAIN}' "$@"`);
	stub("systemd-run", `printf '%s\\n' "$@" > '${join(root, "systemd-run.args")}'`);
	stub("bun", "exit 0");
	if (!existsSync(join(bin, "env"))) symlinkSync("/usr/bin/env", join(bin, "env"));
	const proc = Bun.spawn(["/bin/sh", "-c", command], {
		cwd: userHome,
		env: { HOME: userHome, PATH: bin },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

describe("CLI commands in the prompt of a second install", () => {
	const prompt = (language: (typeof LANGUAGES)[number]): string =>
		buildFloorsPrompt(join(botHome, "secrets"), CHAT, false, false, {}, false, language);

	test("every printed upload command reaches the named home's daemon", async () => {
		process.env.JABBU_HOME = botHome;
		const commands = LANGUAGES.flatMap((language) => commandsFor(prompt(language), "upload"));
		// The no-host-tools line and the answer format, in both languages of "both".
		expect(commands.length).toBeGreaterThanOrEqual(4);
		const requests: string[] = [];
		const server = Bun.listen({
			unix: join(botHome, "jabbu.sock"),
			socket: {
				data(socket, chunk) {
					requests.push(chunk.toString());
					socket.write(`${JSON.stringify({ ok: true, fileId: "F-second", url: "https://example.invalid/m" })}\n`);
				},
			},
		});
		try {
			for (const command of new Set(commands)) {
				const filled = command.replace("<origin>", CHAT).replace(/<(file|파일)>/, "report.txt");
				const withArgs = filled.includes("--origin") ? filled : `${filled} --origin ${CHAT} --path report.txt`;
				const result = await runAsChild(withArgs);
				expect({ command, ...result }).toMatchObject({ command, code: 0 });
				expect(result.stdout).toContain("F-second");
			}
		} finally {
			server.stop(true);
		}
		expect(requests.length).toBe(new Set(commands).size);
	});

	test("the printed apply --detach command starts the apply of the named home", async () => {
		process.env.JABBU_HOME = botHome;
		for (const language of LANGUAGES) {
			const commands = commandsFor(prompt(language), "apply --detach");
			expect(commands.length).toBeGreaterThan(0);
			for (const command of commands) {
				rmSync(join(root, "systemd-run.args"), { force: true });
				const result = await runAsChild(command);
				expect({ command, ...result }).toMatchObject({ command, code: 0 });
				expect(result.stdout).toContain(join(botHome, "logs"));
				expect(readFileSync(join(root, "systemd-run.args"), "utf8")).toContain(`--setenv=JABBU_HOME=${botHome}\n`);
			}
		}
		expect(existsSync(join(userHome, ".jabbu"))).toBe(false);
	});

	test("the default home keeps the short command", () => {
		for (const unset of [undefined, ""]) {
			if (unset === undefined) delete process.env.JABBU_HOME;
			else process.env.JABBU_HOME = unset;
			const text = prompt("both");
			expect(commandsFor(text, "apply --detach")).toContain("jabbu-pocket apply --detach");
			expect(commandsFor(text, "upload")).toContain("jabbu-pocket upload --origin <origin> --path <file>");
		}
	});
});

describe("headless child floors", () => {
	const secrets = "/tmp/jabbu-brief/secrets";
	const CWD_LINE = /작업 디렉터리는|Your cwd is/;
	const UPLOAD_ADVICE = /upload (--origin|it with)|jabbu-pocket upload|uploaded via|로 올려/;

	test("no claim about the cwd and no upload advice, with every hard floor, the scope and the subagent floor kept", () => {
		for (const language of LANGUAGES) {
			for (const origin of [undefined, CHAT]) {
				const text = headlessFloorsPrompt(secrets, origin, language);
				expect(text).not.toMatch(CWD_LINE);
				expect(text).toMatch(language === "en" ? /outside your working directory/ : /작업 디렉터리 밖 파일은/);
				expect(text).not.toMatch(UPLOAD_ADVICE);
				expect(text).toMatch(language === "en" ? /no jabbu host tools/ : /호스트 도구[^\n]*가 없다/);
				const chat = buildFloorsPrompt(secrets, CHAT, false, false, {}, false, language);
				const floors = chat.split("\n").filter((line) => /^[1-6]\. /.test(line));
				expect(floors.length).toBeGreaterThanOrEqual(6);
				for (const floor of floors) expect(text).toContain(floor);
				expect(text).toContain(SUBAGENT_ACTION_FLOOR[language]);
			}
		}
	});

	test("chat without host tools, chat and lane sessions keep the cwd line", () => {
		for (const language of LANGUAGES) {
			const agy = buildFloorsPrompt(secrets, CHAT, false, false, {}, false, language);
			expect(agy).toMatch(CWD_LINE);
			expect(agy).toMatch(UPLOAD_ADVICE);
			expect(buildFloorsPrompt(secrets, CHAT, false, false, {}, true, language)).toMatch(CWD_LINE);
			const lane = buildFloorsPrompt(secrets, "lane/L-1", false, false, { laneCwd: "/tmp/wt" }, true, language);
			expect(lane).toMatch(CWD_LINE);
		}
	});
});
