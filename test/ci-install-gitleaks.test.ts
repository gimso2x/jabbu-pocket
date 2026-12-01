// gitleaks 설치 스크립트: CI는 태그 설치나 파이프 다운로드 대신 고정 버전을
// 받아 체크섬을 확인한 바이트만 설치한다. 외부 호출(curl·timeout·sleep·sha256sum·tar)은 PATH 앞 shim으로 대신한다.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeInstallerRunner } from "./helpers/installer-shims";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "ci-install-gitleaks.sh");
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => trackedTempDir(scratch, prefix);

/** Run the installer with the shims first on PATH. */
const install = makeInstallerRunner({
	script: SCRIPT,
	prefix: "gitleaks",
	archiveBytes: "tarball-bytes",
	extractShim: {
		name: "tar",
		body: `dir=""; prev=""
for a in "$@"; do [ "$prev" = "-C" ] && dir=$a; prev=$a; done
printf '#!/bin/sh\\nexit 0\\n' > "$dir/gitleaks"; chmod +x "$dir/gitleaks"\n`,
	},
	dirs: scratch,
});

const leftovers = (binDir: string): string[] =>
	readdirSync(binDir).filter((name) => name.startsWith(".gitleaks-download"));

describe("ci-install-gitleaks", () => {
	test.each([0, 2])("installs only verified bytes after %s transient failures", (failTimes) => {
		const binDir = tempDir("gitleaks-bin-");
		const result = install(binDir, { FAIL_TIMES: String(failTimes), FAIL_EXIT: "1" });
		expect(result.code).toBe(0);
		expect(readFileSync(join(binDir, "gitleaks"), "utf8")).toContain("exit 0");
		// Every byte that got installed came from a tarball the checksum step saw.
		expect(result.log).toContain("sha256sum -c -");
		expect(result.stdin).toContain("a65b5253807a68ac0cafa4414031fd740aeb55f54fb7e55f386acb52e6a840eb");
		expect(result.stdin).toContain("gitleaks.tar.gz");
		// Retries back off 20 then 40 seconds.
		const sleeps = result.log.split("\n").filter((line) => line.startsWith("sleep "));
		expect(sleeps).toEqual(failTimes === 0 ? [] : ["sleep 20", "sleep 40"].slice(0, failTimes));
		expect(leftovers(binDir)).toEqual([]);
	});

	test.each([1, 124])("bounds retries and cleans partial bytes on download exit %s", (failExit) => {
		const binDir = tempDir("gitleaks-bin-");
		writeFileSync(join(binDir, "gitleaks"), "previous");
		const result = install(binDir, { FAIL_TIMES: "9", FAIL_EXIT: String(failExit) });
		expect(result.code).toBe(22);
		// Three attempts, two waits, then give up without touching the installed binary.
		expect(result.log.split("\n").filter((line) => line.startsWith("curl ")).length).toBe(3);
		expect(result.log.split("\n").filter((line) => line.startsWith("sleep "))).toEqual(["sleep 20", "sleep 40"]);
		expect(readFileSync(join(binDir, "gitleaks"), "utf8")).toBe("previous");
		expect(leftovers(binDir)).toEqual([]);
	});

	test.each(["aarch64", "arm64"])("arm64 (%s) downloads the arm64 asset and verifies its own checksum", (arch) => {
		const binDir = tempDir("gitleaks-bin-");
		const result = install(binDir, {}, arch);
		expect(result.code).toBe(0);
		expect(result.log).toContain("gitleaks_8.28.0_linux_arm64.tar.gz");
		expect(result.log).not.toContain("linux_x64");
		expect(result.stdin).toContain("eff65261156100e5d94a6b3dec313d532fddfe19ae1590bf7a2b4f2699128356");
		expect(readFileSync(join(binDir, "gitleaks"), "utf8")).toContain("exit 0");
	});

	test("x86_64 downloads the x64 asset", () => {
		const result = install(tempDir("gitleaks-bin-"), {}, "x86_64");
		expect(result.log).toContain("gitleaks_8.28.0_linux_x64.tar.gz");
		expect(result.log).not.toContain("linux_arm64");
	});

	test.each(["armv7l", "riscv64", "i686"])("unsupported architecture %s fails before any download", (arch) => {
		const binDir = tempDir("gitleaks-bin-");
		const result = install(binDir, {}, arch);
		expect(result.code).not.toBe(0);
		expect(result.err).toContain(arch);
		expect(result.log).not.toContain("curl ");
		expect(existsSync(join(binDir, "gitleaks"))).toBe(false);
	});

	test("checksum rejection preserves the existing binary and cleans the download", () => {
		const binDir = tempDir("gitleaks-bin-");
		writeFileSync(join(binDir, "gitleaks"), "previous");
		const result = install(binDir, { SHA_OK: "0" });
		expect(result.code).not.toBe(0);
		expect(result.log).not.toContain("tar ");
		expect(readFileSync(join(binDir, "gitleaks"), "utf8")).toBe("previous");
		expect(leftovers(binDir)).toEqual([]);
	});

	test("a missing BIN_DIR argument prints usage instead of installing somewhere", () => {
		const p = Bun.spawnSync(["bash", SCRIPT], { stdout: "pipe", stderr: "pipe" });
		expect(p.exitCode).toBe(2);
		expect(new TextDecoder().decode(p.stderr).trim()).toBe("usage: ci-install-gitleaks.sh BIN_DIR");
	});
});
