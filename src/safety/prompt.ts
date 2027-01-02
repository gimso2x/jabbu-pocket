import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { type ChatPlatform, chatPlatformOf } from "../core/origin-key";
import { isLaneOrigin } from "../core/origin-prefixes";
import { isPersonaOrigin } from "../core/persona-origin";
import type { Logger } from "../log";
import { newestSessionFile } from "../omp/session-heal";
import { type Bilingual, bi, heading, koBoth, koOnly, type PromptLanguage, say } from "../prompt-language";
import { cacheCallOf, cacheTtlMs } from "../turn/cache-monitor";
import {
	APPROVAL_FLOOR,
	ASK_ALLOWED_LINE,
	ASK_FORBIDDEN_LINE,
	DISCORD_ASK_ALLOWED_LINE,
	DISCORD_ASK_FORBIDDEN_LINE,
	discordThreadLookupLine,
	formatSection,
	hardFloorLines,
	INLINE,
	monitorLine,
	monitorOffsetLine,
	NO_LANE_CHANNEL_LINE,
	NO_TOOLS_APPROVAL_FLOOR,
	noHostToolsLine,
	peerTools,
	peerTouchedToolsLine,
	SUBAGENT_ACTION_FLOOR,
	WAIT_INTERIM,
} from "./floors-text";
import { INJECT_TARGET_HEAD, injectTarget } from "./inject-target";
import { lanePointerSuffix, openRegularFile, ownerDocsPrompt, type PersonaFiles } from "./prompt-files";
import { EN_INJECT_TARGET, isArmableThread, plainResumeLine } from "./resume-line";

export type { PersonaFiles };

/** This checkout's CLI entry: the background-resume line names it so a detached job can call `inject` when it ends. */
export const JABBU_MAIN = join(import.meta.dir, "..", "main.ts");
/**
 * The bun running this daemon, by absolute path: `systemd-run --user` starts with the manager's PATH, which has no `~/.bun/bin`, so a bare `bun` there exits 127 and `[자동 후속]` never arrives (2026-11-11 code map).
 */
export const JABBU_BUN = process.execPath;
/**
 * Bun reads the working directory's `.env` on its own (a daemon started from `$HOME` thus takes `~/.env`) and hands those variables to every child it starts, so each omp would get them a second time on top of its own `~/.env` read.
 * `--no-env-file` stops only `.env`; `--config=/dev/null` also keeps a `bunfig.toml` `preload` of the working directory from running.
 * Every launch of `main.ts` carries both, as the shebang and the service units do.
 */
export const JABBU_BUN_FLAGS = ["--no-env-file", "--config=/dev/null"] as const;

