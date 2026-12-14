import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { Logger } from "../log";
import { buildChildEnv } from "../omp/env";
import { defaultGit, type GitResult, type GitRunner } from "./verify";

/**
 * QA 사본: QA를 돌릴 클레임 커밋의 별도 복사본을 만들고 지우는 일만 모아 둔 곳이다. ovnfs가 있으면 CoW
 * 체크아웃(`ovnfs new --rev <sha> --name <이름> <저장소>`)을 떠서 사본 자리에는 그 체크아웃을 가리키는 심링크를,
 * 옆에는 `<사본>.ovnfs` 표지 파일(JSON: 체크아웃 이름과 경로)을 남긴다 — 지울 때 그 표지로 체크아웃을 함께
 * 치운다. ovnfs가 없거나 실패하면 지금까지처럼 `git worktree add --detach`로 만들고 `git worktree remove --force`
 * 로 지운다. 어느 쪽이든 사본의 HEAD는 영수증이 묶인 클레임 커밋 그대로이고(영수증 바인딩은 달라지지 않는다),
 * 만들기·지우기의 실패는 로그로 남기고 git 경로로 물러나거나 다음 정리에서 치운다.
 */

/** QA 사본을 떠 주는 도구의 실행기: `ovnfs <args>` 하나를 돌리고 그 출력을 돌려준다. */
export type OvnfsRunner = (args: string[]) => Promise<GitResult>;

/** ovnfs 체크아웃 사본 옆에 남기는 표지 파일의 접미사: `<사본>.ovnfs`. */
export const OVNFS_MARKER_SUFFIX = ".ovnfs";

/** 로그에 남기는 이유의 최대 길이. */
const REASON_MAX = 200;
/** 사본 생성 실패 이유로 쓰는 git stderr의 최대 길이. */
const GIT_REASON_MAX = 160;
/** 사본 이름에 붙이는 줄기의 최대 길이(ovnfs 이름 규칙 `a-z0-9._-`에 맞춘 짧은 조각). */
const STEM_MAX = 40;

/** ovnfs 실행 파일: PATH에서 먼저, 없으면 `~/.local/bin/ovnfs`(설치 스크립트가 두는 자리). */
export function defaultOvnfsBin(): string | undefined {
	const found = Bun.which("ovnfs");
	if (found !== null) return found;
	const local = join(homedir(), ".local/bin/ovnfs");
	return existsSync(local) ? local : undefined;
}

