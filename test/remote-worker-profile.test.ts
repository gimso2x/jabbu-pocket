import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { clearDispatchPoolCache, readDispatchPool } from "../src/dashboard/pool-nodes";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { defaultHostHealthCache } from "../src/ops/host-health";
import { sshOmpHostOptions } from "../src/tasks/ssh-omp-runtime";
import { buildRunnerScript } from "../src/tasks/ssh-omp-scripts";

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
		hd: { ssh: "hd-box", pool: { enabled: true } },
	};
	const probe = "MEM MemTotal: 1000000\nMEM MemAvailable: 500000\nLOAD 0.1\nCPUS 2\nDISK 1000 2000\nWORKERS 0\n";
	const health = "OMP /bin/omp\nVER omp/3\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n";

	test("reachable ssh-omp nodes carry health; unreachable and herdr nodes do not, and the checker is not called for them", async () => {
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
		expect(by.hd?.health).toBeUndefined();
		expect(by.local?.health).toBeUndefined();
		expect(healthTargets).toEqual(["up-box"]);
	});
});
