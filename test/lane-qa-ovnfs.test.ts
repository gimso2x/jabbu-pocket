import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanQaWorktrees,
	createOvnfsRunner,
	createQaCopy,
	defaultOvnfsBin,
	OVNFS_MARKER_SUFFIX,
	type OvnfsRunner,
	removeQaCopy,
	resolveOvnfsRunner,
} from "../src/lanes/qa-copy";
import { defaultGit, type GitResult, type GitRunner } from "../src/lanes/verify";
import type { Logger } from "../src/log";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

// QA 사본은 ovnfs 체크아웃으로 뜨고, ovnfs가 없거나 실패하면 detached 워크트리로 되돌아간다. 체크아웃 이름은
// `<사본>.ovnfs` 마커에 남아 정리 때 그대로 다시 쓰이며, 마커가 있으면 git은 건드리지 않는다.

/** QA가 실제로 만드는 체크아웃 이름: `qa-<줄기>-<8 hex>`, 전부 소문자. */
const COPY_NAME = /^qa-[a-z0-9._-]+-[0-9a-f]{8}$/;

let scratch: string;
let repos: string[];
/** 실제 ovnfs가 만든 체크아웃: 테스트가 정리를 놓쳐도 ~/checkouts에 남기지 않는 안전망. */
let leftovers: Array<{ bin: string; name: string }>;

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "jabbu-qa-ovnfs-"));
	repos = [];
	leftovers = [];
});

afterEach(async () => {
	for (const entry of leftovers) {
		try {
			await createOvnfsRunner(entry.bin)(["rm", entry.name, "--force"]);
		} catch {
			// catch-ok: 안전망일 뿐이라 정리 실패로 테스트 결과를 바꾸지 않는다
		}
	}
	leftovers = [];
	for (const repo of repos) removeRepoAndWorktrees(repo);
	rmSync(scratch, { recursive: true, force: true });
});

/** `warn`만 모으는 로거: 어떤 이벤트가 기록됐는지 본다. */
function warnLog(): { log: Pick<Logger, "warn">; events: string[] } {
	const events: string[] = [];
	return { log: { warn: (event: string) => void events.push(event) }, events };
}

interface OvnfCopy {
	copy: string;
	checkout: string;
	calls: string[][];
	ovnfs: OvnfsRunner;
}

/** ovnfs 성공 경로로 사본 하나를 만든다: 체크아웃은 스크래치 안의 실제 디렉터리다. */
async function makeOvnfsCopy(repo: string, sha: string, label: string): Promise<OvnfCopy> {
	const checkout = realpathSync(mkdtempSync(join(scratch, `checkout-${label}-`)));
	const calls: string[][] = [];
	const ovnfs: OvnfsRunner = async (args) => {
		calls.push(args);
		return { code: 0, stdout: `${checkout}\n`, stderr: "" };
	};
	const copy = join(scratch, `copy-${label}`);
	const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log: warnLog().log });
	expect(result).toEqual({ ok: true, via: "ovnfs" });
	return { copy, checkout, calls, ovnfs };
}

describe("QA 사본: ovnfs 체크아웃", () => {
	test("성공하면 체크아웃을 가리키는 심링크와 0600 마커를 남긴다", async () => {
		const repo = makeRepo(repos);
		const sha = git(repo, "rev-parse", "HEAD");
		const { copy, checkout, calls } = await makeOvnfsCopy(repo, sha, "ok");

		expect(calls).toHaveLength(1);
		const argv = calls[0] ?? [];
		expect(argv.slice(0, 4)).toEqual(["new", "--rev", sha, "--name"]);
		expect(argv[5]).toBe(repo);
		const name = argv[4] ?? "";
		expect(name).toMatch(COPY_NAME);
		expect(name).toBe(name.toLowerCase());

		const marker = `${copy}${OVNFS_MARKER_SUFFIX}`;
		expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ name, path: checkout });
		expect(statSync(marker).mode & 0o777).toBe(0o600);
		expect(lstatSync(copy).isSymbolicLink()).toBeTrue();
		expect(realpathSync(copy)).toBe(checkout);
	});

	test("정리하면 마커 이름으로 ovnfs에 rm을 한 번 보내고 git은 부르지 않는다", async () => {
		const repo = makeRepo(repos);
		const sha = git(repo, "rev-parse", "HEAD");
		const { copy, calls, ovnfs } = await makeOvnfsCopy(repo, sha, "remove");
		const name = calls[0]?.[4] ?? "";
		const gitCalls: string[][] = [];
		const gitStub: GitRunner = async (args) => {
			gitCalls.push(args);
			return { code: 0, stdout: "", stderr: "" };
		};

		await removeQaCopy(copy, gitStub, warnLog().log, ovnfs);

		expect(calls.filter((args) => args[0] === "rm")).toEqual([["rm", name, "--force"]]);
		expect(existsSync(copy)).toBeFalse();
		expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
		expect(gitCalls).toHaveLength(0);
	});

	const failures: Array<[string, OvnfsRunner]> = [
		["0이 아닌 코드로 끝난다", async (): Promise<GitResult> => ({ code: 1, stdout: "", stderr: "fuse: no mount" })],
		[
			"실행 자체가 예외로 끝난다",
			async (): Promise<GitResult> => {
				throw new Error("ovnfs missing");
			},
		],
	];
	for (const [label, fail] of failures) {
		test(`ovnfs가 ${label}: worktree로 되돌아가고 흔적을 남기지 않는다`, async () => {
			const repo = makeRepo(repos);
			const sha = git(repo, "rev-parse", "HEAD");
			const calls: string[][] = [];
			const ovnfs: OvnfsRunner = async (args) => {
				calls.push(args);
				return fail(args);
			};
			const copy = join(scratch, "copy-fallback");
			const { log, events } = warnLog();

			const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log });

			expect(result).toEqual({ ok: true, via: "worktree" });
			expect(statSync(copy).isDirectory()).toBeTrue();
			expect(git(copy, "rev-parse", "HEAD")).toBe(sha);
			expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
			expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
			expect(calls).toContainEqual(["rm", calls[0]?.[4] ?? "", "--force"]);
			expect(events).toContain("lane_qa_ovnfs_fallback");
		});
	}
});

