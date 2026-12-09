import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OmpCliDeps, ompCommand } from "../src/cli/omp";
import { loadConfig } from "../src/config";
import { OMP_UPDATE_LOCK } from "../src/ops/omp-update-lock";
import { OMP_UPDATE_STATE, type OmpUpdaterDeps, readOmpUpdateSnapshot, runOmpUpdate } from "../src/ops/omp-updater";

let root: string;
let home: string;
let bin: string;
let link: string;
let v1: string;
let v2: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "jabbu-omp-updater-"));
	home = join(root, "home");
	bin = join(root, "bin");
	mkdirSync(home, { mode: 0o700 });
	mkdirSync(bin, { mode: 0o700 });
	v1 = join(bin, "versions", "1.0.0", "omp");
	v2 = join(bin, "versions", "2.0.0", "omp");
	mkdirSync(join(bin, "versions", "1.0.0"), { mode: 0o700, recursive: true });
	mkdirSync(join(bin, "versions", "2.0.0"), { mode: 0o700, recursive: true });
	writeFileSync(v1, "#!/bin/sh\n");
	writeFileSync(v2, "#!/bin/sh\n");
	chmodSync(v1, 0o755);
	chmodSync(v2, 0o755);
	link = join(bin, "omp");
	symlinkSync(v1, link);
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const state = (): string => join(home, OMP_UPDATE_STATE);
const lockFile = (): string => join(home, OMP_UPDATE_LOCK);

/** Versions follow the install link: `--version` resolves through the symlink, like a real omp install. */
function versionOfFaked(versions: Map<string, string>): (exe: string) => Promise<string> {
	return async (exe) => {
		const st = lstatSync(exe, { throwIfNoEntry: false });
		if (st === undefined) throw new Error(`${exe}: not found`);
		const real = st.isSymbolicLink() ? realpathSync(exe) : exe;
		const v = versions.get(real);
		if (v === undefined) throw new Error(`${exe}: --version exit=127`);
		return v;
	};
}

interface Fake {
	versions: Map<string, string>;
	trialOk: boolean;
	lines: string[];
}

function fake(): Fake {
	return {
		versions: new Map([
			[v1, "omp/1.0.0"],
			[v2, "omp/2.0.0"],
		]),
		trialOk: true,
		lines: [],
	};
}

/** Pure unit deps: real fs for the swap, faked versions, trial verdict and clock. */
function updaterDeps(f: Fake): OmpUpdaterDeps {
	return {
		homeDir: home,
		executable: link,
		env: { PATH: bin },
		versionOf: versionOfFaked(f.versions),
		trial: async () => {
			return f.trialOk ? { ok: true, detail: "ok" } : { ok: false, detail: "rpc: no answer within 120s" };
		},
		ompOnPath: () => null,
		out: (line) => f.lines.push(line),
		now: () => 1_000,
	};
}

