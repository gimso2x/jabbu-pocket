import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigIfPresent } from "../src/cli/home-config";
import { openBotStore } from "../src/core/origin";
import { renderStatusText } from "../src/daemon/status-render";
import { readStatusFromDb } from "../src/ops/status";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCaptured } from "./helpers/cli-captured";

let home: TestHome;
let scratch: string;
beforeEach(() => {
	home = makeHome("jabbu-cli-diag-");
	scratch = mkdtempSync(join(tmpdir(), "jabbu-cli-diag-scratch-"));
});
afterEach(() => {
	home.remove();
	rmSync(scratch, { recursive: true, force: true });
});

const cli = (args: string[], dir: string = home.dir) => runCliCaptured(args, { JABBU_HOME: dir });
const dbOf = (dir: string) => join(dir, "jabbu.db");
const seedDb = (dir: string) => openBotStore(dbOf(dir), { now: Date.now }).close();
const configPath = () => join(home.dir, "config.json");

describe("a config.json link that leads nowhere", () => {
	for (const [name, target] of [
		["looping", "config.json"],
		["dangling", "nowhere.json"],
	] as const) {
		test(`a ${name} link is a config error, not a home without config`, async () => {
			rmSync(configPath());
			symlinkSync(join(home.dir, target), configPath());
			expect(() => loadConfigIfPresent(home.dir)).toThrow(/^config_unreadable/);
			// A link that is there is not a home before `init`, so the diagnostic must not send the owner to `init`.
			const backup = await cli(["backup"]);
			expect(backup.code).toBe(1);
			expect(backup.stderr).toContain("config_unreadable");
			expect(backup.stderr).not.toContain("`init`");
			const gates = await cli(["gates"]);
			expect(gates.code).toBe(2);
			expect(gates.stdout).toContain("gates_done error=config_");
		});
	}

	test("an absent config.json is still no config", () => {
		rmSync(configPath());
		expect(loadConfigIfPresent(home.dir)).toBeUndefined();
	});
});

describe("control characters in values the daemon reports", () => {
	const reloadAgainst = async (reply: unknown) => {
		const server = Bun.listen({
			unix: join(home.dir, "jabbu.sock"),
			socket: {
				data(socket) {
					socket.write(`${JSON.stringify(reply)}\n`);
					socket.end();
				},
			},
		});
		try {
			return await cli(["reload"]);
		} finally {
			server.stop(true);
		}
	};

	test("reload keeps each warning on the one warnings line", async () => {
		const run = await reloadAgainst({
			ok: true,
			changed: [],
			restartRequired: [],
			cli: [],
			warnings: [{ field: "a\nconfig_reloaded", reason: "unknown\rkey" }],
		});
		expect(run.stdout).toBe(
			"config_reloaded changed=- restart_required=- cli=-\nconfig_warnings: a\\u000aconfig_reloaded (unknown\\u000dkey)\n",
		);
	});

	test("reload keeps a failure reason on one line", async () => {
		const run = await reloadAgainst({ ok: false, error: "config_invalid: a\nb" });
		expect(run.stderr).toBe("reload failed, config unchanged: config_invalid: a\\u000ab\n");
	});

	test("status text keeps the reload error and the log path on their own lines", () => {
		seedDb(home.dir);
		const report = readStatusFromDb(dbOf(home.dir), "unknown", "UTC");
		const text = renderStatusText({
			...report,
			configError: "config_invalid: a\nFROZEN",
			log: { path: "/x\ny/jabbu.log", sizeBytes: 1, rotated: 0, writable: true },
		});
		expect(text).toContain("리로드 오류 config_invalid: a\\u000aFROZEN");
		expect(text).toContain("로그 /x\\u000ay/jabbu.log 1바이트");
	});
});

describe("units render with a relative HOME", () => {
	test("is a usage error", async () => {
		const run = await runCliCaptured(["units", "render", "--dry-run"], { HOME: "relhome" });
		expect(run.code).toBe(2);
		expect(run.stderr).toStartWith("units: HOME ");
		expect(run.stdout).toBe("");
	});

	test("an absolute HOME still renders", async () => {
		const run = await runCliCaptured(["units", "render", "--dry-run"], { HOME: scratch });
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain(join(scratch, ".bun", "bin"));
	});
});

