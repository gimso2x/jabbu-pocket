import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unitsCommand } from "../src/cli/units";
import { differingUnits, renderUnit } from "../src/ops/units-render";
import { runCliCaptured } from "./helpers/cli-captured";

const REPO = resolve(import.meta.dir, "..");
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "jabbu-ccb-units-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const render = (args: string[], env: Record<string, string>) =>
	runCliCaptured(["units", "render", ...args], { PATH: process.env.PATH, ...env });

describe("units render --instance", () => {
	test("the default install's home is refused, by name and through a link, and nothing is written", async () => {
		mkdirSync(join(root, ".jabbu"));
		symlinkSync(join(root, ".jabbu"), join(root, "same"));
		for (const JABBU_HOME of [join(root, ".jabbu"), `${join(root, ".jabbu")}/`, join(root, "same")]) {
			const run = await render(["--instance", "second"], { HOME: root, JABBU_HOME });
			expect(run.code, JABBU_HOME).toBe(2);
			expect(run.stderr).toContain("is the default install's home");
			expect(run.stderr).toContain(`${join(root, ".jabbu")}-second`);
		}
		expect(existsSync(join(root, ".config"))).toBe(false);
	});

	test("the default home is refused before it exists too", async () => {
		const run = await render(["--instance", "second"], { HOME: root, JABBU_HOME: join(root, ".jabbu") });
		expect(run.code).toBe(2);
	});

	test("its own home still renders its units, and the default install may name the default home", async () => {
		const out = join(root, "units");
		const second = await render(["--instance", "second", "--out", out], {
			HOME: root,
			JABBU_HOME: join(root, ".jabbu-second"),
		});
		expect(second.code).toBe(0);
		expect(readdirSync(out)).toContain("jabbu-second.service");
		expect((await render(["--dry-run"], { HOME: root, JABBU_HOME: join(root, ".jabbu") })).code).toBe(0);
	});

	test("a name that reads as jabbu's own transient units is refused with another name to use", async () => {
		const env = { HOME: root, JABBU_HOME: join(root, "other") };
		for (const name of ["apply", "apply-x", "w", "w-1", "lane", "lane-2"]) {
			const run = await render(["--instance", name, "--dry-run"], env);
			expect(run.code, name).toBe(2);
			expect(run.stderr, name).toContain("e.g. bot2");
			expect(run.stdout, name).toBe("");
		}
	});

	test("names that only look alike still render", async () => {
		const env = { HOME: root, JABBU_HOME: join(root, "other") };
		for (const name of ["applying", "work", "lanes", "bot-lane", "bot2"])
			expect((await render(["--instance", name, "--dry-run"], env)).code, name).toBe(0);
	});
});

describe("doctor's units render command line", () => {
	const installed = (unit: string, homeDir: string) => {
		writeFileSync(join(root, `${unit}.service`), `[Service]\nEnvironment="JABBU_HOME=${homeDir}"\n`);
		return differingUnits({
			unitDir: root,
			unit,
			homeDir,
			values: { bun: "/opt/bun", repoDir: REPO, home: root },
		});
	};
	const lineFor = (homeDir: string): string => installed("jabbu-b", homeDir).render;

	test("an install whose name or home is now refused is told so instead of a command that fails", () => {
		expect(installed("jabbu-lane-2", "/srv/bot").refused).toContain("--instance lane-2 is reserved");
		expect(installed("jabbu-b", join(root, ".jabbu")).refused).toContain("is the default install's home");
		expect(installed("jabbu-b", "/srv/bot").refused).toBeUndefined();
	});

	test("a home with a space or a quote reaches the shell as one value", () => {
		for (const homeDir of [join(root, "my bot"), join(root, "o'bot $HOME")]) {
			const line = lineFor(homeDir).replace("jabbu-pocket units render --instance b", "printenv JABBU_HOME");
			const shell = Bun.spawnSync(["sh", "-c", line]);
			expect(shell.stdout.toString()).toBe(`${homeDir}\n`);
		}
	});

	test("a plain home stays unquoted", () => {
		expect(lineFor("/srv/bot-b")).toBe("JABBU_HOME=/srv/bot-b jabbu-pocket units render --instance b");
	});
});

describe("the bun path in ExecStart=", () => {
	const TEMPLATE = "[Service]\nExecStart=@BUN@ --no-env-file @REPO_DIR@/src/main.ts daemon\n";
	const execStart = (bun: string, repoDir: string) =>
		renderUnit("jabbu.service", TEMPLATE, { bun, repoDir, home: "/home/u" }).split("\n")[1];

	test("`$` is doubled in the argument but not in the command path, which systemd takes literally", () => {
		expect(execStart("/opt/a$b/bun", "/srv/r$x")).toBe(
			'ExecStart="/opt/a$b/bun" --no-env-file "/srv/r$$x/src/main.ts" daemon',
		);
	});

	test("spaces and `%` keep their quoting", () => {
		expect(execStart("/opt/my bun/bun", "/srv/50%")).toBe(
			'ExecStart="/opt/my bun/bun" --no-env-file "/srv/50%%/src/main.ts" daemon',
		);
	});

	test("a bun path systemd cannot take is refused before anything is written", () => {
		const err: string[] = [];
		const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => err.push(String(chunk)) > 0);
		const out = join(root, "units");
		try {
			for (const bun of [`/opt/o'b/bun`, '/opt/o"b/bun', "/opt/o\\b/bun"]) {
				err.length = 0;
				expect(unitsCommand(["render", "--out", out], { HOME: root }, bun), bun).toBe(2);
				expect(err.join("")).toContain(`bun is at ${bun}`);
			}
		} finally {
			spy.mockRestore();
		}
		expect(existsSync(out)).toBe(false);
	});
});
