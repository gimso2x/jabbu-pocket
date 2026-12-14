// Discord's ten guild slash commands: registered on Ready (a failure only warns), then handled through the same
// owner/server gates and typed `!name` pipeline as a message; an empty ACK, the thread's origin, no blind run.
import { beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { snowflakeAt } from "../src/channel/discord-ids";
import { DENIED_TEXT } from "../src/channel/text";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import { APPLICATION_COMMAND, ESSENTIAL_SLASH_COMMANDS, syncGuildSlashCommands } from "../src/discord/slash-commands";
import type { DiscordInteraction } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const STRANGER = "100000000000000002";
const BOT = "500000000000000000";
const APP = "600000000000000000";
const GUILD = "300000000000000001";
const OTHER_GUILD = "300000000000000002";
const CH = "111111111111111111";
const THREAD = "222222222222222222";
const NOW = 1_800_000_000_000;
const NAMES = ["help", "preset", "council", "repair", "model", "queue", "status", "stop", "new", "restart"];

type Inbound = Parameters<CoreSink["onInbound"]>[0];

let transport: FakeDiscordTransport;
let port: DiscordChannel;
let inbounds: Inbound[];
let logs: string[];
let seq: bigint;

const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

function core(): CoreSink {
	return {
		onInbound: (message) => {
			inbounds.push(message);
			return undefined;
		},
		onCommand: () => undefined,
		onAction: () => undefined,
	};
}

function logger() {
	return createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
}

/** A slash interaction; `guild: null` makes it a DM (the user sits under `user`, not `member`). */
function slash(
	name: string,
	options: { arg?: string; user?: string; guild?: string | null; channel?: string; id?: string } = {},
): DiscordInteraction {
	seq += 1n;
	const user = { id: options.user ?? OWNER };
	const guildId = options.guild === null ? undefined : (options.guild ?? GUILD);
	return {
		id: options.id ?? String(BigInt(snowflakeAt(NOW)) + seq),
		application_id: APP,
		type: APPLICATION_COMMAND,
		token: `token-${seq}`,
		channel_id: options.channel ?? CH,
		...(guildId === undefined ? { user } : { guild_id: guildId, member: { user } }),
		data: {
			name,
			...(options.arg === undefined ? {} : { options: [{ name: "arg", value: options.arg }] }),
		},
	};
}

/** An adapter over the fake transport; `guildIds` restricts which servers its commands are taken from. */
async function boot(guildIds?: string[], presets?: Record<string, { label?: string }>): Promise<DiscordAdapter> {
	port = new DiscordChannel(transport, { ownerUserId: OWNER });
	const adapter = new DiscordAdapter({
		channel: port,
		core: core(),
		deliveries: noDeliveries,
		ownerUserId: OWNER,
		clock: { now: () => NOW },
		log: logger(),
		...(guildIds === undefined ? {} : { guildIds }),
		...(presets === undefined ? {} : { presets }),
	});
	await adapter.start();
	return adapter;
}

type AckCall = Extract<FakeDiscordCall, { method: "respondInteraction" }>;
type RegistrationCall = Extract<FakeDiscordCall, { method: "putGuildCommands" }>;
/** The transport types the PUT body as `readonly object[]`; these are the fields the registration sends. */
type CommandEntry = {
	name: string;
	description: string;
	options?: Array<{ name: string; choices?: Array<{ name: string; value: string }> }>;
};

const acks = (): AckCall[] => transport.calls.filter((call): call is AckCall => call.method === "respondInteraction");
const registrations = (): RegistrationCall[] =>
	transport.calls.filter((call): call is RegistrationCall => call.method === "putGuildCommands");

beforeEach(() => {
	transport = new FakeDiscordTransport({ botUserId: BOT, applicationId: APP });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
	inbounds = [];
	logs = [];
	seq = 0n;
});

describe("guild slash command registration", () => {
	test("Ready puts the ten commands on every configured server", async () => {
		await boot([GUILD, OTHER_GUILD]);
		const calls = registrations();
		expect(calls.map((call) => call.guildId)).toEqual([GUILD, OTHER_GUILD]);
		expect(calls[0]?.applicationId).toBe(APP);
		const commands = (calls[0]?.commands ?? []) as CommandEntry[];
		expect(commands).toHaveLength(10);
		expect(commands.map((command) => command.name)).toEqual(NAMES);
		// Only the five argument-taking commands carry the optional `arg` option.
		const withArg = commands.filter((command) => command.options !== undefined);
		expect(withArg.map((command) => command.name)).toEqual(["preset", "council", "repair", "model", "queue"]);
		expect(commands.find((c) => c.name === "preset")?.options?.[0]?.choices).toBeUndefined();
		expect(ESSENTIAL_SLASH_COMMANDS.map((command) => command.name)).toEqual(NAMES);
		expect(ESSENTIAL_SLASH_COMMANDS[5]?.arg).toBe("drop|close|retry <번호> (생략하면 목록)");
		expect(ESSENTIAL_SLASH_COMMANDS[3]?.description).toBe("현재 상태를 격리 세션에서 읽기 전용으로 진단합니다");
		expect(ESSENTIAL_SLASH_COMMANDS[3]?.arg).toBe("진단 초점 (생략하면 전체 점검)");
	});

	test("configured presets register as /preset choices with a reset option", async () => {
		await boot([GUILD], { neon: { label: "네온 기본" }, claude: {} });
		const commands = (registrations()[0]?.commands ?? []) as CommandEntry[];
		expect(commands.find((c) => c.name === "preset")?.options?.[0]?.choices).toEqual([
			{ name: "neon (네온 기본)", value: "neon" },
			{ name: "claude", value: "claude" },
			{ name: "기본 (프리셋 해제)", value: "기본" },
		]);
		expect(commands.find((c) => c.name === "model")?.options?.[0]?.choices).toBeUndefined();
	});

	test("a failed registration only warns; startup goes on", async () => {
		transport.failNext.putGuildCommands = [new DiscordCallError("definitive", "discord_http_403", 403)];
		await boot([GUILD]);
		expect(logs.some((line) => line.includes("discord_slash_commands_failed"))).toBe(true);
		// A transport that refuses the call is a warning, not a failed start: the daemon keeps its bot.
		transport.failNext.putGuildCommands = [new DiscordCallError("definitive", "discord_http_403", 403)];
		await syncGuildSlashCommands(transport, APP, [GUILD], logger());
		expect(logs.filter((line) => line.includes("discord_slash_commands_failed"))).toHaveLength(2);
	});
});

describe("slash command handling", () => {
	test("the owner's /preset claude in a channel is ACKed and taken as !preset claude", async () => {
		await boot([GUILD]);
		const interaction = slash("preset", { arg: "claude" });
		await transport.emitInteraction(interaction);
		expect(acks().map((call) => call.response)).toEqual([
			{ type: 4, data: { content: "✓ !preset claude", flags: 64 } },
		]);
		expect(inbounds).toEqual([
			{
				platformMessageId: `slash:${interaction.id}`,
				originKey: `discord/ch/${CH}`,
				text: "!preset claude",
				threadRef: `${CH}:-`,
				ownerVerified: true,
			},
		]);
	});

	test("a command in a thread stays in the thread's origin", async () => {
		await boot([GUILD]);
		await transport.emitInteraction(slash("status", { channel: THREAD }));
		expect(inbounds[0]?.text).toBe("!status");
		expect(inbounds[0]?.originKey).toBe(`discord/ch/${CH}/t/${THREAD}`);
		expect(inbounds[0]?.threadRef).toBe(`${CH}:${THREAD}`);
	});

	test("argless /repair, /status, /council and /help arrive as their typed forms", async () => {
		await boot([GUILD]);
		await transport.emitInteraction(slash("repair"));
		await transport.emitInteraction(slash("status"));
		await transport.emitInteraction(slash("council"));
		await transport.emitInteraction(slash("council", { arg: "질문" }));
		await transport.emitInteraction(slash("help", { arg: "무시" }));
		expect(inbounds.map((i) => i.text)).toEqual(["!repair", "!status", "!council", "!council 질문", "!help"]);
		expect(acks()).toHaveLength(5);
	});

	test("a stranger gets an ephemeral denial and no command runs", async () => {
		await boot([GUILD]);
		await transport.emitInteraction(slash("status", { user: STRANGER }));
		expect(inbounds).toHaveLength(0);
		expect(acks().map((call) => call.response)).toEqual([{ type: 4, data: { content: DENIED_TEXT, flags: 64 } }]);
	});

	test("a server outside guildIds is refused", async () => {
		await boot([GUILD]);
		await transport.emitInteraction(slash("status", { guild: OTHER_GUILD }));
		expect(inbounds).toHaveLength(0);
		expect(acks()[0]?.response.type).toBe(4);
		expect(acks()[0]?.response.data?.flags).toBe(64);
	});

	test("a failed channel lookup drops the command rather than misplacing it", async () => {
		await boot([GUILD]);
		transport.failNext.getChannel = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
		await transport.emitInteraction(slash("status"));
		// Without the parent a thread's command would open a channel session: dropped, after the ACK that was already sent.
		expect(acks()).toHaveLength(1);
		expect(inbounds).toHaveLength(0);
		expect(logs.some((line) => line.includes("slash_failed"))).toBe(true);
		// A 404 (the port cannot read the channel at all) is dropped the same way.
		transport.deleteChannel(CH);
		await transport.emitInteraction(slash("new"));
		expect(inbounds).toHaveLength(0);
	});

	test("a replayed interaction id runs once", async () => {
		await boot([GUILD]);
		const interaction = slash("new");
		await transport.emitInteraction(interaction);
		await transport.emitInteraction(interaction);
		expect(inbounds.map((inbound) => inbound.text)).toEqual(["!new"]);
		expect(acks()).toHaveLength(1);
	});

	test("a refused ACK never runs the command, and a retry of that id still can", async () => {
		await boot([GUILD]);
		const interaction = slash("stop");
		transport.failNext.respondInteraction = [new DiscordCallError("definitive", "discord_http_404:10062", 404, 10062)];
		await transport.emitInteraction(interaction);
		expect(inbounds).toHaveLength(0);
		// The id was released when the ACK was refused, so the user's retry is not swallowed as a duplicate.
		await transport.emitInteraction(interaction);
		expect(inbounds.map((inbound) => inbound.text)).toEqual(["!stop"]);
	});

	test("a long slash argument truncates the ephemeral ACK while keeping full inbound text", async () => {
		await boot([GUILD]);
		const longArg = "a".repeat(150);
		await transport.emitInteraction(slash("model", { arg: longArg }));
		const ackContent = String(acks()[0]?.response.data?.content ?? "");
		expect(ackContent.startsWith("✓ !model ")).toBe(true);
		expect(ackContent.endsWith("…")).toBe(true);
		expect(ackContent.length).toBeLessThanOrEqual(105);
		expect(inbounds[0]?.text).toBe(`!model ${longArg}`);
	});
});
