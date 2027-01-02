import { REMOVED_COMMAND_NAMES, type RemovedCommand } from "./removed-commands";
import { guardedPrompt } from "./turn-prompt-guard";

/** Already-normalized inbound message handed to the core (the channel adapters and `jabbu-pocket inject` produce the same shape). */
export interface InboundRecord {
	platformMessageId: string;
	originKey: string;
	ownerVerified: true;
	text: string;
	/** Where replies go (the platform's thread id). */
	threadRef: string;
	/** Put in by `jabbu-pocket inject` (`OwnerIngest.injected`): recorded as such, it never answers an ask card. */
	injected?: boolean | undefined;
}

/** `platformMessageId` prefix of a resume row (`cut-<original id>`); a turn of such a row is never resumed again. */
export const CONTINUE_ID_PREFIX = "cut-";
export type CommandKind =
	| "new"
	| "status"
	| "model"
	| "compact"
	| "resume"
	| "queue"
	| "followup"
	| "council"
	| "repair"
	| "secret"
	| "preset"
	| "stop"
	| "restart"
	| "help";

/** Canonical `!<kind>` text form of each command kind. Discord registers ten of them as guild slash commands (`src/discord/slash-commands.ts`); the rest are typed as plain text, and `parseCommand` still recognizes legacy `/<kind>-jabbu` for compat callers and tests. */
export const COMMAND_TEXT: Record<CommandKind, string> = {
	new: "!new",
	status: "!status",
	model: "!model",
	compact: "!compact",
	resume: "!resume",
	queue: "!queue",
	followup: "!followup",
	council: "!council",
	repair: "!repair",
	secret: "!secret",
	preset: "!preset",
	stop: "!stop",
	restart: "!restart",
	help: "!help",
};

/** First half of a peer failure notice (`failedNotice`): a peer turn opened by it never mentions back, and it is no recorded `peer_calls` call. */
export const PEER_FAILURE_MARK = "응답 실패(";

/** Ledger op refs of chat commands (removed ones included), bookkeeping answers (card answers given between turns) and refused launches: not a prompt that reached omp. */
export const COMMAND_OP_REF = new RegExp(
	`^(failed|lane|task|card|home|purpose|notify|refused|uncertain|removed|${[...Object.keys(COMMAND_TEXT), ...REMOVED_COMMAND_NAMES].join("|")}):`,
);

/** Op ref suffix of a `!status` answer in the thread of a running turn: a side post (`isSideOpRef`). */
export const STATUS_SIDE_SUFFIX = ":side";

/** `!home`: makes the conversation it is typed in the owner's notice home (`Store.ownerHome()`). Typed text only, no slash name, and only the bare word counts. */
export const HOME_COMMAND = "!home";

export const isHomeCommand = (text: string): boolean => text.trim() === HOME_COMMAND;

/** Kinds that take an argument after the command word; the others only count when they are the whole message. */
const ARG_WORDS = "model compact resume queue followup council repair secret preset";
export const TAKES_ARG: ReadonlySet<CommandKind> = new Set(ARG_WORDS.split(" ") as CommandKind[]);

export type ParsedCommand =
	| {
			kind: CommandKind;
			/** Trimmed text after the command word; `""` when none. */
			arg: string;
	  }
	/** A command that no longer exists (`src/core/removed-commands.ts`), with or without an argument. */
	| { kind: "removed"; arg: ""; name: RemovedCommand };

/** A message is a command when it starts with `/<name>-jabbu` or `!<name>` (`!model` works typed as text in a DM or channel without a registered slash command). */
export function parseCommand(text: string): ParsedCommand | undefined {
	const trimmed = text.trim();
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return undefined;
	const word = match[1] ?? "";
	const arg = (match[2] ?? "").trim();
	for (const kind of Object.keys(COMMAND_TEXT) as CommandKind[]) {
		if (word !== COMMAND_TEXT[kind] && word !== `/${kind}-jabbu`) continue;
		if (arg !== "" && !TAKES_ARG.has(kind)) return undefined;
		return { kind, arg };
	}
	const name = REMOVED_COMMAND_NAMES.find((removed) => word === `!${removed}` || word === `/${removed}-jabbu`);
	return name === undefined ? undefined : { kind: "removed", arg: "", name };
}

