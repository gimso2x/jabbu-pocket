// 호스트 도구 정의의 `parameters.properties` 키와 실행 함수가 읽는 `params.<이름>`을 AST로 대조한다.
// 스키마에 없는 이름을 읽거나 선언만 하고 읽지 않는 이름이 있으면 실패한다. 일부러 선언만 남긴 속성은
// 그 속성에 `// unused-param: <이유>` 표지를 붙인다. 표지는 키가 줄 맨 앞에 있는 그 줄(키 뒤)이나
// 바로 앞의 주석만 있는 줄에 둔다. 이웃 속성의 줄 끝 주석이나 값 안 주석은 인정하지 않는다.
// `params`를 통째로 넘긴 함수는 같은 파일이나 import 한 단계(재수출은 건너뜀)까지 어휘 범위대로 따라가 키를 모은다.
// 객체·배열·생성자 인자에 담거나 깊이 한계를 넘는 등 따라갈 수 없으면 조용히 넘기지 않고 실패한다.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync, visitorKeys } from "oxc-parser";

interface AstNode extends Record<string, unknown> {
	type: string;
	start: number;
	end: number;
}

type Flow = { object: boolean; keys?: ReadonlySet<string> };
type Binding =
	| { kind: "object" }
	| { kind: "keys"; keys: ReadonlySet<string> }
	| { kind: "none" }
	| { kind: "fn"; fn: AstNode; scope: Scope };

// 어휘 범위 사슬. 선언은 현재 블록에, 대입은 선언된 범위에 합류(join)한다.
class Scope {
	readonly vars = new Map<string, Binding>();
	constructor(
		readonly parent?: Scope,
		readonly isFunction = false,
	) {}

	lookup(name: string): Binding | undefined {
		for (let scope: Scope | undefined = this; scope; scope = scope.parent) {
			const found = scope.vars.get(name);
			if (found) return found;
		}
		return undefined;
	}

	declare(name: string, binding: Binding): void {
		this.vars.set(name, binding);
	}

	declareVar(name: string, binding: Binding): void {
		let scope: Scope = this;
		while (!scope.isFunction && scope.parent) scope = scope.parent;
		scope.vars.set(name, binding);
	}

	assign(name: string, binding: Binding): void {
		for (let scope: Scope | undefined = this; scope; scope = scope.parent) {
			const old = scope.vars.get(name);
			if (!old) continue;
			scope.vars.set(name, bindingOf(mergedFlow(flowFromBinding(old), flowFromBinding(binding))));
			return;
		}
	}
}

const NO_FLOW: Flow = { object: false };
const OBJECT_FLOW: Flow = { object: true };
const UNUSED_MARKER = /\/\/\s*unused-param:\s*\S/;
const MAX_CALL_DEPTH = 24;
const MAX_EXPORT_HOPS = 8;
const DEFAULT_KEY = "*default*";
const TS_FILE = /\.tsx?$/;
const ITERATION_METHODS: Record<string, true> = {
	some: true,
	every: true,
	forEach: true,
	find: true,
	findIndex: true,
	filter: true,
	map: true,
	flatMap: true,
};
const SAFE_BUILTINS: Record<string, true> = {
	"Object.keys": true,
	"Object.values": true,
	"Object.entries": true,
	"Object.hasOwn": true,
	"Object.getOwnPropertyNames": true,
	"Object.isFrozen": true,
	"Object.freeze": true,
	"Array.isArray": true,
	"JSON.stringify": true,
};

export type ToolParamIssueKind = "undeclared" | "unused" | "unfollowed" | "dynamic-key" | "schema" | "parse";

export interface ToolParamIssue {
	file: string;
	line: number;
	tool: string;
	name: string;
	kind: ToolParamIssueKind;
	detail: string;
}

export interface ToolCheckSummary {
	file: string;
	line: number;
	name: string;
	schemaKeys: string[];
	readKeys: string[];
}

export interface ToolParamsReport {
	tools: ToolCheckSummary[];
	issues: ToolParamIssue[];
}

interface ImportRef {
	source: string;
	imported: string;
}

interface ModuleInfo {
	abs: string;
	rel: string;
	source: string;
	program: AstNode;
	lineStarts: number[];
	// 최상위 선언만 담는다. 중첩 함수는 어휘 범위(Scope)로 찾는다.
	functions: Map<string, AstNode>;
	consts: Map<string, AstNode>;
	imports: Map<string, ImportRef>;
	namespaces: Map<string, string>;
	// export 이름 → 같은 파일 안 지역 이름 (`export { a as b }`, `export default name`)
	aliases: Map<string, string>;
	reexports: Map<string, ImportRef>;
	exportAll: string[];
}

interface ScanState {
	root: string;
	cache: Map<string, ModuleInfo | null>;
	parseIssues: Map<string, ToolParamIssue>;
}

interface ReturnFrame {
	object: boolean;
	keys: Set<string> | undefined;
}

interface SchemaKeyInfo {
	file: string;
	line: number;
	marked: boolean;
}

interface ToolRun {
	toolName: string;
	state: ScanState;
	schema: Map<string, SchemaKeyInfo>;
	readNames: Set<string>;
	issues: ToolParamIssue[];
	issueKeys: Set<string>;
}

interface EvalCtx {
	run: ToolRun;
	mod: ModuleInfo;
	hop: number;
	stack: Map<string, ReturnFrame>;
	depth: number;
	returnFrame: ReturnFrame;
}

interface ResolvedFunction {
	fn: AstNode;
	mod: ModuleInfo;
	hop: number;
	scope: Scope;
}

interface ExportRef {
	mod: ModuleInfo;
	name: string;
	hop: number;
}

interface ResolvedExpr {
	expr: AstNode;
	mod: ModuleInfo;
	hop: number;
}

function asNode(value: unknown): AstNode | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const candidate = value as { type?: unknown; start?: unknown; end?: unknown };
	if (typeof candidate.type !== "string" || typeof candidate.start !== "number" || typeof candidate.end !== "number") {
		return undefined;
	}
	return value as AstNode;
}

function nodeField(node: AstNode, key: string): AstNode | undefined {
	return asNode(node[key]);
}

function nodeList(node: AstNode, key: string): AstNode[] {
	const value = node[key];
	if (!Array.isArray(value)) return [];
	const out: AstNode[] = [];
	for (const item of value) {
		const child = asNode(item);
		if (child) out.push(child);
	}
	return out;
}

function stringField(node: AstNode, key: string): string | undefined {
	const value = node[key];
	return typeof value === "string" ? value : undefined;
}

function nameOf(node: AstNode | undefined): string | undefined {
	return node?.type === "Identifier" ? stringField(node, "name") : undefined;
}

