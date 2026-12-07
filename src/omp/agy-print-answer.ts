import { join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { Logger } from "../log";

/** sessionDir file with the latest turn's final assistant text: the task `read` of a driver that is gone. */
export const AGY_LAST_ANSWER_FILE = "agy-last-answer.txt";

/** Where the last answer goes: the driver's session dir plus its log/origin for the failure warn. */
export interface LastAnswerTarget {
	sessionDir: string;
	log?: Logger | undefined;
	originKey?: string | undefined;
}

/** Records the turn's final answer text (0600) for the task `read` of a driver that is gone. */
export function writeAgyLastAnswer(target: LastAnswerTarget, text: string): void {
	const path = join(resolve(target.sessionDir), AGY_LAST_ANSWER_FILE);
	try {
		writeFileAtomic(path, text, PRIVATE_DURABLE);
	} catch (error) {
		target.log?.warn("agy.print.answer_failed", { origin: target.originKey, error: String(error) });
	}
}
