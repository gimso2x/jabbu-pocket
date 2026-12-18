import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { clearDispatchPoolCache, readDispatchPool } from "../src/dashboard/pool-nodes";
import { sshOmpHostOptions } from "../src/dispatch/ssh-omp-runtime";
import { buildRunnerScript } from "../src/dispatch/ssh-omp-scripts";
import { createLaneHostOps } from "../src/lanes/host";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { defaultHostHealthCache } from "../src/ops/host-health";
import { buildRemoteProbeScript, parseRemoteProbeOutput } from "../src/ops/remote-capacity";

// r58 remote-worker F1: the capacity probe stripped `~/` with an unquoted pattern (`${RAW#~/}`),
// which bash tilde-expands to `$HOME/` and never matches — a `~/work` workDir fell back to
// `$HOME`, so `df` measured the wrong filesystem. This runs the real script under bash with a
// stub `df` and asserts the disk probe reads the workDir filesystem.
describe("remote-capacity", () => {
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
});

// `LaneHostOps.hashFile`: the evidence verifier's hash streams a regular file and refuses a symlink (the file itself, or
// a directory on its way out of the worktree).
describe("lane-host-hash", () => {
	const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

	let dir: string;
	let other: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-remote-hash-"));
		other = mkdtempSync(join(tmpdir(), "jabbu-remote-hash-other-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });
	});

	describe("LaneHostOps.hashFile", () => {
		test("the local host streams the hash; a missing file is undefined, a symlink or escape is a failure", async () => {
			const ops = createLaneHostOps({});
			const file = join(dir, "a.txt");
			const bytes = new TextEncoder().encode("hello\n");
			writeFileSync(file, bytes);
			expect(await ops.hashFile?.(file, dir, 1024)).toEqual({ ok: true, value: sha256(bytes) });
			expect(await ops.hashFile?.(join(dir, "gone.txt"), dir, 1024)).toEqual({ ok: true, value: undefined });
			expect(await ops.hashFile?.(file, dir, 2)).toEqual({
				ok: false,
				error: `${file} is too large to read`,
			});
			const link = join(dir, "l.txt");
			symlinkSync(file, link);
			expect(await ops.hashFile?.(link, dir, 1024)).toEqual({
				ok: false,
				error: `${link} is a symbolic link, not a regular file`,
			});
			const escaped = join(other, "secret.txt");
			writeFileSync(escaped, "secret\n");
			expect(await ops.hashFile?.(escaped, dir, 1024)).toEqual({
				ok: false,
				error: `${escaped} is outside ${dir}`,
			});
			expect(existsSync(file)).toBe(true);
		});
	});
});

