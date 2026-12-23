import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runDoctor } from "../src/daemon/doctor";
import { type BackupResult, readStamp, runBackup } from "../src/ops/backup";
import { treeBytes } from "../src/ops/backup-tree";
import { collectGates } from "../src/ops/gates";
import { seedDb } from "./helpers/backup-fixtures";
import { runCliCaptured } from "./helpers/cli-captured";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { isRoot } from "./helpers/privileges";

let home: string;
const at = (day: number, hour: number, minute = 0): Date => new Date(2026, 11, day, hour, minute);
const TOKEN = ["TEST", "discord", "0"].join("-");

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-ccb-bundle-"));
	chmodSync(home, 0o700);
	seedDb(home);
	put("workspace/persona.md", "persona");
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function put(name: string, text: string): string {
	const path = join(home, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text, { mode: 0o600 });
	return path;
}

/** The extracted text of one bundle member; `undefined` when the bundle does not carry it. */
function member(bundle: string | undefined, name: string): string | undefined {
	const out = Bun.spawnSync(["tar", "-xzOf", bundle as string, name], { stderr: "ignore" });
	return out.exitCode === 0 ? out.stdout.toString() : undefined;
}

const cli = (args: string[]) => runCliCaptured(args, { ...process.env, JABBU_HOME: home });

async function bundleLines(): Promise<string[]> {
	const out: string[] = [];
	await runDoctor(home, (line) => void out.push(line), undefined, OFFLINE_DOCTOR);
	return out.filter((line) => line.includes("backup bundle"));
}

describe("the backup the success stamp names", () => {
	test("later db-only runs do not prune it, and the gate and doctor stay ok", async () => {
		const day = (offset: number) => new Date(Date.now() + offset * 3_600_000);
		const daily = runBackup({ homeDir: home, keep: 1, now: day(-20) });
		// `apply`'s pre-restart snapshots: one the same day, one the next, each the newest file of its day.
		for (const offset of [-10, 0]) runBackup({ homeDir: home, keep: 1, now: day(offset), skipBundle: true });
		expect(existsSync(daily.file)).toBe(true);
		expect(existsSync(daily.bundle as string)).toBe(true);
		const gate = collectGates({ homeDir: home, now: Date.now() }).find((g) => g.name === "backup_age");
		expect(gate?.state).toBe("closed");
		expect(await bundleLines()).toEqual([expect.stringMatching(/^ok backup bundle/)]);
	});

	test("one day's stamped run survives a later db-only run of the same day", () => {
		const daily = runBackup({ homeDir: home, keep: 2, now: at(1, 4, 30) });
		runBackup({ homeDir: home, keep: 2, now: at(1, 15), skipBundle: true });
		runBackup({ homeDir: home, keep: 2, now: at(2, 1), skipBundle: true });
		expect(existsSync(daily.file)).toBe(true);
		expect(readStamp(join(home, "backups"))?.file).toBe(daily.file.split("/").pop());
	});

	test("a stamped backup does not take one of the kept days, and the next full run lets the old one go", () => {
		const names = () => readdirSync(join(home, "backups")).filter((name) => name.endsWith(".db"));
		for (const day of [1, 2, 3]) runBackup({ homeDir: home, keep: 2, now: at(day, 4) });
		expect(names().sort()).toEqual(["jabbu-20261202-040000.db", "jabbu-20261203-040000.db"]);
		for (const day of [4, 5]) runBackup({ homeDir: home, keep: 2, now: at(day, 4), skipBundle: true });
		expect(names().sort()).toEqual([
			"jabbu-20261203-040000.db",
			"jabbu-20261204-040000.db",
			"jabbu-20261205-040000.db",
		]);
		runBackup({ homeDir: home, keep: 2, now: at(6, 4) });
		expect(names().sort()).toEqual(["jabbu-20261205-040000.db", "jabbu-20261206-040000.db"]);
	});
});