describe("QA 사본: 작업 디렉터리 청소", () => {
	test("마커 있는 사본·끊긴 심링크·평범한 worktree를 모두 지운다", async () => {
		const repo = makeRepo(repos);
		const sha = git(repo, "rev-parse", "HEAD");
		const dir = join(scratch, "worktrees");
		mkdirSync(dir);
		const checkout = mkdtempSync(join(scratch, "checkout-a-"));
		const gone = join(scratch, "checkout-gone");
		symlinkSync(checkout, join(dir, "a-copy"));
		symlinkSync(gone, join(dir, "b-copy"));
		writeFileSync(
			join(dir, `a-copy${OVNFS_MARKER_SUFFIX}`),
			`${JSON.stringify({ name: "qa-alpha-0123abcd", path: checkout })}\n`,
		);
		writeFileSync(
			join(dir, `b-copy${OVNFS_MARKER_SUFFIX}`),
			`${JSON.stringify({ name: "qa-beta-deadbeef", path: gone })}\n`,
		);
		git(repo, "worktree", "add", "--detach", join(dir, "c-copy"), sha);
		const calls: string[][] = [];
		const ovnfs: OvnfsRunner = async (args) => {
			calls.push(args);
			return { code: 0, stdout: "", stderr: "" };
		};
		const { log, events } = warnLog();

		await cleanQaWorktrees(dir, defaultGit, log, ovnfs);

		expect(readdirSync(dir)).toEqual([]);
		expect(calls.map((args) => args[1]).sort()).toEqual(["qa-alpha-0123abcd", "qa-beta-deadbeef"]);
		expect(events).not.toContain("lane_qa_worktrees_unreadable");
	});
});

describe("QA 사본: ovnfs 실행기 선택", () => {
	test("false·직접 준 실행기·직접 준 git 순서로 우선한다", () => {
		const mine: OvnfsRunner = async () => ({ code: 0, stdout: "", stderr: "" });
		const customGit: GitRunner = async () => ({ code: 0, stdout: "", stderr: "" });

		expect(resolveOvnfsRunner({ ovnfs: false })).toBeUndefined();
		expect(resolveOvnfsRunner({ ovnfs: mine })).toBe(mine);
		expect(resolveOvnfsRunner({ git: customGit })).toBeUndefined();
		// 설치 여부는 호스트마다 다르다: 이 호스트의 탐지 결과와 같은지만 본다.
		expect(typeof resolveOvnfsRunner({})).toBe(defaultOvnfsBin() === undefined ? "undefined" : "function");
	});
});

const bin = defaultOvnfsBin();
test.skipIf(bin === undefined)("실제 ovnfs: 체크아웃이 sha를 가리키고 정리 뒤 흔적이 없다", async () => {
	if (bin === undefined) return;
	const repo = makeRepo(repos);
	const sha = git(repo, "rev-parse", "HEAD");
	const copy = join(scratch, "copy-real");
	const real = createOvnfsRunner(bin);
	const calls: string[][] = [];
	const ovnfs: OvnfsRunner = async (args) => {
		calls.push(args);
		return real(args);
	};
	const { log } = warnLog();

	const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log });

	expect(result).toEqual({ ok: true, via: "ovnfs" });
	expect(git(copy, "rev-parse", "HEAD")).toBe(sha);
	const name = calls[0]?.[4];
	if (name !== undefined) leftovers.push({ bin, name });
	await removeQaCopy(copy, defaultGit, log, ovnfs);
	expect(existsSync(copy)).toBeFalse();
	expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
});
