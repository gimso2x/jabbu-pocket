import { homedir } from "node:os";

/** Replaces the current user's home directory path (e.g. `/home/alice`) with `~` at path boundaries. */
export function maskHomePath(text: string, home = process.env.HOME ?? homedir()): string {
	const base = home.replace(/\/+$/, "");
	if (base.length <= 1) return text;
	const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_.-])`, "g"), "~");
}

/** A home root on another host (`/home/<user>`, `/Users/<user>`): the remote user's name is not this bot's, so the local-home mask misses it. */
export const maskHomeRoots = (text: string): string =>
	text.replace(/(?<![A-Za-z0-9_./-])\/(?:home|Users)\/[A-Za-z0-9_][A-Za-z0-9_.-]*(?![A-Za-z0-9_.-])/g, "~");
