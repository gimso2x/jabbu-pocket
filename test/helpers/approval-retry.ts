import type { JabbuConfig } from "../../src/config";
import { Daemon } from "../../src/daemon/daemon";
import type { DiscordInteraction } from "../../src/discord/transport";
import { createLogger } from "../../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../../src/omp/fake-driver";
import { redact } from "../../src/redact";
import { discordBinding, GUILD, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./bot-home";
import type { FakeDiscordCall } from "./discord-fake-transport";
import { daemonTestOptions } from "./disk";

export const ESC = "300000000000000010";
export const ASK_THREAD = "700000000000000001";

type Update = Extract<FakeDiscordCall, { method: "editMessage" }>;

/** Custom ids of the buttons in a message's component rows (`[]` without buttons). */
export function actionIds(components: readonly unknown[] | undefined): string[] {
	return (
		(components as ReadonlyArray<{ components: Array<{ custom_id: string }> }> | undefined)?.flatMap((row) =>
			row.components.map((button) => button.custom_id),
		) ?? []
	);
}

/** The grey note line (the `-# ` last line of the embed text) of a card; `""` when there is none. */
export function contextText(embeds: readonly unknown[] | undefined): string {
	const description = (embeds?.[0] as { description?: string } | undefined)?.description ?? "";
	const last = description.split("\n").at(-1) ?? "";
	return last.startsWith("-# ") ? last : "";
}

/** Shared daemon + Discord harness for approval retry (`다시 요청`) tests. */
export class ApprovalRetryHarness<T extends WaitingDiscordTransport = WaitingDiscordTransport> {
	daemon: Daemon;
	#interactionSeq = 0n;

	private constructor(
		readonly home: TestHome,
		readonly config: JabbuConfig,
		readonly transport: T,
		readonly askChannel: string,
		readonly originKey: string,
		private readonly inlineReply: boolean,
		readonly logs: string[],
		daemon: Daemon,
	) {
		this.daemon = daemon;
	}

	static async start<T extends WaitingDiscordTransport = WaitingDiscordTransport>(options: {
		prefix: string;
		transport?: T;
		askChannel?: string;
		inlineReply?: boolean;
	}): Promise<ApprovalRetryHarness<T>> {
		const home = makeHome(options.prefix);
		const askChannel = options.askChannel ?? OWNER_DM;
		const inlineReply = options.inlineReply === true;
		const originKey = inlineReply ? `discord/ch/${askChannel}` : `discord/dm/${askChannel}`;
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("no discord config");
		const config: JabbuConfig = {
			...home.config,
			channels: {
				...home.config.channels,
				discord: {
					...discord,
					escalationChannelId: ESC,
					...(inlineReply ? { inlineReplyChannels: [askChannel] } : {}),
				},
			},
		};
		const transport = (options.transport ?? new WaitingDiscordTransport()) as T;
		const logs: string[] = [];
		const daemon = await ApprovalRetryHarness.#bootDaemon(config, transport, askChannel, inlineReply, (line) =>
			logs.push(line),
		);
		return new ApprovalRetryHarness(home, config, transport, askChannel, originKey, inlineReply, logs, daemon);
	}

	static async #bootDaemon(
		config: JabbuConfig,
		transport: WaitingDiscordTransport,
		askChannel: string,
		inlineReply: boolean,
		sink: (line: string) => void,
	): Promise<Daemon> {
		transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
		transport.setChannel(inlineReply ? { id: askChannel, type: 0, guildId: GUILD } : { id: askChannel, type: 1 });
		const sessions = new FakeSessionStore();
		const daemon = new Daemon({
			...daemonTestOptions(),
			config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink, clock: { now: () => Date.now() }, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot",
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		return daemon;
	}

	async restart(nextTransport: WaitingDiscordTransport): Promise<{ logs: string[] }> {
		await this.daemon.stop();
		const logs: string[] = [];
		this.daemon = await ApprovalRetryHarness.#bootDaemon(
			this.config,
			nextTransport,
			this.askChannel,
			this.inlineReply,
			(line) => logs.push(line),
		);
		return { logs };
	}

	/** A settled approval row with its canonical card in the escalation channel and (optionally) a mirror in the thread. */
	async seed(options: { mirror?: boolean; expire?: boolean; threadRef?: string; rootId?: string } = {}) {
		const rootId = options.rootId ?? ASK_THREAD;
		const canonical = await this.transport.createMessage({
			channelId: ESC,
			content: `🔐 승인 요청 <@${OWNER}>\nforce push main`,
		});
		const approvalId = `${ESC}:${canonical.id}`;
		const now = Date.now();
		this.daemon.store.createApproval({
			approvalId,
			channel: ESC,
			messageTs: canonical.id,
			summary: "force push main\n자세히",
			createdAt: now,
			expiresAt: now + 60_000,
			originKey: this.originKey,
			originThreadRef: options.threadRef ?? `${this.askChannel}:${rootId}`,
		});
		let mirrorTs = "";
		if (options.mirror !== false) {
			mirrorTs = (
				await this.transport.createMessage({
					channelId: this.askChannel,
					messageReference: { messageId: rootId },
					content: "🔐 승인 요청\nforce push main",
				})
			).id;
			this.daemon.store.setApprovalMirrorRef(approvalId, `${this.askChannel}:${mirrorTs}`);
		}
		if (options.expire !== false) this.daemon.store.decideApproval(approvalId, "expired", now);
		return { approvalId, canonicalTs: canonical.id, mirrorTs };
	}

	retry(
		canonicalTs: string,
		from: { channel: string; ts: string },
		options: { user?: string; transport?: WaitingDiscordTransport } = {},
	): Promise<void> {
		this.#interactionSeq += 1n;
		const interaction: DiscordInteraction = {
			id: String(800_000_000_000_000_000n + this.#interactionSeq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${this.#interactionSeq}`,
			channel_id: from.channel,
			user: { id: options.user ?? OWNER },
			data: { custom_id: `jabbu:approval:retry:${ESC}:${canonicalTs}`, component_type: 2 },
			message: { id: from.ts, channel_id: from.channel },
		};
		return (options.transport ?? this.transport).emitInteraction(interaction);
	}

	markers(transport: WaitingDiscordTransport = this.transport) {
		return transport.posts((text) => text === "🔘 다시 요청 (버튼)");
	}

	retryInbounds() {
		return this.daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("다시 요청: force push main"));
	}

	lastEdit(
		channel: string,
		messageId: string,
		transport: WaitingDiscordTransport = this.transport,
	): Update | undefined {
		return transport.calls
			.filter((c): c is Update => c.method === "editMessage" && c.channelId === channel && c.messageId === messageId)
			.at(-1);
	}

	async stop(): Promise<void> {
		await this.daemon.stop();
		this.home.remove();
	}
}
