#!/usr/bin/env bun
// Usage: bun run test:related [--base <ref>]   (기본 기준은 origin/main)
// merge-base <base> HEAD부터 지금 워킹 트리까지 바뀐 파일에 걸린 테스트만 고릅니다. 전체 스위트는 CI가 돌립니다.
// 고르는 순서: 바뀐 테스트 → 직접 import → test/ 헬퍼 경유 → import를 한 층씩 거슬러 올라감 → 문자열에 파일 이름 → 저장소 폴더 훑기.
import { readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { scanImportSpecifiers } from "../src/dev/check-layers";

const DEFAULT_BASE = "origin/main";
/** 바뀐 소스를 import(또는 이름으로 참조)하는 헬퍼가 이보다 많은 테스트에 닿으면 건너뜁니다. */
const SHARED_HELPER_LIMIT = 20;
const FULL_RUN_FILES: ReadonlySet<string> = new Set([
	"package.json",
	"bun.lock",
	"bunfig.toml",
	"tsconfig.json",
	"test/preload.ts",
	"scripts/heavy-run",
]);
const REASONS = ["changed", "direct", "helper", "climbed", "named", "scanned"] as const;
type Reason = (typeof REASONS)[number];

const CODE_FILE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".json"];
const READDIR_CALLS: ReadonlySet<string> = new Set(["readdirSync", "readdir"]);
/** 폴더를 훑을 수 있는 파일의 흔적. 파싱은 이 흔적이나 바뀐 파일 이름이 있는 파일만 합니다. */
const SCAN_HINT = /readdir|Glob\b|ls-files|["'`]grep["'`]/;
const SPAWN_CALL = /spawn|exec/i;
/** 자기 위치에서 경로를 만드는 소스의 흔적(`import.meta.main`은 아닙니다). */
const META_PATH = /import\.meta\.(?:dir|dirname|path|filename|url)\b/;
/** 긴 글자를 낱말로 가르는 문자. */
const WORD_BREAK = /[\s"'`=:;,()<>|&{}]+/;

export interface Selection {
	/** 전체 스위트를 돌려야 하는 이유. */
	full?: string;
	total: number;
	changed: string[];
	/** 고른 테스트와 처음 걸린 이유. */
	selected: Map<string, Reason>;
	skippedHelpers: { helper: string; tests: number }[];
}

type Node = { type: string; [key: string]: unknown };
type Scope = { vars: Map<string, Node | null>; parent?: Scope };
/** 문자열에 담긴 파일 이름. exact면 저장소 상대 경로 그 자체, 아니면 경로 꼬리(폴더 없는 이름은 저장소에 하나일 때만)가 맞아야 합니다. */
type NameRef = { path: string; exact: boolean };
type FolderScan = { dir: string; match?: (relative: string) => boolean };
interface Module {
	program: Node;
	top: Scope;
	imports: Map<string, { spec: string; name: string }>;
}
interface Facts {
	names: NameRef[];
	scans: FolderScan[];
	mocked: string[];
}

const isNode = (value: unknown): value is Node =>
	typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : []);
const child = (node: Node, key: string): Node | undefined => (isNode(node[key]) ? (node[key] as Node) : undefined);
function childNodes(node: Node): Node[] {
	const found: Node[] = [];
	for (const key in node) {
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) if (isNode(item)) found.push(item);
		} else if (isNode(value)) found.push(value);
	}
	return found;
}
const stringValue = (node: Node | undefined): string | undefined =>
	node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

/** 실행하면 아무것도 읽지 않는 노드: `import type`, 지정자가 전부 `type`인 import·export, `import("…")` 타입. */
function isTypeOnly(node: Node): boolean {
	if (node.type === "TSImportType") return true;
	if (!/^(?:ImportDeclaration|Export(?:Named|All)Declaration)$/.test(node.type) || !isNode(node.source)) return false;
	if (node.importKind === "type" || node.exportKind === "type") return true;
	const specifiers = nodes(node.specifiers);
	return specifiers.length > 0 && specifiers.every((one) => one.importKind === "type" || one.exportKind === "type");
}

