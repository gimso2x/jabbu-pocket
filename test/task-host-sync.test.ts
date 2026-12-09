import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { keptIgnoredNote, removeRemoteWorktree, syncRemoteBase } from "../src/tasks/host-sync";

/** The remote side of a call: ssh's argv minus `ssh -o … -o … -- <target>` and the trailing `2>&1`, quotes taken off. */
const remoteWords = (cmd: string[]): string[] =>
	cmd.slice(7, -1).map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));

type Reply = Partial<RunProcessResult>;
type Script = (words: string[]) => Reply | undefined;

/** A fake ssh: every call is recorded (target and remote words); `script` answers by the remote words, else exit 0 with no output. */
function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
	const calls: { target: string; words: string[] }[] = [];
	const run: ProcessRunner = async (cmd) => {
		expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
		expect(cmd.at(-1)).toBe("2>&1");
		const words = remoteWords(cmd);
		calls.push({ target: cmd[6] as string, words });
		return { code: 0, stdout: "", timedOut: false, ...script(words) };
	};
	return { run, calls };
}

const has = (words: string[], ...needle: string[]) => needle.every((word) => words.includes(word));

const REMOVE = {
	repo: "/home/u/work/app",
	worktree: "/home/u/work/app-wt/T-20261124-13",
	branch: "task/T-20261124-13",
};

describe("removeRemoteWorktree", () => {
	test("성공: 두 명령을 인용해 원격에서 돌리고 undefined", async () => {
		const { run, calls } = fake(() => undefined);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
		expect(calls.map((call) => call.words)).toEqual([
			["git", "-C", REMOVE.worktree, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"],
			["git", "-C", REMOVE.repo, "worktree", "remove", "--force", REMOVE.worktree],
			["git", "-C", REMOVE.repo, "branch", "-D", REMOVE.branch],
		]);
		expect(calls.every((call) => call.target === "wsl")).toBe(true);
	});

	test("이미 없음은 성공이다(worktree·branch 둘 다)", async () => {
		const { run } = fake((words) =>
			has(words, "ls-files")
				? { code: 128, stdout: `fatal: cannot change to '${REMOVE.worktree}': No such file or directory` }
				: has(words, "worktree")
					? { code: 128, stdout: `fatal: '${REMOVE.worktree}' is not a working tree` }
					: { code: 1, stdout: `error: branch '${REMOVE.branch}' not found.` },
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
	});

	test("다시 못 만드는 무시 파일이 있으면 지우지 않고 그 목록을 돌려준다", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files") ? { stdout: "node_modules/\n.env\ndata/local.db\nsrc/x.pyc\n" } : undefined,
		);
		const left = await removeRemoteWorktree(run, "wsl", REMOVE);
		expect(left).toContain("git이 무시하는 파일 2건(.env; data/local.db)");
		expect(calls).toHaveLength(1);
	});

	test("다시 만들어지는 무시 파일뿐이면 그대로 지운다", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files") ? { stdout: "node_modules/\npkg/dist/\n__pycache__/\n" } : undefined,
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
		expect(calls).toHaveLength(3);
	});

	test("무시 파일을 못 읽으면(ls-files 실패) 지우지 않는다", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files") ? { code: 128, stdout: "fatal: not a git repository" } : undefined,
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git ls-files 실패");
		expect(calls).toHaveLength(1);
	});

	test("원격에 git이 없으면(command not found) 이미 없음이 아니라 실패다", async () => {
		const { run, calls } = fake(() => ({ code: 127, stdout: "bash: line 1: git: command not found" }));
		const left = await removeRemoteWorktree(run, "wsl", REMOVE);
		expect(left).toContain("git ls-files 실패");
		expect(left).toContain("command not found");
		expect(calls).toHaveLength(1);
	});

	test("ls-files가 worktree가 남은 채 'No such file'로 실패해도 무시 파일을 못 본 채 지우지 않는다", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files")
				? { code: 128, stdout: "fatal: index file open failed: No such file or directory" }
				: undefined,
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git ls-files 실패");
		expect(calls).toHaveLength(1);
	});

	test("git이 없어 worktree·branch 명령이 127이면 지웠다고 하지 않는다", async () => {
		const { run } = fake((words) =>
			has(words, "ls-files") ? undefined : { code: 127, stdout: "bash: line 1: git: command not found" },
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("worktree 제거 실패");
	});

	test("실패한 첫 줄을 돌려주되 두 번째 명령도 돌린다", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files")
				? undefined
				: has(words, "worktree")
					? { code: 128, stdout: "hint: nothing\nfatal: cannot remove a locked working tree" }
					: { code: 1, stdout: "error: cannot delete branch used by worktree" },
		);
		const left = await removeRemoteWorktree(run, "wsl", REMOVE);
		expect(left).toContain("worktree 제거 실패");
		expect(left).toContain("cannot remove a locked working tree");
		expect(left).not.toContain("branch -D");
		expect(calls).toHaveLength(3);
	});

	test("ssh 255는 오류 문자열이고 다음 명령은 돌리지 않는다", async () => {
		const { run, calls } = fake(() => ({ code: 255, stderr: "ssh: connect to host wsl port 22: Connection refused" }));
		const left = await removeRemoteWorktree(run, "wsl", REMOVE);
		expect(left).toContain("원격 호스트에 닿지 못함");
		expect(calls).toHaveLength(1);
	});

	test("타임아웃도 닿지 못함이다", async () => {
		const { run } = fake(() => ({ code: null, timedOut: true }));
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("원격 호스트에 닿지 못함");
	});

	test("위험한 경로·브랜치는 아무것도 돌리지 않고 거절한다", async () => {
		for (const bad of [
			{ ...REMOVE, repo: "/home/u/work/app; rm -rf /" },
			{ ...REMOVE, worktree: "relative/path" },
			{ ...REMOVE, branch: "task/../main" },
			{ ...REMOVE, branch: "-D" },
			{ ...REMOVE, branch: "task/$(id)" },
		]) {
			const { run, calls } = fake(() => undefined);
			expect(await removeRemoteWorktree(run, "wsl", bad)).toContain("거절");
			expect(calls).toHaveLength(0);
		}
	});
});