describe("remote-worker-profile", () => {
	let home = "";

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-prof-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, "secrets"), { mode: 0o700 });
		writeFileSync(join(home, "secrets", "discord.token"), "TEST-discord-0\n", { mode: 0o600 });
		defaultHostHealthCache.clear();
		clearDispatchPoolCache();
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	function configWith(extra: Record<string, unknown>): void {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				schemaVersion: 1,
				channels: {
					discord: {
						ownerUserId: "123456789012345678",
						botTokenFile: "secrets/discord.token",
						applicationId: "234567890123456789",
					},
				},
				ompExecutable: "/usr/local/bin/omp",
				workspaceDir: "workspace",
				...extra,
			}),
		);
	}

	function loadError(extra: Record<string, unknown>): string {
		configWith(extra);
		try {
			loadConfig(home);
		} catch (e) {
			if (e instanceof ConfigError) return `${e.code} ${e.message}`;
			throw e;
		}
		return "loaded";
	}

	describe("config: ompProfile and healthTtlMs", () => {
		test("a host profile and a TTL load", () => {
			configWith({
				dispatchHosts: { n2: { ssh: "n2", runtime: "ssh-omp", ompProfile: "worker-1" } },
				dispatchPool: { healthTtlMs: 120_000 },
			});
			const cfg = loadConfig(home);
			expect(cfg.dispatchHosts?.n2?.ompProfile).toBe("worker-1");
			expect(cfg.dispatchPool?.healthTtlMs).toBe(120_000);
		});

		test("an invalid profile or an out-of-range TTL is config_invalid with its field", () => {
			expect(loadError({ dispatchHosts: { n2: { ssh: "n2", ompProfile: "bad name;" } } })).toContain(
				"dispatchHosts.n2.ompProfile",
			);
			expect(loadError({ dispatchHosts: { n2: { ssh: "n2", ompProfile: "bad name;" } } })).toContain("config_invalid");
			expect(loadError({ dispatchPool: { healthTtlMs: 59_999 } })).toContain("healthTtlMs");
			expect(loadError({ dispatchPool: { healthTtlMs: 86_400_001 } })).toContain("config_invalid");
		});
	});

	describe("runner script profile lines", () => {
		test("a profile unsets the agent dir and exports the profile; none leaves the script as it was", () => {
			const plain = buildRunnerScript("$DIR", "omp", []);
			const profiled = buildRunnerScript("$DIR", "omp", [], "worker-1");
			expect(profiled).toContain("unset PI_CODING_AGENT_DIR");
			expect(profiled).toContain("export OMP_PROFILE='worker-1'");
			expect(plain).not.toContain("OMP_PROFILE");
			expect(profiled.replace(/unset PI_CODING_AGENT_DIR\nexport OMP_PROFILE='worker-1'\n/, "")).toBe(plain);
		});
	});

	describe("ssh-omp follows the bot ompProfile", () => {
		test("a host without a profile runs under the bot profile; a host profile wins; neither leaves it unset", () => {
			const host = { ssh: "n2", runtime: "ssh-omp" as const };
			expect(sshOmpHostOptions(host, { botOmpProfile: "bot-prof" }).ompProfile).toBe("bot-prof");
			expect(sshOmpHostOptions({ ...host, ompProfile: "host-prof" }, { botOmpProfile: "bot-prof" }).ompProfile).toBe(
				"host-prof",
			);
			expect(sshOmpHostOptions(host).ompProfile).toBeUndefined();
			expect(sshOmpHostOptions(host, { botOmpProfile: "bot-prof" })).not.toHaveProperty("botOmpProfile");
		});
	});

	describe("dashboard pool health", () => {
		const entries = {
			up: { ssh: "up-box", runtime: "ssh-omp" as const, workDir: "/srv/w", pool: { enabled: true } },
			down: { ssh: "down-box", runtime: "ssh-omp" as const, pool: { enabled: true } },
		};
		const probe = "MEM MemTotal: 1000000\nMEM MemAvailable: 500000\nLOAD 0.1\nCPUS 2\nDISK 1000 2000\nWORKERS 0\n";
		const health = "OMP /bin/omp\nVER omp/3\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n";

		test("reachable ssh-omp nodes carry health; unreachable nodes do not, and the checker is not called for them", async () => {
			const healthTargets: string[] = [];
			const run: ProcessRunner = async (cmd) => {
				const script = cmd.at(-1) ?? "";
				const target = cmd.find((w) => w.endsWith("-box")) ?? "";
				if (target === "down-box") return { code: 255, stdout: "", stderr: "refused", timedOut: false };
				if (script.includes("--version")) {
					healthTargets.push(target);
					return { code: 0, stdout: health, timedOut: false };
				}
				return { code: 0, stdout: probe, timedOut: false };
			};
			const section = await readDispatchPool({ dispatchHosts: entries }, run, () => 1_000, home, undefined);
			const nodes = section.ok ? section.nodes : [];
			const by = Object.fromEntries(nodes.map((n) => [n.host, n]));
			expect(by.up?.health).toEqual({ checkedAt: 1_000, ok: true, problems: [], ompVersion: "omp/3" });
			expect(by.down?.health).toBeUndefined();
			expect(by.local?.health).toBeUndefined();
			expect(healthTargets).toEqual(["up-box"]);
		});
	});
});