function unwrap(node: AstNode): AstNode {
	let current = node;
	for (let i = 0; i < 10; i += 1) {
		const type = current.type;
		if (
			type === "ParenthesizedExpression" ||
			type === "ChainExpression" ||
			type === "TSAsExpression" ||
			type === "TSSatisfiesExpression" ||
			type === "TSTypeAssertion" ||
			type === "TSNonNullExpression" ||
			type === "TSInstantiationExpression"
		) {
			const inner = nodeField(current, "expression");
			if (!inner) break;
			current = inner;
		} else break;
	}
	return current;
}

function isFunctionNode(node: AstNode): boolean {
	return (
		node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"
	);
}

function functionValue(node: AstNode | undefined): AstNode | undefined {
	if (!node) return undefined;
	const inner = unwrap(node);
	return inner.type === "FunctionExpression" || inner.type === "ArrowFunctionExpression" ? inner : undefined;
}

function lineAt(mod: ModuleInfo, offset: number): number {
	const starts = mod.lineStarts;
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if ((starts[mid] ?? 0) <= offset) low = mid;
		else high = mid - 1;
	}
	return low + 1;
}

function lineText(mod: ModuleInfo, line: number): string {
	const start = mod.lineStarts[line - 1] ?? 0;
	const next = mod.lineStarts[line];
	const end = next === undefined ? mod.source.length : Math.max(start, next - 1);
	return mod.source.slice(start, end);
}

function hasUnusedMarker(mod: ModuleInfo, keyNode: AstNode): boolean {
	const line = lineAt(mod, keyNode.start);
	const text = lineText(mod, line);
	const column = keyNode.start - (mod.lineStarts[line - 1] ?? 0);
	if (text.slice(0, column).trim() === "" && UNUSED_MARKER.test(text.slice(column))) return true;
	if (line <= 1) return false;
	const previous = lineText(mod, line - 1);
	return previous.trim().startsWith("//") && UNUSED_MARKER.test(previous);
}

function sourceSnippet(mod: ModuleInfo, node: AstNode): string {
	return mod.source.slice(node.start, node.end).replace(/\s+/g, " ").trim().slice(0, 60);
}

function staticString(node: AstNode | undefined): string | undefined {
	if (!node) return undefined;
	const inner = unwrap(node);
	if (inner.type === "Literal") {
		const value = inner.value;
		if (typeof value === "string") return value;
		if (typeof value === "number") return String(value);
	}
	if (inner.type === "TemplateLiteral") {
		const expressions = nodeList(inner, "expressions");
		const quasis = nodeList(inner, "quasis");
		if (expressions.length === 0 && quasis.length === 1) {
			const first = quasis[0];
			const value = first?.value;
			if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
				return value.cooked;
			}
		}
	}
	return undefined;
}

function staticKeyName(prop: AstNode): string | undefined {
	const key = nodeField(prop, "key");
	if (!key) return undefined;
	if (prop.computed === true) return staticString(key);
	if (key.type === "Identifier") return stringField(key, "name");
	if (key.type === "PrivateIdentifier") return undefined;
	return staticString(key);
}

function memberPropName(member: AstNode): string | undefined {
	const prop = nodeField(member, "property");
	if (!prop) return undefined;
	if (member.computed === true) return staticString(prop);
	return prop.type === "Identifier" ? stringField(prop, "name") : undefined;
}

function exportName(node: AstNode | undefined): string | undefined {
	return node ? (nameOf(node) ?? staticString(node)) : undefined;
}

function registerFunction(mod: ModuleInfo, name: string, fn: AstNode): void {
	if (!mod.functions.has(name)) mod.functions.set(name, fn);
}

function registerTopLevelDeclaration(mod: ModuleInfo, decl: AstNode): void {
	if (decl.type === "FunctionDeclaration") {
		const name = nameOf(nodeField(decl, "id"));
		if (name) registerFunction(mod, name, decl);
		return;
	}
	if (decl.type !== "VariableDeclaration") return;
	for (const item of nodeList(decl, "declarations")) {
		const name = nameOf(nodeField(item, "id"));
		const init = nodeField(item, "init");
		if (!name || !init) continue;
		mod.consts.set(name, init);
		const fn = functionValue(init);
		if (fn) registerFunction(mod, name, fn);
	}
}

function registerImport(mod: ModuleInfo, stmt: AstNode): void {
	const source = staticString(nodeField(stmt, "source"));
	if (!source) return;
	for (const spec of nodeList(stmt, "specifiers")) {
		const local = nameOf(nodeField(spec, "local"));
		if (!local) continue;
		if (spec.type === "ImportNamespaceSpecifier") mod.namespaces.set(local, source);
		else if (spec.type === "ImportDefaultSpecifier") mod.imports.set(local, { source, imported: "default" });
		else if (spec.type === "ImportSpecifier") {
			const imported = exportName(nodeField(spec, "imported"));
			if (imported) mod.imports.set(local, { source, imported });
		}
	}
}

function registerDefaultExport(mod: ModuleInfo, decl: AstNode): void {
	if (decl.type === "FunctionDeclaration") {
		const name = nameOf(nodeField(decl, "id")) ?? DEFAULT_KEY;
		registerFunction(mod, name, decl);
		mod.aliases.set("default", name);
		return;
	}
	const inner = unwrap(decl);
	const identifier = nameOf(inner);
	if (identifier) {
		mod.aliases.set("default", identifier);
		return;
	}
	mod.consts.set(DEFAULT_KEY, inner);
	const fn = functionValue(inner);
	if (fn) registerFunction(mod, DEFAULT_KEY, fn);
	mod.aliases.set("default", DEFAULT_KEY);
}

function registerNamedExport(mod: ModuleInfo, stmt: AstNode): void {
	const decl = nodeField(stmt, "declaration");
	if (decl) {
		registerTopLevelDeclaration(mod, decl);
		return;
	}
	const source = staticString(nodeField(stmt, "source"));
	for (const spec of nodeList(stmt, "specifiers")) {
		const local = exportName(nodeField(spec, "local"));
		const exported = exportName(nodeField(spec, "exported")) ?? local;
		if (!local || !exported) continue;
		if (source) mod.reexports.set(exported, { source, imported: local });
		else if (local !== exported) mod.aliases.set(exported, local);
	}
}

function buildModule(abs: string, rel: string, source: string, program: AstNode): ModuleInfo {
	const lineStarts = [0];
	for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
	const mod: ModuleInfo = {
		abs,
		rel,
		source,
		program,
		lineStarts,
		functions: new Map(),
		consts: new Map(),
		imports: new Map(),
		namespaces: new Map(),
		aliases: new Map(),
		reexports: new Map(),
		exportAll: [],
	};
	for (const stmt of nodeList(program, "body")) {
		if (stmt.type === "ImportDeclaration") registerImport(mod, stmt);
		else if (stmt.type === "ExportNamedDeclaration") registerNamedExport(mod, stmt);
		else if (stmt.type === "ExportDefaultDeclaration") {
			const decl = nodeField(stmt, "declaration");
			if (decl) registerDefaultExport(mod, decl);
		} else if (stmt.type === "ExportAllDeclaration") {
			const exportedAs = nodeField(stmt, "exported");
			const target = staticString(nodeField(stmt, "source"));
			if (!exportedAs && target) mod.exportAll.push(target);
		} else registerTopLevelDeclaration(mod, stmt);
	}
	return mod;
}

