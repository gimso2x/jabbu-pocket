import type { Json } from "../omp/jsonl";
import { isRecord, list, str } from "../omp/type-guards";

/**
 * Session-record shape readers shared by the conversation builder (`thread-conversation.ts`), the transcript spans and
 * the sub-agent matcher: the timestamp of a record, its chat message, that message's content parts, and its text.
 */
export const timeOf = (entry: Json): number => Date.parse(str(entry.timestamp) ?? "");
export const messageOf = (entry: Json): Json | undefined =>
	entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
/** The content parts of a message (a string content counts as one text part). */
export const contentOf = ({ content }: Json): Json[] =>
	typeof content === "string" ? [{ type: "text", text: content }] : list(content).filter(isRecord);
export const textOf = (message: Json): string =>
	contentOf(message)
		.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join("\n");