/** One shell word: as it is when every character is plain, single-quoted otherwise. */
const shellWord = (word: string): string =>
	/^[\w/.,:@+=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * CLI call for detached `[자동 후속]`: prefixed with `env JABBU_HOME=<home>` when non-default (`~` expanded like
 * `defaultHomeDir`). `bun` and `main` are this process's own paths; a checkout may sit in a directory with a space.
 */
export function jabbuCli(
	env: Record<string, string | undefined> = process.env,
	bun: string = JABBU_BUN,
	main: string = JABBU_MAIN,
): string {
	const cli = `${shellWord(bun)} ${JABBU_BUN_FLAGS.join(" ")} ${shellWord(main)}`;
	const raw = env.JABBU_HOME;
	if (raw === undefined || raw === "") return cli;
	const home = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	return `env ${shellWord(`JABBU_HOME=${resolve(home)}`)} ${cli}`;
}

/**
 * The command a model is told to run. A child gets no `JABBU_HOME`, so a home chosen that way must be named in it;
 * without one the command keeps its short bare form (the prompt is cached and size-limited).
 */
export const promptCli = (env: Record<string, string | undefined> = process.env): string =>
	env.JABBU_HOME ? jabbuCli(env) : "jabbu-pocket";

/**
 * Chat surfaces: a long job waited on inside a turn keeps the turn open, and an open turn holds a restart drain that
 * defers every conversation's new messages (2026-11-10: a 55-minute wait held an apply and five other threads). So the
 * job runs detached and its end comes back as an `[자동 후속]` owner message through `inject`, to the turn's `[inject
 * 대상]` target; a DM or threadless channel gets no `followup arm` (the daemon refuses it). `undefined`: not addressable.
 */
export function backgroundResumeLine(
	originKey: string,
	env: Record<string, string | undefined> = process.env,
	language: PromptLanguage = "both",
): string | undefined {
	if (injectTarget(originKey) === undefined) return undefined;
	const target = `<이 턴 머리의 ${INJECT_TARGET_HEAD} 줄 값 그대로>`;
	if (!isArmableThread(originKey)) return plainResumeLine(jabbuCli(env), target, language);
	const line = koBoth(
		`- 10분 넘게 턴에서 기다리면 스레드·재시작이 막힘. inject와 같은 명령·대상으로 \`followup arm --label '<작업>'\`(id 출력), 분리 실행·단계별 \`notify --text '[진행] n/m <단계>'\`, 끝에(성패 모두) \`${jabbuCli(env)} inject ${target} --as-owner --followup-id <id> --text '[자동 후속] <작업> 끝(<결과>)'\`·턴 종료. 안 뜨면 \`followup disarm <id>\`. \`followup arm --in <시간> --text '…'\`: 그때 스레드 깨움.`,
		`Work under ~10 min runs in the turn; longer waits in it block this thread and restarts: followup arm (same command/target as the inject) gives an id; run detached, notify --text '[진행] n/m <step>' per step, chain \`${jabbuCli(env)} inject ${EN_INJECT_TARGET} --as-owner --followup-id <id> --text '[자동 후속] <task> done(<result>)'\` at its end (success or failure), end the turn; disarm <id> if it never started. followup arm --in <dur> --text '…' wakes this thread then.`,
	);
	return say(line, language);
}

/** Head of the notice that opens a turn after a peer bot wrote in the conversation. */
export const PEER_NOTICE_HEAD = "[jabbu 안내]";

/**
 * A child started before the peer taint keeps its full tool list (no restart): the daemon refuses the restricted
 * tools when they run, and the mailbox puts this line in front of the child's first turn after the taint.
 */
export function peerTouchedTurnNotice(originKey: string, language: PromptLanguage = "both"): string {
	const tools = peerTools(sendFileToolName(chatPlatformOf(originKey) ?? "discord"));
	const en = `A peer bot has written in this conversation: the only usable jabbu tools are ${tools.en}; jabbu_work_start, lane, monitor and lane board tools still listed are refused.`;
	const line = bi(
		`${PEER_NOTICE_HEAD} 이 대화에 피어 봇 글이 들어왔다. 이제 쓸 수 있는 jabbu 도구는 ${tools.ko}뿐이다. 도구 목록에 남아 있는 \`jabbu_work_start\`·작업 레인 도구·모니터 도구·게시판 도구(\`jabbu_board_post\`·\`jabbu_board_read\`)는 불러도 거부된다.`,
		en,
		`${PEER_NOTICE_HEAD} ${en}`,
	);
	return say(line, language);
}

/** The upload tool's name for a platform (`discord_send_file`); the host tool and the prompt share it. */
export const sendFileToolName = (platform: ChatPlatform): string => `${platform}_send_file`;

/** What the floors text needs to know about an origin beyond its key (daemon `floorsSurfaceFor`). */
export interface FloorsSurface {
	/** A lane session: the platform of the lane's thread, which names its upload tool. */
	lanePlatform?: ChatPlatform;
	/** A lane session: the directory its child runs in (the lane's worktree), which is not the jabbu workspace. */
	laneCwd?: string;
	/** A Discord owner DM without `channels.discord.laneChannelId`: it has no lane tool and is told why. */
	noLaneChannel?: boolean;
	inlineChannel?: boolean; // untouched Discord `inlineReplyChannels` body origin: offers `jabbu_open_thread`
	/** The bot's zone (`config.timezone`) and its offset now: the static monitor line names the zone, the dynamic one its offset (I25). */
	timezone?: { name: string; offset: string };
	/** The peer bots of the conversation's platform, each with its mention token there (`port.mentionUser`). */
	peers?: ReadonlyArray<{ name: string; mention: string }>;
	/** The first-run onboarding line for the stored state (daemon `floorsSurfaceFor`); absent when the conversation is not in onboarding. */
	onboarding?: string;
	/** A headless child: its cwd is the jabbu workspace, a remote directory or an empty one, and it has no conversation to upload into. */
	headless?: boolean;
}

/** The floors of a headless child (reviewer, council, simple dispatch): no owner dialogs, no host tools. */
export const headlessFloorsPrompt = (secretsDir: string, originKey?: string, language?: PromptLanguage): string =>
	buildFloorsPrompt(secretsDir, originKey, false, false, { headless: true }, false, language);

/**
 * ActionGuard floors for the omp child, appended to its system prompt (`--append-system-prompt`). The owner's
 * rule-guards extension enforces what a tool call can be checked for; these floors cover the rest.
 * `secretsDir` is the real secrets directory of this bot home so the text names the path the model could actually read.
 * `originKey` limits the monitor tool line to owner-DM persona sessions and the answer-format section to chat
 * sessions (monitor and lane sessions have no such tools, and their answer shape is machine-parsed). `ownerDialogs`: the session's omp dialogs
 * are answered in chat (the daemon's omp driver with an answerer); only then, and only for a chat or lane origin,
 * does the text allow `ask` — everywhere else it forbids it, since an unanswerable `ask` aborts the whole turn.
 * `hostTools` false (an `omp -p` child registers no jabbu tools) swaps the tool lines for the no-host-tools text.
 */
export function buildFloorsPrompt(
	secretsDir: string,
	originKey?: string,
	ownerDialogs = false,
	peerTouched = false,
	surface: FloorsSurface = {},
	hostTools = true,
	language: PromptLanguage = "both",
): string {
	const parts = floorsParts(
		floorsLines(secretsDir, originKey, ownerDialogs, peerTouched, surface, hostTools, language),
		language,
	);
	return parts.static + parts.dynamic;
}

/**
 * Heads the block of dynamic floors lines, which always goes last: after the static floors and the owner docs, so
 * a change in it leaves the prefix (and its prompt cache) of a resumed conversation intact.
 */
const DYNAMIC_HEADING = heading("\n\n## ", "이 대화", "This conversation");
/** `DYNAMIC_HEADING` as `promptLanguage` "both" writes it. */
export const FLOORS_DYNAMIC_HEADING = `${DYNAMIC_HEADING.both}\n`;

/**
 * Floors lines split in the order every appendix uses them: `static` (the code-defined lines) first, then whatever
 * else goes in (the owner docs), then `dynamic` (`FLOORS_DYNAMIC_HEADING` and the dynamic lines; "" with none of them).
 */
function floorsParts(
	lines: FloorsLine[],
	language: PromptLanguage,
): { static: string; dynamic: string; names: FloorsDynamicLine[] } {
	const dynamic = lines.flatMap((line) => (typeof line === "string" ? [] : [line]));
	return {
		static: lines.filter((line) => typeof line === "string").join("\n"),
		dynamic:
			dynamic.length === 0 ? "" : `${say(DYNAMIC_HEADING, language)}\n${dynamic.map((line) => line.text).join("\n")}`,
		names: dynamic.map((line) => line.dynamic),
	};
}

/** Floors lines that can change between two spawns of the same origin without a code change. */
export type FloorsDynamicLine = "inlineChannel" | "noLaneChannel" | "onboarding" | "peerTouched" | "peers" | "timezone";

/** One floors line; a runtime-dependent one carries its name so the spawn log can tell it apart. */
type FloorsLine = string | { dynamic: FloorsDynamicLine; text: string };

/** `buildFloorsPrompt` as lines, its runtime-dependent lines tagged (the bun path, the peer taint, the peer bots, a missing lane channel, the zone offset). */
function floorsLines(
	secretsDir: string,
	originKey: string | undefined,
	ownerDialogs: boolean,
	peerTouched: boolean,
	surface: FloorsSurface,
	hostTools: boolean,
	language: PromptLanguage,
): FloorsLine[] {
	const s = (line: Bilingual): string => say(line, language);
	const cli = promptCli();
	const uploadCli = surface.headless === true ? undefined : cli;
	// Owner-DM persona sessions (Discord) get the monitor tools line; every chat session gets the
	// answer-format section.
	const persona = originKey !== undefined && isPersonaOrigin(originKey);
	const platform = originKey === undefined ? undefined : chatPlatformOf(originKey);
	const chat = platform !== undefined;
	// A chat origin names its own platform's upload tool; a lane session its thread's.
	// Upload and approval post into the session's conversation (a chat origin's, a lane's thread): a session without one
	// (a monitor) has neither tool (`buildHostTools`, qa-j #47). No origin at all is the owner-DM default.
	const conversation = originKey === undefined || chat || surface.lanePlatform !== undefined;
	// A lane origin names no chat platform; the lane's thread does. Platform-named wording (the ask line's
	// Discord text) and the upload tool therefore follow `surface.lanePlatform` (daemon `floorsSurfaceFor`).
	const effectivePlatform = platform ?? surface.lanePlatform;
	const fileTool = conversation ? sendFileToolName(effectivePlatform ?? "discord") : undefined;
	const askable = ownerDialogs && originKey !== undefined && (chat || isLaneOrigin(originKey));
	const discord = effectivePlatform === "discord";
	const zone = persona && platform === "discord" ? surface.timezone : undefined;
	// `secretsDir` is `<home>/secrets`: the ledger the lookup line names is this home's, not another install's.
	const dbPath = join(dirname(secretsDir), "jabbu.db");
	const resumeLine = originKey === undefined ? undefined : backgroundResumeLine(originKey, process.env, language);
	const askLine = discord
		? askable
			? DISCORD_ASK_ALLOWED_LINE
			: DISCORD_ASK_FORBIDDEN_LINE
		: askable
			? ASK_ALLOWED_LINE
			: ASK_FORBIDDEN_LINE;
	const uploadLines =
		fileTool === undefined
			? []
			: [
					koBoth(
						`- \`${fileTool}\`: 파일을 지금 대화로 올린다(비밀 경로는 거부). 구조·흐름·비교는 글 대신 PNG 이미지로 그려 올리고, 이미지로 못 만들면 HTML 파일로 올린다.`,
						`Upload a file into the current conversation thread. For structures, flows or comparisons, draw a PNG image and send it instead of prose; send an HTML file only if you cannot make an image.`,
					),
				].map(s);
	const hostToolLines: FloorsLine[] = [
		...uploadLines,
		...(conversation
			? [
					koBoth(
						"- `jabbu_request_approval(summary, external?, action?, why?, impact?, rollback?)`: 승인/거부 버튼을 보내고 기다린다. 되돌릴 수 없으면 rollback·impact, 오너 환경 밖이면 external을 채운다.",
						"Asks the owner with approve/deny buttons and waits; for irreversible actions fill at least `rollback` and `impact`; for anything published outside the owner's systems fill `external` (where, who can see it).",
					),
				].map(s)
			: []),
		...(persona && platform === "discord" ? [s(monitorLine(zone?.name))] : []),
		...(zone === undefined ? [] : [{ dynamic: "timezone" as const, text: s(monitorOffsetLine(zone)) }]),
		...(surface.noLaneChannel === true ? [{ dynamic: "noLaneChannel" as const, text: s(NO_LANE_CHANNEL_LINE) }] : []),
		...(surface.inlineChannel === true && !peerTouched ? [{ dynamic: "inlineChannel" as const, text: s(INLINE) }] : []),
		...(peerTouched ? [{ dynamic: "peerTouched" as const, text: s(peerTouchedToolsLine(fileTool)) }] : []),
		...(surface.onboarding === undefined ? [] : [{ dynamic: "onboarding" as const, text: surface.onboarding }]),
	];
	return [
		s(heading("# ", "jabbu 운영 안내", "jabbu operating floors")),
		s(askLine),
		"",
		...hardFloorLines(secretsDir).map(s),
		s(hostTools && conversation ? APPROVAL_FLOOR : NO_TOOLS_APPROVAL_FLOOR),
		...(hostTools ? [] : [s(SUBAGENT_ACTION_FLOOR)]),
		"",
		s(heading("## ", "도구", "Host tools")),
		...(hostTools ? hostToolLines : [s(noHostToolsLine(uploadCli))]),
		s(
			surface.headless === true
				? bi(
						"- 작업 디렉터리 밖 파일은 필요할 때만 건드린다.",
						"Touch files outside your working directory only when needed.",
					)
				: surface.laneCwd === undefined
					? koBoth(
							"- 작업 디렉터리는 jabbu workspace다. 그 밖 파일은 필요할 때만 건드린다.",
							"Your cwd is the jabbu workspace; touch files elsewhere only when needed.",
						)
					: koBoth(
							`- 작업 디렉터리는 이 레인의 작업 폴더(\`${surface.laneCwd}\`)다. 그 밖 파일은 필요할 때만 건드린다.`,
							`Your cwd is this lane's working directory (\`${surface.laneCwd}\`); touch files elsewhere only when needed.`,
						),
		),
		s(
			bi(
				`- 너를 돌리는 jabbu 데몬을 직접 끄지 않는다(kill·Ctrl-C·\`tmux send-keys\`): 이 대화와 재실행 예약이 사라진다. 재시작은 \`${cli} apply --detach\`로만, 안 되면(systemd 없음) 오너에게 알린다.`,
				`Never stop your own jabbu-pocket daemon (kill, Ctrl-C, tmux send-keys); restart only through \`${cli} apply --detach\`, else tell the owner.`,
			),
		),
		...(chat ? [s(discordThreadLookupLine(dbPath)), s(WAIT_INTERIM)] : []),
		...(surface.peers === undefined || surface.peers.length === 0
			? []
			: [
					{
						dynamic: "peers" as const,
						text: s(
							koOnly(
								`- 이 대화의 피어 봇: ${surface.peers.map((peer) => `${peer.name} = ${peer.mention}`).join("·")}`,
								`- Peer bots in this conversation: ${surface.peers.map((peer) => `${peer.name} = ${peer.mention}`).join(", ")}`,
							),
						),
					},
				]),
		...(resumeLine === undefined ? [] : [resumeLine]),
		...(chat ? ["", formatSection(askable, hostTools, language, uploadCli)] : []),
	];
}

/**
 * The sidecar in an epoch's session dir holding the static floors and owner docs its children keep while the cache
 * is warm.
 */
export const PINNED_OWNER_DOCS_FILE = "pinned-owner-docs.txt";
/**
 * The sidecar of a child without jabbu host tools (the agy fallback) in the same session dir: its floors name no tool,
 * so neither kind of child may start on the other's copy.
 */
export const PINNED_NO_TOOLS_FILE = "pinned-owner-docs-no-tools.txt";
/**
 * First line of the sidecar (`pinPrefix` writes it): the length (UTF-16 code units) of the static floors that open
 * the rest, then the sha256 of the rest. A checksum mismatch means the file is corrupt; any other first line (a v1
 * sidecar holding the owner docs only, an unknown format) is a sidecar this code does not use and silently replaces.
 */
const PIN_HEADER = /^jabbu-pinned-owner-docs v3 static=(\d+) key=([0-9a-f]{16}) mac=([0-9a-f]{64})$/;
/** How much of the session file's end is searched for the last model call. */
const LAST_CALL_TAIL_BYTES = 1024 * 1024;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Whether the last model call recorded in the epoch's omp session file is still inside its provider's prompt cache
 * TTL (`cacheTtlMs`). False when that is unknown: no session file yet, no call in its last MiB, a provider with no
 * known TTL, or a session dir another driver (agy) keeps in its own format.
 */
function cacheWarm(sessionDir: string, now: number, report: (error: unknown) => void): boolean {
	let tail: string;
	let partial: boolean;
	try {
		const file = newestSessionFile(sessionDir);
		if (file === undefined) return false;
		const fd = openRegularFile(file);
		try {
			const size = fstatSync(fd).size;
			const start = Math.max(0, size - LAST_CALL_TAIL_BYTES);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			tail = buffer.toString("utf8");
			partial = start > 0;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		// No session dir yet is the first spawn of the epoch.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
		return false;
	}
	const lines = tail.split("\n");
	if (partial) lines.shift();
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i] as string;
		if (!line.includes('"assistant"')) continue;
		let entry: { type?: unknown; timestamp?: unknown; message?: unknown };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type !== "message" || typeof entry.timestamp !== "string") continue;
		const call = cacheCallOf(entry.message, Date.parse(entry.timestamp));
		if (call === undefined || Number.isNaN(call.at)) continue;
		const ttl = cacheTtlMs(call.provider);
		return ttl !== undefined && now - call.at < ttl;
	}
	return false;
}

