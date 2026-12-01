import { describe, expect, test } from "bun:test";
import { refreshTlaCovered } from "../src/tasks/land-tla-covered";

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
