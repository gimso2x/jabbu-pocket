import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type JsonNode, JsonSyntaxError, parseJsonLoc } from "./json-loc";

export const DEFAULT_RUNS = 5;
export const DEFAULT_THRESHOLD = 0.8;
const MAX_RUNS = 50;
const MAX_PROMPT_CHARS = 8000;
const MAX_PATTERNS = 50;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEYS = ["id", "prompt", "runs", "threshold", "mustMatch", "mustNotMatch", "hardFail"] as const;
const PATTERN_KEYS = ["mustMatch", "mustNotMatch", "hardFail"] as const;
/** `/body/flags` spelling of a pattern; a bare string is a case-sensitive body. */
const SLASHED = /^\/([\s\S]+)\/([dgimsuvy]*)$/;

export interface EvalScenario {
	id: string;
	prompt: string;
	runs: number;
	threshold: number;
	mustMatch: RegExp[];
	mustNotMatch: RegExp[];
	hardFail: RegExp[];
	/** The file the scenario came from. */
	file: string;
}

/** A scenario file or path the run cannot use; `message` lists every problem as `<file>:<line>:<col>: <reason>`. */
export class EvalFileError extends Error {}

const where = (file: string, node: { line: number; col: number }): string => `${file}:${node.line}:${node.col}`;

function compile(text: string): RegExp {
	const slashed = SLASHED.exec(text);
	return slashed === null ? new RegExp(text) : new RegExp(slashed[1] as string, slashed[2]);
}

function patternList(file: string, key: string, node: JsonNode, errors: string[]): RegExp[] {
	if (node.value.kind !== "array") {
		errors.push(`${where(file, node)}: ${key}는 정규식 문자열의 배열이어야 함`);
		return [];
	}
	if (node.value.items.length > MAX_PATTERNS) errors.push(`${where(file, node)}: ${key}는 ${MAX_PATTERNS}개까지`);
	const out: RegExp[] = [];
	for (const item of node.value.items) {
		if (item.value.kind !== "string" || item.value.text === "") {
			errors.push(`${where(file, item)}: ${key}의 원소는 비어 있지 않은 문자열이어야 함`);
			continue;
		}
		try {
			out.push(compile(item.value.text));
		} catch (error) {
			errors.push(`${where(file, item)}: ${key}의 정규식이 잘못됨 (${(error as Error).message})`);
		}
	}
	return out;
}

function scenarioFrom(file: string, node: JsonNode, errors: string[]): EvalScenario | undefined {
	if (node.value.kind !== "object") {
		errors.push(`${where(file, node)}: 시나리오는 객체여야 함`);
		return undefined;
	}
	const before = errors.length;
	const fields = new Map<string, JsonNode>();
	for (const prop of node.value.props) {
		if (!(KEYS as readonly string[]).includes(prop.key))
			errors.push(`${where(file, prop.keyNode)}: 알 수 없는 키 ${prop.key}`);
		else if (fields.has(prop.key)) errors.push(`${where(file, prop.keyNode)}: 키 ${prop.key}가 두 번 나옴`);
		else fields.set(prop.key, prop.node);
	}
	const text = (key: string, max: number, pattern?: RegExp): string => {
		const field = fields.get(key);
		if (field === undefined) {
			errors.push(`${where(file, node)}: ${key}가 없음`);
			return "";
		}
		if (field.value.kind !== "string" || field.value.text.trim() === "") {
			errors.push(`${where(file, field)}: ${key}는 비어 있지 않은 문자열이어야 함`);
			return "";
		}
		if (field.value.text.length > max || (pattern !== undefined && !pattern.test(field.value.text)))
			errors.push(
				`${where(file, field)}: ${key}가 허용 범위를 벗어남${pattern === undefined ? ` (${max}자까지)` : " (영문·숫자·`._-`, 64자까지)"}`,
			);
		return field.value.text;
	};
	const id = text("id", 64, ID_PATTERN);
	const prompt = text("prompt", MAX_PROMPT_CHARS);
	let runs = DEFAULT_RUNS;
	const runsNode = fields.get("runs");
	if (runsNode !== undefined) {
		const v = runsNode.value;
		if (v.kind !== "number" || !Number.isInteger(v.num) || v.num < 1 || v.num > MAX_RUNS)
			errors.push(`${where(file, runsNode)}: runs는 1~${MAX_RUNS}의 정수여야 함`);
		else runs = v.num;
	}
	let threshold = DEFAULT_THRESHOLD;
	const thresholdNode = fields.get("threshold");
	if (thresholdNode !== undefined) {
		const v = thresholdNode.value;
		if (v.kind !== "number" || v.num < 0 || v.num > 1)
			errors.push(`${where(file, thresholdNode)}: threshold는 0~1의 숫자여야 함`);
		else threshold = v.num;
	}
	const lists = Object.fromEntries(
		PATTERN_KEYS.map((key) => {
			const field = fields.get(key);
			return [key, field === undefined ? [] : patternList(file, key, field, errors)];
		}),
	) as Record<(typeof PATTERN_KEYS)[number], RegExp[]>;
	if (PATTERN_KEYS.every((key) => !fields.has(key)))
		errors.push(`${where(file, node)}: mustMatch·mustNotMatch·hardFail 중 하나는 있어야 함(검사가 없으면 늘 통과)`);
	if (errors.length > before) return undefined;
	return { id, prompt, runs, threshold, ...lists, file };
}