describe("runOmpUpdate apply", () => {
	test("happy path: snapshot, one atomic link swap, passing trial", async () => {
		const f = fake();
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(true);
		expect(readlinkSync(link)).toBe(v2);
		expect(readOmpUpdateSnapshot(home)).toEqual({
			stamp: 1_000,
			executable: link,
			target: v1,
			version: "omp/1.0.0",
		});
		expect(outcome.steps).toEqual([
			`snapshot ${state()} (target=${v1} version=omp/1.0.0)`,
			`trial ${v2}: ok`,
			`swap link ${v1} -> ${v2}`,
			`verify ${link}: ok`,
		]);
		expect(f.lines).toContain(`omp_update stage=swap from=${v1} to=${v2}`);
		expect(f.lines).toContain(`omp_update ok executable=${link} version=omp/2.0.0`);
	});

	test("a failing trial stops before the swap, with nothing to roll back", async () => {
		const f = fake();
		f.trialOk = false;
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.trial?.ok).toBe(false);
		expect(outcome.rollback).toEqual({ ok: false, detail: "nothing was swapped" });
		expect(outcome.error).toBe("trial failed: rpc: no answer within 120s");
		expect(readlinkSync(link)).toBe(v1);
		// The snapshot survives: a manual --rollback can still inspect it.
		expect(existsSync(state())).toBe(true);
		expect(f.lines.join("\n")).not.toContain("stage=rollback");
	});

	test("a failing install-point check after the swap rolls the link back at once", async () => {
		const f = fake();
		const deps = updaterDeps(f);
		// The candidate passes its trial, then vanishes: the swap points at nothing and the check fails.
		deps.trial = async () => {
			rmSync(v2);
			return { ok: true, detail: "ok" };
		};
		const outcome = await runOmpUpdate(deps, { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.trial?.ok).toBe(true);
		expect(outcome.rollback).toEqual({
			ok: true,
			detail: `restored ${v1} (version omp/1.0.0)`,
		});
		expect(outcome.error).toContain("install-point check failed:");
		expect(outcome.error).toContain(`rolled back to ${v1}`);
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(true);
	});

	test("a second run refuses while the lock is held, and leaves the link alone", async () => {
		const f = fake();
		writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, startedAt: 1_000 }));
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toContain("another omp update is already running");
		expect(outcome.error).toContain(`pid ${process.pid}`);
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
		expect(existsSync(lockFile())).toBe(true);
	});

	test("a stale lock from a dead process is reclaimed, and the lock is released after the run", async () => {
		const f = fake();
		writeFileSync(lockFile(), JSON.stringify({ pid: 999_999, startedAt: 1_000 }));
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(true);
		expect(readlinkSync(link)).toBe(v2);
		expect(existsSync(lockFile())).toBe(false);
	});

	test("an unreadable lock is refused while fresh and reclaimed once old", async () => {
		const f = fake();
		writeFileSync(lockFile(), "not json");
		const refused = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(refused.ok).toBe(false);
		expect(refused.error).toContain("another omp update is already running");
		expect(readlinkSync(link)).toBe(v1);
		const old = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(lockFile(), old, old);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(true);
		expect(readlinkSync(link)).toBe(v2);
		expect(existsSync(lockFile())).toBe(false);
	});

	test("a trial that fails after the link moved skips the rollback", async () => {
		const f = fake();
		const v3dir = join(bin, "versions", "3.0.0");
		mkdirSync(v3dir, { recursive: true });
		const v3 = join(v3dir, "omp");
		writeFileSync(v3, "#!/bin/sh\n");
		chmodSync(v3, 0o755);
		f.versions.set(v3, "omp/3.0.0");
		const deps = updaterDeps(f);
		// A concurrent run (or a hand edit) re-points the link after the swap, while the install-point check runs:
		// rolling back would undo its install.
		deps.verifyInstall = async () => {
			rmSync(link);
			symlinkSync(v3, link);
			return { ok: false, detail: "rpc: no answer" };
		};
		const outcome = await runOmpUpdate(deps, { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.rollback?.ok).toBe(false);
		expect(outcome.rollback?.detail).toContain("ROLLBACK SKIPPED: link moved");
		expect(outcome.error).toContain("ROLLBACK SKIPPED: link moved");
		expect(readlinkSync(link)).toBe(v3);
		// The snapshot still records the pre-update target for a manual --rollback.
		expect(readOmpUpdateSnapshot(home)?.target).toBe(v1);
		expect(existsSync(lockFile())).toBe(false);
	});

	test("a failing rollback is reported with its own failure and the link stays swapped", async () => {
		const f = fake();
		const deps = updaterDeps(f);
		// The install-point check fails while the directory is unwritable, so the restore's own swap fails too.
		deps.verifyInstall = async () => {
			chmodSync(bin, 0o555);
			return { ok: false, detail: "no version" };
		};
		const outcome = await runOmpUpdate(deps, { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.rollback?.ok).toBe(false);
		expect(outcome.rollback?.detail).toContain("EACCES");
		expect(outcome.error).toContain("ROLLBACK FAILED");
		// The swap itself succeeded; only the restore failed.
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(realpathSync(link)).toBe(v2);
		chmodSync(bin, 0o700);
	});

	test("a rollback to a deleted snapshot target reports failure and keeps the snapshot", async () => {
		const f = fake();
		const deps = updaterDeps(f);
		// The old binary vanishes before rollback: the link is restored but points at nothing.
		let calls = 0;
		deps.verifyInstall = async (exe) => {
			if (++calls === 1) {
				rmSync(v1);
				return { ok: false, detail: "no version" };
			}
			try {
				return { ok: true, detail: await deps.versionOf(exe) };
			} catch (err) {
				return { ok: false, detail: `--version failed: ${err instanceof Error ? err.message : String(err)}` };
			}
		};
		const outcome = await runOmpUpdate(deps, { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.rollback?.ok).toBe(false);
		expect(outcome.rollback?.detail).toContain(`restored link to ${v1} but --version failed`);
		expect(outcome.error).toContain("ROLLBACK FAILED");
		// The link points at the deleted target (dangling) and the snapshot survives for a manual retry.
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(true);
	});

	test("a failing link swap keeps the snapshot and the old target", async () => {
		const f = fake();
		chmodSync(bin, 0o555);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toContain("swap failed:");
		expect(readOmpUpdateSnapshot(home)?.target).toBe(v1);
		expect(realpathSync(link)).toBe(v1);
		chmodSync(bin, 0o700);
	});

	test("a dangling current install still updates to a good candidate", async () => {
		const f = fake();
		rmSync(v1);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(outcome.ok).toBe(true);
		expect(readlinkSync(link)).toBe(v2);
		expect(readOmpUpdateSnapshot(home)).toEqual({
			stamp: 1_000,
			executable: link,
			target: v1,
			version: "unknown",
		});
	});

	test("a link already at the candidate skips the swap and the snapshot, and still trials", async () => {
		const f = fake();
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v1 });
		expect(outcome.ok).toBe(true);
		expect(outcome.steps).toEqual(["swap skipped: already at the candidate", `trial ${link}: ok`]);
		expect(existsSync(state())).toBe(false);
		expect(readlinkSync(link)).toBe(v1);
	});

	test("a candidate that is a symlink to the current target is already there", async () => {
		const f = fake();
		const alias = join(bin, "v1-alias");
		symlinkSync(v1, alias);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: alias });
		expect(outcome.ok).toBe(true);
		expect(outcome.steps).toEqual(["swap skipped: already at the candidate", `trial ${link}: ok`]);
		expect(existsSync(state())).toBe(false);
	});

	test("preflight refuses a candidate that is the install point itself", async () => {
		const f = fake();
		const self = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: link });
		expect(self.ok).toBe(false);
		expect(self.error).toContain("the candidate is the install point itself");
		expect(readlinkSync(link)).toBe(v1);
		// The same through a symlink that points at the install point.
		const alias = join(bin, "omp-alias");
		symlinkSync(link, alias);
		const viaAlias = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: alias });
		expect(viaAlias.ok).toBe(false);
		expect(viaAlias.error).toContain("the candidate is the install point itself");
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
	});

	test("preflight refuses a plain-file install point and a missing candidate", async () => {
		const plain = join(bin, "plain-omp");
		writeFileSync(plain, "#!/bin/sh\n");
		chmodSync(plain, 0o755);
		const f = fake();
		f.versions.set(plain, "omp/0.9.0");
		const onFile = await runOmpUpdate({ ...updaterDeps(f), executable: plain }, { mode: "apply", target: v2 });
		expect(onFile.ok).toBe(false);
		expect(onFile.error).toContain("not a symlink");
		const missing = await runOmpUpdate(updaterDeps(f), {
			mode: "apply",
			target: join(bin, "versions", "3.0.0", "omp"),
		});
		expect(missing.ok).toBe(false);
		expect(missing.error).toContain("not a regular file");
		const noExec = join(bin, "noexec-omp");
		writeFileSync(noExec, "#!/bin/sh\n");
		const noX = await runOmpUpdate(updaterDeps(f), { mode: "apply", target: noExec });
		expect(noX.ok).toBe(false);
		expect(noX.error).toContain("not executable");
	});
});