// 모듈 최상위 범위. 호출마다 새로 만든다(대입 합류가 다른 분석으로 새지 않게).
function moduleScope(mod: ModuleInfo): Scope {
	const scope = new Scope(undefined, true);
	for (const name of mod.consts.keys()) scope.declare(name, { kind: "none" });
	for (const [name, fn] of mod.functions) scope.declare(name, { kind: "fn", fn, scope });
	return scope;
}

function resolveImportPath(fromAbs: string, source: string): string | undefined {
	if (!source.startsWith(".")) return undefined;
	const base = resolve(dirname(fromAbs), source);
	const candidates = TS_FILE.test(base)
		? [base]
		: [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
	return candidates.find((candidate) => TS_FILE.test(candidate) && existsSync(candidate));
}

function loadModule(state: ScanState, abs: string): ModuleInfo | undefined {
	if (state.cache.has(abs)) return state.cache.get(abs) ?? undefined;
	if (!existsSync(abs)) return undefined;
	const rel = relative(state.root, abs).replaceAll("\\", "/");
	const source = readFileSync(abs, "utf8");
	const parsed = parseSync(abs, source);
	const program = asNode(parsed.program);
	const first = parsed.errors[0];
	if (first || !program) {
		const offset = first?.labels[0]?.start ?? 0;
		state.cache.set(abs, null);
		state.parseIssues.set(rel, {
			file: rel,
			line: source.slice(0, offset).split("\n").length,
			tool: "<parse>",
			name: rel,
			kind: "parse",
			detail: first?.message ?? "TypeScript 파싱 실패",
		});
		return undefined;
	}
	const mod = buildModule(abs, rel, source, program);
	state.cache.set(abs, mod);
	return mod;
}

function loadImport(state: ScanState, mod: ModuleInfo, source: string): ModuleInfo | undefined {
	const abs = resolveImportPath(mod.abs, source);
	return abs ? loadModule(state, abs) : undefined;
}

// export 이름을 실제로 선언한 모듈·지역 이름으로 푼다. 재수출(`export {x} from`, `export *`)은 건너뛴다.
function resolveExport(
	state: ScanState,
	mod: ModuleInfo,
	exported: string,
	seen: Set<string>,
): { mod: ModuleInfo; name: string } | undefined {
	const seenKey = `${mod.abs}:${exported}`;
	if (seen.has(seenKey) || seen.size > MAX_EXPORT_HOPS) return undefined;
	seen.add(seenKey);
	const local = mod.aliases.get(exported) ?? exported;
	if (mod.functions.has(local) || mod.consts.has(local)) return { mod, name: local };
	const reexport = mod.reexports.get(exported) ?? mod.imports.get(local);
	if (reexport) {
		const target = loadImport(state, mod, reexport.source);
		const found = target ? resolveExport(state, target, reexport.imported, seen) : undefined;
		if (found) return found;
	}
	if (exported === "default") return undefined;
	for (const source of mod.exportAll) {
		const target = loadImport(state, mod, source);
		const found = target ? resolveExport(state, target, exported, seen) : undefined;
		if (found) return found;
	}
	return undefined;
}

function followImport(state: ScanState, mod: ModuleInfo, ref: ImportRef, hop: number): ExportRef | undefined {
	if (hop >= 1) return undefined;
	const target = loadImport(state, mod, ref.source);
	const found = target ? resolveExport(state, target, ref.imported, new Set()) : undefined;
	return found ? { mod: found.mod, name: found.name, hop: hop + 1 } : undefined;
}

function namespaceMember(mod: ModuleInfo, member: AstNode): ImportRef | undefined {
	const object = nodeField(member, "object");
	const objectName = object ? nameOf(unwrap(object)) : undefined;
	const source = objectName ? mod.namespaces.get(objectName) : undefined;
	const imported = memberPropName(member);
	return source && imported ? { source, imported } : undefined;
}

function resolveConstExpr(
	state: ScanState,
	expr: AstNode,
	mod: ModuleInfo,
	hop: number,
	seen: Set<string>,
): ResolvedExpr | undefined {
	const target = unwrap(expr);
	if (target.type === "MemberExpression") {
		const ref = namespaceMember(mod, target);
		if (!ref) return { expr: target, mod, hop };
		const next = followImport(state, mod, ref, hop);
		const imported = next?.mod.consts.get(next.name);
		return next && imported ? resolveConstExpr(state, imported, next.mod, next.hop, seen) : undefined;
	}
	if (target.type !== "Identifier") return { expr: target, mod, hop };
	const name = stringField(target, "name");
	if (!name) return undefined;
	const seenKey = `${mod.rel}:${hop}:${name}`;
	if (seen.has(seenKey)) return undefined;
	seen.add(seenKey);
	const local = mod.consts.get(name);
	if (local) return resolveConstExpr(state, local, mod, hop, seen);
	const ref = mod.imports.get(name);
	if (!ref) return undefined;
	const next = followImport(state, mod, ref, hop);
	const importedConst = next?.mod.consts.get(next.name);
	return next && importedConst ? resolveConstExpr(state, importedConst, next.mod, next.hop, seen) : undefined;
}

function resolveObjectExpr(
	state: ScanState,
	expr: AstNode,
	mod: ModuleInfo,
	hop: number,
): { obj: AstNode; mod: ModuleInfo; hop: number } | undefined {
	const resolved = resolveConstExpr(state, expr, mod, hop, new Set());
	if (!resolved) return undefined;
	if (resolved.expr.type !== "ObjectExpression") return undefined;
	return { obj: resolved.expr, mod: resolved.mod, hop: resolved.hop };
}

function findProperty(objectNode: AstNode, name: string): AstNode | undefined {
	for (const prop of nodeList(objectNode, "properties")) {
		if (prop.type === "Property" && staticKeyName(prop) === name) return prop;
	}
	return undefined;
}

type PropertyLookup = { found: { prop: AstNode; mod: ModuleInfo; hop: number } } | { unresolved: AstNode };

// 스프레드를 거쳐 속성을 찾는다. 뒤에 오는 선언이 앞의 것을 덮고, 해석 못 한 스프레드가 뒤에 있으면 덮였는지 알 수 없다.
function lookupProperty(
	state: ScanState,
	obj: AstNode,
	mod: ModuleInfo,
	hop: number,
	name: string,
	seen: Set<string>,
): PropertyLookup | undefined {
	const seenKey = `${mod.rel}:${obj.start}`;
	if (seen.has(seenKey)) return undefined;
	seen.add(seenKey);
	let result: PropertyLookup | undefined;
	for (const prop of nodeList(obj, "properties")) {
		if (prop.type === "SpreadElement") {
			const arg = nodeField(prop, "argument");
			const resolved = arg ? resolveObjectExpr(state, arg, mod, hop) : undefined;
			if (!resolved) {
				result = { unresolved: prop };
				continue;
			}
			result = lookupProperty(state, resolved.obj, resolved.mod, resolved.hop, name, seen) ?? result;
		} else if (prop.type === "Property" && staticKeyName(prop) === name) {
			result = { found: { prop, mod, hop } };
		}
	}
	return result;
}

function addIssue(
	run: ToolRun,
	file: string,
	line: number,
	name: string,
	kind: ToolParamIssueKind,
	detail: string,
): void {
	const key = `${kind}|${file}|${line}|${run.toolName}|${name}`;
	if (run.issueKeys.has(key)) return;
	run.issueKeys.add(key);
	run.issues.push({ file, line, tool: run.toolName, name, kind, detail });
}

function collectSchemaProps(
	state: ScanState,
	run: ToolRun,
	obj: AstNode,
	mod: ModuleInfo,
	hop: number,
	seen: Set<string>,
): void {
	const seenKey = `${mod.rel}:${obj.start}`;
	if (seen.has(seenKey)) return;
	seen.add(seenKey);
	for (const prop of nodeList(obj, "properties")) {
		if (prop.type === "SpreadElement") {
			const arg = nodeField(prop, "argument");
			const resolved = arg ? resolveObjectExpr(state, arg, mod, hop) : undefined;
			if (!resolved) {
				addIssue(
					run,
					mod.rel,
					lineAt(mod, prop.start),
					sourceSnippet(mod, prop),
					"schema",
					"스키마 properties의 스프레드를 해석할 수 없음",
				);
				continue;
			}
			collectSchemaProps(state, run, resolved.obj, resolved.mod, resolved.hop, seen);
			continue;
		}
		if (prop.type !== "Property") continue;
		const key = staticKeyName(prop);
		if (!key) {
			addIssue(
				run,
				mod.rel,
				lineAt(mod, prop.start),
				sourceSnippet(mod, prop),
				"schema",
				"스키마 속성 이름을 해석할 수 없음",
			);
			continue;
		}
		const keyNode = nodeField(prop, "key") ?? prop;
		run.schema.set(key, {
			file: mod.rel,
			line: lineAt(mod, keyNode.start),
			marked: hasUnusedMarker(mod, keyNode),
		});
	}
}

function extractSchemaKeys(state: ScanState, run: ToolRun, parametersExpr: AstNode, mod: ModuleInfo): boolean {
	const schema = resolveObjectExpr(state, parametersExpr, mod, 0);
	if (!schema) {
		addIssue(
			run,
			mod.rel,
			lineAt(mod, parametersExpr.start),
			"parameters",
			"schema",
			"도구 스키마 객체를 찾을 수 없음",
		);
		return false;
	}
	const lookup = lookupProperty(state, schema.obj, schema.mod, schema.hop, "properties", new Set());
	if (!lookup || "unresolved" in lookup) {
		const spread = lookup && "unresolved" in lookup ? lookup.unresolved : undefined;
		addIssue(
			run,
			schema.mod.rel,
			lineAt(schema.mod, (spread ?? schema.obj).start),
			spread ? sourceSnippet(schema.mod, spread) : "parameters",
			"schema",
			spread ? "스키마의 스프레드를 해석할 수 없어 properties를 알 수 없음" : "스키마에 properties가 없음",
		);
		return false;
	}
	const { prop: propertiesProp, mod: propertiesMod, hop: propertiesHop } = lookup.found;
	const propertiesValue = nodeField(propertiesProp, "value");
	const properties = propertiesValue
		? resolveObjectExpr(state, propertiesValue, propertiesMod, propertiesHop)
		: undefined;
	if (!properties) {
		addIssue(
			run,
			propertiesMod.rel,
			lineAt(propertiesMod, propertiesProp.start),
			"properties",
			"schema",
			"스키마 properties 객체를 찾을 수 없음",
		);
		return false;
	}
	collectSchemaProps(state, run, properties.obj, properties.mod, properties.hop, new Set());
	return true;
}

function recordParamRead(ctx: EvalCtx, key: string, node: AstNode, mod: ModuleInfo = ctx.mod): void {
	ctx.run.readNames.add(key);
	if (!ctx.run.schema.has(key)) {
		addIssue(ctx.run, mod.rel, lineAt(mod, node.start), key, "undeclared", "스키마에 없는 파라미터를 읽음");
	}
}

function recordDynamicKey(ctx: EvalCtx, node: AstNode): void {
	addIssue(
		ctx.run,
		ctx.mod.rel,
		lineAt(ctx.mod, node.start),
		sourceSnippet(ctx.mod, node),
		"dynamic-key",
		"params의 동적 키를 해석할 수 없음",
	);
}

function flowFromBinding(binding: Binding | undefined): Flow {
	if (!binding || binding.kind === "none" || binding.kind === "fn") return NO_FLOW;
	if (binding.kind === "object") return OBJECT_FLOW;
	return { object: false, keys: binding.keys };
}

function bindingOf(flow: Flow): Binding {
	if (flow.object) return { kind: "object" };
	if (flow.keys) return { kind: "keys", keys: flow.keys };
	return { kind: "none" };
}

function mergedFlow(a: Flow, b: Flow): Flow {
	if (a.object || b.object) return OBJECT_FLOW;
	if (!a.keys) return b;
	if (!b.keys) return a;
	return { object: false, keys: new Set([...a.keys, ...b.keys]) };
}

function bindPatternNamesNone(pattern: AstNode, env: Scope): void {
	const inner = unwrap(pattern);
	if (inner.type === "Identifier") {
		const name = stringField(inner, "name");
		if (name) env.declare(name, { kind: "none" });
		return;
	}
	if (inner.type === "AssignmentPattern") {
		const left = nodeField(inner, "left");
		if (left) bindPatternNamesNone(left, env);
		return;
	}
	if (inner.type === "RestElement") {
		const arg = nodeField(inner, "argument");
		if (arg) bindPatternNamesNone(arg, env);
		return;
	}
	if (inner.type === "ObjectPattern") {
		for (const prop of nodeList(inner, "properties")) {
			if (prop.type === "RestElement") {
				const arg = nodeField(prop, "argument");
				if (arg) bindPatternNamesNone(arg, env);
			} else {
				const value = nodeField(prop, "value");
				if (value) bindPatternNamesNone(value, env);
			}
		}
		return;
	}
	if (inner.type === "ArrayPattern") {
		for (const element of nodeList(inner, "elements")) bindPatternNamesNone(element, env);
	}
}

function bindDestructureLocals(pattern: AstNode, env: Scope, restObject: boolean): void {
	for (const prop of nodeList(pattern, "properties")) {
		if (prop.type === "RestElement") {
			const arg = nodeField(prop, "argument");
			const name = nameOf(arg);
			if (name) env.declare(name, restObject ? { kind: "object" } : { kind: "none" });
		} else if (prop.type === "Property") {
			const value = nodeField(prop, "value");
			if (value) bindPatternNamesNone(value, env);
		}
	}
}

function collectDestructureKeys(pattern: AstNode, ctx: EvalCtx): void {
	for (const prop of nodeList(pattern, "properties")) {
		if (prop.type !== "Property") continue;
		const key = staticKeyName(prop);
		if (!key) {
			recordDynamicKey(ctx, prop);
			continue;
		}
		const keyNode = nodeField(prop, "key") ?? prop;
		recordParamRead(ctx, key, keyNode);
	}
}

// 패턴 안의 기본값·계산된 키 식을 평가한다(그 안의 params 읽기를 놓치지 않는다).
function visitPatternDefaults(pattern: AstNode, env: Scope, ctx: EvalCtx): void {
	const inner = unwrap(pattern);
	if (inner.type === "AssignmentPattern") {
		const left = nodeField(inner, "left");
		const right = nodeField(inner, "right");
		if (left) visitPatternDefaults(left, env, ctx);
		if (right) visit(right, env, ctx);
	} else if (inner.type === "RestElement") {
		const arg = nodeField(inner, "argument");
		if (arg) visitPatternDefaults(arg, env, ctx);
	} else if (inner.type === "ObjectPattern") {
		for (const prop of nodeList(inner, "properties")) {
			if (prop.type === "RestElement") {
				visitPatternDefaults(prop, env, ctx);
				continue;
			}
			const key = nodeField(prop, "key");
			const value = nodeField(prop, "value");
			if (prop.computed === true && key) visit(key, env, ctx);
			if (value) visitPatternDefaults(value, env, ctx);
		}
	} else if (inner.type === "ArrayPattern") {
		for (const element of nodeList(inner, "elements")) visitPatternDefaults(element, env, ctx);
	}
}

function keySetFromExpr(expr: AstNode, env: Scope): ReadonlySet<string> | undefined {
	const inner = unwrap(expr);
	const literal = staticString(inner);
	if (literal !== undefined) return new Set([literal]);
	if (inner.type === "Identifier") {
		const binding = env.lookup(stringField(inner, "name") ?? "");
		if (binding?.kind === "keys") return binding.keys;
	}
	return undefined;
}

function safeBuiltinName(member: AstNode): string | undefined {
	const object = nodeField(member, "object");
	const prop = memberPropName(member);
	if (!object || !prop) return undefined;
	const inner = unwrap(object);
	if (inner.type !== "Identifier") return undefined;
	const objectName = stringField(inner, "name");
	if (!objectName) return undefined;
	const name = `${objectName}.${prop}`;
	return SAFE_BUILTINS[name] === true ? name : undefined;
}

// 호출 대상을 어휘 범위 → import(default·namespace·재수출 포함) 순서로 푼다. 범위 안에 같은 이름이 있으면 그것이 가린다.
function resolveFunctionRef(
	state: ScanState,
	calleeRaw: AstNode,
	scope: Scope,
	mod: ModuleInfo,
	hop: number,
): ResolvedFunction | undefined {
	const callee = unwrap(calleeRaw);
	if (callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression") {
		return { fn: callee, mod, hop, scope };
	}
	let ref: ImportRef | undefined;
	if (callee.type === "Identifier") {
		const name = stringField(callee, "name");
		if (!name) return undefined;
		const binding = scope.lookup(name);
		if (binding) return binding.kind === "fn" ? { fn: binding.fn, mod, hop, scope: binding.scope } : undefined;
		ref = mod.imports.get(name);
	} else if (callee.type === "MemberExpression") {
		const object = nodeField(callee, "object");
		const objectName = object ? nameOf(unwrap(object)) : undefined;
		if (objectName && !scope.lookup(objectName)) ref = namespaceMember(mod, callee);
	}
	if (!ref) return undefined;
	const next = followImport(state, mod, ref, hop);
	const target = next?.mod.functions.get(next.name);
	return next && target ? { fn: target, mod: next.mod, hop: next.hop, scope: moduleScope(next.mod) } : undefined;
}

function escapeIssue(ctx: EvalCtx, node: AstNode, detail: string): void {
	addIssue(ctx.run, ctx.mod.rel, lineAt(ctx.mod, node.start), sourceSnippet(ctx.mod, node), "unfollowed", detail);
}

function bindParameter(pattern: AstNode, flow: Flow, env: Scope, ctx: EvalCtx): void {
	const inner = unwrap(pattern);
	if (inner.type === "AssignmentPattern") {
		const left = nodeField(inner, "left");
		const right = nodeField(inner, "right");
		const fallback = right ? visit(right, env, ctx) : NO_FLOW;
		if (left) bindParameter(left, mergedFlow(flow, fallback), env, ctx);
		return;
	}
	const name = nameOf(inner);
	if (name) {
		env.declare(name, bindingOf(flow));
		return;
	}
	if (inner.type === "ObjectPattern") {
		if (flow.object) collectDestructureKeys(inner, ctx);
		bindDestructureLocals(inner, env, flow.object);
	} else bindPatternNamesNone(inner, env);
	visitPatternDefaults(inner, env, ctx);
}

function closureScope(fn: AstNode, env: Scope, ctx: EvalCtx): Scope {
	const scope = new Scope(env, true);
	for (const param of nodeList(fn, "params")) bindParameter(param, NO_FLOW, scope, ctx);
	return scope;
}

function analyzeFunctionCall(
	fn: AstNode,
	fnMod: ModuleInfo,
	fnHop: number,
	args: Flow[],
	closure: Scope,
	ctx: EvalCtx,
): Flow {
	const signature = `${fnMod.rel}:${fn.start}:${fnHop}:${args
		.map((arg) => (arg.object ? "o" : arg.keys ? [...arg.keys].sort().join(",") : "-"))
		.join("|")}`;
	const active = ctx.stack.get(signature);
	if (active) return { object: active.object, ...(active.keys ? { keys: new Set(active.keys) } : {}) };
	if (ctx.depth >= MAX_CALL_DEPTH) {
		addIssue(
			ctx.run,
			fnMod.rel,
			lineAt(fnMod, fn.start),
			sourceSnippet(fnMod, fn),
			"unfollowed",
			`params를 넘긴 호출이 추적 깊이 한계(${MAX_CALL_DEPTH})를 넘음`,
		);
		return NO_FLOW;
	}
	const calleeCtx: EvalCtx = {
		...ctx,
		mod: fnMod,
		hop: fnHop,
		depth: ctx.depth + 1,
		returnFrame: { object: false, keys: undefined },
	};
	ctx.stack.set(signature, calleeCtx.returnFrame);
	try {
		const env = new Scope(closure, true);
		const params = nodeList(fn, "params");
		for (let i = 0; i < params.length; i += 1) {
			const param = params[i];
			if (!param) continue;
			if (param.type === "RestElement") {
				if (args.slice(i).some((arg) => arg.object)) {
					escapeIssue(calleeCtx, param, "params를 나머지(...rest) 파라미터로 받으면 따라갈 수 없음");
				}
				bindParameter(param, NO_FLOW, env, calleeCtx);
				break;
			}
			bindParameter(param, args[i] ?? NO_FLOW, env, calleeCtx);
		}
		const body = nodeField(fn, "body");
		if (!body) return NO_FLOW;
		if (body.type === "BlockStatement") {
			visit(body, env, calleeCtx);
			const frame = calleeCtx.returnFrame;
			return { object: frame.object, ...(frame.keys ? { keys: frame.keys } : {}) };
		}
		return visit(body, env, calleeCtx);
	} finally {
		ctx.stack.delete(signature);
	}
}

// `scope`는 파라미터가 이미 묶인 함수 범위다.
function runClosure(fn: AstNode, scope: Scope, ctx: EvalCtx): void {
	const body = nodeField(fn, "body");
	if (!body) return;
	visit(body, scope, { ...ctx, returnFrame: { object: false, keys: undefined } });
}

function analyzeIterationCallback(cb: AstNode, keys: ReadonlySet<string>, env: Scope, ctx: EvalCtx): void {
	const scope = new Scope(env, true);
	const params = nodeList(cb, "params");
	for (let i = 0; i < params.length; i += 1) {
		const param = params[i];
		if (!param) continue;
		const name = i === 0 && param.type === "Identifier" ? nameOf(param) : undefined;
		if (name) scope.declare(name, { kind: "keys", keys });
		else bindParameter(param, NO_FLOW, scope, ctx);
	}
	runClosure(cb, scope, ctx);
}

function analyzeCall(call: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const calleeRaw = nodeField(call, "callee");
	if (!calleeRaw) return NO_FLOW;
	const argsRaw = nodeList(call, "arguments");
	const callee = unwrap(calleeRaw);
	if (callee.type === "MemberExpression") {
		const prop = memberPropName(callee);
		const obj = nodeField(callee, "object");
		const method = prop && ITERATION_METHODS[prop] === true ? prop : undefined;
		if (method && obj && argsRaw.length > 0) {
			const objFlow = visit(obj, env, ctx);
			const callback = functionValue(argsRaw[0]);
			if (objFlow.keys && callback) {
				analyzeIterationCallback(callback, objFlow.keys, env, ctx);
				return NO_FLOW;
			}
		}
	}
	visit(calleeRaw, env, ctx);
	const argFlows: Flow[] = [];
	for (const arg of argsRaw) {
		const target = arg.type === "SpreadElement" ? nodeField(arg, "argument") : arg;
		argFlows.push(target ? visit(target, env, ctx) : NO_FLOW);
	}
	if (callee.type === "MemberExpression" && safeBuiltinName(callee)) return NO_FLOW;
	const hasObjectArg = argFlows.some((flow) => flow.object);
	const resolved = resolveFunctionRef(ctx.run.state, calleeRaw, env, ctx.mod, ctx.hop);
	if (resolved) {
		if (!hasObjectArg) return NO_FLOW;
		return analyzeFunctionCall(resolved.fn, resolved.mod, resolved.hop, argFlows, resolved.scope, ctx);
	}
	if (hasObjectArg) {
		addIssue(
			ctx.run,
			ctx.mod.rel,
			lineAt(ctx.mod, calleeRaw.start),
			sourceSnippet(ctx.mod, calleeRaw),
			"unfollowed",
			"params를 넘긴 함수를 따라갈 수 없음 (같은 파일이나 import 한 단계로 정의된 함수여야 함)",
		);
	}
	return NO_FLOW;
}

function analyzeMember(member: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const object = nodeField(member, "object");
	const objectFlow = object ? visit(object, env, ctx) : NO_FLOW;
	if (!objectFlow.object) return NO_FLOW;
	if (member.computed !== true) {
		const key = memberPropName(member);
		if (key === undefined) recordDynamicKey(ctx, member);
		else recordParamRead(ctx, key, member);
		return NO_FLOW;
	}
	const prop = nodeField(member, "property");
	const keys = prop ? keySetFromExpr(prop, env) : undefined;
	if (!keys) {
		recordDynamicKey(ctx, member);
		return NO_FLOW;
	}
	for (const key of keys) recordParamRead(ctx, key, member);
	return NO_FLOW;
}

// 블록 맨 앞에서 함수 선언·let/const 이름을 묶는다(호이스팅·섀도잉). 함수 선언 노드를 돌려준다.
function hoistDeclarations(statements: AstNode[], scope: Scope): AstNode[] {
	const functions: AstNode[] = [];
	for (const stmt of statements) {
		if (stmt.type === "FunctionDeclaration") {
			const name = nameOf(nodeField(stmt, "id"));
			if (!name) continue;
			scope.declare(name, { kind: "fn", fn: stmt, scope });
			functions.push(stmt);
		} else if (stmt.type === "ClassDeclaration") {
			const name = nameOf(nodeField(stmt, "id"));
			if (name) scope.declare(name, { kind: "none" });
		} else if (stmt.type === "VariableDeclaration" && stmt.kind !== "var") {
			for (const decl of nodeList(stmt, "declarations")) {
				const name = nameOf(nodeField(decl, "id"));
				if (!name) continue;
				const init = nodeField(decl, "init");
				const fn = init ? functionValue(init) : undefined;
				scope.declare(name, fn ? { kind: "fn", fn, scope } : { kind: "none" });
			}
		}
	}
	return functions;
}

// 도구 객체를 감싼 함수·블록 사슬로 어휘 범위를 다시 만든다. 선언만 묶고 값은 평가하지 않는다.
function scopeFromChain(mod: ModuleInfo, chain: AstNode[]): Scope {
	let scope = moduleScope(mod);
	for (const node of chain) {
		if (node.type === "Program") continue;
		scope = new Scope(scope, isFunctionNode(node));
		if (isFunctionNode(node)) for (const param of nodeList(node, "params")) bindPatternNamesNone(param, scope);
		else hoistDeclarations(nodeList(node, "body"), scope);
	}
	return scope;
}

function visitChildren(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	for (const key of visitorKeys[node.type] ?? []) {
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				const child = asNode(item);
				if (child) visit(child, env, ctx);
			}
		} else {
			const child = asNode(value);
			if (child) visit(child, env, ctx);
		}
	}
	return NO_FLOW;
}