/** The scenarios of one file: a scenario object, or an array of them. Every problem is thrown together. */
export function parseScenarioFile(file: string, source: string): EvalScenario[] {
	let root: JsonNode;
	try {
		root = parseJsonLoc(source);
	} catch (error) {
		if (error instanceof JsonSyntaxError)
			throw new EvalFileError(`${file}:${error.line}:${error.col}: JSON 문법 오류: ${error.message}`);
		throw error;
	}
	const errors: string[] = [];
	const nodes = root.value.kind === "array" ? root.value.items : [root];
	if (nodes.length === 0) errors.push(`${where(file, root)}: 시나리오가 하나도 없음`);
	const scenarios = nodes.flatMap((node) => scenarioFrom(file, node, errors) ?? []);
	if (errors.length > 0) throw new EvalFileError(errors.join("\n"));
	return scenarios;
}

/** An I/O failure on `path` as a file error (exit 2), not a bare Node errno (exit 1). */
const ioError = (path: string, error: unknown): EvalFileError => {
	const code = (error as NodeJS.ErrnoException).code;
	return new EvalFileError(`${path}: 읽을 수 없음${code === undefined ? "" : ` (${code})`}`);
};

function filesUnder(path: string): string[] {
	let stat: ReturnType<typeof statSync> | undefined;
	try {
		stat = statSync(path, { throwIfNoEntry: false });
	} catch (error) {
		throw ioError(path, error);
	}
	if (stat === undefined) throw new EvalFileError(`${path}: 없는 경로`);
	if (!stat.isDirectory()) return [path];
	let names: string[];
	try {
		names = readdirSync(path);
	} catch (error) {
		throw ioError(path, error);
	}
	return names
		.filter((name) => name.endsWith(".json"))
		.sort()
		.map((name) => join(path, name))
		.filter((file) => {
			try {
				return statSync(file).isFile();
			} catch (error) {
				throw ioError(file, error);
			}
		});
}

/** Scenarios of every file under `paths` (a directory means its `*.json`), ids unique across them. */
export function loadScenarios(paths: string[]): EvalScenario[] {
	const files = paths.flatMap(filesUnder);
	if (files.length === 0) throw new EvalFileError(`시나리오 파일이 없음: ${paths.join(", ")}`);
	const errors: string[] = [];
	const scenarios: EvalScenario[] = [];
	const seen = new Map<string, string>();
	for (const file of files) {
		let parsed: EvalScenario[];
		try {
			let source: string;
			try {
				source = readFileSync(file, "utf8");
			} catch (error) {
				throw ioError(file, error);
			}
			parsed = parseScenarioFile(file, source);
		} catch (error) {
			if (!(error instanceof EvalFileError)) throw error;
			errors.push(error.message);
			continue;
		}
		for (const scenario of parsed) {
			const first = seen.get(scenario.id);
			if (first !== undefined) errors.push(`${file}: id ${scenario.id}가 ${first}에도 있음`);
			else seen.set(scenario.id, file);
			scenarios.push(scenario);
		}
	}
	if (errors.length > 0) throw new EvalFileError(errors.join("\n"));
	return scenarios;
}