describe("gc and backup on a ledger that cannot be opened", () => {
	for (const args of [["gc"], ["gc", "--dry-run"], ["gc", "--after-backup"], ["backup"]]) {
		test(`${args.join(" ")} names a corrupt jabbu.db`, async () => {
			writeFileSync(dbOf(home.dir), "garbage-not-a-database-bytes");
			const run = await cli(args);
			expect(run.code).toBe(1);
			const command = args.includes("--after-backup") ? "backup" : args[0];
			expect(run.stderr).toBe(`${command}: jabbu.db cannot be opened: file is not a database\n`);
		});
	}

	for (const command of ["gc", "backup"]) {
		test.skipIf(process.getuid?.() === 0)(`${command} names an unreadable jabbu.db`, async () => {
			seedDb(home.dir);
			chmodSync(dbOf(home.dir), 0o000);
			const run = await cli([command]);
			expect(run.code).toBe(1);
			expect(run.stderr).toStartWith(`${command}: jabbu.db cannot be opened: `);
		});
	}
});

describe("gc and a linked jabbu.db", () => {
	for (const [name, target] of [
		["looping", "jabbu.db"],
		["dangling", "nowhere.db"],
	] as const) {
		test(`a ${name} link fails instead of reporting an empty gc`, async () => {
			symlinkSync(join(home.dir, target), dbOf(home.dir));
			const run = await cli(["gc"]);
			expect(run.code).toBe(1);
			expect(run.stderr).toBe(`gc: no database at ${dbOf(home.dir)}\n`);
			expect(run.stdout).toBe("");
		});
	}

	test.skipIf(process.getuid?.() === 0)("a home that cannot be searched names the permission error", async () => {
		seedDb(home.dir);
		rmSync(configPath());
		chmodSync(home.dir, 0o600);
		try {
			const run = await cli(["gc"]);
			expect(run.code).toBe(1);
			expect(run.stderr).toContain("EACCES");
			expect(run.stderr).not.toContain("no database");
		} finally {
			chmodSync(home.dir, 0o700);
		}
	});

	test("a link to a real ledger still works", async () => {
		seedDb(home.dir);
		const real = join(scratch, "ledger.db");
		renameSync(dbOf(home.dir), real);
		symlinkSync(real, dbOf(home.dir));
		const run = await cli(["gc"]);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toContain("gc_done removed=0");
	});
});

describe("a home path with a newline", () => {
	let odd: string;
	let shown: string;
	beforeEach(() => {
		odd = join(scratch, "a\nb");
		shown = join(scratch, "a\\u000ab");
	});
	const oddHome = () => {
		cpSync(home.dir, odd, { recursive: true });
		chmodSync(odd, 0o700);
	};

	for (const args of [["gc"], ["status"], ["backup"], ["onboarding"], ["deliveries", "list"]]) {
		test(`${args.join(" ")} without a ledger prints one line`, async () => {
			mkdirSync(odd, { mode: 0o700 });
			const run = await cli(args, odd);
			expect(run.code).not.toBe(0);
			expect(run.stderr).toContain(shown);
			expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
		});
	}

	test("the missing-config diagnostic prints one line", async () => {
		mkdirSync(odd, { mode: 0o700 });
		const run = await cli(["daemon"], odd);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain(shown);
		expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
	});

	for (const args of [
		["upload", "--origin", "o", "--path", "p"],
		["notify", "--origin", "o", "--text", "t"],
	]) {
		test(`${args[0]} on a folder that is no home prints one line`, async () => {
			mkdirSync(odd, { mode: 0o700 });
			const run = await cli(args, odd);
			expect(run.stderr).toContain(shown);
			expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
		});
	}

	test("backup and gc success lines keep the path on one line", async () => {
		oddHome();
		seedDb(odd);
		const backup = await cli(["backup"], odd);
		expect(backup.code, backup.stderr).toBe(0);
		expect(backup.stdout).toContain(`backup written file=${shown}`);
		for (const line of backup.stdout.trimEnd().split("\n")) expect(line).toStartWith("backup");
		const old = join(odd, "apply-receipts");
		const gc = await cli(["gc"], odd);
		expect(existsSync(old)).toBe(false);
		expect(gc.code, gc.stderr).toBe(0);
		for (const line of gc.stdout.trimEnd().split("\n")) expect(line).toStartWith("gc");
	});
});
