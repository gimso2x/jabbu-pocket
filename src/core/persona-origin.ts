import { parseChatOrigin } from "./origin-key";

/** Only the owner-DM persona session registers monitors; monitor and lane sessions never get these tools. */
export const isPersonaOrigin = (originKey: string): boolean =>
	parseChatOrigin(originKey)?.kind === "dm" && parseChatOrigin(originKey)?.threadId === undefined;
