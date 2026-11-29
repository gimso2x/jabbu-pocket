import { join } from "node:path";
import {
	collectInboundNotes,
	MAX_INBOUND_DOC_BYTES,
	MAX_INBOUND_IMAGE_BYTES,
	saveInboundAttachment,
} from "../channel/attachments";
import { oneLine } from "../channel/text";
import type { Logger } from "../log";
import type { DiscordAttachment, DiscordMessageEvent, DiscordTransport } from "./transport";

/**
 * Downloads an owner message's attachments (at most `MAX_INBOUND_FILES`) into `<mediaRoot>/inbound/<message id>/`
 * and returns their prompt notes. A file whose declared size is over its cap is refused without a download.
 */
export function collectDiscordAttachments(
	deps: { mediaRoot: string | undefined; log: Logger; download: DiscordTransport["downloadAttachment"] },
	event: DiscordMessageEvent,
	files: ReadonlyArray<DiscordAttachment>,
): Promise<string[]> {
	return collectInboundNotes({
		mediaRoot: deps.mediaRoot,
		dir: (root) => join(root, "inbound", event.id),
		files,
		saveOne: (file, dir) => {
			const where = { channel: event.channel_id, id: event.id };
			const cap = (file.content_type ?? "").startsWith("image/") ? MAX_INBOUND_IMAGE_BYTES : MAX_INBOUND_DOC_BYTES;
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
