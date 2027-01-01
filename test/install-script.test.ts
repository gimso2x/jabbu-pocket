import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "./helpers/git-fixtures";

// install.sh: 로컬 bare 저장소와 가짜 bun으로 태그 선택·기존 폴더 거부·bun 호출 순서를 확인한다.
describe("install-script", () => {
	const SCRIPT = resolve(import.meta.dir, "..", "install.sh");

	function git(cwd: string, ...args: string[]): string {
		const r = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
		if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
		return r.stdout.toString().trim();
	}

	interface Fixture {
		root: string;
		origin: string;
		bin: string;
		log: string;
		sha: (tag: string) => string;
	}

	describe("install.sh", () => {
		const dirs: string[] = [];
		afterEach(() => {
			while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
		});

		/** A bare origin with tags v0.1.0, v0.2.0, v0.3.0-rc.1 (newest) and a fake `bun` that logs its argv. */
		function fixture(): Fixture {
			const root = mkdtempSync(join(tmpdir(), "jabbu-install-"));
			dirs.push(root);
			const work = join(root, "work");
			mkdirSync(work);
			git(work, "init", "-q", "-b", "main");
			git(work, "config", "user.email", "t@example.com");
			git(work, "config", "user.name", "t");
			for (const tag of ["v0.1.0", "v0.2.0", "v0.3.0-rc.1"]) {
				writeFileSync(join(work, "version"), tag);
				git(work, "add", "version");
				git(work, "commit", "-q", "-m", tag);
				git(work, "tag", "-a", tag, "-m", tag);
			}
			writeFileSync(join(work, "version"), "unreleased");
			git(work, "commit", "-q", "-am", "unreleased");
			const origin = join(root, "origin.git");
			git(root, "clone", "-q", "--bare", work, origin);
			const bin = join(root, "bin");
			mkdirSync(bin);
			const log = join(root, "bun.log");
			writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$*" >> '${log}'\n`);
			chmodSync(join(bin, "bun"), 0o755);
			return { root, origin, bin, log, sha: (tag) => git(work, "rev-parse", `${tag}^{commit}`) };
		}

		/** `JABBU_MEMORY_EMBEDDING` defaults to `off`: a run from a terminal must not stop at the y/N question. */
		function run(f: Fixture, env: Record<string, string>, cwd?: string): { code: number; out: string; err: string } {
			const r = Bun.spawnSync(["bash", SCRIPT], {
				...(cwd === undefined ? {} : { cwd }),
				env: {
					HOME: f.root,
					PATH: `${f.bin}:/usr/bin:/bin`,
					JABBU_REPO_URL: f.origin,
					JABBU_MEMORY_EMBEDDING: "off",
					...env,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
		}

		test("installs the newest stable tag (no pre-release) on main, then bun install and bun link", () => {
			const f = fixture();
			const r = run(f, {});
			expect(r.code).toBe(0);
			const dir = join(f.root, "opt", "jabbu");
			expect(git(dir, "rev-parse", "HEAD")).toBe(f.sha("v0.2.0"));
			expect(git(dir, "branch", "--show-current")).toBe("main");
			expect(readFileSync(f.log, "utf8")).toBe("install --frozen-lockfile\nlink\n");
			expect(r.out).toContain("v0.2.0 설치 완료");
		});

		test("JABBU_TAG picks a given tag; JABBU_NO_LINK=1 skips bun link", () => {
			const f = fixture();
			const dir = join(f.root, "custom");
			const r = run(f, { JABBU_DIR: dir, JABBU_TAG: "v0.3.0-rc.1", JABBU_NO_LINK: "1" });
			expect(r.code).toBe(0);
			expect(git(dir, "rev-parse", "HEAD")).toBe(f.sha("v0.3.0-rc.1"));
			expect(readFileSync(f.log, "utf8")).toBe("install --frozen-lockfile\n");
		});

		test("an existing folder is left alone and points to jb update", () => {
			const f = fixture();
			const dir = join(f.root, "existing");
			mkdirSync(dir);
			writeFileSync(join(dir, "keep"), "x");
			const r = run(f, { JABBU_DIR: dir });
			expect(r.code).toBe(1);
			expect(r.err).toContain("jb update");
			expect(readFileSync(join(dir, "keep"), "utf8")).toBe("x");
			expect(existsSync(f.log)).toBe(false);
		});

		/** Replaces the fake `bun`: it logs its argv and exits 7 on the command that starts with `failing`. */
		function breakBun(f: Fixture, failing: string): void {
			writeFileSync(
				join(f.bin, "bun"),
				`#!/bin/sh\necho "$*" >> '${f.log}'\ncase "$*" in ${failing}*) exit 7;; esac\n`,
			);
		}

		test("a failed bun install removes the folder this run made, so running it again installs", () => {
			const f = fixture();
			const dir = join(f.root, "opt", "jabbu");
			breakBun(f, "install");
			const failed = run(f, {});
			expect(failed.code).toBe(7);
			expect(existsSync(dir)).toBe(false);
			breakBun(f, "never");
			expect(run(f, {}).code).toBe(0);
			expect(git(dir, "rev-parse", "HEAD")).toBe(f.sha("v0.2.0"));
		});

		test("a missing release tag removes the folder too, a relative JABBU_DIR included", () => {
			const f = fixture();
			const r = run(f, { JABBU_DIR: "rel/jabbu", JABBU_TAG: "v9.9.9" }, f.root);
			expect(r.code).toBe(1);
			expect(r.err).toContain("v9.9.9");
			expect(existsSync(join(f.root, "rel", "jabbu"))).toBe(false);
		});

		test("a failure never removes what was there before; one after bun install keeps the install", () => {
			const f = fixture();
			const existing = join(f.root, "existing");
			mkdirSync(existing);
			writeFileSync(join(existing, "keep"), "x");
			const link = join(f.root, "dangling");
			symlinkSync(join(f.root, "nowhere"), link);
			breakBun(f, "install");
			expect(run(f, { JABBU_DIR: existing }).code).toBe(1);
			expect(readFileSync(join(existing, "keep"), "utf8")).toBe("x");
			expect(run(f, { JABBU_DIR: link }).code).toBe(1);
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			breakBun(f, "link");
			const dir = join(f.root, "linked");
			expect(run(f, { JABBU_DIR: dir }).code).toBe(7);
			expect(existsSync(join(dir, "version"))).toBe(true);
		});

		test("JABBU_MEMORY_EMBEDDING=local runs the embedding setup after the install; off skips it", () => {
			const f = fixture();
			writeFileSync(join(f.bin, "omp"), "#!/bin/sh\n");
			chmodSync(join(f.bin, "omp"), 0o755);
			const r = run(f, { JABBU_MEMORY_EMBEDDING: "local" });
			expect(r.code).toBe(0);
			expect(readFileSync(f.log, "utf8")).toBe(
				"install --frozen-lockfile\nlink\n--no-env-file --config=/dev/null src/main.ts omp embedding setup --local\n",
			);
			const url = run(f, {
				JABBU_DIR: join(f.root, "u"),
				JABBU_MEMORY_EMBEDDING: "http://127.0.0.1:8318/v1",
				JABBU_MEMORY_EMBEDDING_KEY_FILE: "/k",
			});
			expect(url.code).toBe(0);
			expect(readFileSync(f.log, "utf8")).toEndWith(
				"--no-env-file --config=/dev/null src/main.ts omp embedding setup --url http://127.0.0.1:8318/v1 --key-file /k\n",
			);
			const off = run(f, { JABBU_DIR: join(f.root, "o") });
			expect(off.out).toContain("메모리 임베딩: 건너뜀");
		});

		test("an unknown JABBU_MEMORY_EMBEDDING fails before cloning; a failed setup names the retry command", () => {
			const f = fixture();
			const bad = run(f, { JABBU_MEMORY_EMBEDDING: "yes" });
			expect(bad.code).toBe(1);
			expect(bad.err).toContain("JABBU_MEMORY_EMBEDDING=yes");
			expect(existsSync(join(f.root, "opt"))).toBe(false);
			writeFileSync(join(f.bin, "omp"), "#!/bin/sh\n");
			chmodSync(join(f.bin, "omp"), 0o755);
			writeFileSync(
				join(f.bin, "bun"),
				`#!/bin/sh\necho "$*" >> '${f.log}'\ncase "$*" in *embedding*) exit 1;; esac\n`,
			);
			const failed = run(f, { JABBU_MEMORY_EMBEDDING: "local" });
			expect(failed.code).toBe(1);
			expect(failed.out).toContain("설치 완료");
			expect(failed.err).toContain("jb omp embedding setup --local");
		});

		test("a bun installed this shell (~/.bun/bin, not yet on PATH) is used; no bun lists what to install", () => {
			const f = fixture();
			mkdirSync(join(f.root, ".bun", "bin"), { recursive: true });
			const bun = join(f.root, ".bun", "bin", "bun");
			writeFileSync(bun, `#!/bin/sh\necho "$*" >> '${f.log}'\n`);
			chmodSync(bun, 0o755);
			writeFileSync(join(f.root, ".bun", "bin", "jb"), "#!/bin/sh\n");
			chmodSync(join(f.root, ".bun", "bin", "jb"), 0o755);
			const r = run(f, { PATH: "/usr/bin:/bin" });
			expect(r.code).toBe(0);
			expect(readFileSync(f.log, "utf8")).toBe("install --frozen-lockfile\nlink\n");
			// The caller's shell still lacks ~/.bun/bin even though the script found bun (and jb) there.
			expect(r.out).toContain("주의: jb가 PATH에 없습니다");
			const onPath = run(f, { JABBU_DIR: join(f.root, "p"), PATH: `${join(f.root, ".bun", "bin")}:/usr/bin:/bin` });
			expect(onPath.code).toBe(0);
			expect(onPath.out).not.toContain("주의: jb가 PATH에 없습니다");
			const g = fixture();
			const none = run(g, { PATH: "/usr/bin:/bin" });
			expect(none.code).toBe(1);
			expect(none.err).toContain("curl -fsSL https://bun.sh/install | bash");
			expect(existsSync(join(g.root, "opt"))).toBe(false);
		});

		test("a missing tag fails without installing dependencies", () => {
			const f = fixture();
			const r = run(f, { JABBU_DIR: join(f.root, "x"), JABBU_TAG: "v9.9.9" });
			expect(r.code).toBe(1);
			expect(r.err).toContain("v9.9.9");
			expect(existsSync(f.log)).toBe(false);
		});
	});
});

// A `bin` entry that git does not track as executable makes `bun link`/`npm i -g` install a command the shell cannot
// run, and nothing else in the suite would notice: the file is there and its content is fine.
describe("bin-mode", () => {
	const REPO_ROOT = join(import.meta.dir, "..");

	/** `package.json` of this repository as parsed JSON (the real one, not a fixture). */
	const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
		bin?: Record<string, string>;
		scripts?: Record<string, string>;
	};

	/**
	 * The mode git records for `path` (`100755`, `100644`, …). The release install check runs the suite in an exported
	 * copy that is not a checkout of this history (no `.git`, or a fresh empty one), so there the file's own executable
	 * bit stands in: the export copies files with their modes.
	 */
	function trackedMode(path: string): string {
		const entry = existsSync(join(REPO_ROOT, ".git")) ? git(REPO_ROOT, "ls-files", "-s", "--", path) : "";
		const mode = /^(\d{6}) /.exec(entry)?.[1];
		if (mode !== undefined) return mode;
		return (statSync(join(REPO_ROOT, path)).mode & 0o111) === 0 ? "100644" : "100755";
	}

	describe("every command this repository installs can be run", () => {
		// The `bin` map plus the runner the test script itself uses: a shell script git does not mark executable fails with
		// "Permission denied" on a fresh checkout, however right its content is.
		const executables = [...Object.values(pkg.bin ?? {}), "scripts/heavy-run"];

		for (const path of executables) {
			test(`${path} is tracked as executable`, () => {
				expect(trackedMode(path)).toBe("100755");
			});
		}

		test("package.json names src/main.ts as the bin of jabbu-pocket and its short name jb", () => {
			expect(pkg.bin).toEqual({ "jabbu-pocket": "src/main.ts", jb: "src/main.ts" });
		});
	});
});
