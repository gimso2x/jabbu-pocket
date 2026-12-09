import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { gjcRuntime } from "../src/daemon/gjc-runtime";
import { createLogger } from "../src/log";

const silentLog = createLogger({ clock: { now: () => 0 }, redact: (s) => s, sink: () => {} });

const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "gjc-runtime-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const configOf = (executable: string): JabbuConfig =>
	({
		homeDir: tmp(),
		configPath: "/tmp/jabbu-gjc-rt-test/config.json",
		workspaceDir: tmp(),
		ompExecutable: "/usr/bin/omp",
		channels: {},
		timezone: "Asia/Seoul",
		runtime: { gjc: { executable } },
	}) as JabbuConfig;

/** A fake `gjc` that answers `--version` with `stdout` and exits `code`. */
const fakeGjc = (stdout: string, code = 0): string => {
	const dir = tmp();
	const path = join(dir, "gjc");
	writeFileSync(path, `#!/bin/sh\nprintf '%s' ${JSON.stringify(stdout)}\nexit ${code}\n`);
	chmodSync(path, 0o755);
	return path;
};

describe("gjcRuntime boot version", () => {
	test("readBootVersion returns 'unknown' when the gjc binary is missing (r72 F4)", async () => {
		expect(await gjcRuntime.readBootVersion(configOf("/nonexistent/gjc"), silentLog)).toBe("unknown");
	});

	test("readBootVersion returns 'unknown' when `gjc --version` is unreadable (r72 F4)", async () => {
		expect(await gjcRuntime.readBootVersion(configOf(fakeGjc("garbage, no version", 1)), silentLog)).toBe("unknown");
		expect(await gjcRuntime.readBootVersion(configOf(fakeGjc("not a version line", 0)), silentLog)).toBe("unknown");
	});

	test("readBootVersion returns the version when gjc answers", async () => {
		expect(await gjcRuntime.readBootVersion(configOf(fakeGjc("gjc/0.18.12\n")), silentLog)).toBe("0.18.12");
	});

	test("assertRunnable refuses an unreadable gjc and an old version, accepts a supported one", async () => {
		const config = configOf("/nonexistent/gjc");
		await expect(gjcRuntime.assertRunnable(config, "unknown")).rejects.toThrow("gjc_version_unsupported: unknown");
		await expect(gjcRuntime.assertRunnable(config, "0.17.4")).rejects.toThrow("gjc_version_unsupported: 0.17.4");
		await expect(gjcRuntime.assertRunnable(config, "0.18.12")).resolves.toBeUndefined();
	});
});
