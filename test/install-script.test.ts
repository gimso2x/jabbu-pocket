// install.sh: 로컬 bare 저장소와 가짜 bun으로 태그 선택·기존 폴더 거부·bun 호출 순서를 확인한다.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

	function run(f: Fixture, env: Record<string, string>): { code: number; out: string; err: string } {
		const r = Bun.spawnSync(["bash", SCRIPT], {
			env: { HOME: f.root, PATH: `${f.bin}:/usr/bin:/bin`, JABBU_REPO_URL: f.origin, ...env },
			stdout: "pipe",
			stderr: "pipe",
		});
		return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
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

	test("a missing tag fails without installing dependencies", () => {
		const f = fixture();
		const r = run(f, { JABBU_DIR: join(f.root, "x"), JABBU_TAG: "v9.9.9" });
		expect(r.code).toBe(1);
		expect(r.err).toContain("v9.9.9");
		expect(existsSync(f.log)).toBe(false);
	});
});
