import { join } from "node:path";
import type { CoreSink } from "../../src/channel/types";
import type { JabbuConfig } from "../../src/config";
import { DiscordBinding } from "../../src/discord/binding";
import type { DiscordChannel } from "../../src/discord/channel";
import { createLogger } from "../../src/log";
import { redact } from "../../src/redact";
import { openStore, type Store } from "../../src/store/db";
import { OWNER } from "./bot-home";
import { trackedTempDir } from "./tracked-temp-dir";

export const RECOVERY_BOT = "500000000000000000";
export const RECOVERY_PEER = "200000000000000001";
export const RECOVERY_CH = "111111111111111111";
export const RECOVERY_GUILD = "300000000000000001";

/** Opens a throwaway SQLite store in a tracked temp dir for Discord recovery tests. */
export function openRecoveryStore(dirs: string[], prefix: string): { dir: string; store: Store } {
	const dir = trackedTempDir(dirs, prefix);
	const store = openStore({
		timezone: "Asia/Seoul",
		path: join(dir, "db.sqlite"),
		clock: { now: () => 1_000 },
		redact,
	});
	return { dir, store };
}

/** Creates a Discord recovery adapter wired to a stub store and core sink. */
export function createDiscordRecoveryAdapter(options: {
	dir: string;
	store: Store;
	channel: DiscordChannel;
	clock?: { now: () => number };
	peerPartWaitMs?: number;
	discordConfig?: Partial<NonNullable<JabbuConfig["channels"]["discord"]>>;
	onInbound?: CoreSink["onInbound"];
	onPeerInbound?: CoreSink["onPeerInbound"];
}) {
	const clock = options.clock ?? { now: () => Date.now() };
	const binding = new DiscordBinding(
		options.channel,
		options.peerPartWaitMs === undefined ? undefined : { peerPartWaitMs: options.peerPartWaitMs },
	);
	return binding.createAdapter({
		core: {
			onInbound: options.onInbound ?? (() => undefined),
			...(options.onPeerInbound === undefined ? {} : { onPeerInbound: options.onPeerInbound }),
			onCommand: () => undefined,
			onAction: () => {},
		},
		deliveries: { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} },
		clock,
		log: createLogger({ sink: () => {}, clock, redact }),
		config: {
			schemaVersion: 1,
			homeDir: options.dir,
			configPath: join(options.dir, "config.json"),
			channels: {
				discord: {
					ownerUserId: OWNER,
					botTokenFile: join(options.dir, "tok"),
					applicationId: "6",
					...options.discordConfig,
				},
			},
			ompExecutable: "/bin/true",
			workspaceDir: options.dir,
			timezone: "Asia/Seoul",
		},
		store: options.store,
		detach: () => {},
	});
}
