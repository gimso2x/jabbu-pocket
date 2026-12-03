import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { callDaemonWhenUp, IpcNoResponse } from "../daemon/ipc";
import { isRecord } from "../omp/type-guards";

const UPLOAD_WAIT_MS = 180_000;

export const UPLOAD_USAGE =
	"  upload --origin <key> --path <file> [--thread <ts>] [--title <t>] [--comment <t>] [--json]  upload a file to chat and print its message URL\n";

/** CLI `jabbu-pocket upload`: uploads a safe file through the running daemon and prints its chat permalink. */
export async function uploadCommand(args: string[], homeDir: string): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string" },
			path: { type: "string" },
			thread: { type: "string" },
			title: { type: "string" },
			comment: { type: "string" },
			json: { type: "boolean" },
		},
	});
	const origin = values.origin?.trim() ?? "";
	const path = values.path?.trim() ?? "";
	if (origin === "" || path === "") {
		process.stderr.write(`upload needs --origin and --path\n${UPLOAD_USAGE}`);
		return 2;
	}
	if (!existsSync(join(homeDir, "config.json"))) {
		process.stderr.write(`upload: ${homeDir} is not a jabbu home (no config.json); set JABBU_HOME to the bot's home\n`);
		return 1;
	}
	let response: unknown;
	try {
		response = await callDaemonWhenUp(
			join(homeDir, "jabbu.sock"),
			{
				op: "upload",
				origin,
				path,
				...(values.thread === undefined ? {} : { thread: values.thread }),
				...(values.title === undefined ? {} : { title: values.title }),
				...(values.comment === undefined ? {} : { comment: values.comment }),
			},
			UPLOAD_WAIT_MS,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof IpcNoResponse) {
			process.stderr.write(`upload: no daemon answer (${message}) — check the conversation before retrying\n`);
		} else {
			process.stderr.write(`upload: daemon not reachable (${message})\n`);
		}
		return 1;
	}
	if (!isRecord(response)) {
		process.stderr.write("upload: unexpected daemon answer\n");
		return 1;
	}
	if (values.json === true) {
		process.stdout.write(`${JSON.stringify(response)}\n`);
		return response.ok === true ? 0 : 1;
	}
	if (response.ok === true && typeof response.fileId === "string") {
		if (typeof response.url !== "string")
			process.stderr.write(`upload: uploaded but the message link could not be built (fileId=${response.fileId})\n`);
		const urlSuffix = typeof response.url === "string" ? ` url=${response.url}` : "";
		process.stdout.write(`uploaded fileId=${response.fileId}${urlSuffix}\n`);
		return 0;
	}
	const reason = typeof response.error === "string" ? response.error : "failed";
	process.stderr.write(`upload: ${reason}\n`);
	return 1;
}
