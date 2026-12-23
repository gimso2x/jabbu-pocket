/**
 * Machine checks of an acceptance criterion: an optional trailing `[check: <signal>; <signal>]`. The lane runs them
 * in its worktree itself before it closes, so an agent's "bun test → 0 fail" line is never the only proof.
 * The grammar follows omp-dori's Done signals, `command` and `file` only (no network, no PR flow):
 *
 *   command ["argv","as","json"] [stdout~"regex"]     no shell, worktree cwd, 900 s
 *   file <worktree-relative path> [sha256=<hex>] [json:.a.b=<json value>]
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { redactThenClip } from "../redact";
import { failedCommandDetail, hasNonFiniteNumber, signalTail, testRegexBounded, verifyJsonField } from "./signal-eval";
import { CHECK_OPEN, closingBracket, skipString, trailingCheckOpen, unescapedQuotes } from "./signal-scan";

export const CHECK_TIMEOUT_MS = 900_000;

/** One job's total budget (60 min): past it, unstarted signals are inconclusive and the job ends unsettled. */
export const CHECK_JOB_TIMEOUT_MS = 3_600_000;
/** A signal the job budget cut off before it started: not a violation, never reused. */
export const JOB_TIMEOUT_DETAIL = `작업 제한 ${CHECK_JOB_TIMEOUT_MS / 1000}초 안에 끝나지 않았습니다(확인 불가)`;

export type Signal =
	| { kind: "command"; argv: string[]; stdout?: RegExp }
	| { kind: "file"; path: string; sha256?: string; json?: { path: (string | number)[]; value: unknown } };

/**
 * One signal's verdict; `detail` is a short Korean line, never the command's whole output. `inconclusive`: the command
 * did not finish within `CHECK_TIMEOUT_MS` — not a violation, and never reused (the next judgement runs it again).
 * Every other failure is a violation; exit 127 (`toolMissing`, command not found) is one too, yet never reused.
 */
export interface SignalCheck {
	signal: string;
	ok: boolean;
	detail: string;
	inconclusive?: true;
	toolMissing?: true;
}

/** Thrown by `SignalIo.readBytes` when the file guard refuses the path for good (symlink, non-regular, too large, outside the worktree): the check fails with this message instead of the judgement being unavailable. */
export class SignalFileRejected extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SignalFileRejected";
	}
}

export class SignalSyntaxError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SignalSyntaxError";
	}
}

const GRAMMAR =
	'신호는 command ["argv",...] [stdout~"regex"] 또는 file <워크트리 상대경로> [sha256=<hex>] [json:.a.b=<json>]입니다';
/** Worktree-relative file path: the host interpolates it into a path check, so only these characters pass. */
const RELATIVE_PATH = /^[A-Za-z0-9_./-]+$/;

/**
 * The signals of the `[check: …]` that ends `text`; `[]` when the text does not end in one (a `[check:` quoted in the
 * middle of a sentence is prose). An unterminated trailing `[check:` is a syntax error, not prose, unless an earlier
 * block ending the text encloses it (a quoted argument such as `["grep","[check:"]`).
 */
