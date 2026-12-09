/** First millisecond of the Discord epoch (2015-01-01T00:00:00Z); a snowflake's top 42 bits count from here. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000n;

/** The smallest snowflake of `ms`: `after=` it lists everything posted from that moment on. */
export function snowflakeAt(ms: number): string {
	const since = BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS;
	return String(since > 0n ? since << 22n : 0n);
}

/**
 * The `https://discord.com/channels/…` link that opens a Discord conversation: a DM at its message
 * (`discord/dm/…`, `<dm>:<message>`), a server thread or a lane (`<parent>:<thread>`) at the thread, a server channel
 * at its message. "" for a ref that is not two snowflakes, or a server conversation without the one server id.
 */
export function discordThreadHref(
	guild: string | null | undefined,
	originKey: string | null | undefined,
	threadRef: string | null | undefined,
): string {
	const ref = /^(\d{17,20}):(\d{17,20})$/.exec(threadRef ?? "");
	if (ref === null) return "";
	const key = (originKey ?? "").replace(/^[^/:]+:/, "");
	if (key.startsWith("discord/dm/")) return `https://discord.com/channels/@me/${ref[1]}/${ref[2]}`;
	if (!guild) return "";
	if (/^discord\/ch\/\d+\/t\/\d+$/.test(key) || key.startsWith("jabbu/work/")) {
		return `https://discord.com/channels/${guild}/${ref[2]}`;
	}
	if (key.startsWith("discord/ch/")) return `https://discord.com/channels/${guild}/${ref[1]}/${ref[2]}`;
	return "";
}