function visitDeclaration(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const isVar = node.kind === "var";
	for (const decl of nodeList(node, "declarations")) {
		const id = nodeField(decl, "id");
		const init = nodeField(decl, "init");
		const fn = id?.type === "Identifier" && init ? functionValue(init) : undefined;
		const flow = init ? visit(init, env, ctx) : NO_FLOW;
		if (!id) continue;
		if (id.type === "Identifier") {
			const name = stringField(id, "name");
			if (!name) continue;
			const binding: Binding = fn ? { kind: "fn", fn, scope: env } : bindingOf(flow);
			if (isVar) env.declareVar(name, binding);
			else env.declare(name, binding);
			continue;
		}
		if (id.type === "ObjectPattern") {
			if (flow.object) collectDestructureKeys(id, ctx);
			bindDestructureLocals(id, env, flow.object);
		} else bindPatternNamesNone(id, env);
		visitPatternDefaults(id, env, ctx);
	}
	return NO_FLOW;
}

function visitForOf(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const right = nodeField(node, "right");
	const left = nodeField(node, "left");
	const body = nodeField(node, "body");
	const keys = (right ? visit(right, env, ctx) : NO_FLOW).keys;
	const loopEnv = new Scope(env);
	const binding: Binding = keys ? { kind: "keys", keys } : { kind: "none" };
	const declarator = left?.type === "VariableDeclaration" ? nodeList(left, "declarations")[0] : undefined;
	const target = declarator ? nodeField(declarator, "id") : left;
	const name = nameOf(target);
	if (name) {
		if (declarator) loopEnv.declare(name, binding);
		else loopEnv.assign(name, binding);
	} else if (target) bindPatternNamesNone(target, loopEnv);
	if (body) visit(body, loopEnv, ctx);
	return NO_FLOW;
}

