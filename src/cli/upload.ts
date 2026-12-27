import { parseArgs } from "node:util";
import { isRecord } from "../omp/type-guards";
import { askDaemon } from "./ask-daemon";
import { command, fail, out, usageError, warn } from "./command";
import { UPLOAD_USAGE } from "./usage";

/** CLI `jabbu-pocket upload`: uploads a safe file through the running daemon and prints its chat permalink. */
export const uploadCommand = command(async (args: string[], homeDir: string) => {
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
	if (origin === "" || path === "") usageError("upload needs --origin and --path", UPLOAD_USAGE);
	const { thread, title, comment } = values;
	const answer = await askDaemon(
		"upload",
		homeDir,
		{ op: "upload", origin, path, thread, title, comment },
		{ lost: "check the conversation before retrying" },
	);
	if (!isRecord(answer)) fail("upload: unexpected daemon answer");
	if (values.json === true) {
		out(JSON.stringify(answer));
		return answer.ok === true ? 0 : 1;
	}
	const { fileId, url } = answer;
	if (answer.ok !== true || typeof fileId !== "string")
		fail(`upload: ${typeof answer.error === "string" ? answer.error : "failed"}`);
	const linked = typeof url === "string";
	if (!linked) warn(`upload: uploaded but the message link could not be built (fileId=${fileId})`);
	out(`uploaded fileId=${fileId}${linked ? ` url=${url}` : ""}`);
	return 0;
});
