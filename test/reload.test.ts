import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as real from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tasksCommand } from "../src/cli/tasks";
import { type WatchFs, type WatchTimers, watchFiles } from "../src/core/file-watch";
import { reloadGuarded } from "../src/daemon/config-watch";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { LIVE_FIELDS, planReload, RESTART_FIELDS } from "../src/daemon/reload";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { acceptanceItems } from "../src/tasks/docs";
import {
	BOT,
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { killSpawned, runMain, spawnDaemon } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { echoes } from "./helpers/turn-prompt";

describe("reload", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-reload-");
		daemon = undefined;
	});

	afterEach(async () => {
		killSpawned();
		await daemon?.stop();
		home.remove();
	});

	/** Boots a registered `daemon` on the test home (stopped in afterEach); `over` replaces any default option. */
	async function startReloadDaemon(
		bootId: string,
		over: Partial<DaemonOptions> = {},
		lines: string[] = [],
	): Promise<Daemon> {
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		const started = testDaemon({
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			bootId,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			...over,
		});
		daemon = started;
		await started.start();
		return started;
	}

	/** Rewrites config.json with `patch` merged over what makeHome wrote. */
	function patchConfig(patch: Record<string, unknown>): void {
		const path = join(home.dir, "config.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }), { mode: 0o600 });
	}

	/** A socket server at `<homeDir>/jabbu.sock` answering every request with `reply` as one JSON line. */
	function fakeDaemon(homeDir: string, reply: unknown) {
		return Bun.listen({
			unix: join(homeDir, "jabbu.sock"),
			socket: {
				data(socket) {
					socket.write(`${JSON.stringify(reply)}\n`);
				},
			},
		});
	}

	describe("planReload", () => {
		test("live fields follow the file (a removed one is removed); restart-bound and CLI fields are only reported", () => {
			const current = { ...home.config, recallEnabled: false };
			const fresh = {
				...home.config,
				costCap: { dailyUsd: 300 },
				model: "p/m",
				sessionRetentionDays: 7,
			};
			const plan = planReload(current, fresh);
			expect(plan.changed).toEqual(["recallEnabled", "costCap"]);
			expect(plan.restartRequired).toEqual(["model"]);
			expect(plan.cli).toEqual(["sessionRetentionDays"]);
			expect(plan.next.costCap).toEqual({ dailyUsd: 300 });
			expect("recallEnabled" in plan.next).toBe(false);
			expect(plan.next.model).toBeUndefined();
		});

		test("herdr is restart-bound: reported, never applied live", () => {
			const plan = planReload({ ...home.config }, { ...home.config, herdr: {} });
			expect(plan.changed).toEqual([]);
			expect(plan.restartRequired).toEqual(["herdr"]);
			expect(plan.next.herdr).toBeUndefined();
		});

		test("ompConfigOverlay is restart-bound: set, changed or removed, it is reported and never applied live", () => {
			const glm = join(home.dir, "glm.omp.yml");
			for (const [current, fresh] of [
				[undefined, glm],
				[glm, join(home.dir, "other.omp.yml")],
				[glm, undefined],
			] as const) {
				const plan = planReload(
					{ ...home.config, ...(current === undefined ? {} : { ompConfigOverlay: current }) },
					{ ...home.config, ...(fresh === undefined ? {} : { ompConfigOverlay: fresh }) },
				);
				expect(plan.changed).toEqual([]);
				expect(plan.restartRequired).toEqual(["ompConfigOverlay"]);
				expect(plan.next.ompConfigOverlay).toBe(current);
			}
			expect(RESTART_FIELDS).toContain("ompConfigOverlay");
		});

		test("channels is restart-bound: a changed owner is reported and the running one kept", () => {
			expect(RESTART_FIELDS).toContain("channels");
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("expected channels.discord");
			const changed = planReload(
				{ ...home.config },
				{ ...home.config, channels: { discord: { ...discord, ownerUserId: "100000000000000009" } } },
			);
			expect(changed.restartRequired).toEqual(["channels"]);
			expect(changed.next.channels.discord?.ownerUserId).toBe(OWNER);
		});

		test("channels.discord policy keys apply live: guildIds·mentionFreeChannels·requireMention need no restart", () => {
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("expected channels.discord");
			const plan = planReload(
				{ ...home.config },
				{
					...home.config,
					channels: {
						discord: { ...discord, guildIds: [GUILD], mentionFreeChannels: [CHANNEL], requireMention: true },
					},
				},
			);
			expect(plan.changed).toEqual([
				"channels.discord.guildIds",
				"channels.discord.mentionFreeChannels",
				"channels.discord.requireMention",
			]);
			expect(plan.restartRequired).toEqual([]);
			expect(plan.next.channels.discord).toMatchObject({
				ownerUserId: OWNER,
				guildIds: [GUILD],
				mentionFreeChannels: [CHANNEL],
				requireMention: true,
			});
			// A removed live key is removed from `next`, so the adapter falls back to "every server, mention needed only if asked".
			const removed = planReload(
				{ ...home.config, channels: { discord: { ...discord, guildIds: [GUILD], requireMention: true } } },
				{ ...home.config },
			);
			expect(removed.changed).toEqual(["channels.discord.guildIds", "channels.discord.requireMention"]);
			expect(removed.restartRequired).toEqual([]);
			expect(removed.next.channels.discord?.guildIds).toBeUndefined();
			expect(removed.next.channels.discord?.requireMention).toBeUndefined();
		});

		test("any other channels change keeps the restart, even beside a live policy key", () => {
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("expected channels.discord");
			const web = {
				enabled: true,
				ownerEmails: ["owner@example.com"],
				accessTeamDomain: "team.cloudflareaccess.com",
				accessAud: "aud",
			};
			for (const channels of [
				{ discord: { ...discord, peerBots: [{ userId: "200000000000000001", name: "떡" }] } },
				{ discord: { ...discord, botTokenFile: join(home.dir, "secrets", "other-token") } },
				{ discord: { ...discord, logChannelId: CHANNEL } },
				{ discord: { ...discord, guildIds: [GUILD] }, web },
			]) {
				const plan = planReload({ ...home.config }, { ...home.config, channels });
				expect(plan.changed).toEqual([]);
				expect(plan.restartRequired).toEqual(["channels"]);
				expect(plan.next.channels).toEqual(home.config.channels);
			}
			// One boot-bound key beside the live ones: the whole `channels` value stays the started one.
			const mixed = planReload(
				{ ...home.config },
				{
					...home.config,
					channels: {
						discord: { ...discord, guildIds: [GUILD], peerBots: [{ userId: "200000000000000001", name: "떡" }] },
					},
				},
			);
			expect(mixed.changed).toEqual([]);
			expect(mixed.restartRequired).toEqual(["channels"]);
			expect(mixed.next.channels).toEqual(home.config.channels);
		});

		test("hostTools applies live: a changed extraForbiddenPaths is taken without a restart", () => {
			expect(LIVE_FIELDS as readonly string[]).toContain("hostTools");
			const plan = planReload(
				{ ...home.config },
				{ ...home.config, hostTools: { extraForbiddenPaths: ["~/private-hub"] } },
			);
			expect(plan.changed).toEqual(["hostTools"]);
			expect(plan.restartRequired).toEqual([]);
			expect(plan.next.hostTools).toEqual({ extraForbiddenPaths: ["~/private-hub"] });
		});

		test("recallEnabled applies live", () => {
			const plan = planReload({ ...home.config }, { ...home.config, recallEnabled: false });
			expect(plan.changed).toEqual(["recallEnabled"]);
			expect(plan.restartRequired).toEqual([]);
			expect(plan.next.recallEnabled).toBe(false);
		});

		test("costCap applies live: a new ceiling is taken without a restart, a removed one is dropped", () => {
			const added = planReload({ ...home.config }, { ...home.config, costCap: { turnUsd: 20, dailyUsd: 300 } });
			expect(added.changed).toEqual(["costCap"]);
			expect(added.restartRequired).toEqual([]);
			expect(added.next.costCap).toEqual({ turnUsd: 20, dailyUsd: 300 });
			const removed = planReload({ ...home.config, costCap: { dailyUsd: 300 } }, { ...home.config });
			expect(removed.changed).toEqual(["costCap"]);
			expect(removed.next.costCap).toBeUndefined();
		});

		test("r47 C-F7: reordering keys reports no change and no restart, live or restart-bound", () => {
			const current = {
				...home.config,
				dashboard: { port: 8080, herdrWebUrl: "https://board.example.com" },
				dispatchHosts: { wsl: { ssh: "wsl", workDir: "/srv/w" } },
			};
			const fresh = {
				...home.config,
				dashboard: { herdrWebUrl: "https://board.example.com", port: 8080 },
				dispatchHosts: { wsl: { workDir: "/srv/w", ssh: "wsl" } },
			};
			const plan = planReload(current, fresh);
			expect(plan.changed).toEqual([]);
			expect(plan.restartRequired).toEqual([]);
			expect(plan.cli).toEqual([]);
			const nested = planReload(
				{
					...home.config,
					dashboard: { port: 8080, usageLimits: { omp: [["omp", "--x"]], agy: ["agy"] } },
				},
				{
					...home.config,
					dashboard: { usageLimits: { agy: ["agy"], omp: [["omp", "--x"]] }, port: 8080 },
				},
			);
			expect(nested.changed).toEqual([]);
			expect(nested.restartRequired).toEqual([]);
		});
	});

	test("jabbu-pocket reload applies a live field and refreshes last-good; an invalid file keeps the running config", async () => {
		const transport = new WaitingDiscordTransport();
		daemon = await startReloadDaemon("boot-reload", { channels: [discordBinding(transport)] });
		// boot: daemon_ready recorded the config it started with
		expect(JSON.parse(readFileSync(join(home.dir, "config.json.last-good"), "utf8")).channels.discord.ownerUserId).toBe(
			OWNER,
		);

		patchConfig({ recallEnabled: false, model: "p/m" });
		const reloaded = await runMain(home.dir, ["reload"]);
		expect(reloaded.code).toBe(0);
		expect(reloaded.stdout).toBe("config_reloaded changed=recallEnabled restart_required=model cli=-\n");

		const lastGood = join(home.dir, "config.json.last-good");
		// model is restart-bound and was never booted on: this file is not a rollback target yet
		expect(JSON.parse(readFileSync(lastGood, "utf8")).model).toBeUndefined();
		patchConfig({ model: undefined });
		const liveOnly = await runMain(home.dir, ["reload"]);
		expect(liveOnly.stdout).toContain("restart_required=-");
		expect(JSON.parse(readFileSync(lastGood, "utf8")).recallEnabled).toBe(false); // fully applied: refreshed
		expect(statSync(lastGood).mode & 0o777).toBe(0o600);
		writeFileSync(join(home.dir, "config.json"), "{ not json", { mode: 0o600 });
		const broken = await runMain(home.dir, ["reload"]);
		expect(broken.code).toBe(1);
		expect(broken.stderr).toContain("reload failed, config unchanged: config_invalid_json");
		expect(readFileSync(lastGood, "utf8")).not.toContain("not json"); // a failed reload never becomes the rollback target
	});

	/** Boots a daemon on `home.config` for the reload tests below (same shape as the main reload test). */
	async function bootDaemonForReload(): Promise<void> {
		const transport = new WaitingDiscordTransport();
		daemon = await startReloadDaemon("boot-reload", { channels: [discordBinding(transport)] });
	}

	test("r47 C-F4: reload succeeds when the token file's permissions drifted after boot", async () => {
		await bootDaemonForReload();
		chmodSync(join(home.dir, "secrets/discord-bot-token"), 0o644);
		patchConfig({ recallEnabled: false });
		const reloaded = await runMain(home.dir, ["reload"]);
		expect(reloaded.code).toBe(0);
		expect(reloaded.stdout).toBe("config_reloaded changed=recallEnabled restart_required=- cli=-\n");
	});

	test("r47 C-F5: reload prints new config warnings on a second line, keeping the first line's shape", async () => {
		await bootDaemonForReload();
		patchConfig({ recallEnabled: false, recorrdsRepo: "/r/records" });
		const reloaded = await runMain(home.dir, ["reload"]);
		expect(reloaded.code).toBe(0);
		expect(reloaded.stdout).toBe(
			"config_reloaded changed=recallEnabled restart_required=- cli=-\nconfig_warnings: recorrdsRepo (unknown_key)\n",
		);
	});

	test("r45 F2: a reload refused by an old daemon names its version instead of blaming the config", async () => {
		const server = fakeDaemon(home.dir, { ok: false, error: "unknown op", version: "0.1.0" });
		try {
			const refused = await runMain(home.dir, ["reload"]);
			expect(refused.code).toBe(1);
			expect(refused.stderr).toBe("reload refused by an older daemon: unknown op (daemon version 0.1.0)\n");
		} finally {
			server.stop(true);
		}
	});

	test("a throw after the config swap reports a partial reload: the new config stays live and last-good is not refreshed", async () => {
		const lines: string[] = [];
		daemon = await startReloadDaemon("boot-reload-partial", {}, lines);
		const running = daemon;
		const lastGood = join(home.dir, "config.json.last-good");
		const before = readFileSync(lastGood, "utf8");
		patchConfig({ recallEnabled: false });
		const store = running.store;
		const setLogChannel = store.setLogChannel.bind(store);
		store.setLogChannel = () => {
			throw new Error("store closed");
		};
		try {
			expect(running.reloadConfig("ipc")).toEqual({ ok: false, error: "store closed", partial: true });
			expect(() =>
				reloadGuarded(
					running,
					createLogger({ sink: (line) => void lines.push(line), clock: { now: () => Date.now() }, redact }),
					"sighup",
				),
			).not.toThrow();
			const partial = lines.filter((line) => line.includes("event=config_reload_partial"));
			expect(partial).toHaveLength(2);
			expect(partial[0]).toContain("field=logChannelId");
			expect(partial[0]).toContain("store closed");
			const cli = await runMain(home.dir, ["reload"]);
			expect(cli.code).toBe(1);
			expect(cli.stderr).toContain(
				"reload partially applied: store closed — check the running config; restart to apply cleanly",
			);
			expect(readFileSync(lastGood, "utf8")).toBe(before); // the half-applied file never becomes the rollback target
		} finally {
			store.setLogChannel = setLogChannel;
		}
		// The swap already happened: the running config is the new one, so reloading the same file changes nothing.
		expect(running.reloadConfig("ipc")).toMatchObject({ ok: true, changed: [] });
	});

	describe("peer bot policy reload", () => {
		const PEER = "200000000000000001";
		const THREAD = "700000000000000001";

		test("peerHopLimit is a live field", () => {
			const plan = planReload({ ...home.config }, { ...home.config, peerHopLimit: { turns: 1, windowMinutes: 5 } });
			expect(plan.changed).toEqual(["peerHopLimit"]);
			expect(plan.restartRequired).toEqual([]);
			expect(plan.next.peerHopLimit).toEqual({ turns: 1, windowMinutes: 5 });
		});

		test("a reload reaches the running Discord adapter: the hop limit applies to the next peer message", async () => {
			const transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("home without channels.discord");
			daemon = await startReloadDaemon("boot-reload-peer", {
				config: { ...home.config, channels: { discord: { ...discord, peerBots: [{ userId: PEER, name: "떡" }] } } },
				channels: [discordBinding(transport, { peerBots: [{ userId: PEER, name: "떡" }] })],
			});
			let seq = 0n;
			const peerPost = async (): Promise<string> => {
				seq += 1n;
				const id = String(710_000_000_000_000_000n + seq);
				await transport.emitMessage({
					id,
					channel_id: THREAD,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: `<@${BOT}> 검토 부탁`,
					type: 0,
				});
				return `${CHANNEL}:${id}`;
			};
			const row = (key: string) => daemon?.store.getInbound(key);
			const peerBots = [{ userId: PEER, name: "떡" }];
			// peerBots lives under channels.discord (restart-bound): the file keeps the same list, only the cap changes.
			const path = join(home.dir, "config.json");
			const writeFile = (top: Record<string, unknown>) => {
				const base = JSON.parse(readFileSync(path, "utf8"));
				base.channels.discord.peerBots = peerBots;
				delete base.peerHopLimit;
				writeFileSync(path, JSON.stringify({ ...base, ...top }), { mode: 0o600 });
			};

			expect(row(await peerPost())?.peerUserId).toBe(PEER); // default cap: 3 turns

			writeFile({ peerHopLimit: { turns: 1, windowMinutes: 30 } });
			expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["peerHopLimit"] });
			expect(row(await peerPost())).toBeUndefined(); // the reloaded limit (1 turn) caps the thread

			writeFile({});
			expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["peerHopLimit"] });
			expect(row(await peerPost())?.peerUserId).toBe(PEER); // limit removed: back to the default
		});
	});

	test("a reload carries the Discord channel policy to the running adapter: an unmentioned server root is taken once its channel is mention-free", async () => {
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("home without channels.discord");
		const started = { ...discord, mentionFreeChannels: [] };
		const fileDiscord = { ...started, botTokenFile: "secrets/discord-bot-token" };
		patchConfig({ channels: { discord: fileDiscord } });
		daemon = await startReloadDaemon("boot-reload-channel-policy", {
			config: { ...home.config, channels: { discord: started } },
			channels: [discordBinding(transport)],
		});
		const row = (id: string) => daemon?.store.getInbound(`${CHANNEL}:${id}`);
		await transport.emitMessage(
			ownerMessage("600000000000000101", "멘션 없이", { channel_id: CHANNEL, guild_id: GUILD }),
		);
		expect(row("600000000000000101")).toBeUndefined(); // no mention-free channel at boot: an unmentioned root is not addressed
		patchConfig({ channels: { discord: { ...fileDiscord, mentionFreeChannels: [CHANNEL] } } });
		expect(daemon.reloadConfig("ipc")).toMatchObject({
			ok: true,
			changed: ["channels.discord.mentionFreeChannels"],
			restartRequired: [],
		});
		await transport.emitMessage(
			ownerMessage("600000000000000102", "멘션 없이 둘", { channel_id: CHANNEL, guild_id: GUILD }),
		);
		expect(row("600000000000000102")?.textRef).toBe("멘션 없이 둘");
	});

	test("reloading a config that turns wikiNotes on backfills the last three days of done tasks", async () => {
		const root = mkdtempSync(join(tmpdir(), "jabbu-reload-wiki-"));
		const repos: string[] = [];
		try {
			const client = join(root, "client");
			mkdirSync(join(client, "integrations", "omp"), { recursive: true });
			writeFileSync(join(client, "integrations", "omp", "omp-wiki-session-note.py"), "# fake client\n");
			const agentDir = join(root, "agent");
			const outbox = join(agentDir, "wiki-outbox");
			const outboxIds = (): string[] =>
				existsSync(outbox)
					? readdirSync(outbox)
							.filter((name) => name.endsWith(".json"))
							.map((name) => name.slice(0, -".json".length))
					: [];
			const clock = { now: () => Date.now() };
			const sessions = new FakeSessionStore();
			daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(new WaitingDiscordTransport())],
				clock,
				log: createLogger({ sink: () => undefined, clock, redact }),
				bootId: "boot-reload-wiki",
				sweepMs: 3_600_000,
				gateSweepMs: 0,
				taskSweepMs: 0,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			await daemon.start();
			// Notes off at boot: closing a task writes nothing.
			const repo = makeRepo(repos);
			const row = daemon.store.tasks.register({
				title: "로그 회전",
				risk: "L2",
				originKey: `discord/ch/${CHANNEL}/t/600000000000000300`,
				threadRef: `${CHANNEL}:600000000000000300`,
				host: null,
				repo,
				acceptance: acceptanceItems(["로그가 회전된다"]),
			});
			daemon.store.tasks.transition(row.taskId, "review", "bot");
			expect(await tasksCommand(["close", row.taskId, "--as", "done"], home.dir)).toBe(0);
			expect(outboxIds()).toEqual([]);
			// Turning the notes on by reload backfills it (the reload backfill is fire-and-forget).
			patchConfig({ wikiNotes: { client, agentDir } });
			expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["wikiNotes"] });
			const id = `jabbu-task-${row.taskId}`;
			const deadline = Date.now() + 5_000;
			while (!outboxIds().includes(id)) {
				if (Date.now() > deadline) throw new Error("reload backfill did not write the task note");
				// sleep-ok: polls for the fire-and-forget reload backfill with a deadline
				await Bun.sleep(25);
			}
			expect(JSON.parse(readFileSync(join(outbox, `${id}.json`), "utf8")).title).toBe("작업 결과: 로그 회전");
		} finally {
			for (const repo of repos) rmSync(repo, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reloading a config that turns herdr on answers restartRequired with herdr", async () => {
		daemon = await startReloadDaemon("boot-reload-herdr");
		patchConfig({ herdr: {} });
		const result = daemon.reloadConfig("ipc");
		expect(result).toMatchObject({ ok: true, restartRequired: ["herdr"] });
	});

	describe("boot last-good", () => {
		async function boot(bootConfigText: string | undefined): Promise<string[]> {
			const lines: string[] = [];
			daemon = await startReloadDaemon("boot-last-good", { bootConfigText }, lines);
			return lines;
		}
		const lastGood = () => join(home.dir, "config.json.last-good");

		test("records exactly the text loadConfig read; a file changed after loadConfig is never recorded", async () => {
			const loaded = readFileSync(join(home.dir, "config.json"), "utf8");
			patchConfig({ model: "p/unvalidated" }); // edited between loadConfig and Daemon.start
			const lines = await boot(loaded);
			expect(existsSync(lastGood())).toBe(false);
			expect(lines.some((l) => l.includes("event=last_good_config_skipped reason=config_changed_since_boot"))).toBe(
				true,
			);
			await daemon?.stop();
			writeFileSync(join(home.dir, "config.json"), loaded, { mode: 0o600 });
			await boot(loaded);
			expect(readFileSync(lastGood(), "utf8")).toBe(loaded);
		});

		test("without the text loadConfig read the reason is config_unreadable and nothing is recorded", async () => {
			const lines = await boot(undefined);
			expect(existsSync(lastGood())).toBe(false);
			expect(Object.keys(daemon?.status() ?? {})).not.toContain("configDigest");
			expect(lines.some((l) => l.includes("event=last_good_config_skipped reason=config_unreadable"))).toBe(true);
		});
	});

	test("real daemon process: SIGHUP reloads config.json instead of stopping", async () => {
		const spawned = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"));
		await spawned.waitLog(/event=daemon_ready/);
		// sleep-ok: lets run.ts finish the boot-window catch-up check, so this save is applied by SIGHUP
		await Bun.sleep(500);
		patchConfig({ recallEnabled: false, idleTimeoutMinutes: 45 });
		spawned.signal("SIGHUP");
		const line = await spawned.waitLog(/event=config_reloaded/);
		expect(line).toContain("trigger=sighup");
		expect(line).toContain("changed=recallEnabled");
		expect(line).toContain("restart_required=idleTimeoutMinutes");
		expect(JSON.parse((await runMain(home.dir, ["status", "--json"])).stdout)).toMatchObject({ daemonRunning: true });
		spawned.signal("SIGTERM");
		expect(await spawned.exited).toBe(0);
	}, 20_000);

	test("real daemon process: a config change saved during boot is applied once the watcher starts", async () => {
		const gate = join(home.dir, "start-gate");
		spawnSync("mkfifo", [gate]);
		const spawned = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"), { JABBU_TEST_START_GATE: gate });
		// `runtime_booted` is logged after `bootConfigText` was read but before the start gate opens, so a save here
		// lands in the window the watcher never sees (r58 config-reload F1).
		await spawned.waitLog(/event=runtime_booted/);
		patchConfig({ recallEnabled: false });
		await writeFile(gate, "go\n");
		const line = await spawned.waitLog(/event=config_reloaded/);
		expect(line).toContain("trigger=watch");
		expect(line).toContain("changed=recallEnabled");
		// The `config_reloaded` line is logged before the reload records last-good: wait for the file.
		const deadline = Date.now() + 5_000;
		while (!existsSync(join(home.dir, "config.json.last-good"))) {
			if (Date.now() > deadline) throw new Error("boot-window reload did not record last-good");
			// sleep-ok: polls for the last-good write that follows the config_reloaded line, with a deadline
			await Bun.sleep(25);
		}
		expect(readFileSync(join(home.dir, "config.json.last-good"), "utf8")).toBe(
			readFileSync(join(home.dir, "config.json"), "utf8"),
		);
		spawned.signal("SIGTERM");
		expect(await spawned.exited).toBe(0);
	}, 20_000);

	test("AC-9 (T-20261115-03): a reloaded lanes.models.middle reaches the next [TASK] through the running daemon's dispatch tool", async () => {
		const transport = new WaitingDiscordTransport();
		const live = { herdr: {} };
		patchConfig({ ...live, lanes: { models: { middle: "a/one" } } });
		daemon = await startReloadDaemon("boot-reload-tier", {
			config: { ...home.config, ...live, lanes: { models: { middle: "a/one" } } },
			channels: [discordBinding(transport)],
		});
		const running = daemon;
		await transport.emitMessage(ownerMessage("600000000000000001", "[TASK] 등록해줘"));
		await transport.waitForPosts((text) => echoes("[TASK] 등록해줘")(text));
		// Fixture: the ledger records the worker model the real tool path hands it. The repo is a plain directory, so the
		// start stops at `git worktree add` (before any herdr call) and the registration is undone.
		const ledger = running.store.tasks;
		const register = ledger.register.bind(ledger);
		const models: Array<string | null | undefined> = [];
		ledger.register = (input) => {
			models.push(input.worker?.model);
			return register(input);
		};
		// The tool is taken once, before the reload: only a per-call read of the config can see the new model.
		const tool = running.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		if (tool === undefined) throw new Error("dispatch tool missing");
		const repo = mkdtempSync(join(tmpdir(), "jabbu-reload-tier-"));
		try {
			const register1 = () =>
				tool.execute(
					{ task: "구현", taskSpec: { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo } },
					{ signal: new AbortController().signal },
				);
			expect(await register1()).toStartWith("시작 실패: 기준 ref를 찾을 수 없습니다: HEAD");
			patchConfig({ ...live, lanes: { models: { middle: "b/two" } } });
			expect(running.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["lanes"] });
			expect(await register1()).toStartWith("시작 실패: 기준 ref를 찾을 수 없습니다: HEAD");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
		expect(models).toEqual(["a/one", "b/two"]);
	});

	test("AC-4 (T-20261127-06): a reloaded idStart numbers the next [TASK] through the running daemon's dispatch tool", async () => {
		const transport = new WaitingDiscordTransport();
		const live = { herdr: {} };
		patchConfig({ ...live, idStart: 1 });
		daemon = await startReloadDaemon("boot-reload-idstart", {
			config: { ...home.config, ...live, idStart: 1, hostSessionCeiling: 0 }, // 0: the host's own omp sessions never refuse
			channels: [discordBinding(transport)],
		});
		const running = daemon;
		await transport.emitMessage(ownerMessage("600000000000000001", "[TASK] 등록해줘"));
		await transport.waitForPosts((text) => echoes("[TASK] 등록해줘")(text));
		// Fixture: the ledger records the worker model the real tool path hands it. The repo is a plain directory, so the
		// start stops at `git worktree add` (before any herdr call) and the registration is undone.
		const ledger = running.store.tasks;
		const register = ledger.register.bind(ledger);
		const starts: Array<number | undefined> = [];
		ledger.register = (input) => {
			starts.push(input.idStart);
			return register(input);
		};
		// The tool is taken once, before the reload: only a per-call read of the config can see the new start.
		const tool = running.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		if (tool === undefined) throw new Error("dispatch tool missing");
		const repo = mkdtempSync(join(tmpdir(), "jabbu-reload-idstart-"));
		try {
			const register1 = () =>
				tool.execute(
					{ task: "구현", taskSpec: { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo } },
					{ signal: new AbortController().signal },
				);
			expect(await register1()).toStartWith("시작 실패: 기준 ref를 찾을 수 없습니다: HEAD");
			patchConfig({ ...live, idStart: 101 });
			expect(running.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["idStart"] });
			expect(await register1()).toStartWith("시작 실패: 기준 ref를 찾을 수 없습니다: HEAD");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
		expect(starts).toEqual([1, 101]);
	});

	test("qa-z #29: a reload logs the new file's config warnings and carries them", async () => {
		const lines: string[] = [];
		daemon = await startReloadDaemon("boot-reload-warn", {}, lines);
		expect(lines.filter((line) => line.includes("event=config_warning"))).toEqual([]);
		patchConfig({ peerHopLimitt: { turns: 1 } });
		expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: true });
		const warned = lines.filter((line) => line.includes("event=config_warning"));
		expect(warned).toHaveLength(1);
		expect(warned[0]).toContain("field=peerHopLimitt");
		expect(warned[0]).toContain("reason=unknown_key");
	});

	const configDigestOfText = (text: string) => createHash("sha256").update(text).digest("hex");
	const configFieldsOf = (d: Daemon) => {
		const report = d.status();
		return { digest: report.configDigest, error: report.configError, restart: report.restartRequired };
	};
	const throwOnStoreWrite = () => {
		throw new Error("xoxb-TEST-0 boom");
	};

	test("status reports the applied config body, the last reload's error and the held-back restart keys", async () => {
		const boot = readFileSync(join(home.dir, "config.json"), "utf8");
		daemon = await startReloadDaemon("boot-config-digest", { bootConfigText: boot });
		expect(configFieldsOf(daemon)).toEqual({ digest: configDigestOfText(boot), error: undefined, restart: undefined });
		expect(JSON.stringify(daemon.status())).not.toMatch(/"configError"|"restartRequired"/);
		patchConfig({ model: "p/restart-bound" });
		const held = readFileSync(join(home.dir, "config.json"), "utf8");
		expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: true, restartRequired: ["model"] });
		expect(configFieldsOf(daemon)).toEqual({ digest: configDigestOfText(held), error: undefined, restart: ["model"] });
		writeFileSync(join(home.dir, "config.json"), "{ not json", { mode: 0o600 });
		expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: false });
		expect(configFieldsOf(daemon)).toMatchObject({ digest: configDigestOfText(held), restart: ["model"] });
		expect(configFieldsOf(daemon).error).toMatch(/^[\s\S]{0,200}$/); // 채워졌고 200자 이하
		writeFileSync(join(home.dir, "config.json"), boot, { mode: 0o600 });
		expect(daemon.reloadConfig("ipc")).toMatchObject({ restartRequired: [] });
		expect(configFieldsOf(daemon)).toEqual({ digest: configDigestOfText(boot), error: undefined, restart: undefined });
		patchConfig({ recallEnabled: true });
		const store = daemon.store;
		const setLogChannel = store.setLogChannel.bind(store);
		store.setLogChannel = throwOnStoreWrite;
		try {
			expect(daemon.reloadConfig("ipc")).toMatchObject({ ok: false, partial: true });
		} finally {
			store.setLogChannel = setLogChannel;
		}
		const { configDigest, configError } = daemon.status();
		expect(configDigest).toBe(configDigestOfText(boot));
		expect(configError).toContain("부분 적용: [REDACTED]");
		expect(configError).not.toContain("xoxb-TEST-0");
	});
});