/** The daemon process's sidecar key: random, held in memory only, never written anywhere. */
let processKey: Buffer | undefined;
function daemonKey(): Buffer {
	processKey ??= randomBytes(32);
	return processKey;
}

const keyId = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 16);
const pinMac = (key: Buffer, path: string, staticLength: number, body: string): string =>
	createHmac("sha256", key)
		.update(`file=${resolve(path)}\nstatic=${staticLength}\n${body}`)
		.digest("hex");

/** The pinned unit of a spawn: the static floors, then the owner docs. */
interface PinnedPrefix {
	floors: string;
	owner: string;
}

/** How a spawn's prefix was pinned: whole copy under this key (`mac`), owner docs only (`owner`), or not at all. */
type PinKind = "mac" | "owner" | "none";

/**
 * The static floors and owner docs one spawn uses: the epoch's sidecar copy while the cache is warm and the copy is
 * intact (`pinned`), else `fresh`, which then becomes the sidecar (0600, temp file + rename). A sidecar that cannot
 * be read or written, or carries the current key id with a wrong MAC, is reported; a v1, v2 or unknown one is replaced
 * silently. Neither fails the spawn. The MAC key is random per process and only in memory, so a child with the same
 * UID cannot forge a sidecar the next spawn trusts as a whole.
 *
 * A v3 sidecar written under another key (the daemon restarted) cannot be trusted as a whole, but its floors part is
 * compared byte for byte with the floors this daemon just built: when equal, its owner docs are reused (`pin: owner`)
 * and the sidecar is re-signed with the current key. The floors can never come from the file, so forging it cannot
 * change them; the owner docs come from workspace/{soul,owner,persona}.md, which the child can already edit, so a
 * forged owner part gives it nothing it could not do before.
 */