/** ovnfs 한 번: 출력을 모으다가 `timeoutMs`를 넘기면 자식을 죽이고 거절한다(사본은 남지 않는다). */
export function createOvnfsRunner(bin: string, timeoutMs = 30_000): OvnfsRunner {
	return async (args) => {
		let timer: Timer | undefined;
		try {
			const proc = Bun.spawn([bin, ...args], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				env: buildChildEnv({ LC_ALL: "C" }, process.env),
			});
			const out = proc.stdout.getReader();
			const err = proc.stderr.getReader();
			const timedOut = Promise.withResolvers<never>();
			timer = setTimeout(() => {
				proc.kill("SIGKILL");
				for (const reader of [out, err]) reader.cancel().catch(() => undefined);
				timedOut.reject(new Error(`ovnfs timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			const [stdout, stderr, code] = await Promise.race([
				Promise.all([readStream(out), readStream(err), proc.exited]),
				timedOut.promise,
			]);
			return { code, stdout, stderr };
		} finally {
			clearTimeout(timer);
		}
	};
}

/**
 * 이 실행이 쓸 ovnfs 실행기: `false`는 끔, 넘겨받은 실행기는 그대로, git 실행기를 직접 넣은 호출(테스트)은
 * 기존 git 경로 그대로, 나머지는 PATH의 ovnfs(없으면 undefined).
 */
export function resolveOvnfsRunner(deps: { ovnfs?: OvnfsRunner | false; git?: GitRunner }): OvnfsRunner | undefined {
	if (deps.ovnfs === false) return undefined;
	if (deps.ovnfs !== undefined) return deps.ovnfs;
	if (deps.git !== undefined && deps.git !== defaultGit) return undefined;
	const bin = defaultOvnfsBin();
	return bin === undefined ? undefined : createOvnfsRunner(bin);
}

export interface QaCopyInput {
	/** 클레임 커밋이 있는 저장소. */
	repo: string;
	/** 사본이 서 있어야 할 클레임 커밋. */
	sha: string;
	/** 사본 자리(디렉터리 또는 심링크). */
	copy: string;
	/** 레인의 워크트리: 사본에 의존성이 없을 때 그 `node_modules`를 빌려 쓴다. */
	worktree?: string;
	git: GitRunner;
	ovnfs?: OvnfsRunner;
	log?: Pick<Logger, "warn">;
}

export type QaCopyResult = { ok: true; via: "ovnfs" | "worktree" } | { ok: false; reason: string };

/** `copy`에 클레임 커밋의 사본을 뜬다: ovnfs 체크아웃(되면) 아니면 detached 워크트리. 실패는 이유로 돌려준다. */
export async function createQaCopy(input: QaCopyInput): Promise<QaCopyResult> {
	const { repo, sha, copy, git, ovnfs, log } = input;
	if (ovnfs === undefined) return addWorktree(repo, sha, copy, git);
	const name = checkoutName(copy);
	try {
		const made = await ovnfs(["new", "--rev", sha, "--name", name, repo]);
		const coPath = lastLine(made.stdout);
		if (made.code !== 0 || coPath === "") {
			const detail = made.stderr.trim();
			throw new Error(detail === "" ? `ovnfs exit ${made.code}` : detail);
		}
		writeMarker(copy, { name, path: coPath });
		symlinkSync(coPath, copy);
		// No install in the copy: the lane worktree's dependencies are linked when it has them.
		const modules = input.worktree === undefined ? undefined : join(input.worktree, "node_modules");
		if (modules !== undefined && existsSync(modules) && !existsSync(join(coPath, "node_modules"))) {
			symlinkSync(modules, join(coPath, "node_modules"));
		}
		return { ok: true, via: "ovnfs" };
	} catch (error) {
		log?.warn("lane_qa_ovnfs_fallback", { checkout: name, reason: String(error).slice(0, REASON_MAX) });
		await discardCheckout(copy, name, ovnfs);
		return addWorktree(repo, sha, copy, git);
	}
}

/**
 * 사본 하나를 지운다. ovnfs 사본이면(표지 파일이 있으면) 체크아웃과 심링크·표지를 함께 치우고, 아니면 지금까지의
 * git 워크트리 삭제(`worktree remove --force` → 디렉터리 → `worktree prune`) 그대로다. 실패는 로그로만 남긴다.
 */
export async function removeQaCopy(
	copy: string,
	git: GitRunner,
	log?: Pick<Logger, "warn">,
	ovnfs?: OvnfsRunner,
): Promise<void> {
	const markerFile = `${copy}${OVNFS_MARKER_SUFFIX}`;
	if (existsSync(markerFile)) {
		const name = readMarkerName(copy);
		if (name !== undefined && ovnfs !== undefined) {
			try {
				await ovnfs(["rm", name, "--force"]);
			} catch (error) {
				log?.warn("lane_qa_ovnfs_remove_failed", { copy, error: String(error).slice(0, REASON_MAX) });
			}
		}
		removeCopyPath(copy);
		rmSync(markerFile, { force: true });
		return;
	}
	const common = commonDirOf(copy);
	try {
		if (common !== undefined) await git(["--git-dir", common, "worktree", "remove", "--force", copy]);
		rmSync(copy, { force: true, recursive: true });
		if (common !== undefined) await git(["--git-dir", common, "worktree", "prune"]);
	} catch (error) {
		log?.warn("lane_qa_worktree_remove_failed", { worktree: copy, error: String(error).slice(0, REASON_MAX) });
	}
}

/**
 * `worktreesDir`에 남은 사본을 전부 지운다(정지·크래시로 끝난 QA의 흔적). 없는 디렉터리는 지울 것이 없고, 읽기
 * 실패는 로그로만 남긴다. 표지 파일은 그 사본과 함께 치워지므로 건너뛴다.
 */
export async function cleanQaWorktrees(
	worktreesDir: string,
	git: GitRunner = defaultGit,
	log?: Pick<Logger, "warn">,
	ovnfs?: OvnfsRunner,
): Promise<void> {
	let entries: string[];
	try {
		entries = readdirSync(worktreesDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			log?.warn("lane_qa_worktrees_unreadable", { dir: worktreesDir, error: String(error) });
		}
		return;
	}
	for (const entry of entries) {
		if (entry.endsWith(OVNFS_MARKER_SUFFIX)) continue;
		await removeQaCopy(join(worktreesDir, entry), git, log, ovnfs);
	}
}

/** detached 워크트리로 사본을 뜬다(ovnfs가 없거나 실패했을 때의 길). */
async function addWorktree(repo: string, sha: string, copy: string, git: GitRunner): Promise<QaCopyResult> {
	const added = await git(["-C", repo, "worktree", "add", "--detach", copy, sha]);
	if (added.code === 0) return { ok: true, via: "worktree" };
	const detail = added.stderr.trim();
	return { ok: false, reason: detail === "" ? `exit ${added.code}` : detail.slice(0, GIT_REASON_MAX) };
}

/** 실패한 ovnfs 사본의 뒷정리: 심링크·표지를 치우고 체크아웃은 best-effort로 지운다(남아도 다음 정리가 치운다). */
async function discardCheckout(copy: string, name: string, ovnfs: OvnfsRunner): Promise<void> {
	removeCopyPath(copy);
	rmSync(`${copy}${OVNFS_MARKER_SUFFIX}`, { force: true });
	try {
		await ovnfs(["rm", name, "--force"]);
	} catch {
		// catch-ok: 이미 실패한 사본의 뒷정리다 — 남은 체크아웃은 다음 cleanQaWorktrees가 지운다
	}
}

/** 사본 자리 하나: ovnfs 체크아웃을 가리키는 심링크는 링크만 풀고, 그 밖의 경로는 내용까지 지운다. */
function removeCopyPath(copy: string): void {
	try {
		rmSync(copy, { force: true, recursive: !lstatSync(copy).isSymbolicLink() });
	} catch {
		// catch-ok: 이미 없는 사본은 지울 것이 없다
	}
}

/** 사본 옆의 표지 파일(JSON 한 줄, 0600): 체크아웃 이름과 경로. */
function writeMarker(copy: string, marker: { name: string; path: string }): void {
	const file = `${copy}${OVNFS_MARKER_SUFFIX}`;
	writeFileSync(file, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
	chmodSync(file, 0o600);
}

/** 표지 파일의 체크아웃 이름: 없거나 읽거나 해석할 수 없으면 undefined(그 사본은 git 워크트리 쪽으로 지워진다). */
function readMarkerName(copy: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(`${copy}${OVNFS_MARKER_SUFFIX}`, "utf8"));
		return markerField(parsed, "name");
	} catch {
		// catch-ok: 표지가 없거나 손상됐으면 ovnfs 사본으로 보지 않는다
		return undefined;
	}
}

/** 표지 JSON의 문자열 필드 하나. */
function markerField(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const field = (value as Record<string, unknown>)[key];
	return typeof field === "string" && field !== "" ? field : undefined;
}

/** ovnfs 체크아웃 이름: 사본 이름에서 만든 짧은 줄기 + 충돌을 피하는 4바이트 난수(`qa-<줄기>-<hex>`). */
function checkoutName(copy: string): string {
	const stem = basename(copy)
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.slice(0, STEM_MAX);
	return `qa-${stem === "" ? "copy" : stem}-${randomBytes(4).toString("hex")}`;
}

/** 도구가 출력의 마지막에 찍는 체크아웃 경로(빈 줄은 건너뛴다). */
function lastLine(text: string): string {
	let last = "";
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed !== "") last = trimmed;
	}
	return last;
}

/** 한 파이프 전체를 텍스트로: 자식이 죽어 파이프가 끊기면 읽은 데까지 돌려준다. */
async function readStream(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		text += decoder.decode(value, { stream: true });
	}
}

/** The git common directory a linked worktree's `.git` file points into; undefined when it is no such worktree. */
function commonDirOf(copy: string): string | undefined {
	try {
		const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(copy, ".git"), "utf8"))?.[1]?.trim();
		if (gitdir === undefined) return undefined;
		return isAbsolute(gitdir) ? resolve(gitdir, "..", "..") : resolve(copy, gitdir, "..", "..");
	} catch {
		return undefined;
	}
}
