// 문서↔코드 정합성 게이트: 문서가 말하는 CLI 명령·플래그·채팅 명령, 설정 키, 파일 경로·링크, 게이트 이름과 개수가
// 코드에 있는지 센다. 코드 사실은 소스 파일을 글자로 읽어 정규식으로 뽑고(런타임 모듈을 불러오거나 소스를 실행하지
// 않는다), CLI 사용법만 `bun src/main.ts --help` 출력을 받는다. 0건이면 rc=0, 아니면 줄마다 `종류\t문서:줄\t토큰\t이유`.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { checkChangelog } from "./check-doc-drift-changelog";
import { checkSkeleton } from "./check-doc-drift-skeleton";
import { checkValueDrift } from "./check-doc-drift-values";

type Finding = { kind: string; doc: string; token: string; why: string };
/** `fence`: 줄을 감싼 코드 펜스의 언어(없는 펜스는 "plain"), 펜스 밖이면 null. */
type Line = { n: number; text: string; fence: string | null };
type Doc = { rel: string; lines: Line[]; pathsOnly: boolean };
interface Facts {
	root: string;
	commands: Map<string, Set<string>>;
	usageFlags: Set<string>;
	signatureFlags: Set<string>;
	usageGates: Set<string>;
	parserText: string;
	srcText: string;
	chatCommands: Set<string>;
	rootKeys: string[];
	/** `REMOVED_ROOT_KEYS`: a config holding one is refused, so a document must not present it as a setting. */
	removedRootKeys: string[];
	keyNames: Map<string, Set<string>>;
	gates: string[];
	codeFiles: string[];
}
type Check = (docs: Doc[], facts: Facts) => Finding[];

const DOC_FILES = ["README.md", "CONTRIBUTING.md", "SECURITY.md", "AGENTS.md", "REVIEW.md", "CHANGELOG.md"];
const FILE_EXT = /^(?:ts|js|json|md|db|lock|log|sh|yml|yaml|txt|ok|tmp|sock|pid)$/;
const HELP_FLAGS = new Set(["--help", "--version"]);

function walk(dir: string, rel: string, keep: (p: string) => boolean): string[] {
	const out: string[] = [];
	for (const e of existsSync(join(dir, rel)) ? readdirSync(join(dir, rel), { withFileTypes: true }) : []) {
		const p = rel === "" ? e.name : `${rel}/${e.name}`;
		if (e.isDirectory()) {
			if (e.name !== "node_modules" && e.name !== ".git") out.push(...walk(dir, p, keep));
		} else if (keep(p)) out.push(p);
	}
	return out.sort();
}