describe("runOmpUpdate dry-run", () => {
	test("plans the steps without touching a file", async () => {
		const f = fake();
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "dry-run", target: v2 });
		expect(outcome.ok).toBe(true);
		expect(outcome.mode).toBe("dry-run");
		expect(outcome.steps).toEqual([
			`snapshot ${state()} (target=${v1} version=omp/1.0.0)`,
			`trial ${v2} (runtime, one RPC turn, one omp -p)`,
			`swap link ${v1} -> ${v2}`,
			`verify ${link} (runtime check, --version)`,
			"auto-rollback to the snapshot target when the trial or the install-point check fails",
		]);
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
		expect(f.lines.join("\n")).toContain("omp_update dry-run step=");
	});

	test("refuses without a target and without an omp on PATH", async () => {
		const f = fake();
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "dry-run" });
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toBe("no --target and no omp on PATH; name the candidate with --target <abs>");
	});
});

describe("runOmpUpdate rollback", () => {
	test("manual rollback restores the snapshot target and consumes it", async () => {
		const f = fake();
		await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(readlinkSync(link)).toBe(v2);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "rollback" });
		expect(outcome.ok).toBe(true);
		expect(outcome.mode).toBe("rollback");
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
		expect(outcome.steps.join("\n")).toContain("snapshot removed");
	});

	test("manual rollback to a deleted target reports failure and keeps the snapshot", async () => {
		const f = fake();
		await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		expect(readlinkSync(link)).toBe(v2);
		rmSync(v1);
		const outcome = await runOmpUpdate(updaterDeps(f), { mode: "rollback" });
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toContain("rollback failed");
		expect(outcome.error).toContain("--version failed");
		expect(existsSync(state())).toBe(true);
		expect(readlinkSync(link)).toBe(v1);
	});

	test("manual rollback runs verifyInstall (runtimeCheck) and keeps snapshot on failure", async () => {
		const f = fake();
		await runOmpUpdate(updaterDeps(f), { mode: "apply", target: v2 });
		const deps = updaterDeps(f);
		deps.verifyInstall = async () => ({ ok: false, detail: "runtime_check_failed incompatible config" });
		const outcome = await runOmpUpdate(deps, { mode: "rollback" });
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toContain("runtime_check_failed incompatible config");
		expect(existsSync(state())).toBe(true);
		expect(readlinkSync(link)).toBe(v1);
	});

	test("refuses clearly with no snapshot, and with an unparsable one", async () => {
		const f = fake();
		const fresh = await runOmpUpdate(updaterDeps(f), { mode: "rollback" });
		expect(fresh.ok).toBe(false);
		expect(fresh.error).toContain("no readable snapshot");
		writeFileSync(state(), "{not json");
		const broken = await runOmpUpdate(updaterDeps(f), { mode: "rollback" });
		expect(broken.ok).toBe(false);
		expect(broken.error).toContain("no readable snapshot");
	});
});

