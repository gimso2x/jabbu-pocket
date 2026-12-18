import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkFindingGate, type FindingGateInput, isFindingPr } from "../scripts/check-finding-gate";
import { homeDeps } from "../src/cli/apply";
import { checkBackupMigratesCommand } from "../src/cli/check-backup-migrates";
import { openBotStore } from "../src/core/origin";
import { checkOmpOnly, checkTestFixtures } from "../src/dev/check-test-fixtures";
import { applyPathEnv } from "../src/ops/apply";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("check-backup-migrates", () => {
	const REPO_ROOT = join(import.meta.dir, "..");
	const MAIN = join(REPO_ROOT, "src", "main.ts");

	let root: string;
	let home: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-check-backup-"));
		home = join(root, "home");
		mkdirSync(home, { mode: 0o700 });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** A ledger this checkout's code opens (stamped at SCHEMA_VERSION by the open itself). */
	function migratableBackup(): string {
		const path = join(home, "jabbu.db");
		openBotStore(path, { now: () => Date.now() }).close();
		return path;
	}

	/** The same ledger re-stamped as written by newer code: this code refuses it with `newer_schema`. */
	function unmigratableBackup(): string {
		const path = migratableBackup();
		const db = new Database(path);
		db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
		db.close();
		return path;
	}

	function captureStderr(): { written: string[]; restore: () => void } {
		const written: string[] = [];
		const write = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		return {
			written,
			restore: () => {
				process.stderr.write = write;
			},
		};
	}

	describe("check-backup-migrates command", () => {
		test("a ledger this code can open exits 0", () => {
			expect(checkBackupMigratesCommand([migratableBackup(), "--home", home])).toBe(0);
		});

		test("r27 F3: the check stages its copy next to the backup, not in os.tmpdir()", () => {
			// A ledger bigger than tmpfs free space failed the check as a migration failure when it was only out of
			// disk; with the scratch next to the backup, an unusable tmpdir must not matter at all.
			const previous = process.env.TMPDIR;
			process.env.TMPDIR = join(root, "no-such-tmpdir");
			try {
				expect(checkBackupMigratesCommand([migratableBackup(), "--home", home])).toBe(0);
			} finally {
				if (previous === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = previous;
			}
		});

		test("a ledger written by newer code exits 1 and names the cause", () => {
			const captured = captureStderr();
			try {
				expect(checkBackupMigratesCommand([unmigratableBackup(), "--home", home])).toBe(1);
			} finally {
				captured.restore();
			}
			expect(captured.written.join("")).toContain("this code cannot open the ledger snapshot");
		});

		test("a sqlite file that is not a jabbu ledger exits 1 (restore's required-table check)", () => {
			const path = join(home, "foreign.db");
			const db = new Database(path);
			db.run("CREATE TABLE other (id INTEGER)");
			db.close();
			const captured = captureStderr();
			try {
				expect(checkBackupMigratesCommand([path, "--home", home])).toBe(1);
			} finally {
				captured.restore();
			}
			expect(captured.written.join("")).toContain("not a jabbu ledger: missing tables origins, inbound, deliveries");
		});

		test("a file that is not a database exits 1", () => {
			const path = join(home, "garbage.db");
			writeFileSync(path, "not a sqlite database, long enough to be read as a header".repeat(10));
			const captured = captureStderr();
			try {
				expect(checkBackupMigratesCommand([path, "--home", home])).toBe(1);
			} finally {
				captured.restore();
			}
			expect(captured.written.join("")).toContain("integrity_check_failed");
		});

		test("a backup file that does not exist exits 1 as an unusable snapshot", () => {
			const captured = captureStderr();
			try {
				expect(checkBackupMigratesCommand([join(home, "gone.db"), "--home", home])).toBe(1);
			} finally {
				captured.restore();
			}
			expect(captured.written.join("")).toContain("this code cannot open the ledger snapshot");
		});

		test("no backup argument exits 2", () => {
			const captured = captureStderr();
			try {
				expect(checkBackupMigratesCommand([])).toBe(2);
			} finally {
				captured.restore();
			}
			expect(captured.written.join("")).toContain("check-backup-migrates: <backup> is required");
		});

		test("as a fresh process it loads the checkout's code from disk", () => {
			const ok = Bun.spawnSync([process.execPath, MAIN, "check-backup-migrates", migratableBackup(), "--home", home], {
				env: { ...process.env },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(ok.exitCode, ok.stderr.toString()).toBe(0);
			const refused = Bun.spawnSync(
				[process.execPath, MAIN, "check-backup-migrates", unmigratableBackup(), "--home", home],
				{ env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
			);
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr.toString()).toContain("this code cannot open the ledger snapshot");
		});
	});

	describe("homeDeps revalidateBackup wiring", () => {
		test("it runs the check in a fresh process and refuses a backup the new code cannot open", async () => {
			const revalidate = homeDeps(home, "jabbu", applyPathEnv(process.env)).revalidateBackup;
			if (revalidate === undefined) throw new Error("homeDeps has no revalidateBackup");
			await revalidate(migratableBackup());
			await expect(revalidate(unmigratableBackup())).rejects.toThrow("the new code cannot open the ledger snapshot");
		});
	});
});

const classes = {
	"discord-chunk-boundary": { title: "분할", count: 2, examples: [1, 2] },
	"fresh-kind": { title: "새", count: 1, examples: [3] },
};
const FINDING = "fix(discord): keep links whole (r38 F3)";

function run(over: Partial<FindingGateInput>): string[] {
	return checkFindingGate({
		title: FINDING,
		body: "",
		changedFiles: [],
		classes,
		importsFastCheck: () => false,
		...over,
	});
}

describe("isFindingPr", () => {
	test("recognizes rNN Fk and rNN word Fk, not ordinary titles", () => {
		expect(isFindingPr("fix(discord): x (r38 F3) (#922)")).toBe(true);
		expect(isFindingPr("fix(discord): x (r24 channel F4) (#592)")).toBe(true);
		expect(isFindingPr("feat(ci): add a gate (#1)")).toBe(false);
		expect(isFindingPr("fix: handle r2 F1 edge")).toBe(false);
	});
});

describe("checkFindingGate", () => {
	test("a non-finding PR passes without a Gate line", () => {
		expect(run({ title: "feat(ci): add a gate (#1)" })).toEqual([]);
	});

	test("a finding PR without a Gate line fails", () => {
		expect(run({ body: "설명만" })[0]).toContain("Gate: 줄이 없습니다");
	});

	test("a declared gate needs a matching changed path", () => {
		expect(run({ body: "Gate: test", changedFiles: ["src/a.ts"] })[0]).toContain("`test/**/*.test.ts`");
		expect(run({ body: "Gate: test", changedFiles: ["src/a.ts", "test/a.test.ts"] })).toEqual([]);
		expect(run({ body: "Gate: lint", changedFiles: ["src/dev/finding-classes.json"] })).toHaveLength(1);
		expect(run({ body: "Gate: lint, tla", changedFiles: ["biome.json", "spec/tla/mailbox/m.tla"] })).toEqual([]);
		expect(run({ body: "Gate: tla", changedFiles: ["biome.json"] })).toHaveLength(1);
	});

	test("property accepts *.prop.test.ts or a test file importing fast-check, not a plain test", () => {
		expect(run({ body: "Gate: property", changedFiles: ["test/x.test.ts"] })).toHaveLength(1);
		expect(run({ body: "Gate: property", changedFiles: ["test/x.prop.test.ts"] })).toEqual([]);
		expect(
			run({
				body: "Gate: property",
				changedFiles: ["test/x.test.ts"],
				importsFastCheck: (f) => f === "test/x.test.ts",
			}),
		).toEqual([]);
	});

	test("an unknown gate name fails", () => {
		expect(run({ body: "Gate: vibes", changedFiles: ["test/a.test.ts"] })[0]).toContain("vibes");
	});

	test("the third occurrence of a class fails with test only, passes with property or lint", () => {
		const body = (gate: string) => `Gate: ${gate}\nClass: discord-chunk-boundary`;
		const files = ["test/a.test.ts", "test/a.prop.test.ts", "src/dev/check-x.ts"];
		expect(run({ body: body("test"), changedFiles: files })[0]).toContain("3회째");
		expect(run({ body: body("test, property"), changedFiles: files })).toEqual([]);
		expect(run({ body: body("test, lint"), changedFiles: files })).toEqual([]);
	});

	test("a class recorded fewer than twice, or an unknown class, still passes with test", () => {
		expect(run({ body: "Gate: test\nClass: fresh-kind", changedFiles: ["test/a.test.ts"] })).toEqual([]);
		expect(run({ body: "Gate: test\nClass: brand-new", changedFiles: ["test/a.test.ts"] })).toEqual([]);
	});
});

// CI 픽스처 점검: 고정된 omp와 gitleaks가 실제로 도는지 확인하지 못하면
// 실패한다. e2e가 도구 없이 조용히 skip되면 CI가 초록인 채로 RPC 규약이 깨진 omp를 놓치기 때문이다.
describe("check-test-fixtures", () => {
	const REPO = resolve(import.meta.dir, "..");
	const scratch: string[] = [];
	afterAll(() => {
		for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const tempDir = (prefix: string): string => trackedTempDir(scratch, prefix);

	/** A repo-shaped root whose only content is the omp-host fixture manifest, pinned to `pin`. */
	const fixtureRoot = (pin = "19.0.1"): string => {
		const root = tempDir("fixtures-root-");
		mkdirSync(join(root, "test", "fixtures", "omp-host"), { recursive: true });
		writeFileSync(
			join(root, "test", "fixtures", "omp-host", "package.json"),
			JSON.stringify({ private: true, dependencies: { "@oh-my-pi/pi-coding-agent": pin } }),
		);
		return root;
	};

	/** An executable script that prints `stdout` and exits `code`. */
	const script = (dir: string, name: string, stdout: string, code = 0): string => {
		const file = join(dir, name);
		writeFileSync(file, `#!/bin/sh\n${stdout === "" ? "" : `echo "${stdout}"\n`}exit ${code}\n`);
		chmodSync(file, 0o755);
		return file;
	};

	/** An executable that only exists to fill PATH, so `Bun.which` finds nothing else. */
	const binDir = (gitleaks: "ok" | "broken" | "absent"): string => {
		const dir = tempDir("fixtures-bin-");
		if (gitleaks === "ok") script(dir, "gitleaks", "8.28.0");
		else if (gitleaks === "broken") script(dir, "gitleaks", "boom", 2);
		return dir;
	};

	const envOf = (overrides: Record<string, string | undefined>): Record<string, string | undefined> => ({
		PATH: binDir("ok"),
		JABBU_OMP_EXECUTABLE: undefined,
		JABBU_GITLEAKS: undefined,
		...overrides,
	});

	describe("checkTestFixtures", () => {
		test("the pinned omp and a working gitleaks pass the check without touching the real tools", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			const gitleaks = script(binDir("absent"), "gitleaks", "8.28.0");
			await expect(
				checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp, JABBU_GITLEAKS: gitleaks })),
			).resolves.toEqual({ omp, version: "19.0.1", gitleaks });
		});

		test("the fixture pins omp to an exact version, so the check has one answer", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			const env = envOf({ JABBU_OMP_EXECUTABLE: omp });
			await expect(checkTestFixtures(fixtureRoot("^19.0.1"), env)).rejects.toThrow("정확한 버전");
			await expect(checkTestFixtures(fixtureRoot("19.x"), env)).rejects.toThrow("정확한 버전");
		});

		test("gitleaks on PATH counts when JABBU_GITLEAKS is unset", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			const path = binDir("ok");
			const report = await checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp, PATH: path }));
			expect(report.gitleaks).toBe(join(path, "gitleaks"));
		});

		test.each(["unset", "relative", "missing", "directory"])("an omp executable that is %s fails", async (kind) => {
			const dir = tempDir("fixtures-omp-");
			const executable =
				kind === "unset" ? undefined : kind === "relative" ? "omp" : kind === "missing" ? join(dir, "nope") : dir;
			await expect(checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: executable }))).rejects.toThrow();
		});

		test("checkTestFixtures: an omp of another version than the pinned one fails", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/18.0.0");
			await expect(checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp }))).rejects.toThrow(
				"픽스처 고정 19.0.1",
			);
		});

		test("an omp whose --version fails is refused", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "", 1);
			await expect(checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp }))).rejects.toThrow(
				"omp/<버전>",
			);
		});

		test("a missing gitleaks fails instead of letting the release export tests skip", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			await expect(
				checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp, PATH: binDir("absent") })),
			).rejects.toThrow("gitleaks를 찾지 못했습니다");
		});

		test("a gitleaks that does not run fails", async () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			await expect(
				checkTestFixtures(fixtureRoot(), envOf({ JABBU_OMP_EXECUTABLE: omp, PATH: binDir("broken") })),
			).rejects.toThrow("gitleaks가 실행되지 않습니다");
		});
	});

	describe("check-test-fixtures CLI", () => {
		const cli = (env: Record<string, string | undefined>) => {
			const p = Bun.spawnSync([process.execPath, join(REPO, "src", "dev", "check-test-fixtures.ts")], {
				cwd: REPO,
				env: { PATH: binDir("ok"), ...env },
				stdout: "pipe",
				stderr: "pipe",
			});
			return { code: p.exitCode, out: new TextDecoder().decode(p.stdout), err: new TextDecoder().decode(p.stderr) };
		};

		test.each(["omp", "gitleaks"])("the real CLI exits nonzero without an OK marker when %s is missing", (missing) => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			const env = missing === "omp" ? { PATH: binDir("ok") } : { PATH: binDir("absent"), JABBU_OMP_EXECUTABLE: omp };
			const result = cli(env);
			expect(result.code).toBe(1);
			expect(result.out).not.toContain("CI_FIXTURES_OK");
			expect(result.err).toContain("CI_FIXTURES_FAIL:");
		});

		test("the real CLI prints the OK marker and exits 0 when both tools are present", () => {
			// The real CLI reads the repo's own pin, which dependabot bumps: the stub reports whatever is pinned.
			const manifest = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "omp-host", "package.json"), "utf8"));
			const pin: string = manifest.dependencies["@oh-my-pi/pi-coding-agent"];
			const omp = script(tempDir("fixtures-omp-"), "omp", `omp/${pin}`);
			const result = cli({ JABBU_OMP_EXECUTABLE: omp });
			expect(result.code).toBe(0);
			expect(result.out).toContain(`CI_FIXTURES_OK omp=${pin} gitleaks=`);
			expect(result.err).toBe("");
		});
	});

	describe("checkOmpOnly (latest-omp job: no gitleaks, version from JABBU_OMP_EXPECT_VERSION)", () => {
		test("an omp equal to the expected version passes, even when it differs from the fixture pin and no gitleaks exists", () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.1.1");
			const env = envOf({ JABBU_OMP_EXECUTABLE: omp, JABBU_OMP_EXPECT_VERSION: "19.1.1", PATH: binDir("absent") });
			expect(checkOmpOnly(env)).toEqual({ omp, version: "19.1.1" });
		});

		test("checkOmpOnly: an omp of another version than the expected one fails", () => {
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
			const env = envOf({ JABBU_OMP_EXECUTABLE: omp, JABBU_OMP_EXPECT_VERSION: "19.1.1" });
			expect(() => checkOmpOnly(env)).toThrow("19.1.1");
		});

		test.each([undefined, "", "latest", "^19.1.1", "19.1"])(
			"expected version %p fails without falling back to the pin",
			(expected) => {
				const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.0.1");
				const env = envOf({ JABBU_OMP_EXECUTABLE: omp, JABBU_OMP_EXPECT_VERSION: expected });
				expect(() => checkOmpOnly(env)).toThrow("JABBU_OMP_EXPECT_VERSION");
			},
		);

		test("a missing omp executable fails", () => {
			expect(() => checkOmpOnly(envOf({ JABBU_OMP_EXPECT_VERSION: "19.1.1" }))).toThrow("JABBU_OMP_EXECUTABLE");
		});

		test("the CLI --omp-only exits 0 with an OK marker on a match and 1 on a mismatch or empty input", () => {
			const run = (env: Record<string, string | undefined>) => {
				const p = Bun.spawnSync([process.execPath, join(REPO, "src", "dev", "check-test-fixtures.ts"), "--omp-only"], {
					cwd: REPO,
					env: { PATH: binDir("absent"), ...env },
					stdout: "pipe",
					stderr: "pipe",
				});
				return { code: p.exitCode, out: new TextDecoder().decode(p.stdout), err: new TextDecoder().decode(p.stderr) };
			};
			const omp = script(tempDir("fixtures-omp-"), "omp", "omp/19.1.1");
			const ok = run({ JABBU_OMP_EXECUTABLE: omp, JABBU_OMP_EXPECT_VERSION: "19.1.1" });
			expect(ok.code).toBe(0);
			expect(ok.out).toContain("CI_FIXTURES_OK omp=19.1.1");
			for (const expected of ["19.0.0", ""]) {
				const bad = run({ JABBU_OMP_EXECUTABLE: omp, JABBU_OMP_EXPECT_VERSION: expected });
				expect(bad.code).toBe(1);
				expect(bad.out).not.toContain("CI_FIXTURES_OK");
				expect(bad.err).toContain("CI_FIXTURES_FAIL:");
			}
		});
	});
});
