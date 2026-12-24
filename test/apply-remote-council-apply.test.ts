import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeDeps, peerApplyOptions } from "../src/cli/apply";
import {
	type ApplyDeps,
	type ApplyOptions,
	type ApplyReceipt,
	CODE_ROLLBACK_JOURNAL,
	runApply,
	spawnRunner,
} from "../src/ops/apply";
import { applyPeers } from "../src/ops/apply-peers";
import { runBackup } from "../src/ops/backup";
import type { RunResult } from "../src/ops/run-types";
import { openStore } from "../src/store/db";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { discordConfig } from "./helpers/core-fixtures-c";

/**
 * A temp home (real config, ledger and backups) and a temp git repository. Only systemd and the daemon are stand-ins:
 * `boot` starts what is on disk, so a restart fails for the reasons a real daemon would.
 */
const OLD = SCHEMA_VERSION - 1;
const NEW = SCHEMA_VERSION;
const GIT_ENV = {
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@t",
	GIT_CONFIG_NOSYSTEM: "1",
};
const OPTIONS: ApplyOptions = { timeoutMin: 1, stamp: "20261224-120000", codeRollback: "detach" };

let root: string;
let home: string;
let repo: string;
let ledger: string;
let clock: number;
let startedAt: number | undefined;
/** Per `systemctl restart`: "ok", or why the daemon did not come up. */
let boots: string[];
let commands: string[][];
let drainCancels: number;
let notified: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "jabbu-apply-remote-council-"));
	home = join(root, "home");
	repo = join(root, "repo");
	ledger = join(home, "jabbu.db");
	mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
	writeFileSync(join(home, "secrets", "discord-bot-token"), "TEST-discord-0\n", { mode: 0o600 });
	mkdirSync(join(repo, "src", "store"), { recursive: true });
	clock = Date.UTC(2026, 11, 24, 12, 0, 0);
	startedAt = clock - 3_600_000;
	boots = [];
	commands = [];
	drainCancels = 0;
	notified = [];
	sh("git init -q -b main && git config commit.gpgsign false");
	writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
	writeFileSync(join(repo, "bun.lock"), "lock\n");
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	writeConfig("config.json", {});
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function sh(cmd: string): string {
	const out = Bun.spawnSync(["sh", "-c", cmd], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
	if (out.exitCode !== 0) throw new Error(`${cmd}: ${out.stderr.toString()}`);
	return out.stdout.toString().trim();
}

const headOf = (): string => sh("git rev-parse HEAD");

/** Commits a checkout whose daemon opens schema `schema` (undefined: the file does not exist) and is `kind`. */
function commit(kind: "good" | "crashes", schema: number | undefined): string {
	writeFileSync(join(repo, "src", "main.ts"), `${kind} ${boots.length} ${commands.length}\n`);
	const path = join(repo, "src", "store", "schema-version.ts");
	if (schema === undefined) rmSync(path, { force: true });
	else writeFileSync(path, `export const SCHEMA_VERSION = ${schema};\n`);
	sh(`git add src package.json bun.lock .gitignore && git commit -q --allow-empty -m ${kind}`);
	return headOf();
}

function writeConfig(name: string, over: Record<string, unknown>): string {
	const text = JSON.stringify(discordConfig(over, { botTokenFile: "secrets/discord-bot-token" }));
	writeFileSync(join(home, name), text, { mode: 0o600 });
	return text;
}

function setVersion(path: string, version: number): void {
	const db = new Database(path);
	db.run(`PRAGMA user_version = ${version}`);
	db.close();
	for (const ext of ["-wal", "-shm"]) rmSync(`${path}${ext}`, { force: true });
}

function versionOf(path: string): number {
	const db = new Database(path, { readonly: true });
	try {
		return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
	} finally {
		db.close();
	}
}

function writeLedger(version: number): void {
	openStore({ path: ledger, clock: { now: () => clock }, redact: (text: string) => text }).close();
	setVersion(ledger, version);
}

/** What starting the checkout on this home does: refuse a newer ledger, migrate an older one, then maybe crash. */
function boot(): string {
	if (readFileSync(join(home, "config.json"), "utf8").includes("breaks-the-daemon")) return "config";
	const schema = join(repo, "src", "store", "schema-version.ts");
	if (existsSync(schema) && existsSync(ledger)) {
		const code = Number(/= (\d+)/.exec(readFileSync(schema, "utf8"))?.[1]);
		if (versionOf(ledger) > code) return "newer_schema";
		if (versionOf(ledger) < code) setVersion(ledger, code);
	}
	return readFileSync(join(repo, "src", "main.ts"), "utf8").startsWith("crashes") ? "crash" : "ok";
}

function deps(over: Partial<ApplyDeps> = {}): ApplyDeps {
	const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
	return {
		...homeDeps(home, "jabbu", "/usr/bin:/bin"),
		repoDir: repo,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		run: async (cmd) => {
			commands.push(cmd);
			if (cmd[0] === "git") return spawnRunner(cmd, { env: GIT_ENV });
			if (cmd[0] === "timeout") return ok();
			const verb = cmd[2];
			if (verb === "restart") {
				boots.push(boot());
				startedAt = boots.at(-1) === "ok" ? clock + 1 : undefined;
				clock += 2;
				return ok();
			}
			if (verb === "stop") startedAt = undefined;
			if (verb === "show" && cmd.includes("ExecStart"))
				return ok(
					`ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun ${join(repo, "src", "main.ts")} daemon ; }\nActiveEnterTimestamp=@${Math.floor((startedAt ?? 0) / 1000)}\n`,
				);
			return ok();
		},
		callDaemon: async (request) => {
			const { op, text } = request as { op: string; text?: string };
			if (op === "drain_cancel") drainCancels += 1;
			if (op === "notify") notified.push(text ?? "");
			if (startedAt === undefined) throw Object.assign(new Error("no daemon"), { code: "ENOENT" });
			return { ok: true, status: {} };
		},
		drain: async () => ({ ok: true, counts: { turns: 0, hostTools: 0, approvals: 0 } }),
		// Backups are named by the second: on this test's clock, so two applies in one test never collide.
		backup: () => runBackup({ homeDir: home, skipBundle: true, now: new Date(clock) }),
		revalidateBackup: async () => {},
		gates: () => [],
		doctor: async () => ({ code: 0, lines: [] }),
		lockStartedAt: () => startedAt,
		heartbeat: () =>
			startedAt === undefined
				? undefined
				: { ts: new Date(startedAt + 1), loopMs: 1, discord: { state: "up", since: new Date(startedAt) } },
		isExecutable: () => true,
		log: () => {},
		...over,
	};
}

const restarts = (): number => commands.filter((c) => c[0] === "systemctl" && c[2] === "restart").length;
const step = (receipt: ApplyReceipt, name: string) => receipt.steps.find((s) => s.name === name);

/** head.last-good = a good commit at `good`; HEAD = a crashing commit at `bad`. */
function goodThenCrashing(good: number | undefined, bad: number): { good: string; bad: string } {
	const goodSha = commit("good", good);
	writeFileSync(join(home, "head.last-good"), `${goodSha}\n`, { mode: 0o600 });
	return { good: goodSha, bad: commit("crashes", bad) };
}

describe("a config rollback whose last-good names an overlay relative to the home", () => {
	/** The running code is fine and only the new config breaks the daemon, so the config rollback alone has to recover. */
	async function rollBack(overlay: Record<string, unknown>) {
		commit("good", NEW);
		writeLedger(NEW);
		const saved = writeConfig("config.json.last-good", overlay);
		writeConfig("config.json", { model: "breaks-the-daemon/x" });
		const outcome = await runApply(OPTIONS, deps());
		return { ...outcome, saved, current: readFileSync(join(home, "config.json"), "utf8") };
	}

	test.each<[string, Record<string, unknown>]>([
		["at the top", { ompConfigOverlay: "overlay.yml" }],
		["in a preset", { presets: { fast: { ompConfigOverlay: "./overlay.yml" } } }],
	])(
		"%s: the overlay is looked up in the real home, the file restored byte for byte, the daemon up",
		async (_n, over) => {
			writeFileSync(join(home, "overlay.yml"), "x: 1\n");
			const { exitCode, receipt, saved, current } = await rollBack(over);
			expect(exitCode).toBe(1);
			expect(boots).toEqual(["config", "ok"]);
			expect(step(receipt, "rollback")?.ok).toBe(true);
			expect(current).toBe(saved);
		},
	);

	test.each<[string, Record<string, unknown>]>([
		["a relative overlay that is not in the home", { ompConfigOverlay: "gone.yml" }],
		["an absolute overlay that does not exist", { ompConfigOverlay: "/nonexistent/overlay.yml" }],
	])("%s: still refused, the config stays", async (_n, over) => {
		const { receipt, saved, current } = await rollBack(over);
		expect(current).not.toBe(saved);
		expect(step(receipt, "rollback")?.ok).toBe(false);
	});

	test.each<[string, (text: string) => string]>([
		["bad syntax", (text) => text.slice(0, -1)],
		["a duplicated key", (text) => text.replace("{", '{"schemaVersion":1,')],
	])("a last-good with %s is still refused", async (_n, broken) => {
		commit("good", NEW);
		const text = writeConfig("config.json", {});
		expect(text).toContain('"schemaVersion":1');
		writeConfig("config.json", { model: "breaks-the-daemon/x" });
		writeFileSync(join(home, "config.json.last-good"), broken(text));
		await runApply(OPTIONS, deps({ backup: () => ({ file: join(home, "none.db") }) as never }));
		expect(readFileSync(join(home, "config.json"), "utf8")).toContain("breaks-the-daemon");
	});
});

describe("a code rollback checks the ledger against the code it goes back to", () => {
	/** Nothing of the code rollback happened: same commit on main, no journal, no hold, the daemon not stopped. */
	function expectCodeUntouched(receipt: ApplyReceipt, head: string): void {
		expect(headOf()).toBe(head);
		expect(sh("git branch --show-current")).toBe("main");
		expect(existsSync(join(repo, ".git", CODE_ROLLBACK_JOURNAL))).toBe(false);
		expect(existsSync(join(home, "autoland.hold"))).toBe(false);
		expect(step(receipt, "code_rollback")).toBeUndefined();
		expect(commands.filter((c) => c[0] === "systemctl" && c[2] === "stop")).toEqual([]);
		expect(boots).toEqual(["crash", "crash"]);
		expect(drainCancels).toBeGreaterThan(0);
		// Neither a restore that cannot help nor a revert onto code that cannot open the ledger is offered.
		const detail = step(receipt, "rollback")?.detail ?? "";
		expect(detail).not.toContain("jabbu-pocket restore");
		expect(detail).not.toContain("to revert:");
		expect(receipt.revertCommand).toBeUndefined();
	}

	test.each(["detach", "push"] as const)(
		"%s: ledger and backup both newer: the code stays, with the reason",
		async (mode) => {
			const { good, bad } = goodThenCrashing(OLD, NEW);
			writeLedger(NEW);
			const { exitCode, receipt } = await runApply({ ...OPTIONS, codeRollback: mode }, deps());
			expect(exitCode).toBe(1);
			expect(versionOf(receipt.backupFile as string)).toBe(NEW);
			expectCodeUntouched(receipt, bad);
			expect(step(receipt, "rollback")?.detail).toContain(
				`code rollback skipped: 원장 스키마 v${NEW}가 되돌릴 코드 ${good.slice(0, 7)}의 v${OLD}보다 새것이고 이번 백업도 v${NEW}라 그 코드로 열리지 않음`,
			);
		},
	);

	test("ledger newer and the backup file gone: the code stays, with the reason", async () => {
		const { bad } = goodThenCrashing(OLD, NEW);
		writeLedger(OLD);
		const base = deps();
		const run: ApplyDeps["run"] = async (cmd, opts) => {
			if (cmd[2] === "restart") rmSync(join(home, "backups"), { recursive: true, force: true });
			return base.run(cmd, opts);
		};
		const { receipt } = await runApply(OPTIONS, { ...base, run });
		expectCodeUntouched(receipt, bad);
		expect(step(receipt, "rollback")?.detail).toContain("되돌릴 백업이 없음");
	});

	test("ledger newer, backup old enough: the ledger goes back with the code and the daemon comes up", async () => {
		const { good } = goodThenCrashing(OLD, NEW);
		writeLedger(OLD);
		const { receipt } = await runApply(OPTIONS, deps());
		expect(headOf()).toBe(good);
		expect(versionOf(ledger)).toBe(OLD);
		// The restart after the code rollback runs on a detached HEAD: the before-restart check must not refuse it.
		expect(boots).toEqual(["crash", "crash", "ok"]);
		expect(step(receipt, "code_rollback")?.ok).toBe(true);
	});

	test("the config alone brings the daemon back: the revert onto code that cannot open the ledger is not offered", async () => {
		const old = commit("good", OLD);
		writeFileSync(join(home, "head.last-good"), `${old}\n`, { mode: 0o600 });
		commit("good", NEW);
		writeLedger(NEW);
		writeConfig("config.json.last-good", {});
		writeConfig("config.json", { model: "breaks-the-daemon/x" });
		const { receipt } = await runApply(OPTIONS, deps());
		expect(boots).toEqual(["config", "ok"]);
		expect(step(receipt, "rollback")?.ok).toBe(true);
		expect(step(receipt, "rollback")?.detail).not.toContain("to revert:");
		expect(receipt.revertCommand).toBeUndefined();
	});

	test("ledger not newer: rolled back without looking at the backup", async () => {
		const { good } = goodThenCrashing(NEW, NEW);
		writeLedger(NEW);
		const base = deps();
		const run: ApplyDeps["run"] = async (cmd, opts) => {
			if (cmd[2] === "restart") rmSync(join(home, "backups"), { recursive: true, force: true });
			return base.run(cmd, opts);
		};
		await runApply(OPTIONS, { ...base, run });
		expect(headOf()).toBe(good);
		expect(boots).toEqual(["crash", "crash", "ok"]);
	});

	test("a commit whose schema version cannot be read rolls back as before", async () => {
		const { good } = goodThenCrashing(undefined, NEW);
		writeLedger(NEW);
		await runApply(OPTIONS, deps());
		expect(headOf()).toBe(good);
		expect(boots).toEqual(["crash", "crash", "ok"]);
	});
});

describe("the checkout is checked again right before the first restart", () => {
	/** An apply during whose drain `change` happens to the checkout. */
	async function applyWhile(change: () => void, options: ApplyOptions = OPTIONS, over: Partial<ApplyDeps> = {}) {
		writeLedger(NEW);
		const before = readFileSync(join(home, "config.json"), "utf8");
		const base = deps(over);
		const outcome = await runApply(options, {
			...base,
			drain: async (min) => {
				change();
				return base.drain(min);
			},
		});
		expect(readFileSync(join(home, "config.json"), "utf8")).toBe(before);
		return outcome;
	}

	test.each<[string, () => void, string]>([
		["another branch", () => sh("git checkout -q -b wip"), 'branch "wip", not main'],
		["a detached HEAD", () => sh("git checkout -q --detach"), "detached"],
		["an uncommitted src change", () => writeFileSync(join(repo, "src", "main.ts"), "good edited\n"), "src"],
		["main moved back", () => sh("git reset -q --hard HEAD^"), "not main moving forward"],
	])("%s: not restarted, the drain released, no rollback, nothing recorded", async (_n, change, reason) => {
		commit("good", NEW);
		commit("good", NEW);
		const { exitCode, receipt } = await applyWhile(change);
		expect(exitCode).toBe(1);
		expect(restarts()).toBe(0);
		expect(drainCancels).toBe(1);
		expect(receipt.steps.at(-1)?.name).toBe("restart");
		expect(step(receipt, "restart")?.detail).toContain(reason);
		expect(existsSync(join(home, "head.last-good"))).toBe(false);
	});

	test("a branch with other dependencies is refused before they are installed", async () => {
		commit("good", NEW);
		const { receipt } = await applyWhile(() => {
			sh("git checkout -q -b wip");
			writeFileSync(join(repo, "bun.lock"), "other lock\n");
			commit("good", NEW);
		});
		expect(step(receipt, "restart")?.detail).toContain("wip");
		expect(commands.filter((c) => c.includes("install"))).toEqual([]);
		expect(existsSync(join(repo, "node_modules"))).toBe(false);
	});

	test("main moved forward: restarted, and head.last-good is the commit that was started", async () => {
		const first = commit("good", NEW);
		const { exitCode, receipt } = await applyWhile(() => {
			commit("good", NEW);
		});
		expect(exitCode).toBe(0);
		expect(headOf()).not.toBe(first);
		expect(receipt.headAtPreflight).toBe(first);
		expect(readFileSync(join(home, "head.last-good"), "utf8").trim()).toBe(headOf());
	});

	test("a branch switched to while the merged code was being checked is refused too", async () => {
		commit("good", NEW);
		const revalidateBackup = async () => {
			sh("git checkout -q -b wip");
		};
		const { receipt } = await applyWhile(() => void commit("good", NEW), OPTIONS, { revalidateBackup });
		expect(restarts()).toBe(0);
		expect(step(receipt, "restart")?.detail).toContain("wip");
	});

	test("a detached HEAD preflight allowed restarts; another commit under it does not", async () => {
		commit("good", NEW);
		commit("good", NEW);
		sh("git checkout -q --detach");
		const allowed = { ...OPTIONS, allowDetached: true };
		expect((await applyWhile(() => {}, allowed)).exitCode).toBe(0);
		expect(restarts()).toBe(1);
		clock += 60_000;
		const moved = await applyWhile(() => void sh("git checkout -q --detach HEAD^"), {
			...allowed,
			stamp: "20261224-130000",
		});
		expect(moved.exitCode).toBe(1);
		expect(step(moved.receipt, "restart")?.detail).toContain("not main moving forward");
		expect(restarts()).toBe(1);
	});

	test("the restart after a config rollback is not refused by it: the daemon is already down", async () => {
		commit("good", NEW);
		writeLedger(NEW);
		writeConfig("config.json.last-good", {});
		writeConfig("config.json", { model: "breaks-the-daemon/x" });
		const base = deps();
		const run: ApplyDeps["run"] = async (cmd, opts) => {
			const result = await base.run(cmd, opts);
			if (cmd[2] === "restart" && restarts() === 1) sh("git checkout -q -b wip");
			return result;
		};
		await runApply(OPTIONS, { ...base, run });
		expect(boots).toEqual(["config", "ok"]);
	});
});

describe("applies of the other installs on the checkout", () => {
	const peerHome = (): string => {
		const dir = join(root, "peer");
		mkdirSync(dir, { mode: 0o700 });
		writeFileSync(join(dir, "config.json"), "{ broken", { mode: 0o600 });
		return dir;
	};

	test("one with an unreadable config is a failed result with the reason, the next one still runs, exit 1", async () => {
		commit("good", NEW);
		writeLedger(NEW);
		const nextHome = join(root, "next");
		cpSync(home, nextHome, { recursive: true });
		const peers = [
			{ unit: "jabbu-broken", homeDir: peerHome() },
			{ unit: "jabbu-next", homeDir: nextHome },
		];
		const { exitCode, receipt } = await runApply(
			OPTIONS,
			deps({
				peers: (after = false) =>
					applyPeers(peers, async (peer) => {
						const own = homeDeps(peer.homeDir, peer.unit, "/usr/bin:/bin");
						const { homeDir, unit } = own;
						const backup = () => runBackup({ homeDir, skipBundle: true, now: new Date(clock) });
						return runApply(peerApplyOptions(OPTIONS, after), deps({ homeDir, unit, backup }));
					}),
			}),
		);
		expect(exitCode).toBe(1);
		expect(receipt.status).toBe("failed");
		const detail = step(receipt, "peers")?.detail ?? "";
		expect(detail).toContain("jabbu-broken=failed(config_invalid_json");
		expect(detail).toContain("jabbu-next=ok(");
		expect(detail).not.toContain("undefined");
		// The first install itself came up and keeps what it recorded.
		expect(readFileSync(join(home, "head.last-good"), "utf8").trim()).toBe(headOf());
	});

	test("a peers step that throws fails the apply", async () => {
		commit("good", NEW);
		writeLedger(NEW);
		const { exitCode, receipt } = await runApply(
			OPTIONS,
			deps({ peers: () => Promise.reject(new Error("unit scan")) }),
		);
		expect(exitCode).toBe(1);
		expect(receipt.status).toBe("failed");
		expect(step(receipt, "peers")).toMatchObject({ ok: false, detail: "unit scan" });
	});
});

describe("the report line says whether the gates were read", () => {
	const REPORT = { ...OPTIONS, reportOrigin: "discord/ch/100000000000000001", reportPlain: true };

	async function report(options: ApplyOptions, over: Partial<ApplyDeps> = {}): Promise<string> {
		commit("good", NEW);
		writeLedger(NEW);
		await runApply(options, deps(over));
		expect(notified).toHaveLength(1);
		return notified[0] as string;
	}

	test("already applied (gates never read): not checked", async () => {
		const text = await report({ ...REPORT, mergedAt: new Date(clock - 7_200_000) });
		expect(restarts()).toBe(0);
		expect(text).toContain("gates 확인 안 함");
		expect(text).not.toContain("이상 없음");
	});

	test("reading the gates failed: not checked", async () => {
		const gates = () => {
			throw new Error("database is locked");
		};
		expect(await report(REPORT, { gates })).toContain("gates 확인 안 함");
	});

	test("read and none open: no trouble; read and one open: named", async () => {
		expect(await report(REPORT)).toContain("gates 이상 없음");
		notified = [];
		clock += 60_000;
		const open = () => [{ name: "origin_silent" as const, state: "open" as const, detail: "1 pending" }];
		const text = await report({ ...REPORT, stamp: "20261224-140000" }, { gates: open });
		expect(text).toContain("✅ 재시작 완료");
		expect(text).toContain("gates 열림 1/1 (origin_silent(1 pending))");
		expect(text).not.toContain("이상 없음");
		expect(text).not.toContain("확인 안 함");
	});

	test("a gate that could not be judged is named, not counted as no trouble", async () => {
		const gate = (name: "origin_silent" | "backup_age", state: "open" | "closed" | "unknown") => ({
			name,
			state,
			detail: "d",
		});
		const one = await report(REPORT, { gates: () => [gate("origin_silent", "unknown"), gate("backup_age", "closed")] });
		expect(one).toContain("gates 확인 안 함 1/2 (origin_silent)");
		expect(one).not.toContain("이상 없음");
		notified = [];
		clock += 60_000;
		const both = await report(
			{ ...REPORT, stamp: "20261224-140000" },
			{ gates: () => [gate("origin_silent", "unknown"), gate("backup_age", "open")] },
		);
		expect(both).toContain("gates 열림 1/2 (backup_age(d)) · gates 확인 안 함 1/2 (origin_silent)");
	});
});
