import { randomBytes } from "node:crypto";
import { wrapQuoted } from "../core/normalize";
import { redactThenClip } from "../redact";
import type { InboundRow } from "../store/db-rows";

/** The owner-origin block keeps at most this many characters of the quoted message (`redactThenClip` before it). */
export const OWNER_ORIGIN_MAX_CHARS = 2_000;

/** The slice of {@link Store} the block reads: the newest owner inbound rows of one origin (newest first). */
interface InboundLookup {
	listInbound(filter: { originKey: string; limit: number }): InboundRow[];
}

/**
 * The lane start prompt's `[오너 원문]` block: the newest owner message at `originKey`, masked, clipped to
 * {@link OWNER_ORIGIN_MAX_CHARS} (a lone surrogate never survives the cut) with a cut marker, and wrapped in a quoted
 * fence so the original wording reaches the worker without reading as instructions. No origin, no owner message, or an
 * empty one yields `undefined`, so the section is left out.
 */
export function ownerOriginBlock(originKey: string | undefined, store: InboundLookup): string | undefined {
	if (originKey === undefined) return undefined;
	const raw = store.listInbound({ originKey, limit: 1 })[0]?.textRef.trim();
	if (raw === undefined || raw === "") return undefined;
	const masked = redactThenClip(raw, OWNER_ORIGIN_MAX_CHARS);
	const text =
		raw.length > OWNER_ORIGIN_MAX_CHARS
			? `${masked}\n[오너 원문 ${raw.length}자 중 앞 ${OWNER_ORIGIN_MAX_CHARS}자만 포함]`
			: masked;
	return wrapQuoted([text], randomBytes(8).toString("hex"), "오너 원문") || undefined;
}