/**
 * Text omp receives for a ledger row: the argument of a `followup` command, the message itself otherwise.
 */
export function promptTextOf(text: string): string {
	const command = parseCommand(text);
	return command?.kind === "followup" ? command.arg : text;
}

/** Where the request itself starts in a turn prompt that carries context blocks (thread context, recall). */
export const CURRENT_REQUEST_MARKER = "[현재 요청]";

/** A new turn's prompt: the guarded context blocks (see `guardedPrompt`), then the marker and the request; raw text without blocks or on a Superstack toggle. */
export function composeTurnPrompt(blocks: readonly string[], text: string, lift = true): string {
	return guardedPrompt(blocks, text, lift, CURRENT_REQUEST_MARKER);
}

/** Whether a session's user entry is the prompt `composeTurnPrompt` built for `promptText`, with or without blocks. */
export function isTurnPromptFor(entryText: string, promptText: string): boolean {
	return entryText === promptText || entryText.endsWith(`\n\n${CURRENT_REQUEST_MARKER}\n${promptText}`);
}

/** Response-only provider behind `/status-jabbu`; the mailbox only stores its text as a delivery. */
export type StatusProvider = (originKey: string) => string | Promise<string>;

/** `!restart`: the daemon starts the detached apply for the asking conversation and thread, or says why not; the mailbox only stores the line as the command's answer. No model turn is involved. */
export type RestartProvider = (originKey: string, threadRef: string) => Promise<string>;

/** `!restart` while a restart drain already runs: answered at once, never held for the next process. */
export const RESTART_DRAINING_TEXT = "이미 재시작 중입니다";

/** `!restart` from a monitor origin or any other non-Discord origin. */
export const RESTART_REFUSED_TEXT = "이 대화에서는 쓸 수 없습니다";

export interface MailboxClock {
	now(): number;
	/** Monotonic reading (ms) paired with `now()` (production: `performance.now()`); stall silence is measured on it when present, else on `now()`. */
	monoNow?: () => number;
}

/** Idle omp children are stopped after this long without a turn or inbound message (session kept; 0 disables). */
export const IDLE_STOP_MS = 30 * 60 * 1000;

/** A monitor origin's child is stopped this soon after its work (its next run is usually hours away; a
 * finished self-retro child held 2.6 GiB for 30 minutes). Runs arriving in a burst within it still reuse the child. */
export const MONITOR_IDLE_STOP_MS = 2 * 60 * 1000;

/** A running turn that emits no omp event for this long is reported as stalled (log `stall_alert` + status text). */
export const STALL_MS = 120_000;

/**
 * Repeated stalls of one turn are merged: the status text of the first stall stays until the turn has run this long past
 * its last stall-clearing event without a new stall (2026-10-30: five status flips from one long tool run). 5 min is more
 * than the 3 min gap seen between such stalls and still releases a turn that is really streaming again.
 */
export const STALL_RELEASE_MS = 5 * 60 * 1000;

/** Conversation origin: a turn with this many stalls asks the owner (one DM per turn); the turn is never cut. */
export const STALL_NOTIFY_COUNT = 3;

/** Conversation origin: a turn whose accumulated silence reaches this asks the owner (one DM per turn). */
export const STALL_NOTIFY_MS = 30 * 60 * 1000;

/** Monitor origin (unattended): accumulated silence of one turn that aborts it and fails the monitor event. */
export const MONITOR_STALL_ABORT_MS = 20 * 60 * 1000;

/** A turn's silence from its start before the first model/tool output: the first `stall_alert` fires on it (A-1). */
export const FIRST_EVENT_STALL_MS = 60_000;

/** Monitor origin: silence from turn start with no output at all that aborts the turn before `MONITOR_STALL_ABORT_MS`. */
export const MONITOR_FIRST_EVENT_ABORT_MS = 3 * 60 * 1000;

/** Live `config.turnTimeouts` (`firstEventSeconds` 10..600, `monitorFirstEventAbortSeconds` 30..1200); absent key = the default above. */
export interface TurnTimeouts {
	firstEventSeconds?: number;
	monitorFirstEventAbortSeconds?: number;
}

/** A running turn's latest omp event is written to `inbound.last_event_at` at most this often, so the read-only `jabbu-pocket gates` can tell a long but working turn from a hung one. */
export const EVENT_PERSIST_MS = 60_000;
