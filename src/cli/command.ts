import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { errorCode } from "../attempt";
import { isUnreadableDatabase } from "./db-error";

/** Ends a command early: `line` (then `usage`, a text of its own) goes to stderr and `code` is the exit code. */
export class CliExit extends Error {
	readonly text: string;
	constructor(
		readonly code: number,
		line: string,
		usage = "",
	) {
		super(line);
		this.text = `${line}\n${usage}`;
	}
}

/** A command's own failure: one stderr line, exit 1 unless `code` says otherwise. */
export function fail(line: string, code = 1): never {
	throw new CliExit(code, line);
}

/** An argument mistake: one stderr line, then `usage` when the command shows it; exit 2. */
export function usageError(line: string, usage?: string): never {
	throw new CliExit(2, line, usage);
}

export const out = (line: string): void => void process.stdout.write(`${line}\n`);
export const warn = (line: string): void => void process.stderr.write(`${line}\n`);

/** The errors a command expects from what it runs, as the exit each one means; undefined for any other. */
type Expected = (error: unknown) => CliExit | undefined;

/** A ledger file SQLite cannot read: names the file. */
export const unreadableDatabase =
	(name: string): Expected =>
	(error) =>
		isUnreadableDatabase(error) ? new CliExit(1, `${name}: jabbu.db cannot be opened: ${error.message}`) : undefined;

/** An error of node:util `parseArgs`: unknown option, missing value, `--days -1`. */
export const isParseArgsError = (error: unknown): error is Error =>
	error instanceof Error && errorCode(error)?.startsWith("ERR_PARSE_ARGS_") === true;

/** A mistake `parseArgs` finds is told in its own words, above the command's usage. */
export const badArguments =
	(name: string, usage: string): Expected =>
	(error) =>
		isParseArgsError(error) ? new CliExit(2, `${name}: ${error.message}`, usage) : undefined;

/**
 * An exported command from its body: {@link fail}, {@link usageError} and the `expected` errors become the stderr text
 * and the exit code, so a body only says what goes wrong. Any other error goes on to the entry point. A body that
 * returns no code exits 0.
 */
export function command<A extends unknown[]>(
	body: (...args: A) => Promise<number | undefined>,
	expected?: Expected,
): (...args: A) => Promise<number>;
export function command<A extends unknown[]>(
	body: (...args: A) => number | undefined,
	expected?: Expected,
): (...args: A) => number;
export function command<A extends unknown[]>(
	body: (...args: A) => number | undefined | Promise<number | undefined>,
	expected: Expected = () => undefined,
): (...args: A) => number | Promise<number> {
	const stop = (error: unknown): number => {
		const exit = error instanceof CliExit ? error : expected(error);
		if (exit === undefined) throw error;
		process.stderr.write(exit.text);
		return exit.code;
	};
	return (...args) => {
		try {
			const code = body(...args);
			return code instanceof Promise ? code.then((value) => value ?? 0).catch(stop) : (code ?? 0);
		} catch (error) {
			return stop(error);
		}
	};
}

/** The entry of `verbs` that `sub` names; without one the usage, with an unknown one a one-line usage error. */
export function verbOf<V>(
	name: string,
	verbs: Record<string, V>,
	sub: string | undefined,
	usage: string,
	shown = `<${Object.keys(verbs).join("|")}>`,
): V {
	if (sub === undefined) usageError(`usage: jabbu-pocket ${name} ${shown}`, usage);
	const verb = Object.hasOwn(verbs, sub) ? verbs[sub] : undefined;
	return verb ?? usageError(`${name}: unknown subcommand ${sub} (jabbu-pocket --help)`);
}

/** `parseArgs` for a command that takes at most `max` positional arguments. */
export function parseUpTo<const O extends ParseArgsOptionsConfig>(
	max: number,
	name: string,
	args: string[],
	options: O,
	usage?: string,
) {
	const parsed = parseArgs({ args, options, allowPositionals: true });
	if (parsed.positionals.length > max) usageError(`${name}: too many arguments`, usage);
	return parsed;
}

/** A whole-number option inside `[min, max]`, `fallback` when it was not given; anything else is `problem`. */
export function wholeNumber<F>(
	raw: string | undefined,
	fallback: F,
	problem: string,
	min = 0,
	max = Number.MAX_SAFE_INTEGER,
	usage?: string,
): number | F {
	if (raw === undefined) return fallback;
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	return value >= min && value <= max ? value : usageError(problem, usage);
}

/** Minutes, a fraction allowed. `Number("")` is 0: the text must look like a number. */
export function minutes(raw: string | undefined, fallback: number, problem: string, usage?: string): number {
	if (raw === undefined) return fallback;
	const value = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
	return Number.isFinite(value) ? value : usageError(problem, usage);
}
