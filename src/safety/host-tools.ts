import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ChannelRegistry } from "../channel/registry";
import { type ChatPlatform, parseChatOrigin, platformOfConversationId } from "../core/origin-key";
import type { Logger } from "../log";
import { maskKnownFragments, redact, secretShapes } from "../redact";
import type { ApprovalBroker, ApprovalDetail, ApprovalResult } from "./approval";
import { isForbiddenEnvBasename, protectedDirs } from "./forbidden-paths";
import { isInside } from "./inside";
import { sendFileToolName } from "./prompt";

/** A tool the host (jabbu) executes for the omp child; mirrors omp's `RpcClientCustomTool`. */
export interface HostToolDef {
	name: string;
	label: string;
	description: string;
	/** JSON schema of the arguments. */
	parameters: Record<string, unknown>;
	execute(params: Record<string, unknown>, context: { signal: AbortSignal }): Promise<string>;
}

/** Thrown by the daemon's call-time guard when a tool only an untouched conversation may use runs after a peer bot wrote there. */
export const PEER_TOOL_DENIED = "피어 봇 글이 들어온 대화에서는 쓸 수 없는 도구다";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Uploads are scanned for token-like strings in chunks of this many bytes (whole-file `redact` would need GBs). */
export const UPLOAD_SCAN_CHUNK_BYTES = 1024 * 1024;
/**
 * Characters of each chunk's tail rescanned with the next chunk. Far above the longest prefix an upload pattern
 * needs (`sk-ant-` + 20) and a value-index window (16 characters, plus any separators smudged into it), so a token
 * across a chunk boundary is still caught.
 */
export const UPLOAD_SCAN_CARRY_CHARS = 4096;
/**
 * `redact`'s secret shapes, except that an `sk-` key needs 20+ characters after `sk-` / `sk-ant-`: binary data decoded
 * as UTF-8 is full of short `sk-…` runs. Chat masking (`redact`) keeps the shorter shape.
 */
const UPLOAD_SECRET_PATTERN = new RegExp(secretShapes("{20,}"), "g"); // global: `hasUploadSecret` sets `lastIndex`
/**
 * PEM private key header (`RSA`, `EC`, `OPENSSH`, `ENCRYPTED`, bare): uploads refuse it even without its END line in the
 * scanned span; chat masking (`secretShapes`) masks whole BEGIN–END blocks only.
 */
const PRIVATE_KEY_HEADER = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
/** A lone NUL between two other characters — the UTF-16 interleave (`g\0h\0p\0_…`). */
const LONE_NUL = /(?<=[^\0])\0(?=[^\0])/g;
/** How deep and how many files of one protected directory the hard-link check walks. */
const HARD_LINK_SCAN_DEPTH = 8;
const HARD_LINK_SCAN_FILES = 20_000;

/**
 * The upload verdict on one scanned span: a token-shaped string, a private key header or a fragment of an indexed
 * secret value. The first `contextChars` characters are only the carry cut's left edge (a shape there was judged before).
 */
export function hasUploadSecret(text: string, contextChars = 0): boolean {
	UPLOAD_SECRET_PATTERN.lastIndex = contextChars;
	return UPLOAD_SECRET_PATTERN.test(text) || PRIVATE_KEY_HEADER.test(text) || maskKnownFragments(text) !== text;
}

type InodeScan = "match" | "too_many" | "none";

/**
 * Looks for the inode of `target` among the regular files under `root` (the root itself when it is a file; depth 8,
 * symlinks not followed). `too_many`: `maxFiles` files were walked with more left; a missing entry is not a match.
 */
function scanForInode(root: string, target: { dev: number; ino: number }, maxFiles: number): InodeScan {
	let budget = maxFiles;
	const visit = (path: string, depth: number): InodeScan => {
		let entry: Stats;
		try {
			entry = lstatSync(path);
		} catch {
			return "none";
		}
		if (entry.isFile()) {
			budget--;
			return entry.dev === target.dev && entry.ino === target.ino ? "match" : "none";
		}
		if (!entry.isDirectory() || depth >= HARD_LINK_SCAN_DEPTH) return "none";
		let names: string[];
		try {
			names = readdirSync(path);
		} catch {
			return "none";
		}
		for (const name of names) {
			if (budget <= 0) return "too_many";
			const found = visit(join(path, name), depth + 1);
			if (found !== "none") return found;
		}
		return "none";
	};
	return visit(root, 0);
}