function visitAssignment(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const right = nodeField(node, "right");
	const left = nodeField(node, "left");
	const flow = right ? visit(right, env, ctx) : NO_FLOW;
	if (!left) return flow;
	const operator = stringField(node, "operator");
	if (left.type === "Identifier") {
		const name = stringField(left, "name");
		if (name && (operator === "=" || operator === "||=" || operator === "&&=" || operator === "??=")) {
			env.assign(name, bindingOf(flow));
		}
	} else if (left.type === "MemberExpression") {
		if (flow.object) escapeIssue(ctx, node, "params를 객체 속성에 대입하면 따라갈 수 없음");
		const object = nodeField(left, "object");
		const prop = nodeField(left, "property");
		if (object) visit(object, env, ctx);
		if (left.computed === true && prop) visit(prop, env, ctx);
	} else if (left.type === "ObjectPattern") {
		if (flow.object) collectDestructureKeys(left, ctx);
		visitPatternDefaults(left, env, ctx);
	}
	return flow;
}

function visitObject(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	let spreadObject = false;
	for (const prop of nodeList(node, "properties")) {
		if (prop.type === "SpreadElement") {
			const arg = nodeField(prop, "argument");
			const flow = arg ? visit(arg, env, ctx) : NO_FLOW;
			if (flow.object) spreadObject = true;
		} else if (prop.type === "Property") {
			const key = nodeField(prop, "key");
			if (prop.computed === true && key) visit(key, env, ctx);
			const value = nodeField(prop, "value");
			if (value && visit(value, env, ctx).object) {
				escapeIssue(ctx, prop, "params를 객체 속성 값에 담으면 따라갈 수 없음");
			}
		}
	}
	return spreadObject ? OBJECT_FLOW : NO_FLOW;
}

