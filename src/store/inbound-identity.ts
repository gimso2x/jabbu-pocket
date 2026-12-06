/** Signature parameters of an attachment URL (Discord CDN `ex`·`is`·`hm`) change on every delivery of the same file. */
const SIGNED_URL_PARAM = /([?&](?:ex|is|hm)=)[^&\s"'<>)\]]*/g;

/** A message id's text without attachment URL signatures or quote fence ids (random per `normalizeInbound` wrap). */
export function inboundIdentity(text: string): string {
	return text.replace(SIGNED_URL_PARAM, "$1").replace(/^(<<<(?:end-)?quoted-)[0-9a-f]+>>>$/gm, "$1>>>");
}
