import { parseChatOrigin } from "../core/origin-key";
import { redact } from "../redact";
import type { TypicalDuration } from "../store/turn-duration";

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function extractRepoName(repo: string | null | undefined, cwd: string): string | undefined {
	const clean = redact((repo?.trim() ? repo : cwd).split(/[\\/]/).filter(Boolean).pop() ?? "");
	return clean === "" ? undefined : clean;
}

/** `DM` for any platform's owner DM; a channel by its id, named after its platform when that is Discord. */
export function originLabel(originKey: string | null, channelNames?: Record<string, string>): string | null {
	if (originKey === null) return null;
	const ref = parseChatOrigin(originKey);
	if (ref?.kind === "dm") return "DM";
	const channel = /^(slack|discord)\/ch\/([^/]+)(\/t\/[^/]+)?$/.exec(originKey);
	if (channel === null) return originKey;
	const named = channel[2] ? channelNames?.[channel[2]] : undefined;
	const head = named ?? `${channel[1] === "discord" ? "Discord " : ""}채널 ${channel[2]}`;
	return `${head} ${channel[3] === undefined ? "메인" : "스레드"}`;
}

export interface LaneInfo {
	name: string;
	originKey: string;
	title: string;
	status: string;
	cwd: string;
	updatedAt: string;
	uncertainCount: number;
	typical?: TypicalDuration;
	elapsedMs?: number;
	evidence?: { file: string; sha256: string };
	install?: string;
	landState?: string;
	prUrl?: string;
	repo?: string;
}