/** `join`, `path.join`, `Bun.spawn`의 끝 이름. */
function calleeName(call: Node): string {
	const callee = child(call, "callee");
	const target = callee?.type === "MemberExpression" ? child(callee, "property") : callee;
	return typeof target?.name === "string" ? target.name : "";
}

function property(object: Node | undefined, key: string): Node | undefined {
	if (object?.type !== "ObjectExpression") return undefined;
	const found = nodes(object.properties).find((entry) => child(entry, "key")?.name === key);
	return found === undefined ? undefined : child(found, "value");
}

/** `import.meta.<name>`이면 name. */
function importMeta(node: Node): string | undefined {
	if (node.type !== "MemberExpression" || child(node, "object")?.type !== "MetaProperty") return undefined;
	return child(node, "property")?.name as string | undefined;
}

function declare(scope: Scope, statement: Node): void {
	const declaration = statement.type === "ExportNamedDeclaration" ? child(statement, "declaration") : statement;
	if (declaration?.type !== "VariableDeclaration") return;
	for (const declarator of nodes(declaration.declarations)) {
		const id = child(declarator, "id");
		// `let`은 나중에 다른 값이 들어가므로 `const`만 값을 압니다.
		const init = declaration.kind === "const" ? (child(declarator, "init") ?? null) : null;
		if (typeof id?.name === "string") scope.vars.set(id.name, init);
	}
}

/** 노드가 여는 스코프(열지 않으면 받은 스코프). 매개변수처럼 값을 모르는 이름은 null로 가립니다. */
function enterScope(node: Node, parent: Scope): Scope {
	if (node.params === undefined && !/^(?:BlockStatement|StaticBlock|CatchClause|For)/.test(node.type)) return parent;
	const params = node.type === "CatchClause" ? [child(node, "param")].filter(isNode) : nodes(node.params);
	const isBlock = node.type === "BlockStatement" || node.type === "StaticBlock";
	const loop = node.type.startsWith("For") ? (child(node, "left") ?? child(node, "init")) : undefined;
	if (!isBlock && params.length === 0 && loop === undefined) return parent;
	const scope: Scope = { vars: new Map(), parent };
	const hide = (pattern: Node): void => {
		if (pattern.type === "Identifier") scope.vars.set(pattern.name as string, null);
		for (const inner of childNodes(pattern)) hide(inner);
	};
	for (const param of params) hide(param);
	if (loop !== undefined) hide(loop);
	if (isBlock) for (const statement of nodes(node.body)) declare(scope, statement);
	return scope;
}

/** 저장소의 지금 파일과 지운 파일(merge-base에는 있던 것)을 알고, 파일마다 한 번만 읽고 파싱합니다. */
class Repo {
	readonly #root: string;
	readonly #current: ReadonlySet<string>;
	readonly #known: ReadonlySet<string>;
	readonly #sources = new Map<string, string>();
	readonly #modules = new Map<string, Module>();
	readonly #facts = new Map<string, Facts>();
	readonly #targets = new Map<string, ReadonlySet<string>>();
	readonly #runtimeTargets = new Map<string, ReadonlySet<string>>();
	readonly #importers = new Map<string, string[]>();
	readonly #code: readonly string[];

	constructor(root: string, current: ReadonlySet<string>, deleted: readonly string[]) {
		this.#root = root;
		this.#current = current;
		this.#known = new Set([...current, ...deleted]);
		this.#code = [...current].filter((file) => CODE_FILE.test(file) && /^(?:src|scripts|test)\/|\.test\.ts$/.test(file));
	}

