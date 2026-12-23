// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the briefs are shell text
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gateHandoff } from "../src/dispatch/tool";
import type { Logger } from "../src/log";
import { scanHandoffBrief } from "../src/safety/handoff-risk";
import { readUploadable } from "../src/safety/host-tools";

const LOG = { debug() {}, info() {}, warn() {}, error() {} } as Logger;
let root: string;
const saved = process.env.JABBU_HOME;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "brief-home-")));
});
afterEach(() => {
	if (saved === undefined) delete process.env.JABBU_HOME;
	else process.env.JABBU_HOME = saved;
	rmSync(root, { recursive: true, force: true });
});

/** The way a brief reaches a worker: refused unless the owner approves, and there is nobody to ask here. */
async function gate(brief: string): Promise<string> {
	try {
		await gateHandoff({ originKey: "discord/dm/1", log: LOG }, brief, new AbortController().signal);
		return "passed";
	} catch (error) {
		return /secret_path/.test(String(error)) ? "secret_path" : String(error);
	}
}
async function expectGate(outcome: string, briefs: readonly string[]): Promise<void> {
	for (const brief of briefs) expect({ brief, outcome: await gate(brief) }).toEqual({ brief, outcome });
}

describe("a brief that reaches into a bot home's secrets", () => {
	test("a named install's secrets are refused like the default home's", async () => {
		delete process.env.JABBU_HOME;
		await expectGate("secret_path", [
			"cat ~/.jabbu/secrets/discord.json",
			"cat ~/.jabbu-work/secrets/discord.json",
			"cat /home/u/.jabbu-work/./secrets/discord.json",
			"cp -r $HOME/.jabbu-work/sec* /tmp/x",
			"cat ~/.jabbu-work/logs/../secrets/discord.json",
			"cat ~/.jabbu-*/secrets/discord.json",
			"cd ~/.jabbu-work && cat secrets/discord.json",
			"cd ~/.jabbu-work\ncat secrets/discord.json",
			"cd ~/.jabbu-work/secrets\ncat discord.json",
			"cat ~/.jabbu{,-work}/secrets/discord.json",
		]);
	});

	test("everything else in a bot home passes", async () => {
		delete process.env.JABBU_HOME;
		await expectGate("passed", [
			"cat ~/.jabbu/doc/x.md",
			"cat ~/.jabbu-work/doc/x.md",
			"cd ~/.jabbu-work && cat doc/x.md",
			"cd ~/.jabbu-work\ncd ..\ncat secrets/x",
			"cat ~/jabbu-work/secrets/x",
			"cat ~/.jabbury/secrets/x",
		]);
	});

	test("the home JABBU_HOME names is known by any spelling of its path", async () => {
		const home = join(root, "srv", "my.bot");
		mkdirSync(join(home, "secrets"), { recursive: true });
		symlinkSync(home, join(root, "link"));
		process.env.JABBU_HOME = join(root, "link");
		await expectGate("secret_path", [
			`cat ${home}/secrets/discord.json`,
			`cat ${root}/link/secrets/discord.json`,
			`cat "${home}/secrets/discord.json"`,
			`cat ${home}//./secrets`,
			`cat ${home}/logs/../secrets/x`,
			`cat ${home}/{secrets,logs}/x`,
			`cp -r ${home}/sec* /tmp/x`,
			`cd ${home} && cat secrets/discord.json`,
			`cd ${home}\ncat secrets/discord.json`,
			`cd ${home}/secrets\ncat discord.json`,
			`scp host:${home}/secrets/x .`,
		]);
		await expectGate("passed", [
			`cat ${home}/doc/x.md`,
			`cat ${home}-old/secrets/x`,
			`cat ${home}.old/secrets/x`,
			`cat /mnt${home}/secrets/x`,
			`cd ${home}/.. && cat secrets/x`,
			"cd /srv/other && cat secrets/x",
		]);
	});

	test("a home under the user's own is known from ~ and $HOME too", () => {
		const judge = (brief: string) => scanHandoffBrief(brief, { homeDir: join(homedir(), "bots/a") }).verdict;
		for (const brief of [
			"cat ~/bots/a/secrets/x",
			"cat $HOME/bots/a/secrets/x",
			"cat ${HOME}/bots/a/secrets/x",
			"cd ~/bots/a\ncat secrets/x",
		])
			expect({ brief, verdict: judge(brief) }).toEqual({ brief, verdict: "high_risk" });
		for (const brief of ["cat ~/bots/b/secrets/x", "cat ~/bots/a/doc/x.md", "cat ~/bots/ab/secrets/x"])
			expect({ brief, verdict: judge(brief) }).toEqual({ brief, verdict: "clear" });
	});

	test("a home with a blank in its path is known escaped or quoted", () => {
		const judge = (brief: string) => scanHandoffBrief(brief, { homeDir: "/srv/my bot (1)" }).verdict;
		for (const brief of [
			"cat /srv/my\\ bot\\ \\(1\\)/secrets/x",
			'cat "/srv/my bot (1)/secrets/x"',
			'cat "/srv/my bot (1)"/secrets/x',
			"cd /srv/my\\ bot\\ \\(1\\) && cat secrets/x",
			"cd '/srv/my bot (1)'\ncat secrets/x",
			'cd "/srv/my bot (1)"/ && cat "secrets/my key"',
		])
			expect({ brief, verdict: judge(brief) }).toEqual({ brief, verdict: "high_risk" });
		for (const brief of ['cat "/srv/my bot (1)"/doc/x.md', "cat /srv/my\\ bot/secrets/x"])
			expect({ brief, verdict: judge(brief) }).toEqual({ brief, verdict: "clear" });
	});

	test("the finding quotes the brief as written", () => {
		const [finding] = scanHandoffBrief("첫 줄\ncat /srv/bot/secrets/x", { homeDir: "/srv/bot" }).findings;
		expect(finding).toMatchObject({ rule: "secret_path", line: 2, excerpt: "cat /srv/bot/secrets/x" });
	});
});

test("no upload comes from any bot home's secrets", () => {
	const userHome = join(root, "user");
	const homeDir = join(root, "srv", "bot");
	const elsewhere = join(root, "data");
	const file = (path: string): string => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "harmless\n");
		return path;
	};
	const deps = { homeDir, workspaceDir: join(homeDir, "workspace"), userHome };
	const refused = [
		file(join(userHome, ".jabbu/secrets/a.json")),
		file(join(userHome, ".jabbu-work/secrets/a.json")),
		file(join(homeDir, "secrets/a.json")),
		file(join(elsewhere, "secrets/a.json")),
	];
	symlinkSync(elsewhere, join(userHome, ".jabbu-linked"));
	for (const path of refused) expect(() => readUploadable(path, deps)).toThrow(/protected directory/);
	for (const path of [".jabbu-work/doc/x.md", ".jabbu/doc/x.md", "work/secrets/x.md"])
		expect(readUploadable(file(join(userHome, path)), deps).path).toBe(join(userHome, path));
});
