import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	lastAnswerParts,
	OMP_LAST_ANSWER_FILE,
	readAgyLastAnswer,
	writeAgyLastAnswer,
	writeOmpLastAnswer,
} from "../src/omp/agy-last-answer";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";

const dir = (): string => {
	const d = mkdtempSync(join(tmpdir(), "jabbu-last-answer-"));
	mkdirSync(d, { recursive: true });
	return d;
};

test("writeOmpLastAnswer files {opRef, text} as omp-last-answer.json, 0600", () => {
	const d = dir();
	try {
		writeOmpLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "completed", text: "답" });
		expect(JSON.parse(readFileSync(join(d, OMP_LAST_ANSWER_FILE), "utf8"))).toEqual({ opRef: "op-1", text: "답" });
		expect(statSync(join(d, OMP_LAST_ANSWER_FILE)).mode & 0o777).toBe(0o600);
		expect(existsSync(join(d, AGY_LAST_ANSWER_FILE))).toBe(false);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("writeOmpLastAnswer honors lastAnswerDir over sessionDir", () => {
	const d = dir();
	const answers = join(d, "answers");
	try {
		mkdirSync(answers);
		writeOmpLastAnswer({ lastAnswerDir: answers, sessionDir: d }, { opRef: "op-1", status: "completed", text: "답" });
		expect(existsSync(join(answers, OMP_LAST_ANSWER_FILE))).toBe(true);
		expect(existsSync(join(d, OMP_LAST_ANSWER_FILE))).toBe(false);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("writeOmpLastAnswer skips error and empty finals, like the agy writer", () => {
	const d = dir();
	try {
		writeOmpLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "error", text: "boom" });
		writeOmpLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "completed", text: "" });
		expect(existsSync(join(d, OMP_LAST_ANSWER_FILE))).toBe(false);
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("readAgyLastAnswer tries the omp record after the agy one, op_ref-checked either way", () => {
	const d = dir();
	try {
		writeFileSync(join(d, OMP_LAST_ANSWER_FILE), JSON.stringify({ opRef: "op-1", text: "omp 답" }));
		expect(readAgyLastAnswer(d, "op-1")).toBe("omp 답");
		expect(readAgyLastAnswer(d, "op-other")).toBeUndefined();
		writeAgyLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "completed", text: "agy 답" });
		expect(readAgyLastAnswer(d, "op-1")).toBe("agy 답");
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("lastAnswerParts delivers the filed omp answer judged like the entry mirror", () => {
	const d = dir();
	try {
		writeOmpLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "completed", text: "복구된 답" });
		expect(lastAnswerParts(d, "op-1", "hello", false)).toEqual(["복구된 답"]);
		expect(lastAnswerParts(d, "op-2", "hello", false)).toBeUndefined();
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

test("an omp record never lands in the task read path: it raw-reads only agy-last-answer.txt", () => {
	const d = dir();
	try {
		writeOmpLastAnswer({ sessionDir: d }, { opRef: "op-1", status: "completed", text: "omp 답" });
		// Mirrors `lastAgyAnswer` (daemon-task-resume.ts): a raw read of the agy filename, no parse, no op_ref.
		expect(
			existsSync(join(d, AGY_LAST_ANSWER_FILE)) ? readFileSync(join(d, AGY_LAST_ANSWER_FILE), "utf8") : undefined,
		).toBeUndefined();
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});