describe("a secrets/ link whose file the bundle would carry", () => {
	test("the backup fails naming the link only, and doctor names it at once", async () => {
		mkdirSync(join(home, "secrets"));
		runBackup({ homeDir: home, now: new Date(Date.now() - 60_000) });
		const real = put("workspace/keys/private-name", TOKEN);
		symlinkSync(real, join(home, "secrets", "discord-bot-token"));
		const run = await cli(["backup"]);
		expect(run.code).toBe(1);
		expect(run.stderr).toStartWith("backup failed: bundle_failed: secrets/discord-bot-token links to");
		expect(run.stderr).not.toContain("private-name");
		expect(run.stderr).not.toContain(TOKEN);
		expect(readdirSync(join(home, "backups")).filter((name) => name.includes(".tmp-"))).toEqual([]);
		const lines = await bundleLines();
		expect(lines[0]).toStartWith("fail backup bundle: the next backup fails: secrets/discord-bot-token links to");
		expect(lines.join("\n")).not.toContain("private-name");
	});

	test("a linked directory and config.json are found too", () => {
		put("scripts/creds/deep/token", TOKEN);
		mkdirSync(join(home, "secrets"));
		symlinkSync(join(home, "scripts", "creds"), join(home, "secrets", "creds"));
		expect(() => runBackup({ homeDir: home })).toThrow("bundle_failed: secrets/creds links to");
		rmSync(join(home, "secrets", "creds"));
		put("config.json", "{}");
		symlinkSync("../config.json", join(home, "secrets", "conf"));
		expect(() => runBackup({ homeDir: home })).toThrow("bundle_failed: secrets/conf links to");
	});

	test("a link out of the bundled directories, or into an excluded session temp dir, still backs up", async () => {
		mkdirSync(join(home, "secrets"));
		symlinkSync(put("elsewhere/token", TOKEN), join(home, "secrets", "outside"));
		symlinkSync(put("sessions/o/1/s/local/token", TOKEN), join(home, "secrets", "temp"));
		put("sessions/o/1/s.jsonl", "log");
		const result = runBackup({ homeDir: home });
		expect(member(result.bundle, "sessions/o/1/s.jsonl")).toBe("log");
		expect(member(result.bundle, "sessions/o/1/s/local/token")).toBeUndefined();
		expect(await bundleLines()).toEqual([expect.stringMatching(/^ok backup bundle/)]);
	});

	test.skipIf(isRoot)("a linked directory that cannot be read is named by its link", async () => {
		mkdirSync(join(home, "secrets"));
		const real = dirname(put("elsewhere/private-name/token", TOKEN));
		symlinkSync(real, join(home, "secrets", "d"));
		chmodSync(real, 0);
		try {
			const run = await cli(["backup"]);
			expect(run.stderr).toContain("cannot read secrets/d (EACCES)");
			const lines = (await bundleLines()).join("\n");
			expect(lines).toContain("cannot read secrets/d (EACCES)");
			expect(run.stderr + lines).not.toContain("private-name");
		} finally {
			chmodSync(real, 0o700);
		}
	});

	test("a hard link to a linked token is still named by its own path", () => {
		mkdirSync(join(home, "secrets"));
		const real = put("elsewhere/token", TOKEN);
		symlinkSync(real, join(home, "secrets", "token"));
		linkSync(real, join(home, "workspace", "copy"));
		expect(() => runBackup({ homeDir: home })).toThrow("workspace/copy is a hard link to a secrets/ file");
	});
});

