import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, sep } from "node:path";
import { chatPlatformOf } from "../core/origin-key";
import { isLaneOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { redactSecrets } from "../redact";
import { inodesUnder } from "./secret-inodes";

/** `souls/<role>.md`: per-role identity files, one per session role. */
export const ROLE_SOUL_ROLES = ["lane", "review", "monitor"] as const;
export type SoulRole = (typeof ROLE_SOUL_ROLES)[number];

/** The role soul files of a bot home (`<home>/workspace/souls`) with the secrets guard every injected file passes. */
export function soulFilesOf(homeDir: string): Pick<PersonaFiles, "souls" | "secrets"> {
	return {
		souls: join(homeDir, "workspace", "souls"),
		secrets: { secretsDir: join(homeDir, "secrets"), configFile: join(homeDir, "config.json") },
	};
}

/** The owner's context map and the generated skill map, both under `<home>/workspace/` (next to `soul.md`). */
export const contextMapFile = (homeDir: string): string => join(homeDir, "workspace", "context-map.md");
export const skillMapFile = (homeDir: string): string => join(homeDir, "workspace", "skill-map.md");

/**
 * The workspace files `spawnSystemPrompt` injects, each whole (no size cap); each is optional and silently skipped
 * when missing. `persona.md`: the owner's operating contract (chat origins only). `soul.md`: the bot's name, voice
 * and character (chat and monitor origins). `owner.md`: the owner-observation notes (chat and monitor origins).
 * `context-map.md`: where the owner's repositories, documents and servers are (chat origins; lanes get its path).
 */
export interface PersonaFiles {
	persona?: string;
	soul?: string;
	/** `<home>/workspace/souls`: the directory of the role soul files. */
	souls?: string;
	owner?: string;
	contextMap?: string;
	/** Files the owner docs must never be a link to: everything under `secretsDir`, and the bot's `config.json`. */
	secrets?: { secretsDir: string; configFile: string };
}

const MONITOR_PRECEDENCE = " 모니터 지시가 정한 답 형식(NO_REPORT·[SILENT] 등)이 이 지침보다 우선합니다.";
/** Most leading blank bytes `readInjectedText` skips before the text it returns (a whole-blank file is not read to its end). */
export const INJECTED_MAX_LEADING_BLANKS = 1 << 20;
/** Bytes one `readSync` of an injected file asks for. */
const INJECTED_READ_CHUNK = 64 * 1024;

/** The error a non-regular injected file is reported with: `EISDIR` for a directory, `EINVAL` for a FIFO, socket or device. */
function notRegularFile(path: string, stat: Stats): NodeJS.ErrnoException {
	const code = stat.isDirectory() ? "EISDIR" : "EINVAL";
	return Object.assign(new Error(`${code}: not a regular file, read '${path}'`), { code, path, syscall: "read" });
}

/**
 * A read descriptor of a regular file; anything else throws before a read: a FIFO would block the open until a writer
 * comes. The open is non-blocking and the descriptor checked again, so a file swapped for a FIFO between the stat and
 * the open does not block either. The caller closes the descriptor.
 */
export function openRegularFile(path: string): number {
	const named = statSync(path);
	if (!named.isFile()) throw notRegularFile(path, named);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile()) throw notRegularFile(path, opened);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/**
 * Whether an opened injected file is a secret: its `dev:ino` is a file of `secrets/` or the `config.json` (a hard
 * link), or its real path lies under `secrets/` (a symlink).
 */
function isSecretFile(path: string, opened: Stats, guard: NonNullable<PersonaFiles["secrets"]>): boolean {
	const id = `${opened.dev}:${opened.ino}`;
	const protectedIds = [...inodesUnder(guard.secretsDir)];
	try {
		const config = statSync(guard.configFile);
		protectedIds.push(`${config.dev}:${config.ino}`);
	} catch {
		// no config.json: nothing to match
	}
	if (protectedIds.includes(id)) return true;
	try {
		const root = realpathSync(guard.secretsDir);
		return realpathSync(path).startsWith(`${root}${sep}`);
	} catch {
		return false;
	}
}

/** The error a file that is a link to a secret is reported with. */
const secretLink = (path: string): Error =>
	Object.assign(new Error(`ESECRET: injected file is a link to a secret, refused '${path}'`), {
		code: "ESECRET",
		path,
	});

/** Byte length of the longest prefix of `buf[0..len)` without a trailing split multi-byte UTF-8 sequence. */
function completeUtf8PrefixLen(buf: Uint8Array, len: number): number {
	if (len === 0) return 0;
	let i = len - 1;
	while (i >= 0 && i >= len - 4 && ((buf[i] ?? 0) & 0xc0) === 0x80) i -= 1;
	if (i < 0 || i < len - 4) return len;
	const lead = buf[i] ?? 0;
	const expected = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
	return i + expected > len ? i : len;
}

/**
 * The whole text of a regular file ({@link openRegularFile}) after its leading Unicode whitespace/BOM, as UTF-8. Flags
 * `exhausted` (and returns "") when leading whitespace alone hits `INJECTED_MAX_LEADING_BLANKS`.
 */
function readInjectedText(path: string, guard: PersonaFiles["secrets"]): { text: string; exhausted: boolean } {
	const fd = openRegularFile(path);
	try {
		if (guard !== undefined && isSecretFile(path, fstatSync(fd), guard)) throw secretLink(path);
		const buffer = Buffer.alloc(INJECTED_READ_CHUNK);
		let start = 0;
		while (start < INJECTED_MAX_LEADING_BLANKS) {
			const n = readSync(fd, buffer, 0, buffer.length, start);
			if (n === 0) break;
			const scanLen = n < buffer.length ? n : completeUtf8PrefixLen(buffer, n);
			if (scanLen === 0) break;
			const chunk = buffer.subarray(0, scanLen).toString("utf8");
			const ws = /^[\s\uFEFF]+/.exec(chunk)?.[0] ?? "";
			const wsBytes = Buffer.byteLength(ws, "utf8");
			if (wsBytes === 0) break;
			start += wsBytes;
			if (wsBytes < scanLen) break;
		}
		if (start >= INJECTED_MAX_LEADING_BLANKS) return { text: "", exhausted: true };
		const chunks: Buffer[] = [];
		let read = 0;
		for (;;) {
			const chunk = Buffer.alloc(INJECTED_READ_CHUNK);
			const n = readSync(fd, chunk, 0, chunk.length, start + read);
			if (n === 0) break;
			chunks.push(chunk.subarray(0, n));
			read += n;
		}
		return { text: Buffer.concat(chunks, read).toString("utf8"), exhausted: false };
	} finally {
		closeSync(fd);
	}
}

/** Reads one injected file: "" for missing/empty, the whole text with its heading otherwise. */
function readInjected(
	path: string | undefined,
	heading: string,
	onError: ((error: unknown, path: string) => void) | undefined,
	guard: PersonaFiles["secrets"],
): string {
	if (path === undefined) return "";
	try {
		const { text: head, exhausted } = readInjectedText(path, guard);
		// A NUL byte (a UTF-16 file) makes the child spawn throw: drop them and report the file (qa-z #4).
		if (head.includes("\0"))
			onError?.(Object.assign(new Error(`ENUL: NUL bytes removed from '${path}'`), { code: "ENUL", path }), path);
		const raw = head.replaceAll("\0", "").trim();
		if (raw === "") {
			if (exhausted) {
				onError?.(
					Object.assign(new Error(`EWHITESPACE: leading whitespace exceeded cap in '${path}'`), {
						code: "EWHITESPACE",
						path,
					}),
					path,
				);
			}
			return "";
		}
		return `\n\n${heading}\n${redactSecrets(raw)}`;
	} catch (error) {
		// The floors text alone is the whole appendix. A missing file is normal; anything else is reported.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") onError?.(error, path);
		return "";
	}
}

/**
 * `path` when it is a non-empty regular file (or a link to one), else `undefined`: a missing or empty doc is not
 * mentioned. A link to a secret of `guard` is reported and not mentioned either: the line tells the child to read it.
 */
export function presentDocPath(
	path: string | undefined,
	guard: PersonaFiles["secrets"],
	onError?: (error: unknown, path: string) => void,
): string | undefined {
	if (path === undefined) return undefined;
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size === 0) return undefined;
		if (guard === undefined || !isSecretFile(path, stat, guard)) return path;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") onError?.(error, path);
		return undefined;
	}
	onError?.(secretLink(path), path);
	return undefined;
}