/**
 * Refuses a hard link to a file in any of `dirs`. A directory with too many files to walk refuses as well, but only
 * after every directory was looked at: a real match elsewhere is the reason given. Files below the depth limit are not
 * compared and do not refuse.
 */
function refuseProtectedInode(dirs: readonly string[], target: { dev: number; ino: number }, maxFiles: number): void {
	let unchecked = false;
	for (const dir of dirs) {
		const found = scanForInode(dir, target, maxFiles);
		if (found === "match") throw new Error("upload refused: hard link to a file in a protected directory");
		if (found === "too_many") unchecked = true;
	}
	if (unchecked) throw new Error("upload refused: too many files in a protected directory to check this hard link");
}

/** How a tool description names each platform. */
const PLATFORM_NAMES: Record<ChatPlatform, string> = { discord: "Discord", web: "Web" };

export interface HostToolDeps {
	originKey: string;
	/** Uploads go out on the port of the target conversation's platform. */
	channels: ChannelRegistry;
	broker: ApprovalBroker;
	log: Logger;
	/** The bot home; its `secrets` directory can never be uploaded. */
	homeDir: string;
	/** Relative upload paths resolve here. */
	workspaceDir: string;
	/** Owner DM channel for origins that are not a DM themselves (work lanes); default: parsed from `originKey`. */
	channel?: string;
	/**
	 * Thread the upload lands in, resolved when the tool runs (the origin's current conversation — the agent never
	 * knows platform ts values, the host owns them). Absent/unresolvable → the channel's main view.
	 */
	threadTs?: () => string | undefined;
	/** Running turn's opRef when a host tool opens an approval card; absent for standalone callers. */
	turnOpRef?: () => string | undefined;
	/** The dispatch tool around this module's approval card (the daemon wires `dispatch/tool`); chat origins only. */
	dispatchTool?: (approve: DispatchApprove) => HostToolDef;
	/** Home of the user running the bot (tests override); default `os.homedir()`. */
	userHome?: string;
	/** Read on every upload (a reload changes it): config `hostTools.extraForbiddenPaths`, refused on top of the built-ins. */
	extraForbiddenPaths?: () => readonly string[];
	/** Files the hard-link check walks per protected directory (tests lower it); default `HARD_LINK_SCAN_FILES`. */
	hardLinkScanFiles?: number;
}

/** The owner approval card of a high_risk dispatch brief, on the session's conversation. */
export type DispatchApprove = (
	summary: string,
	detail: ApprovalDetail,
	signal?: AbortSignal,
) => Promise<ApprovalResult>;

/** A file cleared for upload: its real path and the very bytes that were checked. Uploads send `bytes`, never reopen. */
export interface UploadableFile {
	path: string;
	bytes: Uint8Array;
}

/** Final component never followed; a FIFO swapped in after the stat does not block the open. Absent flags (Windows): 0. */
const UPLOAD_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function refuseIrregular(stat: Stats): void {
	if (!stat.isFile()) throw new Error("upload refused: not a regular file");
	if (stat.size > MAX_UPLOAD_BYTES) throw new Error(`upload refused: file larger than ${MAX_UPLOAD_BYTES} bytes`);
}

/**
 * Throws with a reason when the file must not be uploaded; otherwise returns it read. Every verdict after the open is
 * made on one descriptor and the returned bytes are the scanned bytes, so a file renamed or rewritten between the check
 * and the send never goes out unchecked (#1909). On Linux the protected-directory verdict also reads the descriptor's
 * own path, so a parent directory swapped for a symlink around the open cannot reach a protected file.
 */
