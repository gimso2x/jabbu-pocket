// Discord's guild slash commands: the ten the bot keeps (`/help`, `/preset`, `/status` …) are registered per server and
// turned into the typed `!name <arg>` form, so the mailbox sees one kind of input however it was sent. Every other
// command stays typed-only (`docs/discord.md`).
import { DENIED_TEXT, errorText } from "../channel/text";
import type { AdapterClock, CoreSink } from "../channel/types";
import { isOwner, originKeyForMessage, TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import type { Logger } from "../log";
import { isThreadChannel } from "./channel";
import { ackInteraction, SEEN_INTERACTIONS_MAX } from "./interaction-ack";
import type { DiscordChannelInfo, DiscordInteraction, DiscordTransport } from "./transport";

/** Interaction type of an application (slash) command. */
export const APPLICATION_COMMAND = 2;
/** Application-command option type `STRING`: the one optional `arg`. */
const STRING_OPTION = 3;
/** The option a command takes its argument in (`/preset claude` arrives as `/preset` + `arg=claude`). */
const ARG_OPTION = "arg";
/** Interaction callback type: a message (ephemeral ACK; the answer itself is posted as its own message). */
const CHANNEL_MESSAGE = 4;
/** Message flag: only the user who ran the command sees the response. */
const EPHEMERAL = 64;
/** Ephemeral answer when the server is not one `channels.discord.guildIds` lists. */
const GUILD_DENIED_TEXT = "이 서버에서는 슬래시 명령을 받지 않습니다";
/** Ephemeral answer in the log channel or its threads: a ledger, not a conversation (the message path drops those too). */
const LOG_CHANNEL_DENIED_TEXT = "로그 채널과 그 스레드에서는 슬래시 명령을 받지 않습니다";
/** Discord caps option choices at 25; leave 1 slot for the reset choice (`기본`). */
const MAX_PRESET_CHOICES = 24;
const CHOICE_LABEL_MAX = 100;
const ACK_TEXT_MAX = 100;

export type SlashPresetMap = Readonly<Record<string, { label?: string | undefined }>>;

export function presetChoices(presets: SlashPresetMap | undefined): Array<{ name: string; value: string }> | undefined {
	if (presets === undefined) return undefined;
	const entries = Object.entries(presets);
	if (entries.length === 0 || entries.length > MAX_PRESET_CHOICES) return undefined;
	return [
		...entries.map(([name, preset]) => ({
			name: (preset.label ? `${name} (${preset.label})` : name).slice(0, CHOICE_LABEL_MAX),
			value: name,
		})),
		{ name: "기본 (프리셋 해제)", value: "기본" },
	];
}

/** One registered command: its name, a one-line Korean description, and the description of its optional `arg`. */
export interface SlashCommand {
	name: string;
	description: string;
	arg?: string | undefined;
}

/**
 * The commands registered as guild slash commands. The rest of `CommandKind` stays typed-only (`!compact`,
 * `!resume` …): they are rare enough that a server-wide menu entry would be noise.
 */
export const ESSENTIAL_SLASH_COMMANDS: readonly SlashCommand[] = [
	{ name: "help", description: "사용 가능한 명령어 목록을 보여줍니다" },
	{
		name: "preset",
		description: "대화 프리셋을 고르거나 지금 프리셋을 보여줍니다",
		arg: "프리셋 이름 (생략하면 목록)",
	},
	{
		name: "council",
		description: "여러 모델이 질문을 협의해 종합 답을 냅니다",
		arg: "협의할 질문 (생략하면 사용법)",
	},
	{
		name: "repair",
		description: "현재 상태를 격리 세션에서 읽기 전용으로 진단합니다",
		arg: "진단 초점 (생략하면 전체 점검)",
	},
	{ name: "model", description: "이 대화의 모델을 고르거나 지금 모델을 보여줍니다", arg: "모델 이름 (생략하면 목록)" },
	{
		name: "queue",
		description: "진행 중인 작업과 대기열을 보거나 항목을 관리합니다",
		arg: "drop|close|retry <번호> (생략하면 목록)",
	},
	{ name: "status", description: "지금 상태를 보여줍니다" },
	{ name: "stop", description: "진행 중인 턴을 멈춥니다" },
	{ name: "new", description: "새 세션을 시작합니다" },
	{ name: "restart", description: "데몬을 다시 시작합니다" },
];

/** The interaction as the `!name` (or `!name <arg>`) text its typed form would be; `undefined` when this bot does not keep that command. */
export function slashCommandText(interaction: DiscordInteraction): string | undefined {
	const command = ESSENTIAL_SLASH_COMMANDS.find((c) => c.name === interaction.data?.name);
	if (command === undefined) return undefined;
	const value = interaction.data?.options?.find((option) => option.name === ARG_OPTION)?.value;
	const arg = typeof value === "string" ? value.trim() : "";
	// A command that declares no argument stays argless even if Discord sent one: `!status x` is not a command.
	return arg === "" || command.arg === undefined ? `!${command.name}` : `!${command.name} ${arg}`;
}

/**
 * Registers the kept commands on every server in `guildIds`. A `PUT` replaces that server's whole list, so the
 * `/…-jabbu` entries older versions left there go away too. Best effort by design: a transport without
 * `putGuildCommands` and a failed `PUT` only leave a warning — typed `!` commands still work, so neither startup
 * nor the ready path waits on, or fails with, Discord's command API.
 */
export async function syncGuildSlashCommands(
	transport: DiscordTransport,
	applicationId: string,
	guildIds: Iterable<string>,
	log: Logger,
	presets?: SlashPresetMap,
): Promise<void> {
	const put = transport.putGuildCommands?.bind(transport);
	if (put === undefined) return;
	const choices = presetChoices(presets);
	const commands = ESSENTIAL_SLASH_COMMANDS.map((command) => ({
		name: command.name,
		description: command.description,
		...(command.arg === undefined
			? {}
			: {
					options: [
						{
							type: STRING_OPTION,
							name: ARG_OPTION,
							description: command.arg,
							required: false,
							...(command.name === "preset" && choices !== undefined ? { choices } : {}),
						},
					],
				}),
	}));
	let registered = 0;
	for (const guildId of guildIds) {
		try {
			await put({ applicationId, guildId, commands });
			registered += 1;
		} catch (err) {
			log.warn("discord_slash_commands_failed", { guild: guildId, error: errorText(err) });
		}
	}
	if (registered > 0) log.info("discord_slash_commands_registered", { guilds: registered, count: commands.length });
}

/** Registers guild slash commands from an adapter's `SlashCommandDeps`. */
export const syncSlashCommands = (deps: SlashCommandDeps, applicationId: string): Promise<void> =>
	syncGuildSlashCommands(deps.transport, applicationId, deps.guildIds() ?? [], deps.log, deps.presets);

/** What `handleSlashInteraction` needs of the adapter: the same owner and server gates a message passes. */
export interface SlashCommandDeps {
	transport: DiscordTransport;
	clock: AdapterClock;
	log: Logger;
	core: CoreSink;
	ownerUserId: string;
	/** Servers whose commands are taken (`channels.discord.guildIds`), read per interaction: a reload changes it. */
	guildIds(): ReadonlySet<string> | undefined;
	/** `channels.discord.logChannelId`: commands there or in its threads never run. */
	logChannelId?: string | undefined;
	/** Interaction ids already handled (gateway replays), shared with the button path. */
	seen: Set<string>;
	/** The port's channel cache (a thread knows its parent); `undefined` on 404, other errors reach the caller. */
	channelInfo(channelId: string): Promise<DiscordChannelInfo | undefined>;
	/** Configured presets, forwarded to `syncGuildSlashCommands` for `/preset` choices. */
	presets?: SlashPresetMap | undefined;
}

/**
 * A slash interaction: the owner and server gates, then the same `!name` pipeline a typed command takes. The ACK
 * is a short ephemeral confirmation inside Discord's 3 s window (Discord rejects empty type-4 messages with 50006)
 * — the answer is posted by the turn itself. A refused ACK means the user saw it fail, so it never runs blind.
 */
export async function handleSlashInteraction(deps: SlashCommandDeps, interaction: DiscordInteraction): Promise<void> {
	const { log } = deps;
	if (deps.seen.has(interaction.id)) {
		log.info("interaction_duplicate", { id: interaction.id });
		return;
	}
	deps.seen.add(interaction.id);
	if (deps.seen.size > SEEN_INTERACTIONS_MAX) deps.seen.delete(deps.seen.values().next().value as string);
	const respond = (response: { type: number; data?: Record<string, unknown> }) =>
		ackInteraction(deps.transport, deps.clock, log, interaction, response);
	const userId = (interaction.member?.user ?? interaction.user)?.id ?? "";
	if (!isOwner(userId, deps.ownerUserId)) {
		log.warn("slash_denied", { user: userId, id: interaction.id });
		await respond({ type: CHANNEL_MESSAGE, data: { content: DENIED_TEXT, flags: EPHEMERAL } });
		return;
	}
	const guildIds = deps.guildIds();
	if (interaction.guild_id !== undefined && guildIds !== undefined && !guildIds.has(interaction.guild_id)) {
		log.warn("slash_guild_denied", { guild: interaction.guild_id, id: interaction.id });
		await respond({ type: CHANNEL_MESSAGE, data: { content: GUILD_DENIED_TEXT, flags: EPHEMERAL } });
		return;
	}
	const text = slashCommandText(interaction);
	const channelId = interaction.channel_id;
	if (text === undefined || channelId === undefined) return;
	const denied = { id: interaction.id, channel: channelId };
	if (channelId === deps.logChannelId) {
		log.warn("slash_log_channel_denied", denied);
		await respond({ type: CHANNEL_MESSAGE, data: { content: LOG_CHANNEL_DENIED_TEXT, flags: EPHEMERAL } });
		return;
	}
	const ackContent = `✓ ${text.length > ACK_TEXT_MAX ? `${text.slice(0, ACK_TEXT_MAX)}…` : text}`;
	if (
		(await respond({ type: CHANNEL_MESSAGE, data: { content: ackContent, flags: EPHEMERAL } })) === "failed-definitive"
	) {
		// The command never ran: a gateway replay of this id must not read as a duplicate.
		deps.seen.delete(interaction.id);
		return;
	}
	const dm = interaction.guild_id === undefined;
	let info: DiscordChannelInfo | undefined;
	try {
		info = await deps.channelInfo(channelId);
	} catch (err) {
		// The lookup's own failure leaves the command's place unknown: running it could open a channel session for a
		// thread command. Dropped with the reason, the way the message path fails a message it could not place.
		log.error("slash_failed", { id: interaction.id, channel: channelId, error: errorText(err) });
		return;
	}
	// A 404 is the same unknown place (the message path fails a message whose channel it cannot read).
	if (info === undefined) return log.error("slash_failed", { id: interaction.id, channel: channelId, error: "404" });
	// A thread's command is the thread's: the conversation is the parent channel, the thread the channel it ran in.
	const parentId = !dm && info !== undefined && isThreadChannel(info) ? info.parentId : undefined;
	// A thread's parent is only known after the ACK, so its refusal is a second ephemeral message.
	if (parentId !== undefined && parentId === deps.logChannelId) {
		log.warn("slash_log_channel_denied", denied);
		try {
			await deps.transport.followupInteraction({
				applicationId: interaction.application_id,
				token: interaction.token,
				content: LOG_CHANNEL_DENIED_TEXT,
				flags: EPHEMERAL,
			});
		} catch (err) {
			log.warn("slash_followup_failed", { id: interaction.id, error: errorText(err) });
		}
		return;
	}
	const conversationId = parentId ?? channelId;
	const threadId = parentId === undefined ? undefined : channelId;
	try {
		await deps.core.onInbound({
			platformMessageId: `slash:${interaction.id}`,
			originKey: originKeyForMessage(conversationId, dm ? "im" : "channel", interaction.id, threadId, text, "discord"),
			text,
			threadRef: threadRefOf(conversationId, threadId ?? TOP_LEVEL_TS),
			ownerVerified: true,
		});
	} catch (err) {
		log.error("slash_failed", { id: interaction.id, error: errorText(err) });
	}
}