function visitArray(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	let known = true;
	const keys = new Set<string>();
	for (const element of nodeList(node, "elements")) {
		const spread = element.type === "SpreadElement";
		const target = spread ? nodeField(element, "argument") : element;
		const flow = target ? visit(target, env, ctx) : NO_FLOW;
		if (flow.object) escapeIssue(ctx, element, "params를 배열 원소에 담으면 따라갈 수 없음");
		if (flow.keys) for (const key of flow.keys) keys.add(key);
		else known = false;
	}
	return known ? { object: false, keys } : NO_FLOW;
}

function visitNew(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const callee = nodeField(node, "callee");
	if (callee) visit(callee, env, ctx);
	for (const arg of nodeList(node, "arguments")) {
		const target = arg.type === "SpreadElement" ? nodeField(arg, "argument") : arg;
		if (target && visit(target, env, ctx).object)
			escapeIssue(ctx, node, "params를 생성자 인자로 넘기면 따라갈 수 없음");
	}
	return NO_FLOW;
}

function visitBlock(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	const scope = new Scope(env);
	const statements = nodeList(node, "body");
	const functions = hoistDeclarations(statements, scope);
	for (const stmt of statements) visit(stmt, scope, ctx);
	for (const fn of functions) runClosure(fn, closureScope(fn, scope, ctx), ctx);
	return NO_FLOW;
}