export function readUploadable(
	rawPath: string,
	deps: Pick<HostToolDeps, "homeDir" | "workspaceDir" | "userHome" | "extraForbiddenPaths" | "hardLinkScanFiles">,
): UploadableFile {
	const userHome = deps.userHome ?? homedir();
	const absolute = isAbsolute(rawPath) ? rawPath : resolve(deps.workspaceDir, rawPath);
	const forbidden = protectedDirs(deps.homeDir, userHome, deps.extraForbiddenPaths?.() ?? [], deps.workspaceDir);
	const refuseProtected = (real: string): string => {
		if (forbidden.some((dir) => isInside(real, dir)))
			throw new Error("upload refused: path is in a protected directory");
		if (isForbiddenEnvBasename(basename(real)))
			throw new Error("upload refused: environment file may contain secrets");
		return real;
	};
	const allowedRealPath = (): string => {
		let real: string;
		try {
			real = realpathSync(absolute);
		} catch {
			throw new Error(`file not found: ${absolute}`);
		}
		return refuseProtected(real);
	};
	// Stat before the open as well: opening a FIFO or a device could block or have side effects.
	refuseIrregular(statSync(allowedRealPath()));
	const fd = openSync(allowedRealPath(), UPLOAD_OPEN_FLAGS);
	try {
		refuseIrregular(fstatSync(fd));
		let real: string;
		if (process.platform === "linux") {
			// The kernel's path for this very descriptor: no window between the verdict and the file it names.
			real = refuseProtected(realpathSync(`/proc/self/fd/${fd}`));
		} else {
			// No descriptor path here (macOS, Windows): resolve again and require this very inode. A parent swapped back
			// and forth between these two calls can still slip through on these platforms.
			real = allowedRealPath();
			const named = statSync(real);
			const opened = fstatSync(fd);
			if (named.dev !== opened.dev || named.ino !== opened.ino) {
				throw new Error("upload refused: file changed while it was being checked");
			}
		}
		// A hard link has no path in the protected directory, so compare inodes — only for linked files (link count 1
		// costs nothing), and never refuse on the count alone (pnpm stores and other tools hard-link ordinary files).
		// The count is read after the path verdict, so a link made around the open is counted.
		const linked = fstatSync(fd);
		if (linked.nlink > 1) refuseProtectedInode(forbidden, linked, deps.hardLinkScanFiles ?? HARD_LINK_SCAN_FILES);
		const decoder = new TextDecoder();
		const chunks: Uint8Array[] = [];
		let total = 0;
		let carry = "";
		for (;;) {
			const chunk = new Uint8Array(UPLOAD_SCAN_CHUNK_BYTES);
			const read = readSync(fd, chunk, 0, chunk.length, null);
			total += read;
			// A file that grew after the stat is refused on the bytes actually read.
			if (total > MAX_UPLOAD_BYTES) throw new Error(`upload refused: file larger than ${MAX_UPLOAD_BYTES} bytes`);
			// Lone NULs are stripped before scanning (and before the carry is cut); NUL runs still separate binary fields.
			const text = (carry + decoder.decode(chunk.subarray(0, read), { stream: read > 0 })).replace(LONE_NUL, "");
			if (hasUploadSecret(text, carry.length > UPLOAD_SCAN_CARRY_CHARS ? 1 : 0))
				throw new Error("upload refused: file contains a token-like secret");
			if (read === 0) break;
			chunks.push(chunk.subarray(0, read));
			carry = text.slice(-(UPLOAD_SCAN_CARRY_CHARS + 1)); // one more character, as the cut's left edge
		}
		return { path: real, bytes: Buffer.concat(chunks, total) };
	} finally {
		closeSync(fd);
	}
}