const SYNC = {
	host: "wsl",
	repo: "/home/u/work/app",
	baseBranch: "main",
	remote: "origin",
	expectedSlug: "acme/widgets",
};
const URL = "https://github.com/acme/widgets.git";
const CHECKOUT = "/home/u/work/app";
const LIST = `worktree ${CHECKOUT}\nHEAD abc\nbranch refs/heads/main\n\nworktree /home/u/work/app-wt/x\nHEAD def\nbranch refs/heads/task/T-20261124-13\n`;

/** The remote repository as a script: remote URL, worktree list, status and the refs `rev-parse` answers. */
function repo(over: {
	url?: string;
	list?: string;
	dirty?: string;
	refs?: Record<string, string>;
	ancestor?: number;
}): Script {
	return (words) => {
		const sub = words[3];
		if (sub === "remote") return { stdout: `${over.url ?? URL}\n` };
		if (sub === "worktree") return { stdout: over.list ?? LIST };
		if (sub === "status") return { stdout: over.dirty ?? "" };
		if (sub === "rev-parse") {
			const ref = String(words.at(-1)).replace("^{commit}", "");
			const sha = over.refs?.[ref];
			return sha === undefined ? { code: 1 } : { stdout: `${sha}\n` };
		}
		if (sub === "merge-base") return { code: over.ancestor ?? 0 };
		return undefined;
	};
}

const kinds = (calls: { words: string[] }[]) => calls.map((call) => call.words[3]);

