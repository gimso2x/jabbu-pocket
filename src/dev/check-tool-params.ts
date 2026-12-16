// 호스트 도구 정의의 `parameters.properties` 키와 실행 함수가 읽는 `params.<이름>`을 AST로 대조한다.
// 스키마에 없는 이름을 읽거나 선언만 하고 읽지 않는 이름이 있으면 실패한다. 일부러 선언만 남긴 속성은
// 그 속성 키가 있는 줄이나 바로 앞 줄에 `// unused-param: <이유>` 표지를 붙인다.
// `params`를 통째로 넘긴 함수는 같은 파일이나 import 한 단계까지 따라가 키를 모으고, 못 따라가면 실패한다.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync, visitorKeys } from "oxc-parser";

interface AstNode extends Record<string, unknown> {
	type: string;
	start: number;
	end: number;
}

type Flow = { object: boolean; keys?: ReadonlySet<string> };
type Binding = { kind: "object" } | { kind: "keys"; keys: ReadonlySet<string> } | { kind: "none" };
type Env = Map<string, Binding>;

const NO_FLOW: Flow = { object: false };
const OBJECT_FLOW: Flow = { object: true };
const UNUSED_MARKER = /\/\/\s*unused-param:\s*\S/;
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
	functions: Map<string, AstNode>;
	consts: Map<string, AstNode>;
	imports: Map<string, ImportRef>;
}

interface ScanState {
	root: string;
	cache: Map<string, ModuleInfo>;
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
	stack: Set<string>;
	depth: number;
	returnFrame: { object: boolean; keys: Set<string> | undefined };
}

interface ResolvedFunction {
	fn: AstNode;
	mod: ModuleInfo;
	hop: number;
	closure: boolean;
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

function walkAst(root: AstNode, visit: (node: AstNode) => void): void {
	const stack: AstNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) continue;
		visit(current);
		for (const key of visitorKeys[current.type] ?? []) {
			const value = current[key];
			if (Array.isArray(value)) {
				for (const item of value) {
					const child = asNode(item);
					if (child) stack.push(child);
				}
			} else {
				const child = asNode(value);
				if (child) stack.push(child);
			}
		}
	}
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

function hasUnusedMarker(mod: ModuleInfo, startOffset: number, endOffset = startOffset): boolean {
	const first = lineAt(mod, startOffset);
	const last = lineAt(mod, endOffset);
	for (let line = Math.max(1, first - 1); line <= last; line += 1) {
		if (UNUSED_MARKER.test(lineText(mod, line))) return true;
	}
	return false;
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
	};
	for (const stmt of nodeList(program, "body")) {
		if (stmt.type === "ImportDeclaration") {
			const sourceName = staticString(nodeField(stmt, "source"));
			if (!sourceName) continue;
			for (const spec of nodeList(stmt, "specifiers")) {
				if (spec.type !== "ImportSpecifier") continue;
				const local = nameOf(nodeField(spec, "local"));
				const importedNode = nodeField(spec, "imported");
				const imported = importedNode ? (staticString(importedNode) ?? nameOf(importedNode)) : undefined;
				if (local && imported) mod.imports.set(local, { source: sourceName, imported });
			}
			continue;
		}
		let decl: AstNode | undefined = stmt;
		if (stmt.type === "ExportNamedDeclaration") decl = nodeField(stmt, "declaration");
		if (!decl) continue;
		if (decl.type === "FunctionDeclaration") {
			const fnName = nameOf(nodeField(decl, "id"));
			if (fnName && !mod.functions.has(fnName)) mod.functions.set(fnName, decl);
		} else if (decl.type === "VariableDeclaration") {
			for (const item of nodeList(decl, "declarations")) {
				const id = nodeField(item, "id");
				const init = nodeField(item, "init");
				const varName = nameOf(id);
				if (!varName || !init) continue;
				mod.consts.set(varName, init);
				const fn = functionValue(init);
				if (fn && !mod.functions.has(varName)) mod.functions.set(varName, fn);
			}
		}
	}
	walkAst(program, (current) => {
		if (current.type === "FunctionDeclaration") {
			const fnName = nameOf(nodeField(current, "id"));
			if (fnName && !mod.functions.has(fnName)) mod.functions.set(fnName, current);
		} else if (current.type === "VariableDeclarator") {
			const id = nodeField(current, "id");
			const init = nodeField(current, "init");
			const varName = nameOf(id);
			if (!varName || !init) return;
			const fn = functionValue(init);
			if (fn && !mod.functions.has(varName)) mod.functions.set(varName, fn);
		}
	});
	return mod;
}