function stringParam(params: Record<string, unknown>, key: string): string | undefined {
	const value = params[key];
	if (value !== undefined && typeof value !== "string") throw new Error(`${key} must be a non-empty string`);
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** The host tools registered with `set_host_tools` for one origin (an owner DM). */
export function buildHostTools(deps: HostToolDeps): HostToolDef[] {
	const chatOrigin = parseChatOrigin(deps.originKey);
	const channel = deps.channel ?? chatOrigin?.conversationId;
	// The origin's own platform, else the lane's channel's; a tool without either refuses at run time (`needChannel`).
	const platform =
		chatOrigin?.platform ?? (channel === undefined ? undefined : platformOfConversationId(channel)) ?? "discord";
	const platformName = PLATFORM_NAMES[platform];
	const fileTool = sendFileToolName(platform);
	const needChannel = (): string => {
		if (channel === undefined) throw new Error(`origin is not a chat conversation: ${deps.originKey}`);
		return channel;
	};
	// The dispatch tool is a chat-surface feature: DM and channel sessions only (lanes, monitors, review never).
	const dispatch =
		deps.dispatchTool !== undefined && chatOrigin !== undefined
			? // A high_risk worker brief asks the owner on the same card as `jabbu_request_approval`.
				deps.dispatchTool((summary, detail, signal) => {
					const target = needChannel();
					const opRef = deps.turnOpRef?.();
					return deps.broker.ask(target, summary, {
						signal,
						detail,
						origin: {
							originKey: deps.originKey,
							channel: target,
							threadTs: deps.threadTs?.(),
							...(opRef === undefined ? {} : { opRef }),
						},
					});
				})
			: undefined;
	return [
		...(dispatch === undefined ? [] : [dispatch]),
		// Only where the platform's port can upload. Upload and approval post into the session's conversation: a
		// session without one (a monitor) gets neither, and its prompt does not name them (`floorsLines`, qa-j #47).
		...(fileTool === undefined || channel === undefined
			? []
			: [
					{
						name: fileTool,
						label: "Send file to owner",
						description: `Upload a local file into the current conversation thread in the owner's ${platformName} (the channel's main view when there is no thread). Files in secret directories or containing tokens are refused.`,
						parameters: {
							type: "object",
							properties: {
								path: { type: "string", description: "Absolute path (or relative to the workspace) of the file" },
								title: { type: "string", description: "Optional title" },
								comment: { type: "string", description: "Optional message shown with the file" },
							},
							required: ["path"],
							additionalProperties: false,
						},
						async execute(params) {
							const target = needChannel();
							const path = stringParam(params, "path");
							if (path === undefined) throw new Error("path is required");
							const file = readUploadable(path, deps);
							const real = file.path;
							const comment = stringParam(params, "comment");
							const title = stringParam(params, "title");
							const threadTs = deps.threadTs?.();
							const { fileId } = await deps.channels.portFor(target).uploadFile(
								{ conversationId: target, ...(threadTs === undefined ? {} : { threadId: threadTs }) },
								{
									name: basename(real),
									bytes: file.bytes,
									...(title === undefined ? {} : { title }),
									...(comment === undefined ? {} : { comment: redact(comment) }),
								},
							);
							deps.log.info("file_uploaded", {
								origin: deps.originKey,
								file: basename(real),
								id: fileId,
								...(threadTs === undefined ? {} : { thread: threadTs }),
							});
							const where = threadTs === undefined ? "to the owner DM" : "to the conversation thread";
							return `uploaded ${basename(real)} ${where} (file id ${fileId})`;
						},
					} satisfies HostToolDef,
				]),
		...(channel === undefined
			? []
			: [
					{
						name: "jabbu_request_approval",
						label: "Ask owner for approval",
						description:
							"Ask the owner to approve an irreversible or risky action with approve/deny buttons in chat. Waits for the click. Result is `approved`, `denied`, `denied (timeout)` or `replied: <owner text>` (the owner answered in the card's thread instead of clicking); proceed on `approved`, or on a reply only when it plainly approves this exact action — otherwise treat it as not approved.",
						parameters: {
							type: "object",
							properties: {
								summary: { type: "string", description: "What you are about to do and why, in one or two lines" },
								external: {
									type: "string",
									description:
										"Where it is published outside the owner's own systems and who can see it (public GitHub issue/PR/comment, email, another workspace, a web post), one line; omit when nothing leaves",
								},
								action: { type: "string", description: "The exact action (command or file paths), one line" },
								why: { type: "string", description: "Why this action is needed now, one line" },
								impact: { type: "string", description: "What changes or breaks when it runs, one line" },
								rollback: { type: "string", description: "How to undo or why irreversible, one line" },
							},
							required: ["summary"],
							additionalProperties: false,
						},
						async execute(params, context) {
							const target = needChannel();
							const summary = stringParam(params, "summary");
							if (summary === undefined) throw new Error("summary is required");
							// Empty sections are omitted by the card renderer, so a summary-only call renders exactly as before.
							const detail: ApprovalDetail = {
								external: stringParam(params, "external"),
								action: stringParam(params, "action"),
								why: stringParam(params, "why"),
								impact: stringParam(params, "impact"),
								rollback: stringParam(params, "rollback"),
							};
							const threadTs = deps.threadTs?.();
							const opRef = deps.turnOpRef?.();
							const outcome = await deps.broker.ask(target, summary, {
								signal: context.signal,
								detail,
								origin: {
									originKey: deps.originKey,
									channel: target,
									threadTs,
									...(opRef === undefined ? {} : { opRef }),
								},
							});
							if (typeof outcome === "object") return `replied: ${outcome.replied}`;
							return outcome === "timeout" ? "denied (timeout)" : outcome;
						},
					} satisfies HostToolDef,
				]),
	];
}