function visit(node: AstNode, env: Scope, ctx: EvalCtx): Flow {
	switch (node.type) {
		case "BlockStatement":
		case "StaticBlock":
			return visitBlock(node, env, ctx);
		case "ForStatement":
		case "ForInStatement":
		case "SwitchStatement":
			return visitChildren(node, new Scope(env), ctx);
		case "CatchClause": {
			const scope = new Scope(env);
			const param = nodeField(node, "param");
			const body = nodeField(node, "body");
			if (param) bindParameter(param, NO_FLOW, scope, ctx);
			if (body) visit(body, scope, ctx);
			return NO_FLOW;
		}
		case "VariableDeclaration":
			return visitDeclaration(node, env, ctx);
		case "ReturnStatement": {
			const arg = nodeField(node, "argument");
			const flow = arg ? visit(arg, env, ctx) : NO_FLOW;
			if (flow.object) ctx.returnFrame.object = true;
			if (flow.keys) {
				ctx.returnFrame.keys ??= new Set();
				for (const key of flow.keys) ctx.returnFrame.keys.add(key);
			}
			return NO_FLOW;
		}
		case "ForOfStatement":
			return visitForOf(node, env, ctx);
		case "FunctionDeclaration": {
			// 블록 맨 앞에서 묶인 선언은 블록 끝에서 돌린다. 묶이지 않은 자리(switch case 등)는 여기서 묶고 돌린다.
			const name = nameOf(nodeField(node, "id"));
			const bound = name ? env.lookup(name) : undefined;
			if (name && !(bound?.kind === "fn" && bound.fn === node)) {
				env.declare(name, { kind: "fn", fn: node, scope: env });
				runClosure(node, closureScope(node, env, ctx), ctx);
			}
			return NO_FLOW;
		}
		case "FunctionExpression":
		case "ArrowFunctionExpression":
			runClosure(node, closureScope(node, env, ctx), ctx);
			return NO_FLOW;
		case "Identifier":
			return flowFromBinding(env.lookup(stringField(node, "name") ?? ""));
		case "Literal": {
			const value = node.value;
			if (typeof value === "string") return { object: false, keys: new Set([value]) };
			if (typeof value === "number") return { object: false, keys: new Set([String(value)]) };
			return NO_FLOW;
		}
		case "ObjectExpression":
			return visitObject(node, env, ctx);
		case "ArrayExpression":
			return visitArray(node, env, ctx);
		case "CallExpression":
			return analyzeCall(node, env, ctx);
		case "NewExpression":
			return visitNew(node, env, ctx);
		case "MemberExpression":
			return analyzeMember(node, env, ctx);
		case "ParenthesizedExpression":
		case "ChainExpression":
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSTypeAssertion":
		case "TSNonNullExpression":
		case "TSInstantiationExpression": {
			const expr = nodeField(node, "expression");
			return expr ? visit(expr, env, ctx) : NO_FLOW;
		}
		case "AssignmentExpression":
			return visitAssignment(node, env, ctx);
		case "ConditionalExpression": {
			const test = nodeField(node, "test");
			if (test) visit(test, env, ctx);
			const consequent = nodeField(node, "consequent");
			const alternate = nodeField(node, "alternate");
			const left = consequent ? visit(consequent, env, ctx) : NO_FLOW;
			const right = alternate ? visit(alternate, env, ctx) : NO_FLOW;
			return mergedFlow(left, right);
		}
		case "LogicalExpression": {
			const leftNode = nodeField(node, "left");
			const rightNode = nodeField(node, "right");
			const left = leftNode ? visit(leftNode, env, ctx) : NO_FLOW;
			const right = rightNode ? visit(rightNode, env, ctx) : NO_FLOW;
			return mergedFlow(left, right);
		}
		case "SequenceExpression": {
			let last: Flow = NO_FLOW;
			for (const expr of nodeList(node, "expressions")) last = visit(expr, env, ctx);
			return last;
		}
		case "AwaitExpression": {
			const arg = nodeField(node, "argument");
			return arg ? visit(arg, env, ctx) : NO_FLOW;
		}
		default:
			return visitChildren(node, env, ctx);
	}
}

