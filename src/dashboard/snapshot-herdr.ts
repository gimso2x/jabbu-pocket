import { statSync } from "node:fs";
import { remoteSshArgv } from "../core/remote-shell";
import type { ProcessRunner } from "../omp/process-runner-types";
import { type AssistantTail, pendingToolCall, readLastAssistant, sessionPathOf } from "../omp/session-tail";
import { isRecord } from "../omp/type-guards";
import { redact } from "../redact";
import { ERROR_CHARS, message, type Section } from "./section";
import type { DashboardConfig } from "./snapshot";

const HERDR_LOCAL_TIMEOUT_MS = 10_000;
const HERDR_SSH_TIMEOUT_MS = 15_000;
const HERDR_LIST_STDOUT_CAP = 1_000_000; // `agent list` stdout cap, the 1 MB of dispatch/omp.ts: a busy host's list fits

export interface HerdrAgentInfo {
	name: string;
	agent: string;
	agentStatus: string;
	cwd: string;
	paneId: string;
	terminalTitle: string;
	taskId?: string;
	/** The pane's omp session jsonl (`agent_session` kind `path`): local host only, absolute, `.jsonl`. */
	sessionPath?: string;
	question?: string;
	options?: string[];
	asks?: AskInfo[];
	blocked?: string;
	lastSay?: string;
	sayError?: string;
}

interface AskInfo {
	question: string;
	options: string[];
}

/**
 * What a local blocked/done omp pane last said, read from its session jsonl (masked): a blocked pane's pending `ask`
 * (`question`: the first question, ` 외 N개` with more; `options`: its choices; `asks`: every question), else why it
 * is blocked (`blocked`: 도구 실행 승인 대기 / 프로바이더 오류); a done pane's last answer, first sentence (`lastSay`).
 * `sayError`: the session file could not be read. Every field is optional: nothing found means nothing shown.
 */
export interface PaneSay {
	status: "blocked" | "done";
	question?: string;
	options?: string[];
	asks?: AskInfo[];
	blocked?: string;
	lastSay?: string;
	sayError?: string;
}

/** A {@link PaneSay} with its pane: the page merges it into the board card of the same host and pane. */
export type HerdrSay = PaneSay & { host: string; paneId: string };

export type HerdrHostInfo = { host: string } & Section<{ agents: HerdrAgentInfo[] }>;

interface HerdrTarget {
	/** `local` or the `dispatchHosts` name. */
	host: string;
	herdrBin: string;
	sshTarget?: string;
	timeoutMs: number;
}

export type HerdrListing = { ok: true; agents: HerdrAgentInfo[] } | { ok: false; error: string };

