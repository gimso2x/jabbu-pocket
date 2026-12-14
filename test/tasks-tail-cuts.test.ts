import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskOriginKey } from "../src/core/origin-prefixes";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { taskMailboxPort } from "../src/daemon/daemon-task-resume";
import { AGY_LAST_ANSWER_FILE } from "../src/omp/agy-print-answer";
import { buildHandoffBrief } from "../src/tasks/handoff";
import { refreshTlaCovered } from "../src/tasks/land-tla-covered";
import { headlessRuntime } from "../src/tasks/runtime";
import { failedCommandDetail, signalTail } from "../src/tasks/signal-eval";
import { fakeMailbox, localTask } from "./helpers/local-task";

describe("tasks-handoff-tail-surrogate", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	const brief = (progress: string) =>
		buildHandoffBrief({ from: "a", to: "b", specPath: "/s", progress, screen: undefined });

	describe("the handoff brief's PROGRESS tail never starts on half an emoji", () => {
		test("the 6000-char tail drops only the orphaned low half of a split pair", () => {
			const text = brief(`${"p".repeat(6000)}😀${"q".repeat(5999)}`);
			expect(LONE.test(text)).toBe(false);
			expect(text).toContain(`…${"q".repeat(5999)}`);
		});

		test("a pair that fits whole in the tail is kept", () => {
			const text = brief(`${"p".repeat(5999)}😀${"q".repeat(5998)}`);
			expect(LONE.test(text)).toBe(false);
			expect(text).toContain(`…😀${"q".repeat(5998)}`);
		});

		test("a short progress passes through untouched", () => {
			expect(brief("짧은 진행 😀")).toContain("짧은 진행 😀");
		});
	});
});

describe("tasks-land-tla-tail-surrogate", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	const runWith =
		(strictStdout: string) =>
		async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
			argv.length === 1 ? { code: 1, stdout: "", stderr: "" } : { code: 1, stdout: strictStdout, stderr: "" };

	const gitNever = async (): Promise<never> => {
		throw new Error("git must not run on the rework path");
	};

	const reworkNotice = async (strictStdout: string): Promise<string> => {
		const res = await refreshTlaCovered(process.cwd(), gitNever as never, runWith(strictStdout) as never);
		if (res.kind !== "rework") throw new Error(`unexpected ${res.kind}`);
		return res.notice;
	};

	describe("the TLA rework notice tail never starts on half an emoji", () => {
		test("the 600-char tail drops only the orphaned low half of a split pair", async () => {
			const notice = await reworkNotice(`${"t".repeat(600)}😀${"u".repeat(599)}`);
			expect(LONE.test(notice)).toBe(false);
			expect(notice).toContain("u".repeat(599));
			expect(notice).not.toContain("😀");
		});

		test("a pair that fits whole in the tail is kept", async () => {
			const notice = await reworkNotice(`${"t".repeat(600)}😀${"u".repeat(598)}`);
			expect(LONE.test(notice)).toBe(false);
			expect(notice).toContain(`😀${"u".repeat(598)}`);
		});
	});
});

describe("tasks-read-tail-surrogate", () => {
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
});

describe("tasks-signal-tail-surrogate", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	describe("signalTail (the tail shown in Korean check verdicts) never starts on half an emoji", () => {
		test("the last-80 cut drops only the orphaned low half of a split pair", () => {
			const cut = signalTail(`${"a".repeat(80)}😀${"b".repeat(79)}`);
			expect(LONE.test(cut)).toBe(false);
			expect(cut).toBe(`…${"b".repeat(79)}`);
		});

		test("a pair that fits whole in the tail is kept", () => {
			const kept = signalTail(`${"a".repeat(81)}😀${"b".repeat(78)}`);
			expect(LONE.test(kept)).toBe(false);
			expect(kept).toBe(`…😀${"b".repeat(78)}`);
		});

		test("short text passes through untouched", () => {
			expect(signalTail("짧은 출력 😀")).toBe("짧은 출력 😀");
		});
	});
});

describe("failedCommandDetail names the failed bun tests before the summary tail", () => {
	test("without (fail) lines the verdict is the exit code and the tail", () => {
		expect(failedCommandDetail(1, "boom")).toBe("exit 1: boom");
		expect(failedCommandDetail(2, "")).toBe("exit 2: (출력 없음)");
	});

	test("(fail) names come first, their timing dropped, duplicates once", () => {
		const output = [
			"test/init.test.ts:",
			"(fail) init > a slow case [5001.23ms]",
			"(fail) lanes > pause",
			"(fail) init > a slow case [5002.00ms]",
			" 7279 pass",
			" 2 fail",
		].join("\n");
		const [names, tail] = failedCommandDetail(1, output).split(" | ");
		expect(names).toBe("exit 1: (fail) init > a slow case; (fail) lanes > pause");
		expect(tail?.endsWith("7279 pass 2 fail")).toBe(true);
	});

	test("past three names the rest is counted", () => {
		const output = ["a", "b", "c", "d", "e"].map((name) => `(fail) ${name}`).join("\n");
		expect(failedCommandDetail(1, output).split(" | ")[0]).toBe("exit 1: (fail) a; (fail) b; (fail) c; 외 2건");
	});
});