/** `OmpCliDeps` over the fake omp: the trial stages answer from `f`, `--version` follows the install link. */
function cliDeps(f: Fake, env: Record<string, string> = { PATH: bin, HOME: home }): OmpCliDeps {
	const config = existsSync(join(home, "config.json")) ? loadConfig(home, { checkTokens: false }) : undefined;
	return {
		homeDir: home,
		...(config === undefined ? {} : { config }),
		env,
		run: async (cmd) => {
			const exe = cmd[0] ?? "";
			if (cmd[1] === "-p") return { code: 0, stdout: "OK\n", timedOut: false };
			try {
				return { code: 0, stdout: `${await versionOfFaked(f.versions)(exe)}\n`, timedOut: false };
			} catch (error) {
				return { code: 127, stdout: "", stderr: String(error), timedOut: false };
			}
		},
		runtimeCheck: async () => undefined,
		rpcTrial: async () => (f.trialOk ? { ok: true, detail: "ok" } : { ok: false, detail: "no answer within 120s" }),
		countModels: async () => 3,
		out: (line) => f.lines.push(line),
		now: () => 1_000,
	};
}

function writeConfig(): void {
	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: "100000000000000001",
					applicationId: "600000000000000000",
					botTokenFile: "secrets/bot.token",
				},
			},
			ompExecutable: link,
			workspaceDir: "workspace",
		}),
	);
}

