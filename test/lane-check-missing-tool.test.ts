import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLaneHostOps } from "../src/lanes/host";
import { runSignal, type SignalCheck, type SignalIo } from "../src/lanes/signals";
import { commitIn } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";

const world = useLandWorld();

function install(path: string): void {
	writeFileSync(path, "#!/bin/sh\nexit 0\n");
	chmodSync(path, 0o755);
}

/** The real host runner in `worktree`, as the checks use it. */
function ioIn(worktree: string): SignalIo {
	const ops = createLaneHostOps();
	return {
		runCheck: (argv) => ops.runCheck({ worktree, argv, timeoutMs: 30_000 }),
		readBytes: async () => undefined,
	};
}

const check = (worktree: string, argv: string[]): Promise<SignalCheck> =>
	runSignal(`command ${JSON.stringify(argv)}`, ioIn(worktree));

describe("a check whose program is missing", () => {
	for (const [what, argv] of [
		["a bare name", ["jabbu-no-such-tool"]],
		["a relative path", ["./no-such-tool"]],
		["an absolute path", ["/nonexistent/no-such-tool"]],
		["a program under the heavy-run style wrapper", ["setpriv", "jabbu-no-such-tool"]],
	] as const) {
		test(`${what} is marked toolMissing`, async () => {
			const result = await check(world.tempDir("jabbu-missing-tool-"), [...argv]);
			expect(result).toMatchObject({ ok: false, toolMissing: true });
		});
	}

	test("every other run without an exit code stays a plain failure", async () => {
		const dir = world.tempDir("jabbu-missing-tool-");
		writeFileSync(join(dir, "not-executable"), "x\n");
		install(join(dir, "tool"));
		writeFileSync(join(dir, "killed"), "#!/bin/sh\nkill -9 $$\n");
		chmodSync(join(dir, "killed"), 0o755);
		const gone = join(dir, "gone");
		const cases: [string, string[]][] = [
			[gone, ["true"]],
			[gone, [join(dir, "tool")]],
			[dir, ["./not-executable"]],
			[dir, ["true", "x".repeat(3_000_000)]],
			[dir, ["./killed"]],
		];
		for (const [cwd, argv] of cases) {
			const result = await check(cwd, argv);
			expect(result.ok).toBe(false);
			expect(result.detail).toStartWith("exit null");
			expect(result.toolMissing).toBeUndefined();
		}
	});

	test("installing the tool passes the same HEAD on the next claim", async () => {
		const bin = world.tempDir("jabbu-missing-tool-bin-");
		const tool = join(bin, "mytool");
		const { repo, h } = world.originHarness();
		const lane = await world.startLandLane(h, repo, {
			acceptance: [`도구 [check: command [${JSON.stringify(tool)}]]`],
		});
		commitIn(lane.cwd, "a.txt");
		expect(await world.claim(h, lane, "첫 주장")).not.toContain("검증 통과");
		expect(requireLane(h, lane.name).status).not.toBe("closed");
		install(tool);
		await world.claim(h, lane, "도구 설치 뒤 다시 주장");
		expect(requireLane(h, lane.name).status).toBe("closed");
	});
});
