import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { killSpawned, spawnDaemon } from "./helpers/daemon-process";

const REPO = join(import.meta.dir, "..");

/** Every module a daemon-side source names in a `require("…")` or `lazy<…>("…")`, as a path under `src`. */
function lateModules(): string[] {
	const found = new Set<string>();
	for (const file of new Bun.Glob("**/*.ts").scanSync(join(REPO, "src"))) {
		if (/^(?:cli|dev)\//.test(file)) continue;
		const text = readFileSync(join(REPO, "src", file), "utf8");
		for (const match of text.matchAll(/\b(?:require|lazy(?:<[^\n]*?>)?)\("(\.[^"]+)"\)/g)) {
			found.add(`${join(dirname(file), match[1] ?? "")}.ts`);
		}
	}
	return [...found].sort();
}

describe("the checkout changes under a running daemon", () => {
	let dir: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-preload-")));
		cpSync(join(REPO, "package.json"), join(dir, "package.json"));
		symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** Loads the daemon, replaces every source on disk, then first-uses `late`; prints the ones that read the new disk. */
	async function firstUseAfterUpdate(preload: boolean, late: string[]): Promise<string[]> {
		const script = join(dir, "probe.ts");
		cpSync(join(REPO, "src"), join(dir, "src"), { recursive: true }); // the previous run replaced it
		writeFileSync(
			script,
			`import { writeFileSync } from "node:fs";
const src = ${JSON.stringify(join(dir, "src"))};
await import(src + "/daemon/run.ts");
if (${preload}) (await import(src + "/daemon/preload-modules.ts")).preloadDaemonModules(src);
for (const file of [...new Bun.Glob("**/*.ts").scanSync(src)]) writeFileSync(src + "/" + file, 'throw new Error("new code");');
const broken = ${JSON.stringify(late)}.filter((file) => { try { require(src + "/" + file); return false; } catch { return true; } });
console.log(JSON.stringify(broken));
process.exit(0);
`,
		);
		const proc = Bun.spawn(["bun", "--no-env-file", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect({ code, err }).toEqual({ code: 0, err: "" });
		return JSON.parse(out) as string[];
	}

	test("a module first used after the change still runs the code the daemon booted with", async () => {
		const late = lateModules();
		expect(late).toContain("lanes/manager.ts");
		expect(await firstUseAfterUpdate(false, late)).toContain("lanes/manager.ts"); // the probe sees the defect
		expect(await firstUseAfterUpdate(true, late)).toEqual([]);
	}, 60_000);
});

describe("the daemon process", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome();
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});

	test("loads them at boot", async () => {
		const daemon = spawnDaemon(home.dir, join(home.dir, "transport.jsonl"));
		const line = await daemon.waitLog(/event=runtime_booted/);
		expect(Number(/ modules=(\d+)/.exec(line)?.[1] ?? 0)).toBeGreaterThan(lateModules().length);
		await daemon.waitLog(/event=daemon_ready/);
		daemon.signal("SIGTERM");
		expect(await daemon.exited).toBe(0);
	}, 30_000);
});
