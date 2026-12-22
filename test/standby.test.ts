import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JabbuConfig } from "../src/config";
import {
	type IdleHostPressure,
	type IdleKeepOptions,
	idleKeepOptions,
	sweepIdleMailboxes,
} from "../src/core/idle-keep";
import { openOriginWithBudget, readSessionCreateBudget } from "../src/core/mailbox-session-guard";
import type { DriverStartOptions } from "../src/core/mailbox-types";
import { openBotStore } from "../src/core/origin";
import {
	type BotDriverFactoryDeps,
	createBotDriverFactory,
	createStandbyKeeper,
	latestConversation,
} from "../src/daemon/bot-driver";
import type { Daemon } from "../src/daemon/daemon";
import { evaluateLocal } from "../src/dispatch/host-picker";
import { createLogger, type Logger } from "../src/log";
import type { OmpFinal, OmpSessionDriver } from "../src/omp/driver";
import { OmpStandby, STANDBY_MAX_AGE_MS, STANDBY_PAUSE_MS, type StandbyRecipe } from "../src/omp/standby";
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

	/** A ready standby over an in-memory peer, its recipe, and the clock its age is read on. */
	async function readyStandby() {
		const dir = trackedTempDir(dirs, "jabbu-standby-");
		const profile = join(dir, ".omp", "profiles", "p");
		const cwd = join(dir, "ws");
		mkdirSync(cwd);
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
		await until(() => eventsOf(lines, "standby_ready").length === 1, "the standby child to be ready");
		return { dir, profile, cwd, time, lines, peers, standby, recipe, overlay, baseOverlay };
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
		const keeper = createStandbyKeeper(deps, standby, () => undefined);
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
		const keeper = createStandbyKeeper(deps, standby, () => undefined);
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
		createStandbyKeeper(agyDeps, standby, () => THREAD(1)).prepare();
		await standby.stop("test");
		expect(aliveNotZombie(standbyPid)).toBe(false);
	});

	test("a pinned /resume session never takes it, and an edited owner document replaces it", async () => {
		const deps = depsOf();
		const keeper = createStandbyKeeper(deps, standby, () => THREAD(1));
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

	test("AC-7: a mailbox that is stopping does not replace a failed standby child with a cold one", async () => {
		const deps = depsOf();
		createStandbyKeeper(deps, standby, () => THREAD(1)).prepare();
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
		createStandbyKeeper(deps, standby, () => THREAD(1)).prepare();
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
		const keeper = createStandbyKeeper(deps, standby, () => THREAD(1));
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
			const keeper = createStandbyKeeper(depsOf(), standby, () => THREAD(1));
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
		const keeper = createStandbyKeeper(depsOf(), standby, () => THREAD(1));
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
			createStandbyKeeper(depsOf(), standby, () => THREAD(1)).prepare();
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
			createStandbyKeeper(depsOf(), standby, () => THREAD(1)).prepare();
			await ready();
			const input = { hostLoad, hostSessions: gate(), diskHeadroom: () => roomyDisk };
			expect(
				(await evaluateLocal({ ...input, hostSessions: { ...gate(), releaseStandby: undefined } }, "/", 0, "")).passed,
			).toBe(false);
			expect((await evaluateLocal(input, "/", 0, "")).passed).toBe(true);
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
			const running: Daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(transport)],
				log: rec.log,
				sweepMs: 3_600_000,
				statfs: ROOMY_STATFS,
				driverFactory: createBotDriverFactory(deps),
				standby: createStandbyKeeper(deps, standby, () => latestConversation(running.store) ?? DM),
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
			return { running, ask };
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

	test("what a dead daemon left under standby/ goes at the next start", () => {
		const root = join(home.dir, "standby");
		mkdirSync(join(root, "left-over"), { recursive: true });
		new OmpStandby(root, rec.log);
		expect(existsSync(join(root, "left-over"))).toBe(false);
	});
});