	source(file: string): string {
		let text = this.#sources.get(file);
		if (text === undefined) {
			text = readFileSync(join(this.#root, file), "utf8");
			this.#sources.set(file, text);
		}
		return text;
	}

	/**
	 * 지금 있는 코드 파일 중 `target`을 import(`mock.module` 포함)하는 파일. 지정자가 있을 법한 파일만 훑습니다.
	 * `runtime`이면 타입만 읽는 파일은 뺍니다.
	 */
	importers(target: string, runtime = false): string[] {
		if (runtime) return this.importers(target).filter((file) => this.#imports(file, true).has(target));

		let found = this.#importers.get(target);
		if (found !== undefined) return found;
		const stem = posix.basename(target).replace(CODE_FILE, "");
		// `index`는 폴더 이름(또는 `.`·`..`)으로도 가리킵니다.
		const words = stem === "index" ? [stem, posix.basename(posix.dirname(target))] : [stem];
		const hint = new RegExp(
			`/(?:${words.map(escapeRegExp).join("|")})(?:\\.[a-z]+)?["'\`]${stem === "index" ? "|[\"']\\.\\.?/?[\"']" : ""}`,
		);
		found = this.#code.filter((file) => {
			if (file === target || !hint.test(this.source(file))) return false;
			return this.#imports(file).has(target);
		});
		this.#importers.set(target, found);
		return found;
	}

	/** 타입만 읽는 구문을 지운 소스. */
	#executed(file: string): string {
		const text = this.source(file);
		if (!/\btype(?:of)?\b/.test(text)) return text;
		const cuts: Node[] = [];
		const visit = (node: Node): void => {
			if (isTypeOnly(node)) cuts.push(node);
			else for (const next of childNodes(node)) visit(next);
		};
		visit(this.#module(file).program);
		let kept = "";
		let at = 0;
		for (const cut of cuts.sort((a, b) => (a.start as number) - (b.start as number))) {
			// 타입 자리에 남아도 파싱되는 낱말로 바꿉니다.
			kept += `${text.slice(at, cut.start as number)}${cut.type === "TSImportType" ? "never" : ";"}`;
			at = cut.end as number;
		}
		return kept + text.slice(at);
	}

	#imports(file: string, runtime = false): ReadonlySet<string> {
		const cache = runtime ? this.#runtimeTargets : this.#targets;
		let found = cache.get(file);
		if (found !== undefined) return found;
		let specs: string[];
		try {
			specs = scanImportSpecifiers(runtime ? this.#executed(file) : this.source(file));
		} catch (error) {
			const first = (error as { errors?: { message: string }[] }).errors?.[0] ?? (error as Error);
			throw unparsable(file, first.message);
		}
		if (file.startsWith("test/") && this.source(file).includes("mock.module")) specs.push(...this.facts(file).mocked);
		found = new Set(specs.map((spec) => this.resolve(file, spec)).filter((to) => to !== undefined));
		cache.set(file, found);
		return found;
	}

	/** 상대 지정자를 저장소 파일로. 지금 있는 파일이 지운 파일보다 먼저입니다. */
	resolve(from: string, spec: string): string | undefined {
		if (!spec.startsWith(".")) return undefined;
		const path = posix.join(posix.dirname(from), spec);
		const candidates = [
			path,
			...EXTENSIONS.map((ext) => path + ext),
			...EXTENSIONS.map((ext) => `${path}/index${ext}`),
			path.replace(/\.js$/, ".ts"),
		];
		return (
			candidates.find((candidate) => this.#current.has(candidate)) ??
			candidates.find((candidate) => this.#known.has(candidate))
		);
	}

	#module(file: string): Module {
		let module = this.#modules.get(file);
		if (module !== undefined) return module;
		const parsed = parseSync(file, this.source(file));
		const failure = parsed.errors.find((error) => error.severity === "Error");
		if (failure !== undefined) throw unparsable(file, failure.message);
		const program = parsed.program as unknown as Node;
		module = { program, top: { vars: new Map() }, imports: new Map() };
		for (const statement of nodes(program.body)) {
			declare(module.top, statement);
			if (statement.type !== "ImportDeclaration") continue;
			const spec = stringValue(child(statement, "source"));
			if (spec === undefined) continue;
			for (const specifier of nodes(statement.specifiers)) {
				const local = child(specifier, "local")?.name;
				const imported = child(specifier, "imported")?.name;
				if (typeof local === "string" && typeof imported === "string")
					module.imports.set(local, { spec, name: imported });
			}
		}
		this.#modules.set(file, module);
		return module;
	}

	/**
	 * 경로 식의 값. `import.meta`에 닿으면 절대 경로, 글자만 이어 붙였으면 상대 경로(= 저장소 루트 기준)이고,
	 * 임시 디렉터리처럼 실행해야 알 수 있는 값은 undefined입니다.
	 */
	#evaluate(file: string, node: Node | undefined, scope: Scope, depth = 0): string | undefined {
		if (node === undefined || depth > 12) return undefined;
		const next = (inner: Node | undefined) => this.#evaluate(file, inner, scope, depth + 1);
		const here = posix.join(this.#root, file);
		if (node.type === "Literal") return stringValue(node);
		const meta = importMeta(node);
		if (meta === "dir" || meta === "dirname") return posix.dirname(here);
		if (meta === "path" || meta === "filename" || meta === "url") return here;
		if (node.type === "Identifier") {
			const name = node.name as string;
			for (let at: Scope | undefined = scope; at !== undefined; at = at.parent) {
				const init = at.vars.get(name);
				if (init !== undefined) return init === null ? undefined : this.#evaluate(file, init, at, depth + 1);
			}
			const binding = this.#module(file).imports.get(name);
			const from = binding === undefined ? undefined : this.resolve(file, binding.spec);
			if (binding === undefined || from === undefined || !this.#current.has(from) || !CODE_FILE.test(from))
				return undefined;
			const top = this.#module(from).top;
			return this.#evaluate(from, top.vars.get(binding.name) ?? undefined, top, depth + 1);
		}
		if (node.type === "TemplateLiteral") {
			const parts = nodes(node.expressions).map(next);
			if (parts.includes(undefined)) return undefined;
			return nodes(node.quasis)
				.map((quasi, i) => `${(quasi.value as { cooked?: string }).cooked ?? ""}${parts[i] ?? ""}`)
				.join("");
		}
		if (node.type === "MemberExpression" && child(node, "property")?.name === "pathname")
			return next(child(node, "object"));
		if (node.type === "NewExpression" && calleeName(node) === "URL") {
			const [relative, base] = nodes(node.arguments);
			const from = next(base);
			const to = next(relative);
			return from === undefined || to === undefined ? undefined : posix.resolve(posix.dirname(from), to);
		}
		if (node.type !== "CallExpression") return undefined;
		const name = calleeName(node);
		const values = nodes(node.arguments).map(next);
		if (name === "fileURLToPath") return values[0];
		if (values.includes(undefined)) return undefined;
		const paths = values as string[];
		if (name === "join") return posix.join(...paths);
		if (name === "resolve" && paths.length > 0) return posix.resolve(this.#root, ...paths);
		if (name === "dirname" && paths[0] !== undefined) return posix.dirname(paths[0]);
		return undefined;
	}

	/** 경로 값을 저장소 상대 경로로. 저장소 밖이면 undefined, 루트는 빈 문자열. */
	#inside(path: string | undefined): string | undefined {
		if (path === undefined) return undefined;
		const relative = posix.relative(this.#root, posix.resolve(this.#root, path));
		return relative === ".." || relative.startsWith("../") ? undefined : relative;
	}

	#gitScan(file: string, call: Node, scope: Scope): FolderScan[] {
		let args = nodes(call.arguments);
		let cwd: Node | undefined;
		let words: Node[];
		const spawns = SPAWN_CALL.test(calleeName(call));
		if (spawns && args[0]?.type === "ObjectExpression") {
			cwd = property(args[0], "cwd");
			words = nodes(property(args[0], "cmd")?.elements);
		} else if (spawns && args[0]?.type === "ArrayExpression") {
			cwd = property(args[1], "cwd");
			words = nodes(args[0].elements);
		} else if (spawns && stringValue(args[0]) === "git") {
			cwd = property(args[2], "cwd");
			words = [args[0] as Node, ...nodes(args[1]?.elements)];
		} else {
			// `git(REPO, "ls-files", …)` 같은 래퍼: 첫 인자가 작업 디렉터리입니다.
			cwd = args[0];
			args = args.slice(1);
			words = [{ type: "Literal", value: "git" }, ...args];
		}
		if (stringValue(words[0]) !== "git") return [];
		const at = words.findIndex((word) => ["ls-files", "grep"].includes(stringValue(word) ?? ""));
		if (at < 0) return [];
		const dashC = words.findIndex((word) => stringValue(word) === "-C");
		if (dashC >= 0 && dashC < at) cwd = words[dashC + 1];
		const dir = cwd === undefined ? "" : this.#inside(this.#evaluate(file, cwd, scope));
		if (dir === undefined) return [];
		const rest = words.slice(at + 1);
		const separator = rest.findIndex((word) => stringValue(word) === "--");
		let specs: Node[] = [];
		if (separator >= 0) specs = rest.slice(separator + 1);
		else if (stringValue(words[at]) === "ls-files")
			specs = rest.filter((word) => !(stringValue(word) ?? "").startsWith("-"));
		if (specs.length === 0) return [{ dir }];
		// 값을 모르는 pathspec은 파일 몇 개를 묻는 것이라 폴더 훑기로 치지 않습니다.
		return specs.flatMap((spec) => {
			const value = stringValue(spec);
			if (value === undefined) return [];
			if (!/[*?]/.test(value))
				return [{ dir: posix.join(dir, value).replace(/\/$/, "").replace(/^\.$/, "") }];
			// git의 와일드카드는 `/`도 넘습니다.
			const source = [...posix.normalize(value)]
				.map((char) => (char === "*" ? ".*" : char === "?" ? "." : escapeRegExp(char)))
				.join("");
			const pattern = new RegExp(`^${source}$`);
			return [{ dir, match: (relative: string) => pattern.test(relative) }];
		});
	}

	#scans(file: string, node: Node, scope: Scope): FolderScan[] {
		if (node.type !== "CallExpression") return [];
		const name = calleeName(node);
		const [first] = nodes(node.arguments);
		const scanAt = (where: Node | undefined, pattern: string | undefined): FolderScan[] => {
			const option = where?.type === "ObjectExpression" ? property(where, "cwd") : where;
			const dir = option === undefined ? "" : this.#inside(this.#evaluate(file, option, scope));
			if (dir === undefined) return [];
			if (pattern === undefined) return [{ dir }];
			const glob = new Bun.Glob(pattern.replace(/^(?:\.\/)+/, ""));
			return [{ dir, match: (relative) => glob.match(relative) }];
		};
		if (READDIR_CALLS.has(name)) return first === undefined ? [] : scanAt(first, undefined);
		if (name === "scan" || name === "scanSync") {
			const callee = child(node, "callee");
			let glob = callee === undefined ? undefined : child(callee, "object");
			for (let at: Scope | undefined = scope; glob?.type === "Identifier" && at !== undefined; at = at.parent)
				glob = at.vars.get(glob.name as string) ?? glob;
			if (glob?.type !== "NewExpression" || calleeName(glob) !== "Glob") return [];
			return scanAt(first, stringValue(nodes(glob.arguments)[0]));
		}
		return this.#gitScan(file, node, scope);
	}

	/** 파일의 문자열 속 파일 이름, 저장소 폴더 훑기, `mock.module` 지정자(주석은 AST에 없습니다). */
	facts(file: string): Facts {
		const cached = this.#facts.get(file);
		if (cached !== undefined) return cached;
		const facts: Facts = { names: [], scans: [], mocked: [] };
		this.#facts.set(file, facts);
		const word = (text: string) => {
			const path = text.replace(/^(?:\.{0,2}\/)+/, "");
			if (path !== "") facts.names.push({ path, exact: false });
		};
		// 명령줄처럼 긴 글자는 통째로, 그리고 그 안의 `/`가 든 낱말로도 봅니다.
		const literal = (text: string) => {
			word(text);
			if (WORD_BREAK.test(text)) for (const part of text.split(WORD_BREAK)) if (part.includes("/")) word(part);
		};
		const anchored = (node: Node, scope: Scope): boolean => {
			const value = this.#evaluate(file, node, scope);
			const path = value?.startsWith("/") ? this.#inside(value) : undefined;
			if (path === undefined) return false;
			facts.names.push({ path, exact: true });
			return true;
		};
		const visit = (node: Node, outer: Scope): void => {
			const scope = enterScope(node, outer);
			facts.scans.push(...this.#scans(file, node, scope));
			const name = node.type === "CallExpression" || node.type === "NewExpression" ? calleeName(node) : "";
			const args = nodes(node.arguments);
			if (name === "module" && child(child(node, "callee") as Node, "object")?.name === "mock") {
				const spec = stringValue(args[0]);
				if (spec !== undefined) facts.mocked.push(spec);
			}
			if (name === "join" || name === "resolve" || name === "URL") {
				// 조각난 경로는 이어 붙여 한 이름으로 봅니다: join(x, "src", "main.ts") → src/main.ts
				if (anchored(node, scope)) {
					for (const arg of args) if (stringValue(arg) === undefined) visit(arg, scope);
					return;
				}
				const tail: string[] = [];
				while (stringValue(args.at(-1)) !== undefined) tail.unshift(stringValue(args.pop()) as string);
				if (tail.length > 0) literal(posix.join(...tail));
				const callee = child(node, "callee");
				for (const part of [...(callee ? [callee] : []), ...args]) visit(part, scope);
				return;
			}
			if (node.type === "TemplateLiteral") {
				const whole = anchored(node, scope);
				for (const quasi of nodes(node.quasis)) {
					const text = (quasi.value as { cooked?: string }).cooked ?? "";
					// 뒤에 인자가 붙은 명령줄은 전체가 경로 하나가 아니므로 조각도 봅니다.
					if (!whole || /\s/.test(text)) literal(text);
				}
			}
			const value = stringValue(node);
			if (value !== undefined) literal(value);
			for (const next of childNodes(node)) visit(next, scope);
		};
		const { program, top } = this.#module(file);
		visit(program, top);
		return facts;
	}
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	return { ok: result.success, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function gitPaths(root: string, args: string[]): string[] {
	const result = git(root, args);
	if (!result.ok) throw new Error(`git ${args.join(" ")} 실패: ${result.stderr.trim()}`);
	return result.stdout.split("\0").filter(Boolean);
}

const unparsable = (file: string, reason: string): Error =>
	new Error(`${file} 파싱 실패: ${reason.split("\n")[0]}`);
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isTest = (file: string): boolean => file.endsWith(".test.ts");
const isSource = (file: string): boolean => /^(?:src|scripts)\//.test(file) && !isTest(file);
const isHelper = (file: string): boolean => file.startsWith("test/") && !isTest(file);
const under = (scan: FolderScan, file: string): boolean => {
	if (scan.dir !== "" && file !== scan.dir && !file.startsWith(`${scan.dir}/`)) return false;
	return scan.match === undefined || scan.match(scan.dir === "" ? file : file.slice(scan.dir.length + 1));
};

/** `root` 저장소에서 `base`와의 merge-base 이후 바뀐 파일에 걸린 테스트를 고릅니다. */
export function selectRelatedTests(root: string, base: string = DEFAULT_BASE): Selection {
	const listed = gitPaths(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
	const current = new Set(listed.filter((file) => statSync(join(root, file), { throwIfNoEntry: false })?.isFile()));
	const tests = [...current].filter(isTest).sort();
	const selection: Selection = {
		total: tests.length,
		changed: [],
		selected: new Map(),
		skippedHelpers: [],
	};
	const mergeBase = git(root, ["merge-base", base, "HEAD"]);
	if (!mergeBase.ok) return { ...selection, full: `기준 '${base}'와의 merge-base를 찾지 못함` };
	const changed = [
		...new Set([
			...gitPaths(root, ["diff", "--name-only", "-z", "--no-renames", mergeBase.stdout.trim()]),
			...gitPaths(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
		]),
	].sort();
	selection.changed = changed;
	const trigger = changed.find((file) => FULL_RUN_FILES.has(file) || file.startsWith(".github/"));
	if (trigger !== undefined) return { ...selection, full: `${trigger} 변경` };
	if (changed.length === 0) return selection;

	const deleted = changed.filter((file) => !current.has(file));
	const repo = new Repo(root, current, deleted);
	/** 둘 이상의 파일이 쓰는 이름: 폴더 없이 적힌 `README.md` 같은 글자는 어느 파일인지 알 수 없습니다. */
	const basenames = new Set<string>();
	const shared = new Set<string>();
	for (const file of [...current, ...deleted]) {
		const name = posix.basename(file);
		(basenames.has(name) ? shared : basenames).add(name);
	}
	const names = (ref: NameRef, file: string): boolean =>
		ref.exact ? ref.path === file : !shared.has(ref.path) && (ref.path === file || file.endsWith(`/${ref.path}`));
	/** import로는 안 보이는 참조(테스트·헬퍼가 이름으로 부르는 헬퍼, 소스가 경로로 여는 파일): 대상 → 참조하는 파일들. */
	const referrers = new Map<string, string[]>();
	const link = (from: string, to: string) => {
		if (from !== to) referrers.set(to, [...(referrers.get(to) ?? []), from]);
	};
	const sources = changed.filter((file) => !file.startsWith("test/") && !isTest(file));
	const changedHelpers = changed.filter(isHelper);
	// 소스가 자기 위치로 가리키는 파일(Worker의 `new URL`, 읽는 .html·.json)은 그 소스를 import하는 쪽으로 봅니다.
	for (const file of current) {
		if (!isSource(file) || !CODE_FILE.test(file) || !META_PATH.test(repo.source(file))) continue;
		for (const ref of repo.facts(file).names) if (ref.exact && isSource(ref.path)) link(file, ref.path);
	}
	const importersOf = (file: string, runtime = false): string[] => [
		...repo.importers(file, runtime),
		...(referrers.get(file) ?? []),
	];

	/** `targets` 중 파일이 이름으로 가리키는 것. 파일 이름이 글자로 있을 때만 그 파일의 문자열을 들여다봅니다. */
	const namedIn = (targets: readonly string[]): ((file: string) => string[]) => {
		const bases = targets.map((target) => posix.basename(target));
		// 대부분의 파일은 어느 이름도 없으므로 한 번에 거릅니다.
		const any = new RegExp(bases.map(escapeRegExp).join("|") || "(?!)");
		return (file) => {
			const text = repo.source(file);
			if (!any.test(text)) return [];
			const mentioned = targets.filter((_, i) => text.includes(bases[i] as string));
			const refs = repo.facts(file).names;
			return mentioned.filter((target) => refs.some((ref) => names(ref, target)));
		};
	};
	const helpers = [...current].filter((file) => isHelper(file) && CODE_FILE.test(file));
	const namedHelpers = namedIn([...new Set([...[...current].filter(isHelper), ...changedHelpers])]);
	for (const file of current) {
		if (!(isTest(file) || file.startsWith("test/")) || !CODE_FILE.test(file)) continue;
		for (const target of namedHelpers(file)) link(file, target);
	}

	const add = (file: string, reason: Reason) => {
		if (current.has(file) && isTest(file) && !selection.selected.has(file)) selection.selected.set(file, reason);
	};
	for (const file of changed) add(file, "changed");
	for (const file of sources) {
		if (!isSource(file)) continue;
		for (const importer of importersOf(file)) add(importer, "direct");
	}

	/** 헬퍼끼리의 import를 따라 `start`에 닿는 테스트. */
	const reach = (start: string): string[] => {
		const seen = new Set([start]);
		for (const at of seen) if (!isTest(at)) for (const from of importersOf(at)) if (from.startsWith("test/")) seen.add(from);
		return [...seen].filter((file) => isTest(file) && current.has(file));
	};
	/** 헬퍼를 거쳐 닿는 테스트. 공용 헬퍼는 건너뛰고 적어 둡니다. */
	const through = (helper: string): string[] => {
		const reached = reach(helper);
		if (reached.length <= SHARED_HELPER_LIMIT) return reached;
		if (!selection.skippedHelpers.some((skipped) => skipped.helper === helper))
			selection.skippedHelpers.push({ helper, tests: reached.length });
		return [];
	};
	for (const file of changedHelpers) for (const test of reach(file)) add(test, "helper");
	const sourceImporters = new Set(sources.flatMap((file) => importersOf(file)).filter(isHelper));
	const namedSources = namedIn(sources);
	for (const helper of helpers) if (namedSources(helper).length > 0) sourceImporters.add(helper);
	for (const helper of [...sourceImporters].sort()) for (const test of through(helper)) add(test, "helper");

	/** 직접 테스트가 없으면 import를 한 층씩 거슬러, 처음 테스트가 걸리는 층에서 멈춥니다. */
	const climb = (file: string, runtime: boolean): void => {
		if (importersOf(file, runtime).some(isTest)) return;
		const up = (from: string) => importersOf(from, runtime);
		const seen = new Set([file]);
		let layer = [file];
		while (layer.length > 0) {
			layer = [...new Set(layer.flatMap(up))].filter((from) => !seen.has(from) && !from.startsWith("test/"));
			for (const from of layer) seen.add(from);
			// 그 층을 작은 헬퍼로 거쳐 쓰는 테스트도 같은 층의 테스트입니다(CLI를 헬퍼로 부르는 테스트).
			const users = [...new Set(layer.flatMap(up))];
			const found = users.flatMap((from) => (isTest(from) ? [from] : isHelper(from) ? through(from) : []));
			if (found.length === 0) continue;
			for (const test of found) add(test, "climbed");
			break;
		}
	};
	// 타입만 읽는 쪽은 소스를 실행하지 않으므로, 거기서 멈춘 뒤에도 값으로 import하는 쪽을 따로 거슬러 올라갑니다.
	for (const file of sources) if (isSource(file)) for (const runtime of [false, true]) climb(file, runtime);

	const namedChanges = namedIn(changed);
	for (const file of tests) if (namedChanges(file).length > 0) add(file, "named");
	for (const file of tests) {
		if (!SCAN_HINT.test(repo.source(file))) continue;
		if (repo.facts(file).scans.some((scan) => changed.some((target) => under(scan, target)))) add(file, "scanned");
	}
	return selection;
}

/** 실행 전에 찍는 줄들. */
function report(selection: Selection): string {
	const { total, selected, full, changed, skippedHelpers } = selection;
	if (full !== undefined) return `related: full suite ${total}/${total} files (${full})`;
	const counts = REASONS.map((reason) => [reason, [...selected.values()].filter((r) => r === reason).length] as const)
		.filter(([, count]) => count > 0)
		.map(([reason, count]) => `${reason} ${count}`);
	const why =
		selected.size > 0
			? `(${counts.join(", ")})`
			: changed.length > 0
				? `— 관련 테스트 없음 (변경: ${changed.join(", ")})`
				: "— 변경된 파일 없음";
	const lines = [`related: ${selected.size}/${total} files ${why}`];
	if (skippedHelpers.length > 0)
		lines.push(
			`공용 헬퍼 ${skippedHelpers.length}개 건너뜀(테스트 ${SHARED_HELPER_LIMIT}개 초과): ${skippedHelpers
				.map(({ helper, tests }) => `${basename(helper)}(${tests})`)
				.join(", ")}`,
		);
	return lines.join("\n");
}

async function main(argv: string[]): Promise<number> {
	if (argv.length > 0 && (argv.length !== 2 || argv[0] !== "--base")) {
		process.stderr.write("usage: bun run test:related [--base <ref>]\n");
		return 2;
	}
	const top = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
	if (!top.ok) {
		process.stderr.write(`test:related: git 저장소가 아닙니다: ${top.stderr.trim()}\n`);
		return 2;
	}
	const root = top.stdout.replace(/\n$/, "");
	let selection: Selection;
	try {
		selection = selectRelatedTests(root, argv[1]);
	} catch (error) {
		process.stderr.write(`test:related: ${(error as Error).message.split("\n")[0]}\n`);
		return 1;
	}
	console.log(report(selection));
	if (selection.full === undefined && selection.selected.size === 0) return 0;
	const jobs = Math.min(8, Math.max(3, availableParallelism()));
	const files = selection.full === undefined ? [...selection.selected.keys()].sort().map((file) => `./${file}`) : [];
	const run = Bun.spawn([join(import.meta.dir, "heavy-run"), "--", "bun", "test", `--parallel=${jobs}`, ...files], {
		cwd: root,
		stdio: ["inherit", "inherit", "inherit"],
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => run.kill(signal));
	return await run.exited;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