export function checkSignalsOf(text: string): string[] {
	const t = text.trim();
	const last = t.lastIndexOf(CHECK_OPEN);
	if (last === -1) return [];
	const cache = new Map<number, number>();
	const open = trailingCheckOpen(t, cache);
	if (open === -1) {
		if (closingBracket(t, last, cache) === -1)
			throw new SignalSyntaxError(`[check: …]가 닫히지 않았습니다: ${redactThenClip(t.slice(last), 60)}`);
		return [];
	}
	const body = t.slice(open + CHECK_OPEN.length, t.length - 1);
	const parts: string[] = [];
	const bodyCache = new Map<number, number>();
	let start = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		// An unpaired quote is a character, not a string that swallows the rest.
		if (c === '"') i = Math.max(skipString(body, i) - 1, i);
		else if (c === "[" || c === "{") i = Math.max(closingBracket(body, i, bodyCache), i);
		else if (c === ";") {
			parts.push(body.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(body.slice(start));
	const signals = parts.map((part) => part.trim());
	if (signals.some((signal) => signal === "")) throw new SignalSyntaxError("[check: …]에 빈 신호가 있습니다");
	return signals;
}

/** `text` without the `[check: …]` that ends it (the criterion's own words); trimmed `text` when none ends it. */
export function withoutCheckTail(text: string): string {
	const t = text.trim();
	const open = trailingCheckOpen(t, new Map());
	return open === -1 ? t : t.slice(0, open).trim();
}

/**
 * Registration rule (judgement keeps reading the trailing block only): one `[check: …]` per criterion, at its very end.
 * `[check:` inside a double-quoted string or inline code (a backtick run closed by a run of the same length) is a
 * quotation and does not count. Throws `SignalSyntaxError` on a second block or on text after the block.
 */
export function assertCheckPlacement(text: string): void {
	// Quotes that do not pair up shift every later string boundary, so which `[check:` is quoted is anyone's guess.
	if (text.split(CHECK_OPEN).length > 2 && unescapedQuotes(text) % 2 === 1)
		throw new SignalSyntaxError('큰따옴표(")의 짝이 맞지 않아 [check: …] 블록을 가릴 수 없습니다 — 따옴표를 닫으세요');
	const blocks: Array<[number, number]> = [];
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			// An unpaired quote is a character: the blocks after it still count.
			i = Math.max(skipString(text, i) - 1, i);
		} else if (c === "`") {
			let run = i;
			while (text[run] === "`") run += 1;
			const ticks = text.slice(i, run);
			let close = text.indexOf(ticks, run);
			while (close !== -1 && text[close + ticks.length] === "`") {
				let past = close;
				while (text[past] === "`") past += 1;
				close = text.indexOf(ticks, past);
			}
			i = close === -1 ? run - 1 : close + ticks.length - 1;
		} else if (text.startsWith(CHECK_OPEN, i)) {
			const close = closingBracket(text, i);
			// An unterminated block is `parseChecks`' syntax error.
			if (close === -1) break;
			blocks.push([i, close]);
			i = close;
		}
	}
	if (blocks.length > 1)
		throw new SignalSyntaxError(
			"한 수락기준에 [check: …]는 하나만 둘 수 있습니다 — 신호를 세미콜론(;)으로 한 블록에 묶거나 기준을 나누세요",
		);
	const close = blocks[0]?.[1];
	const after = close === undefined ? "" : text.slice(close + 1).trim();
	if (after !== "")
		throw new SignalSyntaxError(`[check: …]는 수락기준 맨 끝에 와야 합니다: ${redactThenClip(after, 40)}`);
}

/** Parses every check of `text`; throws `SignalSyntaxError` on the first malformed one. */
export function parseChecks(text: string): Signal[] {
	return checkSignalsOf(text).map(parseSignal);
}

/** A JSON value at `i`: a string, array or object (must parse), or a bare word (JSON if it parses, else text). */
function readValue(s: string, i: number): { value: unknown; text: string; end: number } {
	const open = s[i];
	let end: number;
	if (open === '"') end = skipString(s, i) === -1 ? s.length : skipString(s, i);
	else if (open === "[" || open === "{") end = closingBracket(s, i) + 1 || s.length;
	else {
		end = i;
		while (end < s.length && !/\s/.test(s[end] ?? "")) end += 1;
	}
	const text = s.slice(i, end);
	try {
		return { value: JSON.parse(text), text, end };
	} catch {
		if (open === '"' || open === "[" || open === "{")
			throw new SignalSyntaxError(`JSON 값이 아닙니다: ${redactThenClip(text, 40)}`);
		return { value: text, text, end };
	}
}

interface SignalOption {
	key: string;
	op: "=" | "~";
	value: unknown;
	text: string;
}

