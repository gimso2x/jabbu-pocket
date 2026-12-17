import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { PROTECTED_HOME_DIRS, protectedDirs } from "../safety/forbidden-paths";
import { isInside } from "../safety/inside";

/** A bot home's secrets directory anywhere in a path: `~/.jabbu/secrets`, `~/.jabbu-work/secrets`, … */
const BOT_SECRETS_PATH = /(?:^|\/)\.jabbu[^/]*\/secrets(?:\/|$)/;

export interface SecretsCwdOptions {
	extraForbiddenPaths?: readonly string[] | undefined;
	userHome?: string | undefined;
	workspaceDir?: string | undefined;
}

/**
 * A path as the file system resolves it (symlinks followed). A path that does not exist yet keeps its missing tail
 * as written, after its nearest existing ancestor is resolved: `link-to-secrets/new` is still inside secrets.
 */
function realOrResolved(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		const full = resolve(path);
		const parent = dirname(full);
		return parent === full ? full : join(realOrResolved(parent), basename(full));
	}
}

function normalizePosix(path: string): string {
	const normalized = posix.normalize(path);
	return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function hasRelSegments(normPath: string, rel: string): boolean {
	const clean = posix.normalize(rel).replace(/^\/+|\/+$/g, "");
	if (clean === "" || clean === "." || clean === "..") return false;
	return (
		normPath === clean ||
		normPath.startsWith(`${clean}/`) ||
		normPath.includes(`/${clean}/`) ||
		normPath.endsWith(`/${clean}`)
	);
}

function remoteForbiddenMatch(normCwd: string, extraForbidden: readonly string[]): boolean {
	if (hasRelSegments(normCwd, "secrets") || BOT_SECRETS_PATH.test(normCwd)) return true;
	if (PROTECTED_HOME_DIRS.some((rel) => hasRelSegments(normCwd, rel))) return true;
	for (const raw of extraForbidden) {
		const entry = raw.trim();
		if (entry === "") continue;
		if (entry.startsWith("~/")) {
			if (hasRelSegments(normCwd, entry.slice(2))) return true;
		} else if (entry.startsWith("/")) {
			const abs = normalizePosix(entry);
			if (abs === "/" ? normCwd.startsWith("/") : normCwd === abs || normCwd.startsWith(`${abs}/`)) return true;
		} else if (hasRelSegments(normCwd, entry)) {
			return true;
		}
	}
	return false;
}

function resolveForbiddenDir(dir: string): string {
	const abs = isAbsolute(dir) ? dir : resolve(dir);
	try {
		return realOrResolved(abs);
	} catch {
		// catch-ok: an inaccessible protected dir in HOME must not fail unrelated local cwd checks
		return abs;
	}
}

/**
 * Why a worker must not start in `cwd`: inside the bot's secrets directory, a `~/.jabbu*` home's `secrets`, a built-in
 * home credential store (`PROTECTED_HOME_DIRS`), or `hostTools.extraForbiddenPaths`. Local paths are judged after
 * symlinks; remote paths, which this machine cannot resolve, by normalized path segments.
 */
export function secretsCwdProblem(
	cwd: string,
	remote: boolean,
	homeDir: string,
	options?: SecretsCwdOptions,
): string | undefined {
	if (cwd.includes("\0")) return "워커 cwd에 허용되지 않는 문자(NUL)가 들어 있습니다";
	if (homeDir.includes("\0")) return "봇 홈 경로에 허용되지 않는 문자(NUL)가 들어 있습니다";
	const extraForbidden = options?.extraForbiddenPaths ?? [];
	if (extraForbidden.some((entry) => entry.includes("\0")))
		return "금지 경로 설정(hostTools.extraForbiddenPaths)에 허용되지 않는 문자(NUL)가 들어 있습니다";
	const refused = `워커 cwd를 비밀 디렉터리 안으로 줄 수 없습니다: ${cwd}`;
	if (remote) return remoteForbiddenMatch(normalizePosix(cwd), extraForbidden) ? refused : undefined;
	if (!isAbsolute(cwd)) return undefined;
	try {
		const real = realOrResolved(cwd);
		const secrets = realOrResolved(join(homeDir, "secrets"));
		if (real === secrets || real.startsWith(`${secrets}${sep}`) || BOT_SECRETS_PATH.test(real)) return refused;
		const userHome = options?.userHome ?? homedir();
		for (const dir of protectedDirs(homeDir, userHome, extraForbidden, options?.workspaceDir)) {
			if (isInside(real, resolveForbiddenDir(dir))) return refused;
		}
		return undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "ERROR");
		return `워커 cwd 경로를 확인할 수 없습니다(${code}): ${cwd}`;
	}
}