describe("syncRemoteBase", () => {
	test("base가 체크아웃돼 있고 깨끗하면 fetch 뒤 merge --ff-only", async () => {
		const { run, calls } = fake(repo({}));
		expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
		const words = calls.map((call) => call.words);
		expect(words).toContainEqual(["git", "-C", SYNC.repo, "fetch", "origin", "main"]);
		expect(words.at(-1)).toEqual(["git", "-C", CHECKOUT, "merge", "--ff-only", "origin/main"]);
		expect(words.findIndex((entry) => entry.includes("fetch"))).toBeLessThan(words.length - 1);
	});

	test("체크아웃이 더러우면 merged-not-synced 메모만 남기고 merge는 부르지 않는다", async () => {
		const { run, calls } = fake(repo({ dirty: " M a.txt\n?? b.txt\n" }));
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toBe(`merged-not-synced: 원격 wsl ${SYNC.repo} 갱신 필요 — ${CHECKOUT}에 미커밋 변경 2건`);
		expect(calls.some((call) => call.words.includes("merge"))).toBe(false);
	});

	test("base가 체크아웃이 아니면 update-ref(옛 값 보호)로 옮긴다", async () => {
		const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
		const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
		const { run, calls } = fake(repo({ list, refs }));
		expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
		expect(calls.at(-1)?.words).toEqual([
			"git",
			"-C",
			SYNC.repo,
			"update-ref",
			"refs/heads/main",
			"b".repeat(40),
			"a".repeat(40),
		]);
		expect(kinds(calls)).not.toContain("merge");
	});

	test("이미 같은 sha면 아무것도 옮기지 않는다(멱등)", async () => {
		const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
		const refs = { "refs/heads/main": "c".repeat(40), "refs/remotes/origin/main": "c".repeat(40) };
		const { run, calls } = fake(repo({ list, refs }));
		expect(await syncRemoteBase(run, "wsl", SYNC)).toBeUndefined();
		expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
	});

	test("로컬 base가 원격 추적의 조상이 아니면 옮기지 않고 메모", async () => {
		const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
		const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
		const { run, calls } = fake(repo({ list, refs, ancestor: 1 }));
		expect(await syncRemoteBase(run, "wsl", SYNC)).toContain("조상이 아님");
		expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
	});

	test("원격 origin이 다른 저장소면 fetch도 ff도 하지 않고 메모", async () => {
		const { run, calls } = fake(repo({ url: "git@github.com:other/thing.git" }));
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("merged-not-synced: 원격 wsl");
		expect(note).toContain("other/thing");
		expect(calls).toHaveLength(1);
	});

	test("ssh가 안 되면 메모에 이유가 들어간다", async () => {
		const { run } = fake(() => ({ code: 255, stderr: "ssh: Could not resolve hostname wsl" }));
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("merged-not-synced");
		expect(note).toContain("원격 호스트에 닿지 못함");
	});

	test("호스트가 rev-parse 도중에 끊기면 synced라고 하지 않고 메모를 남긴다 (r38 F6)", async () => {
		const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
		const script: Script = (words) =>
			words[3] === "rev-parse" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({ list })(words);
		const { run, calls } = fake(script);
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("merged-not-synced");
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(calls.some((call) => call.words.includes("update-ref"))).toBe(false);
	});

	test("호스트가 worktree list 도중에 끊기면 메모를 남긴다 (r38 F6)", async () => {
		const script: Script = (words) =>
			words[3] === "worktree" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({})(words);
		const { run, calls } = fake(script);
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(calls.some((call) => call.words.includes("merge"))).toBe(false);
	});

	test("호스트가 merge --ff-only 도중에 끊기면 실패 메모를 남긴다 (r38 F6)", async () => {
		const script: Script = (words) =>
			words[3] === "merge" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({})(words);
		const { run } = fake(script);
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("merged-not-synced");
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(note).not.toContain("merge --ff-only 실패");
	});

	test("호스트가 update-ref 도중에 끊기면 메모를 남긴다 (r38 F6)", async () => {
		const list = "worktree /home/u/work/app\nHEAD abc\nbranch refs/heads/develop\n";
		const refs = { "refs/heads/main": "a".repeat(40), "refs/remotes/origin/main": "b".repeat(40) };
		const script: Script = (words) =>
			words[3] === "update-ref" ? { code: 255, stderr: "ssh: Connection reset by peer" } : repo({ list, refs })(words);
		const { run, calls } = fake(script);
		const note = await syncRemoteBase(run, "wsl", SYNC);
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(calls.at(-1)?.words).toContain("update-ref");
	});

	test("위험 문자는 아무것도 돌리지 않고 거절한다", async () => {
		const bad = [
			{ ...SYNC, baseBranch: "main; rm -rf /" },
			{ ...SYNC, baseBranch: "main branch" },
			{ ...SYNC, baseBranch: "ma$(id)" },
			{ ...SYNC, baseBranch: "a..b" },
			{ ...SYNC, baseBranch: "a//b" },
			{ ...SYNC, baseBranch: "main/" },
			{ ...SYNC, baseBranch: "-x" },
			{ ...SYNC, remote: "origin;id" },
			{ ...SYNC, remote: "-u" },
			{ ...SYNC, repo: "/home/u/app && id" },
			{ ...SYNC, repo: "/home/../etc" },
		];
		for (const input of bad) {
			const { run, calls } = fake(repo({}));
			expect(await syncRemoteBase(run, "wsl", input)).toContain("거절");
			expect(calls).toHaveLength(0);
		}
	});

	test("모든 원격 인자는 한 단어씩 따로 인용되어 나간다", async () => {
		const seen: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			seen.push(cmd.slice(7, -1));
			return { code: 0, stdout: `${URL}\n`, timedOut: false };
		};
		await syncRemoteBase(run, "me@host", { ...SYNC, baseBranch: "release/1.0" });
		expect(seen.length).toBeGreaterThan(0);
		for (const words of seen) for (const word of words) expect(word).toMatch(/^'.*'$/);
		expect(seen[0]).toEqual(["'git'", "'-C'", `'${SYNC.repo}'`, "'remote'", "'get-url'", "'origin'"]);
	});
});

