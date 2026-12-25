import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { JabbuConfig } from "../src/config";
import {
	type IdleHostPressure,
	type IdleKeepOptions,
	idleKeepOptions,
	sweepIdleMailboxes,
} from "../src/core/idle-keep";
import { rotationCursorKey } from "../src/core/mailbox-log-text";
import { openOriginWithBudget, readSessionCreateBudget } from "../src/core/mailbox-session-guard";
import type { DriverStartOptions } from "../src/core/mailbox-types";
import { openBotStore } from "../src/core/origin";
import {
	type BotDriverFactoryDeps,
	createBotDriverFactory,
	createStandbyKeeper,
	STANDBY_HISTORY,
} from "../src/daemon/bot-driver";
import type { Daemon } from "../src/daemon/daemon";
import { evaluateLocal } from "../src/dispatch/host-picker";
import { createLogger, type Logger } from "../src/log";
import type { OmpFinal, OmpSessionDriver } from "../src/omp/driver";
import {
	OmpStandby,
	STANDBY_MAX_AGE_MS,
	STANDBY_PAUSE_MS,
	STANDBY_SETTLE_MS,
	type StandbyRecipe,
} from "../src/omp/standby";
import { readSweepHeartbeat } from "../src/ops/heartbeat";
import { redact } from "../src/redact";
import type { HostToolDef } from "../src/safety/host-tools";
import { type HostLoadReader, IDLE_HOST_LOAD } from "../src/turn/host-resources";
import {
	CHANNEL,
	discordBinding,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { killSpawned, spawnDaemon } from "./helpers/daemon-process";
import { ROOMY_STATFS, testDaemon } from "./helpers/disk";
import { FakeOmpDriver } from "./helpers/fake-driver";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { aliveNotZombie, killIfAlive, until } from "./helpers/process-wait";
import { StandbyOmp } from "./helpers/standby-omp";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

const NOW = Date.parse("2026-12-22T03:00:00Z");
const clock = { now: () => NOW };

interface RecordingLog {
	lines: string[];
	log: Logger;
}

function recordingLog(): RecordingLog {
	const lines: string[] = [];
	return { lines, log: createLogger({ sink: (line) => lines.push(line), clock, redact }) };
}

const eventsOf = (lines: readonly string[], event: string): string[] =>
	lines.filter((line) => line.includes(`event=${event}`));

describe("OmpStandby hands a child over only when a new one would read the same", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const SECRET = "TEST-standby-secret-value";
	const PROMPT = "TEST prompt body nobody may log";

	interface Places {
		/** The child's HOME. */
		dir: string;
		profile: string;
		/** Two levels below `dir`. */
		cwd: string;
	}

	/** A standby over an in-memory peer asked for a child once, its recipe, and the clock its age is read on. */
	function openRig(setup?: (at: Places) => void) {
		const dir = trackedTempDir(dirs, "jabbu-standby-");
		const profile = join(dir, ".omp", "profiles", "p");
		const cwd = join(dir, "up", "ws");
		mkdirSync(cwd, { recursive: true });
		setup?.({ dir, profile, cwd });
		const time = { ms: 0 };
		const { lines, log } = recordingLog();
		const peers: FakeOmpPeer[] = [];
		const standby = new OmpStandby(join(dir, "standby"), log, () => time.ms);
		const overlay = join(dir, "overlay.yml");
		const baseOverlay = join(dir, "base.yml");
		for (const file of [overlay, baseOverlay]) writeFileSync(file, "a: 1\n");
		const recipe: StandbyRecipe = {
			options: {
				ompExecutable: fakeOmpExecutable(dir),
				cwd,
				model: "fake/alpha",
				overlayConfig: overlay,
				baseOverlayConfig: baseOverlay,
				env: { HOME: dir, OMP_PROFILE: "p", SOME_KEY: SECRET },
				baseEnv: {},
				spawn: (argv, options) => {
					const peer = new FakeOmpPeer();
					peers.push(peer);
					return peer.spawn(argv, options);
				},
			},
			dialogs: true,
			systemPrompt: PROMPT,
			day: "20261222",
		};
		standby.prepare(() => recipe);
		return { dir, profile, cwd, time, lines, peers, standby, recipe, overlay, baseOverlay };
	}

	async function readyStandby(setup?: (at: Places) => void) {
		const rig = openRig(setup);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 1, "the standby child to be ready");
		return rig;
	}
	type Rig = Awaited<ReturnType<typeof readyStandby>>;

	const put = (path: string, text = "changed\n") => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	const withOptions = (rig: Rig, options: Partial<StandbyRecipe["options"]>): StandbyRecipe => ({
		...rig.recipe,
		options: { ...rig.recipe.options, ...options },
	});
	const file =
		(path: (rig: Rig) => string) =>
		(rig: Rig): undefined => {
			put(path(rig));
		};

	const changes: ReadonlyArray<readonly [part: string, change: (rig: Rig) => StandbyRecipe | undefined]> = [
		["omp", (rig) => void writeFileSync(rig.recipe.options.ompExecutable, "#!/bin/sh\necho omp/20.0.0\n")],
		["args", (rig) => withOptions(rig, { model: "fake/beta" })],
		["args", (rig) => ({ ...rig.recipe, dialogs: false })],
		["prompt", (rig) => ({ ...rig.recipe, systemPrompt: `${PROMPT}!` })],
		["cwd", (rig) => withOptions(rig, { cwd: join(rig.dir, "other") })],
		["env", (rig) => withOptions(rig, { env: { ...rig.recipe.options.env, SOME_KEY: `${SECRET}2` } })],
		["day", (rig) => ({ ...rig.recipe, day: "20261223" })],
		["baseOverlay", file((rig) => rig.baseOverlay)],
		["overlay", file((rig) => rig.overlay)],
		["config.yml", file((rig) => join(rig.profile, "agent/config.yml"))],
		["models.yml", file((rig) => join(rig.profile, "agent/models.yml"))],
		["mcp.json", file((rig) => join(rig.profile, "agent/mcp.json"))],
		[".env", file((rig) => join(rig.profile, "agent/.env"))],
		["secret-placeholder.key", file((rig) => join(rig.profile, "agent/secret-placeholder.key"))],
		["plugins/installed_plugins.json", file((rig) => join(rig.profile, "plugins/installed_plugins.json"))],
		["plugins/omp-plugins.lock.json", file((rig) => join(rig.profile, "plugins/omp-plugins.lock.json"))],
		["marketplaces.json", file((rig) => join(rig.profile, "marketplaces.json"))],
		["skills", file((rig) => join(rig.profile, "agent/skills/new/SKILL.md"))],
		["managed-skills", file((rig) => join(rig.profile, "agent/managed-skills/new/SKILL.md"))],
		["extensions", file((rig) => join(rig.profile, "agent/extensions/new.ts"))],
		["cwd/AGENTS.md", file((rig) => join(rig.cwd, "AGENTS.md"))],
		["cwd/CLAUDE.md", file((rig) => join(rig.cwd, "CLAUDE.md"))],
		["cwd/.omp", file((rig) => join(rig.cwd, ".omp/config.yml"))],
	];
	for (const [index, [part, change]] of changes.entries())
		test(`AC-2 (${index}): a changed ${part} starts cold and logs that name only`, async () => {
			const rig = await readyStandby();
			const recipe = change(rig) ?? rig.recipe;
			expect(rig.standby.claim(recipe)).toBeUndefined();
			expect(eventsOf(rig.lines, "standby_missed")).toEqual([
				expect.stringContaining(`event=standby_missed reason=key key=${part}`),
			]);
			await rig.standby.stop("test");
			expect(rig.peers[0]?.signals).toEqual(["SIGTERM"]);
			for (const text of [SECRET, PROMPT, "changed"]) expect(rig.lines.join("\n")).not.toContain(text);
		});

	for (const [part, dir] of [
		["skills", (rig: Rig) => join(rig.profile, "agent/skills")],
		["cwd/.omp/skills", (rig: Rig) => join(rig.cwd, ".omp/skills")],
	] as const)
		test(`AC-2: a skill body edited in place under ${part} is a change too`, async () => {
			const rig = await readyStandby();
			await rig.standby.stop("test");
			const skill = join(dir(rig), "kept/SKILL.md");
			put(skill, "one");
			rig.standby.prepare(() => rig.recipe);
			await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "the second child to be ready");
			put(skill, "one, edited");
			expect(rig.standby.claim(rig.recipe)).toBeUndefined();
			expect(eventsOf(rig.lines, "standby_missed").at(-1)).toMatch(new RegExp(`reason=key key=${part}( |$)`));
			await rig.standby.close();
		});

	/** The child is refused over `part`, the only thing the line names. */
	const refusedOver = (rig: Rig, part: string) => {
		expect(rig.standby.claim(rig.recipe)).toBeUndefined();
		expect(eventsOf(rig.lines, "standby_missed").map((line) => line.split("event=")[1])).toEqual([
			`standby_missed reason=key key=${part}`,
		]);
	};

	const edits: ReadonlyArray<readonly [part: string, path: (at: Places) => string]> = [
		["extensions", (at) => join(at.profile, "agent/extensions/foo/index.ts")],
		["cwd/.omp/extensions", (at) => join(at.cwd, ".omp/extensions/bar.ts")],
		["home/.agents/skills", (at) => join(at.dir, ".agents/skills/a/SKILL.md")],
		["cwd/.claude/skills", (at) => join(at.cwd, ".claude/skills/a/SKILL.md")],
		["cwd/.agents/skills", (at) => join(at.cwd, ".agents/skills/a/SKILL.md")],
		// The rest of what omp reads at start only.
		["extensions", (at) => join(at.profile, "agent/extensions/foo/src/deep/lib.ts")],
		["extensions", (at) => join(at.profile, "agent/extensions/@at.ts")],
		["hooks", (at) => join(at.profile, "agent/hooks/pre/bash.ts")],
		["tools", (at) => join(at.profile, "agent/tools/t/index.ts")],
		["agents", (at) => join(at.profile, "agent/agents/a.md")],
		["config.yaml", (at) => join(at.profile, "agent/config.yaml")],
		["settings.json", (at) => join(at.profile, "agent/settings.json")],
		[".mcp.json", (at) => join(at.profile, "agent/.mcp.json")],
		["skills.lock.json", (at) => join(at.profile, "agent/skills.lock.json")],
		["../.env", (at) => join(at.profile, ".env")],
		["plugins/package.json", (at) => join(at.profile, "plugins/package.json")],
		["home/.env", (at) => join(at.dir, ".env")],
		["home/.agent/skills", (at) => join(at.dir, ".agent/skills/a/SKILL.md")],
		["cwd/.env", (at) => join(at.cwd, ".env")],
		["cwd/mcp.json", (at) => join(at.cwd, "mcp.json")],
		["cwd/.mcp.json", (at) => join(at.cwd, ".mcp.json")],
		["cwd/.claude/mcp.json", (at) => join(at.cwd, ".claude/mcp.json")],
		["cwd/.claude/.mcp.json", (at) => join(at.cwd, ".claude/.mcp.json")],
		["cwd/.codex/config.toml", (at) => join(at.cwd, ".codex/config.toml")],
		["cwd/opencode.json", (at) => join(at.cwd, "opencode.json")],
		["cwd/opencode.jsonc", (at) => join(at.cwd, "opencode.jsonc")],
		["cwd/.opencode/opencode.json", (at) => join(at.cwd, ".opencode/opencode.json")],
		["cwd/.opencode/opencode.jsonc", (at) => join(at.cwd, ".opencode/opencode.jsonc")],
		["cwd/.omp/hooks", (at) => join(at.cwd, ".omp/hooks/post/bash.ts")],
		["cwd/.omp/tools", (at) => join(at.cwd, ".omp/tools/t.ts")],
		["cwd/.omp/agents", (at) => join(at.cwd, ".omp/agents/a.md")],
		["cwd/.agent/skills", (at) => join(at.cwd, ".agent/skills/a/SKILL.md")],
		["cwd/.codex/skills", (at) => join(at.cwd, ".codex/skills/a/SKILL.md")],
		["cwd/.opencode/skills", (at) => join(at.cwd, ".opencode/skills/a/SKILL.md")],
		["cwd/../.omp/skills", (at) => join(at.cwd, "../.omp/skills/a/SKILL.md")],
		["cwd/../.agents/skills", (at) => join(at.cwd, "../.agents/skills/a/SKILL.md")],
		["cwd/../.agent/skills", (at) => join(at.cwd, "../.agent/skills/a/SKILL.md")],
		["cwd/../.claude/skills", (at) => join(at.cwd, "../.claude/skills/a/SKILL.md")],
		["cwd/../.omp/agents", (at) => join(at.cwd, "../.omp/agents/a.md")],
		["cwd/../.omp/skills.lock.json", (at) => join(at.cwd, "../.omp/skills.lock.json")],
		["cwd/../.omp/plugins/installed_plugins.json", (at) => join(at.cwd, "../.omp/plugins/installed_plugins.json")],
		["cwd/../.omp/plugins", (at) => join(at.cwd, "../.omp/plugins/node_modules/p/index.ts")],
	];
	test.each(edits)("a file edited in place under %s starts cold and logs that name only", async (part, path) => {
		const rig = await readyStandby((at) => put(path(at), "one"));
		put(path(rig), "one, edited");
		refusedOver(rig, part);
		await rig.standby.close();
	});

	const configured: ReadonlyArray<
		readonly [part: string, config: string, text: (path: string) => string, file: string]
	> = [
		["config:extensions", "agent/config.yml", (path) => `extensions:\n  - ${path}\n`, "index.ts"],
		["config:extensions", "agent/settings.json", (path) => JSON.stringify({ extensions: [path] }), "lib/a.ts"],
		["config:skills", "agent/config.yml", (path) => `skills:\n  customDirectories: ["${path}"]\n`, "a/SKILL.md"],
	];
	for (const [part, config, text, file] of configured)
		for (const path of ["~/elsewhere", "../../elsewhere"])
			test(`${file} in ${path}, a ${part} entry of ${config}, edited in place is a change too`, async () => {
				const rig = await readyStandby((at) => {
					put(join(at.profile, config), text(path));
					put(join(at.dir, "elsewhere", file), "one");
				});
				put(join(rig.dir, "elsewhere", file), "one, edited");
				refusedOver(rig, part);
				await rig.standby.close();
			});

	test("an extension named by its file is watched with the files beside it", async () => {
		const rig = await readyStandby((at) => {
			put(join(at.profile, "agent/config.yml"), "extensions: [~/elsewhere/main.ts]\n");
			for (const name of ["main.ts", "helper.ts"]) put(join(at.dir, "elsewhere", name), "one");
		});
		put(join(rig.dir, "elsewhere/helper.ts"), "one, edited");
		refusedOver(rig, "config:extensions");
		await rig.standby.close();
	});

	test("the folder installed_plugins.json points to is watched", async () => {
		const at = (rig: Places) => join(rig.dir, "cache/pm/1.0.0");
		const rig = await readyStandby((places) => {
			const plugins = { "pm@mk": [{ scope: "user", installPath: at(places), version: "1.0.0" }] };
			put(join(places.profile, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
			put(join(at(places), "skills/a/SKILL.md"), "one");
		});
		put(join(at(rig), "skills/a/SKILL.md"), "one, edited");
		refusedOver(rig, "plugins");
		await rig.standby.close();
	});

	describe("a plugin linked into plugins/node_modules", () => {
		const linked = (at: Places) => join(at.profile, "plugins/node_modules/@s/p");
		const plugin = (at: Places) => {
			for (const file of ["index.ts", "src/lib.ts", "node_modules/dep/index.js", ".git/HEAD", "sub/.git", "sub/a.ts"])
				put(join(at.dir, "repo", file), "one");
			// Leads back up to where it is: walked once, not for ever.
			symlinkSync("..", join(at.dir, "repo/src/loop"));
			mkdirSync(dirname(linked(at)), { recursive: true });
			symlinkSync(join(at.dir, "repo"), linked(at));
		};

		test.each(["index.ts", "src/lib.ts"])("%s edited in the linked repository starts cold", async (file) => {
			const rig = await readyStandby(plugin);
			put(join(rig.dir, "repo", file), "one, edited");
			refusedOver(rig, "plugins");
			await rig.standby.close();
		});

		test("the link moved to another folder starts cold, even over the very same files", async () => {
			const rig = await readyStandby((at) => {
				plugin(at);
				mkdirSync(join(at.dir, "copy/src"), { recursive: true });
				for (const file of ["index.ts", "src/lib.ts"]) linkSync(join(at.dir, "repo", file), join(at.dir, "copy", file));
			});
			rmSync(linked(rig));
			symlinkSync(join(rig.dir, "copy"), linked(rig));
			refusedOver(rig, "plugins");
			await rig.standby.close();
		});

		test("nothing changed but its dependencies, its history or a repository inside it: the child is handed over", async () => {
			const rig = await readyStandby(plugin);
			for (const file of ["node_modules/dep/index.js", ".git/HEAD", "sub/a.ts"])
				put(join(rig.dir, "repo", file), "one, edited");
			const client = rig.standby.claim(rig.recipe);
			expect(client).toBeDefined();
			await client?.stop();
		});
	});

	test("a working directory that is the home directory itself still has its own skills", async () => {
		const skill = (at: Places) => join(at.dir, ".omp/skills/a/SKILL.md");
		const rig = await readyStandby((at) => put(skill(at), "one"));
		await rig.standby.stop("test");
		const recipe = withOptions(rig, { cwd: rig.dir });
		rig.standby.prepare(() => recipe);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "the child in the home directory");
		put(skill(rig), "one, edited");
		expect(rig.standby.claim(recipe)).toBeUndefined();
		expect(eventsOf(rig.lines, "standby_missed").at(-1)).toMatch(/ reason=key key=cwd\/\.omp\/skills$/);
		await rig.standby.close();
	});

	const repositories: ReadonlyArray<readonly [part: string, own: (at: Places) => string]> = [
		["extensions", (at) => join(at.profile, "agent/extensions/foo")],
		["config:extensions", (at) => join(at.dir, "elsewhere/foo")],
	];
	test.each(repositories)("%s: one that is a repository of its own is watched like any other", async (part, own) => {
		const rig = await readyStandby((at) => {
			put(join(at.profile, "agent/config.yml"), "extensions: [~/elsewhere]\n");
			for (const file of [".git/HEAD", "index.ts"]) put(join(own(at), file), "one");
		});
		put(join(own(rig), "index.ts"), "one, edited");
		refusedOver(rig, part);
		await rig.standby.close();
	});

	// Both ways and several names, for whether the folder or the file is read first is up to the file system.
	const moves = ["a", "lib", "src", "z"].flatMap((sub) => [
		[`${sub}/index.ts`, "index.ts"],
		["index.ts", `${sub}/index.ts`],
	]);
	test.each(moves)("%s of an extension moved to %s, itself unchanged, is a change", async (from, to) => {
		const foo = (at: Places) => join(at.profile, "agent/extensions/foo");
		const rig = await readyStandby((at) => {
			put(join(foo(at), from), "one");
			mkdirSync(dirname(join(foo(at), to)), { recursive: true });
		});
		renameSync(join(foo(rig), from), join(foo(rig), to));
		refusedOver(rig, "extensions");
		await rig.standby.close();
	});

	describe("what omp keeps outside the agent folder is looked for where omp does, not beside that folder", () => {
		const moved: ReadonlyArray<readonly [part: string, file: string, env: Record<string, string>]> = [
			["plugins", ".omp/plugins/node_modules/p/index.ts", {}],
			["plugins/omp-plugins.lock.json", ".omp/plugins/omp-plugins.lock.json", {}],
			["../.env", ".omp/.env", {}],
			["marketplaces.json", ".omp/marketplaces.json", {}],
			["xdg/plugins", "data/omp/profiles/p/plugins/node_modules/p/index.ts", { OMP_PROFILE: "p" }],
			["xdg/plugins", "data/omp/plugins/node_modules/p/index.ts", {}],
		];
		test.each(moved)("%s: %s edited in place", async (part, path, env) => {
			const rig = await readyStandby((at) => put(join(at.dir, path), "one"));
			await rig.standby.stop("test");
			const agent: Record<string, string> =
				env.OMP_PROFILE === undefined ? { PI_CODING_AGENT_DIR: join(rig.dir, "custom/agent") } : {};
			const recipe = withOptions(rig, {
				env: { HOME: rig.dir, XDG_DATA_HOME: join(rig.dir, "data"), ...agent, ...env },
			});
			rig.standby.prepare(() => recipe);
			await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "the child of that layout");
			put(join(rig.dir, path), "one, edited");
			expect(rig.standby.claim(recipe)).toBeUndefined();
			expect(eventsOf(rig.lines, "standby_missed").at(-1)?.split(" key=")[1]).toBe(part);
			await rig.standby.close();
		});
	});

	describe("inputs that cannot be compared", () => {
		const foo = (at: Places) => join(at.profile, "agent/extensions/foo");
		const many = (at: Places) => {
			mkdirSync(foo(at), { recursive: true });
			for (let i = 0; i <= 2_000; i++) writeFileSync(join(foo(at), `${i}.ts`), "");
		};
		const loop = (at: Places) => {
			mkdirSync(foo(at), { recursive: true });
			symlinkSync("self", join(foo(at), "self"));
		};
		const locked = (at: Places) => {
			mkdirSync(join(foo(at), "locked"), { recursive: true });
			chmodSync(join(foo(at), "locked"), 0);
		};
		const cases = [
			["limit", "more than 2,000 files", many],
			["unreadable", "a link to itself", loop],
			["unreadable", "a folder without permission", locked],
		] as const;
		const told = (rig: Pick<Rig, "lines">) => rig.lines.filter((line) => line.includes("key=extensions"));

		for (const [reason, name, setup] of cases) {
			const skip = setup === locked && process.getuid?.() === 0; // root reads everything
			test.skipIf(skip)(`${name}: no child is started, told once with ${reason}, until it is gone`, async () => {
				const rig = openRig(setup);
				for (let sweep = 0; sweep < 3; sweep++) rig.standby.prepare(() => rig.recipe);
				expect(rig.standby.claim(rig.recipe)).toBeUndefined();
				expect(rig.peers).toHaveLength(0);
				expect(told(rig)).toEqual([expect.stringContaining(`reason=${reason} key=extensions`)]);

				if (setup === locked) chmodSync(join(foo(rig), "locked"), 0o700);
				rmSync(foo(rig), { recursive: true });
				rig.standby.prepare(() => rig.recipe);
				await until(() => eventsOf(rig.lines, "standby_ready").length === 1, "a child once it can be compared");
				await rig.standby.close();
			});

			test.skipIf(skip)(`${name} appearing under a ready child: not handed over, told once`, async () => {
				const rig = await readyStandby();
				setup(rig);
				expect(rig.standby.claim(rig.recipe)).toBeUndefined();
				for (let sweep = 0; sweep < 3; sweep++) rig.standby.prepare(() => rig.recipe);
				expect(rig.peers).toHaveLength(1);
				expect(told(rig)).toEqual([expect.stringContaining(`event=standby_missed reason=${reason} key=extensions`)]);
				if (setup === locked) chmodSync(join(foo(rig), "locked"), 0o700);
				await rig.standby.close();
			});
		}
	});

	test("the same inputs hand the child over once, and its directory goes when it exits", async () => {
		const rig = await readyStandby();
		const client = rig.standby.claim(rig.recipe);
		expect(client?.pid).toBe(4242);
		expect(rig.standby.claim(rig.recipe)).toBeUndefined();
		expect(eventsOf(rig.lines, "standby_missed").at(-1)).toContain("reason=empty");
		await rig.standby.stop("test");
		expect(rig.peers[0]?.signals).toEqual([]); // no longer ours to end
		expect(readdirSync(rig.standby.root)).toHaveLength(1);
		await client?.stop();
		expect(readdirSync(rig.standby.root)).toEqual([]);
	});

	test("a child past 60 minutes, or dead, is not handed over; preparing again replaces it", async () => {
		const old = await readyStandby();
		old.time.ms += STANDBY_MAX_AGE_MS + 1;
		expect(old.standby.claim(old.recipe)).toBeUndefined();
		expect(eventsOf(old.lines, "standby_missed").at(-1)).toContain("reason=age");
		await old.standby.close();

		const rig = await readyStandby();
		rig.time.ms += STANDBY_SETTLE_MS;
		rig.peers[0]?.exit(1);
		await until(() => readdirSync(rig.standby.root).length === 0, "the exit to be noticed");
		expect(rig.standby.claim(rig.recipe)).toBeUndefined();
		expect(eventsOf(rig.lines, "standby_missed").at(-1)).toContain("reason=dead");
		rig.standby.prepare(() => rig.recipe);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "a replacement");
		rig.standby.prepare(() => rig.recipe); // nothing changed: the child stays
		expect(rig.peers).toHaveLength(2);
		await rig.standby.close();
		rig.standby.prepare(() => rig.recipe);
		await rig.standby.stop("test");
		expect(rig.peers).toHaveLength(2); // closed for good
	});

	const gone = (rig: Rig) => until(() => readdirSync(rig.standby.root).length === 0, "the exit to be noticed");

	test("files that keep changing under a new child, as an extension writing beside itself does, pause it for 10 minutes", async () => {
		const state = (rig: Rig, text: string) => put(join(rig.profile, "agent/extensions/foo/state.json"), text);
		const rig = await readyStandby();
		state(rig, "written while it started");
		for (let sweep = 0; sweep < 3; sweep++) rig.standby.prepare(() => rig.recipe);
		await gone(rig);
		rig.time.ms += STANDBY_PAUSE_MS - 1;
		rig.standby.prepare(() => rig.recipe);
		expect(rig.peers).toHaveLength(1);
		expect(eventsOf(rig.lines, "standby_failed").map((line) => line.split("event=")[1])).toEqual([
			"standby_failed reason=key key=extensions",
		]);
		rig.time.ms += 1;
		rig.standby.prepare(() => rig.recipe);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "a child after the pause");
		// Later than a minute it is an edit like any other, and so is another recipe at any time: replaced at once.
		rig.time.ms += STANDBY_SETTLE_MS;
		state(rig, "edited by the owner");
		rig.standby.prepare(() => rig.recipe);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 3, "a child after the edit");
		rig.standby.prepare(() => withOptions(rig, { model: "fake/beta" }));
		await until(() => eventsOf(rig.lines, "standby_ready").length === 4, "a child for the other model");
		await rig.standby.close();
	});

	test("a child that dies within a minute of being ready is not started again for 10 minutes", async () => {
		const rig = await readyStandby();
		rig.time.ms += STANDBY_SETTLE_MS - 1;
		rig.peers[0]?.exit(1);
		await gone(rig);
		// Judged when it died, not when a sweep comes by.
		rig.time.ms += STANDBY_PAUSE_MS - 1;
		for (let sweep = 0; sweep < 3; sweep++) rig.standby.prepare(() => rig.recipe);
		expect(rig.peers).toHaveLength(1);
		expect(eventsOf(rig.lines, "standby_failed")).toHaveLength(1);
		rig.time.ms += 1;
		rig.standby.prepare(() => rig.recipe);
		await until(() => eventsOf(rig.lines, "standby_ready").length === 2, "a child after the pause");
		await rig.standby.close();
	});

	test("a child we ended, or one already handed over, may die at once without a pause", async () => {
		const ended = await readyStandby();
		await ended.standby.stop("test");
		await gone(ended);
		ended.standby.prepare(() => ended.recipe);
		await until(() => eventsOf(ended.lines, "standby_ready").length === 2, "a child after our own stop");
		await ended.standby.close();

		const given = await readyStandby();
		expect(given.standby.claim(given.recipe)).toBeDefined();
		given.peers[0]?.exit(1);
		await gone(given);
		given.standby.prepare(() => given.recipe);
		await until(() => eventsOf(given.lines, "standby_ready").length === 2, "a child after the handed-over one died");
		for (const { lines } of [ended, given]) expect(eventsOf(lines, "standby_failed")).toEqual([]);
		await given.standby.close();
	});

	test("host pressure keeps it away for a while; a drain until it is cancelled", async () => {
		const rig = await readyStandby();
		expect(await rig.standby.release()).toBe(true);
		expect(await rig.standby.release()).toBe(false);
		rig.standby.prepare(() => rig.recipe);
		expect(rig.peers).toHaveLength(1);
		rig.time.ms += STANDBY_PAUSE_MS;
		rig.standby.hold(true);
		rig.standby.prepare(() => rig.recipe);
		expect(rig.peers).toHaveLength(1);
		rig.standby.hold(false);
		rig.standby.prepare(() => rig.recipe);
		await until(() => rig.peers.length === 2, "a child after the pause");
		await rig.standby.close();
		expect(rig.peers[1]?.signals).toEqual(["SIGTERM"]);
	});
});