export function pinPrefix(
	sessionDir: string,
	fresh: PinnedPrefix,
	warm: boolean,
	report: (error: unknown) => void,
	key: Buffer = daemonKey(),
	hostTools = true,
): PinnedPrefix & { pin: PinKind } {
	const file = hostTools ? PINNED_OWNER_DOCS_FILE : PINNED_NO_TOOLS_FILE;
	const path = join(sessionDir, file);
	let kept: PinnedPrefix = fresh;
	let pin: PinKind = "none";
	if (warm) {
		try {
			const fd = openRegularFile(path);
			let raw: string;
			try {
				raw = readFileSync(fd, "utf8");
			} finally {
				closeSync(fd);
			}
			const newline = raw.indexOf("\n");
			const header = newline === -1 ? undefined : PIN_HEADER.exec(raw.slice(0, newline));
			if (header) {
				const body = raw.slice(newline + 1);
				const staticLength = Number(header[1]);
				if (header[2] === keyId(key)) {
					const expected = Buffer.from(pinMac(key, path, staticLength, body), "hex");
					if (timingSafeEqual(expected, Buffer.from(header[3] as string, "hex")) && staticLength <= body.length) {
						return { floors: body.slice(0, staticLength), owner: body.slice(staticLength), pin: "mac" };
					}
					report(new Error(`forged or corrupt ${file}: mac mismatch`));
				} else if (staticLength <= body.length && body.slice(0, staticLength) === fresh.floors) {
					kept = { floors: fresh.floors, owner: body.slice(staticLength) };
					pin = "owner";
				}
			}
		} catch (error) {
			// No sidecar yet (a new epoch) just gets one now.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
		}
	}
	const body = kept.floors + kept.owner;
	try {
		mkdirSync(sessionDir, { recursive: true });
		const header = `jabbu-pinned-owner-docs v3 static=${kept.floors.length} key=${keyId(key)} mac=${pinMac(key, path, kept.floors.length, body)}`;
		writeFileAtomic(path, `${header}\n${body}`, { mode: 0o600 });
	} catch (error) {
		report(error);
	}
	return { ...kept, pin };
}

