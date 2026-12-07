// `channels.discord.laneForumId`: the server forum where lanes open as posts.

import { invalid } from "./config-validate";

const SNOWFLAKE = /^[0-9]{17,20}$/;

/**
 * Parses `laneForumId` from the raw `channels.discord` record. Absent → undefined (off). It must be a snowflake and
 * never the id of the lane, log, escalation or alert text channel (a forum is not one of those).
 */
export function parseLaneForumId(configPath: string, record: Record<string, unknown>): string | undefined {
	const id = record.laneForumId;
	if (id === undefined) return undefined;
	const taken = [record.laneChannelId, record.logChannelId, record.escalationChannelId, record.alertChannelId];
	if (typeof id !== "string" || !SNOWFLAKE.test(id) || taken.includes(id)) {
		invalid(configPath, "channels.discord.laneForumId");
	}
	return id;
}