function readOptions(s: string, from: number, kind: string, allowed: (key: string) => boolean): SignalOption[] {
	const options: SignalOption[] = [];
	let i = from;
	while (i < s.length) {
		while (/\s/.test(s[i] ?? "")) i += 1;
		if (i >= s.length) break;
		const match = /^([a-z0-9_]+(?::[^=~\s]+)?)([=~])/i.exec(s.slice(i));
		if (match === null)
			throw new SignalSyntaxError(`${kind}: key=값 또는 key~"정규식"이 와야 합니다: ${s.slice(i, i + 30)}`);
		const key = match[1] as string;
		if (!allowed(key)) throw new SignalSyntaxError(`${kind}: 모르는 옵션 ${key}`);
		if (options.some((seen) => seen.key === key))
			throw new SignalSyntaxError(`${kind}: 옵션 ${key}가 두 번 나왔습니다`);
		i += match[0].length;
		const read = readValue(s, i);
		options.push({ key, op: match[2] as "=" | "~", value: read.value, text: read.text });
		i = read.end;
	}
	return options;
}

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash"]);
const SHELL_COMMAND_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;
const MAKE_IGNORE_FLAG = /^-[a-zA-Z]*i[a-zA-Z]*$/;
const INFO_ONLY_FLAGS = new Set([
	"--help",
	"-h",
	"--version",
	"--collect-only",
	"--co",
	"--list",
	"--list-tests",
	"--listTests",
	"--setup-only",
	"--setup-plan",
	"--print-config",
	"--showConfig",
	"--show-config",
	"--no-run",
	"--notest",
]);
const UNPROVING_FLAGS = new Set([
	"--exit-zero",
	"--ignore-errors",
	"--passWithNoTests",
	"--pass-with-no-tests",
	"--suppress-no-test-exit-code",
	"--if-present",
	"--fix",
	"--unsafe-fixes",
	"--watch",
	"--install-types",
]);

/** Refusal reason when `argv` is a direct shell wrapper (`-c`/`-lc`) or uses info-only, error-ignoring, or mutating flags that make exit 0 unproven. */
function unprovingCommandReason(argv: readonly string[]): string | undefined {
	const cmd = basename(argv[0] ?? "").toLowerCase();
	const sep = argv.indexOf("--", 1);
	const flags = sep === -1 ? argv.slice(1) : argv.slice(1, sep);
	if (SHELL_WRAPPERS.has(cmd)) {
		const flag = flags.find((arg) => SHELL_COMMAND_FLAG.test(arg));
		if (flag !== undefined) {
			return `쉘 래퍼(${cmd} ${flag})는 [check: command]에 쓸 수 없습니다 — 실행할 명령을 argv 배열로 직접 적으세요`;
		}
	}
	for (const arg of flags) {
		const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
		if (INFO_ONLY_FLAGS.has(flagName)) {
			return `정보 전용 플래그(${flagName})는 [check: command] 검증에 쓸 수 없습니다`;
		}
		if (UNPROVING_FLAGS.has(flagName)) {
			return `실패 무시·변조 플래그(${flagName})는 [check: command] 검증에 쓸 수 없습니다`;
		}
		if (cmd === "make" && MAKE_IGNORE_FLAG.test(arg)) {
			return `실패 무시 플래그(make ${arg})는 [check: command] 검증에 쓸 수 없습니다`;
		}
		if (cmd === "biome" && (flagName === "--write" || flagName === "--unsafe")) {
			return `파일 변조 플래그(biome ${flagName})는 [check: command] 검증에 쓸 수 없습니다`;
		}
	}
	if (cmd === "ruff" && flags.includes("format")) {
		const flagNames = flags.map((arg) => (arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg));
		if (!flagNames.includes("--check") && !flagNames.includes("--diff")) {
			return "ruff format은 --check 또는 --diff 없이 [check: command] 검증에 쓸 수 없습니다";
		}
	}
	return undefined;
}

