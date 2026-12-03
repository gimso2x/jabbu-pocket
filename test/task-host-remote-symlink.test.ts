import { describe, expect, test } from "bun:test";
import type { ProcessRunner, RunProcessResult } from "../src/dispatch/omp";
import { createTaskHostOps } from "../src/tasks/host";

type Reply = Partial<RunProcessResult>;
type Script = (words: string[]) => Reply | undefined;

/** A fake ssh: every call is recorded (target and remote words, quotes taken off); `script` answers by the remote words. */
function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
	const calls: { target: string; words: string[] }[] = [];
	const run: ProcessRunner = async (cmd) => {
		expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
		const words = cmd
			.slice(7)
			.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
		calls.push({ target: cmd[6] as string, words });
		return { code: 0, stdout: "", timedOut: false, ...script(words) };
	};
	return { run, calls };
}

const PATH = "/home/u/wt/results.json";
const SYMLINK_ERROR = `${PATH} is a symbolic link, not a regular file`;
/** The guard answers "is a symlink" (`test ! -L` exits 1); `cat`/`base64` would happily read through it. */
const symlinked =
	(script: Script): Script =>
	(words) =>
		words[0] === "test" ? { code: 1 } : script(words);

describe("remote readFile/readBytes refuse a symlink (r45 F1)", () => {
	test("readFile fails with the local branch's ELOOP error and never runs cat", async () => {
		const { run, calls } = fake(
			symlinked((words) => (words[0] === "cat" ? { stdout: "linked-content\n" } : undefined)),
		);
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readFile(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR });
		expect(calls.map((call) => call.words[0])).toEqual(["test"]);
		expect(calls.every((call) => call.target === "wsl")).toBe(true);
	});

	test("readBytes fails the same way and never runs base64", async () => {
		const { run, calls } = fake(
			symlinked((words) =>
				words[0] === "base64" ? { stdout: Buffer.from("linked-bytes").toString("base64") } : undefined,
			),
		);
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readBytes(PATH)).toEqual({ ok: false, error: SYMLINK_ERROR });
		expect(calls.map((call) => call.words[0])).toEqual(["test"]);
	});

	test("readPlan delegates to readFile, so a symlinked plan is refused too", async () => {
		const { run, calls } = fake(symlinked((words) => (words[0] === "cat" ? { stdout: "linked plan\n" } : undefined)));
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		const plan = "/home/u/wt/doc/plans/x.md";
		expect(await ops.readPlan("doc/plans/x.md", "/home/u/wt")).toEqual({
			ok: false,
			error: `${plan} is a symbolic link, not a regular file`,
		});
		expect(calls.map((call) => call.words[0])).toEqual(["test"]);
	});

	test("a regular remote file still reads, guard first", async () => {
		const { run, calls } = fake((words) =>
			words[0] === "test"
				? { code: 0 }
				: words[0] === "cat"
					? { stdout: "hello\n" }
					: words[0] === "base64"
						? { stdout: Buffer.from("bytes").toString("base64") }
						: undefined,
		);
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readFile(PATH)).toEqual({ ok: true, value: "hello\n" });
		expect(await ops.readBytes(PATH)).toEqual({ ok: true, value: Buffer.from("bytes") });
		expect(calls.map((call) => call.words)).toEqual([
			["test", "!", "-L", PATH],
			["cat", PATH],
			["test", "!", "-L", PATH],
			["base64", PATH],
		]);
	});

	test("a missing remote file is still undefined, not a symlink error", async () => {
		const { run, calls } = fake((words) =>
			words[0] === "test" && words[1] === "!"
				? { code: 0 }
				: words[0] === "cat"
					? { code: 1, stdout: "cat: No such file" }
					: words[0] === "test" && words[1] === "-e"
						? { code: 1 }
						: undefined,
		);
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.readFile(PATH)).toEqual({ ok: true, value: undefined });
		expect(calls.map((call) => call.words[0])).toEqual(["test", "cat", "test"]);
	});
});

describe("remote writeFile refuses a dangling symlink (r45 F1 note)", () => {
	const docPath = "/home/u/wt/docs/tasks/T-20261124-13/PROGRESS.md";

	test("the shell line guards with `test ! -L`, so a failed guard fails the write", async () => {
		const { run, calls } = fake(() => ({ code: 1, stdout: "" }));
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.writeFile(docPath, "progress\n")).toEqual({
			ok: false,
			error: `write ${docPath} failed: `,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.words[0]).toContain(`test ! -e ${docPath} && test ! -L ${docPath}`);
	});

	test("a passing guard still writes", async () => {
		const { run, calls } = fake(() => ({ code: 0 }));
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.writeFile(docPath, "progress\n")).toEqual({ ok: true, value: null });
		expect(calls[0]?.words[0]).toContain(`test ! -e ${docPath} && test ! -L ${docPath}`);
		expect(calls[0]?.words[0]).toContain("base64 -d > ");
	});
});