function hasToolShape(obj: AstNode): boolean {
	let hasParameters = false;
	let hasExecute = false;
	for (const prop of nodeList(obj, "properties")) {
		if (prop.type !== "Property") continue;
		const name = staticKeyName(prop);
		if (name === "parameters") hasParameters = true;
		if (name === "execute") hasExecute = true;
	}
	return hasParameters && hasExecute;
}

function toolNameOf(obj: AstNode, mod: ModuleInfo): string {
	const nameProp = findProperty(obj, "name");
	const value = nameProp ? nodeField(nameProp, "value") : undefined;
	if (value) {
		const literal = staticString(value);
		if (literal) return literal;
		const inner = unwrap(value);
		const identifier = nameOf(inner);
		if (identifier) return identifier;
		return sourceSnippet(mod, value);
	}
	return sourceSnippet(mod, obj);
}

interface ToolCandidate {
	obj: AstNode;
	// 도구 객체를 감싼 블록·함수 노드(바깥 → 안). 어휘 범위를 다시 만드는 데 쓴다.
	chain: AstNode[];
}

function collectToolCandidates(node: AstNode, chain: AstNode[], out: ToolCandidate[]): void {
	if (node.type === "ObjectExpression" && hasToolShape(node)) out.push({ obj: node, chain });
	const scoped = node.type === "BlockStatement" || node.type === "StaticBlock" || isFunctionNode(node);
	const inner = scoped ? [...chain, node] : chain;
	for (const key of visitorKeys[node.type] ?? []) {
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				const child = asNode(item);
				if (child) collectToolCandidates(child, inner, out);
			}
		} else {
			const child = asNode(value);
			if (child) collectToolCandidates(child, inner, out);
		}
	}
}

function checkToolObject(
	candidate: ToolCandidate,
	mod: ModuleInfo,
	state: ScanState,
	issues: ToolParamIssue[],
): ToolCheckSummary {
	const { obj, chain } = candidate;
	const toolName = toolNameOf(obj, mod);
	const run: ToolRun = {
		toolName,
		state,
		schema: new Map(),
		readNames: new Set(),
		issues: [],
		issueKeys: new Set(),
	};
	const parametersProp = findProperty(obj, "parameters");
	const executeProp = findProperty(obj, "execute");
	const parametersValue = parametersProp ? nodeField(parametersProp, "value") : undefined;
	if (parametersValue && extractSchemaKeys(state, run, parametersValue, mod)) {
		const executeValue = executeProp ? nodeField(executeProp, "value") : undefined;
		const execute = executeValue
			? resolveFunctionRef(state, executeValue, scopeFromChain(mod, chain), mod, 0)
			: undefined;
		if (execute) {
			const ctx: EvalCtx = {
				run,
				mod: execute.mod,
				hop: execute.hop,
				stack: new Map(),
				depth: 0,
				returnFrame: { object: false, keys: undefined },
			};
			analyzeFunctionCall(execute.fn, execute.mod, execute.hop, [OBJECT_FLOW], execute.scope, ctx);
			for (const [key, info] of run.schema) {
				if (run.readNames.has(key) || info.marked) continue;
				addIssue(
					run,
					info.file,
					info.line,
					key,
					"unused",
					"스키마에 선언했지만 실행 함수가 읽지 않음 (일부러 남기면 // unused-param: <이유>)",
				);
			}
		} else if (executeProp) {
			addIssue(run, mod.rel, lineAt(mod, executeProp.start), "execute", "schema", "execute 함수를 찾을 수 없음");
		}
	}
	issues.push(...run.issues);
	return {
		file: mod.rel,
		line: lineAt(mod, obj.start),
		name: toolName,
		schemaKeys: [...run.schema.keys()].sort(),
		readKeys: [...run.readNames].sort(),
	};
}

export function scanToolParams(rootInput: string): ToolParamsReport {
	const root = resolve(rootInput);
	const state: ScanState = { root, cache: new Map(), parseIssues: new Map() };
	const tools: ToolCheckSummary[] = [];
	const issues: ToolParamIssue[] = [];
	const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(root)].map((file) => file.replaceAll("\\", "/")).sort();
	for (const rel of files) {
		const mod = loadModule(state, join(root, rel));
		if (!mod) continue;
		const candidates: ToolCandidate[] = [];
		collectToolCandidates(mod.program, [], candidates);
		for (const candidate of candidates) tools.push(checkToolObject(candidate, mod, state, issues));
	}
	issues.push(...state.parseIssues.values());
	return { tools, issues };
}

export function formatToolParamIssue(issue: ToolParamIssue): string {
	return `${issue.file}:${issue.line}: ${issue.name} — ${issue.tool}: ${issue.detail}`;
}

if (import.meta.main) {
	const rootArg = process.argv.find((arg) => arg.startsWith("--root="))?.slice(7);
	const repo = rootArg ?? join(import.meta.dir, "..", "..");
	let report: ToolParamsReport;
	try {
		report = scanToolParams(repo);
	} catch (error) {
		console.error(`[check-tool-params] ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
		report = { tools: [], issues: [] };
	}
	for (const issue of report.issues) console.error(formatToolParamIssue(issue));
	if (report.issues.length > 0) {
		console.error(`[check-tool-params] 도구 ${report.tools.length}개에서 ${report.issues.length}건 위반`);
		process.exitCode = 1;
	}
}
