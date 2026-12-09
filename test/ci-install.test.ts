// bun·gitleaks 설치 스크립트: CI는 태그 설치나 파이프 다운로드 대신 고정 버전을
// 받아 체크섬을 확인한 바이트만 설치한다. 외부 호출(curl·timeout·sleep·sha256sum·unzip/tar)은 PATH 앞 shim으로 대신한다.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeInstallerRunner } from "./helpers/installer-shims";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => trackedTempDir(scratch, prefix);

const installers = [
	{
		name: "ci-install-bun",
		bin: "bun",
		archiveBytes: "zip-bytes",
		extractShim: {
			name: "unzip",
			body: `member=""; dir=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-d" ]; then dir=$a;
  elif [ "\${a#*/}" = "bun" ]; then member=$a; fi
  prev=$a
done
mkdir -p "$dir/$(dirname "$member")"
printf '#!/bin/sh\\nexit 0\\n' > "$dir/$member"\n`,
		},
		archiveName: "bun.zip",
		sha: "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c",
		arm64Label: "aarch64",
		arm64Asset: "bun-v1.4.4/bun-linux-aarch64.zip",
		arm64NotAsset: "bun-linux-x64",
		arm64Sha: "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e",
		x64Asset: "bun-v1.4.4/bun-linux-x64.zip",
		x64NotAsset: "bun-linux-aarch64",
		extractCmd: "unzip ",
	},
	{
		name: "ci-install-gitleaks",
		bin: "gitleaks",
		archiveBytes: "tarball-bytes",
		extractShim: {
			name: "tar",
			body: `dir=""; prev=""
for a in "$@"; do [ "$prev" = "-C" ] && dir=$a; prev=$a; done
printf '#!/bin/sh\\nexit 0\\n' > "$dir/gitleaks"; chmod +x "$dir/gitleaks"\n`,
		},
		archiveName: "gitleaks.tar.gz",
		sha: "a65b5253807a68ac0cafa4414031fd740aeb55f54fb7e55f386acb52e6a840eb",
		arm64Label: "arm64",
		arm64Asset: "gitleaks_8.28.0_linux_arm64.tar.gz",
		arm64NotAsset: "linux_x64",
		arm64Sha: "eff65261156100e5d94a6b3dec313d532fddfe19ae1590bf7a2b4f2699128356",
		x64Asset: "gitleaks_8.28.0_linux_x64.tar.gz",
		x64NotAsset: "linux_arm64",
		extractCmd: "tar ",
	},
];

describe.each(installers)("$name", (row) => {
	const script = resolve(import.meta.dir, "..", "scripts", `${row.name}.sh`);
	const binPrefix = `${row.bin}-bin-`;
	const binPath = (binDir: string): string => join(binDir, row.bin);

	/** Run the installer with the shims first on PATH. */
	const install = makeInstallerRunner({
		script,
		prefix: row.bin,
		archiveBytes: row.archiveBytes,
		extractShim: row.extractShim,
		dirs: scratch,
	});

	const leftovers = (binDir: string): string[] =>
		readdirSync(binDir).filter((name) => name.startsWith(`.${row.bin}-download`));

	test.each([0, 2])("installs only verified bytes after %s transient failures", (failTimes) => {
		const binDir = tempDir(binPrefix);
		const result = install(binDir, { FAIL_TIMES: String(failTimes), FAIL_EXIT: "1" });
		expect(result.code).toBe(0);
		expect(readFileSync(binPath(binDir), "utf8")).toContain("exit 0");
		// Every byte that got installed came from an archive the checksum step saw.
		expect(result.log).toContain("sha256sum -c -");
		expect(result.stdin).toContain(row.sha);
		expect(result.stdin).toContain(row.archiveName);
		// Retries back off 20 then 40 seconds.
		const sleeps = result.log.split("\n").filter((line) => line.startsWith("sleep "));
		expect(sleeps).toEqual(failTimes === 0 ? [] : ["sleep 20", "sleep 40"].slice(0, failTimes));
		expect(leftovers(binDir)).toEqual([]);
	});

	test.each([1, 124])("bounds retries and cleans partial bytes on download exit %s", (failExit) => {
		const binDir = tempDir(binPrefix);
		writeFileSync(binPath(binDir), "previous");
		const result = install(binDir, { FAIL_TIMES: "9", FAIL_EXIT: String(failExit) });
		expect(result.code).toBe(22);
		// Three attempts, two waits, then give up without touching the installed binary.
		expect(result.log.split("\n").filter((line) => line.startsWith("curl ")).length).toBe(3);
		expect(result.log.split("\n").filter((line) => line.startsWith("sleep "))).toEqual(["sleep 20", "sleep 40"]);
		expect(readFileSync(binPath(binDir), "utf8")).toBe("previous");
		expect(leftovers(binDir)).toEqual([]);
	});

	test.each(["aarch64", "arm64"])(
		`arm64 (%s) downloads the ${row.arm64Label} asset and verifies its own checksum`,
		(arch) => {
			const binDir = tempDir(binPrefix);
			const result = install(binDir, {}, arch);
			expect(result.code).toBe(0);
			expect(result.log).toContain(row.arm64Asset);
			expect(result.log).not.toContain(row.arm64NotAsset);
			expect(result.stdin).toContain(row.arm64Sha);
			expect(readFileSync(binPath(binDir), "utf8")).toContain("exit 0");
		},
	);

	test("x86_64 downloads the x64 asset", () => {
		const result = install(tempDir(binPrefix), {}, "x86_64");
		expect(result.log).toContain(row.x64Asset);
		expect(result.log).not.toContain(row.x64NotAsset);
	});

	test.each(["armv7l", "riscv64", "i686"])("unsupported architecture %s fails before any download", (arch) => {
		const binDir = tempDir(binPrefix);
		const result = install(binDir, {}, arch);
		expect(result.code).not.toBe(0);
		expect(result.err).toContain(arch);
		expect(result.log).not.toContain("curl ");
		expect(existsSync(binPath(binDir))).toBe(false);
	});

	test("checksum rejection preserves the existing binary and cleans the download", () => {
		const binDir = tempDir(binPrefix);
		writeFileSync(binPath(binDir), "previous");
		const result = install(binDir, { SHA_OK: "0" });
		expect(result.code).not.toBe(0);
		expect(result.log).not.toContain(row.extractCmd);
		expect(readFileSync(binPath(binDir), "utf8")).toBe("previous");
		expect(leftovers(binDir)).toEqual([]);
	});

	test("a missing BIN_DIR argument prints usage instead of installing somewhere", () => {
		const p = Bun.spawnSync(["bash", script], { stdout: "pipe", stderr: "pipe" });
		expect(p.exitCode).toBe(2);
		expect(new TextDecoder().decode(p.stderr).trim()).toBe(`usage: ${row.name}.sh BIN_DIR`);
	});
});