describe("standby child through the driver factory and the daemon", () => {
	const THREAD = (n: number) => `discord/ch/${CHANNEL}/t/90000000000000000${n}`;
	let home: TestHome;
	let omp: StandbyOmp;
	let rec: RecordingLog;
	let drivers: OmpSessionDriver[];
	let standby: OmpStandby;
	let daemon: Daemon | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-standby-home-");
		omp = new StandbyOmp(home.dir);
		home.config = { ...home.config, ompExecutable: omp.path, promptLanguage: "ko" };
		rec = recordingLog();
		drivers = [];
		daemon = undefined;
		standby = new OmpStandby(join(home.dir, "standby"), rec.log);
	});

	afterEach(async () => {
		await daemon?.stop();
		for (const driver of drivers) await driver.stop();
		await standby.close();
		omp.killAll();
		home.remove();
	});

	const ready = (count = 1) =>
		until(() => eventsOf(rec.lines, "standby_ready").length === count, `standby child ${count} to be ready`);
	const lastPid = (): number => omp.spawns.at(-1)?.pid ?? 0;

	function depsOf(over: Partial<BotDriverFactoryDeps> = {}): BotDriverFactoryDeps {
		return {
			getConfig: () => home.config,
			secretsDir: join(home.dir, "secrets"),
			personaFiles: {
				persona: join(home.dir, "workspace", "persona.md"),
				soul: join(home.dir, "workspace", "soul.md"),
				owner: join(home.dir, "workspace", "owner.md"),
				secrets: { secretsDir: join(home.dir, "secrets"), configFile: home.config.configPath },
			},
			onPersonaError: () => {},
			clock,
			log: rec.log,
			ompModel: {},
			cwdFor: () => home.config.workspaceDir,
			peerTouched: () => false,
			floorsSurfaceFor: () => ({}),
			hostToolsFor: () => [],
			answerDialogsFor: () => async () => undefined,
			rotationContextFor: () => null,
			botRpcEnv: () => ({ env: { OMP_WIKI_NOTE_DISABLE: "1" } }),
			standby,
			...over,
		};
	}

	const sessionDir = (name: string) => join(home.dir, "sessions", name, "e1");

	async function opened(deps: BotDriverFactoryDeps, origin: string, dir: string): Promise<OmpSessionDriver> {
		const driver = createBotDriverFactory(deps)(origin, dir, { standby: true });
		drivers.push(driver);
		await driver.start();
		await driver.openSession();
		return driver;
	}

	const nextFinal = (driver: OmpSessionDriver): Promise<OmpFinal> => {
		const { promise, resolve } = Promise.withResolvers<OmpFinal>();
		driver.onFinal(resolve);
		return within(promise, 4_000, "the turn to end");
	};

	test("AC-1: without standbyOmp a new conversation starts one child, with the arguments and frames it always had", async () => {
		const { standby: _off, ...deps } = depsOf({ hostToolsFor: () => [probe(() => "x")] });
		const dir = sessionDir("off");
		const driver = await opened(deps, THREAD(1), dir);
		expect(driver.adopted).toBe(false);
		expect(omp.spawns.map((entry) => entry.argv)).toEqual([
			[
				"--mode",
				"rpc-ui",
				"--no-title",
				"--session-dir",
				dir,
				"--config",
				join(import.meta.dir, "..", "src", "omp", "hosted-overlay.yml"),
				"--append-system-prompt",
				join(dir, "system-prompt.md"),
			],
		]);
		expect(omp.frames(lastPid())).toEqual(["negotiate_protocol", "set_host_tools", "set_ask_dialog", "open_session"]);
		expect(eventsOf(rec.lines, "standby_")).toEqual([]);
		expect(idleKeepOptions(home.config, undefined, undefined).standby).toBeUndefined();
	});

	const probe = (answer: () => string): HostToolDef => ({
		name: "probe",
		label: "probe",
		description: "probe",
		parameters: {},
		execute: async () => answer(),
	});

	test("AC-3: the first turn of a handed-over child reaches the new conversation's tool and dialog, never the expected one's", async () => {
		const asked: string[] = [];
		const deps = depsOf({
			hostToolsFor: (origin) => {
				asked.push(`tools ${origin}`);
				return [probe(() => `probe of ${origin}`)];
			},
			answerDialogsFor: (origin) => async () => {
				asked.push(`dialog ${origin}`);
				return { confirmed: true };
			},
		});
		const keeper = createStandbyKeeper(deps, standby, () => [THREAD(1)]);
		keeper.prepare(THREAD(1));
		await ready();
		const pid = lastPid();
		expect(omp.frames(pid)).toEqual(["negotiate_protocol"]);
		expect(asked).toEqual([]);

		const driver = await opened(deps, THREAD(2), sessionDir("two"));
		expect(driver.adopted).toBe(true);
		expect(driver.pid).toBe(pid);
		expect(omp.spawns).toHaveLength(1);
		expect(omp.frames(pid)).toEqual(["negotiate_protocol", "set_host_tools", "set_ask_dialog", "open_session"]);
		for (const text of ["use [tool]", "then [ask]"]) {
			const final = nextFinal(driver);
			await driver.prompt(text);
			expect((await final).text).toBe(`answer from ${pid}`);
		}
		const answered = omp.journal.filter((entry) => /host_tool_result|extension_ui_response/.test(entry.type));
		expect(answered).toMatchObject([
			{ type: "host_tool_result", result: { content: [{ type: "text", text: `probe of ${THREAD(2)}` }] } },
			{ type: "extension_ui_response", confirmed: true },
		]);
		expect(asked).toEqual([`tools ${THREAD(2)}`, `dialog ${THREAD(2)}`]);
		// The new session directory holds what a cold start leaves there.
		expect(readFileSync(join(sessionDir("two"), "system-prompt.md"), "utf8").length).toBeGreaterThan(0);
	});

	test("AC-5: a resumed session, a lane, a monitor, a task and an agy conversation start their own child", async () => {
		const deps = depsOf();
		const keeper = createStandbyKeeper(deps, standby, () => [THREAD(1)]);
		keeper.prepare(THREAD(1));
		await ready();
		const standbyPid = lastPid();
		const resumed = sessionDir("resumed");
		mkdirSync(resumed, { recursive: true });
		writeFileSync(join(resumed, "old.jsonl"), "{}\n");
		const cases: ReadonlyArray<readonly [string, string]> = [
			[THREAD(3), resumed],
			["jabbu/work/lane-1", sessionDir("lane")],
			["jabbu/mon/m1", sessionDir("monitor")],
			["jabbu/task/T-1", sessionDir("task")],
		];
		for (const [origin, dir] of cases) {
			const driver = await opened(deps, origin, dir);
			expect(driver.adopted).toBe(false);
			expect(driver.pid).not.toBe(standbyPid);
		}
		// A caller that does not offer the retry (recovery, skill review) never gets it either.
		const plain = createBotDriverFactory(deps)(THREAD(4), sessionDir("plain"));
		drivers.push(plain);
		await plain.start();
		expect(plain.adopted).toBe(false);
		const agy: JabbuConfig = { ...home.config, agent: "agy", agyExecutable: "/bin/true" };
		const agyDeps = depsOf({ getConfig: () => agy });
		drivers.push(createBotDriverFactory(agyDeps)(THREAD(5), sessionDir("agy"), { standby: true }));
		expect(eventsOf(rec.lines, "standby_claimed")).toEqual([]);
		expect(aliveNotZombie(standbyPid)).toBe(true);
		// A bot whose conversations now run agy needs no omp child.
		createStandbyKeeper(agyDeps, standby, () => [THREAD(1)]).prepare();
		await standby.stop("test");
		expect(aliveNotZombie(standbyPid)).toBe(false);
	});

	test("a pinned /resume session never takes it, and an edited owner document replaces it", async () => {
		const deps = depsOf();
		const keeper = createStandbyKeeper(deps, standby, () => [THREAD(1)]);
		keeper.prepare();
		await ready();
		writeFileSync(join(home.dir, "workspace", "owner.md"), "TEST owner note\n");
		keeper.prepare();
		await ready(2);
		expect(eventsOf(rec.lines, "standby_stopped").at(-1)).toContain("reason=key");
		const offered: Array<boolean | undefined> = [];
		const store = openBotStore(join(home.dir, "pinned.db"), clock);
		try {
			const row = store.ensureOrigin(THREAD(2), sessionDir("pinned"));
			const guard = {
				store,
				originKey: THREAD(2),
				clock,
				log: rec.log,
				driverFactory: (_origin: string, dir: string, options?: DriverStartOptions) => {
					offered.push(options?.standby);
					return new FakeOmpDriver({ sessionDir: dir });
				},
				checkSessionLease: async () => ({ status: "free" as const }),
			};
			await openOriginWithBudget(guard, row, undefined);
			await openOriginWithBudget(guard, { ...row, sessionFile: "/old/e1/s.jsonl" }, undefined).catch(() => undefined);
			await openOriginWithBudget(guard, row, "/old/e1/s.jsonl").catch(() => undefined);
			expect(offered).toEqual([true, false, false]);
		} finally {
			store.close();
		}
		const after = await opened(deps, THREAD(2), sessionDir("after-edit"));
		expect(after.adopted).toBe(true);
	});

	test("a conversation begun elsewhere costs only itself: the child stays where most of them begin", async () => {
		const BODY = `discord/ch/${CHANNEL}`;
		const deps = depsOf({ floorsSurfaceFor: (origin) => (origin === BODY ? { inlineChannel: true } : {}) });
		const begun = [THREAD(1), THREAD(2)];
		const keeper = createStandbyKeeper(deps, standby, () => begun);
		const begin = async (origin: string, name: string) => {
			begun.unshift(origin);
			const { adopted } = await opened(deps, origin, sessionDir(name));
			keeper.prepare(origin);
			return adopted;
		};
		keeper.prepare();
		await ready();
		expect(await begin(BODY, "body")).toBe(false);
		await ready(2);
		expect(await begin(THREAD(3), "three")).toBe(true);
		await ready(3);
		// Once most begin in the channel body, that is where the next one is expected.
		for (const _ of Array(4)) begun.unshift(BODY);
		keeper.prepare(BODY);
		await ready(4);
		expect(await begin(BODY, "body-2")).toBe(true);
	});

	test("on a tie the next conversation is expected where the last one began", async () => {
		const deps = depsOf({ floorsSurfaceFor: (origin) => (origin.includes("/t/") ? {} : { inlineChannel: true }) });
		createStandbyKeeper(deps, standby, () => [`discord/ch/${CHANNEL}`, THREAD(1)]).prepare();
		await ready();
		expect((await opened(deps, `discord/ch/${CHANNEL}`, sessionDir("tie"))).adopted).toBe(true);
	});

	test("AC-7: a mailbox that is stopping does not replace a failed standby child with a cold one", async () => {
		const deps = depsOf();
		createStandbyKeeper(deps, standby, () => [THREAD(1)]).prepare();
		await ready();
		const pid = lastPid();
		omp.failAt(pid, "open_session");
		const store = openBotStore(join(home.dir, "stopping.db"), clock);
		try {
			const guard = {
				store,
				originKey: THREAD(2),
				clock,
				log: rec.log,
				driverFactory: createBotDriverFactory(deps),
				checkSessionLease: async () => ({ status: "free" as const }),
			};
			const row = store.ensureOrigin(THREAD(2), sessionDir("stopping"));
			await expect(openOriginWithBudget(guard, row, undefined, () => true)).rejects.toThrow();
			expect(omp.spawns).toHaveLength(1);
			expect(aliveNotZombie(pid)).toBe(false);
			expect(eventsOf(rec.lines, "standby_cold_retry")).toHaveLength(0);
			expect(readSessionCreateBudget(store, THREAD(2))?.failures ?? 0).toBe(0);
		} finally {
			store.close();
		}
	});

	test("AC-6: of two conversations opened at once one takes the child and the other starts cold", async () => {
		const deps = depsOf();
		createStandbyKeeper(deps, standby, () => [THREAD(1)]).prepare();
		await ready();
		const pid = lastPid();
		const pair = await Promise.all([
			opened(deps, THREAD(2), sessionDir("a")),
			opened(deps, THREAD(3), sessionDir("b")),
		]);
		expect(pair.map((driver) => driver.adopted).sort()).toEqual([false, true]);
		expect(new Set(pair.map((driver) => driver.pid)).size).toBe(2);
		expect(pair.find((driver) => driver.adopted)?.pid).toBe(pid);
		expect(omp.spawns).toHaveLength(2);
	});

	test("AC-7: stop, another key and close leave no process, also while the child is still starting", async () => {
		omp.holdReady(true);
		const deps = depsOf();
		const keeper = createStandbyKeeper(deps, standby, () => [THREAD(1)]);
		keeper.prepare();
		await until(() => omp.spawns.length === 1, "the first start");
		await within(standby.stop("test"), 4_000, "stop() of a starting child");
		expect(omp.running).toEqual([]);

		keeper.prepare();
		await until(() => omp.spawns.length === 2, "the second start");
		omp.holdReady(false);
		home.config = { ...home.config, thinking: "high" };
		keeper.prepare();
		await ready();
		expect(omp.spawns).toHaveLength(3);
		expect(omp.running).toEqual([lastPid()]);
		expect(omp.spawns.at(-1)?.argv).toContain("high");

		await within(keeper.close(), 4_000, "close()");
		expect(omp.running).toEqual([]);
		expect(readdirSync(standby.root).filter((name) => name !== "prompt")).toEqual([]);
		// An end on purpose is no failure.
		expect(eventsOf(rec.lines, "standby_failed")).toEqual([]);
	});

	for (const [name, pressure] of [
		["memoryLow", { memoryLow: true, sessionFull: false }],
		["sessionFull", { memoryLow: false, sessionFull: true }],
	] as const)
		test(`AC-7: a sweep under ${name} ends the child although no conversation rests, and starts none`, async () => {
			const keeper = createStandbyKeeper(depsOf(), standby, () => [THREAD(1)]);
			const calm = { memoryLow: false, sessionFull: false };
			const now: { pressure: IdleHostPressure } = { pressure: calm };
			const keep: IdleKeepOptions = { keepResident: true, hostPressure: () => now.pressure, standby: keeper };
			await sweepIdleMailboxes([], keep, rec.log);
			await ready();
			now.pressure = pressure;
			expect(await sweepIdleMailboxes([], keep, rec.log)).toBe(0);
			expect(omp.running).toEqual([]);
			expect(eventsOf(rec.lines, "standby_stopped").at(-1)).toContain("reason=pressure");
			await sweepIdleMailboxes([], keep, rec.log);
			expect(omp.spawns).toHaveLength(1);
		});

	test("AC-7: a resting conversation stays when ending the standby child was enough", async () => {
		const keeper = createStandbyKeeper(depsOf(), standby, () => [THREAD(1)]);
		keeper.prepare();
		await ready();
		const stopped: string[] = [];
		const resting = {
			sweepIdle: async () => false,
			idleCandidate: () => 1,
			stopForPressure: async () => {
				stopped.push("resting");
				return true;
			},
		};
		const hostPressure = () => ({ memoryLow: false, sessionFull: omp.running.length >= 1 });
		await sweepIdleMailboxes([[THREAD(1), resting]], { keepResident: true, hostPressure, standby: keeper }, rec.log);
		expect(stopped).toEqual([]);
		expect(omp.running).toEqual([]);
	});

	describe("AC-8: the standby child never costs other work its place", () => {
		const hostLoad: Partial<HostLoadReader> = { ...IDLE_HOST_LOAD };
		const gate = () => ({
			ceiling: 1,
			list: () => omp.running.map(() => ["omp", "--mode", "rpc-ui"]),
			releaseStandby: () => standby.release(),
		});

		test("a lane start at the ceiling ends it and starts; with nothing to end the start is refused as before", async () => {
			createStandbyKeeper(depsOf(), standby, () => [THREAD(1)]).prepare();
			await ready();
			const repos: string[] = [];
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, { hostLoad, hostSessions: gate() });
			try {
				const lane = await h.manager.start({ title: "needs a slot", cwd: repo, channel: CHANNEL });
				await h.settle();
				expect(h.store.getLane(lane.name)?.status).toBe("working");
				expect(omp.running).toEqual([]);
				const fullHome = join(home.dir, "full");
				mkdirSync(fullHome);
				const full = laneHarness(fullHome, {
					hostLoad,
					hostSessions: { ...gate(), list: () => [["omp", "--mode", "rpc"]] },
				});
				try {
					await expect(full.manager.start({ title: "no slot", cwd: repo, channel: CHANNEL })).rejects.toThrow(
						"시작 거부: 호스트 omp 세션 1개 (상한 1)",
					);
				} finally {
					full.close();
				}
			} finally {
				h.close();
				for (const path of repos) removeRepoAndWorktrees(path);
			}
		});

		test("a delegated run's local candidate passes once it is ended", async () => {
			createStandbyKeeper(depsOf(), standby, () => [THREAD(1)]).prepare();
			await ready();
			const input = { hostLoad, hostSessions: gate(), diskHeadroom: () => roomyDisk };
			expect(
				(await evaluateLocal({ ...input, hostSessions: { ...gate(), releaseStandby: undefined } }, "/", 0)).passed,
			).toBe(false);
			expect((await evaluateLocal(input, "/", 0)).passed).toBe(true);
			expect(omp.running).toEqual([]);
		});
		const roomyDisk = { path: "/", freeBytes: 60 * 2 ** 30, totalBytes: 100 * 2 ** 30 };
	});

	describe("with the daemon", () => {
		const DM = `discord/dm/${OWNER_DM}`;

		/** A started daemon wired as `runDaemon` does with `standbyOmp: true`, its first child ready. */
		async function startDaemon() {
			const transport = new WaitingDiscordTransport();
			const deps: BotDriverFactoryDeps = depsOf({
				cwdFor: (origin) => running.cwdFor(origin),
				peerTouched: (origin) => running.peerTouched(origin),
				floorsSurfaceFor: (origin) => running.floorsSurfaceFor(origin),
				hostToolsFor: (origin) => running.hostToolsFor(origin),
				answerDialogsFor: (origin) => running.answerDialogsFor(origin),
			});
			const keeper = createStandbyKeeper(deps, standby, () => [...running.store.newConversations(STANDBY_HISTORY), DM]);
			const prepared: Array<string | undefined> = [];
			const running: Daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(transport)],
				log: rec.log,
				sweepMs: 3_600_000,
				statfs: ROOMY_STATFS,
				driverFactory: createBotDriverFactory(deps),
				standby: {
					...keeper,
					prepare: (originKey) => {
						prepared.push(originKey);
						keeper.prepare(originKey);
					},
				},
			});
			daemon = running;
			await running.start();
			await ready();
			let asked = 0;
			const ask = async (text: string, pid: () => number | undefined): Promise<void> => {
				asked += 1;
				await running.inject({ origin: DM, asOwner: true, text });
				await transport.waitForPosts((post) => post.includes(`answer from ${pid()}`), asked, 4_000);
			};
			return { running, ask, prepared };
		}
		const budget = () => readSessionCreateBudget((daemon as Daemon).store, DM)?.failures ?? 0;

		test("a new conversation is answered by the child kept ready, and the next one gets its own prepared", async () => {
			const { running, ask } = await startDaemon();
			const pid = lastPid();
			await ask("hello", () => pid);
			expect(eventsOf(rec.lines, "turn_start")[0]).toContain("standby=1");
			await ready(2);
			expect(omp.spawns).toHaveLength(2);
			await ask("again", () => pid);
			expect(eventsOf(rec.lines, "turn_start")[1]).not.toContain("standby");
			await running.stop();
			expect(omp.running).toEqual([]);
		});

		test("a rotated conversation that takes the child over marks its first turn only, and the next child keeps its channel", async () => {
			const { running, ask, prepared } = await startDaemon();
			const pid = lastPid();
			const origin = running.store.ensureOrigin(DM, sessionDir("rotated"));
			running.store.setCursor(rotationCursorKey(DM), String(origin.epoch));
			prepared.length = 0;
			await ask("hello", () => pid);
			expect(eventsOf(rec.lines, "turn_start")[0]).toContain("standby=1");
			expect(prepared).toEqual([undefined]);
			await ready(2);
			await ask("again", () => pid);
			expect(eventsOf(rec.lines, "turn_start")).toHaveLength(2);
			expect(eventsOf(rec.lines, "turn_start")[1]).not.toContain("standby");
			expect(prepared).toHaveLength(1);
		});

		test("a drain ends the child, a cancelled one lets it come back", async () => {
			const { running } = await startDaemon();
			running.setDraining(true);
			await standby.stop("test");
			expect(omp.running).toEqual([]);
			await running.sweep();
			expect(omp.spawns).toHaveLength(1);
			running.setDraining(false);
			await running.sweep();
			await ready(2);
		});

		test("AC-4 ①: a child killed right before the message is not used; the message is answered cold", async () => {
			const { ask } = await startDaemon();
			const pid = lastPid();
			killIfAlive(pid);
			// The next standby child may start before the answer, so the last spawn is not always the one that answers.
			await ask("hello", () => omp.spawns[1]?.pid);
			expect(omp.spawns[1]?.pid).not.toBe(pid);
			expect(budget()).toBe(0);
		});

		for (const [step, frame] of [
			["② while its tools are registered", "set_host_tools"],
			["③ in open_session", "open_session"],
		] as const)
			test(`AC-4 ${step}: a dying child is replaced, the message answered and no failure counted`, async () => {
				const { ask } = await startDaemon();
				const pid = lastPid();
				omp.failAt(pid, frame);
				await ask("hello", () => omp.spawns[1]?.pid);
				expect(aliveNotZombie(pid)).toBe(false);
				expect(omp.frames(pid).at(-1)).toBe(frame);
				expect(eventsOf(rec.lines, "standby_cold_retry")).toHaveLength(1);
				expect(eventsOf(rec.lines, "turn_start")[0]).not.toContain("standby");
				expect(budget()).toBe(0);
			});

		test("AC-4: when the cold child fails as well, the budget counts one failure", async () => {
			const { running } = await startDaemon();
			omp.failAt(0, "open_session");
			await running.inject({ origin: DM, asOwner: true, text: "hello" });
			await until(() => budget() > 0, "the failure to be counted");
			expect(budget()).toBe(1);
			expect(eventsOf(rec.lines, "standby_cold_retry")).toHaveLength(1);
			expect(omp.spawns).toHaveLength(2);
		});
	});

	// Root removes the entry all the same.
	test.skipIf(process.getuid?.() === 0)(
		"a standby directory that cannot be made leaves the daemon running without one, told once",
		async () => {
			const stuck = join(home.dir, "standby");
			await standby.close();
			mkdirSync(join(stuck, "left-over"), { recursive: true });
			chmodSync(stuck, 0o500); // its entry cannot be removed
			const config = JSON.parse(readFileSync(home.config.configPath, "utf8")) as Record<string, unknown>;
			writeFileSync(home.config.configPath, JSON.stringify({ ...config, standbyOmp: true }));
			try {
				const process = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"), { JABBU_SWEEP_MS: "20" });
				await process.waitLog(/event=daemon_ready/);
				// The heartbeat is written every 5s, with the count of the sweeps since.
				await until(() => (readSweepHeartbeat(home.dir)?.seq ?? 0) >= 5, "several sweeps", 15_000);
				process.signal("SIGTERM");
				expect(await process.exited).toBe(0);
				expect(eventsOf(process.logs().split("\n"), "standby_")).toEqual([
					expect.stringMatching(/level=warn.*event=standby_failed/),
				]);
			} finally {
				killSpawned();
				chmodSync(stuck, 0o700);
			}
		},
		30_000,
	);

	test("what a dead daemon left under standby/ goes at the next start", () => {
		const root = join(home.dir, "standby");
		mkdirSync(join(root, "left-over"), { recursive: true });
		new OmpStandby(root, rec.log);
		expect(existsSync(join(root, "left-over"))).toBe(false);
	});
});