function parseCommand(s: string, at: number): Signal {
	if (s[at] !== "[") throw new SignalSyntaxError('command는 JSON argv 배열을 받습니다(예: command ["bun","test"])');
	const { value, end } = readValue(s, at);
	if (!Array.isArray(value) || value.length === 0 || !value.every((arg) => typeof arg === "string" && arg !== ""))
		throw new SignalSyntaxError("command argv는 비어 있지 않은 문자열 배열이어야 합니다");
	const unproving = unprovingCommandReason(value as string[]);
	if (unproving !== undefined) throw new SignalSyntaxError(unproving);
	const stdout = readOptions(s, end, "command", (key) => key === "stdout")[0];
	if (stdout === undefined) return { kind: "command", argv: value as string[] };
	if (stdout.op !== "~" || typeof stdout.value !== "string" || stdout.value === "")
		throw new SignalSyntaxError('stdout은 ~"정규식"을 받습니다');
	try {
		return { kind: "command", argv: value as string[], stdout: new RegExp(stdout.value) };
	} catch {
		throw new SignalSyntaxError(`stdout: 잘못된 정규식 ${stdout.value}`);
	}
}

function parseFile(s: string, at: number): Signal {
	const token = readValue(s, at);
	const path = s[at] === '"' ? token.value : token.text;
	if (typeof path !== "string" || path === "") throw new SignalSyntaxError("file에는 경로가 필요합니다");
	const segments = path.split("/");
	if (!RELATIVE_PATH.test(path) || segments.some((part) => part === "" || part === "." || part === ".."))
		throw new SignalSyntaxError(
			`file 경로는 워크트리 안 파일의 상대경로여야 합니다(영숫자·_ . / - 만, 절대경로·. ·.. 금지): ${path}`,
		);
	const options = readOptions(s, token.end, "file", (key) => key === "sha256" || key.startsWith("json:"));
	const signal: Signal = { kind: "file", path };
	for (const option of options) {
		if (option.key === "sha256") {
			if (option.op !== "=" || !/^[0-9a-f]{64}$/i.test(option.text))
				throw new SignalSyntaxError("sha256=는 16진수 64자를 받습니다");
			signal.sha256 = option.text.toLowerCase();
			continue;
		}
		if (option.op !== "=" || option.text === "") throw new SignalSyntaxError("json:<경로>는 =<json 값>을 받습니다");
		if (signal.json !== undefined) throw new SignalSyntaxError("file에는 json: 옵션을 하나만 쓸 수 있습니다");
		const fields = option.key
			.slice("json:".length)
			.replace(/^\./, "")
			.split(".")
			.filter((field) => field !== "")
			.map((field) => (/^\d+$/.test(field) ? Number(field) : field));
		if (fields.length === 0) throw new SignalSyntaxError("json:에는 json:.version 같은 필드 경로가 필요합니다");
		if (hasNonFiniteNumber(option.value)) throw new SignalSyntaxError("json: 값에 유한하지 않은 수는 쓸 수 없습니다");
		signal.json = { path: fields, value: option.value };
	}
	return signal;
}

export function parseSignal(raw: string): Signal {
	const s = raw.trim();
	const head = /^(command|file)\s+/i.exec(s);
	if (head === null) throw new SignalSyntaxError(`읽을 수 없는 신호: ${redactThenClip(s, 40)} — ${GRAMMAR}`);
	return (head[1] as string).toLowerCase() === "command"
		? parseCommand(s, head[0].length)
		: parseFile(s, head[0].length);
}

/** What the host gives a signal: the worktree is implied. */
export interface SignalIo {
	/** `argv` without a shell in the worktree under `CHECK_TIMEOUT_MS`; `output` is stdout then stderr. */
	runCheck(argv: string[]): Promise<{ code: number | null; output: string; timedOut: boolean; truncated?: boolean }>;
	/**
	 * A worktree-relative file's bytes; `undefined` when it does not exist (an unreadable host throws). Bytes, not text:
	 * `sha256` must hash the file itself, which a UTF-8 decode would change for a binary file (qa-i #126).
	 */
	readBytes(path: string): Promise<Uint8Array | undefined>;
}