const omp = (f: Fake, ...args: string[]) => ompCommand(args, home, {}, cliDeps(f));

describe("jabbu-pocket omp update (CLI)", () => {
	test("exit 0: update through omp.ts wiring swaps the link and writes the snapshot", async () => {
		writeConfig();
		const f = fake();
		expect(await omp(f, "update", "--target", v2)).toBe(0);
		expect(readlinkSync(link)).toBe(v2);
		expect(readOmpUpdateSnapshot(home)?.target).toBe(v1);
		expect(f.lines.join("\n")).toContain("omp_update stage=swap");
	});

	test("exit 1: a failing trial stops before the swap through the real ompTrial stages", async () => {
		writeConfig();
		const f = fake();
		f.trialOk = false;
		expect(await omp(f, "update", "--target", v2)).toBe(1);
		expect(readlinkSync(link)).toBe(v1);
		const text = f.lines.join("\n");
		expect(text).toContain("omp_trial stage=runtime ok=true");
		expect(text).toContain("omp trial failed: rpc (");
		expect(text).toContain("omp update failed: trial failed");
		expect(text).not.toContain("omp_update stage=rollback");
	});

	test("exit 0: --dry-run prints the plan and touches nothing, also finding the PATH candidate", async () => {
		writeConfig();
		const cand = join(root, "cand");
		mkdirSync(cand, { mode: 0o700 });
		writeFileSync(join(cand, "omp"), "#!/bin/sh\n");
		chmodSync(join(cand, "omp"), 0o755);
		const f = fake();
		f.versions.set(join(cand, "omp"), "omp/2.0.0");
		const env = { PATH: `${cand}:${bin}`, HOME: home };
		expect(await ompCommand(["update", "--dry-run"], home, {}, cliDeps(f, env))).toBe(0);
		const text = f.lines.join("\n");
		expect(text).toContain(`candidate=${join(cand, "omp")} version=omp/2.0.0`);
		expect(text).toContain(`swap link ${v1} -> ${join(cand, "omp")}`);
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
	});

	test("exit 0: --rollback through the CLI restores the previous target", async () => {
		writeConfig();
		const f = fake();
		expect(await omp(f, "update", "--target", v2)).toBe(0);
		expect(await omp(f, "update", "--rollback")).toBe(0);
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
	});

	test("exit 1: --rollback with no snapshot, and update without config.json", async () => {
		const f = fake();
		writeConfig();
		expect(await omp(f, "update", "--rollback")).toBe(1);
		expect(f.lines.join("\n")).toContain("no readable snapshot");
		const bare = fake();
		rmSync(join(home, "config.json"));
		expect(await omp(bare, "update", "--target", v2)).toBe(1);
		expect(bare.lines.join("\n")).toContain("no config.json");
	});

	test("exit 2: flag abuse is refused without touching anything", async () => {
		writeConfig();
		const f = fake();
		expect(await omp(f, "update", "--target", "relative/omp")).toBe(2);
		expect(await omp(f, "update", "--rollback", "--dry-run")).toBe(2);
		expect(await omp(f, "update", "--rollback", "--target", v2)).toBe(2);
		expect(omp(f, "update", "extra")).rejects.toThrow();
		expect(readlinkSync(link)).toBe(v1);
		expect(existsSync(state())).toBe(false);
		expect(omp(f, "update", "--unknown")).rejects.toThrow();
	});
});