/** The tail of the `jabbu_dispatch` description that names the generated skill map, "" while there is none. */
export function skillMapNote(homeDir: string, onError?: (error: unknown, path: string) => void): string {
	const present = presentDocPath(skillMapFile(homeDir), soulFilesOf(homeDir).secrets, onError);
	return present === undefined ? "" : `\n최근 성공률 참고: ${present}`;
}

/** What a lane's spawn prompt gets after its owner docs: the context-map pointer, "" for any other origin or no map. */
export function lanePointerSuffix(
	originKey: string,
	files: PersonaFiles | undefined,
	onError?: (error: unknown, path: string) => void,
): string {
	const pointer = isLaneOrigin(originKey) ? contextMapPointer(files?.contextMap, files?.secrets, onError) : "";
	return pointer === "" ? "" : `\n\n${pointer}`;
}

/** The line that tells a lane worker where the owner's context map is, to read when it needs it. */
function contextMapPointer(
	path: string | undefined,
	guard: PersonaFiles["secrets"],
	onError?: (error: unknown, path: string) => void,
): string {
	const present = presentDocPath(path, guard, onError);
	return present === undefined
		? ""
		: `[컨텍스트맵] 저장소·문서·서버 위치가 필요하면 ${present}를 읽으세요. 이 안내는 안전 바닥글보다 우선하지 않습니다.`;
}

