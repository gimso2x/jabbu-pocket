// What the daemon asks of one chat platform's adapter, and how a platform plugs into the daemon (`ChannelBinding`); the daemon knows platforms only through these interfaces and the `ChannelPort`.
import type { JabbuConfig } from "../config";
import type { TurnProgress } from "../core/mailbox";
import type { ThreadSource } from "../core/mailbox-thread-context";
import type { ChatPlatform } from "../core/origin-key";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import type { ChannelPort } from "./port";
import type { AdapterClock, CoreSink, DeliverySource, IngestOutcome } from "./types";

/** The live-reloadable inbound policy of an adapter (config reload); an absent `guildIds` means every server. */
export interface ChannelPolicy {
	guildIds?: readonly string[] | undefined;
	mentionFreeChannels?: readonly string[];
	requireMention?: boolean;
	peerHopLimit?: { turns: number; windowMinutes: number };
	presets?: Readonly<Record<string, { label?: string | undefined }>> | undefined;
}

/** An owner message the daemon itself puts in (an auto-merge, `inject`), as typed: not escaped. */
export interface OwnerIngest {
	conversationId: string;
	kind: "dm" | "ch";
	/** Thread root the message replies in; absent: a root message. */
	threadId?: string | undefined;
	/** The message id the owner message takes (the bot's marker already posted for it). */
	messageId: string;
	text: string;
	/** Quoted attachments, fenced like any forwarded text. */
	quoted?: readonly string[] | undefined;
	/** Put in by `jabbu-pocket inject`, not a button the owner clicked: it may not answer a card (absent/false: the daemon's own). */
	injected?: boolean | undefined;
}

/** How far a split notice got; kept by a caller that retries it with the same text. */
export interface NoticeProgress {
	/** Parts already posted: a retry starts after them. */
	sent: number;
	/** Root of each part's nonce, so a part whose answer was lost is not posted twice. */
	nonceKey: string;
}

export interface ChannelAdapter {
	readonly platform: ChatPlatform;
	readonly botUserId: string | undefined;
	/** Resolves once the platform is up; rejects when it cannot come up (the daemon stops it and runs without it). */
	start(): Promise<void>;
	stop(): Promise<void>;
	/** Claims and posts this platform's due deliveries; returns how many were confirmed. */
	pumpDeliveries(): Promise<number>;
	/** Status message upkeep (running updates, pending finals). */
	tick(): Promise<void>;
	setStalled(threadRef: string, originKey: string, stalled: boolean): Promise<void>;
	setProgress(threadRef: string, originKey: string, progress: TurnProgress): Promise<void>;
	/** The turn inbound row `rowId` opened runs now: a message that waited behind an earlier turn shows its own status. */
	turnStarted?(threadRef: string, originKey: string, rowId: string): void;
	/** Best-effort notice (root, or a reply when `threadId` is given); never throws. Resolves false unless every part was
	 * posted; `progress` then keeps the parts that were. */
	postNotice(conversationId: string, text: string, threadId?: string, progress?: NoticeProgress): Promise<boolean>;
	/** Takes `input` as if the owner wrote it, through the adapter's own message path. */
	ingestOwner(input: OwnerIngest): Promise<IngestOutcome>;
	setChannelPolicy(policy: ChannelPolicy): void;
	connectionState(): { state: "up" | "down"; since: number } | undefined;
	/** Starts one missed-message recovery pass now (reconnect, failed ingest); a no-op without recovery. */
	recover(): void;
	/** Resolves once no recovery pass runs or waits; absent where nothing waits on it (only Discord's is awaited). */
	recoveryIdle?(): Promise<void>;
	/** Clears unreadable-channel quarantine for the given IDs (or all known targets) and triggers recovery if cleared. */
	recheckUnreadableChannels?(channelIds?: readonly string[]): number;
	resumeTyping?(threadRef: string): void;
	/** A follow-up of the thread closed while no turn runs: re-derive its title word (Discord only). */
	settleThread?(threadRef: string): Promise<void>;
	/** Whether `threadId` is a thread of `parentId` (any parent when omitted); absent when the platform cannot say. */
	isThread?(threadId: string, parentId?: string): Promise<boolean>;
}

/** What the daemon hands a binding to build its adapter. */
export interface AdapterDeps {
	core: CoreSink;
	/** This platform's due deliveries only. */
	deliveries: DeliverySource;
	clock: AdapterClock;
	log: Logger;
	config: JabbuConfig;
	/** Lookups and cursors (recovery targets and watermarks). */
	store: Store;
	/**
	 * The adapter cannot run any more after a successful `start()` (a fatal gateway close): the daemon drops and stops
	 * it. Its pending deliveries stay for the next boot; the other platforms and the daemon itself keep running.
	 */
	detach(error: Error): void;
}

export interface ChannelBinding {
	readonly port: ChannelPort;
	createAdapter(deps: AdapterDeps): ChannelAdapter;
	/** Reads a thread for turn context; absent: the platform's turns get none. */
	readThread?: ThreadSource["replies"];
}