function resolveImportPath(fromAbs: string, source: string): string | undefined {
	if (!source.startsWith(".")) return undefined;
	const base = resolve(dirname(fromAbs), source);
	const candidates = base.endsWith(".ts") ? [base] : [base, `${base}.ts`, join(base, "index.ts")];
	for (const candidate of candidates) {
		if (candidate.endsWith(".ts") && existsSync(candidate)) return candidate;
	}
	return undefined;
}

function loadModule(state: ScanState, abs: string): ModuleInfo | undefined {
	const cached = state.cache.get(abs);
	if (cached) return cached;
	if (!existsSync(abs)) return undefined;
	const rel = relative(state.root, abs).replaceAll("\\", "/");
	const source = readFileSync(abs, "utf8");
	const parsed = parseSync(abs, source);
	if (parsed.errors.length > 0) return undefined;
	const program = asNode(parsed.program);
	if (!program) return undefined;
	const mod = buildModule(abs, rel, source, program);
	state.cache.set(abs, mod);
	return mod;
}

function followImport(
	state: ScanState,
	mod: ModuleInfo,
	ref: ImportRef,
	hop: number,
): { mod: ModuleInfo; hop: number } | undefined {
	if (hop >= 1) return undefined;
	const abs = resolveImportPath(mod.abs, ref.source);
	if (!abs) return undefined;
	const target = loadModule(state, abs);
	return target ? { mod: target, hop: hop + 1 } : undefined;
}