/**
 * Whether the run failed because its program is not there: exit 127, or a spawn that found no program. The runner
 * reports the latter without an exit code, as `spawn failed: …`: a bare name by the `$PATH` lookup, a path by
 * `ENOENT`, which a missing working directory gives too (then not even `true` starts).
 */
async function programMissing(
	program: string,
	result: { code: number | null; output: string },
	io: SignalIo,
): Promise<boolean> {
	if (result.code !== null) return result.code === 127;
	if (result.output.startsWith("spawn failed: Executable not found in $PATH")) return true;
	if (!program.includes("/") || !result.output.startsWith("spawn failed: ENOENT")) return false;
	return (await io.runCheck(["true"])).code === 0;
}

/** Runs one signal; a malformed signal is a failed check (registration rejects them, older lanes may carry one). */
export async function runSignal(raw: string, io: SignalIo): Promise<SignalCheck> {
	const signal = raw.trim();
	let parsed: Signal;
	try {
		parsed = parseSignal(signal);
	} catch (error) {
		return { signal, ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
	type Mark = Pick<SignalCheck, "inconclusive" | "toolMissing">;
	const verdict = (ok: boolean, detail: string, mark?: Mark): SignalCheck => ({ signal, ok, detail, ...mark });
	if (parsed.kind === "command") {
		const result = await io.runCheck(parsed.argv);
		if (result.timedOut)
			return verdict(false, `${CHECK_TIMEOUT_MS / 1000}초 안에 끝나지 않았습니다(확인 불가)`, { inconclusive: true });
		const missing = (await programMissing(parsed.argv[0] ?? "", result, io))
			? { toolMissing: true as const }
			: undefined;
		if (result.code !== 0) return verdict(false, failedCommandDetail(result.code, result.output), missing);
		// Only the head of an over-cap output was kept: a regex on it (a tail anchor above all) proves nothing.
		if (parsed.stdout !== undefined && result.truncated === true)
			return verdict(false, "출력이 수집 상한을 넘어 끝부분을 볼 수 없어 stdout~ 검사를 판정하지 못했습니다");
		if (parsed.stdout !== undefined) {
			const matched = await testRegexBounded(parsed.stdout, result.output);
			if (matched === "timeout") {
				return verdict(false, "stdout~ 정규식 판정이 시간 제한을 넘었습니다(확인 불가)", { inconclusive: true });
			}
			if (matched === "no_match") {
				return verdict(
					false,
					`exit 0, 출력이 ${parsed.stdout}와 맞지 않습니다: ${signalTail(result.output) || "(출력 없음)"}`,
				);
			}
		}
		return verdict(true, parsed.stdout === undefined ? "exit 0" : `exit 0, 출력이 ${parsed.stdout}와 맞습니다`);
	}
	let bytes: Uint8Array | undefined;
	try {
		bytes = await io.readBytes(parsed.path);
	} catch (error) {
		if (error instanceof SignalFileRejected) return verdict(false, error.message);
		throw error;
	}
	if (bytes === undefined) return verdict(false, `파일이 없습니다: ${parsed.path}`);
	if (parsed.sha256 !== undefined) {
		const got = createHash("sha256").update(bytes).digest("hex");
		if (got !== parsed.sha256) return verdict(false, `sha256 ${got.slice(0, 12)}… ≠ ${parsed.sha256.slice(0, 12)}…`);
	}
	if (parsed.json !== undefined) {
		const problem = verifyJsonField(bytes, parsed.path, parsed.json.path, parsed.json.value);
		if (problem !== undefined) return verdict(false, problem);
	}
	return verdict(
		true,
		`있음${parsed.sha256 === undefined ? "" : ", sha256 일치"}${parsed.json === undefined ? "" : `, .${parsed.json.path.join(".")} 일치`}`,
	);
}