// `reloadGuarded` (SIGHUP trigger): a throw inside `reloadConfig` is logged, never a fatal exit.
/** A daemon whose reload either throws (a closed or busy store) or succeeds, over a capturing log. */
function harness(reloadConfig: () => unknown): {
	daemon: Daemon;
	lines: string[];
	log: ReturnType<typeof createLogger>;
} {
	const lines: string[] = [];
	const log = createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact });
	return { daemon: { reloadConfig } as unknown as Daemon, lines, log };
}

test("a throw inside reloadConfig is logged as config_reload_failed, not thrown", () => {
	const { daemon, lines, log } = harness(() => {
		throw new Error("db is closed");
	});
	expect(() => reloadGuarded(daemon, log, "sighup")).not.toThrow();
	const failed = lines.filter((line) => line.includes("event=config_reload_failed"));
	expect(failed).toHaveLength(1);
	expect(failed[0]).toContain("trigger=sighup");
	expect(failed[0]).toContain("db is closed");
});

test("a clean reload logs no config_reload_failed", () => {
	const { daemon, lines, log } = harness(() => ({ ok: true, changed: [], restartRequired: [], cli: [] }));
	reloadGuarded(daemon, log, "sighup");
	expect(lines.some((line) => line.includes("event=config_reload_failed"))).toBe(false);
});

