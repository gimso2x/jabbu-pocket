import type { ChatPlatform } from "../core/origin-key";
import type { CardTone } from "./card";
import type { ActionSelectMenu } from "./components";

export interface MessageRef {
	platform: ChatPlatform;
	conversationId: string;
	messageId: string;
	threadId?: string;
}

export interface PostTarget {
	conversationId: string;
	/** Absent: the conversation's main view. */
	threadId?: string;
}

export interface ActionButton {
	actionId: string;
	label: string;
	/** Payload the platform hands back with the click. */
	value?: string;
	style?: "primary" | "danger";
	disabled?: boolean;
}

export interface OutboundMessage {
	text: string;
	idempotencyKey?: string | undefined; // `delivery:<id>:<part>`: a storing platform dedups a repost on it.
	/** Buttons under the text. `[]` on an edit removes the buttons an earlier version had. */
	buttons?: readonly ActionButton[];
	/** Select menus under/over the text. `[]` on an edit removes menus an earlier version had. */
	selectMenus?: readonly ActionSelectMenu[];
	/** One small line under components; a plain message shows it only with components, a card on its own too. */
	buttonsNote?: string;
	title?: string;
	/** Card body in place of `text` (notifications and plain-text fallback still read `text`). */
	body?: string;
	fields?: ReadonlyArray<{ label: string; value: string }>;
	tone?: CardTone;
}

export type SecretModalResult =
	| { ok: true; value: string }
	| { ok: false; reason: "expired" | "cancelled" | "disposed" };

export interface SecretModalOptions {
	title: string;
	label: string;
	placeholder?: string | undefined;
	minLength?: number | undefined;
	maxLength?: number | undefined;
	ttlMs?: number | undefined;
}

export interface SecretModalHandle {
	customId: string;
	promise: Promise<SecretModalResult>;
	cancel: () => void;
}

export const DEFAULT_SECRET_MODAL_TTL_MS = 300_000;

export interface ChannelPort {
	readonly platform: ChatPlatform;
	post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef>;
	edit(ref: MessageRef, msg: OutboundMessage): Promise<void>;
	/** Adds (`on`) or removes one reaction emoji by name. */
	react(ref: MessageRef, name: string, on: boolean): Promise<void>;
	/** Pins `ref` in its conversation (Discord `PUT /channels/{id}/pins/{message_id}`); absent where the platform cannot. */
	pin?(ref: MessageRef): Promise<void>;
	/** Posts `bytes` as file `name`: the bytes the upload check read, never a path reopened after it (#1909). */
	uploadFile(
		target: PostTarget,
		file: { name: string; bytes: Uint8Array; title?: string; comment?: string },
	): Promise<{ fileId: string }>;
	/** Link to one message (a thread root links to its thread); `undefined` when the platform has none. */
	permalink(ref: MessageRef): Promise<string | undefined>;
	mentionUser(userId: string): string;
	/** Starts a thread from `ref` (its id becomes the thread id); absent where replies already thread. */
	openThread?(ref: MessageRef, name: string): Promise<void>;
	/** Opens a post (thread + starter message) in forum `forumId`, a server forum of `from`'s server; absent: no forums. */
	openForumThread?(forum: { forumId: string; from: string }, name: string, startText: string): Promise<MessageRef>;
	/** Archives the thread of `ref` (Discord: the thread id is `ref.threadId ?? ref.messageId`); absent where there is no such state. */
	archiveThread?(ref: MessageRef): Promise<void>;
	/** Open threads this bot owns, with their last known activity (idle-archive sweep); absent where there is no such state. */
	idleThreadCandidates?(): Promise<ThreadActivity[]>;
	/** Fresh activity of the thread of `ref`; `undefined` when it is gone, archived, locked, or not the bot's. */
	threadActivity?(ref: MessageRef): Promise<ThreadActivity | undefined>;
	/** Puts the lane state word in front of the thread's name, keeping the rest; absent where names carry no such word. */
	setThreadStatus?(ref: MessageRef, word: "working" | "waiting" | "done"): Promise<void>;
	/** Cached channel name, topic, and thread name (no network call); absent where the platform has none. */
	conversationContext?(conversationId: string, threadId?: string): ConversationContext | undefined;
	/** One-time secret/OTP input through a platform modal; `undefined` where no modal is wired (fail-closed). */
	requestSecretModal?(options: SecretModalOptions): SecretModalHandle | undefined;
}

/** One open thread's last known activity (epoch ms), for the idle-archive sweep. */
export interface ThreadActivity {
	ref: MessageRef;
	threadRef: string;
	activityAt: number;
	lastMessageId?: string | undefined;
	archiveTimestamp?: string | undefined;
}

/** Name of the channel and thread a conversation sits in, and the channel topic; each only when known. */
export interface ConversationContext {
	channelName?: string;
	topic?: string;
	threadName?: string;
}

/**
 * Platform-neutral mention inside core text. Formatters that have no port at hand write it; `renderMentions` swaps it
 * for the port's own mention syntax right before the post.
 */
export const mentionToken = (userId: string): string => `{{mention:${userId}}}`;

const MENTION_TOKEN = /\{\{mention:([^{}\s]+)\}\}/g;

export const renderMentions = (text: string, port: Pick<ChannelPort, "mentionUser">): string =>
	text.replace(MENTION_TOKEN, (_, userId: string) => port.mentionUser(userId));