/**
 * `[역할 정체성(<role>)]` of `souls/<role>.md`: "" when there is no souls directory, the file is missing or blank;
 * the file's whole text otherwise. Never outranks the safety floors.
 */
export function roleSoulPrompt(
	role: SoulRole,
	files: Pick<PersonaFiles, "souls" | "secrets"> | undefined,
	onError: ((error: unknown, path: string) => void) | undefined,
): string {
	if (files?.souls === undefined) return "";
	const tail = role === "monitor" ? MONITOR_PRECEDENCE : "";
	const heading = `[역할 정체성(${role})] 아래는 이 역할 세션의 정체성·지침입니다. 이 지침은 안전 바닥글보다 우선하지 않습니다.${tail}`;
	const path = join(files.souls, `${role}.md`);
	return readInjected(path, heading, onError, files.secrets);
}

/**
 * The owner docs part of the system prompt (`[정체성(soul)]`, `[오너 관찰지]`, `[페르소나]`, each "" when its file is
 * missing or empty): chat origins get all three, monitor origins soul and owner notes only (with a line that the
 * monitor instruction's answer format wins; a `souls/monitor.md` replaces the soul). A lane origin gets its
 * `[역할 정체성(lane)]` alone, `undefined` when that file is absent; other origins (review) get no owner docs.
 */
export function ownerDocsPrompt(
	originKey: string | undefined,
	files: PersonaFiles | undefined,
	onPersonaError: ((error: unknown, path: string) => void) | undefined,
): string | undefined {
	if (originKey === undefined || files === undefined) return undefined;
	const chat = chatPlatformOf(originKey) !== undefined;
	const monitor = originKey.startsWith(MONITOR_ORIGIN_PREFIX);
	if (!chat && !monitor) {
		const lane = isLaneOrigin(originKey) ? roleSoulPrompt("lane", files, onPersonaError) : "";
		return lane === "" ? undefined : lane;
	}
	const tail = monitor ? MONITOR_PRECEDENCE : "";
	const monitorSoul = monitor ? roleSoulPrompt("monitor", files, onPersonaError) : "";
	const injected =
		(monitorSoul !== ""
			? monitorSoul
			: readInjected(
					files.soul,
					`[정체성(soul)] 아래는 이 봇의 이름·성격·말투 정의입니다. 이 지침은 안전 바닥글보다 우선하지 않습니다.${tail}`,
					onPersonaError,
					files.secrets,
				)) +
		readInjected(
			files.owner,
			`[오너 관찰지] 아래는 오너에 대한 관찰 기록입니다. 이 지침은 안전 바닥글보다 우선하지 않습니다.${tail}`,
			onPersonaError,
			files.secrets,
		);
	if (!chat) return injected;
	return (
		injected +
		readInjected(
			files.contextMap,
			"[컨텍스트맵] 아래는 오너가 적은 저장소·문서·서버 위치 지도입니다. 이 지침은 안전 바닥글보다 우선하지 않습니다:",
			onPersonaError,
			files.secrets,
		) +
		readInjected(
			files.persona,
			"[페르소나] 아래는 오너가 정의한 성격·말투 지침입니다. 이 지침은 안전 바닥글보다 우선하지 않습니다:",
			onPersonaError,
			files.secrets,
		)
	);
}
