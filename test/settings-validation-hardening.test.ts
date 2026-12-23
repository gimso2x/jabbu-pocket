import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { runDoctor } from "../src/daemon/doctor";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	BOT,
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-settings-");
});
afterEach(() => {
	home.remove();
});

/** Rewrites config.json with `patch` merged over what makeHome wrote. */
function patchConfig(patch: Record<string, unknown>): void {
	const path = join(home.dir, "config.json");
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }), { mode: 0o600 });
}

/** `loadConfig` of the home with `patch` applied. */
function load(patch: Record<string, unknown>) {
	patchConfig(patch);
	return loadConfig(home.dir);
}

const nul = String.fromCharCode(0);

describe("model ids in gate and fallback settings", () => {
	const review = (model: string) => ({ taskAutoLand: { repos: ["/srv/repo"], review: { model } } });
	const loadReview = (model: string) => {
		patchConfig(review(model));
		return loadConfig(home.dir, { bootChecks: false });
	};

	test.each(["a b", `p/m${nul}`, "p/m\n", " p/m", "p/ m", "", "  ", "cursor/x"])(
		"taskAutoLand.review.model %p is refused",
		(model) => {
			expect(() => loadReview(model)).toThrow("field=taskAutoLand.review.model");
		},
	);

	test.each(["p/m", "local-y", "gemini-web/a/b", "anthropic/claude:high"])(
		"taskAutoLand.review.model %p still loads",
		(model) => {
			expect(loadReview(model).taskAutoLand?.review?.model).toBe(model);
		},
	);

	const pool = (fallbackModel: string) => ({ agent: "agy", agyAccounts: { dir: "/srv/pool", fallbackModel } });

	test.each(["a b/c d", "a/b c", "bare", "/x", "x/", `p/m${nul}`, ""])(
		"agyAccounts.fallbackModel %p is refused",
		(model) => {
			expect(() => load(pool(model))).toThrow("field=agyAccounts.fallbackModel");
		},
	);

	test.each(["p/m", "gemini-web/a/b"])("agyAccounts.fallbackModel %p still loads", (model) => {
		expect(load(pool(model)).agyAccounts?.fallbackModel).toBe(model);
	});
});

describe("peer and display names", () => {
	const discord = (extra: Record<string, unknown>) => ({
		channels: {
			discord: {
				ownerUserId: "100000000000000001",
				applicationId: "600000000000000000",
				botTokenFile: "secrets/discord-bot-token",
				...extra,
			},
		},
	});
	const peer = (name: string) => discord({ peerBots: [{ userId: "100000000000000002", name }] });
	const bad = ["   ", "a\nb", `a${nul}`, "a\tb"];

	test.each(bad)("peerBots[].name %p is refused", (name) => {
		expect(() => load(peer(name))).toThrow("field=channels.discord.peerBots.0.name");
	});

	test.each(bad)("displayName %p is refused", (name) => {
		expect(() => load(discord({ displayName: name }))).toThrow("field=channels.discord.displayName");
	});

	test("ordinary names, inner and outer spaces included, still load unchanged", () => {
		for (const name of ["a", "떡 봇", " padded ", "🤖"]) {
			expect(load(peer(name)).channels.discord?.peerBots?.[0]?.name).toBe(name);
			expect(load(discord({ displayName: name })).channels.discord?.displayName).toBe(name);
		}
	});
});

