// An owner message's inbound attachments on the Discord adapter: the shared attachment scaffolding over the
// transport's CDN download, kept apart so `adapter.ts` stays under its LOC baseline.
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	type AttachmentDownload,
	baseMimetype,
	collectInboundNotes,
	MAX_INBOUND_DOC_BYTES,
	MAX_INBOUND_IMAGE_BYTES,
	saveInboundAttachment,
} from "../channel/attachments";
import { oneLine } from "../channel/text";
import { GRAMMAR } from "../core/origin-key";
import type { Logger } from "../log";
import type { DiscordAttachment, DiscordMessageEvent } from "./transport";

/** The message's directory under `inbound/`: its snowflake id, or a hash of an id Discord never mints (`..`). */
function messageDirName(id: string): string {
	return GRAMMAR.discord.thread.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 16);
}

/** What the adapter gives the attachment path: where files go, the log, and the transport's fetch. */
export interface AttachmentDeps {
	mediaRoot: string | undefined;
	log: Logger;
	download: AttachmentDownload;
}

/**
 * Downloads an owner message's attachments (at most `MAX_INBOUND_FILES`) into `<mediaRoot>/inbound/<message id>/`
 * and returns their prompt notes. A file whose declared size is over its cap is refused without a download.
 */
export function collectDiscordAttachments(
	deps: AttachmentDeps,
	event: DiscordMessageEvent,
	files: ReadonlyArray<DiscordAttachment>,
): Promise<string[]> {
	return collectInboundNotes({
		mediaRoot: deps.mediaRoot,
		dir: (root) => join(root, "inbound", messageDirName(event.id)),
		files,
		saveOne: (file, dir) => {
			const where = { channel: event.channel_id, id: event.id };
			// SVG is saved as a document (20 MiB cap) by saveInboundAttachment, so the pre-check must
			// use the doc cap for it too — otherwise a 21–25 MiB SVG streams ~20 MiB before failing.
			const contentType = baseMimetype(file.content_type);
			const cap =
				contentType.startsWith("image/") && contentType !== "image/svg+xml"
					? MAX_INBOUND_IMAGE_BYTES
					: MAX_INBOUND_DOC_BYTES;
			if (file.size > cap) {
				deps.log.warn("attachment_too_large", { ...where, size: file.size, max: cap });
				return `[첨부 실패: ${oneLine(file.filename, 120)} — too_large (${file.size} > ${cap} bytes)]`;
			}
			return saveInboundAttachment({
				file: { id: file.id, name: file.filename, mimetype: file.content_type, url: file.url },
				dir,
				where,
				log: deps.log,
				download: deps.download,
			});
		},
	});
}