export function herdrTargets(config: DashboardConfig | undefined): HerdrTarget[] {
	if (config?.herdr === undefined) return [];
	const targets: HerdrTarget[] = [
		{ host: "local", herdrBin: config.herdr.bin ?? "herdr", timeoutMs: HERDR_LOCAL_TIMEOUT_MS },
	];
	for (const [host, entry] of Object.entries(config.dispatchHosts ?? {})) {
		if (entry.runtime === "ssh-omp") continue;
		targets.push({ host, herdrBin: entry.herdrBin ?? "herdr", sshTarget: entry.ssh, timeoutMs: HERDR_SSH_TIMEOUT_MS });
	}
	return targets;
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** One `herdr agent list` of a host, parsed at this boundary (outside-controlled JSON). */
export async function listHerdrAgents(target: HerdrTarget, run: ProcessRunner): Promise<HerdrListing> {
	const args = ["agent", "list"];
	const cmd =
		target.sshTarget === undefined
			? [target.herdrBin, ...args]
			: remoteSshArgv(target.sshTarget, target.herdrBin, args);
	const result = await run(cmd, { timeoutMs: target.timeoutMs, stdoutCap: HERDR_LIST_STDOUT_CAP });
	if (result.code !== 0 || result.timedOut) {
		const detail = result.timedOut
			? "timed out"
			: result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`;
		return { ok: false, error: `agent list failed: ${message(detail)}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { ok: false, error: "agent list output is not JSON" };
	}
	const agents = (parsed as { result?: { agents?: unknown } } | null)?.result?.agents;
	if (!Array.isArray(agents)) return { ok: false, error: "agent list output has no agents" };
	// Session files are read on this machine only: a remote host's path never leaves its listing.
	const local = target.host === "local";
	return {
		ok: true,
		agents: agents.map((entry: Record<string, unknown>) => {
			const sessionPath = local ? sessionPathOf(entry?.agent_session) : undefined;
			return {
				name: str(entry?.name),
				agent: str(entry?.agent),
				agentStatus: str(entry?.agent_status),
				cwd: str(entry?.cwd),
				paneId: str(entry?.pane_id),
				terminalTitle: redact(str(entry?.terminal_title)),
				...(sessionPath === undefined ? {} : { sessionPath }),
			};
		}),
	};
}

/** At most this many panes' files are read per snapshot, all of them within {@link SAY_READ_BUDGET_MS}. */
const SAY_PANES = 12;
const SAY_READ_BUDGET_MS = 1_500;
/** A last answer, an error line: one sentence or line of at most this many characters. */
const SAY_TEXT_CHARS = 120;
/** A question or choice is kept whole up to this many characters (a page is no place for a whole essay). */
const SAY_QUESTION_CHARS = 400;
const SAY_CACHE_LIMIT = 64;

/** Per session file: what it said at that mtime and size, so an unchanged file is not read again. */
const sayCache = new Map<string, { mtimeMs: number; size: number; status: PaneSay["status"]; say: PaneSay }>();

/** Masked, whitespace folded, cut to `limit` characters (the last one `…` when cut). */
function sayText(text: string, limit: number): string {
	const chars = Array.from(redact(text).replace(/\s+/g, " ").trim());
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

/** The first sentence (up to its `.`/`!`/`?` or the line end) of a text, masked, at most {@link SAY_TEXT_CHARS}. */
function firstSentence(text: string): string {
	const line = redact(text).trim().split("\n")[0] ?? "";
	const end = /[.!?。](?=\s|$)/.exec(line);
	return sayText(end === null ? line : line.slice(0, end.index + 1), SAY_TEXT_CHARS);
}

/** The questions of an `ask` call's arguments (`questions[].question`, `options[].label`); unreadable ones are left out. */
function asksOf(args: unknown): AskInfo[] {
	const questions = isRecord(args) && Array.isArray(args.questions) ? args.questions : [];
	return questions.flatMap((entry): AskInfo[] => {
		if (!isRecord(entry) || typeof entry.question !== "string" || entry.question.trim() === "") return [];
		const options = (Array.isArray(entry.options) ? entry.options : [])
			.map((option) => (isRecord(option) && typeof option.label === "string" ? option.label : ""))
			.filter((label) => label.trim() !== "")
			.map((label) => sayText(label, SAY_QUESTION_CHARS));
		return [{ question: sayText(entry.question, SAY_QUESTION_CHARS), options }];
	});
}

/**
 * What the pane's last assistant message says. Blocked: the first tool call without a result after it — an `ask`
 * gives its questions, any other tool `도구 실행 승인 대기: <name>` — else an error end `프로바이더 오류: <first line>`.
 * Done: the first sentence of its text.
 */
function sayOf(found: AssistantTail, status: PaneSay["status"]): PaneSay {
	if (status === "done") {
		const content = Array.isArray(found.message.content) ? found.message.content.filter(isRecord) : [];
		const text = content.find((block) => block.type === "text" && typeof block.text === "string" && block.text.trim());
		const lastSay = text === undefined ? "" : firstSentence(text.text as string);
		return lastSay === "" ? { status } : { status, lastSay };
	}
	const pending = pendingToolCall(found);
	if (pending !== undefined) {
		const asks = pending.name === "ask" ? asksOf(pending.arguments) : [];
		const [first] = asks;
		if (first !== undefined) {
			const more = asks.length > 1 ? ` 외 ${asks.length - 1}개` : "";
			return { status, question: `${first.question}${more}`, options: first.options, asks };
		}
		// An ask with no readable question still waits on the tool call.
		return { status, blocked: `도구 실행 승인 대기: ${sayText(str(pending.name) || "?", SAY_TEXT_CHARS)}` };
	}
	const error = typeof found.message.errorMessage === "string" ? found.message.errorMessage : "";
	if (found.message.stopReason === "error" || error !== "") {
		const line = sayText(error.trim().split("\n")[0] ?? "", SAY_TEXT_CHARS);
		return { status, blocked: `프로바이더 오류: ${line || "알 수 없음"}` };
	}
	return { status };
}

/** One pane's say, from the cache while its file keeps its mtime and size; a read failure stays on this pane. */
function paneSay(path: string, status: PaneSay["status"]): PaneSay {
	try {
		const stat = statSync(path);
		const cached = sayCache.get(path);
		if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.status === status) return cached.say;
		const found = readLastAssistant(path);
		const say = found === undefined ? { status } : sayOf(found, status);
		sayCache.delete(path);
		sayCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, status, say });
		if (sayCache.size > SAY_CACHE_LIMIT) {
			const oldest = sayCache.keys().next().value;
			if (oldest !== undefined) sayCache.delete(oldest);
		}
		return say;
	} catch (error) {
		return { status, sayError: sayText(`세션 파일을 읽지 못했습니다: ${message(error)}`, ERROR_CHARS) };
	}
}

/**
 * The says of the local blocked/done omp panes with a session file, blocked ones first (then in the given order): at
 * most {@link SAY_PANES} files, and no new file once {@link SAY_READ_BUDGET_MS} has passed (the rest wait for the next
 * snapshot, mostly from the cache then).
 */
export function localSays(agents: HerdrAgentInfo[], now: () => number): HerdrSay[] {
	const wanted = agents
		.filter(
			(agent) =>
				agent.agent === "omp" &&
				agent.sessionPath !== undefined &&
				(agent.agentStatus === "blocked" || agent.agentStatus === "done"),
		)
		.sort((a, b) => Number(b.agentStatus === "blocked") - Number(a.agentStatus === "blocked"))
		.slice(0, SAY_PANES);
	const started = now();
	const says: HerdrSay[] = [];
	for (const [index, agent] of wanted.entries()) {
		if (index > 0 && now() - started > SAY_READ_BUDGET_MS) break;
		const say = paneSay(agent.sessionPath as string, agent.agentStatus as PaneSay["status"]);
		says.push({ host: "local", paneId: agent.paneId, ...say });
	}
	return says;
}