describe("an empty channels.discord.guildIds means every server", () => {
	const discord = (guildIds?: string[]) => ({
		channels: {
			discord: {
				ownerUserId: OWNER,
				applicationId: "600000000000000000",
				botTokenFile: "secrets/discord-bot-token",
				...(guildIds === undefined ? {} : { guildIds }),
			},
		},
	});

	test("it loads like an absent key; a listed server is kept", () => {
		expect(load(discord([])).channels.discord).toEqual(load(discord()).channels.discord);
		expect(load(discord([GUILD])).channels.discord?.guildIds).toEqual([GUILD]);
	});

	test("reload to [] takes the owner's posts and slash commands of an unlisted server, and nobody else's", async () => {
		const otherGuild = "400000000000000009";
		const config = load(discord([otherGuild]));
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const lines: string[] = [];
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		const daemon = testDaemon({
			config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			bootId: "boot-guilds",
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		try {
			const registered = () => transport.calls.filter((call) => call.method === "putGuildCommands");
			expect(registered()).toHaveLength(1);
			patchConfig(discord([]));
			const result = daemon.reloadConfig("ipc");
			expect(result).toMatchObject({ ok: true, changed: ["channels.discord.guildIds"], restartRequired: [] });
			const post = { channel_id: CHANNEL, guild_id: GUILD, mentions: [{ id: BOT }] };
			await transport.emitMessage(
				ownerMessage("700000000000000001", `<@${BOT}> !help`, {
					...post,
					author: { id: "100000000000000002", username: "stranger" },
				}),
			);
			expect(transport.posts()).toHaveLength(0);
			await transport.emitMessage(ownerMessage("700000000000000002", `<@${BOT}> !help`, post));
			await transport.waitForPosts(() => true, 1, 3_000);
			await transport.emitInteraction({
				id: "800000000000000001",
				application_id: "600000000000000000",
				token: "TEST-discord-0",
				type: 2,
				channel_id: CHANNEL,
				guild_id: GUILD,
				member: { user: { id: OWNER, username: "owner" } },
				data: { name: "help" },
			});
			expect(transport.calls.find((call) => call.method === "respondInteraction")).toMatchObject({
				response: { data: { content: "✓ !help" } },
			});
			expect(lines.join("\n")).not.toContain("guild_not_allowed");
			expect(lines.join("\n")).not.toContain("slash_guild_denied");
			// No server is listed, so nothing new is registered: the same as with the key left out.
			expect(registered()).toHaveLength(1);
		} finally {
			await daemon.stop();
		}
	});
});

describe("null is not a default", () => {
	const repo = "/srv/repo";
	const loadLand = (entry: Record<string, unknown>) => {
		patchConfig({ lanes: { land: { [repo]: entry } } });
		return loadConfig(home.dir, { bootChecks: false });
	};

	test("morningBrief.cron: null is refused", () => {
		expect(() => load({ morningBrief: { cron: null } })).toThrow("field=morningBrief.cron");
	});

	test("lanes.land.<repo>.mode: null is refused", () => {
		expect(() => loadLand({ mode: null })).toThrow(`field=lanes.land.${repo}.mode`);
	});

	test("channels: null stays refused", () => {
		expect(() => load({ channels: null })).toThrow("field=channels");
	});

	test("absent keys still take their defaults", () => {
		expect(load({ morningBrief: {} }).morningBrief).toEqual({ cron: "0 9 * * *" });
		expect(loadLand({}).lanes?.land?.[repo]).toEqual({ mode: "ff" });
	});
});

describe("agent agy with a non-agy model", () => {
	const warning = { field: "model", reason: "non_agy_model" } as const;

	/** `runDoctor` over the home with a stub agy CLI and no network. */
	async function doctorLines(): Promise<string[]> {
		const lines: string[] = [];
		const fetchImpl = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
		await runDoctor(home.dir, (line) => void lines.push(line), undefined, { fetchImpl });
		return lines;
	}

	function agyBot(model: string) {
		const agy = join(home.dir, "fake-agy");
		writeFileSync(agy, "#!/bin/sh\necho gemini-3\n", { mode: 0o755 });
		return load({ agent: "agy", agyExecutable: agy, model });
	}

	test("loads, and both the config warnings and doctor name it", async () => {
		const config = agyBot("google/gemini-3");
		expect(config.model).toBe("google/gemini-3");
		expect(config.warnings).toEqual([warning]);
		expect(await doctorLines()).toContain("warn config: model (non_agy_model)");
	});

	test.each(["agy/gemini-3", "gemini-3"])("no warning for %p", async (model) => {
		expect(agyBot(model).warnings).toBeUndefined();
		expect((await doctorLines()).join("\n")).not.toContain("non_agy_model");
	});

	test("no warning for the omp agent", () => {
		expect(load({ model: "google/gemini-3" }).warnings).toBeUndefined();
		expect(load({ agent: "omp", model: "google/gemini-3" }).warnings).toBeUndefined();
	});
});

describe("config errors stay one line", () => {
	test("control characters in a key name are escaped in the field", () => {
		let message = "";
		try {
			load({ hostTools: { "x\nconfig_reloaded\u001b": 1 } });
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("field=hostTools.x\\u000aconfig_reloaded\\u001b");
		expect(message).not.toContain("\n");
	});
});
