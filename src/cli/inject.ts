import { parseArgs } from "node:util";
import { accepted, askDaemon } from "./ask-daemon";
import { command, out, usageError } from "./command";

/** `jabbu-pocket inject`: an owner message into a conversation (also the job-end `[자동 후속]` of a `followup arm`). */
export const injectCommand = command(async (args: string[], homeDir: string) => {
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
	const { origin, text, quoted, thread, "followup-id": followupId } = values;
	if (followupId !== undefined && !/^\d+$/.test(followupId))
		usageError("inject: --followup-id is the number `followup arm` printed");
	if (!values["as-owner"] || origin === undefined || text === undefined)
		usageError("inject needs --origin, --as-owner and --text", (await import("./help")).USAGE);
	// The daemon posts its marker before it judges the text: a blank text would leave an empty marker behind.
	if (text.trim() === "") usageError("inject: --text is empty; give the message text");
	const answer = await askDaemon(
		"inject",
		homeDir,
		{
			op: "inject",
			origin,
			asOwner: true,
			text,
			quoted,
			thread,
			followupId: followupId === undefined ? undefined : Number(followupId),
		},
		{ lost: "the request may have been delivered; check the conversation before retrying" },
	);
	const complete = typeof answer === "object" && answer !== null && "nonce" in answer && "threadRef" in answer;
	const { nonce, threadRef } = accepted("inject", answer, complete);
	out(JSON.stringify({ nonce, threadRef }));
	return 0;
});
