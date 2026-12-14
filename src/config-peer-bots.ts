// `channels.discord.peerBots`: the peer bots this bot reviews with, and the wake command of each one that sleeps.

import { asRecord, invalid } from "./config-validate";

const SNOWFLAKE = /^[0-9]{17,20}$/;
/** Longest wake command argv, and the longest single argument. */
const WAKE_ARGV_MAX = 16;
const WAKE_ARG_MAX = 512;

/** One configured peer bot: its Discord user id, the name logs and prompts use, and the argv that wakes it. */
export interface PeerBotConfig {
	userId: string;
	name: string;
	/** Run without a shell, argv exactly as written, when a live server post mentions this peer; absent: never woken. */
	wakeCommand?: readonly string[] | undefined;
}

/**
 * Parses `channels.discord.peerBots` from the raw `channels.discord` record; absent stays absent. A peer may not be the
 * owner (a peer post carries no owner authority), and its `wakeCommand` is an argv of 1-16 arguments of 1-512 characters
 * each, none whitespace-only and none carrying a NUL.
 */
export function parsePeerBots(configPath: string, value: unknown, ownerUserId: string): PeerBotConfig[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) invalid(configPath, "channels.discord.peerBots");
	return value.map((entry, i) => {
		const field = `channels.discord.peerBots.${i}`;
		const peer = asRecord(entry);
		// The owner is never a peer: a peer message carries no owner authority, so listing the owner would only shadow it.
		if (
			peer === undefined ||
			typeof peer.userId !== "string" ||
			!SNOWFLAKE.test(peer.userId) ||
			peer.userId === ownerUserId
		) {
			invalid(configPath, `${field}.userId`);
		}
		const { name, wakeCommand: wake } = peer;
		if (typeof name !== "string" || name.length < 1 || name.length > 32) invalid(configPath, `${field}.name`);
		const wakeCommand = wake === undefined ? undefined : parseWakeCommand(configPath, `${field}.wakeCommand`, wake);
		for (const key of Object.keys(peer))
			if (key !== "userId" && key !== "name" && key !== "wakeCommand") invalid(configPath, `${field}.${key}`);
		return { userId: peer.userId, name, ...(wakeCommand === undefined ? {} : { wakeCommand }) };
	});
}

/** One wake command: an argv the process is started with as written (no shell, nothing interpolated). */
function parseWakeCommand(configPath: string, field: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > WAKE_ARGV_MAX) invalid(configPath, field);
	for (const arg of value) {
		if (typeof arg !== "string" || arg.length === 0 || arg.length > WAKE_ARG_MAX) invalid(configPath, field);
		if (arg.trim() === "" || arg.includes("\0")) invalid(configPath, field);
	}
	return [...(value as string[])];
}