/** What one child spawn needs for its system prompt appendix (`--append-system-prompt`, or agy's first message). */
export interface SpawnPromptOptions {
	secretsDir: string;
	originKey: string;
	/** The origin epoch's session dir (`sessionDirFor`): the pinned static floors and owner docs live there. */
	sessionDir: string;
	files?: PersonaFiles;
	onPersonaError?: (error: unknown, path: string) => void;
	ownerDialogs?: boolean;
	peerTouched?: boolean;
	surface?: FloorsSurface;
	/** False for a driver that gives the model no jabbu host tools (agy): the floors leave out every tool line. */
	hostTools?: boolean;
	/** `config.promptLanguage`; absent is "both". */
	promptLanguage?: PromptLanguage;
	/** Wall clock (ms) the cache age is judged at. */
	now: number;
	/** The sidecar MAC key; default the daemon process's own. Tests inject keys to play a restart. */
	key?: Buffer;
	log: Logger;
}

/**
 * The system prompt appendix for one child spawn, logged as `omp_spawn_prompt` with a sha256 prefix and UTF-8 byte
 * count per part of the text it returns (never the text): `floors_static` (floors without the runtime-dependent lines),
 * `floors_dynamic` (the names of those lines present), `owner_docs`, `pinned`, `pin` (`mac`, `owner` or `none`), the
 * whole `prompt`, and `*_bytes` (`floors_static_bytes`, `owner_docs_bytes`, `lane_pointer_bytes`,
 * `floors_dynamic_bytes`, `prompt_bytes`). For an origin with owner docs
 * (chat, monitor) the static floors and owner docs stay the epoch's pinned copy while the conversation's prompt cache
 * is warm, so neither a deploy that changes the floors nor an edit of soul/owner/persona makes a resumed conversation
 * rewrite its whole cache; they are rebuilt when the cache has gone cold, on a new epoch (`/new-jabbu`), or when the
 * sidecar is unusable. Lanes and review origins have no owner docs and no sidecar: their floors are rebuilt every
 * time. The dynamic lines are never pinned (the peer taint states the tools the child has now) and go last.
 */