function resolveConstExpr(
	state: ScanState,
	expr: AstNode,
	mod: ModuleInfo,
	hop: number,
	seen: Set<string>,
): ResolvedExpr | undefined {
	const target = unwrap(expr);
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
	if (!next) return undefined;
	const importedConst = next.mod.consts.get(ref.imported);
	if (!importedConst) return undefined;
	return resolveConstExpr(state, importedConst, next.mod, next.hop, seen);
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
			marked: hasUnusedMarker(mod, keyNode.start, prop.end),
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
	const propertiesProp = findProperty(schema.obj, "properties");
	if (!propertiesProp) {
		addIssue(
			run,
			schema.mod.rel,
			lineAt(schema.mod, schema.obj.start),
			"parameters",
			"schema",
			"스키마에 properties가 없음",
		);
		return false;
	}
	const propertiesValue = nodeField(propertiesProp, "value");
	const properties = propertiesValue ? resolveObjectExpr(state, propertiesValue, schema.mod, schema.hop) : undefined;
	if (!properties) {
		addIssue(
			run,
			schema.mod.rel,
			lineAt(schema.mod, propertiesProp.start),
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
	if (!binding || binding.kind === "none") return NO_FLOW;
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

function bindPatternNamesNone(pattern: AstNode, env: Env): void {
	const inner = unwrap(pattern);
	if (inner.type === "Identifier") {
		const name = stringField(inner, "name");
		if (name) env.set(name, { kind: "none" });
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

function bindDestructureLocals(pattern: AstNode, env: Env, restObject: boolean): void {
	for (const prop of nodeList(pattern, "properties")) {
		if (prop.type === "RestElement") {
			const arg = nodeField(prop, "argument");
			const name = nameOf(arg);
			if (name) env.set(name, restObject ? { kind: "object" } : { kind: "none" });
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

function keySetFromExpr(expr: AstNode, env: Env): ReadonlySet<string> | undefined {
	const inner = unwrap(expr);
	const literal = staticString(inner);
	if (literal !== undefined) return new Set([literal]);
	if (inner.type === "Identifier") {
		const binding = env.get(stringField(inner, "name") ?? "");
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

function resolveCallee(calleeRaw: AstNode, ctx: EvalCtx): ResolvedFunction | undefined {
	const callee = unwrap(calleeRaw);
	if (callee.type === "FunctionExpression" || callee.type === "ArrowFunctionExpression") {
		return { fn: callee, mod: ctx.mod, hop: ctx.hop, closure: true };
	}
	if (callee.type !== "Identifier") return undefined;
	const name = stringField(callee, "name");
	if (!name) return undefined;
	const local = ctx.mod.functions.get(name);
	if (local) return { fn: local, mod: ctx.mod, hop: ctx.hop, closure: false };
	const ref = ctx.mod.imports.get(name);
	if (!ref) return undefined;
	const next = followImport(ctx.run.state, ctx.mod, ref, ctx.hop);
	if (!next) return undefined;
	const target = next.mod.functions.get(ref.imported);
	if (!target) return undefined;
	return { fn: target, mod: next.mod, hop: next.hop, closure: false };
}

function bindParameter(pattern: AstNode, flow: Flow, env: Env, ctx: EvalCtx): void {
	const inner = unwrap(pattern);
	if (inner.type === "AssignmentPattern") {
		const left = nodeField(inner, "left");
		if (left) bindParameter(left, flow, env, ctx);
		return;
	}
	const name = nameOf(inner);
	if (name) {
		env.set(name, bindingOf(flow));
		return;
	}
	if (inner.type === "ObjectPattern") {
		if (flow.object) collectDestructureKeys(inner, ctx);
		bindDestructureLocals(inner, env, flow.object);
		return;
	}
	bindPatternNamesNone(inner, env);
}

function analyzeFunctionCall(
	fn: AstNode,
	fnMod: ModuleInfo,
	fnHop: number,
	args: Flow[],
	closureEnv: Env | undefined,
	ctx: EvalCtx,
): Flow {
	const signature = `${fnMod.rel}:${fn.start}:${fnHop}:${args
		.map((arg) => (arg.object ? "o" : arg.keys ? [...arg.keys].sort().join(",") : "-"))
		.join("|")}`;
	if (ctx.stack.has(signature) || ctx.depth > 24) return NO_FLOW;
	ctx.stack.add(signature);
	const calleeCtx: EvalCtx = {
		...ctx,
		mod: fnMod,
		hop: fnHop,
		depth: ctx.depth + 1,
		returnFrame: { object: false, keys: undefined },
	};
	const env: Env = closureEnv ? new Map(closureEnv) : new Map();
	const params = nodeList(fn, "params");
	for (let i = 0; i < params.length; i += 1) {
		const param = params[i];
		if (param) bindParameter(param, args[i] ?? NO_FLOW, env, calleeCtx);
	}
	try {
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

function runClosure(fn: AstNode, env: Env, ctx: EvalCtx): void {
	const body = nodeField(fn, "body");
	if (!body) return;
	const closureCtx: EvalCtx = { ...ctx, returnFrame: { object: false, keys: undefined } };
	visit(body, env, closureCtx);
}

function shadowFunctionParams(fn: AstNode, env: Env): void {
	for (const param of nodeList(fn, "params")) bindPatternNamesNone(param, env);
}

function analyzeIterationCallback(cb: AstNode, keys: ReadonlySet<string>, env: Env, ctx: EvalCtx): void {
	const childEnv: Env = new Map(env);
	const params = nodeList(cb, "params");
	for (let i = 0; i < params.length; i += 1) {
		const param = params[i];
		if (!param) continue;
		if (i === 0 && param.type === "Identifier") {
			const name = nameOf(param);
			if (name) childEnv.set(name, { kind: "keys", keys });
		} else bindPatternNamesNone(param, childEnv);
	}
	runClosure(cb, childEnv, ctx);
}

function analyzeCall(call: AstNode, env: Env, ctx: EvalCtx): Flow {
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
	if (!isFunctionNode(callee)) visit(calleeRaw, env, ctx);
	const argFlows: Flow[] = [];
	for (const arg of argsRaw) {
		const target = arg.type === "SpreadElement" ? nodeField(arg, "argument") : arg;
		argFlows.push(target ? visit(target, env, ctx) : NO_FLOW);
	}
	if (callee.type === "MemberExpression" && safeBuiltinName(callee)) return NO_FLOW;
	const hasObjectArg = argFlows.some((flow) => flow.object);
	const resolved = resolveCallee(calleeRaw, ctx);
	if (resolved) {
		if (!hasObjectArg) return NO_FLOW;
		return analyzeFunctionCall(
			resolved.fn,
			resolved.mod,
			resolved.hop,
			argFlows,
			resolved.closure ? env : undefined,
			ctx,
		);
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

function analyzeMember(member: AstNode, env: Env, ctx: EvalCtx): Flow {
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

function visit(node: AstNode, env: Env, ctx: EvalCtx): Flow {
	switch (node.type) {
		case "Program":
		case "BlockStatement": {
			for (const stmt of nodeList(node, "body")) visit(stmt, env, ctx);
			return NO_FLOW;
		}
		case "VariableDeclaration": {
			for (const decl of nodeList(node, "declarations")) {
				const id = nodeField(decl, "id");
				const init = nodeField(decl, "init");
				const flow = init ? visit(init, env, ctx) : NO_FLOW;
				if (!id) continue;
				if (id.type === "Identifier") {
					const name = stringField(id, "name");
					if (name) env.set(name, bindingOf(flow));
				} else if (id.type === "ObjectPattern") {
					if (flow.object) collectDestructureKeys(id, ctx);
					bindDestructureLocals(id, env, flow.object);
				} else {
					bindPatternNamesNone(id, env);
				}
			}
			return NO_FLOW;
		}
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
		case "ForOfStatement": {
			const right = nodeField(node, "right");
			const left = nodeField(node, "left");
			const body = nodeField(node, "body");
			const rightFlow = right ? visit(right, env, ctx) : NO_FLOW;
			const loopEnv: Env = new Map(env);
			const keys = rightFlow.keys;
			if (left?.type === "VariableDeclaration") {
				const decl = nodeList(left, "declarations")[0];
				const id = decl ? nodeField(decl, "id") : undefined;
				const name = nameOf(id);
				if (name) loopEnv.set(name, keys ? { kind: "keys", keys } : { kind: "none" });
				else if (id) bindPatternNamesNone(id, loopEnv);
			} else if (left) {
				const name = nameOf(left);
				if (name) loopEnv.set(name, keys ? { kind: "keys", keys } : { kind: "none" });
				else bindPatternNamesNone(left, loopEnv);
			}
			if (body) visit(body, loopEnv, ctx);
			return NO_FLOW;
		}
		case "FunctionDeclaration":
			return NO_FLOW;
		case "FunctionExpression":
		case "ArrowFunctionExpression": {
			const closureEnv: Env = new Map(env);
			shadowFunctionParams(node, closureEnv);
			runClosure(node, closureEnv, ctx);
			return NO_FLOW;
		}
		case "Identifier":
			return flowFromBinding(env.get(stringField(node, "name") ?? ""));
		case "Literal": {
			const value = node.value;
			if (typeof value === "string") return { object: false, keys: new Set([value]) };
			if (typeof value === "number") return { object: false, keys: new Set([String(value)]) };
			return NO_FLOW;
		}
		case "ObjectExpression": {
			let spreadObject = false;
			for (const prop of nodeList(node, "properties")) {
				if (prop.type === "SpreadElement") {
					const arg = nodeField(prop, "argument");
					const flow = arg ? visit(arg, env, ctx) : NO_FLOW;
					if (flow.object) spreadObject = true;
				} else if (prop.type === "Property") {
					if (prop.computed === true) {
						const key = nodeField(prop, "key");
						if (key) visit(key, env, ctx);
					}
					const value = nodeField(prop, "value");
					if (value) visit(value, env, ctx);
				}
			}
			return spreadObject ? OBJECT_FLOW : NO_FLOW;
		}
		case "ArrayExpression": {
			let keys: Set<string> | undefined = new Set();
			for (const element of nodeList(node, "elements")) {
				if (!keys) break;
				if (element.type === "SpreadElement") {
					const arg = nodeField(element, "argument");
					if (arg) visit(arg, env, ctx);
					keys = undefined;
					break;
				}
				const flow = visit(element, env, ctx);
				if (!flow.keys) {
					keys = undefined;
					break;
				}
				for (const key of flow.keys) keys.add(key);
			}
			return keys ? { object: false, keys } : NO_FLOW;
		}
		case "CallExpression":
			return analyzeCall(node, env, ctx);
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
		case "AssignmentExpression": {
			const right = nodeField(node, "right");
			const flow = right ? visit(right, env, ctx) : NO_FLOW;
			const left = nodeField(node, "left");
			if (left?.type === "Identifier") {
				const name = stringField(left, "name");
				if (name) env.set(name, bindingOf(flow));
			}
			return flow;
		}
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
		default: {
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

function checkToolObject(obj: AstNode, mod: ModuleInfo, state: ScanState, issues: ToolParamIssue[]): ToolCheckSummary {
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
		let fnNode = functionValue(executeValue);
		let fnMod = mod;
		let fnHop = 0;
		if (!fnNode && executeValue) {
			const inner = unwrap(executeValue);
			const name = nameOf(inner);
			if (name) {
				const local = mod.functions.get(name);
				const ref = local ? undefined : mod.imports.get(name);
				const next = ref ? followImport(state, mod, ref, 0) : undefined;
				fnNode = local ?? (next && ref ? next.mod.functions.get(ref.imported) : undefined);
				if (fnNode && next) {
					fnMod = next.mod;
					fnHop = next.hop;
				}
			}
		}
		if (fnNode) {
			const ctx: EvalCtx = {
				run,
				mod: fnMod,
				hop: fnHop,
				stack: new Set(),
				depth: 0,
				returnFrame: { object: false, keys: undefined },
			};
			analyzeFunctionCall(fnNode, fnMod, fnHop, [OBJECT_FLOW], undefined, ctx);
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
	const state: ScanState = { root, cache: new Map() };
	const tools: ToolCheckSummary[] = [];
	const issues: ToolParamIssue[] = [];
	const files = [...new Bun.Glob("src/**/*.ts").scanSync(root)].map((file) => file.replaceAll("\\", "/")).sort();
	for (const rel of files) {
		const abs = join(root, rel);
		let mod = state.cache.get(abs);
		if (!mod) {
			const source = readFileSync(abs, "utf8");
			const parsed = parseSync(abs, source);
			if (parsed.errors.length > 0) {
				const first = parsed.errors[0];
				const offset = first?.labels[0]?.start ?? 0;
				const line = source.slice(0, offset).split("\n").length;
				issues.push({
					file: rel,
					line,
					tool: "<parse>",
					name: rel,
					kind: "parse",
					detail: first?.message ?? "TypeScript 파싱 실패",
				});
				continue;
			}
			const program = asNode(parsed.program);
			if (!program) continue;
			const candidates: AstNode[] = [];
			walkAst(program, (current) => {
				if (current.type === "ObjectExpression" && hasToolShape(current)) candidates.push(current);
			});
			if (candidates.length === 0) continue;
			mod = buildModule(abs, rel, source, program);
			state.cache.set(abs, mod);
		}
		const candidates: AstNode[] = [];
		walkAst(mod.program, (current) => {
			if (current.type === "ObjectExpression" && hasToolShape(current)) candidates.push(current);
		});
		for (const candidate of candidates) tools.push(checkToolObject(candidate, mod, state, issues));
	}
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
