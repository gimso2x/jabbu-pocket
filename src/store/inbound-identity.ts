import { CLOSED_LANE_NOTICE } from "../core/lane-notice";

/** Signature parameters of an attachment URL (Discord CDN `ex`·`is`·`hm`) change on every delivery of the same file. */
const SIGNED_URL_PARAM = /([?&](?:ex|is|hm)=)[^&\s"'<>)\]]*/g;
/** The closed-lane answer-only notice is storage framing, not content (a `!followup` keeps its head). */
const CLOSED_LANE_FRAME = new RegExp(
	`^(!followup )?${CLOSED_LANE_NOTICE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n`,
);

/** A message id's text without the closed-lane notice, attachment URL signatures or quote fence ids (random per `normalizeInbound` wrap). */
export function inboundIdentity(text: string): string {
	const bare = text.replace(CLOSED_LANE_FRAME, "$1");
	return bare.replace(SIGNED_URL_PARAM, "$1").replace(/^(<<<(?:end-)?quoted-)[0-9a-f]+>>>$/gm, "$1>>>");
}