describe("file-watch", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	function tmp(): string {
		const dir = mkdtempSync(join(tmpdir(), "file-watch-"));
		dirs.push(dir);
		return dir;
	}

	/** Fake timers: a debounce timeout is fired by the test, never by the clock. */
	function fakeTimers(): WatchTimers & { fire(): void; fireInterval(): void; timeouts: number; cleared: number } {
		let timeout: (() => void) | undefined;
		let interval: (() => void) | undefined;
		const state = {
			timeouts: 0,
			cleared: 0,
			setTimeout(fn: () => void) {
				state.timeouts++;
				timeout = fn;
				return "t";
			},
			clearTimeout() {
				state.cleared++;
				timeout = undefined;
			},
			setInterval(fn: () => void) {
				interval = fn;
				return "i";
			},
			clearInterval() {
				interval = undefined;
			},
			fire() {
				const fn = timeout;
				timeout = undefined;
				fn?.();
			},
			fireInterval() {
				interval?.();
			},
		};
		return state;
	}

	/** Fake fs: files are a map; `emit` raises a directory event; watchers are recorded. */
	function fakeFs(files: Map<string, string>) {
		const listeners = new Map<string, (event: string, filename: string | null) => void>();
		const errorHandlers = new Map<string, (error: unknown) => void>();
		const closed: string[] = [];
		const fs: WatchFs = {
			watch(dir, _options, listener) {
				listeners.set(dir, listener);
				return {
					close: () => void closed.push(dir),
					on: (_event, handler) => void errorHandlers.set(dir, handler),
				};
			},
			readFileSync(path) {
				const text = files.get(path);
				if (text === undefined) throw new Error("ENOENT");
				return new TextEncoder().encode(text);
			},
			statSync(path) {
				const text = files.get(path);
				if (text === undefined) throw new Error("ENOENT");
				return { isFile: () => true, size: text.length, mtimeMs: 0 };
			},
		};
		return {
			fs,
			closed,
			emit: (dir: string, filename: string | null) => listeners.get(dir)?.("change", filename),
			fail: (dir: string, error: unknown) => errorHandlers.get(dir)?.(error),
		};
	}

	test("ignores events for other file names", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const timers = fakeTimers();
		const seen: string[][] = [];
		watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
		fake.emit("/h", "config.json.last-good");
		expect(timers.timeouts).toBe(0);
		files.set("/h/config.json", "b");
		fake.emit("/h", "config.json");
		timers.fire();
		expect(seen).toEqual([["/h/config.json"]]);
	});

	test("ignores re-save with identical content", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const timers = fakeTimers();
		const seen: string[][] = [];
		watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
		fake.emit("/h", "config.json");
		timers.fire();
		expect(seen).toEqual([]);
	});

	test("rename replace (missing then recreated) notifies once", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const timers = fakeTimers();
		const seen: string[][] = [];
		watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
		files.delete("/h/config.json");
		fake.emit("/h", null);
		files.set("/h/config.json", "b");
		fake.emit("/h", "config.json");
		expect(timers.cleared).toBe(1); // the second event restarted the debounce
		timers.fire();
		expect(seen).toEqual([["/h/config.json"]]);
	});

	test("no onChange after close", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const timers = fakeTimers();
		const seen: string[][] = [];
		const watcher = watchFiles({ paths: ["/h/config.json"], onChange: (c) => seen.push([...c]), fs: fake.fs, timers });
		files.set("/h/config.json", "b");
		fake.emit("/h", "config.json");
		watcher.close();
		watcher.close();
		timers.fire();
		timers.fireInterval();
		watcher.check();
		expect(seen).toEqual([]);
		expect(fake.closed).toEqual(["/h"]);
	});

	test("onChange throw goes to onError and watching continues", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const timers = fakeTimers();
		const errors: unknown[] = [];
		let calls = 0;
		const watcher = watchFiles({
			paths: ["/h/config.json"],
			onChange: () => {
				calls++;
				throw new Error("boom");
			},
			onError: (e) => errors.push(e),
			fs: fake.fs,
			timers,
		});
		files.set("/h/config.json", "b");
		watcher.check();
		watcher.check(); // same broken content: not reported again
		expect(calls).toBe(1);
		expect(errors).toHaveLength(1);
		files.set("/h/config.json", "c");
		fake.emit("/h", "config.json");
		timers.fire();
		expect(calls).toBe(2);
	});

	test("watch failure reports onError and check() still covers", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const timers = fakeTimers();
		const errors: unknown[] = [];
		const seen: string[][] = [];
		const fs: WatchFs = {
			...fakeFs(files).fs,
			watch() {
				throw new Error("ENOENT dir");
			},
		};
		const watcher = watchFiles({
			paths: ["/h/config.json"],
			onChange: (c) => seen.push([...c]),
			onError: (e) => errors.push(e),
			fs,
			timers,
		});
		expect(errors).toHaveLength(1);
		files.set("/h/config.json", "b");
		timers.fireInterval();
		expect(seen).toEqual([["/h/config.json"]]);
		files.set("/h/config.json", "c");
		watcher.check();
		expect(seen).toHaveLength(2);
	});

	test("watcher error event reports onError and closes only that directory watcher", () => {
		const files = new Map([["/h/config.json", "a"]]);
		const fake = fakeFs(files);
		const errors: unknown[] = [];
		watchFiles({
			paths: ["/h/config.json"],
			onChange: () => {},
			onError: (e) => errors.push(e),
			fs: fake.fs,
			timers: fakeTimers(),
		});
		fake.fail("/h", new Error("EMFILE"));
		expect(errors).toHaveLength(1);
		expect(fake.closed).toEqual(["/h"]);
	});

	test("real fs.watch notifies a changed file", async () => {
		const dir = tmp();
		const file = join(dir, "config.json");
		writeFileSync(file, "a");
		const ready = Promise.withResolvers<void>();
		const changed = Promise.withResolvers<readonly string[]>();
		const watcher = watchFiles({
			paths: [file],
			debounceMs: 20,
			onChange: (paths) => changed.resolve(paths),
			fs: {
				watch: (d, o, l) => {
					const w = real.watch(d, o, l);
					ready.resolve();
					return w;
				},
				readFileSync: real.readFileSync,
				statSync: real.statSync,
			},
		});
		try {
			await ready.promise;
			writeFileSync(file, "b");
			const timeout = new Promise<never>((_, reject) => {
				// sleep-ok: upper bound of an event wait, not a delay
				setTimeout(() => reject(new Error("no change within 5s")), 5000).unref();
			});
			expect(await Promise.race([changed.promise, timeout])).toEqual([file]);
		} finally {
			watcher.close();
		}
	});
});