export function spawnSystemPrompt(options: SpawnPromptOptions): string {
	const { originKey, sessionDir, log } = options;
	const floors = floorsParts(
		floorsLines(
			options.secretsDir,
			originKey,
			options.ownerDialogs ?? false,
			options.peerTouched ?? false,
			options.surface ?? {},
			options.hostTools ?? true,
			options.promptLanguage ?? "both",
		),
		options.promptLanguage ?? "both",
	);
	const report = (error: unknown) =>
		log.warn("pinned_owner_docs_unusable", { origin: originKey, session_dir: sessionDir, error: String(error) });
	const owner = ownerDocsPrompt(originKey, options.files, options.onPersonaError);
	const prefix =
		owner === undefined || isLaneOrigin(originKey)
			? { floors: floors.static, owner: owner ?? "", pin: "none" as PinKind }
			: pinPrefix(
					sessionDir,
					{ floors: floors.static, owner },
					cacheWarm(sessionDir, options.now, report),
					report,
					options.key,
					options.hostTools ?? true,
				);
	const lanePointer = lanePointerSuffix(originKey, options.files, options.onPersonaError);
	const text = prefix.floors + prefix.owner + lanePointer + floors.dynamic;
	const epoch = /^e(\d+)$/.exec(basename(sessionDir))?.[1];
	log.info("omp_spawn_prompt", {
		origin: originKey,
		epoch: epoch === undefined ? null : Number(epoch),
		floors_static: sha256(prefix.floors).slice(0, 16),
		floors_static_bytes: Buffer.byteLength(prefix.floors),
		floors_dynamic: floors.names.join(","),
		floors_dynamic_bytes: Buffer.byteLength(floors.dynamic),
		owner_docs: sha256(prefix.owner).slice(0, 16),
		owner_docs_bytes: Buffer.byteLength(prefix.owner),
		lane_pointer_bytes: Buffer.byteLength(lanePointer),
		pinned: prefix.pin !== "none",
		pin: prefix.pin,
		prompt: sha256(text).slice(0, 16),
		prompt_bytes: Buffer.byteLength(text),
	});
	return text;
}
