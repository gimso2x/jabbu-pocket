import { open, realpath, stat } from "node:fs/promises";
import { sniffImageMime } from "../channel/attachments";
import { type FenceMark, fenceCloses, fenceOpen } from "../channel/fence";
import type { Logger } from "../log";
import { unmaskHomePath } from "../redact-home";
import { isInside } from "../safety/inside";

/*
 * Inbound image attachments as ACP `image` prompt blocks. The adapters save a chat attachment under
 * `<homeDir>/media/inbound/<message>/` and append a note line `[첨부: <path> (<mimetype>)]` to the text
 * (`src/channel/attachments.ts`). Any standalone line of that shape outside a code fence and outside a
 * `<<<quoted-…>>>` block is checked, and only a regular image file inside the inbound root is read: other
 * `media` files, quoted or recalled notes and thread-context lines never reach the model as bytes.
 */

/** At most this many images go with one prompt (the first ones). */
export const MAX_PROMPT_IMAGES = 4;
/** An image file larger than this is left to the agent's own tools. */
export const MAX_PROMPT_IMAGE_BYTES = 5 * 1024 * 1024;
/** Total raw image bytes attached inline per prompt; extra images fall back to paths (`overLimit`). */
export const MAX_PROMPT_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;

/** A `type` (not an interface) so it passes as the driver's `Record<string, unknown>` prompt block. */
export type AcpImageBlock = {
	type: "image";
	mimeType: string;
	data: string;
};

type SkipReason = "outside" | "missing" | "too_large" | "not_image" | "over_limit" | "over_total_bytes";

const NOTE_LINE = /^\s*\[첨부: (.+) \((image\/[^()\s]+)\)\]\s*$/;
const QUOTE_OPEN = /^<<<quoted-([^>\n]*)>>>$/;
const MAGIC_HEAD_BYTES = 12;

/** Paths of the image notes that stand alone on a line outside fences and quoted blocks, in order. */
function notedImagePaths(text: string): string[] {
	const paths: string[] = [];
	let fence: FenceMark | undefined;
	let quoteEnd: string | undefined;
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (quoteEnd !== undefined) {
			if (trimmed === quoteEnd) quoteEnd = undefined;
			continue;
		}
		if (fence !== undefined) {
			if (fenceCloses(line, fence)) fence = undefined;
			continue;
		}
		const open = fenceOpen(line);
		if (open !== undefined) {
			fence = open;
			continue;
		}
		const quote = QUOTE_OPEN.exec(trimmed);
		if (quote !== null) {
			// An open marker without its end hides the rest of the text.
			quoteEnd = `<<<end-quoted-${quote[1]}>>>`;
			continue;
		}
		const path = NOTE_LINE.exec(line)?.[1];
		if (path !== undefined) paths.push(path);
	}
	return paths;
}

/** One candidate's block and raw byte length, or why it was skipped. Any filesystem failure counts as `missing`. */
async function readImage(path: string, root: string): Promise<{ block: AcpImageBlock; bytes: number } | SkipReason> {
	let real: string;
	try {
		// The ledger stores the text with the home masked (`~/…`).
		real = await realpath(unmaskHomePath(path));
	} catch {
		return "missing";
	}
	if (real === root || !isInside(real, root)) return "outside";
	try {
		const info = await stat(real);
		if (!info.isFile()) return "not_image";
		if (info.size > MAX_PROMPT_IMAGE_BYTES) return "too_large";
		const handle = await open(real, "r");
		try {
			const head = new Uint8Array(MAGIC_HEAD_BYTES);
			await handle.read(head, 0, MAGIC_HEAD_BYTES, 0);
			const mimeType = sniffImageMime(head);
			if (mimeType === undefined) return "not_image";
			const bytes = await handle.readFile();
			// The file may have grown since `stat`.
			if (bytes.length > MAX_PROMPT_IMAGE_BYTES) return "too_large";
			return { block: { type: "image", mimeType, data: bytes.toString("base64") }, bytes: bytes.length };
		} finally {
			await handle.close();
		}
	} catch {
		return "missing";
	}
}

/** Optional per-prompt inline image count and aggregate raw-byte limits. */
export interface PromptImageLimits {
	maxImages?: number;
	maxTotalBytes?: number;
}

/** Next lower inline-image cap after a media/payload rejection (`4 → 2 → 1 → 0`), or `undefined` when already 0. */
export function nextImageCap(sentCount: number, currentCap?: number): number | undefined {
	const base = currentCap === undefined ? sentCount : Math.min(sentCount, currentCap);
	if (base <= 0) return undefined;
	return base <= 1 ? 0 : Math.floor(base / 2);
}

/** What `promptImageBlocks` returns: the image blocks, the noted paths past the cap that got no bytes, and the noted paths that failed to read (missing / too large / not an image / outside). */
export interface PromptImageResult {
	blocks: AcpImageBlock[];
	overLimit: string[];
	skipped: string[];
}

/** One line appended to the sent text when notes past the cap got no bytes; "" when all were attached. */
export function overLimitNote(total: number, attached: number): string {
	return total <= attached
		? ""
		: `\n[첨부 ${total}개 중 ${attached}개만 이미지로 첨부됨 — 나머지는 경로로 직접 열어 본다]`;
}

/**
 * The image blocks for the attachment notes in `text` (see the file comment); none without `inboundRoot` or when it
 * does not exist. Every skipped note is logged `agy.acp.image_skipped` with its reason, the taken ones together as
 * `agy.acp.image_attached`. Notes past the count or total-byte cap come back in `overLimit` and notes that failed to
 * read in `skipped`, so the caller can say how many of the noted paths got no bytes.
 */
export async function promptImageBlocks(
	text: string,
	inboundRoot: string | undefined,
	log?: Logger,
	origin?: string,
	limits?: PromptImageLimits,
): Promise<PromptImageResult> {
	if (inboundRoot === undefined) return { blocks: [], overLimit: [], skipped: [] };
	const paths = notedImagePaths(text);
	if (paths.length === 0) return { blocks: [], overLimit: [], skipped: [] };
	let root: string;
	try {
		root = await realpath(inboundRoot);
	} catch {
		return { blocks: [], overLimit: [], skipped: [] };
	}
	const maxImages = Math.max(0, limits?.maxImages ?? MAX_PROMPT_IMAGES);
	const maxTotalBytes = Math.max(0, limits?.maxTotalBytes ?? MAX_PROMPT_TOTAL_IMAGE_BYTES);
	const blocks: AcpImageBlock[] = [];
	const overLimit: string[] = [];
	const skipped: string[] = [];
	let totalBytes = 0;
	for (const path of paths) {
		if (blocks.length >= maxImages) {
			overLimit.push(path);
			log?.info("agy.acp.image_skipped", { origin, path, reason: "over_limit" });
			continue;
		}
		const read = await readImage(path, root);
		if (typeof read === "string") {
			skipped.push(path);
			log?.info("agy.acp.image_skipped", { origin, path, reason: read });
			continue;
		}
		if (totalBytes + read.bytes > maxTotalBytes) {
			overLimit.push(path);
			log?.info("agy.acp.image_skipped", { origin, path, reason: "over_total_bytes" });
			continue;
		}
		totalBytes += read.bytes;
		blocks.push(read.block);
	}
	if (blocks.length > 0) {
		const bytes = blocks.reduce((sum, block) => sum + Buffer.byteLength(block.data, "base64"), 0);
		log?.info("agy.acp.image_attached", { origin, count: blocks.length, bytes });
	}
	return { blocks, overLimit, skipped };
}
