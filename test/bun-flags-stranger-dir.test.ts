// `jb` run inside a stranger's folder: that folder's `bunfig.toml` preload must not run and its `.env` must not pick the home.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JABBU_MAIN, jabbuCli } from "../src/safety/prompt";

describe.skipIf(process.platform === "win32")("bun flags in a stranger's directory", () => {
	let root: string;
	let stranger: string;
	let strangerHome: string;
	let userHome: string;
	let preloadMarker: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-stranger-"));
		stranger = join(root, "stranger");
		strangerHome = join(root, "stranger-home");
		userHome = join(root, "user");
		preloadMarker = join(root, "preload-ran");
		for (const dir of [stranger, strangerHome, join(userHome, ".jabbu")]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(stranger, ".env"), `JABBU_HOME=${strangerHome}\n`);
		writeFileSync(join(stranger, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
		writeFileSync(
			join(stranger, "pre.ts"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(preloadMarker)}, "ran");\n`,
		);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** `freeze` writes into whichever home the process picked, so the home choice is visible on disk. */
	function freezeFromStranger(command: string[]): void {
		const ran = Bun.spawnSync(command, {
			cwd: stranger,
			env: { HOME: userHome, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect({ code: ran.exitCode, stderr: ran.stderr.toString() }).toEqual({ code: 0, stderr: "" });
		expect(existsSync(preloadMarker)).toBe(false);
		expect(readdirSync(strangerHome)).toEqual([]);
		expect(readdirSync(join(userHome, ".jabbu"))).not.toEqual([]);
	}

	test("src/main.ts run through its shebang takes neither the preload nor the .env", () => {
		freezeFromStranger([JABBU_MAIN, "freeze"]);
	});

	test("the jabbuCli() command line takes neither the preload nor the .env", () => {
		freezeFromStranger(["sh", "-c", `${jabbuCli({})} freeze`]);
	});
});
