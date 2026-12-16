import { basename } from "node:path";
import { errorText } from "../channel/text";
import { parseChatOrigin } from "../core/origin-key";
import { redact } from "../redact";
import { readUploadable } from "../safety/host-tools";
import type { DaemonContext } from "./daemon-context";

function optionalString(request: Record<string, unknown>, key: string): string | undefined {
	const value = request[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`upload: ${key} must be a string`);
	return value === "" ? undefined : value;
}

/** Handles IPC `op: "upload"` by validating path safety, uploading via the channel port, and returning the link. */
export async function handleUploadIpc(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> {
	const origin = typeof request.origin === "string" ? request.origin.trim() : "";
	const path = typeof request.path === "string" ? request.path.trim() : "";
	if (origin === "" || path === "") return { ok: false, error: "upload needs origin and path strings" };
	const chatOrigin = parseChatOrigin(origin);
	if (chatOrigin === undefined) {
		return { ok: false, error: "upload requires a chat origin (e.g. discord/ch/<id> or discord/dm/<id>)" };
	}
	try {
		const thread = optionalString(request, "thread");
		const title = optionalString(request, "title");
		const comment = optionalString(request, "comment");
		const threadId = thread ?? chatOrigin.threadId;
		const { config } = ctx.options;
		const file = readUploadable(path, {
			homeDir: config.homeDir,
			workspaceDir: config.workspaceDir,
			extraForbiddenPaths: () => ctx.options.config.hostTools?.extraForbiddenPaths ?? [],
		});
		const real = file.path;
		const port = ctx.channels.portFor(chatOrigin.conversationId);
		const { fileId } = await port.uploadFile(
			{ conversationId: chatOrigin.conversationId, ...(threadId === undefined ? {} : { threadId }) },
			{
				name: basename(real),
				bytes: file.bytes,
				...(title === undefined ? {} : { title }),
				...(comment === undefined ? {} : { comment: redact(comment) }),
			},
		);
		const url = await port
			.permalink({
				platform: chatOrigin.platform,
				conversationId: chatOrigin.conversationId,
				messageId: fileId,
				...(threadId === undefined ? {} : { threadId }),
			})
			.catch((error: unknown) => {
				ctx.log.warn("permalink_failed", { origin, error: errorText(error) });
				return undefined;
			});
		ctx.log.info("file_uploaded", {
			origin,
			file: basename(real),
			id: fileId,
			...(threadId === undefined ? {} : { thread: threadId }),
			source: "ipc",
		});
		return { ok: true, fileId, ...(url === undefined ? {} : { url }) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
