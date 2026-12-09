import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskOriginKey } from "../src/core/origin-prefixes";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { taskMailboxPort } from "../src/daemon/daemon-task-resume";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { headlessRuntime } from "../src/tasks/runtime";
import { fakeMailbox, localTask } from "./helpers/local-task";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("task read tails (READ_TAIL_CHARS) never start on half an emoji", () => {
	const { row } = localTask("headless");
	const origin = taskOriginKey(row.agent);

	const agyRead = async (answer: string) => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-read-tail-"));
		dirs.push(dir);
		writeFileSync(join(dir, AGY_LAST_ANSWER_FILE), answer);
		const origins = new Map([[origin, { sessionDir: dir }]]);
		const ctx = { store: { getOrigin: (key: string) => origins.get(key) } } as unknown as DaemonContext;
		const agyRow = { ...row, workerModel: "agy:test-model" };
		return headlessRuntime(taskMailboxPort(ctx)).read(agyRow);
	};

	test("agy last-answer tail drops only the orphaned low half of a split pair", async () => {
		const read = await agyRead(`${"y".repeat(50)}😀${"b".repeat(3999)}`);
		expect(read.ok).toBe(true);
		expect(LONE.test(read.output ?? "")).toBe(false);
		expect(read.output).toBe("b".repeat(3999));
	});

	test("agy last-answer tail keeps a pair that fits whole", async () => {
		const read = await agyRead(`${"y".repeat(50)}😀${"b".repeat(3998)}`);
		expect(read.ok).toBe(true);
		expect(read.output).toBe(`😀${"b".repeat(3998)}`);
	});

	test("omp session-answer tail drops only the orphaned low half of a split pair", async () => {
		const mailbox = fakeMailbox();
		const dir = mkdtempSync(join(tmpdir(), "jabbu-read-tail-omp-"));
		dirs.push(dir);
		const file = join(dir, "s.jsonl");
		const line = (role: string, text: string) =>
			JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
		writeFileSync(file, `${line("assistant", `${"y".repeat(50)}😀${"b".repeat(3999)}`)}\n`);
		mailbox.files.set(origin, file);
		const read = await headlessRuntime(mailbox.port).read(row);
		expect(read.ok).toBe(true);
		expect(LONE.test(read.output ?? "")).toBe(false);
		expect(read.output).toBe("b".repeat(3999));
	});
});
