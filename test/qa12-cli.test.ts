import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const MAIN = join(REPO_ROOT, "src", "main.ts");

describe("qa12 item 8: --help on onboarding and check-backup-migrates", () => {
	test("onboarding --help prints usage and exits 0", () => {
		const res = Bun.spawnSync([process.execPath, MAIN, "onboarding", "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(res.exitCode).toBe(0);
		expect(res.stdout.toString()).toContain("usage:");
		expect(res.stdout.toString()).toContain("onboarding [--reset]");
		expect(res.stderr.toString()).toBe("");
	});

	test("check-backup-migrates --help prints usage and top-level --help lists it", () => {
		const sub = Bun.spawnSync([process.execPath, MAIN, "check-backup-migrates", "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(sub.exitCode).toBe(0);
		expect(sub.stdout.toString()).toContain("usage:");
		expect(sub.stdout.toString()).toContain("check-backup-migrates <backup>");
		expect(sub.stderr.toString()).toBe("");

		const top = Bun.spawnSync([process.execPath, MAIN, "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(top.exitCode).toBe(0);
		expect(top.stderr.toString()).toContain("check-backup-migrates <backup>");
	});
});
