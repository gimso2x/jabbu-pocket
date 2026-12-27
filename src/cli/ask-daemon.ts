import { join } from "node:path";
import { errorMessage } from "../attempt";
import { callDaemon, callDaemonWhenUp } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { IpcNoResponse } from "../ipc-errors";
import { isRecord } from "../omp/type-guards";
import { fail } from "./command";
import { lacksConfig } from "./home-config";

/** How long a command keeps trying while no daemon listens (a restart takes up to about two minutes). */
const WAIT_MS = 180_000;

export type DaemonDeps = Parameters<typeof callDaemonWhenUp>[3];

/**
 * One request to the daemon of `homeDir`, waiting out a restart instead of losing the message. `lost` words a request
 * that went out but got no answer: the daemon may already have acted on it.
 */
export async function askDaemon(
	name: string,
	homeDir: string,
	request: Record<string, unknown>,
	{ lost, ...deps }: DaemonDeps & { lost?: string } = {},
): Promise<unknown> {
	// A detached follow-up started without JABBU_HOME lands on the default home, where no daemon will ever come up:
	// say so now instead of waiting out WAIT_MS and failing as if the daemon were restarting.
	if (lacksConfig(homeDir))
		fail(`${name}: ${escapeControl(homeDir)} is not a jabbu home (no config.json); set JABBU_HOME to the bot's home`);
	return await reached(name, callDaemonWhenUp(join(homeDir, "jabbu.sock"), request, WAIT_MS, deps), lost);
}

/** One request to a daemon that must be up now. */
export const askDaemonNow = (name: string, homeDir: string, request: Record<string, unknown>): Promise<unknown> =>
	reached(name, callDaemon(join(homeDir, "jabbu.sock"), request, 10_000));

/** The answer the daemon marked `ok`; anything else ends the command with the daemon's reason. */
export function accepted(name: string, answer: unknown, isGood = true): Record<string, unknown> {
	if (isRecord(answer) && answer.ok === true && isGood) return answer;
	fail(`${name} failed: ${isRecord(answer) && "error" in answer ? String(answer.error) : "unknown"}`);
}

async function reached(name: string, answer: Promise<unknown>, lost?: string): Promise<unknown> {
	try {
		return await answer;
	} catch (error) {
		if (lost !== undefined && error instanceof IpcNoResponse)
			fail(`${name}: no daemon answer (${errorMessage(error)}) — ${lost}`);
		fail(`${name}: daemon not reachable (${errorMessage(error)})`);
	}
}
