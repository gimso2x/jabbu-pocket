import { randomBytes } from "node:crypto";
import { wrapQuoted } from "../core/normalize";
import { redactThenClip } from "../redact";
import type { InboundRow } from "../store/db-rows";

/** The owner-origin block keeps at most this many characters of the quoted message (`redactThenClip` before it). */
export const OWNER_ORIGIN_MAX_CHARS = 2_000;

/** Id suffix of the row that carries an owner message, with the model's memo, into a thread opened for it. */
const HANDOFF_SUFFIX = "#handoff";

/** The slice of {@link Store} the block reads: with a `limit`, the owner's own rows of one origin (newest first). */
interface InboundLookup {
	listInbound(filter: { originKey: string; limit?: number }): InboundRow[];
	getInbound(platformMessageId: string): InboundRow | undefined;
}

/** The newest owner message at `originKey`; in a thread the owner has not written in yet, the message it was opened for. */
function newestOwnerRow(originKey: string, store: InboundLookup): InboundRow | undefined {
	const own = store.listInbound({ originKey, limit: 1 })[0];
	if (own !== undefined) return own;
	const handoff = store.listInbound({ originKey }).findLast((row) => row.platformMessageId.endsWith(HANDOFF_SUFFIX));
	const source = handoff && store.getInbound(handoff.platformMessageId.slice(0, -HANDOFF_SUFFIX.length));
	return source === undefined || source.injected || source.peerUserId !== null ? undefined : source;
}

/**
 * The lane start prompt's `[오너 원문]` block: the newest owner message at `originKey`, masked, clipped to
 * {@link OWNER_ORIGIN_MAX_CHARS} (a lone surrogate never survives the cut) with a cut marker, and wrapped in a quoted
 * fence so the original wording reaches the worker without reading as instructions. No origin, no owner message, or an
 * empty one yields `undefined`, so the section is left out.
 */
export function ownerOriginBlock(originKey: string | undefined, store: InboundLookup): string | undefined {
	if (originKey === undefined) return undefined;
	const raw = newestOwnerRow(originKey, store)?.textRef.trim();
	if (raw === undefined || raw === "") return undefined;
	const masked = redactThenClip(raw, OWNER_ORIGIN_MAX_CHARS);
	const text =
		raw.length > OWNER_ORIGIN_MAX_CHARS
			? `${masked}\n[오너 원문 ${raw.length}자 중 앞 ${OWNER_ORIGIN_MAX_CHARS}자만 포함]`
			: masked;
	return wrapQuoted([text], randomBytes(8).toString("hex"), "오너 원문") || undefined;
}