describe("files deleted while the bundle is made", () => {
	test("what goes after tar has listed the directory is left out, logged once, and the rest is stamped", () => {
		// Sorted, so tar passes a checkpoint inside the first file when it already holds the later names.
		put("workspace/a-big", "x".repeat(64 * 1024));
		const gone = [put("workspace/x-gone\u001b.txt", "gone"), dirname(put("workspace/y-gone/inner", "gone"))];
		const tarBin = join(home, "racing-tar");
		writeFileSync(join(home, "race"), `#!/bin/sh\nrm -rf ${gone.map((path) => `'${path}'`).join(" ")}\n`, {
			mode: 0o755,
		});
		writeFileSync(
			tarBin,
			`#!/bin/sh\n[ "$1" = -czf ] || exec tar "$@"\nexec tar --sort=name --checkpoint=1 --checkpoint-action=exec='${home}/race' "$@"\n`,
			{ mode: 0o755 },
		);
		const err: string[] = [];
		const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => err.push(String(chunk)) > 0);
		let result: BackupResult;
		try {
			result = runBackup({ homeDir: home, tarBin });
		} finally {
			spy.mockRestore();
		}
		expect(member(result.bundle, "workspace/persona.md")).toBe("persona");
		expect(readStamp(join(home, "backups"))?.bundle).toBe(result.bundle?.split("/").pop());
		expect(result.skipped).toHaveLength(2);
		expect(err).toEqual([
			expect.stringMatching(/^backup skipped path=workspace\/x-gone\S+ reason=deleted_while_reading\n$/),
			"backup skipped path=workspace/y-gone reason=deleted_while_reading\n",
		]);
		expect(err.join("")).not.toContain("\u001b");
	});

	test("the size check skips what goes while it walks, but not a missing root or an unreadable directory", () => {
		const root = join(home, "workspace");
		for (const name of ["one", "two", "three"]) put(`workspace/${name}/inner`, "x");
		const skipped: string[] = [];
		// The callback runs between the listing and the next read: the first entry seen takes everything with it.
		treeBytes(root, "workspace", new Map(), skipped, () => {
			for (const name of readdirSync(root)) rmSync(join(root, name), { recursive: true, force: true });
			return false;
		});
		expect(skipped.length).toBeGreaterThanOrEqual(3);
		for (const name of skipped) expect(name).toMatch(/^workspace\/(one|two|three|persona\.md)$/);
		rmSync(root, { recursive: true });
		expect(() => treeBytes(root, "workspace", new Map(), [])).toThrow("ENOENT");
	});

	test.skipIf(isRoot)("a directory without read permission still fails the backup", () => {
		put("workspace/closed/inner", "x");
		chmodSync(join(home, "workspace/closed"), 0);
		try {
			expect(() => runBackup({ homeDir: home })).toThrow("EACCES");
		} finally {
			chmodSync(join(home, "workspace/closed"), 0o700);
		}
	});

	test("a directory renamed under tar is bundled under its new name", () => {
		put("workspace/a-big", "x".repeat(64 * 1024));
		put("workspace/m-notes/important.md", "keep me");
		const move = join(home, "move");
		writeFileSync(
			move,
			`#!/bin/sh\n[ ! -d '${home}/workspace/m-notes' ] || mv '${home}/workspace/m-notes' '${home}/workspace/b-notes'\n`,
			{ mode: 0o755 },
		);
		const tarBin = join(home, "moving-tar");
		writeFileSync(
			tarBin,
			`#!/bin/sh\n[ "$1" = -czf ] || exec tar "$@"\nexec tar --sort=name --checkpoint=1 --checkpoint-action=exec='${move}' "$@"\n`,
			{ mode: 0o755 },
		);
		const result = runBackup({ homeDir: home, tarBin });
		expect(result.skipped).toEqual(["workspace/m-notes"]);
		expect(member(result.bundle, "workspace/b-notes/important.md")).toBe("keep me");
	});

	test("an archive without the files that are still there is not stamped, whatever tar reports missing", () => {
		const tarBin = join(home, "empty-tar");
		writeFileSync(
			tarBin,
			`#!/bin/sh\n[ "$1" = -czf ] || exec tar "$@"\ntar --no-recursion "$@" || exit 2\necho 'tar: workspace/x: File removed before we read it' >&2\nexit 1\n`,
			{ mode: 0o755 },
		);
		expect(() => runBackup({ homeDir: home, tarBin })).toThrow("archive is missing the contents of workspace");
		expect(readStamp(join(home, "backups"))).toBeUndefined();
	});

	/** A tar that reports `line` and exits 1 after making the archive, the way GNU tar ends a run with warnings. */
	function warningTar(line: string): string {
		const path = join(home, "warning-tar");
		writeFileSync(
			path,
			`#!/bin/sh\n[ "$1" = -czf ] || exec tar "$@"\ntar "$@" || exit 2\nprintf '%s\\n' '${line}' >&2\nexit 1\n`,
			{ mode: 0o755 },
		);
		return path;
	}

	test("a linked source's missing file is named by its place in the home", () => {
		const real = mkdtempSync(join(tmpdir(), "jabbu-ccb-linked-"));
		try {
			writeFileSync(join(real, "kept"), "kept");
			symlinkSync(real, join(home, "sessions"));
			const result = runBackup({
				homeDir: home,
				tarBin: warningTar(`tar: .${real}/o/log.jsonl: File removed before we read it`),
			});
			expect(result.skipped).toEqual(["sessions/o/log.jsonl"]);
			expect(member(result.bundle, "sessions/kept")).toBe("kept");
		} finally {
			rmSync(real, { recursive: true, force: true });
		}
	});

	test("a socket beside a missing file does not fail the backup", () => {
		const lines = "tar: workspace/s: socket ignored\ntar: workspace/x: File removed before we read it";
		expect(runBackup({ homeDir: home, tarBin: warningTar(lines) }).skipped).toEqual(["workspace/x"]);
	});

	test("a read error still fails the backup", () => {
		for (const line of ["tar: workspace/x: Cannot open: Permission denied", "tar: workspace/x: Read error at byte 0"])
			expect(() => runBackup({ homeDir: home, tarBin: warningTar(line) }), line).toThrow("bundle_failed");
		expect(readStamp(join(home, "backups"))).toBeUndefined();
	});

	test("the first-install backup in the worker logs them too", async () => {
		put("sessions/o/log.jsonl", "log");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { startBootBackup } from ${JSON.stringify(join(import.meta.dir, "../src/ops/boot-backup.ts"))};
				const result = await startBootBackup({ homeDir: ${JSON.stringify(home)} }, new Date(), undefined, ${JSON.stringify(warningTar("tar: sessions/o/x: File removed before we read it"))}).done;
				console.log(JSON.stringify(result.skipped));`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(JSON.parse(stdout)).toEqual(["sessions/o/x"]);
		expect(stderr).toContain("backup skipped path=sessions/o/x reason=deleted_while_reading");
	});
});