function parseLines(text: string): Line[] {
	let fence: string | null = null;
	const lines: Line[] = [];
	text.split("\n").forEach((raw, i) => {
		const m = /^\s*```(\S*)/.exec(raw);
		if (m !== null) fence = fence === null ? m[1] || "plain" : null;
		else lines.push({ n: i + 1, text: raw, fence });
	});
	return lines;
}

function readDocs(root: string): Doc[] {
	const md = (p: string) => p.endsWith(".md");
	const rels = [...DOC_FILES, ...walk(root, "docs", md), ...walk(root, "changelog.d", md)];
	return rels
		.filter((r) => existsSync(join(root, r)))
		.map((rel) => ({
			rel,
			lines: parseLines(readFileSync(join(root, rel), "utf8")),
			pathsOnly: rel === "CHANGELOG.md" || rel.startsWith("changelog.d/"),
		}));
}

/** 줄에서 코드로 읽을 조각: 펜스 안은 줄 전체(`text` 펜스 제외), 펜스 밖은 인라인 백틱 안쪽. */
function codeSpans(line: Line): string[] {
	if (line.fence === "text") return [];
	if (line.fence !== null) return [line.text];
	return [...line.text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** `open` 뒤쪽 첫 `{`에서 짝이 맞는 `}`까지의 본문. */
function braceBody(text: string, from: number): string {
	const start = text.indexOf("{", from);
	let depth = 0;
	for (let i = start; start >= 0 && i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return text.slice(start + 1, i);
	}
	return "";
}

function constStrings(text: string, name: string, seen = new Set<string>()): string[] {
	const at = text.search(new RegExp(`\\b${name}\\b[^=\\n]*=\\s*(?:new Set\\()?\\[`));
	if (at < 0 || seen.has(name)) return [];
	seen.add(name);
	const body = text.slice(text.indexOf("[", at), text.indexOf("]", at));
	const spread = [...body.matchAll(/\.\.\.([A-Z_]+)/g)].flatMap((m) => constStrings(text, m[1] ?? "", seen));
	return [...[...body.matchAll(/"([^"\n]+)"/g)].map((m) => m[1] ?? ""), ...spread];
}

/** 타입 이름이 가리키는 본문(interface·type)에 나온 속성 이름을 따라 내려가며 모은다. `Record<`는 "*"(임의 키). */
function typeNames(src: string, typeText: string, seen: Set<string>): Set<string> {
	const names = new Set<string>();
	if (typeText.includes("Record<")) names.add("*");
	for (const m of typeText.matchAll(/(\w+)\??\s*:/g)) names.add(m[1] ?? "");
	for (const m of typeText.matchAll(/\b[A-Z]\w+\b/g)) {
		const name = m[0];
		if (seen.has(name)) continue;
		seen.add(name);
		const decl = new RegExp(`\\b(?:interface|type)\\s+${name}\\b[^{=;]*(?:=[^{;]*)?\\{`).exec(src);
		if (decl !== null) for (const n of typeNames(src, braceBody(src, decl.index), seen)) names.add(n);
	}
	return names;
}

function configKeyNames(src: string, rootKeys: string[]): Map<string, Set<string>> {
	const decl = /\binterface JabbuConfig\b/.exec(src);
	const body = decl === null ? "" : braceBody(src, decl.index);
	const out = new Map<string, Set<string>>();
	for (const key of rootKeys) {
		const m = new RegExp(`^\\t${key}\\??:\\s*`, "m").exec(body);
		let end = m === null ? -1 : m.index + m[0].length;
		for (let depth = 0; end >= 0 && end < body.length; end++) {
			const c = body[end];
			if ("{<([".includes(c ?? "")) depth++;
			else if ("}>)]".includes(c ?? "")) depth--;
			else if (c === ";" && depth === 0) break;
		}
		out.set(key, m === null ? new Set() : typeNames(src, body.slice(m.index + m[0].length, end), new Set()));
	}
	return out;
}

function usageFacts(usage: string) {
	const commands = new Map<string, Set<string>>();
	for (const m of usage.matchAll(/^ {2}([a-z][a-z0-9-]*)(?: ([a-z0-9]+)(?= |$))?/gm)) {
		const subs = commands.get(m[1] ?? "") ?? new Set<string>();
		if (m[2] !== undefined) subs.add(m[2]);
		commands.set(m[1] ?? "", subs);
	}
	const usageFlags = new Set(usage.match(/--[a-z][a-z0-9-]*/g) ?? []);
	const signatureFlags = new Set(usage.match(/^ {2}[a-z].*$/gm)?.flatMap((l) => l.match(/--[a-z][a-z0-9-]*/g) ?? []));
	const gateAt = usage.indexOf("gates: ");
	const gateText = gateAt < 0 ? "" : (/^(?: {20,}[^\n]*\n?)+/m.exec(usage.slice(gateAt - 33))?.[0] ?? "");
	const items = gateText
		.replace(/\([^)]*\)/g, "")
		.replace(/\s+/g, " ")
		.replace(/^ ?gates: /, "")
		.split(",");
	const usageGates = new Set(items.map((g) => g.trim()).filter((g) => /^[a-z_]+$/.test(g)));
	return { commands, usageFlags, signatureFlags, usageGates };
}

function readFacts(root: string, usage: string): Facts {
	const read = (rel: string) =>
		existsSync(join(root, rel)) ? stripComments(readFileSync(join(root, rel), "utf8")) : "";
	const srcFiles = walk(root, "src", (p) => p.endsWith(".ts"));
	const codeFiles = [...srcFiles, ...walk(root, "scripts", () => true), ...walk(root, "test", () => true)];
	const srcText = srcFiles.map(read).join("\n");
	const rootKeys = constStrings(read("src/config-root-keys.ts") || read("src/config.ts"), "ROOT_KEYS");
	const commandText = read("src/core/types.ts");
	const at = commandText.search(/\bCOMMAND_TEXT\b[^=\n]*=\s*\{/);
	const chat = at < 0 ? "" : braceBody(commandText, at);
	return {
		root,
		...usageFacts(usage),
		parserText: srcFiles
			.filter((f) => f.startsWith("src/cli/") || f === "src/main.ts")
			.map(read)
			.join("\n"),
		srcText,
		chatCommands: new Set([...chat.matchAll(/^\s*"?([a-z-]+)"?\s*:/gm)].map((m) => m[1] ?? "")),
		rootKeys,
		removedRootKeys: constStrings(read("src/config-removed-keys.ts"), "REMOVED_ROOT_KEYS"),
		keyNames: configKeyNames(srcText, rootKeys),
		gates: constStrings(read("src/ops/gates.ts"), "GATE_NAMES"),
		codeFiles,
	};
}

const finding = (kind: string, doc: Doc, n: number, token: string, why: string): Finding => ({
	kind,
	doc: `${doc.rel}:${n}`,
	token,
	why,
});

const CLI = /(?:jabbu-pocket|(?<![\w-])jb|bun src\/main\.ts)\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?([^\n]*)/g;

const checkCli: Check = (docs, f) => {
	const out: Finding[] = [];
	const flagInParser = (flag: string) => {
		const name = flag.slice(2);
		return new RegExp(`["'\`]--?${name}["'\`=]|["']${name}["']\\s*:|\\b${name}\\s*:\\s*\\{\\s*type`).test(f.parserText);
	};
	for (const flag of f.signatureFlags) {
		if (!HELP_FLAGS.has(flag) && !flagInParser(flag))
			out.push({ kind: "cli", doc: "usage", token: flag, why: "USAGE의 플래그가 파서 코드에 없음" });
	}
	for (const doc of docs.filter((d) => !d.pathsOnly)) {
		for (const line of doc.lines) {
			for (const span of codeSpans(line)) {
				for (const m of span.matchAll(CLI)) {
					const [, cmd = "", sub, rest = ""] = m;
					const subs = f.commands.get(cmd);
					if (subs === undefined) out.push(finding("cli", doc, line.n, cmd, "USAGE에 없는 명령"));
					else if (sub !== undefined && subs.size > 0 && !subs.has(sub))
						out.push(finding("cli", doc, line.n, `${cmd} ${sub}`, "USAGE에 없는 하위 명령"));
					for (const flag of rest.split(/\s*(?:&&|\|\||\||;|#)/)[0]?.match(/--[a-z][a-z0-9-]*/g) ?? [])
						if (!f.usageFlags.has(flag) && !HELP_FLAGS.has(flag))
							out.push(finding("cli", doc, line.n, `${cmd} ${flag}`, "USAGE에 없는 플래그"));
				}
				for (const m of span.matchAll(/(?<![\w!])!([a-z][a-z-]*)\b/g)) {
					const name = m[1] ?? "";
					if (!f.chatCommands.has(name) && !f.srcText.includes(`!${name}`))
						out.push(finding("chat", doc, line.n, `!${name}`, "COMMAND_TEXT·코드에 없는 채팅 명령"));
				}
			}
		}
	}
	return out;
};

/** 펜스 json 블록 하나에서 깊이 1·2의 키를 `[깊이, 키, 부모 키, 줄]`로 뽑는다(문서 예시는 JSON.parse가 안 되는 줄임표가 있다). */
function jsonKeys(lines: Line[]): [number, string, string, number][] {
	const out: [number, string, string, number][] = [];
	let depth = 0;
	const last: string[] = [];
	let prev = -2;
	for (const line of lines.filter((l) => l.fence === "json")) {
		if (line.n !== prev + 1) depth = 0;
		prev = line.n;
		for (const m of line.text.matchAll(/"([^"\\]*)"(\s*:)?|[{}]/g)) {
			if (m[0] === "{") depth++;
			else if (m[0] === "}") depth--;
			else if (m[2] !== undefined && depth >= 1 && depth <= 2) {
				out.push([depth, m[1] ?? "", last[depth - 1] ?? "", line.n]);
				last[depth] = m[1] ?? "";
			}
		}
	}
	return out;
}

const checkConfigKeys: Check = (docs, f) => {
	const out: Finding[] = [];
	const known = new Set(f.rootKeys);
	for (const doc of docs.filter((d) => !d.pathsOnly)) {
		for (const line of doc.lines.filter((l) => l.fence === null && !l.text.includes("거부"))) {
			for (const m of line.text.matchAll(/`([a-z][A-Za-z]*)(?:\.[a-z][A-Za-z]*)*`/g))
				if (f.removedRootKeys.includes(m[1] ?? ""))
					out.push(finding("config", doc, line.n, m[0].slice(1, -1), "제거된 설정 키(설정에 있으면 거부됨)"));
			for (const m of line.text.matchAll(/`([a-z][A-Za-z]*)((?:\.[a-z][A-Za-z]*)+)`/g)) {
				const root = m[1] ?? "";
				const names = f.keyNames.get(root);
				if (names === undefined || names.has("*")) continue;
				const segs = (m[2] ?? "").slice(1).split(".");
				const bad = FILE_EXT.test(segs.at(-1) ?? "") ? undefined : segs.find((s) => !names.has(s));
				if (bad !== undefined)
					out.push(finding("config", doc, line.n, m[0].slice(1, -1), `설정 키 ${root}.${bad} 없음`));
			}
		}
		const rows = jsonKeys(doc.lines);
		const tops = rows.filter((r) => r[0] === 1);
		if (tops.filter((r) => known.has(r[1])).length * 2 <= tops.length) continue;
		for (const [depth, key, parent, n] of rows) {
			const names = f.keyNames.get(parent);
			if (depth === 1 && !known.has(key)) out.push(finding("config", doc, n, key, "설정 최상위 키 아님(예시 객체)"));
			if (depth === 2 && names !== undefined && !names.has("*") && !names.has(key))
				out.push(finding("config", doc, n, `${parent}.${key}`, "설정 하위 키 아님(예시 객체)"));
		}
	}
	// 설정 표는 사용 설명서의 어느 주제 문서에 있든 찾는다(문서를 나누거나 옮겨도 검사가 조용히 빠지지 않게).
	const configHead = /^(#{2,3}) .*config\.json/;
	const guide = docs.find((d) => d.lines.some((l) => configHead.test(l.text)));
	const head = guide?.lines.findIndex((l) => configHead.test(l.text)) ?? -1;
	if (guide !== undefined && head >= 0) {
		const level = configHead.exec(guide.lines[head]?.text ?? "")?.[1]?.length ?? 3;
		const end = guide.lines.findIndex((l, i) => i > head && (/^(#+) /.exec(l.text)?.[1]?.length ?? 7) <= level);
		const rows = guide.lines.slice(head, end < 0 ? undefined : end).flatMap((l) => {
			const cell = /^\|([^|]*)\|/.exec(l.text)?.[1] ?? "";
			return [...cell.matchAll(/`([A-Za-z]+)[`.]/g)].map((m) => m[1] ?? "");
		});
		for (const key of f.rootKeys)
			if (!rows.includes(key)) out.push(finding("config", guide, guide.lines[head]?.n ?? 0, key, "설정 표에 행 없음"));
	}
	return out;
};

const slug = (heading: string) =>
	heading
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[`*~]/g, "")
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");

function anchors(path: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	for (const line of parseLines(readFileSync(path, "utf8")).filter((l) => l.fence === null)) {
		const m = /^#{1,6}\s+(.*?)\s*#*$/.exec(line.text);
		if (m === null) continue;
		const base = slug(m[1] ?? "");
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		out.add(count === 0 ? base : `${base}-${count}`);
	}
	return out;
}

const FILE_PATH = /(?<![\w./~-])((?:src|scripts|docs|test|spec|packaging|\.github)\/[\w./-]*\.[a-z]{2,5})(?![\w-])/g;

const checkPaths: Check = (docs, f) => {
	const out: Finding[] = [];
	for (const doc of docs) {
		for (const line of doc.lines.filter((l) => l.fence !== "text")) {
			const prose = line.fence === null ? line.text.replace(/`[^`\n]*`/g, "") : "";
			const targets = [...prose.matchAll(/\]\(([^)\s]+)\)|(?:src|srcset|href)="([^"]+)"/g)].map(
				(m) => m[1] ?? m[2] ?? "",
			);
			for (const m of line.text.matchAll(FILE_PATH))
				if (!targets.some((t) => t.split("#")[0] === m[1]) && !existsSync(join(f.root, m[1] ?? "")))
					out.push(finding("path", doc, line.n, m[1] ?? "", "없는 파일"));
			for (const target of targets) {
				if (/^(?:[a-z]+:|\/\/)/i.test(target)) continue;
				const [file = "", anchor] = target.split("#");
				const path = file === "" ? join(f.root, doc.rel) : resolve(f.root, dirname(doc.rel), file);
				if (!path.startsWith(f.root) || !existsSync(path))
					out.push(finding("link", doc, line.n, target, "없는 링크 대상"));
				else if (anchor !== undefined && path.endsWith(".md") && !anchors(path).has(anchor))
					out.push(finding("link", doc, line.n, target, `${relative(f.root, path)}에 없는 제목 앵커`));
			}
		}
	}
	const arch = docs.find((d) => d.rel === "docs/architecture.md");
	const head = arch?.lines.findIndex((l) => /^## 2\./.test(l.text)) ?? -1;
	if (arch !== undefined && head >= 0) {
		const end = arch.lines.findIndex((l, i) => i > head && /^## /.test(l.text));
		for (const line of arch.lines.slice(head, end < 0 ? undefined : end).filter((l) => l.text.startsWith("|"))) {
			// 이름만 적은 파일(`apply.ts`)은 그 행 첫 칸의 디렉터리 가운데 한 곳에 있어야 한다.
			const dirs = [...(line.text.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]?.replace(/[^/]*$/, ""));
			for (const m of line.text.matchAll(/`([\w./-]+\.ts)`/g)) {
				const name = m[1] ?? "";
				if (!f.codeFiles.some((c) => c === name || dirs.some((dir) => c === `${dir}${name}`)))
					out.push(finding("path", arch, line.n, name, "모듈 지도의 파일이 그 행의 디렉터리에 없음"));
			}
		}
	}
	return out;
};

const checkGates: Check = (docs, f) => {
	const out: Finding[] = [];
	const diff = (kind: string, doc: string, names: Set<string>, what: string) => {
		for (const g of f.gates) if (!names.has(g)) out.push({ kind, doc, token: g, why: `${what}에 없는 게이트` });
		for (const g of names)
			if (!f.gates.includes(g)) out.push({ kind, doc, token: g, why: `GATE_NAMES에 없는 게이트(${what})` });
	};
	if (f.gates.length > 0 && f.usageGates.size > 0) diff("gate", "usage", f.usageGates, "USAGE");
	const gateHead = /^\| 게이트 \| 열리는 조건 \|/;
	const guide = docs.find((d) => d.lines.some((l) => gateHead.test(l.text)));
	const at = guide?.lines.findIndex((l) => gateHead.test(l.text)) ?? -1;
	if (guide !== undefined && at >= 0 && f.gates.length > 0) {
		const names = new Set<string>();
		for (const l of guide.lines.slice(at + 2)) {
			const m = /^\| `([a-z_]+)` \|/.exec(l.text);
			if (m === null) break;
			names.add(m[1] ?? "");
		}
		diff("gate", `${guide.rel}:${guide.lines[at]?.n}`, names, "게이트 표");
	}
	const readme = docs.find((d) => d.rel === "README.md");
	for (const l of readme?.lines ?? []) {
		const m = /(\d+)개 건강 게이트/.exec(l.text);
		if (m !== null && readme !== undefined && Number(m[1]) !== f.gates.length)
			out.push(finding("gate", readme, l.n, m[0], `GATE_NAMES는 ${f.gates.length}개`));
	}
	return out;
};

export function checkDocDrift(root: string, usage: string): Finding[] {
	const docs = readDocs(root);
	const facts = readFacts(root, usage);
	const checks = [checkCli, checkConfigKeys, checkPaths, checkGates, checkValueDrift, checkSkeleton];
	return [...checks.flatMap((check) => check(docs, facts)), ...checkChangelog(root)];
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "../..");
	const home = mkdtempSync(join(tmpdir(), "doc-drift-"));
	let usage: string;
	try {
		const help = Bun.spawnSync(["bun", "src/main.ts", "--help"], {
			cwd: root,
			env: { ...process.env, JABBU_HOME: home },
		});
		usage = `${help.stdout.toString()}${help.stderr.toString()}`;
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
	const findings = checkDocDrift(root, usage);
	for (const f of findings) console.log(`${f.kind}\t${f.doc}\t${f.token}\t${f.why}`);
	const kinds = [...new Set(findings.map((f) => f.kind))].join("·");
	console.log(`doc-drift: ${findings.length}건${kinds === "" ? "" : ` (${kinds})`}`);
	process.exit(findings.length === 0 ? 0 : 1);
}