describe("keptIgnoredNote: harness state is not worth keeping", () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	});
	const git = async (args: string[]) => {
		const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		return { code: await proc.exited, stdout, stderr };
	};
	/** A real repository whose ignore rules cover the harness state, with `files` written (all ignored). */
	async function worktree(files: string[]): Promise<string> {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-kept-"));
		roots.push(dir);
		await git(["-C", dir, "init", "-q"]);
		writeFileSync(
			join(dir, ".gitignore"),
			"/doc/boulder.json\n/doc/ulw-execute/\n/doc/super-run/\n.env\nPROGRESS.md\ndoc/notes.md\nsub/doc/boulder.json\n",
		);
		for (const file of files) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), "x\n");
		}
		return dir;
	}
	const HARNESS = ["doc/boulder.json", "doc/ulw-execute/a/state.json", "doc/super-run/run.json"];

	test("only harness state (the listing carries a `doc/` line): nothing is kept", async () => {
		const dir = await worktree(HARNESS);
		expect(
			(await git(["-C", dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"])).stdout,
		).toContain("doc/");
		expect(await keptIgnoredNote(git, dir)).toBeUndefined();
	});

	for (const other of ["doc/notes.md", ".env", "PROGRESS.md", "sub/doc/boulder.json"]) {
		test(`harness state beside ${other}: the reason names ${other} only`, async () => {
			const dir = await worktree([...HARNESS, other]);
			const note = await keptIgnoredNote(git, dir);
			expect(note).toContain("git이 무시하는 파일 ");
			expect(note).toContain(other);
			expect(note?.replace(other, "")).not.toMatch(/[(; ]doc\/[;)]|ulw-execute|super-run/);
		});
	}

	test("a remote listing of harness paths only does not block the cleanup", async () => {
		const { run, calls } = fake((words) =>
			has(words, "ls-files") && has(words, "--directory")
				? { stdout: "doc/\ndoc/boulder.json\ndoc/ulw-execute/\n" }
				: has(words, "ls-files")
					? { stdout: "doc/boulder.json\ndoc/ulw-execute/a.json\n" }
					: undefined,
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toBeUndefined();
		expect(calls.map((call) => call.words.at(-1))).toContain("doc/");
		expect(calls.some((call) => has(call.words, "branch"))).toBe(true);
	});

	test("a remote `doc/` holding another ignored file keeps it", async () => {
		const { run } = fake((words) =>
			has(words, "ls-files") && has(words, "--directory")
				? { stdout: "doc/\n" }
				: has(words, "ls-files")
					? { stdout: "doc/boulder.json\ndoc/notes.md\n" }
					: undefined,
		);
		expect(await removeRemoteWorktree(run, "wsl", REMOVE)).toContain("git이 무시하는 파일 1건(doc/notes.md)");
	});
});
