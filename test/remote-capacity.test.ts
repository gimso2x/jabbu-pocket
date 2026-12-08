// r58 remote-worker F1: the capacity probe stripped `~/` with an unquoted pattern (`${RAW#~/}`),
// which bash tilde-expands to `$HOME/` and never matches — a `~/work` workDir fell back to
// `$HOME`, so `df` measured the wrong filesystem. This runs the real script under bash with a
// stub `df` and asserts the disk probe reads the workDir filesystem.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRemoteProbeScript, parseRemoteProbeOutput } from "../src/ops/remote-capacity";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("buildRemoteProbeScript WORKERS line", () => {
	test("the probe counts lane units as workers, not only task units", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-capacity-lanes-"));
		dirs.push(home);
		const stubDir = join(home, "stub-bin");
		mkdirSync(stubDir);
		const systemctlArgs = join(home, "systemctl-args.txt");
		// A `systemctl` that records its arguments and reports 2 task units + 3 lane units.
		writeFileSync(
			join(stubDir, "systemctl"),
			`#!/bin/sh\nprintf '%s\\n' "$@" >> '${systemctlArgs}'\nprintf 'jabbu-w-1.scope loaded active running\\njabbu-w-2.scope loaded active running\\njabbu-lane-a.scope loaded active running\\njabbu-lane-b.scope loaded active running\\njabbu-lane-c.scope loaded active running\\n'\n`,
			{ mode: 0o755 },
		);
		const out = Bun.spawnSync(["bash", "-c", buildRemoteProbeScript()], {
			env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
			cwd: home,
		});
		expect(out.exitCode).toBe(0);
		expect(readFileSync(systemctlArgs, "utf8")).toContain("jabbu-lane-*");
		const probe = parseRemoteProbeOutput("h", "ssh-h", out.stdout.toString(), 5);
		expect(probe.reachable).toBe(true);
		expect(probe.activeWorkers).toBe(5);
	});
});
describe("buildRemoteProbeScript with a ~/ workDir", () => {
	test("the disk probe reads the workDir filesystem, not $HOME", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-capacity-"));
		dirs.push(home);
		const work = join(home, "work");
		mkdirSync(work);
		const stubDir = join(home, "stub-bin");
		mkdirSync(stubDir);
		const dfLog = join(home, "df-args.txt");
		// A `df` that records its arguments and reports distinctive numbers for the asked path.
		writeFileSync(
			join(stubDir, "df"),
			`#!/bin/sh\nprintf '%s\\n' "$@" >> '${dfLog}'\nprintf 'Filesystem 1B-blocks Used Available Use%% Mounted on\\n/dev/fake 1000 100 900 10%% /mnt\\n'\n`,
			{ mode: 0o755 },
		);
		const out = Bun.spawnSync(["bash", "-c", buildRemoteProbeScript("~/work")], {
			env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
			cwd: home,
		});
		expect(out.exitCode).toBe(0);
		const dfArgs = readFileSync(dfLog, "utf8").trim().split("\n");
		expect(dfArgs.at(-1)).toBe(work);
		const probe = parseRemoteProbeOutput("h", "ssh-h", out.stdout.toString(), 5);
		expect(probe.reachable).toBe(true);
		expect([probe.freeDiskBytes, probe.totalDiskBytes]).toEqual([900, 1000]);
	});
});
