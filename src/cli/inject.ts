import { join } from "node:path";
import { parseArgs } from "node:util";
import { callDaemonWhenUp } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { IpcNoResponse } from "../ipc-errors";
import { isRecord } from "../omp/type-guards";
import { lacksConfig } from "./home-config";

/** How long `inject` keeps trying while no daemon listens (a restart takes up to about two minutes). */
const WAIT_MS = 180_000;

/** `jabbu-pocket inject`: an owner message into a conversation (also the job-end `[자동 후속]` of a `followup arm`). */
export async function injectCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string" },
			"as-owner": { type: "boolean" },
			text: { type: "string" },
			quoted: { type: "string" },
			thread: { type: "string" },
			"followup-id": { type: "string" },
		},
	});
	const followupId = values["followup-id"];
	if (followupId !== undefined && !/^\d+$/.test(followupId)) {
		process.stderr.write("inject: --followup-id is the number `followup arm` printed\n");
		return 2;
	}
	if (!values["as-owner"] || values.origin === undefined || values.text === undefined) {
		process.stderr.write(`inject needs --origin, --as-owner and --text\n${(await import("./help")).USAGE}`);
		return 2;
	}
	// The daemon posts its marker before it judges the text: a blank text would leave an empty marker behind.
	if (values.text.trim() === "") {
		process.stderr.write("inject: --text is empty; give the message text\n");
		return 2;
	}
	// A detached follow-up started without JABBU_HOME lands on the default home, where no daemon will ever come up:
	// say so now instead of waiting out WAIT_MS and failing as if the daemon were restarting.
	if (lacksConfig(homeDir)) {
		process.stderr.write(
			`inject: ${escapeControl(homeDir)} is not a jabbu home (no config.json); set JABBU_HOME to the bot's home\n`,
		);
		return 1;
	}
	let response: unknown;
	try {
		// A detached follow-up may fire while the daemon restarts: wait for the next one instead of losing the message.
		response = await callDaemonWhenUp(
			join(homeDir, "jabbu.sock"),
			{
				op: "inject",
				origin: values.origin,
				asOwner: true,
				text: values.text,
				quoted: values.quoted,
				thread: values.thread,
				followupId: followupId === undefined ? undefined : Number(followupId),
			},
			WAIT_MS,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof IpcNoResponse) {
			// The request went out: the daemon may already have posted the marker and queued the message.
			process.stderr.write(
				`inject: no daemon answer (${message}) — the request may have been delivered; check the conversation before retrying\n`,
			);
		} else process.stderr.write(`inject: daemon not reachable (${message})\n`);
		return 1;
	}
	if (isRecord(response) && response.ok === true && "nonce" in response && "threadRef" in response) {
		process.stdout.write(`${JSON.stringify({ nonce: response.nonce, threadRef: response.threadRef })}\n`);
		return 0;
	}
	const reason = isRecord(response) && "error" in response ? String(response.error) : "unknown";
	process.stderr.write(`inject failed: ${reason}\n`);
	return 1;
}
